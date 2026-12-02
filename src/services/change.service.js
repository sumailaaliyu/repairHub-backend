import prisma from '../config/prisma.js';
import ApiError from '../utils/apiError.js';
import { findAuthorizedJob, formatJobResponse } from './job.service.js';

const LINE_GRADES = ['ORIGINAL', 'COMPATIBLE', 'USED'];
const POST_DIAGNOSIS_STATES = ['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING'];

export async function requestChange(jobId, technician, { reason, lines, originalScopePossible }) {
  if (!reason || !reason.trim() || !Array.isArray(lines) || lines.length === 0 || typeof originalScopePossible !== 'boolean') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'reason, lines, and originalScopePossible are required.');
  }

  let addedSum = 0;
  for (const line of lines) {
    if (!line.name || !LINE_GRADES.includes(line.grade) || !Number.isInteger(line.cost) || line.cost < 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Each line requires name, valid grade, and whole integer cost.');
    }
    addedSum += line.cost;
  }

  return prisma.$transaction(async (tx) => {
    const job = await findAuthorizedJob(tx, jobId, technician);

    if (job.status === 'AWAITING_APPROVAL') {
      throw new ApiError(409, 'CHANGE_PENDING', 'A price change is already pending on this job.');
    }

    if (!POST_DIAGNOSIS_STATES.includes(job.status)) {
      throw new ApiError(409, 'INVALID_STATE', 'Price changes are only allowed after diagnosis.');
    }

    const newTotal = job.total + addedSum;

    const change = await tx.changeRequest.create({
      data: {
        jobId,
        requestedBy: technician.id,
        reason: reason.trim(),
        newTotal,
        originalScopePossible,
        status: 'PENDING',
        lines: {
          create: lines.map((l) => ({
            name: l.name.trim(),
            grade: l.grade,
            cost: l.cost,
          })),
        },
      },
      include: { lines: true },
    });

    await tx.job.update({
      where: { id: jobId },
      data: {
        status: 'AWAITING_APPROVAL',
        stateBeforeChange: job.status,
      },
    });

    await tx.jobEvent.create({
      data: {
        jobId,
        actorId: technician.id,
        type: 'CHANGE_REQUESTED',
        fromStatus: job.status,
        toStatus: 'AWAITING_APPROVAL',
        note: reason.trim(),
      },
    });

    return { change };
  });
}

export async function listJobChanges(jobId, user) {
  await findAuthorizedJob(prisma, jobId, user, { allowAdmin: true });

  const items = await prisma.changeRequest.findMany({
    where: { jobId },
    orderBy: { createdAt: 'asc' },
    include: { lines: true },
  });

  return { items };
}

export async function approveChange(changeId, customer) {
  return prisma.$transaction(async (tx) => {
    const change = await tx.changeRequest.findUnique({
      where: { id: changeId },
      include: { job: true, lines: true },
    });

    if (!change || change.job.customerId !== customer.id) {
      throw new ApiError(404, 'NOT_FOUND', 'Change request not found.');
    }

    if (change.status !== 'PENDING' || change.job.status !== 'AWAITING_APPROVAL') {
      throw new ApiError(409, 'INVALID_STATE', 'This change request has already been decided.');
    }

    const restoredStatus = change.job.stateBeforeChange || 'REPAIRING';
    const now = new Date();

    const updatedChange = await tx.changeRequest.update({
      where: { id: changeId },
      data: {
        status: 'APPROVED',
        decisionAction: null,
        decidedBy: customer.id,
        decidedAt: now,
      },
      include: { lines: true },
    });

    await tx.job.update({
      where: { id: change.jobId },
      data: {
        status: restoredStatus,
        stateBeforeChange: null,
        total: change.newTotal,
      },
    });

    await tx.jobEvent.create({
      data: {
        jobId: change.jobId,
        actorId: customer.id,
        type: 'CHANGE_APPROVED',
        fromStatus: 'AWAITING_APPROVAL',
        toStatus: restoredStatus,
        note: 'Customer approved price change.',
      },
    });

    const job = await findAuthorizedJob(tx, change.jobId, customer);
    return {
      change: updatedChange,
      job: formatJobResponse(job, customer.role),
    };
  });
}

export async function rejectChange(changeId, customer, { action }) {
  if (!['CANCEL', 'CONTINUE_ORIGINAL'].includes(action)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'action must be CANCEL or CONTINUE_ORIGINAL.');
  }

  return prisma.$transaction(async (tx) => {
    const change = await tx.changeRequest.findUnique({
      where: { id: changeId },
      include: { job: true, lines: true },
    });

    if (!change || change.job.customerId !== customer.id) {
      throw new ApiError(404, 'NOT_FOUND', 'Change request not found.');
    }

    if (change.status !== 'PENDING' || change.job.status !== 'AWAITING_APPROVAL') {
      throw new ApiError(409, 'INVALID_STATE', 'This change request has already been decided.');
    }

    if (action === 'CONTINUE_ORIGINAL' && !change.originalScopePossible) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'Original scope is not possible for this job.');
    }

    const now = new Date();
    const restoredStatus = change.job.stateBeforeChange || 'DIAGNOSED';

    const updatedChange = await tx.changeRequest.update({
      where: { id: changeId },
      data: {
        status: 'REJECTED',
        decisionAction: action,
        decidedBy: customer.id,
        decidedAt: now,
      },
      include: { lines: true },
    });

    let payment = null;

    if (action === 'CONTINUE_ORIGINAL') {
      await tx.job.update({
        where: { id: change.jobId },
        data: {
          status: restoredStatus,
          stateBeforeChange: null,
        },
      });

      await tx.jobEvent.create({
        data: {
          jobId: change.jobId,
          actorId: customer.id,
          type: 'CHANGE_REJECTED',
          fromStatus: 'AWAITING_APPROVAL',
          toStatus: restoredStatus,
          note: 'Rejected change; continuing on original quote.',
        },
      });
    } else {
      await tx.job.update({
        where: { id: change.jobId },
        data: {
          status: 'CANCELLED',
          stateBeforeChange: null,
          cancelledBy: customer.id,
          cancelReason: 'Rejected price change.',
          cancelledAt: now,
        },
      });

      if (POST_DIAGNOSIS_STATES.includes(restoredStatus) && change.job.diagnosisFee > 0) {
        payment = await tx.payment.create({
          data: {
            jobId: change.jobId,
            kind: 'DIAGNOSIS_FEE',
            amount: change.job.diagnosisFee,
            method: 'OTHER',
            recordedBy: customer.id,
            recordedAt: now,
          },
        });
      }

      await tx.jobEvent.create({
        data: {
          jobId: change.jobId,
          actorId: customer.id,
          type: 'CANCELLED',
          fromStatus: 'AWAITING_APPROVAL',
          toStatus: 'CANCELLED',
          note: 'Rejected price change and cancelled job.',
        },
      });
    }

    const job = await findAuthorizedJob(tx, change.jobId, customer);
    return {
      change: updatedChange,
      job: formatJobResponse(job, customer.role),
      payment: payment
        ? {
            id: payment.id,
            jobId: payment.jobId,
            kind: payment.kind,
            amount: payment.amount,
            method: payment.method,
            recordedAt: payment.recordedAt,
          }
        : null,
    };
  });
}