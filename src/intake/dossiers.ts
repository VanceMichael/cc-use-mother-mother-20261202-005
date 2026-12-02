import { day, ensure, fields, id, integer, list, object, oneOf, power, string, unique } from '../contracts.ts';
import type { Actor, Input, Power } from '../contracts.ts';
import { identifier } from '../storage/database.ts';
import type { DeskDatabase } from '../storage/database.ts';

const projectTypes = ['generation', 'storage', 'demand'] as const;
const evidenceKinds = ['land', 'construction', 'strategy'] as const;
type EvidenceKind = typeof evidenceKinds[number];
type Evidence = { kind: EvidenceKind; reference: string; observedOn: string; expiresOn: string; note: string };
type EvidenceCheck = { kind: EvidenceKind; reference: string; result: 'verified' | 'rejected'; reason: string };
export type Priority = 'standard' | 'strategic';
export type Project = {
  id: string;
  organization: string;
  title: string;
  version: number;
  createdAt: number;
};
export type Dossier = {
  projectId: string;
  version: number;
  location: string;
  feederId: string;
  technology: typeof projectTypes[number];
  demand: Power;
  earliest: string;
  latest: string;
  evidence: Evidence[];
  submittedBy: string;
  submittedAt: number;
};
export type Review = {
  id: string;
  projectId: string;
  version: number;
  outcome: 'awaiting_evidence' | 'rejected' | 'ready';
  priority: Priority | null;
  basis: EvidenceCheck[];
  reason: string;
  reviewer: string;
  at: number;
  eligibleUntil: string | null;
};

function parseEvidence(raw: unknown): Evidence {
  const input = object(raw, '准备材料');
  fields(input, ['kind', 'reference', 'observedOn', 'expiresOn', 'note']);
  const observedOn = day(input.observedOn, '材料日期');
  const expiresOn = day(input.expiresOn, '材料截止日');
  ensure(observedOn <= expiresOn, 400, 'EVIDENCE_INTERVAL', '材料日期晚于截止日');
  return {
    kind: oneOf(input.kind, evidenceKinds, '材料类别'),
    reference: id(input.reference, '本地材料编号'),
    observedOn,
    expiresOn,
    note: string(input.note, '材料说明', 600),
  };
}

function readDossier(input: Input, project: Project, actor: Actor, now: number): Dossier {
  const earliest = day(input.earliest, '最早投产日');
  const latest = day(input.latest, '最迟投产日');
  ensure(earliest <= latest, 400, 'WINDOW_ORDER', '投产窗口的起止日期顺序错误');
  const demand = power(input.demand, '申报容量');
  ensure(demand.importKw + demand.exportKw > 0, 400, 'ZERO_DEMAND', '至少申报一个方向的容量');
  const evidence = unique(list(input.evidence, '准备材料', parseEvidence, 30),
    item => item.reference, '准备材料编号');
  return {
    projectId: project.id,
    version: project.version,
    location: string(input.location, '项目地点'),
    feederId: id(input.feederId, '馈线标识'),
    technology: oneOf(input.technology, projectTypes, '项目技术'),
    demand, earliest, latest, evidence,
    submittedBy: actor.id,
    submittedAt: now,
  };
}

const dossierFields = ['location', 'feederId', 'technology', 'demand', 'earliest', 'latest', 'evidence'];

export function projectFor(db: DeskDatabase, projectId: string, actor: Actor): Project {
  const project = db.must<Project>('projects', projectId, '项目');
  ensure(actor.role !== 'developer' || actor.organization === project.organization,
    404, 'NOT_FOUND', '未找到项目');
  return project;
}

export function dossierFor(db: DeskDatabase, project: Project, version = project.version) {
  return db.must<Dossier>('dossiers', `${project.id}:${version}`, '申报版本');
}

export function reviewFor(db: DeskDatabase, project: Project) {
  return db.get<Review>('reviews', `${project.id}:${project.version}`);
}

export function createProject(db: DeskDatabase, input: Input, actor: Actor, now: number) {
  fields(input, ['title', ...dossierFields]);
  const organization = actor.organization;
  ensure(organization, 403, 'DEVELOPER_SCOPE', '开发商身份需要组织归属');
  const project: Project = {
    id: identifier('project'),
    organization,
    title: string(input.title, '项目名称'),
    version: 1,
    createdAt: now,
  };
  const dossier = readDossier(input, project, actor, now);
  db.insert('projects', project.id, organization, project);
  db.insert('dossiers', `${project.id}:1`, project.id, dossier);
  db.audit(project.id, 'dossier_submitted', actor, now, '1', {
    feederId: dossier.feederId, evidenceReferences: dossier.evidence.map(item => item.reference),
  });
  return { project, dossier };
}

