import assert from 'node:assert/strict';
import test from 'node:test';
import {
  baseDay, decision, desk, expect, fault, finishDay, logMilestones, quote, reinforced, reviewed, study, submitted,
} from './desk.ts';
import type { Desk } from './desk.ts';

async function sharedConnection(d: Desk) {
  expect(await d.post('/grid/versions', 'plan', reinforced()), 201);
  const a = await submitted(d, 'alder');
  d.advance(1);
  const b = await submitted(d, 'hazel', { feederId: 'west' });
  await reviewed(d, a);
  await reviewed(d, b);
  const batch = await study(d, [a, b]);
  const aOffer = expect(await quote(d, a, batch.id), 201);
  const bOffer = expect(await quote(d, b, batch.id), 201);
  expect(await decision(d, a, aOffer.id, 'alder'), 200);
  return { a, b, aOffer, bOffer };
}

function complete(d: Desk, workId: string, date = finishDay) {
  return d.post(`/grid/works/${workId}/completion`, 'engineer', {
    gridVersion: 1, on: date, evidence: `verify-${workId}`,
  });
}

function commissioning(d: Desk, projectId: string, stage: 'trial' | 'formal', evidence: string) {
  return d.post(`/projects/${projectId}/commissioning`, 'engineer', {
    stage, on: finishDay, evidence, note: '已登记合成运行证据',
  });
}

function ruling(d: Desk, projectId: string, commissionId: string, approve = true) {
  return d.post(`/projects/${projectId}/commissioning/${commissionId}/decision`, 'handover', {
    decision: approve ? 'approve' : 'reject', reason: '独立核对投运记录',
  });
}

test('共用预算分别记录报价占位、成本责任、收款、退款和可分摊余额', async context => {
  const d = await desk(context);
  const { a, b, aOffer, bOffer } = await sharedConnection(d);
  const aShare = aOffer.shares.find((share: { workId: string }) => share.workId === 'shared').pence;
  const bShare = bOffer.shares.find((share: { workId: string }) => share.workId === 'shared').pence;
  const viewPath = '/grid/works/shared/costs';
  const portfolio = expect(await d.get(viewPath, 'finance'), 200);
  assert.equal(portfolio.heldPence, bShare);
  assert.equal(portfolio.committedPence, aShare);
  assert.equal(portfolio.availablePence, 0);
  assert.equal(portfolio.terms.budgetPence, 10001);
  assert.equal(portfolio.reservations.find((item: { projectId: string }) => item.projectId === b).payable, null);
  const receipt = {
    bookingRef: 'shared-payment-1', workId: 'shared', direction: 'receipt', pence: aShare,
    on: baseDay, reason: '本地合成收款',
  };
  const aCosts = `/projects/${a}/costs`;
  const before = await d.post(aCosts, 'finance', { ...receipt, pence: aShare + 1 }, 'pay-first');
  fault(before, 409, 'OVERPAYMENT');
  const initial = expect(await d.post(aCosts, 'finance', receipt, 'pay-first'), 201);
  assert.equal(initial.account.duePence, 0);
  const replay = await d.post(aCosts, 'finance', receipt, 'pay-first');
  assert.deepEqual(expect(replay, 201), initial);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  fault(await d.post(aCosts, 'finance', receipt, 'other-command'), 409, 'BOOKING_EXISTS');
  expect(await decision(d, b, bOffer.id, 'hazel'), 200);
  fault(await d.post(`/projects/${b}/costs`, 'finance', receipt), 409, 'BOOKING_EXISTS');
  const refund = { ...receipt, bookingRef: 'shared-refund-1', direction: 'refund', receiptRef: receipt.bookingRef, pence: 201 };
  expect(await d.post(aCosts, 'finance', refund), 201);
  fault(await d.post(aCosts, 'finance', { ...refund, bookingRef: 'bad-refund', pence: aShare }),
    409, 'EXCESS_REFUND');
  const after = expect(await d.get(viewPath, 'finance'), 200);
  assert.equal(after.committedPence, 10001);
  assert.equal(after.heldPence, 0);
  assert.equal(after.receivedPence, aShare);
  assert.equal(after.refundedPence, 201);
  assert.equal(after.duePence, bShare + 201);
  assert.equal(after.availablePence, 0);
  fault(await d.get(viewPath, 'alder'), 403, 'ROLE_FORBIDDEN');
  await d.restart();
  const details = expect(await d.get(`/projects/${a}`, 'alder'), 200);
  assert.equal(details.delivery.costEntries.length, 2);
  assert.equal(details.history.filter((item: { kind: string }) => item.kind === 'cost_booked').length, 2);
  assert.equal(details.delivery.accounts.find((item: { workId: string }) => item.workId === 'shared').duePence, 201);
});

