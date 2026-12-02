import { ensure, id } from '../contracts.ts';
import type { Actor, Input, Role } from '../contracts.ts';
import type { DeskDatabase } from '../storage/database.ts';
import { createProject, projectFor, reviseProject, reviewDossier } from '../intake/dossiers.ts';
import type { Project } from '../intake/dossiers.ts';
import { caseView } from '../intake/case-view.ts';
import { buildGrid, completeWork, grids, gridOn, preserveCompletedWorks } from '../grid/versions.ts';
import type { WorkCompletion } from '../grid/versions.ts';
import { feederHeadroom, workDependencies } from '../grid/operations-view.ts';
import { startStudy } from '../grid/studies.ts';
import type { Study } from '../grid/studies.ts';
import { acceptedOffer, activeOffers, currentOffer, offerView, projectOffers, protectReservations } from '../agreements/reservations.ts';
import { issueOffer, respondToOffer } from '../agreements/offers.ts';
import { bookCost, sharedWorkAccount } from '../delivery/costs.ts';
import type { CostEntry } from '../delivery/costs.ts';
import { decideCommission, recordMilestone, requestCommission } from '../delivery/commissioning.ts';

type Handler = (context: Context) => unknown;
export type Context = {
  db: DeskDatabase;
  actor: Actor;
  now: number;
  today: string;
  input: Input;
  params: Record<string, string>;
};
type Route = {
  method: 'GET' | 'POST';
  path: string;
  roles: readonly Role[] | 'all';
  status: number;
  run: Handler;
};

function get(path: string, roles: Route['roles'], run: Handler): Route {
  return { method: 'GET', path, roles, status: 200, run };
}

function post(path: string, roles: Route['roles'], status: number, run: Handler): Route {
  return { method: 'POST', path, roles, status, run };
}

function project(context: Context) {
  return projectFor(context.db, context.params.projectId, context.actor);
}

function agreement(context: Context) {
  return acceptedOffer(context.db, project(context).id);
}

function publishGrid({ db, input, actor, now, today }: Context) {
  const versions = grids(db);
  const proposed = buildGrid(input, versions, actor, now, today);
  preserveCompletedWorks(db, proposed, versions);
  protectReservations(db, versions, proposed, now);
  return db.insert('grids', String(proposed.version), 'network', proposed);
}

const routes: Route[] = [
  get('/projects', 'all', ({ db, actor }) => db.all<Project>('projects',
    actor.role === 'developer' ? actor.organization : undefined)),
  post('/projects', ['developer'], 201, ({ db, input, actor, now }) => createProject(db, input, actor, now)),
  get('/projects/:projectId', 'all', context =>
    caseView(context.db, project(context), context.actor, context.now, context.today)),
  post('/projects/:projectId/dossiers', ['developer'], 201, context => {
    const { db, input, actor, now } = context;
    const record = project(context);
    ensure(!currentOffer(projectOffers(db, record.id), now), 409, 'RESERVATION_LOCKS_DOSSIER',
      '有效占位或容量承诺锁定申报版本');
    return reviseProject(db, record, input, actor, now);
  }),
  post('/projects/:projectId/reviews', ['reviewer'], 201, context =>
    reviewDossier(context.db, project(context), context.input, context.actor, context.now, context.today)),
  get('/grid/versions', ['planner', 'offer', 'engineer', 'commissioner'], ({ db, today }) => {
    const versions = grids(db);
    return { effectiveVersion: gridOn(versions, today)?.version ?? null, versions };
  }),
  post('/grid/versions', ['planner'], 201, publishGrid),
  get('/grid/feeders/:feederId/headroom/:on', ['planner', 'offer'], ({ db, params, now, today }) =>
    feederHeadroom(db, params.feederId, params.on, now, today)),
  get('/grid/works/:workId/dependencies/:on', ['planner', 'engineer', 'commissioner'], ({ db, params }) =>
    workDependencies(db, params.workId, params.on)),
  get('/grid/works/:workId/costs', ['planner', 'offer', 'finance'], ({ db, params, now }) => {
    const grid = [...grids(db)].reverse().find(item => item.works.some(work => work.id === params.workId));
    const work = grid?.works.find(item => item.id === params.workId);
    ensure(grid && work, 404, 'NOT_FOUND', '未找到共同工程');
    return sharedWorkAccount({ workId: work.id, gridVersion: grid.version, budgetPence: work.budgetPence, name: work.name },
      activeOffers(db, now), db.all<CostEntry>('costEntries'));
  }),
  get('/grid/work-completions', ['planner', 'engineer', 'commissioner'], ({ db }) =>
    db.all<WorkCompletion>('workCompletions')),
  post('/grid/works/:workId/completion', ['engineer'], 201, ({ db, params, input, actor, today }) =>
    completeWork(db, params.workId, input, actor, today)),
  get('/studies/:studyId', ['planner', 'offer'], ({ db, params }) =>
    db.must<Study>('studies', params.studyId, '研究批次')),
  post('/studies', ['planner'], 201, ({ db, input, actor, now, today }) => startStudy(db, input, actor, now, today)),
  post('/projects/:projectId/offers', ['offer'], 201, context =>
    offerView(issueOffer(context.db, project(context), context.input, context.actor, context.now, context.today), context.now)),
  post('/projects/:projectId/offers/:offerId/decision', ['developer', 'offer'], 200, context =>
    offerView(respondToOffer(context.db, project(context), context.params.offerId, context.input, context.actor,
      context.now), context.now)),
  post('/projects/:projectId/milestones', ['engineer'], 201, context =>
    recordMilestone(context.db, agreement(context), context.input, context.actor, context.now, context.today)),
  post('/projects/:projectId/costs', ['finance'], 201, context =>
    bookCost(context.db, agreement(context), context.input, context.actor, context.now, context.today)),
  post('/projects/:projectId/commissioning', ['engineer'], 201, context =>
    requestCommission(context.db, agreement(context), context.input, context.actor, context.now, context.today)),
  post('/projects/:projectId/commissioning/:commissionId/decision', ['commissioner'], 200, context =>
    decideCommission(context.db, agreement(context), context.params.commissionId, context.input, context.actor, context.now)),
];

export function routeFor(method: string, path: string) {
  const parts = path.split('/');
  const permitted = new Set<string>();
  for (const route of routes) {
    const pattern = route.path.split('/');
    if (parts.length !== pattern.length) {
      continue;
    }
    if (!pattern.every((part, index) => part.startsWith(':') || part === parts[index])) {
      continue;
    }
    permitted.add(route.method);
    if (method === route.method) {
      const params: Record<string, string> = {};
      pattern.forEach((part, index) => {
        if (part.startsWith(':')) {
          params[part.slice(1)] = id(parts[index], '路径标识');
        }
      });
      return { route, params };
    }
  }
  ensure(permitted.size === 0, 405, 'METHOD_NOT_ALLOWED', '接口不支持此请求方法', { allow: [...permitted] });
  ensure(false, 404, 'NOT_FOUND', '接口不存在');
}
