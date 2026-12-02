import { ensure } from '../contracts.ts';
import type { Actor, Power } from '../contracts.ts';
import type { DeskDatabase } from '../storage/database.ts';
import { unbackedPromise } from '../grid/promise-impact.ts';
import { firstOverload } from '../grid/capacity.ts';
import type { Occupation } from '../grid/capacity.ts';
import { gridOn, pathFor, plannedWorks, workTerms } from '../grid/versions.ts';
import type { Grid, WorkCompletion } from '../grid/versions.ts';

export type Share = { workId: string; name: string; pence: number; budgetPence: number };
export type ReservationState = 'held' | 'accepted' | 'withdrawn' | 'expired';
export type Offer = {
  id: string;
  projectId: string;
  dossierVersion: number;
  studyId: string;
  gridVersion: number;
  gridVersions: number[];
  feederId: string;
  path: string[];
  demand: Power;
  startsOn: string;
  workIds: string[];
  shares: Share[];
  conditions: string;
  state: ReservationState;
  issuedBy: string;
  issuedAt: number;
  expiresAt: number;
  endedBy?: string;
  endedAt?: number;
  endReason?: string;
};

export function projectOffers(db: DeskDatabase, projectId: string) {
  return db.all<Offer>('offers', projectId);
}

export function currentOffer(offers: Offer[], now: number) {
  return offers.find(offer => offer.state === 'accepted' || (offer.state === 'held' && now < offer.expiresAt));
}

export function activeOffers(db: DeskDatabase, now: number) {
  return db.all<Offer>('offers').filter(offer =>
    offer.state === 'accepted' || (offer.state === 'held' && now < offer.expiresAt));
}

export function acceptedOffer(db: DeskDatabase, projectId: string) {
  const offer = projectOffers(db, projectId).find(item => item.state === 'accepted');
  ensure(offer, 409, 'OFFER_NOT_ACCEPTED', '办理此项需要已接受的并网报价');
  return offer;
}

export function occupation(offer: Offer): Occupation {
  return {
    reference: offer.id, feederId: offer.feederId, startsOn: offer.startsOn, demand: offer.demand,
  };
}

export function usedWorkBudget(offers: Offer[]) {
  const used = new Map<string, number>();
  for (const offer of offers) {
    for (const share of offer.shares) {
      used.set(share.workId, (used.get(share.workId) ?? 0) + share.pence);
    }
  }
  return used;
}

export function expireOffers(db: DeskDatabase, now: number) {
  for (const offer of db.all<Offer>('offers')) {
    if (offer.state !== 'held' || offer.expiresAt > now) {
      continue;
    }
    const by = { id: 'desk', role: 'system' } as const;
    endOffer(db, offer, 'expired', by, offer.expiresAt, '报价回复截止时间已到');
  }
}

export function endOffer(db: DeskDatabase, offer: Offer, state: Exclude<ReservationState, 'held'>,
  actor: Pick<Actor, 'id' | 'role'> | { id: 'desk'; role: 'system' }, now: number, reason: string) {
  const next: Offer = { ...offer, state, endedBy: actor.id, endedAt: now, endReason: reason };
  db.replace('offers', offer.id, next);
  db.audit(offer.projectId, `offer_${state}`, actor, now, offer.id, {
    studyId: offer.studyId, startsOn: offer.startsOn, demand: offer.demand, reason,
  });
  return next;
}

export function protectReservations(db: DeskDatabase, previous: Grid[], proposed: Grid, now: number) {
  const promises = activeOffers(db, now);
  const versions = [...previous, proposed];
  const scheduled = plannedWorks(proposed);
  const risk = firstOverload(versions, proposed.effectiveFrom, promises.map(occupation));
  ensure(!risk, 409, 'GRID_CAPACITY_CONFLICT', '网架版本会侵占有效预约或已有承诺', risk);
  const unbacked = unbackedPromise(previous, proposed, promises.map(offer => ({
    ...occupation(offer), workIds: offer.workIds,
  })), db.all<WorkCompletion>('workCompletions'));
  ensure(!unbacked, 409, 'UNFUNDED_CAPACITY_CHANGE', '改版将现有承诺依赖转移到未经约定或验收的新工程', unbacked);
  for (const offer of promises) {
    const path = pathFor(proposed, offer.feederId).map(asset => asset.id);
    ensure(path.join('/') === offer.path.join('/'), 409, 'PROMISED_PATH_CHANGED',
      '网架版本会改变已约定的接入路径', { offerId: offer.id, path, promisedPath: offer.path });
    const original = gridOn(previous, offer.startsOn);
    const termsGrid = previous.find(grid => grid.version === offer.gridVersions[0]) ?? original;
    for (const workId of offer.workIds) {
      const originalWork = termsGrid?.works.find(work => work.id === workId);
      const updated = scheduled.get(workId);
      const completed = db.get<WorkCompletion>('workCompletions', workId);
      ensure(originalWork && updated && workTerms(originalWork) === workTerms(updated)
        && (completed?.on ?? updated.availableOn) <= offer.startsOn,
      409, 'PROMISED_WORK_CHANGED', '网架版本会改变已约定工程的范围、成本或就绪日', { offerId: offer.id, workId });
    }
  }
}

export function offerView(offer: Offer, now: number) {
  if (offer.state === 'held' && now >= offer.expiresAt) {
    return {
      ...offer, state: 'expired' as const, endedAt: offer.expiresAt, endedBy: 'desk',
      endReason: '报价回复截止时间已到', expiresInSeconds: null,
    };
  }
  return {
    ...offer,
    expiresInSeconds: offer.state === 'held' ? Math.max(0, Math.ceil((offer.expiresAt - now) / 1000)) : null,
  };
}
