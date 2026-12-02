import prisma from '../config/prisma.js'; //?????????????????????????????????????????
import ApiError from '../utils/apiError.js'; //????????????????????????????????????????
import { computeJobPrompt } from './guardrail.service.js';

const VALID_TRANSITIONS = {
  BOOKED: ['DIAGNOSED'],
  DIAGNOSED: ['PARTS_ORDERED', 'REPAIRING'],
  PARTS_ORDERED: ['REPAIRING'],
};

const LINE_GRADES = ['ORIGINAL', 'COMPATIBLE', 'USED'];
const PAYMENT_METHODS = ['CASH', 'TRANSFER', 'CARD', 'OTHER'];

async function validateMediaIds(tx, mediaIds, ownerId, { required = false } = {}) {
  const ids = mediaIds || [];
  if (required && ids.length === 0) {
    throw new ApiError(422, 'EVIDENCE_REQUIRED', 'At least one photo is required for this action.');
  }
  if (ids.length > 5) {
    throw new ApiError(422, 'LIMIT_EXCEEDED', 'A maximum of 5 photos is allowed per action.');
  }
  if (ids.length === 0) return [];

  const mediaRecords = await tx.media.findMany({
    where: {
      id: { in: ids },
      uploadedBy: ownerId,
      requestId: null,
      jobEventId: null,
      claimId: null,
    },
    select: { id: true, url: true },
  });

  if (mediaRecords.length !== ids.length) {
    throw new ApiError(422, 'MEDIA_INVALID', 'One or more photo IDs are invalid, already attached, or not yours.');
  }
  return mediaRecords;
}

async function attachMediaToEvent(tx, mediaRecords, jobEventId) {
  if (!mediaRecords.length) return;
  await tx.media.updateMany({
    where: { id: { in: mediaRecords.map((m) => m.id) } },
    data: { jobEventId },
  });
}

export async function findAuthorizedJob(tx, jobId, user, { allowAdmin = false } = {}) {
  const job = await tx.job.findUnique({
    where: { id: jobId },
    include: {
      partsUsed: { orderBy: { createdAt: 'asc' } },
      changeRequests: { orderBy: { createdAt: 'desc' } },
      events: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  });

  if (!job) {
    throw new ApiError(404, 'NOT_FOUND', 'Job not found.');
  }

  const isCustomer = user.role === 'CUSTOMER' && job.customerId === user.id;
  const isTechnician = user.role === 'TECHNICIAN' && job.technicianId === user.id;
  const isAdmin = allowAdmin && user.role === 'ADMIN';

  if (!isCustomer && !isTechnician && !isAdmin) {
    throw new ApiError(404, 'NOT_FOUND', 'Job not found.');
  }

  return job;
}

export function formatJobResponse(job, viewerRole, contactDetails = {}) {
  const pendingChange = (job.changeRequests || []).find((c) => c.status === 'PENDING') || null;
  const lastEventAt = job.events?.[0]?.createdAt || null;

  let customerBlock = null;
  let technicianBlock = null;

  if (job.status !== 'CANCELLED') {
    if (viewerRole === 'TECHNICIAN' || viewerRole === 'ADMIN') {
      customerBlock = contactDetails.customer || null;
    }
    if (viewerRole === 'CUSTOMER' || viewerRole === 'ADMIN') {
      technicianBlock = contactDetails.technician || null;
    }
  }

  return {
    id: job.id,
    requestId: job.requestId,
    quoteId: job.quoteId,
    status: job.status,
    serviceMode: job.serviceMode,
    scheduledAt: job.scheduledAt,
    diagnosisFee: job.diagnosisFee,
    total: job.total,
    customer: customerBlock,
    technician: technicianBlock,
    parts: (job.partsUsed || []).map((p) => ({
      id: p.id,
      name: p.name,
      grade: p.grade,
      cost: p.cost,
    })),
    warrantyDays: job.warrantyDays,
    readyAt: job.readyAt,
    warrantyEndsAt: job.warrantyEndsAt,
    completedAt: job.completedAt,
    sentBackOnce: job.sentBackOnce,
    pendingChange,
    commission: {
      rate: Number(job.commissionRate),
      amount: job.commissionAmount,
    },
    cancelledBy: job.cancelledBy || null,
    cancelReason: job.cancelReason || null,
    cancelledAt: job.cancelledAt || null,
    prompt: computeJobPrompt(job, lastEventAt, pendingChange),
    createdAt: job.createdAt,
  };
}

export async function listJobs(user, { status, page = 1, limit = 10 }) {
  const skip = (page - 1) * limit;
  const where = user.role === 'CUSTOMER' ? { customerId: user.id } : { technicianId: user.id };

  if (status) {
    const statuses = status.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (statuses.length > 0) {
      where.status = { in: statuses };
    }
  }

  const [total, jobs] = await prisma.$transaction([
    prisma.job.count({ where }),
    prisma.job.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        changeRequests: { where: { status: 'PENDING' }, take: 1 },
        events: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    }),
  ]);

  const items = jobs.map((job) => {
    const pendingChange = job.changeRequests[0] || null;
    const lastEventAt = job.events[0]?.createdAt || null;

    return {
      id: job.id,
      status: job.status,
      scheduledAt: job.scheduledAt,
      total: job.total,
      warrantyEndsAt: job.warrantyEndsAt,
      prompt: computeJobPrompt(job, lastEventAt, pendingChange),
    };
  });

  return { items, meta: { page, limit, total } };
}

