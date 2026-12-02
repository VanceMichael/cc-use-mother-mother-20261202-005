import assert from 'node:assert/strict';
import test from 'node:test';
import { baseDay, desk, dossier, expect, fault, fixtureEvidence, net, reviewed, study, submitted } from './desk.ts';

test('开发商的组织隔离覆盖项目列表、查询和写入，审核角色独立核对材料', async context => {
  const d = await desk(context);
  const projectId = await submitted(d, 'alder');
  const otherId = await submitted(d, 'hazel', { location: '西侧地块' });
  fault(await d.request('GET', '/v1/projects'), 401, 'AUTH_REQUIRED');
  const owned = expect(await d.get('/projects', 'alder'), 200);
  assert.deepEqual(owned.map((item: { id: string }) => item.id), [projectId]);
  assert.equal(expect(await d.get('/projects', 'review'), 200).length, 2);
  fault(await d.get(`/projects/${otherId}`, 'alder'), 404, 'NOT_FOUND');
  fault(await d.post(`/projects/${otherId}/dossiers`, 'alder', {
    baseVersion: 1, ...dossier(),
  }), 404, 'NOT_FOUND');
  fault(await d.post(`/projects/${projectId}/reviews`, 'alder', {
    version: 1, decision: 'approve', reason: '无独立审核',
    checks: [{ reference: 'lease-a', result: 'verified', reason: '不应允许' }],
  }), 403, 'ROLE_FORBIDDEN');
  const review = await reviewed(d, projectId);
  assert.equal(review.priority, 'standard');
  assert.equal(review.reviewer, 'demo-review');
  const view = expect(await d.get(`/projects/${projectId}`, 'alder'), 200);
  assert.equal(view.status, 'ready');
  assert.deepEqual(view.evidenceScope.dossierVersions, [1]);
  assert.deepEqual(view.history.map((event: { kind: string }) => event.kind), ['dossier_submitted', 'readiness_decided']);
});

test('补交改变适用准备度，审查只可引用当前版本已有的材料', async context => {
  const d = await desk(context);
  const projectId = await submitted(d, 'hazel', { evidence: [] });
  fault(await d.post(`/projects/${projectId}/reviews`, 'review',
    { version: 1, decision: 'approve', checks: [], reason: '未提供材料' }),
  409, 'READINESS_NOT_ESTABLISHED');
  const waiting = expect(await d.post(`/projects/${projectId}/reviews`, 'review',
    { version: 1, decision: 'request_evidence', checks: [], reason: '缺可核验土地证明' }), 201);
  assert.equal(waiting.outcome, 'awaiting_evidence');
  const strategy = fixtureEvidence('strategy', 'strategy-h', '2026-06-10');
  const result = expect(await d.post(`/projects/${projectId}/dossiers`, 'hazel', {
    baseVersion: 1, ...dossier({ evidence: [fixtureEvidence('construction', 'build-h'), strategy] }),
  }), 201);
  assert.equal(result.project.version, 2);
  fault(await d.post(`/projects/${projectId}/dossiers`, 'hazel', { baseVersion: 1, ...dossier() }),
    409, 'STALE_DOSSIER');
  fault(await d.post(`/projects/${projectId}/reviews`, 'review', {
    version: 2, decision: 'approve', reason: '引用不在当前版本中的编号',
    checks: [{ reference: 'lease-a', result: 'verified', reason: '旧版本材料' }],
  }), 400, 'OUTSIDE_DOSSIER');
  const approved = await reviewed(d, projectId, ['build-h', 'strategy-h'], 2);
  assert.equal(approved.priority, 'strategic');
  assert.equal(approved.eligibleUntil, '2026-06-10');
  d.setDay('2026-06-11');
  const view = expect(await d.get(`/projects/${projectId}`, 'hazel'), 200);
  assert.equal(view.status, 'evidence_expired');
  assert.deepEqual(view.reviews.map((item: { outcome: string }) => item.outcome), ['awaiting_evidence', 'ready']);
  assert.deepEqual(view.dossiers[0].evidence, []);
  assert.equal(view.dossiers[1].evidence[1].reference, 'strategy-h');
  assert.equal(view.actions.some((item: { action: string }) => item.action === 'issue_offer'), false);
});

test('拒绝证据及材料区间错误保留不同业务结果', async context => {
  const d = await desk(context);
  fault(await d.post('/projects', 'alder', { title: '无有效日期项目', ...dossier({ earliest: '2026-02-30' }) }),
    400, 'INVALID_DATE');
  const projectId = await submitted(d, 'alder', { evidence: [
    { ...fixtureEvidence('land', 'lease-p'), observedOn: '2026-06-20', expiresOn: '2026-06-30' },
  ] });
  fault(await d.post(`/projects/${projectId}/reviews`, 'review', {
    version: 1, decision: 'approve', reason: '尚未签署',
    checks: [{ reference: 'lease-p', result: 'verified', reason: '日期尚未来到' }],
  }), 409, 'EVIDENCE_NOT_CURRENT');
  const reject = expect(await d.post(`/projects/${projectId}/reviews`, 'review', {
    version: 1, decision: 'reject', reason: '文件签署状态与申请不符',
    checks: [{ reference: 'lease-p', result: 'rejected', reason: '未生效' }],
  }), 201);
  assert.equal(reject.priority, null);
  assert.equal(reject.basis[0].result, 'rejected');
  expect(await d.post('/grid/versions', 'plan', net({ effectiveFrom: baseDay })), 201);
  const batch = await study(d, [projectId]);
  assert.deepEqual(batch.results[0].outcome, { state: 'excluded', reason: 'not_ready' });
  const history = expect(await d.get(`/projects/${projectId}`, 'alder'), 200).history;
  assert.equal(history.length, 3);
  assert.equal(history[1].facts.outcome, 'rejected');
  assert.equal(history[2].facts.outcome, 'excluded');
});

test('请求契约处理无效媒体类型、超限输入及同操作键冲突', async context => {
  const d = await desk(context);
  const address = d.address() + '/v1/projects';
  const headers = { authorization: 'Bearer demo-alder', 'idempotency-key': 'persisted-key' };
  let response = await fetch(address, { method: 'POST', headers, body: '{}' });
  assert.equal(response.status, 415);
  response = await fetch(address, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{"title":',
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'INVALID_JSON');
  response = await fetch(address, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: ' '.repeat(262145),
  });
  assert.equal(response.status, 413);
  const input = { title: '规范化重试', ...dossier() };
  const initial = expect(await d.post('/projects', 'alder', input, 'persisted-key'), 201);
  const reordered = Object.fromEntries(Object.entries(input).reverse());
  const replay = await d.post('/projects', 'alder', reordered, 'persisted-key');
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  assert.deepEqual(expect(replay, 201), initial);
  fault(await d.post('/projects', 'alder', { ...input, title: '不同请求' }, 'persisted-key'), 409, 'KEY_REUSED');
  assert.equal(expect(await d.get('/projects', 'alder'), 200).length, 1);
});