test('工程完工与试运审核有独立证据，退款能阻止尚未核准的正式投产', async context => {
  const d = await desk(context);
  const { a, aOffer } = await sharedConnection(d);
  const aPath = `/projects/${a}`;
  fault(await d.post(aPath + '/milestones', 'engineer', {
    kind: 'protection', on: baseDay, evidence: 'test-results', note: '缺设计和建设记录',
  }), 409, 'MILESTONE_ORDER');
  await logMilestones(d, a);
  d.setDay(finishDay);
  fault(await commissioning(d, a, 'trial', 'run-1'), 409, 'REINFORCEMENT_OPEN');
  fault(await complete(d, 'shared'), 409, 'WORK_PREREQUISITE_OPEN');
  const pending = expect(await d.get(`/grid/works/shared/dependencies/${finishDay}`, 'engineer'), 200);
  assert.deepEqual(pending.openPrerequisites, ['pre']);
  assert.equal(pending.work.availableOn, finishDay);
  expect(await complete(d, 'pre'), 201);
  expect(await complete(d, 'shared'), 201);
  const deps = expect(await d.get(`/grid/works/shared/dependencies/${finishDay}`, 'engineer'), 200);
  assert.deepEqual(deps.openPrerequisites, []);
  assert.equal(deps.work.onRecord.evidence, 'verify-shared');
  fault(await commissioning(d, a, 'formal', 'closeout-1'), 409, 'TRIAL_NOT_APPROVED');
  const trial = expect(await commissioning(d, a, 'trial', 'run-1'), 201);
  fault(await d.post(aPath + `/commissioning/${trial.id}/decision`, 'engineer',
    { decision: 'approve', reason: '不得自己审核' }), 403, 'ROLE_FORBIDDEN');
  expect(await ruling(d, a, trial.id, false), 200);
  fault(await commissioning(d, a, 'trial', 'run-1'), 409, 'EVIDENCE_REUSED');
  const nextTrial = expect(await commissioning(d, a, 'trial', 'run-2'), 201);
  expect(await ruling(d, a, nextTrial.id), 200);
  fault(await commissioning(d, a, 'formal', 'closeout-1'), 409, 'COST_NOT_SETTLED');
  for (const { workId, pence } of aOffer.shares) {
    expect(await d.post(aPath + '/costs', 'finance', {
      bookingRef: `receipt-${workId}`, direction: 'receipt', workId, pence, on: finishDay, reason: '已按约定入账',
    }), 201);
  }
  const formal = expect(await commissioning(d, a, 'formal', 'closeout-1'), 201);
  const refund = { bookingRef: 'refund-one', direction: 'refund', workId: 'shared', pence: 20,
    on: finishDay, receiptRef: 'receipt-shared', reason: '更正一部分收付' };
  expect(await d.post(aPath + '/costs', 'finance', refund), 201);
  fault(await ruling(d, a, formal.id), 409, 'COST_NOT_SETTLED');
  const blocked = expect(await d.get(aPath, 'alder'), 200);
  assert.equal(blocked.status, 'trial_approved');
  assert.equal(blocked.delivery.commissioning.at(-1).state, 'pending');
  assert.deepEqual(blocked.actions.find((item: { action: string }) => item.action === 'review_formal').blockers,
    ['COST_NOT_SETTLED']);
  assert.equal(Object.hasOwn(blocked.delivery.workCompletions[0], 'evidence'), false);
  expect(await d.post(aPath + '/costs', 'finance', {
    bookingRef: 'correction', direction: 'receipt', workId: 'shared', pence: 20, on: finishDay, reason: '更正后收齐',
  }), 201);
  expect(await ruling(d, a, formal.id), 200);
  const commissioned = expect(await d.get(aPath, 'alder'), 200);
  assert.equal(commissioned.status, 'commissioned');
  assert.equal(commissioned.delivery.commissioning.at(-1).decision.actor, 'demo-handover');
  assert.deepEqual(commissioned.actions, []);
  fault(await d.post(aPath + '/costs', 'finance', { ...refund, bookingRef: 'after-formal' }), 409, 'ALREADY_COMMISSIONED');
});
