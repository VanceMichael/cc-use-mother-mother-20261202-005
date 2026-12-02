import { compareText, directions, periods } from '../contracts.ts';
import type { Period, Power } from '../contracts.ts';
import { gridOn, pathFor, plannedWorks } from './versions.ts';
import type { Asset, Grid, PlannedWork } from './versions.ts';

export type Occupation = {
  reference: string;
  feederId: string;
  startsOn: string;
  demand: Power;
};
export type Bottleneck = {
  gridVersion: number;
  on: string;
  assetId: string;
  assetKind: Asset['kind'];
  period: Period;
  direction: keyof Power;
  limitKw: number;
  alreadyKw: number;
  requestedKw: number;
  shortfallKw: number;
};
export type CapacityIssue =
  | { kind: 'no_path'; gridVersion: number | null; on: string; feederId: string }
  | { kind: 'capacity'; bottlenecks: Bottleneck[] };
export type Feasibility =
  | { ok: true; path: string[]; workIds: string[]; gridVersions: number[] }
  | { ok: false; issue: CapacityIssue };

type Checkpoint = { on: string; grid: Grid; works: Map<string, PlannedWork> };

function points(versions: Grid[], from: string, loads: Occupation[]): Checkpoint[] {
  const dates = new Set([from]);
  for (const load of loads) {
    if (load.startsOn >= from) {
      dates.add(load.startsOn);
    }
  }
  const workCalendars = new Map<number, Map<string, PlannedWork>>();
  for (const grid of versions) {
    if (grid.effectiveFrom >= from) {
      dates.add(grid.effectiveFrom);
    }
    for (const item of grid.existing) {
      if (item.startsOn >= from) {
        dates.add(item.startsOn);
      }
      if (item.endsOn !== null && item.endsOn >= from) {
        dates.add(item.endsOn);
      }
    }
    const works = plannedWorks(grid);
    workCalendars.set(grid.version, works);
    for (const work of works.values()) {
      if (work.availableOn >= from) {
        dates.add(work.availableOn);
      }
    }
  }
  return [...dates].sort(compareText).flatMap(on => {
    const grid = gridOn(versions, on);
    return grid ? [{ on, grid, works: workCalendars.get(grid.version)! }] : [];
  });
}

function usedAt(point: Checkpoint, occupancy: Occupation[]) {
  const { on, grid } = point;
  const used = new Map<string, Power>();
  function add(feederId: string, demand: Power) {
    for (const asset of pathFor(grid, feederId)) {
      const previous = used.get(asset.id) ?? { importKw: 0, exportKw: 0 };
      used.set(asset.id, {
        importKw: previous.importKw + demand.importKw,
        exportKw: previous.exportKw + demand.exportKw,
      });
    }
  }
  for (const item of grid.existing) {
    if (item.startsOn <= on && (item.endsOn === null || on < item.endsOn)) {
      add(item.feederId, item.demand);
    }
  }
  for (const item of occupancy) {
    if (item.startsOn <= on) {
      add(item.feederId, item.demand);
    }
  }
  return used;
}

function eligibleUpgrades(point: Checkpoint, assetId: string) {
  return [...point.works.values()]
    .filter(work => work.assetId === assetId && work.availableOn <= point.on);
}

function atAsset(point: Checkpoint, asset: Asset, used: Power, demand: Power, upgrades: PlannedWork[]): Bottleneck[] {
  const bottlenecks: Bottleneck[] = [];
  for (const period of periods) {
    for (const direction of directions) {
      const limitKw = upgrades.reduce((sum, work) => sum + work.extra[period][direction],
        asset.limits[period][direction]);
      const shortfallKw = used[direction] + demand[direction] - limitKw;
      if (shortfallKw > 0) {
        bottlenecks.push({
          gridVersion: point.grid.version, on: point.on, assetId: asset.id, assetKind: asset.kind, period,
          direction, limitKw, alreadyKw: used[direction], requestedKw: demand[direction], shortfallKw,
        });
      }
    }
  }
  return bottlenecks;
}

const zero: Power = { importKw: 0, exportKw: 0 };

export function firstOverload(versions: Grid[], from: string, occupancy: Occupation[]): CapacityIssue | undefined {
  for (const point of points(versions, from, occupancy)) {
    const missing = occupancy.find(item => item.startsOn <= point.on && !pathFor(point.grid, item.feederId).length);
    if (missing) {
      return { kind: 'no_path', gridVersion: point.grid.version, on: point.on, feederId: missing.feederId };
    }
    const used = usedAt(point, occupancy);
    const bottlenecks = point.grid.assets.flatMap(asset => atAsset(point, asset, used.get(asset.id) ?? zero,
      zero, eligibleUpgrades(point, asset.id)));
    if (bottlenecks.length) {
      return { kind: 'capacity', bottlenecks };
    }
  }
  return undefined;
}

export function connectionDates(versions: Grid[], from: string, through: string, existing: Occupation[]) {
  return points(versions, from, existing).filter(point => point.on <= through).map(point => point.on);
}

function addDependencies(needed: Set<string>, workId: string, works: Map<string, PlannedWork>) {
  if (needed.has(workId)) {
    return;
  }
  needed.add(workId);
  for (const prerequisite of works.get(workId)!.prerequisites) {
    addDependencies(needed, prerequisite, works);
  }
}

export function assessConnection(versions: Grid[], candidate: Occupation, occupancy: Occupation[]): Feasibility {
  const atStart = gridOn(versions, candidate.startsOn);
  const path = atStart && pathFor(atStart, candidate.feederId).map(asset => asset.id);
  if (!path?.length) {
    return { ok: false, issue: {
      kind: 'no_path', gridVersion: atStart?.version ?? null, on: candidate.startsOn, feederId: candidate.feederId,
    } };
  }
  const versionIds = new Set<number>();
  const needed = new Set<string>();
  for (const point of points(versions, candidate.startsOn, occupancy)) {
    const modelPath = pathFor(point.grid, candidate.feederId);
    if (modelPath.map(asset => asset.id).join('/') !== path.join('/')) {
      return { ok: false, issue: {
        kind: 'no_path', gridVersion: point.grid.version, on: point.on, feederId: candidate.feederId,
      } };
    }
    versionIds.add(point.grid.version);
    const used = usedAt(point, occupancy);
    const bottlenecks: Bottleneck[] = [];
    for (const asset of modelPath) {
      const initial = used.get(asset.id) ?? zero;
      const upgrades = eligibleUpgrades(point, asset.id);
      const constrainedDemand: Power = {
        importKw: candidate.demand.importKw === 0 ? 0 : initial.importKw,
        exportKw: candidate.demand.exportKw === 0 ? 0 : initial.exportKw,
      };
      const blocking = atAsset(point, asset, constrainedDemand, candidate.demand, upgrades);
      if (blocking.length) {
        bottlenecks.push(...blocking);
        continue;
      }
      // 优先保留较早可用的增容，工程编号用于打破同日并列。
      let selected = upgrades.sort((a, b) =>
        compareText(a.availableOn, b.availableOn) || compareText(a.id, b.id));
      for (const work of [...selected].reverse()) {
        const remaining = selected.filter(item => item.id !== work.id);
        if (atAsset(point, asset, constrainedDemand, candidate.demand, remaining).length === 0) {
          selected = remaining;
        }
      }
      for (const work of selected) {
        addDependencies(needed, work.id, point.works);
      }
    }
    if (bottlenecks.length) {
      return { ok: false, issue: { kind: 'capacity', bottlenecks } };
    }
  }
  return { ok: true, path, workIds: [...needed].sort(compareText), gridVersions: [...versionIds] };
}