export async function getJobById(jobId, user) {
  const job = await findAuthorizedJob(prisma, jobId, user, { allowAdmin: true });
  return { job: formatJobResponse(job, user.role) };
}

export async function listJobEvents(jobId, user, { page = 1, limit = 10 }) {
  await findAuthorizedJob(prisma, jobId, user, { allowAdmin: true });
  const skip = (page - 1) * limit;

  const [total, events] = await prisma.$transaction([
    prisma.jobEvent.count({ where: { jobId } }),
    prisma.jobEvent.findMany({
      where: { jobId },
      skip,
      take: limit,
      orderBy: { createdAt: 'asc' },
      include: { photos: { select: { id: true, url: true } } },
    }),
  ]);

  const items = events.map((ev) => ({
    id: ev.id,
    type: ev.type,
    fromStatus: ev.fromStatus,
    toStatus: ev.toStatus,
    note: ev.note,
    actorId: ev.actorId,
    photos: ev.photos,
    createdAt: ev.createdAt,
  }));

  return { items, meta: { page, limit, total } };
}

export async function advanceJob(jobId, technician, { to, note, mediaIds }) {
  if (!['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING'].includes(to)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid target status.');
  }

  return prisma.$transaction(async (tx) => {
    const job = await findAuthorizedJob(tx, jobId, technician);
    if (job.status === 'AWAITING_APPROVAL') {
      throw new ApiError(409, 'INVALID_STATE', 'Cannot advance job while awaiting customer approval.');
    }

    const allowedNext = VALID_TRANSITIONS[job.status] || [];
    if (!allowedNext.includes(to)) {
      throw new ApiError(409, 'INVALID_STATE', `Cannot move job from ${job.status} to ${to}.`);
    }

    if (to === 'DIAGNOSED' && (!note || !note.trim())) {
      throw new ApiError(422, 'EVIDENCE_REQUIRED', 'A diagnosis note is required.');
    }

    const mediaRecords = await validateMediaIds(tx, mediaIds, technician.id, {
      required: to === 'DIAGNOSED',
    });

    await tx.job.update({
      where: { id: jobId },
      data: { status: to },
    });

    const event = await tx.jobEvent.create({
      data: {
        jobId,
        actorId: technician.id,
        type: 'STATUS_CHANGE',
        fromStatus: job.status,
        toStatus: to,
        note: note?.trim() || null,
      },
    });

    await attachMediaToEvent(tx, mediaRecords, event.id);

    const updated = await findAuthorizedJob(tx, jobId, technician);
    return { job: formatJobResponse(updated, technician.role) };
  });
}

