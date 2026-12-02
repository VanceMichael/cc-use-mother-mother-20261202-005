import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  baseDay, desk, dossier, expect, fault, finishDay, logMilestones, net, quote, decision, reinforced, reviewed, study,
  submitted, fixtureEvidence,
} from './desk.ts';

test('配电柜台从补交、双向排队、占位释放和并发回复走到重启后的正式投产', { timeout: 15000 }, async context => {
  const d = await desk(context);
  expect(await d.request('GET', '/health'), 200);
  expect(await d.post('/grid/versions', 'plan', net()), 201);
  const a = await submitted(d, 'alder', { demand: { importKw: 42, exportKw: 40 } });
  const b = await submitted(d, 'hazel', { feederId: 'west', evidence: [], demand: { importKw: 38, exportKw: 42 } });
  const rejectedId = await submitted(d, 'hazel', { evidence: [fixtureEvidence('land', 'wrong-area')] });
  await reviewed(d, a);
  expect(await d.post(`/projects/${rejectedId}/reviews`, 'review', {
    version: 1, decision: 'reject', reason: '所给合成地块与申请不匹配',
    checks: [{ reference: 'wrong-area', result: 'rejected', reason: '使用范围不符' }],
  }), 201);
  expect(await d.post(`/projects/${b}/reviews`, 'review', {
    version: 1, decision: 'request_evidence', reason: '需要有效建设准备记录', checks: [],
  }), 201);
  const first = await study(d, [a, b, rejectedId]);
  assert.equal(first.results.find((item: { projectId: string }) => item.projectId === b).outcome.reason, 'not_ready');
  d.advance(1);
  const newB = dossier({
    feederId: 'west', demand: { importKw: 38, exportKw: 42 },
    evidence: [fixtureEvidence('construction', 'build-b')],
  });
  expect(await d.post(`/projects/${b}/dossiers`, 'hazel', { baseVersion: 1, ...newB }), 201);
  await reviewed(d, b, ['build-b'], 2);
  const batch = await study(d, [a, b, rejectedId]);
  const chosen = batch.results.find((row: { outcome: { state: string } }) => row.outcome.state === 'allocated');
  const delayed = batch.results.find((row: { outcome: { state: string } }) => row.outcome.state === 'waitlisted');
  assert.deepEqual(delayed.outcome.attempts[0].issue.bottlenecks.map(
    (detail: Record<string, unknown>) => [detail.assetId, detail.direction, detail.shortfallKw]),
  [['line', 'importKw', 10], ['line', 'exportKw', 12]]);
  assert.equal(batch.results.find((row: { projectId: string }) => row.projectId === rejectedId).rank, null);
  const held = expect(await quote(d, chosen.projectId, batch.id, 1), 201);
  const occupied = expect(await d.get(`/grid/feeders/west/headroom/${finishDay}`, 'quote'), 200);
  assert.deepEqual(occupied.network[1].reservationReferences.held, [held.id]);
  assert.equal(occupied.tightest.peak.exportKw.assetId, 'line');
  d.advance(1000);
  const vacant = expect(await d.get(`/grid/feeders/west/headroom/${finishDay}`, 'quote'), 200);
  assert.deepEqual(vacant.network[1].reservationReferences.held, []);
  assert.equal(vacant.network[1].periods.peak.freeKw.importKw, 70);
  const revised = reinforced();
  Object.assign(revised, { baseVersion: 1 });
  revised.works[1].extra = { peak: { importKw: 80, exportKw: 80 }, offPeak: { importKw: 80, exportKw: 80 } };
  expect(await d.post('/grid/versions', 'plan', revised), 201);
  fault(await quote(d, a, first.id), 409, 'STALE_STUDY');
  const update = await study(d, [a, b], 2);
  const offerA = expect(await quote(d, a, update.id), 201);
  const offerB = expect(await quote(d, b, update.id), 201);
  assert.equal(offerA.startsOn, finishDay);
  assert.equal(offerB.startsOn, finishDay);
  const responses = await Promise.all([
    decision(d, a, offerA.id, 'alder', true, 'accept-a'),
    decision(d, b, offerB.id, 'hazel', true, 'accept-b'),
    decision(d, a, offerA.id, 'alder', true, 'accept-a'),
    decision(d, a, offerA.id, 'alder', true, 'accept-a-conflict'),
  ]);
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 200, 200, 409]);
  assert.equal(responses.filter(item => item.headers.get('idempotency-replayed')).length, 1);
  const joint = expect(await d.get('/grid/works/shared/costs', 'finance'), 200);
  assert.equal(joint.committedPence, 10001);
  assert.equal(joint.heldPence, 0);
  assert.equal(joint.reservations.length, 2);
  const bad = structuredClone(revised);
  bad.baseVersion = 2;
  bad.assets.find(asset => asset.id === 'east')!.limits.peak.exportKw = 33;
  fault(await d.post('/grid/versions', 'plan', bad), 409, 'GRID_CAPACITY_CONFLICT');
  const state = expect(await d.get('/grid/versions', 'plan'), 200);
  assert.equal(state.versions.length, 2);
  await d.restart();
  assert.deepEqual(expect(await d.get(`/studies/${batch.id}`, 'plan'), 200), batch);
  const resumed = await decision(d, a, offerA.id, 'alder', true, 'accept-a');
  assert.equal(resumed.headers.get('idempotency-replayed'), 'true');
  assert.equal(expect(resumed, 200).state, 'accepted');
  await logMilestones(d, a);
  d.setDay(finishDay);
  for (const workId of ['pre', 'shared']) {
    expect(await d.post(`/grid/works/${workId}/completion`, 'engineer', {
      gridVersion: 2, on: finishDay, evidence: `done-${workId}`,
    }), 201);
  }
  const projectPath = `/projects/${a}`;
  for (const [index, { workId, pence }] of offerA.shares.entries()) {
    expect(await d.post(projectPath + '/costs', 'finance', {
      bookingRef: `bill-${index}`, workId, direction: 'receipt', pence, on: finishDay, reason: '合成共同工程入账',
    }), 201);
  }
  for (const stage of ['trial', 'formal']) {
    const record = expect(await d.post(projectPath + '/commissioning', 'engineer', {
      stage, on: finishDay, evidence: `evidence-${stage}`, note: '合成投运事实',
    }), 201);
    const approved = await d.post(projectPath + `/commissioning/${record.id}/decision`, 'handover', {
      decision: 'approve', reason: '资料独立审核通过',
    });
    assert.equal(expect(approved, 200).state, 'approved');
  }
  const final = expect(await d.get(projectPath, 'alder'), 200);
  assert.equal(final.status, 'commissioned');
  assert.equal(final.offers.filter((offer: { state: string }) => offer.state === 'accepted').length, 1);
  assert.deepEqual(final.delivery.accounts.map((account: { duePence: number }) => account.duePence), [0, 0]);
  assert.deepEqual(final.history.slice(-2).map((event: { kind: string }) => event.kind),
    ['commission_requested', 'commission_decided']);
  assert.equal(expect(await d.get(`/projects/${b}`, 'hazel'), 200).status, 'in_delivery');
});

