import type { Actor } from '../contracts.ts';
import type { Offer } from '../agreements/reservations.ts';
import { grids, gridOn, pathFor, plannedWorks } from '../grid/versions.ts';
import type { Grid, PlannedWork, WorkCompletion } from '../grid/versions.ts';
import type { DeskDatabase } from '../storage/database.ts';

type ProjectWork = {
  workId: string;
  name: string;
  assetId: string;
  scope: 'connection_path' | 'prerequisite_outside_path';
  originalVersion: number;
  originalReadyOn: string;
  plannedReadyOn: string | null;
  state: 'complete' | 'awaiting_prerequisites' | 'ready_to_record' | 'awaiting_effective_grid';
  openedBy: string[];
  blockers: string[];
  completion: WorkCompletion | Omit<WorkCompletion, 'evidence'> | null;
};

function visibleCompletion(actor: Actor, completion: WorkCompletion | undefined) {
  if (!completion) {
    return null;
  }
  if (actor.role !== 'developer') {
    return completion;
  }
  const { evidence, ...visible } = completion;
  return visible;
}

function identifyScope(offer: Offer, grid: Grid, work: PlannedWork) {
  const parentPath = pathFor(grid, offer.feederId);
  return parentPath.some(asset => asset.id === work.assetId) ? 'connection_path' : 'prerequisite_outside_path';
}

export function inspectProjectWorks(db: DeskDatabase, offer: Offer, actor: Actor, today: string): ProjectWork[] {
  const versions = grids(db);
  const original = versions.find(grid => grid.version === offer.gridVersions[0]);
  if (!original) {
    return [];
  }
  const acceptedScope = plannedWorks(original);
  const current = gridOn(versions, today);
  const active = current ? plannedWorks(current) : new Map<string, PlannedWork>();
  const completed = new Map(db.all<WorkCompletion>('workCompletions').map(item => [item.workId, item]));
  return offer.workIds.flatMap(workId => {
    const work = acceptedScope.get(workId);
    if (!work) {
      return [];
    }
    const activePlan = active.get(workId);
    const completion = completed.get(workId);
    const blockers = work.prerequisites.filter(id => !completed.has(id));
    const openedBy = offer.workIds.filter(id => acceptedScope.get(id)?.prerequisites.includes(workId));
    let state: ProjectWork['state'] = 'ready_to_record';
    if (completion) {
      state = 'complete';
    } else if (!activePlan) {
      state = 'awaiting_effective_grid';
    } else if (blockers.length > 0) {
      state = 'awaiting_prerequisites';
    }
    return [{
      workId, name: work.name, assetId: work.assetId,
      scope: identifyScope(offer, original, work), originalVersion: original.version,
      originalReadyOn: work.availableOn, plannedReadyOn: activePlan?.availableOn ?? null,
      state, blockers, openedBy, completion: visibleCompletion(actor, completion),
    }];
  });
}
