import { readFileSync } from 'node:fs';
import { utcDay } from './contracts.ts';
import type { Actor } from './contracts.ts';
import { createProject, reviewDossier } from './intake/dossiers.ts';
import { buildGrid } from './grid/versions.ts';
import { protectReservations } from './agreements/reservations.ts';
import type { DeskDatabase } from './storage/database.ts';

function fixture(name: string) {
  return JSON.parse(readFileSync(new URL(`../../fixtures/${name}.json`, import.meta.url), 'utf8'));
}

export function seedDemo(db: DeskDatabase, now: number) {
  const date = (offset: number) => utcDay(now + offset * 86_400_000);
  db.write(() => {
    const template = fixture('grid');
    const input = {
      ...template, baseVersion: 0, effectiveFrom: date(0),
      works: template.works.map((item: { daysAfterStart: number }) => {
        const { daysAfterStart, ...work } = item;
        return { ...work, inServiceOn: date(daysAfterStart) };
      }),
    };
    const planner: Actor = { id: 'demo-plan', role: 'planner' };
    const grid = buildGrid(input, [], planner, now, date(0));
    protectReservations(db, [], grid, now);
    db.insert('grids', String(grid.version), 'network', grid);
    const first: Actor = { id: 'demo-alder', role: 'developer', organization: 'alder' };
    const second: Actor = { id: 'demo-hazel', role: 'developer', organization: 'hazel' };
    const reviewer: Actor = { id: 'demo-review', role: 'reviewer' };
    const shared = { technology: 'storage', earliest: date(2), latest: date(9), demand: { importKw: 48, exportKw: 48 } };
    const { project } = createProject(db, {
      ...shared, title: '东侧河湾储能', location: '合成地块东 07', feederId: 'feeder-east',
      evidence: [{ kind: 'land', reference: 'alder-land', observedOn: date(-6), expiresOn: date(30), note: '合成地块授权' }],
    }, first, now);
    reviewDossier(db, project, {
      version: 1, decision: 'approve', reason: '合成地块已具备基本准备条件',
      checks: [{ reference: 'alder-land', result: 'verified', reason: '演示台账的地块和申请相符' }],
    }, reviewer, now, date(0));
    createProject(db, {
      ...shared, title: '西侧榛谷储能', location: '合成地块西 12', feederId: 'feeder-west', evidence: [],
    }, second, now);
  });
}
