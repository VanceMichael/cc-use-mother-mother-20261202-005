import { assessConnection } from './capacity.ts';
import type { CapacityIssue, Occupation } from './capacity.ts';
import { gridOn, plannedWorks, workTerms } from './versions.ts';
import type { Grid, Work, WorkCompletion } from './versions.ts';

type Promise = Occupation & { workIds: string[] };

function inheritedWorks(earlier: Grid | undefined, proposed: Grid, promisedWorks: Set<string>,
  completed: WorkCompletion[]): Work[] {
  const oldPlans = earlier && plannedWorks(earlier);
  const nextPlans = plannedWorks(proposed);
  const executable = new Set(completed.filter(item => item.on <= proposed.effectiveFrom)
    .map(item => item.workId));
  function originalOrReady(work: Work) {
    if (promisedWorks.has(work.id) || executable.has(work.id)) {
      return true;
    }
    const old = oldPlans?.get(work.id);
    const next = nextPlans.get(work.id)!;
    return old !== undefined && workTerms(old) === workTerms(work) && old.availableOn >= next.availableOn;
  }
  const eligible = new Set<string>();
  for (const work of nextPlans.values()) {
    // plannedWorks 的顺序保证先处理前置工程。
    if (originalOrReady(work) && work.prerequisites.every(id => eligible.has(id))) {
      eligible.add(work.id);
    }
  }
  return proposed.works.filter(work => eligible.has(work.id));
}

export function unbackedPromise(previous: Grid[], proposed: Grid, promises: Promise[], completed: WorkCompletion[]):
  { reference: string; issue: CapacityIssue; excludedWorkIds: string[] } | undefined {
  if (promises.length === 0) {
    return undefined;
  }
  const promisedWorks = new Set(promises.flatMap(promise => promise.workIds));
  const prior = gridOn(previous, proposed.effectiveFrom);
  const allowed = inheritedWorks(prior, proposed, promisedWorks, completed);
  const allowedIds = new Set(allowed.map(work => work.id));
  const excludedWorkIds = proposed.works.filter(work => !allowedIds.has(work.id)).map(work => work.id);
  const restricted: Grid = { ...proposed, works: allowed };
  const confirmed = new Set(completed.filter(item => item.on <= proposed.effectiveFrom).map(item => item.workId));
  for (const promise of promises) {
    const startsOn = promise.startsOn < proposed.effectiveFrom ? proposed.effectiveFrom : promise.startsOn;
    if (excludedWorkIds.length > 0) {
      const peers = promises.filter(other => other.reference !== promise.reference);
      const outcome = assessConnection([restricted], { ...promise, startsOn }, peers);
      if (!outcome.ok) {
        return { reference: promise.reference, issue: outcome.issue, excludedWorkIds };
      }
    }
    const contractual = new Set(promise.workIds);
    const surviving = inheritedWorks(undefined, proposed, contractual, completed);
    const survivingIds = new Set(surviving.map(work => work.id));
    const extra = allowed.filter(work => !survivingIds.has(work.id) && !confirmed.has(work.id));
    if (extra.length > 0) {
      // 另一份报价的条件不能替代本项目已约定的工程条件。
      const single = assessConnection([{ ...proposed, works: surviving }], { ...promise, startsOn }, []);
      if (!single.ok) {
        return { reference: promise.reference, issue: single.issue, excludedWorkIds: extra.map(work => work.id) };
      }
    }
  }
  return undefined;
}
