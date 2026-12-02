import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { Existing } from '../src/grid/versions.ts';
import type { TestContext } from 'node:test';
import { DeskDatabase } from '../src/storage/database.ts';
import { Identities } from '../src/http/identity.ts';
import { deskServer } from '../src/http/server.ts';

export const baseDay = '2026-06-01';
export const readinessEnd = '2026-07-01';
export const finishDay = '2026-06-05';

export const actors = {
  alder: 'demo-alder', hazel: 'demo-hazel', review: 'demo-review', plan: 'demo-plan',
  quote: 'demo-quote', engineer: 'demo-engineering', finance: 'demo-accounts', handover: 'demo-handover',
};
export type ActorKey = keyof typeof actors;
export const roster = JSON.parse(await readFile(new URL('../../fixtures/actors.json', import.meta.url), 'utf8'));
const identities = new Identities(roster, true);

export async function desk(context: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'connection-test-'));
  const path = join(dir, 'cases.sqlite');
  let clock = Date.parse(baseDay + 'T09:00:00Z');
  let server: Server | undefined;
  let db: DeskDatabase | undefined;
  let url: string;
  const failures: unknown[] = [];
  async function start() {
    db = new DeskDatabase(path);
    server = deskServer(db, identities, { clock: () => clock, onError: error => { failures.push(error); } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    url = `http://127.0.0.1:${address.port}`;
  }
  async function stop() {
    if (server) {
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server = undefined;
      db!.close();
      db = undefined;
    }
  }
  context.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  await start();
  async function request(method: string, path: string, actor?: ActorKey, input?: unknown, key: string = randomUUID()) {
    const headers: Record<string, string> = {};
    if (actor) headers.authorization = `Bearer ${actors[actor]}`;
    if (input !== undefined) {
      headers['content-type'] = 'application/json';
      headers['idempotency-key'] = key;
    }
    const response = await fetch(url + path, { method, headers, body: input === undefined ? undefined : JSON.stringify(input) });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  return {
    request,
    post: (path: string, actor: ActorKey, input: unknown, key?: string) => request('POST', '/v1' + path, actor, input, key),
    get: (path: string, actor: ActorKey) => request('GET', '/v1' + path, actor),
    advance: (milliseconds: number) => { clock += milliseconds; },
    setDay: (day: string) => { clock = Date.parse(day + 'T09:00:00Z'); },
    now: () => clock,
    restart: async () => { await stop(); await start(); },
    address: () => url,
    databasePath: path,
  };
}

export type Desk = Awaited<ReturnType<typeof desk>>;
export type Reply = Awaited<ReturnType<Desk['post']>>;

export function expect(reply: Reply, status: number) {
  assert.equal(reply.status, status, JSON.stringify(reply.data));
  return reply.data;
}

export function fault(reply: Reply, status: number, code: string) {
  const body = expect(reply, status);
  assert.equal(body.error.code, code);
  return body.error.details;
}

export function fixtureEvidence(kind: 'land' | 'strategy' | 'construction', reference: string, expiresOn = readinessEnd) {
  return { kind, reference, observedOn: '2026-05-25', expiresOn, note: '合成材料登记' };
}

export function dossier(overrides: Record<string, unknown> = {}) {
  return {
    location: '合成地块 12', feederId: 'east', technology: 'storage',
    demand: { importKw: 30, exportKw: 30 },
    earliest: '2026-06-05', latest: '2026-06-08', evidence: [fixtureEvidence('land', 'lease-a')],
    ...overrides,
  };
}

export async function submitted(d: Desk, actor: 'alder' | 'hazel', override: Record<string, unknown> = {}) {
  const input = { title: '合成经营项目', ...dossier(override) };
  const reply = await d.post('/projects', actor, input);
  return expect(reply, 201).project.id as string;
}

export async function reviewed(d: Desk, projectId: string, refs = ['lease-a'], version = 1) {
  return expect(await d.post(`/projects/${projectId}/reviews`, 'review', {
    version, decision: 'approve', reason: '经营地块证据已核对',
    checks: refs.map(reference => ({ reference, result: 'verified', reason: '材料编号与合成事实一致' })),
  }), 201);
}

export function quota(importKw: number, exportKw: number, offImport = importKw, offExport = exportKw) {
  return { peak: { importKw, exportKw }, offPeak: { importKw: offImport, exportKw: offExport } };
}

export function net(options: { lineImport?: number; lineExport?: number; baseVersion?: number; effectiveFrom?: string } = {}) {
  return {
    baseVersion: options.baseVersion ?? 0, effectiveFrom: options.effectiveFrom ?? baseDay,
    assumption: '合成情景演算的径向网络',
    assets: [
      { id: 'station', kind: 'station', name: '合成站点', parentId: null, limits: quota(180, 180) },
      { id: 'line', kind: 'line', name: '两馈线共用线路', parentId: 'station',
        limits: quota(options.lineImport ?? 80, options.lineExport ?? 80, 120, 120) },
      { id: 'east', kind: 'feeder', name: '合成东线', parentId: 'line', limits: quota(70, 70) },
      { id: 'west', kind: 'feeder', name: '合成西线', parentId: 'line', limits: quota(70, 70) },
    ],
    existing: [
      { id: 'legacy-load', feederId: 'east', startsOn: '2026-05-01', endsOn: null,
        demand: { importKw: 10, exportKw: 10 } },
    ] as Existing[],
    works: [] as Record<string, unknown>[],
  };
}

export function reinforced() {
  const grid = net({ lineImport: 20, lineExport: 20 });
  grid.works.push(
    { id: 'pre', name: '上级保护工程', assetId: 'station', inServiceOn: finishDay,
      prerequisites: [], extra: quota(0, 0), budgetPence: 2001 },
    { id: 'shared', name: '共同线路增容工程', assetId: 'line', inServiceOn: '2026-06-03',
      prerequisites: ['pre'], extra: quota(70, 70), budgetPence: 10001 },
  );
  return grid;
}

export async function study(d: Desk, candidates: string[], gridVersion = 1) {
  return expect(await d.post('/studies', 'plan', { candidates, gridVersion, title: '当前候选共同研究' }), 201);
}

export async function quote(d: Desk, projectId: string, studyId: string, validSeconds = 3600) {
  return d.post(`/projects/${projectId}/offers`, 'quote', {
    studyId, validSeconds, conditions: '按核定接入点施工，完成约定的保护工程',
  });
}

export function decision(d: Desk, projectId: string, offerId: string, actor: ActorKey, accept = true, key?: string) {
  return d.post(`/projects/${projectId}/offers/${offerId}/decision`, actor,
    { decision: accept ? 'accept' : 'withdraw', reason: '按约定办理回复' }, key);
}

export async function logMilestones(d: Desk, projectId: string, on = baseDay) {
  for (const kind of ['design', 'construction', 'protection']) {
    expect(await d.post(`/projects/${projectId}/milestones`, 'engineer',
      { kind, on, evidence: `sign-${kind}`, note: '本地完成记录' }), 201);
  }
}
