import { day, ensure, fields, id, oneOf, poundsPence, string } from '../contracts.ts';
import type { Actor, Input } from '../contracts.ts';
import type { Offer, Share } from '../agreements/reservations.ts';
import type { DeskDatabase } from '../storage/database.ts';

export type CostEntry = {
  bookingRef: string;
  projectId: string;
  offerId: string;
  workId: string;
  direction: 'receipt' | 'refund';
  pence: number;
  on: string;
  actor: string;
  reason: string;
  receiptRef: string | null;
};
export type Account = Share & { receivedPence: number; refundedPence: number; paidPence: number; duePence: number };

export function accounts(offer: Offer, entries: CostEntry[]): Account[] {
  return offer.shares.map(share => {
    const matching = entries.filter(entry => entry.offerId === offer.id && entry.workId === share.workId);
    const receivedPence = matching.filter(entry => entry.direction === 'receipt')
      .reduce((sum, entry) => sum + entry.pence, 0);
    const refundedPence = matching.filter(entry => entry.direction === 'refund')
      .reduce((sum, entry) => sum + entry.pence, 0);
    const paidPence = receivedPence - refundedPence;
    return { ...share, receivedPence, refundedPence, paidPence, duePence: share.pence - paidPence };
  });
}

export function costEntries(db: DeskDatabase, projectId: string) {
  return db.all<CostEntry>('costEntries', projectId);
}

export function bookCost(db: DeskDatabase, offer: Offer, input: Input, actor: Actor, now: number, today: string) {
  fields(input, ['bookingRef', 'workId', 'direction', 'pence', 'on', 'reason', 'receiptRef']);
  const bookingRef = id(input.bookingRef, '本地收付编号');
  ensure(!db.get<CostEntry>('costEntries', bookingRef), 409, 'BOOKING_EXISTS', '本地收付编号已使用');
  const workId = id(input.workId, '分摊工程标识');
  const on = day(input.on, '入账发生日');
  ensure(on <= today && Date.parse(on) + 86_400_000 > offer.endedAt!,
    409, 'COST_DATE_OUTSIDE_AGREEMENT', '收付发生日须在接受报价当天或之后，且不能晚于当天');
  const direction = oneOf(input.direction, ['receipt', 'refund'] as const, '收付方向');
  const pence = poundsPence(input.pence, '收付金额', 1);
  const entries = costEntries(db, offer.projectId);
  const account = accounts(offer, entries).find(item => item.workId === workId);
  ensure(account, 409, 'WORK_NOT_CHARGED', '报价未约定这项工程的分摊责任');
  const receiptRef = direction === 'refund' ? id(input.receiptRef, '原收款编号') : null;
  if (direction === 'receipt') {
    ensure(input.receiptRef === undefined || input.receiptRef === null,
      400, 'RECEIPT_LINK_NOT_ALLOWED', '收款无需引用原收款');
    ensure(pence <= account.duePence, 409, 'OVERPAYMENT', '收款超出该项目的剩余成本承诺',
      { duePence: account.duePence });
  } else {
    const receipt = entries.find(item => item.bookingRef === receiptRef && item.direction === 'receipt'
      && item.workId === workId && item.offerId === offer.id);
    ensure(receipt && receipt.on <= on, 409, 'INVALID_REFUND_SOURCE', '退款必须引用同工程已生效的本项目收款');
    const alreadyRefunded = entries.filter(item => item.receiptRef === receiptRef)
      .reduce((sum, item) => sum + item.pence, 0);
    ensure(alreadyRefunded + pence <= receipt.pence, 409, 'EXCESS_REFUND', '退款超出原收款尚可退还的余额');
    ensure(!db.all<{ stage: string; state: string }>('commissioning', offer.projectId)
      .some(record => record.stage === 'formal' && record.state === 'approved'),
    409, 'ALREADY_COMMISSIONED', '正式投产后的成本结算已经封存');
  }
  const entry: CostEntry = {
    bookingRef, projectId: offer.projectId, offerId: offer.id, workId, direction, pence, on,
    actor: actor.id, receiptRef, reason: string(input.reason, '收付说明'),
  };
  db.insert('costEntries', bookingRef, offer.projectId, entry);
  db.audit(offer.projectId, 'cost_booked', actor, now, bookingRef, {
    offerId: offer.id, workId, direction, pence, receiptRef,
  });
  return { entry, account: accounts(offer, [...entries, entry]).find(item => item.workId === workId)! };
}

export type SharedWorkAccount = {
  workId: string;
  terms: { gridVersion: number; budgetPence: number; name: string };
  heldPence: number;
  committedPence: number;
  availablePence: number;
  receivedPence: number;
  refundedPence: number;
  duePence: number;
  reservations: {
    offerId: string;
    projectId: string;
    state: 'held' | 'accepted';
    pence: number;
    payable: Account | null;
  }[];
};

export function sharedWorkAccount(terms: SharedWorkAccount['terms'] & { workId: string },
  active: Offer[], entries: CostEntry[]): SharedWorkAccount {
  const { workId, ...versionTerms } = terms;
  const result: SharedWorkAccount = {
    workId, terms: versionTerms,
    heldPence: 0, committedPence: 0, availablePence: terms.budgetPence,
    receivedPence: 0, refundedPence: 0, duePence: 0, reservations: [],
  };
  const related = entries.filter(entry => entry.workId === workId);
  for (const offer of active) {
    const share = offer.shares.find(item => item.workId === workId);
    if (!share || (offer.state !== 'held' && offer.state !== 'accepted')) {
      continue;
    }
    result.availablePence -= share.pence;
    let payable: Account | null = null;
    if (offer.state === 'held') {
      result.heldPence += share.pence;
    } else {
      payable = accounts(offer, related).find(item => item.workId === workId)!;
      result.committedPence += share.pence;
      result.receivedPence += payable.receivedPence;
      result.refundedPence += payable.refundedPence;
      result.duePence += payable.duePence;
    }
    result.reservations.push({
      offerId: offer.id, projectId: offer.projectId, state: offer.state, pence: share.pence, payable,
    });
  }
  return result;
}
