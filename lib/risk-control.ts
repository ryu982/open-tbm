import type { Hazard, TBMLog } from './storage';

/** A high risk that is not yet controlled needs an owner and a deadline. */
export const needsActionPlan = (hazard: Hazard) =>
  hazard.level === '높음' && hazard.status !== '완료';

const assessed = (log: TBMLog) =>
  log.riskAssessmentDecision === 'yes' ? (log.hazards ?? []) : [];

export const openHazards = (log: TBMLog) =>
  assessed(log).filter((hazard) => hazard.status !== '완료');

export const openHighRisks = (log: TBMLog) =>
  assessed(log).filter(needsActionPlan);

/** Labels of the check items answered '아니오' in the selected content. */
export const declinedChecks = (log: TBMLog) =>
  (log.tbmContents ?? [])
    .filter((entry) => entry.selected)
    .flatMap((entry) =>
      [...(entry.snapshot.fields ?? [])]
        .sort((a, b) => a.order - b.order)
        .filter(
          (field) =>
            field.type === 'boolean' && entry.responses[field.id] === false,
        )
        .map((field) => field.label),
    );

/**
 * Editing a completed record turns it into a draft. Its open hazards were
 * already handed over for follow-up, so they stay tracked until the record is
 * completed again.
 */
export const wasCompleted = (log: TBMLog) =>
  log.status === 'completed' ||
  (Array.isArray(log.completionHistory) && log.completionHistory.length > 0);