function processDesk(context: TestContext, args: string[]) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/src/main.js', ...args],
    { env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const exited = once(child, 'exit');
  async function stop(signal: NodeJS.Signals = 'SIGTERM') {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
    await exited;
  }
  context.after(() => stop());
  async function fetchAddress() {
    const token = await Promise.race([
      once(lines, 'line').then(([line]) => /http:\/\/127\.0\.0\.1:\d+/.exec(String(line))?.[0]),
      exited.then(() => { assert.fail(stderr || '服务提前退出'); }),
      delay(5000, undefined, { ref: false }).then(() => { assert.fail('服务未及时报告监听地址'); }),
    ]);
    assert(token);
    return token;
  }
  return { stop, fetchAddress, exited, errors: () => stderr };
}

test('默认进程接受 PORT 和合成身份，持久化进程中断后重放原回执', { timeout: 15000 }, async context => {
  const demo = processDesk(context, []);
  const demoUrl = await demo.fetchAddress();
  assert.equal((await fetch(demoUrl + '/health')).status, 200);
  const fixturesResponse = await fetch(demoUrl + '/v1/projects', { headers: { authorization: 'Bearer demo-plan' } });
  assert.equal(fixturesResponse.status, 200);
  assert.equal((await fixturesResponse.json()).length, 2);
  await demo.stop();

  const dir = await mkdtemp(join(tmpdir(), 'connections-runtime-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'live.sqlite');
  const rosterPath = join(dir, 'actors.json');
  const localToken = 'test-local-synthetic-bearer-value-longer-than32';
  const roster = { actors: [{ id: 'live-local', role: 'developer', organization: 'local', token: localToken }] };
  await writeFile(rosterPath, JSON.stringify(roster), { mode: 0o600 });
  const args = ['--mode=live', '--db=' + dbPath, '--actors=' + rosterPath];
  const initial = processDesk(context, args);
  let url = await initial.fetchAddress();
  assert.equal((await stat(dbPath)).mode & 0o077, 0);
  const payload = JSON.stringify({ title: '验证写入恢复', ...dossier() });
  const headers = { authorization: `Bearer ${localToken}`, 'idempotency-key': 'create-live', 'content-type': 'application/json' };
  const write = () => fetch(url + '/v1/projects', { method: 'POST', headers, body: payload });
  const response = await write();
  assert.equal(response.status, 201);
  const value = await response.json();
  await initial.stop('SIGKILL');
  const restarted = processDesk(context, args);
  url = await restarted.fetchAddress();
  const replay = await write();
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  assert.deepEqual(await replay.json(), value);
  const result = await fetch(url + '/v1/projects', { headers });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).length, 1);
  await restarted.stop();
});

