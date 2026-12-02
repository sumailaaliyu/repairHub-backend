import { THRESHOLDS_MS } from '../config/guardrail.config.js';

export function computeJobPrompt(job, lastActivityAt, pendingChange) {
  const now = Date.now();

  if (job.status === 'BOOKED' && job.scheduledAt) {
    const deadline = new Date(job.scheduledAt).getTime() + THRESHOLDS_MS.TECHNICIAN_NO_START;
    if (now > deadline) {
      return {
        type: 'TECHNICIAN_NO_START',
        message: 'Scheduled time has passed. Please update the job status.',
        since: new Date(job.scheduledAt).toISOString(),
      };
    }
  }

  if (['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING'].includes(job.status)) {
    const referenceTime = lastActivityAt || job.updatedAt || job.createdAt;
    const deadline = new Date(referenceTime).getTime() + THRESHOLDS_MS.TECHNICIAN_UPDATE_DUE;
    if (now > deadline) {
      return {
        type: 'TECHNICIAN_UPDATE_DUE',
        message: 'No update posted in over 48 hours. Please post a status update.',
        since: new Date(referenceTime).toISOString(),
      };
    }
  }

  if (job.status === 'AWAITING_APPROVAL' && pendingChange) {
    const deadline = new Date(pendingChange.createdAt).getTime() + THRESHOLDS_MS.CUSTOMER_APPROVAL_DUE;
    if (now > deadline) {
      return {
        type: 'CUSTOMER_APPROVAL_DUE',
        message: 'A price change is awaiting your approval.',
        since: new Date(pendingChange.createdAt).toISOString(),
      };
    }
  }

  if (job.status === 'READY' && job.readyAt) {
    const deadline = new Date(job.readyAt).getTime() + THRESHOLDS_MS.CUSTOMER_CONFIRM_DUE;
    if (now > deadline) {
      return {
        type: 'CUSTOMER_CONFIRM_DUE',
        message: 'Your device is ready. Please confirm completion or report an issue.',
        since: new Date(job.readyAt).toISOString(),
      };
    }
  }

  return null;
}