export function reviseProject(db: DeskDatabase, project: Project, input: Input, actor: Actor, now: number) {
  fields(input, ['baseVersion', ...dossierFields]);
  const baseVersion = integer(input.baseVersion, '原申报版本', 1, Number.MAX_SAFE_INTEGER);
  ensure(project.version === baseVersion, 409, 'STALE_DOSSIER', '申报版本已经变化',
    { currentVersion: project.version });
  const next = { ...project, version: baseVersion + 1 };
  const dossier = readDossier(input, next, actor, now);
  db.replace('projects', next.id, next);
  db.insert('dossiers', `${next.id}:${next.version}`, next.id, dossier);
  db.audit(next.id, 'dossier_revised', actor, now, String(next.version), {
    supersedes: baseVersion, evidenceReferences: dossier.evidence.map(item => item.reference),
  });
  return { project: next, dossier };
}

export function reviewDossier(db: DeskDatabase, project: Project, input: Input, actor: Actor, now: number, today: string) {
  fields(input, ['version', 'decision', 'checks', 'reason']);
  const version = integer(input.version, '审查版本', 1, Number.MAX_SAFE_INTEGER);
  ensure(project.version === version, 409, 'STALE_DOSSIER', '只能审查当前材料版本');
  ensure(!reviewFor(db, project), 409, 'ALREADY_REVIEWED', '此版本已经作出决定，请使用新材料版本');
  const dossier = dossierFor(db, project);
  ensure(actor.id !== dossier.submittedBy, 403, 'INDEPENDENT_REVIEW', '材料提交者不可审查自己的材料');
  const submitted = new Map(dossier.evidence.map(evidence => [evidence.reference, evidence]));
  const checks = unique(list(input.checks, '逐项核验', raw => {
    const check = object(raw, '核验项');
    fields(check, ['reference', 'result', 'reason']);
    const reference = id(check.reference, '核验编号');
    const evidence = submitted.get(reference);
    ensure(evidence, 400, 'OUTSIDE_DOSSIER', '只能审核所选版本中的材料', { reference });
    const result = oneOf(check.result, ['verified', 'rejected'] as const, '核验结果');
    if (result === 'verified') {
      ensure(evidence.observedOn <= today && today <= evidence.expiresOn,
        409, 'EVIDENCE_NOT_CURRENT', '材料不在当前有效期内', { reference });
    }
    return { kind: evidence.kind, reference, result, reason: string(check.reason, '核验理由') };
  }, 30), item => item.reference, '核验编号');
  const decision = oneOf(input.decision, ['approve', 'request_evidence', 'reject'] as const, '审查决定');
  const verified = checks.filter(value => value.result === 'verified');
  const validity = (kind: EvidenceKind) => verified.filter(item => item.kind === kind)
    .map(item => submitted.get(item.reference)!.expiresOn).sort().at(-1);
  const land = validity('land');
  const construction = validity('construction');
  const preparation = [land, construction].filter((date): date is string => date !== undefined).sort().at(-1);
  const strategy = validity('strategy');
  ensure(decision !== 'approve' || preparation, 409, 'READINESS_NOT_ESTABLISHED',
    '通过审查需要至少一份经核验的土地或建设材料');
  const priority = decision === 'approve' ? (strategy ? 'strategic' : 'standard') : null;
  const eligibleUntil = preparation && decision === 'approve'
    ? (strategy && strategy < preparation ? strategy : preparation)
    : null;
  const review: Review = {
    id: identifier('review'),
    projectId: project.id,
    version,
    outcome: decision === 'approve' ? 'ready' : decision === 'reject' ? 'rejected' : 'awaiting_evidence',
    priority,
    basis: checks,
    reason: string(input.reason, '审查决定理由'),
    reviewer: actor.id,
    at: now,
    eligibleUntil,
  };
  db.insert('reviews', `${project.id}:${version}`, project.id, review);
  db.audit(project.id, 'readiness_decided', actor, now, review.id, {
    version, outcome: review.outcome, priority, eligibleUntil, reason: review.reason,
  });
  return review;
}

export function isEligible(review: Review | undefined, today: string): review is Review & { outcome: 'ready'; eligibleUntil: string } {
  return review?.outcome === 'ready' && review.eligibleUntil !== null && review.eligibleUntil >= today;
}
