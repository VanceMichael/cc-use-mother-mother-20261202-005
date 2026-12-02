import { day, ensure, Fault, fields, id, oneOf, string } from '../contracts.ts';
import type { Actor, Input } from '../contracts.ts';
import type { Offer } from '../agreements/reservations.ts';
import { identifier } from '../storage/database.ts';
import type { DeskDatabase } from '../storage/database.ts';
import { deliveryGates, milestones, projectCommissions, projectMilestones } from './gates.ts';
import type { Commission, Milestone } from './gates.ts';

export function recordMilestone(db: DeskDatabase, offer: Offer, input: Input, actor: Actor, now: number, today: string) {
  fields(input, ['kind', 'on', 'evidence', 'note']);
  const kind = oneOf(input.kind, milestones, '工程里程碑');
  const on = day(input.on, '里程碑完成日');
  ensure(on <= today && Date.parse(on) + 86_400_000 > offer.endedAt!,
    409, 'MILESTONE_DATE_OUTSIDE_AGREEMENT', '里程碑完成日须在接受报价当天或之后，且不能晚于当天');
  const recorded = projectMilestones(db, offer.projectId);
  ensure(!recorded.some(item => item.kind === kind), 409, 'MILESTONE_EXISTS', '已登记该里程碑');
  const required = milestones.slice(0, milestones.indexOf(kind));
  const missing = required.find(step => !recorded.some(item => item.kind === step && item.on <= on));
  ensure(!missing, 409, 'MILESTONE_ORDER', '上游里程碑按顺序完成，方可登记此里程碑', { missing });
  const item: Milestone = {
    projectId: offer.projectId, offerId: offer.id, kind, on,
    evidence: id(input.evidence, '工程证据编号'), note: string(input.note, '里程碑说明'), recordedBy: actor.id,
  };
  db.insert('milestones', `${offer.projectId}:${kind}`, offer.projectId, item);
  db.audit(offer.projectId, 'milestone_recorded', actor, now, kind, { on, offerId: offer.id });
  return item;
}

function requireGates(db: DeskDatabase, offer: Offer, stage: Commission['stage'], on: string) {
  const [blocked] = deliveryGates(db, offer, stage, on);
  if (blocked) {
    throw new Fault(409, blocked.code, blocked.message, blocked.details);
  }
}

export function requestCommission(db: DeskDatabase, offer: Offer, input: Input, actor: Actor, now: number, today: string) {
  fields(input, ['stage', 'on', 'evidence', 'note']);
  const stage = oneOf(input.stage, ['trial', 'formal'] as const, '投运阶段');
  const on = day(input.on, '拟投运日期');
  ensure(on <= today, 409, 'FUTURE_COMMISSIONING', '投运申请只能登记截至当天的工程事实');
  const history = projectCommissions(db, offer.projectId);
  ensure(!history.some(item => item.stage === stage && item.state !== 'rejected'),
    409, 'COMMISSION_EXISTS', '该阶段已有待审或通过的申请');
  const evidence = id(input.evidence, '投运证据编号');
  ensure(!history.some(item => item.evidence === evidence), 409, 'EVIDENCE_REUSED',
    '新的试运或投产申请须使用独立证据编号');
  requireGates(db, offer, stage, on);
  const record: Commission = {
    id: identifier('commission'), projectId: offer.projectId, offerId: offer.id, stage,
    state: 'pending', on, evidence, note: string(input.note, '投运申请说明'),
    requestedBy: actor.id, requestedAt: now,
  };
  db.insert('commissioning', record.id, offer.projectId, record);
  db.audit(offer.projectId, 'commission_requested', actor, now, record.id, { stage, on });
  return record;
}

export function decideCommission(db: DeskDatabase, offer: Offer, commissionId: string,
  input: Input, actor: Actor, now: number) {
  fields(input, ['decision', 'reason']);
  const record = db.must<Commission>('commissioning', commissionId, '投运申请');
  ensure(record.projectId === offer.projectId && record.offerId === offer.id, 404, 'NOT_FOUND', '未找到此项目的投运申请');
  ensure(record.state === 'pending', 409, 'COMMISSION_DECIDED', '投运申请已经办理');
  ensure(record.requestedBy !== actor.id, 403, 'INDEPENDENT_COMMISSION', '申请者不可审核自己的投运申请');
  const decision = oneOf(input.decision, ['approve', 'reject'] as const, '投运审核决定');
  const reason = string(input.reason, '投运决定理由');
  if (decision === 'approve') {
    requireGates(db, offer, record.stage, record.on);
  }
  const next: Commission = {
    ...record, state: decision === 'approve' ? 'approved' : 'rejected', decision: { actor: actor.id, at: now, reason },
  };
  db.replace('commissioning', commissionId, next);
  db.audit(offer.projectId, 'commission_decided', actor, now, commissionId, {
    stage: record.stage, state: next.state, reason,
  });
  return next;
}