export async function postJobEvent(jobId, technician, { note, mediaIds }) {
  if (!note || !note.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Note is required.');
  }

  return prisma.$transaction(async (tx) => {
    const job = await findAuthorizedJob(tx, jobId, technician);
    if (job.status === 'AWAITING_APPROVAL' || ['COMPLETED', 'CANCELLED'].includes(job.status)) {
      throw new ApiError(409, 'INVALID_STATE', 'Cannot post updates in the current job state.');
    }

    const mediaRecords = await validateMediaIds(tx, mediaIds, technician.id, { required: false });

    const created = await tx.jobEvent.create({
      data: {
        jobId,
        actorId: technician.id,
        type: 'UPDATE',
        fromStatus: job.status,
        toStatus: job.status,
        note: note.trim(),
      },
    });

    await attachMediaToEvent(tx, mediaRecords, created.id);

    const photos = await tx.media.findMany({
      where: { jobEventId: created.id },
      select: { id: true, url: true },
    });

    return {
      event: {
        id: created.id,
        type: created.type,
        fromStatus: created.fromStatus,
        toStatus: created.toStatus,
        note: created.note,
        actorId: created.actorId,
        photos,
        createdAt: created.createdAt,
      },
    };
  });
}

export async function updatePartsAndWarranty(jobId, technician, { parts, warrantyDays }) {
  if (!Array.isArray(parts)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'parts must be an array.');
  }

  for (const line of parts) {
    if (!line.name || !LINE_GRADES.includes(line.grade) || !Number.isInteger(line.cost) || line.cost < 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Each part requires name, valid grade, and whole integer cost.');
    }
  }

  return prisma.$transaction(async (tx) => {
    const job = await findAuthorizedJob(tx, jobId, technician);
    if (!['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING'].includes(job.status)) {
      throw new ApiError(409, 'INVALID_STATE', 'Parts and warranty can only be set between DIAGNOSED and REPAIRING.');
    }

    const resolvedWarrantyDays = warrantyDays !== undefined ? warrantyDays : job.warrantyDays;
    if (!Number.isInteger(resolvedWarrantyDays) || resolvedWarrantyDays < 7) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'warrantyDays must be an integer of 7 or more.');
    }

    await tx.partUsed.deleteMany({ where: { jobId } });
    if (parts.length > 0) {
      await tx.partUsed.createMany({
        data: parts.map((p) => ({
          jobId,
          name: p.name.trim(),
          grade: p.grade,
          cost: p.cost,
        })),
      });
    }

    await tx.job.update({
      where: { id: jobId },
      data: { warrantyDays: resolvedWarrantyDays },
    });

    const savedParts = await tx.partUsed.findMany({
      where: { jobId },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, grade: true, cost: true },
    });

    return { parts: savedParts, warrantyDays: resolvedWarrantyDays };
  });
}

export async function markJobReady(jobId, technician, { note, mediaIds }) {
  return prisma.$transaction(async (tx) => {
    const job = await findAuthorizedJob(tx, jobId, technician);
    if (job.status !== 'REPAIRING') {
      throw new ApiError(409, 'INVALID_STATE', 'Job must be in REPAIRING state before marking READY.');
    }
    if (!job.partsUsed || job.partsUsed.length === 0) {
      throw new ApiError(422, 'PARTS_REQUIRED', 'Record fitted parts before marking READY.');
    }
    if (!job.warrantyDays || job.warrantyDays < 7) {
      throw new ApiError(422, 'WARRANTY_REQUIRED', 'Set warrantyDays (7 or more) before marking READY.');
    }

    const mediaRecords = await validateMediaIds(tx, mediaIds, technician.id, { required: true });

    const now = new Date();
    const hasClaimReopen = await tx.jobEvent.findFirst({
      where: { jobId, type: 'CLAIM_REOPENED' },
    });

    const warrantyEndsAt = hasClaimReopen && job.warrantyEndsAt
      ? job.warrantyEndsAt
      : new Date(now.getTime() + job.warrantyDays * 24 * 60 * 60 * 1000);

    await tx.job.update({
      where: { id: jobId },
      data: {
        status: 'READY',
        readyAt: now,
        warrantyEndsAt,
      },
    });

    const event = await tx.jobEvent.create({
      data: {
        jobId,
        actorId: technician.id,
        type: 'STATUS_CHANGE',
        fromStatus: 'REPAIRING',
        toStatus: 'READY',
        note: note?.trim() || 'Job marked READY.',
      },
    });

    await attachMediaToEvent(tx, mediaRecords, event.id);

    const updated = await findAuthorizedJob(tx, jobId, technician);
    return { job: formatJobResponse(updated, technician.role) };
  });
}

