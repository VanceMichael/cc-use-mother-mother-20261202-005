import assert from 'node:assert/strict';
import test from 'node:test';
import {
  baseDay, desk, expect, fault, finishDay, fixtureEvidence, net, quota, reviewed, study, submitted, reinforced, quote, decision,
} from './desk.ts';

test('战略准备度调整同批顺序，兄弟馈线的双向流量共同扣减上游', async context => {
  const d = await desk(context);
  expect(await d.post('/grid/versions', 'plan', net()), 201);
  const standard = await submitted(d, 'alder', { demand: { importKw: 40, exportKw: 39 } });
  await reviewed(d, standard);
  d.advance(10);
  const strategic = await submitted(d, 'hazel', {
    feederId: 'west', demand: { importKw: 40, exportKw: 42 },
    evidence: [fixtureEvidence('land', 'lease-h'), fixtureEvidence('strategy', 'strategy-h')],
  });
  await reviewed(d, strategic, ['lease-h', 'strategy-h']);
  const batch = await study(d, [standard, strategic]);
  assert.deepEqual(batch.results.map((item: { projectId: string; rank: number }) => [item.projectId, item.rank]),
    [[strategic, 1], [standard, 2]]);
  assert.deepEqual(batch.results[0].outcome.path, ['west', 'line', 'station']);
  const outcome = batch.results[1].outcome;
  assert.equal(outcome.state, 'waitlisted');
  assert.equal(outcome.attempts[0].issue.kind, 'capacity');
  const shortfall = outcome.attempts[0].issue.bottlenecks;
  assert.deepEqual(shortfall.map(({ assetId, period, direction, shortfallKw }: Record<string, unknown>) =>
    [assetId, period, direction, shortfallKw]), [
    ['line', 'peak', 'importKw', 10],
    ['line', 'peak', 'exportKw', 11],
  ]);
  assert.equal(shortfall[1].alreadyKw, 52);
  assert.equal(shortfall[1].gridVersion, 1);
  const projected = expect(await d.get(`/projects/${standard}`, 'alder'), 200);
  assert.equal(projected.status, 'waitlisted');
  const visible = projected.studies[0].candidate.outcome.attempts[0].issue.bottlenecks[0];
  assert.equal(visible.assetId, 'line');
  assert.equal(Object.hasOwn(visible, 'alreadyKw'), false);
  assert.equal(Object.hasOwn(projected.studies[0], 'results'), false);
  fault(await d.get(`/studies/${batch.id}`, 'alder'), 403, 'ROLE_FORBIDDEN');
});

test('自身馈线限额和非高峰出口额度均参与判断，不发生双向抵消', async context => {
  const d = await desk(context);
  const grid = net({ lineImport: 120, lineExport: 120 });
  grid.assets.find(asset => asset.id === 'east')!.limits = quota(70, 70, 90, 54);
  expect(await d.post('/grid/versions', 'plan', grid), 201);
  const projectId = await submitted(d, 'alder', { demand: { importKw: 61, exportKw: 46 } });
  await reviewed(d, projectId);
  const candidate = (await study(d, [projectId])).results[0];
  const issues = candidate.outcome.attempts[0].issue.bottlenecks;
  assert.equal(issues.length, 2);
  assert.deepEqual(issues.map((item: Record<string, unknown>) => [item.assetId, item.period, item.direction]),
    [['east', 'peak', 'importKw'], ['east', 'offPeak', 'exportKw']]);
  assert.deepEqual(issues.map((item: { shortfallKw: number }) => item.shortfallKw), [1, 2]);
});

test('原有承诺释放日和未来收紧版本决定最早可持续接入日', async context => {
  const d = await desk(context);
  const grid = net({ lineImport: 90, lineExport: 90 });
  grid.existing.push({
    id: 'time-bounded', feederId: 'west', startsOn: baseDay, endsOn: '2026-06-07',
    demand: { importKw: 25, exportKw: 25 },
  });
  expect(await d.post('/grid/versions', 'plan', grid), 201);
  const projectId = await submitted(d, 'alder', { demand: { importKw: 60, exportKw: 60 } });
  await reviewed(d, projectId);
  const first = await study(d, [projectId]);
  assert.equal(first.results[0].outcome.startsOn, '2026-06-07');
  const version = net({ baseVersion: 1, effectiveFrom: '2026-06-10', lineImport: 68, lineExport: 68 });
  expect(await d.post('/grid/versions', 'plan', version), 201);
  const check = expect(await d.get('/grid/versions', 'plan'), 200);
  assert.equal(check.effectiveVersion, 1);
  assert.equal(check.versions.length, 2);
  const final = (await study(d, [projectId], 2)).results[0];
  assert.equal(final.outcome.state, 'waitlisted');
  assert(final.outcome.attempts.some((attempt: { issue: { bottlenecks: { gridVersion: number; on: string }[] } }) =>
    attempt.issue.bottlenecks.some(item => item.gridVersion === 2 && item.on === '2026-06-10')));
  fault(await quote(d, projectId, first.id), 409, 'STALE_STUDY');
  const old = expect(await d.get(`/studies/${first.id}`, 'plan'), 200);
  assert.deepEqual(old, first);
});

