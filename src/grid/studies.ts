import { compareText, ensure, fields, id, integer, list, string, unique } from '../contracts.ts';
import type { Actor, Input, Power } from '../contracts.ts';
import { activeOffers, occupation, projectOffers, currentOffer, usedWorkBudget } from '../agreements/reservations.ts';
import type { Share } from '../agreements/reservations.ts';
import { dossierFor, isEligible, reviewFor } from '../intake/dossiers.ts';
import type { Dossier, Priority, Project } from '../intake/dossiers.ts';
import { identifier } from '../storage/database.ts';
import type { DeskDatabase } from '../storage/database.ts';
import { assessConnection, connectionDates } from './capacity.ts';
import type { CapacityIssue, Occupation } from './capacity.ts';
import { grids, gridOn, latestGrid, plannedWorks, workTerms } from './versions.ts';
import type { Grid, Work } from './versions.ts';

export type Allocation = {
  state: 'allocated';
  startsOn: string;
  path: string[];
  gridVersions: number[];
  workIds: string[];
  shares: Share[];
  earlierAttempts: Attempt[];
};
export type Attempt = {
  startsOn: string;
  issue: CapacityIssue | { kind: 'work_terms'; workId: string; gridVersion: number };
};
type Outcome = Allocation
  | { state: 'waitlisted'; attempts: Attempt[]; reason: 'constraints' | 'window_closed' | 'network_unavailable' }
  | { state: 'excluded'; reason: 'not_ready' | 'already_reserved' };
export type Candidate = {
  projectId: string;
  dossierVersion: number;
  reviewId: string | null;
  priority: Priority | null;
  feederId: string;
  demand: Power;
  rank: number | null;
  outcome: Outcome;
};
export type Study = {
  id: string;
  title: string;
  gridVersion: number;
  assumptions: { version: number; effectiveFrom: string; note: string }[];
  studiedAt: number;
  author: string;
  existingReservations: string[];
  reservationLedger: { offerId: string; startsOn: string; feederId: string; state: string; demand: Power }[];
  results: Candidate[];
};

function allocate(versions: Grid[], dossier: Dossier, nowDay: string, occupancy: Occupation[]): Outcome {
  const from = dossier.earliest > nowDay ? dossier.earliest : nowDay;
  if (from > dossier.latest) {
    return { state: 'waitlisted', attempts: [], reason: 'window_closed' };
  }
  const dates = connectionDates(versions, from, dossier.latest, occupancy);
  if (dates.length === 0) {
    return { state: 'waitlisted', attempts: [], reason: 'network_unavailable' };
  }
  const attempts: Attempt[] = [];
  for (const startsOn of dates) {
    const allocation = assessConnection(versions, {
      reference: dossier.projectId, feederId: dossier.feederId, startsOn, demand: dossier.demand,
    }, occupancy);
    if (!allocation.ok) {
      attempts.push({ startsOn, issue: allocation.issue });
      continue;
    }
    const startGrid = gridOn(versions, startsOn)!;
    const baseWorks = plannedWorks(startGrid);
    const mismatch = allocation.workIds.find(workId => {
      const base = baseWorks.get(workId);
      return !base || base.availableOn > startsOn || allocation.gridVersions.some(version => {
        const applicable = versions.find(grid => grid.version === version)!;
        const future = plannedWorks(applicable).get(workId);
        return !future || future.availableOn > startsOn || workTerms(base) !== workTerms(future);
      });
    });
    if (mismatch) {
      attempts.push({ startsOn, issue: { kind: 'work_terms', workId: mismatch, gridVersion: startGrid.version } });
      continue;
    }
    const { gridVersions, path, workIds } = allocation;
    occupancy.push({ reference: dossier.projectId, feederId: dossier.feederId, startsOn, demand: dossier.demand });
    return { state: 'allocated', startsOn, gridVersions, path, workIds, shares: [], earlierAttempts: attempts };
  }
  return { state: 'waitlisted', attempts, reason: 'constraints' };
}

