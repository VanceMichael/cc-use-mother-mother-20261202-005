import assert from 'node:assert/strict';
import test from 'node:test';
import {
  desk, expect, fault, net, quota, quote, reviewed, study, submitted, decision, dossier, fixtureEvidence,
} from './desk.ts';

test('两批都可分配时有效占位串行竞争，有效期到点自动释放且原回执可恢复', async context => {
  const d = await desk(context);
  expect(await d.post('/grid/versions', 'plan', net()), 201);
  const a = await submitted(d, 'alder', { demand: { importKw: 50, exportKw: 50 } });
  const b = await submitted(d, 'hazel', { feederId: 'west', demand: { importKw: 50, exportKw: 50 } });
  await reviewed(d, a);
  await reviewed(d, b);
  const proposal = await study(d, [a]);
  const other = await study(d, [b]);
  const inputs = { studyId: proposal.id, validSeconds: 1, conditions: '合成线路接入' };
  const first = d.post(`/projects/${a}/offers`, 'quote', inputs, 'first-offer');
  const held = expect(await first, 201);
  assert.equal(held.expiresInSeconds, 1);
  fault(await quote(d, b, other.id), 409, 'CAPACITY_CHANGED');
  fault(await d.post(`/projects/${a}/dossiers`, 'alder', { baseVersion: 1, ...dossier() }),
    409, 'RESERVATION_LOCKS_DOSSIER');
  await d.restart();
  d.advance(1000);
  const lookup = expect(await d.get(`/projects/${a}`, 'alder'), 200);
  assert.equal(lookup.offers[0].state, 'expired');
  assert.equal(lookup.offers[0].endedAt, held.expiresAt);
  assert.equal(lookup.history.filter((entry: { kind: string }) => entry.kind === 'offer_expired').length, 1);
  fault(await decision(d, a, held.id, 'alder'), 409, 'OFFER_NOT_HELD');
  const retry = await d.post(`/projects/${a}/offers`, 'quote', inputs, 'first-offer');
  assert.equal(retry.headers.get('idempotency-replayed'), 'true');
  assert.deepEqual(expect(retry, 201), held);
  fault(await quote(d, a, proposal.id), 409, 'STUDY_OFFER_ALREADY_ISSUED');
  const reserve = expect(await quote(d, b, other.id), 201);
  assert.equal(reserve.state, 'held');
  const outcomes = await Promise.all([
    decision(d, b, reserve.id, 'hazel', true, 'accept-once'),
    decision(d, b, reserve.id, 'hazel', true, 'accept-once'),
    decision(d, b, reserve.id, 'hazel', true, 'other-key'),
  ]);
  assert.deepEqual(outcomes.map(reply => reply.status).sort(), [200, 200, 409]);
  assert.equal(outcomes.filter(reply => reply.headers.get('idempotency-replayed') === 'true').length, 1);
  const bView = expect(await d.get(`/projects/${b}`, 'hazel'), 200);
  assert.equal(bView.history.filter((entry: { kind: string }) => entry.kind === 'offer_accepted').length, 1);
  d.advance(3600000);
  fault(await decision(d, b, reserve.id, 'quote', false), 409, 'OFFER_NOT_HELD');
  assert.equal(expect(await d.get(`/projects/${b}`, 'hazel'), 200).offers[0].state, 'accepted');
  assert.equal((await study(d, [a])).results[0].outcome.state, 'waitlisted');
});

test('具有兼容网架变化的已发报价仍可接受，旧研究不能签发新报价', async context => {
  const d = await desk(context);
  expect(await d.post('/grid/versions', 'plan', net()), 201);
  const a = await submitted(d, 'alder');
  const b = await submitted(d, 'hazel', { feederId: 'west' });
  await reviewed(d, a);
  await reviewed(d, b);
  const batch = await study(d, [a, b]);
  const held = expect(await quote(d, a, batch.id), 201);
  const dangerous = net({ baseVersion: 1, lineImport: 35, lineExport: 60 });
  const details = fault(await d.post('/grid/versions', 'plan', dangerous, 'revision-2'), 409, 'GRID_CAPACITY_CONFLICT');
  assert.ok(details.bottlenecks.some((item: { direction: string }) => item.direction === 'importKw'));
  const versionsBefore = expect(await d.get('/grid/versions', 'plan'), 200);
  assert.deepEqual(versionsBefore.versions.map((version: { version: number }) => version.version), [1]);
  const alternative = net({ baseVersion: 1, lineImport: 100, lineExport: 95 });
  const annex = { id: 'annex', kind: 'line', name: '另一上游线路', parentId: 'station', limits: quota(150, 150) };
  alternative.assets.push(annex);
  alternative.assets.find(asset => asset.id === 'east')!.parentId = 'annex';
  fault(await d.post('/grid/versions', 'plan', alternative), 409, 'PROMISED_PATH_CHANGED');
  alternative.assets.find(asset => asset.id === 'east')!.parentId = 'line';
  assert.equal(expect(await d.post('/grid/versions', 'plan', alternative, 'revision-2'), 201).version, 2);
  fault(await quote(d, b, batch.id), 409, 'STALE_STUDY');
  const accepted = expect(await decision(d, a, held.id, 'alder'), 200);
  assert.equal(accepted.gridVersion, 1);
  assert.deepEqual(accepted.demand, { importKw: 30, exportKw: 30 });
  const view = expect(await d.get(`/projects/${a}`, 'alder'), 200);
  assert.equal(view.studies[0].staleGrid, true);
  assert.equal(view.offers[0].state, 'accepted');
  assert.deepEqual(view.offers[0].path, ['east', 'line', 'station']);
});