test('循环与未知工程依赖拒绝，前置工程的较迟时间影响两个项目和共同预算', async context => {
  const d = await desk(context);
  const grid = reinforced();
  const bad = structuredClone(grid);
  bad.works[0].prerequisites = ['shared'];
  fault(await d.post('/grid/versions', 'plan', bad), 400, 'WORK_CYCLE');
  bad.works[0].prerequisites = ['not-there'];
  fault(await d.post('/grid/versions', 'plan', bad), 400, 'UNKNOWN_PREREQUISITE');
  const good = expect(await d.post('/grid/versions', 'plan', grid), 201);
  assert.equal(good.version, 1);
  const a = await submitted(d, 'alder', { earliest: '2026-06-02' });
  const b = await submitted(d, 'hazel', { feederId: 'west', earliest: '2026-06-02', demand: { importKw: 40, exportKw: 35 } });
  await reviewed(d, a);
  await reviewed(d, b);
  const batch = await study(d, [a, b]);
  const allocations = batch.results.map((item: { outcome: { startsOn: string } }) => item.outcome);
  assert.equal(allocations.length, 2);
  for (const allocation of allocations) {
    assert.equal(allocation.state, 'allocated');
    assert.equal(allocation.startsOn, finishDay);
    assert.deepEqual(allocation.workIds, ['pre', 'shared']);
    assert.deepEqual(allocation.gridVersions, [1]);
  }
  const sharedShares = allocations.map((item: { shares: { workId: string; pence: number }[] }) =>
    item.shares.find(share => share.workId === 'shared')!.pence);
  assert.deepEqual([...sharedShares].sort((x, y) => x - y), [4286, 5715]);
  const reserve = expect(await quote(d, a, batch.id), 201);
  expect(await decision(d, a, reserve.id, 'alder'), 200);
  const rewrite = structuredClone(grid);
  rewrite.baseVersion = 1;
  rewrite.works[0].inServiceOn = '2026-06-08';
  const issue = fault(await d.post('/grid/versions', 'plan', rewrite), 409, 'GRID_CAPACITY_CONFLICT');
  assert.equal(issue.bottlenecks[0].on, finishDay);
  assert.equal(expect(await d.get('/grid/versions', 'plan'), 200).versions.length, 1);
  assert.equal(expect(await d.get(`/projects/${a}`, 'alder'), 200).offers[0].state, 'accepted');
});

test('签发前可以查到容量和材料边界，规划变更不会编辑原始研究回执', async context => {
  const d = await desk(context);
  const grid = net({ lineImport: 80, lineExport: 85 });
  expect(await d.post('/grid/versions', 'plan', grid), 201);
  const a = await submitted(d, 'alder', { demand: { importKw: 55, exportKw: 55 } });
  const b = await submitted(d, 'hazel', { feederId: 'west', demand: { importKw: 40, exportKw: 40 } });
  await reviewed(d, a);
  await reviewed(d, b);
  const referenceA = await study(d, [a]);
  const referenceB = await study(d, [b]);
  const casePath = `/projects/${b}`;
  const available = expect(await d.get(casePath, 'quote'), 200).offerOptions[0];
  assert.equal(available.state, 'available');
  assert.equal(available.studyId, referenceB.id);
  assert(available.maxValidSeconds > 0);
  const hold = expect(await quote(d, a, referenceA.id, 1), 201);
  const blocked = expect(await d.get(casePath, 'quote'), 200);
  assert.deepEqual(blocked.offerOptions, [{ studyId: referenceB.id, state: 'blocked', code: 'CAPACITY_CHANGED' }]);
  assert.deepEqual(blocked.actions.find((item: { action: string }) => item.action === 'issue_offer').blockers,
    ['CAPACITY_CHANGED']);
  const limited = expect(await d.get(casePath, 'hazel'), 200);
  assert.equal(Object.hasOwn(limited, 'offerOptions'), false);
  d.advance(1000);
  assert.equal(expect(await d.get(casePath, 'quote'), 200).offerOptions[0].state, 'available');
  assert.deepEqual(expect(await d.get(`/studies/${referenceB.id}`, 'quote'), 200), referenceB);
  assert.equal(expect(await d.get(`/projects/${a}`, 'alder'), 200).offers[0].endedAt, hold.expiresAt);
});
