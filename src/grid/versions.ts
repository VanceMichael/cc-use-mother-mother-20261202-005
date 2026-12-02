import {
  compareText, day, ensure, fields, id, integer, list, object, oneOf, periods, power, poundsPence, string, unique,
} from '../contracts.ts';
import type { Actor, Input, Period, Power } from '../contracts.ts';
import type { DeskDatabase } from '../storage/database.ts';

export type Limits = Record<Period, Power>;
const assetKinds = ['station', 'line', 'feeder'] as const;
type AssetKind = typeof assetKinds[number];
export type Asset = { id: string; kind: AssetKind; parentId: string | null; name: string; limits: Limits };
export type Existing = { id: string; feederId: string; startsOn: string; endsOn: string | null; demand: Power };
export type Work = {
  id: string;
  name: string;
  assetId: string;
  inServiceOn: string;
  prerequisites: string[];
  extra: Limits;
  budgetPence: number;
};
export type Grid = {
  version: number;
  effectiveFrom: string;
  assumption: string;
  assets: Asset[];
  existing: Existing[];
  works: Work[];
  publishedBy: string;
  publishedAt: number;
};
export type WorkCompletion = { workId: string; gridVersion: number; on: string; evidence: string; by: string };

function limits(raw: unknown): Limits {
  const input = object(raw, '分时限额');
  fields(input, periods);
  return {
    peak: power(input.peak, '高峰限额'),
    offPeak: power(input.offPeak, '非高峰限额'),
  };
}

function assetInput(raw: unknown): Asset {
  const input = object(raw, '网架资产');
  fields(input, ['id', 'kind', 'parentId', 'name', 'limits']);
  const kind = oneOf(input.kind, assetKinds, '资产类别');
  const parentId = input.parentId === null ? null : id(input.parentId, '上游资产');
  ensure((kind === 'station') === (parentId === null), 400, 'INVALID_PARENT',
    '站点是根资产，线路和馈线须指向上游');
  return {
    id: id(input.id, '资产标识'),
    kind, parentId,
    name: string(input.name, '资产名称'),
    limits: limits(input.limits),
  };
}

function existingInput(raw: unknown): Existing {
  const input = object(raw, '原有承诺');
  fields(input, ['id', 'feederId', 'startsOn', 'endsOn', 'demand']);
  const startsOn = day(input.startsOn, '既有承诺起始日');
  const endsOn = input.endsOn === null ? null : day(input.endsOn, '既有承诺终止日');
  ensure(endsOn === null || startsOn < endsOn, 400, 'INVALID_COMMITMENT_DATES', '既有承诺的终止日须晚于起始日');
  const demand = power(input.demand, '既有承诺功率');
  ensure(demand.importKw + demand.exportKw > 0, 400, 'ZERO_DEMAND', '既有承诺须占用至少一个方向的容量');
  return {
    id: id(input.id, '既有承诺标识'),
    feederId: id(input.feederId, '既有承诺馈线'),
    startsOn, endsOn, demand,
  };
}

function workInput(raw: unknown): Work {
  const input = object(raw, '增容工程');
  fields(input, ['id', 'name', 'assetId', 'inServiceOn', 'prerequisites', 'extra', 'budgetPence']);
  const prerequisites = unique(list(input.prerequisites, '前置工程', item => id(item, '前置工程'), 40),
    item => item, '前置工程').sort(compareText);
  return {
    id: id(input.id, '工程标识'),
    name: string(input.name, '工程名称'),
    assetId: id(input.assetId, '增容资产'),
    inServiceOn: day(input.inServiceOn, '计划就绪日'),
    prerequisites,
    extra: limits(input.extra),
    budgetPence: poundsPence(input.budgetPence, '工程预算'),
  };
}

export function grids(db: DeskDatabase) {
  return db.all<Grid>('grids');
}

export function gridOn(versions: Grid[], on: string) {
  return versions.findLast(grid => grid.effectiveFrom <= on);
}

export function latestGrid(versions: Grid[]) {
  return versions.at(-1);
}

