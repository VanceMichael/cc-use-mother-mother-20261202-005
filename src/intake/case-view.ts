import type { Actor } from '../contracts.ts';
import { quoteReadiness } from '../agreements/offers.ts';
import { currentOffer, offerView, projectOffers } from '../agreements/reservations.ts';
import { inspectProjectWorks } from '../delivery/work-progress.ts';
import { accounts, costEntries } from '../delivery/costs.ts';
import { deliveryGates, milestones, projectCommissions, projectMilestones } from '../delivery/gates.ts';
import { grids, latestGrid } from '../grid/versions.ts';
import type { WorkCompletion } from '../grid/versions.ts';
import { studiesForProject } from '../grid/studies.ts';
import type { Candidate } from '../grid/studies.ts';
import type { DeskDatabase } from '../storage/database.ts';
import { isEligible, reviewFor } from './dossiers.ts';
import type { Dossier, Project, Review } from './dossiers.ts';

type Action = { action: string; roles: Actor['role'][]; blockers?: string[]; reference?: string };

export function caseView(db: DeskDatabase, project: Project, actor: Actor, now: number, today: string) {
  const dossiers = db.all<Dossier>('dossiers', project.id);
  const reviews = db.all<Review>('reviews', project.id);
  const latestReview = reviewFor(db, project);
  const versions = grids(db);
  const currentGrid = latestGrid(versions)?.version ?? null;
  const studies = studiesForProject(db, project.id).map(({ study, candidate }) => ({
    id: study.id, title: study.title, studiedAt: study.studiedAt, gridVersion: study.gridVersion,
    assumptions: study.assumptions, candidate, staleGrid: currentGrid !== study.gridVersion,
    staleDossier: candidate.dossierVersion !== project.version,
  }));
  const offers = projectOffers(db, project.id);
  const current = currentOffer(offers, now);
  const accepted = current?.state === 'accepted' ? current : undefined;
  const workIds = new Set(offers.flatMap(offer => offer.workIds));
  const delivery = {
    milestones: projectMilestones(db, project.id),
    workCompletions: db.all<WorkCompletion>('workCompletions').filter(item => workIds.has(item.workId))
      .map(({ evidence, ...item }) => actor.role === 'developer' ? item : { ...item, evidence }),
    sharedWorks: current ? inspectProjectWorks(db, current, actor, today) : [],
    accounts: accepted ? accounts(accepted, costEntries(db, project.id)) : [],
    costEntries: costEntries(db, project.id),
    commissioning: projectCommissions(db, project.id),
  };
  const actions: Action[] = [];
  let offerOptions: ReturnType<typeof quoteReadiness>[] | undefined;
  let status: string;
  if (accepted) {
    const formal = delivery.commissioning.find(item => item.stage === 'formal' && item.state === 'approved');
    const trial = delivery.commissioning.find(item => item.stage === 'trial' && item.state === 'approved');
    status = formal ? 'commissioned' : trial ? 'trial_approved' : 'in_delivery';
    if (!formal) {
      const next = milestones[delivery.milestones.length];
      if (next) {
        actions.push({ action: `milestone_${next}`, roles: ['engineer'] });
      }
      if (delivery.accounts.some(account => account.duePence > 0)) {
        actions.push({ action: 'record_receipt', roles: ['finance'] });
      }
      if (delivery.accounts.some(account => account.paidPence > 0)) {
        actions.push({ action: 'record_refund', roles: ['finance'] });
      }
      const stage = trial ? 'formal' : 'trial';
      const pending = delivery.commissioning.find(item => item.stage === stage && item.state === 'pending');
      const blockers = deliveryGates(db, accepted, stage, pending?.on ?? today);
      if (blockers.some(item => item.code === 'REINFORCEMENT_OPEN')) {
        for (const work of delivery.sharedWorks) {
          if (work.state !== 'complete') {
            actions.push({
              action: 'record_work_completion', roles: ['engineer'], reference: work.workId,
              blockers: work.state === 'ready_to_record' ? [] : [work.state],
            });
          }
        }
      }
      actions.push({
        action: pending ? `review_${stage}` : `request_${stage}`,
        roles: pending ? ['commissioner'] : ['engineer'],
        blockers: blockers.map(item => item.code),
        reference: pending?.id,
      });
    }
  } else if (current) {
    status = 'offer_held';
    actions.push({ action: 'accept_offer', roles: ['developer'] }, { action: 'withdraw_offer', roles: ['developer', 'offer'] });
  } else {
    const eligible = isEligible(latestReview, today);
    const last = studies.filter(study => !study.staleDossier && !study.staleGrid).at(-1)?.candidate.outcome.state;
    status = eligible ? (last === 'waitlisted' ? 'waitlisted' : 'ready')
      : latestReview?.outcome === 'ready' ? 'evidence_expired' : latestReview?.outcome ?? 'submitted';
    actions.push({ action: 'revise_dossier', roles: ['developer'] });
    if (!latestReview) {
      actions.push({ action: 'review_dossier', roles: ['reviewer'] });
    } else if (eligible) {
      actions.push({ action: 'study', roles: ['planner'], blockers: currentGrid === null ? ['grid_missing'] : [] });
      if (actor.role === 'offer' || actor.role === 'planner') {
        offerOptions = studies.filter(study => !study.staleGrid && !study.staleDossier
          && study.candidate.outcome.state === 'allocated')
          .map(study => quoteReadiness(db, project, study.id, now, today));
        for (const option of offerOptions) {
          actions.push({
            action: 'issue_offer', roles: ['offer'], reference: option.studyId,
            blockers: option.state === 'blocked' ? [option.code] : [],
          });
        }
      }

    }
  }
  return {
    project, status, dossiers, reviews, studies: studies.map(study => maskStudy(study, actor)),
    offers: offers.map(offer => offerView(offer, now)), delivery, actions, offerOptions,
    history: db.history(project.id),
    evidenceScope: {
      dossierVersions: dossiers.map(dossier => dossier.version),
      documents: '材料编号及说明由各自申报版本或工程办理记录保存',
      sharedWorks: actor.role === 'developer' ? '可见关联工程的完工日期，凭据由运营方保留' : '可核对关联工程的本地完工凭据',
    },
  };
}

function maskStudy<T extends { candidate: Candidate }>(study: T, actor: Actor): T {
  if (actor.role !== 'developer') {
    return study;
  }
  const mask = (attempt: import('../grid/studies.ts').Attempt) => {
    if (attempt.issue.kind !== 'capacity') {
      return attempt;
    }
    return {
      ...attempt,
      issue: {
        ...attempt.issue,
        bottlenecks: attempt.issue.bottlenecks.map(({ alreadyKw, limitKw, ...visible }) => visible),
      },
    };
  };
  const original = study.candidate.outcome;
  const outcome = original.state === 'waitlisted' ? { ...original, attempts: original.attempts.map(mask) }
    : original.state === 'allocated' ? { ...original, earlierAttempts: original.earlierAttempts.map(mask) } : original;
  return { ...study, candidate: { ...study.candidate, outcome } };
}
