import { compareText, day, ensure, periods } from '../contracts.ts';
import type { Period, Power } from '../contracts.ts';
import {
  activeOffers, occupation,
} from '../agreements/reservations.ts';
import type { Offer } from '../agreements/reservations.ts';
import type { DeskDatabase } from '../storage/database.ts';
import { grids, gridOn, pathFor, plannedWorks } from './versions.ts';
import type { Existing, Grid, PlannedWork, WorkCompletion } from './versions.ts';
import type { Occupation } from './capacity.ts';

function total(items: Power[]): Power {
  return items.reduce(
    (sum, item) => ({ importKw: sum.importKw + item.importKw, exportKw: sum.exportKw + item.exportKw }),
    { importKw: 0, exportKw: 0 },
  );
}

function passes(grid: Grid, candidate: { feederId: string }, assetId: string) {
  return pathFor(grid, candidate.feederId).some(asset => asset.id === assetId);
}

function legacyOn(grid: Grid, on: string) {
  return grid.existing.filter(item => item.startsOn <= on && (!item.endsOn || on < item.endsOn));
}

function promisesOn(offers: Offer[], on: string) {
  return offers.filter(offer => offer.startsOn <= on);
}

function leadLimit(details: ReturnType<typeof assetDetails>[], period: Period, direction: keyof Power) {
  return details.map(item => ({
    assetId: item.assetId,
    limitKw: item.periods[period].freeKw[direction],
  })).reduce((tightest, current) => current.limitKw < tightest.limitKw ? current : tightest);
}

function assetDetails(asset: ReturnType<typeof pathFor>[number], grid: Grid,
  legacy: Existing[], holdings: Occupation[], accepted: Occupation[], workOnDate: PlannedWork[],
  complete: Map<string, WorkCompletion>, on: string) {
  const lineLegacy = legacy.filter(item => passes(grid, item, asset.id));
  const lineHoldings = holdings.filter(item => passes(grid, item, asset.id));
  const lineAccepted = accepted.filter(item => passes(grid, item, asset.id));
  const upgrades = workOnDate.filter(work => work.assetId === asset.id);
  const used = {
    existing: total(lineLegacy.map(item => item.demand)),
    held: total(lineHoldings.map(item => item.demand)),
    accepted: total(lineAccepted.map(item => item.demand)),
  };
  const usedKw = total(Object.values(used));
  function at(period: Period) {
    const baseline = asset.limits[period];
    const plannedKw = total([baseline, ...upgrades.map(work => work.extra[period])]);
    const completedKw = total([baseline, ...upgrades.filter(work => {
      const completion = complete.get(work.id);
      return completion && completion.on <= on;
    }).map(work => work.extra[period])]);
    return {
      baseline, plannedKw, completedKw,
      freeKw: { importKw: plannedKw.importKw - usedKw.importKw, exportKw: plannedKw.exportKw - usedKw.exportKw },
    };
  }
  return {
    assetId: asset.id, name: asset.name, kind: asset.kind, used, usedKw,
    periods: { peak: at('peak'), offPeak: at('offPeak') },
    legacyReferences: lineLegacy.map(item => item.id),
    reservationReferences: {
      held: lineHoldings.map(item => item.reference),
      accepted: lineAccepted.map(item => item.reference),
    },
    reinforcements: upgrades.map(work => ({
      workId: work.id, plannedFor: work.availableOn, completionOn: complete.get(work.id)?.on ?? null,
    })),
  };
}

export function feederHeadroom(db: DeskDatabase, feederId: string, date: string, now: number, today: string) {
  const on = day(date, '容量查询日期');
  ensure(on >= today, 400, 'HEADROOM_IS_FORWARD', '实时余量使用目前承诺，只支持查询今天或以后');
  const versions = grids(db);
  const grid = gridOn(versions, on);
  ensure(grid, 404, 'NOT_FOUND', '当日没有有效网架');
  const path = pathFor(grid, feederId);
  ensure(path.length > 0, 404, 'NOT_FOUND', '当日没有该馈线');
  const legacy = legacyOn(grid, on);
  const offers = promisesOn(activeOffers(db, now), on);
  const holdings = offers.filter(offer => offer.state === 'held').map(occupation);
  const accepted = offers.filter(offer => offer.state === 'accepted').map(occupation);
  const works = [...plannedWorks(grid).values()].filter(work => work.availableOn <= on);
  const complete = new Map(db.all<WorkCompletion>('workCompletions').map(item => [item.workId, item]));
  const network = path.map(asset => assetDetails(asset, grid, legacy, holdings, accepted, works, complete, on));
  const tightest = Object.fromEntries(periods.map(period => [period, {
    importKw: leadLimit(network, period, 'importKw'),
    exportKw: leadLimit(network, period, 'exportKw'),
  }]));
  return { feederId, on, gridVersion: grid.version, effectiveFrom: grid.effectiveFrom, network, tightest };
}

export function workDependencies(db: DeskDatabase, workId: string, date: string) {
  const on = day(date, '工程查询日期');
  const grid = gridOn(grids(db), on);
  ensure(grid, 404, 'NOT_FOUND', '当日没有有效网架');
  const planned = plannedWorks(grid);
  const work = planned.get(workId);
  ensure(work, 404, 'NOT_FOUND', '网架没有此工程');
  const completions = new Map(db.all<WorkCompletion>('workCompletions').map(item => [item.workId, item]));
  function status(item: PlannedWork) {
    const completion = completions.get(item.id);
    return {
      workId: item.id,
      name: item.name,
      assetId: item.assetId,
      scheduledOn: item.inServiceOn,
      availableOn: item.availableOn,
      onRecord: completion && completion.on <= on ? completion : null,
    };
  }
  const visited = new Set<string>();
  const upstream: PlannedWork[] = [];
  function visit(id: string) {
    if (visited.has(id)) {
      return;
    }
    visited.add(id);
    const dependency = planned.get(id)!;
    for (const previous of dependency.prerequisites) {
      visit(previous);
    }
    upstream.push(dependency);
  }
  for (const prerequisite of work.prerequisites) {
    visit(prerequisite);
  }
  const downstream = [...planned.values()].filter(item => item.prerequisites.includes(work.id))
    .sort((a, b) => compareText(a.id, b.id));
  const check = status(work);
  return {
    on, gridVersion: grid.version, work: check,
    prerequisiteChain: upstream.map(status), directDependents: downstream.map(status),
    openPrerequisites: upstream.map(status).filter(item => !item.onRecord).map(item => item.workId),
  };
}