test('回执落库失败时业务记录和审计同时回滚，一次重试只占位一次', { timeout: 15000 }, async context => {
  const dir = await mkdtemp(join(tmpdir(), 'connections-recovery-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'live.sqlite');
  const rosterPath = join(dir, 'actors.json');
  const demoNames = ['developer', 'reviewer', 'planner', 'offer'];
  const keyFor = (name: string) => `local-synthetic-connection-recovery-key-${name}`;
  await writeFile(rosterPath, JSON.stringify({ actors: demoNames.map(role => ({
    id: role, role, token: keyFor(role), organization: role === 'developer' ? 'recovery' : undefined,
  })) }), { mode: 0o600 });
  const proc = processDesk(context, ['--mode=live', '--db=' + dbPath, '--actors=' + rosterPath]);
  const url = await proc.fetchAddress();
  async function send(role: string, path: string, body?: unknown, key = path) {
    const response = await fetch(url + '/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + keyFor(role), 'idempotency-key': key.replaceAll('/', '-').slice(1) || 'request',
        'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const grid = net({ effectiveFrom: today });
  grid.existing[0].startsOn = today;
  expect(await send('planner', '/grid/versions', grid), 201);
  const payload = { title: '失败回滚项目', ...dossier({
    earliest: tomorrow, latest: tomorrow,
    evidence: [{ kind: 'land', reference: 'lease-recovery', observedOn: today, expiresOn: tomorrow, note: '本地合成材料' }],
  }) };
  const id = expect(await send('developer', '/projects', payload), 201).project.id;
  expect(await send('reviewer', `/projects/${id}/reviews`, {
    version: 1, decision: 'approve', reason: '准备度已独立核对',
    checks: [{ reference: 'lease-recovery', result: 'verified', reason: '材料足以证明准备情况' }],
  }), 201);
  const ready = expect(await send('planner', '/studies', { title: '回滚场景', gridVersion: 1, candidates: [id] }), 201);
  const sql = new DatabaseSync(dbPath);
  try {
    sql.exec(`CREATE TRIGGER fail_quote BEFORE INSERT ON commands WHEN NEW.actor = 'offer'
      BEGIN SELECT RAISE(ABORT, '模拟回执存储故障'); END`);
    const issue = { studyId: ready.id, validSeconds: 30, conditions: '本地接入约定' };
    fault(await send('offer', `/projects/${id}/offers`, issue), 500, 'INTERNAL_ERROR');
    const rollback = expect(await send('developer', `/projects/${id}`), 200);
    assert.deepEqual(rollback.offers, []);
    assert.equal(rollback.history.some((event: { kind: string }) => event.kind === 'offer_held'), false);
    sql.exec('DROP TRIGGER fail_quote');
    const success = expect(await send('offer', `/projects/${id}/offers`, issue), 201);
    assert.equal(success.state, 'held');
    const retried = await send('offer', `/projects/${id}/offers`, issue);
    assert.equal(retried.headers.get('idempotency-replayed'), 'true');
    assert.deepEqual(expect(retried, 201), success);
    const final = expect(await send('developer', `/projects/${id}`), 200);
    assert.equal(final.offers.length, 1);
    assert.equal(final.history.filter((event: { kind: string }) => event.kind === 'offer_held').length, 1);
  } finally {
    sql.close();
  }
  await proc.stop();
});