test('主动撤回立刻释放容量，保留截止时间和办理人历史', async context => {
  const d = await desk(context);
  expect(await d.post('/grid/versions', 'plan', net()), 201);
  const a = await submitted(d, 'alder', { evidence: [fixtureEvidence('land', 'lease-a', '2026-06-03')] });
  await reviewed(d, a);
  const batch = await study(d, [a]);
  fault(await quote(d, a, batch.id, 604800), 409, 'OFFER_TOO_LONG');
  const held = expect(await quote(d, a, batch.id), 201);
  fault(await decision(d, a, held.id, 'quote'), 403, 'DEVELOPER_ACCEPTS');
  const closed = expect(await decision(d, a, held.id, 'quote', false), 200);
  assert.equal(closed.state, 'withdrawn');
  assert.equal(closed.endedBy, 'demo-quote');
  assert.equal(closed.expiresAt, held.expiresAt);
  fault(await decision(d, a, held.id, 'alder'), 409, 'OFFER_NOT_HELD');
  const revision = expect(await d.post(`/projects/${a}/dossiers`, 'alder', { baseVersion: 1, ...dossier() }), 201);
  assert.equal(revision.project.version, 2);
  const view = expect(await d.get(`/projects/${a}`, 'alder'), 200);
  assert.equal(view.studies[0].staleDossier, true);
  assert.equal(view.offers[0].state, 'withdrawn');
  assert.equal(view.actions.some((item: { action: string }) => item.action === 'review_dossier'), true);
});

test('新网架不能以未约定的新工程替代已经承诺的基础容量', async context => {
  const d = await desk(context);
  expect(await d.post('/grid/versions', 'plan', net()), 201);
  const project = await submitted(d, 'alder', { demand: { importKw: 50, exportKw: 50 } });
  await reviewed(d, project);
  const selection = await study(d, [project]);
  const offer = expect(await quote(d, project, selection.id), 201);
  expect(await decision(d, project, offer.id, 'alder'), 200);
  const patched = net({ baseVersion: 1, lineImport: 40, lineExport: 40 });
  patched.works.push({
    id: 'future-replacement', name: '未经原报价约定的替代工程', assetId: 'line',
    inServiceOn: '2026-06-05', prerequisites: [], extra: quota(50, 50), budgetPence: 6000,
  });
  const result = fault(await d.post('/grid/versions', 'plan', patched), 409, 'UNFUNDED_CAPACITY_CHANGE');
  assert.deepEqual(result.excludedWorkIds, ['future-replacement']);
  assert.equal(result.reference, offer.id);
  assert.equal(result.issue.bottlenecks[0].assetId, 'line');
  assert.equal(expect(await d.get('/grid/versions', 'plan'), 200).versions.length, 1);
  const after = expect(await d.get(`/projects/${project}`, 'alder'), 200);
  assert.deepEqual(after.offers[0].workIds, []);
  assert.equal(after.offers[0].state, 'accepted');
});

test('既有未完工增容计划也不能悄悄变成单份报价新增的投运条件', async context => {
  const d = await desk(context);
  const grid = net();
  grid.works.push({
    id: 'known-project', name: '长期扩建工程', assetId: 'line', inServiceOn: '2026-06-05',
    prerequisites: [], extra: quota(25, 25), budgetPence: 15000,
  });
  expect(await d.post('/grid/versions', 'plan', grid), 201);
  const project = await submitted(d, 'alder', { demand: { importKw: 50, exportKw: 50 } });
  await reviewed(d, project);
  const selection = await study(d, [project]);
  const offer = expect(await quote(d, project, selection.id), 201);
  assert.deepEqual(offer.workIds, []);
  expect(await decision(d, project, offer.id, 'alder'), 200);
  grid.baseVersion = 1;
  grid.assets.find(asset => asset.id === 'line')!.limits = quota(55, 55);
  const insufficiency = fault(await d.post('/grid/versions', 'plan', grid), 409, 'UNFUNDED_CAPACITY_CHANGE');
  assert.deepEqual(insufficiency.excludedWorkIds, ['known-project']);
  assert.equal(insufficiency.issue.bottlenecks[0].shortfallKw, 5);
  const unchanged = expect(await d.get(`/projects/${project}`, 'alder'), 200);
  assert.equal(unchanged.offers[0].state, 'accepted');
  assert.equal(unchanged.offers[0].gridVersion, 1);
});
