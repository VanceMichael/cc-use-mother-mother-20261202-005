import type { Offer } from '../agreements/reservations.ts';
import type { WorkCompletion } from '../grid/versions.ts';
import type { DeskDatabase } from '../storage/database.ts';
import { accounts, costEntries } from './costs.ts';

export const milestones = ['design', 'construction', 'protection'] as const;
export type MilestoneKind = typeof milestones[number];
export type Milestone = {
  projectId: string;
  offerId: string;
  kind: MilestoneKind;
  on: string;
  evidence: string;
  note: string;
  recordedBy: string;
};
export type Stage = 'trial' | 'formal';
export type Commission = {
  id: string;
  projectId: string;
  offerId: string;
  stage: Stage;
  state: 'pending' | 'approved' | 'rejected';
  on: string;
  evidence: string;
  note: string;
  requestedBy: string;
  requestedAt: number;
  decision?: { actor: string; at: number; reason: string };
};
type Blocker = { code: string; message: string; details?: Record<string, unknown> };

export function projectMilestones(db: DeskDatabase, projectId: string) {
  return db.all<Milestone>('milestones', projectId);
}

export function projectCommissions(db: DeskDatabase, projectId: string) {
  return db.all<Commission>('commissioning', projectId);
}

export function deliveryGates(db: DeskDatabase, offer: Offer, stage: Stage, on: string): Blocker[] {
  const blockers: Blocker[] = [];
  if (on < offer.startsOn) {
    blockers.push({ code: 'BEFORE_CONNECTION_DATE', message: '试运行与投产不得早于约定接入日',
      details: { startsOn: offer.startsOn } });
  }
  const records = projectMilestones(db, offer.projectId);
  const missingMilestones = milestones.filter(kind =>
    !records.some(record => record.kind === kind && record.offerId === offer.id && record.on <= on));
  if (missingMilestones.length > 0) {
    blockers.push({ code: 'MILESTONES_OPEN', message: '工程里程碑尚未齐备', details: { missing: missingMilestones } });
  }
  const workPending = offer.workIds.filter(workId => {
    const complete = db.get<WorkCompletion>('workCompletions', workId);
    return !complete || complete.on > on;
  });
  if (workPending.length > 0) {
    blockers.push({ code: 'REINFORCEMENT_OPEN', message: '接入所依赖的共享工程尚未完工', details: { workPending } });
  }
  if (stage === 'formal') {
    const history = projectCommissions(db, offer.projectId);
    const trial = history.find(record => record.stage === 'trial' && record.state === 'approved' && record.offerId === offer.id);
    if (!trial || trial.on > on) {
      blockers.push({ code: 'TRIAL_NOT_APPROVED', message: '必须先独立批准试运行' });
    }
    const unresolved = accounts(offer, costEntries(db, offer.projectId)).filter(account => account.duePence > 0);
    if (unresolved.length > 0) {
      blockers.push({
        code: 'COST_NOT_SETTLED', message: '共同工程成本承诺尚未结清',
        details: { balances: unresolved.map(({ workId, duePence }) => ({ workId, duePence })) },
      });
    }
  }
  return blockers;
}
