import { ensure, Fault, fields, id, integer, oneOf, string } from '../contracts.ts';
import type { Actor, Input } from '../contracts.ts';
import { isEligible, reviewFor } from '../intake/dossiers.ts';
import type { Project } from '../intake/dossiers.ts';
import { grids, latestGrid } from '../grid/versions.ts';
import { assessConnection } from '../grid/capacity.ts';
import type { Study } from '../grid/studies.ts';
import { identifier } from '../storage/database.ts';
import type { DeskDatabase } from '../storage/database.ts';
import {
  activeOffers, currentOffer, endOffer, occupation, projectOffers, usedWorkBudget,
} from './reservations.ts';
import type { Offer } from './reservations.ts';

function eligibleAllocation(db: DeskDatabase, project: Project, study: Study, now: number, today: string) {
  const candidate = study.results.find(item => item.projectId === project.id);
  ensure(candidate?.outcome.state === 'allocated', 409, 'NO_ALLOCATION', '研究没有给此项目分配容量');
  const { outcome } = candidate;
  const versions = grids(db);
  ensure(latestGrid(versions)?.version === study.gridVersion, 409, 'STALE_STUDY',
    '网架序列已更新，请重新研究', { studyVersion: study.gridVersion, currentVersion: latestGrid(versions)?.version });
  const review = reviewFor(db, project);
  ensure(candidate.dossierVersion === project.version && isEligible(review, today) && review.id === candidate.reviewId,
    409, 'STALE_READINESS', '该研究引用的材料或准备度已经失效');
  const earlier = projectOffers(db, project.id);
  ensure(!currentOffer(earlier, now), 409, 'ACTIVE_OFFER', '项目已经有有效占位或接受后的容量承诺');
  ensure(!earlier.some(offer => offer.studyId === study.id), 409, 'STUDY_OFFER_ALREADY_ISSUED',
    '此批研究结果已经用于报价，请按当前队列重新研究');
  ensure(outcome.startsOn >= today, 409, 'STALE_START_DATE', '研究的接入日期已经过去');
  const reservations = activeOffers(db, now);
  const capacity = assessConnection(versions, {
    reference: project.id, feederId: candidate.feederId, startsOn: outcome.startsOn, demand: candidate.demand,
  }, reservations.map(occupation));
  ensure(capacity.ok, 409, 'CAPACITY_CHANGED', '研究后的其他有效占位或承诺已经占用了容量', capacity);
  ensure(capacity.path.join('/') === outcome.path.join('/')
    && capacity.workIds.every(workId => outcome.workIds.includes(workId)), 409, 'CONDITIONS_CHANGED',
  '当前接入需要该研究未列出的路径或工程');
  const used = usedWorkBudget(reservations);
  for (const share of outcome.shares) {
    ensure((used.get(share.workId) ?? 0) + share.pence <= share.budgetPence, 409, 'COST_ALREADY_ALLOCATED',
      '共同工程可分摊预算已经变化，请重新研究', { workId: share.workId });
  }
  return { candidate, outcome, review };
}

function deadlineFor(startDate: string, clearanceDate: string) {
  return Math.min(Date.parse(clearanceDate), Date.parse(startDate)) + 86_400_000;
}

export function quoteReadiness(db: DeskDatabase, project: Project, studyId: string, now: number, today: string) {
  const study = db.must<Study>('studies', studyId, '研究批次');
  try {
    const { outcome, review } = eligibleAllocation(db, project, study, now, today);
    const expiresNoLaterThan = deadlineFor(outcome.startsOn, review.eligibleUntil);
    const maxValidSeconds = Math.min(604800, Math.floor((expiresNoLaterThan - now) / 1000));
    if (maxValidSeconds < 1) {
      return { studyId, state: 'blocked' as const, code: 'OFFER_TOO_LONG' };
    }
    return { studyId, state: 'available' as const, maxValidSeconds, expiresNoLaterThan };
  } catch (error) {
    if (error instanceof Fault && error.status === 409) {
      return { studyId, state: 'blocked' as const, code: error.code };
    }
    throw error;
  }
}

export function issueOffer(db: DeskDatabase, project: Project, input: Input, actor: Actor, now: number, today: string) {
  fields(input, ['studyId', 'validSeconds', 'conditions']);
  const study = db.must<Study>('studies', id(input.studyId, '研究批次'), '研究批次');
  const { candidate, outcome, review } = eligibleAllocation(db, project, study, now, today);
  const ttl = integer(input.validSeconds, '有效秒数', 1, 604800);
  const expiresAt = now + 1000 * ttl;
  ensure(expiresAt <= deadlineFor(outcome.startsOn, review.eligibleUntil), 409, 'OFFER_TOO_LONG',
    '报价截止时间须在准备材料和约定接入日仍然有效时');
  const offer: Offer = {
    id: identifier('offer'), projectId: project.id, dossierVersion: candidate.dossierVersion,
    studyId: study.id, gridVersion: study.gridVersion, gridVersions: outcome.gridVersions,
    feederId: candidate.feederId, path: outcome.path, demand: candidate.demand,
    startsOn: outcome.startsOn, workIds: outcome.workIds, shares: outcome.shares,
    conditions: string(input.conditions, '接入条件', 1200),
    state: 'held', issuedBy: actor.id, issuedAt: now, expiresAt,
  };
  db.insert('offers', offer.id, offer.projectId, offer);
  db.audit(project.id, 'offer_held', actor, now, offer.id, {
    studyId: offer.studyId, startsOn: offer.startsOn, expiresAt, demand: offer.demand, shares: offer.shares,
  });
  return offer;
}

export function respondToOffer(db: DeskDatabase, project: Project, offerId: string,
  input: Input, actor: Actor, now: number) {
  fields(input, ['decision', 'reason']);
  const decision = oneOf(input.decision, ['accept', 'withdraw'] as const, '报价决定');
  const reason = string(input.reason, '决定说明');
  const offer = db.must<Offer>('offers', offerId, '报价');
  ensure(offer.projectId === project.id, 404, 'NOT_FOUND', '未找到此项目的报价');
  ensure(decision !== 'accept' || actor.role === 'developer', 403, 'DEVELOPER_ACCEPTS',
    '只有项目所属开发商可以接受报价');
  ensure(offer.state === 'held' && now < offer.expiresAt, 409, 'OFFER_NOT_HELD',
    '只有有效占位可以接受或撤回', { state: offer.state });
  ensure(project.version === offer.dossierVersion, 409, 'STALE_DOSSIER', '报价所引用的申报版本已经改变');
  return endOffer(db, offer, decision === 'accept' ? 'accepted' : 'withdrawn', actor, now, reason);
}