export function buildGrid(input: Input, versions: Grid[], actor: Actor, now: number, today: string): Grid {
  fields(input, ['baseVersion', 'effectiveFrom', 'assumption', 'assets', 'existing', 'works']);
  const previous = latestGrid(versions);
  const baseVersion = integer(input.baseVersion, '原网架版本', 0, Number.MAX_SAFE_INTEGER - 1);
  ensure(baseVersion === (previous?.version ?? 0), 409, 'STALE_GRID', '网架版本已经变化',
    { currentVersion: previous?.version ?? 0 });
  const effectiveFrom = day(input.effectiveFrom, '生效日');
  ensure(effectiveFrom >= today && (!previous || effectiveFrom >= previous.effectiveFrom),
    409, 'GRID_EFFECTIVE_ORDER', '版本生效日须在今天或之后，且不能插入已排定的生效序列');
  const assets = unique(list(input.assets, '网架资产', assetInput), asset => asset.id, '资产标识');
  const existing = unique(list(input.existing, '原有承诺', existingInput), item => item.id, '原有承诺标识');
  const works = unique(list(input.works, '增容工程', workInput, 60), work => work.id, '工程标识');
  const assetMap = new Map(assets.map(asset => [asset.id, asset]));
  ensure(assets.some(asset => asset.kind === 'feeder'), 400, 'NO_FEEDER', '网架需要至少一条馈线');
  for (const asset of assets) {
    if (asset.kind !== 'station') {
      const expected = asset.kind === 'line' ? 'station' : 'line';
      ensure(assetMap.get(asset.parentId!)?.kind === expected,
        400, 'INVALID_PARENT', '馈线须接入线路，线路须接入站点', { assetId: asset.id });
    }
    for (const version of versions) {
      const prior = version.assets.find(item => item.id === asset.id);
      ensure(!prior || prior.kind === asset.kind, 409, 'ASSET_KIND_CHANGED',
        '资产标识不能改为其他类别', { assetId: asset.id });
    }
  }
  for (const item of existing) {
    ensure(assetMap.get(item.feederId)?.kind === 'feeder', 400, 'UNKNOWN_FEEDER',
      '原有承诺必须指向网架中的馈线', { commitmentId: item.id, feederId: item.feederId });
  }
  for (const work of works) {
    ensure(assetMap.has(work.assetId), 400, 'WORK_ASSET_MISSING', '增容工程绑定的资产不存在', { workId: work.id });
    const original = versions.find(grid => grid.works.some(previous => previous.id === work.id))
      ?.works.find(previous => previous.id === work.id);
    ensure(!original || workTerms(original) === workTerms(work), 409, 'WORK_IDENTITY_CHANGED',
      '工程标识绑定资产、前置关系、增容量和预算，修改这些条件请使用新标识', { workId: work.id });
  }
  const grid = {
    version: baseVersion + 1, effectiveFrom,
    assumption: string(input.assumption, '网架假设', 800),
    assets, existing, works, publishedBy: actor.id, publishedAt: now,
  };
  plannedWorks(grid);
  return grid;
}

export type PlannedWork = Work & { availableOn: string };

export function plannedWorks(grid: Grid): Map<string, PlannedWork> {
  const byId = new Map(grid.works.map(work => [work.id, work]));
  const ready = new Map<string, PlannedWork>();
  const visiting = new Set<string>();
  function resolve(workId: string): PlannedWork {
    const cached = ready.get(workId);
    if (cached) {
      return cached;
    }
    ensure(!visiting.has(workId), 400, 'WORK_CYCLE', '增容工程不能循环依赖', { workId });
    const work = byId.get(workId);
    ensure(work, 400, 'UNKNOWN_PREREQUISITE', '找不到前置工程', { workId });
    visiting.add(workId);
    let availableOn = work.inServiceOn;
    for (const prerequisite of work.prerequisites) {
      const earlier = resolve(prerequisite);
      if (earlier.availableOn > availableOn) {
        availableOn = earlier.availableOn;
      }
    }
    visiting.delete(workId);
    const planned = { ...work, availableOn };
    ready.set(workId, planned);
    return planned;
  }
  for (const work of grid.works) {
    resolve(work.id);
  }
  return ready;
}

export function pathFor(grid: Grid, feederId: string): Asset[] {
  const feeder = grid.assets.find(asset => asset.id === feederId && asset.kind === 'feeder');
  if (!feeder) {
    return [];
  }
  const line = grid.assets.find(asset => asset.id === feeder.parentId)!;
  const station = grid.assets.find(asset => asset.id === line.parentId)!;
  return [feeder, line, station];
}

export function workTerms(work: Work) {
  return JSON.stringify({
    assetId: work.assetId,
    prerequisites: work.prerequisites,
    extra: work.extra,
    budgetPence: work.budgetPence,
  });
}

export function preserveCompletedWorks(db: DeskDatabase, grid: Grid, versions: Grid[]) {
  for (const completed of db.all<WorkCompletion>('workCompletions')) {
    const original = versions.find(version => version.version === completed.gridVersion)
      ?.works.find(work => work.id === completed.workId);
    const advanced = grid.works.find(work => work.id === completed.workId);
    ensure(!advanced || (original && workTerms(advanced) === workTerms(original)),
      409, 'COMPLETED_WORK_CHANGED', '已完工工程的内容不可复用同一标识改写', { workId: completed.workId });
  }
}

export function completeWork(db: DeskDatabase, workId: string, input: Input, actor: Actor, today: string) {
  fields(input, ['gridVersion', 'on', 'evidence']);
  const grid = gridOn(grids(db), today);
  const version = integer(input.gridVersion, '有效网架版本', 1, Number.MAX_SAFE_INTEGER);
  ensure(grid && grid.version === version, 409, 'STALE_GRID', '工程完工应按当前生效网架办理');
  const work = grid.works.find(item => item.id === workId);
  ensure(work, 404, 'NOT_FOUND', '当前网架没有这项增容工程');
  ensure(!db.get('workCompletions', workId), 409, 'WORK_ALREADY_COMPLETE', '该工程已有完工记录');
  const on = day(input.on, '完工日');
  ensure(on <= today, 400, 'FUTURE_COMPLETION', '完工日不能晚于当天');
  for (const prerequisite of work.prerequisites) {
    const earlier = db.get<WorkCompletion>('workCompletions', prerequisite);
    ensure(earlier && earlier.on <= on, 409, 'WORK_PREREQUISITE_OPEN', '前置工程完工后方可登记本工程',
      { prerequisite });
  }
  const record: WorkCompletion = { workId, gridVersion: grid.version, on, evidence: id(input.evidence), by: actor.id };
  return db.insert('workCompletions', workId, workId, record);
}