export async function cancelJob(jobId, user, { reason }) {
  return prisma.$transaction(async (tx) => {
    const job = await findAuthorizedJob(tx, jobId, user, { allowAdmin: true });

    if (['COMPLETED', 'CANCELLED'].includes(job.status)) {
      throw new ApiError(409, 'INVALID_STATE', 'Job is already closed.');
    }

    if (user.role === 'CUSTOMER' && job.status !== 'BOOKED') {
      throw new ApiError(409, 'INVALID_STATE', 'Customers can only cancel while BOOKED.');
    }

    if (['TECHNICIAN', 'ADMIN'].includes(user.role) && (!reason || !reason.trim())) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Cancellation reason is required.');
    }

    const now = new Date();

    await tx.changeRequest.updateMany({
      where: { jobId, status: 'PENDING' },
      data: { status: 'REJECTED', decisionAction: 'CANCEL', decidedBy: user.id, decidedAt: now },
    });

    await tx.job.update({
      where: { id: jobId },
      data: {
        status: 'CANCELLED',
        stateBeforeChange: null,
        cancelledBy: user.id,
        cancelReason: reason?.trim() || null,
        cancelledAt: now,
      },
    });

    await tx.jobEvent.create({
      data: {
        jobId,
        actorId: user.id,
        type: 'CANCELLED',
        fromStatus: job.status,
        toStatus: 'CANCELLED',
        note: reason?.trim() || `Cancelled by ${user.role}`,
      },
    });

    const updated = await findAuthorizedJob(tx, jobId, user, { allowAdmin: true });
    return { job: formatJobResponse(updated, user.role) };
  });
}

export async function confirmJob(jobId, customer, { method, amount }) {
  if (!PAYMENT_METHODS.includes(method)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid payment method.');
  }

  return prisma.$transaction(async (tx) => {
    const job = await findAuthorizedJob(tx, jobId, customer);
    if (job.status !== 'READY') {
      throw new ApiError(409, 'INVALID_STATE', 'Job must be READY before confirming completion.');
    }

    const paidAmount = amount !== undefined ? amount : job.total;
    if (!Number.isInteger(paidAmount) || paidAmount < 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'amount must be a whole integer.');
    }

    const now = new Date();
    const rateNum = Number(job.commissionRate);
    const commissionAmount = Math.round((job.total * rateNum) / 100);

    await tx.job.update({
      where: { id: jobId },
      data: {
        status: 'COMPLETED',
        completedAt: now,
        commissionAmount,
      },
    });

    const payment = await tx.payment.create({
      data: {
        jobId,
        kind: 'REPAIR',
        amount: paidAmount,
        method,
        recordedBy: customer.id,
        recordedAt: now,
      },
    });

    await tx.jobEvent.create({
      data: {
        jobId,
        actorId: customer.id,
        type: 'COMPLETED',
        fromStatus: 'READY',
        toStatus: 'COMPLETED',
        note: 'Customer confirmed completion.',
      },
    });

    const updated = await findAuthorizedJob(tx, jobId, customer);
    return {
      job: formatJobResponse(updated, customer.role),
      payment: {
        id: payment.id,
        jobId: payment.jobId,
        kind: payment.kind,
        amount: payment.amount,
        method: payment.method,
        recordedAt: payment.recordedAt,
      },
    };
  });
}

export async function sendBackJob(jobId, customer, { reason, mediaIds }) {
  if (!reason || !reason.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Reason is required.');
  }

  return prisma.$transaction(async (tx) => {
    const job = await findAuthorizedJob(tx, jobId, customer);
    if (job.status !== 'READY') {
      throw new ApiError(409, 'INVALID_STATE', 'Only a READY job can be sent back.');
    }
    if (job.sentBackOnce) {
      throw new ApiError(422, 'ALREADY_SENT_BACK', 'A job can be sent back only once.');
    }

    const mediaRecords = await validateMediaIds(tx, mediaIds, customer.id, { required: true });

    await tx.job.update({
      where: { id: jobId },
      data: {
        status: 'REPAIRING',
        sentBackOnce: true,
        readyAt: null,
        warrantyEndsAt: null,
      },
    });

    const event = await tx.jobEvent.create({
      data: {
        jobId,
        actorId: customer.id,
        type: 'SENT_BACK',
        fromStatus: 'READY',
        toStatus: 'REPAIRING',
        note: reason.trim(),
      },
    });

    await attachMediaToEvent(tx, mediaRecords, event.id);

    const updated = await findAuthorizedJob(tx, jobId, customer);
    return { job: formatJobResponse(updated, customer.role) };
  });
}