function shareCosts(versions: Grid[], results: Candidate[], budgetsUsed: Map<string, number>) {
  const cohorts = new Map<string, { work: Work; candidates: { entry: Candidate; allocation: Allocation }[] }>();
  for (const entry of results) {
    const allocation = entry.outcome;
    if (allocation.state !== 'allocated') {
      continue;
    }
    const grid = gridOn(versions, allocation.startsOn)!;
    for (const workId of allocation.workIds) {
      const work = grid.works.find(work => work.id === workId)!;
      const cohort = cohorts.get(workId) ?? { work, candidates: [] as { entry: Candidate; allocation: Allocation }[] };
      ensure(workTerms(work) === workTerms(cohort.work), 409, 'WORK_CHANGED_IN_BATCH',
        '同一研究的工程标识指向不同的工作范围', { workId });
      cohort.candidates.push({ entry, allocation });
      cohorts.set(workId, cohort);
    }
  }
  for (const [workId, { work, candidates }] of cohorts) {
    const budget = Math.max(0, work.budgetPence - (budgetsUsed.get(workId) ?? 0));
    const weight = ({ entry }: { entry: Candidate }) =>
      BigInt(Math.max(entry.demand.importKw, entry.demand.exportKw));
    const total = candidates.reduce((sum, candidate) => sum + weight(candidate), 0n);
    const shares = candidates.map(candidate => {
      const numerator = BigInt(budget) * weight(candidate);
      return { ...candidate, pence: Number(numerator / total), remainder: numerator % total };
    });
    const remainder = budget - shares.reduce((sum, share) => sum + share.pence, 0);
    shares.sort((left, right) => left.remainder === right.remainder
      ? left.entry.rank! - right.entry.rank!
      : (left.remainder > right.remainder ? -1 : 1));
    shares.forEach((share, index) => {
      share.allocation.shares.push({
        workId, name: work.name, pence: share.pence + Number(index < remainder), budgetPence: work.budgetPence,
      });
    });
  }
}

export function studiesForProject(db: DeskDatabase, projectId: string) {
  const links = db.all<{ studyId: string; index: number }>('studyCandidates', projectId);
  return links.map(link => {
    const study = db.must<Study>('studies', link.studyId, '研究批次');
    return { study, candidate: study.results[link.index] };
  });
}

export function startStudy(db: DeskDatabase, input: Input, actor: Actor, now: number, today: string): Study {
  fields(input, ['title', 'gridVersion', 'candidates']);
  const versions = grids(db);
  const version = integer(input.gridVersion, '研究网架版本', 1, Number.MAX_SAFE_INTEGER);
  ensure(latestGrid(versions)?.version === version, 409, 'STALE_GRID', '研究须使用最新发布的网架序列');
  const projectIds = unique(list(input.candidates, '候选项目', item => id(item, '候选项目'), 100),
    item => item, '候选项目');
  ensure(projectIds.length > 0, 400, 'NO_CANDIDATES', '研究须包含至少一个候选项目');
  const reservations = activeOffers(db, now);
  const occupancy = reservations.map(occupation);
  const ready: { dossier: Dossier; candidate: Candidate }[] = [];
  const excluded: Candidate[] = [];
  for (const projectId of projectIds) {
    const project = db.must<Project>('projects', projectId, '项目');
    const dossier = dossierFor(db, project);
    const review = reviewFor(db, project);
    const reserved = currentOffer(projectOffers(db, projectId), now);
    const candidate: Candidate = {
      projectId, dossierVersion: project.version, reviewId: review?.id ?? null,
      priority: review?.priority ?? null, feederId: dossier.feederId, demand: dossier.demand, rank: null,
      outcome: { state: 'excluded', reason: reserved ? 'already_reserved' : 'not_ready' },
    };
    if (reserved || !isEligible(review, today)) {
      excluded.push(candidate);
    } else {
      ready.push({ dossier, candidate });
    }
  }
  ready.sort((a, b) => Number(b.candidate.priority === 'strategic') - Number(a.candidate.priority === 'strategic')
    || a.dossier.submittedAt - b.dossier.submittedAt || compareText(a.dossier.projectId, b.dossier.projectId));
  const results = ready.map(({ dossier, candidate }, index) => {
    candidate.rank = index + 1;
    candidate.outcome = allocate(versions, dossier, today, occupancy);
    return candidate;
  });
  shareCosts(versions, results, usedWorkBudget(reservations));
  results.push(...excluded);
  const study: Study = {
    id: identifier('study'), title: string(input.title, '研究批次名称'), gridVersion: version,
    assumptions: versions.filter((grid, index) => (index === versions.length - 1
      || grid.effectiveFrom < versions[index + 1].effectiveFrom)
      && (grid.effectiveFrom >= today || gridOn(versions, today) === grid))
      .map(grid => ({ version: grid.version, effectiveFrom: grid.effectiveFrom, note: grid.assumption })),
    studiedAt: now, author: actor.id, existingReservations: reservations.map(item => item.id),
    reservationLedger: reservations.map(item => ({
      offerId: item.id, startsOn: item.startsOn, feederId: item.feederId,
      state: item.state, demand: item.demand,
    })),
    results,
  };
  db.insert('studies', study.id, study.id, study);
  for (const [index, result] of study.results.entries()) {
    db.insert('studyCandidates', `${study.id}:${result.projectId}`, result.projectId, { studyId: study.id, index });
    db.audit(result.projectId, 'study_recorded', actor, now, study.id, {
      version: result.dossierVersion, gridVersion: study.gridVersion,
      rank: result.rank, outcome: result.outcome.state,
    });
  }
  return study;
}
