import { query, withTransaction } from '../db.js';
import ApiError from '../utils/apiError.js';
import { computeJobPrompt } from './guardrail.service.js';

const VALID_TRANSITIONS = {
  BOOKED: ['DIAGNOSED'],
  DIAGNOSED: ['PARTS_ORDERED', 'REPAIRING'],
  PARTS_ORDERED: ['REPAIRING'],
};

const LINE_GRADES = ['ORIGINAL', 'COMPATIBLE', 'USED'];
const PAYMENT_METHODS = ['CASH', 'TRANSFER', 'CARD', 'OTHER'];

function mapJobRow(row) {
  return {
    id: row.id,
    requestId: row.request_id,
    quoteId: row.quote_id,
    customerId: row.customer_id,
    technicianId: row.technician_id,
    status: row.status,
    serviceMode: row.service_mode,
    scheduledAt: row.scheduled_at,
    diagnosisFee: row.diagnosis_fee,
    total: row.total,
    stateBeforeChange: row.state_before_change,
    sentBackOnce: row.sent_back_once,
    readyAt: row.ready_at,
    warrantyDays: row.warranty_days,
    completedAt: row.completed_at,
    warrantyEndsAt: row.warranty_ends_at,
    commissionRate: Number(row.commission_rate),
    commissionAmount: row.commission_amount,
    cancelledBy: row.cancelled_by,
    cancelReason: row.cancel_reason,
    cancelledAt: row.cancelled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function validateMediaIds(client, mediaIds, ownerId, { required = false } = {}) {
  const ids = mediaIds || [];
  if (required && ids.length === 0) {
    throw new ApiError(422, 'EVIDENCE_REQUIRED', 'At least one photo is required for this action.');
  }
  if (ids.length > 5) {
    throw new ApiError(422, 'LIMIT_EXCEEDED', 'A maximum of 5 photos is allowed per action.');
  }
  if (ids.length === 0) return [];

  const { rows } = await client.query(
    `SELECT id, url
     FROM media
     WHERE id = ANY($1::uuid[])
       AND uploaded_by = $2
       AND request_id IS NULL
       AND job_event_id IS NULL
       AND claim_id IS NULL`,
    [ids, ownerId]
  );

  if (rows.length !== ids.length) {
    throw new ApiError(422, 'MEDIA_INVALID', 'One or more photo IDs are invalid, already attached, or not yours.');
  }
  return rows;
}

async function attachMediaToEvent(client, mediaRows, jobEventId) {
  if (!mediaRows.length) return;
  const ids = mediaRows.map((m) => m.id);
  await client.query(
    `UPDATE media SET job_event_id = $1 WHERE id = ANY($2::uuid[])`,
    [jobEventId, ids]
  );
}

export async function findAuthorizedJob(dbClient, jobId, user, { allowAdmin = false } = {}) {
  const exec = dbClient || { query };
  const { rows } = await exec.query(
    `SELECT
       j.*,
       r.address AS request_address,
       c.full_name AS customer_name,
       c.phone AS customer_phone,
       t.full_name AS technician_name,
       t.phone AS technician_phone,
       tp.workshop_address AS workshop_address
     FROM jobs j
     LEFT JOIN requests r ON r.id = j.request_id
     JOIN users c ON c.id = j.customer_id
     JOIN users t ON t.id = j.technician_id
     LEFT JOIN technician_profiles tp ON tp.user_id = j.technician_id
     WHERE j.id = $1`,
    [jobId]
  );

  const row = rows[0];
  if (!row) {
    throw new ApiError(404, 'NOT_FOUND', 'Job not found.');
  }

  const isCustomer = user.role === 'CUSTOMER' && row.customer_id === user.id;
  const isTechnician = user.role === 'TECHNICIAN' && row.technician_id === user.id;
  const isAdmin = allowAdmin && user.role === 'ADMIN';

  if (!isCustomer && !isTechnician && !isAdmin) {
    throw new ApiError(404, 'NOT_FOUND', 'Job not found.');
  }

  const partsRes = await exec.query(
    `SELECT id, name, grade, cost FROM parts_used WHERE job_id = $1 ORDER BY created_at ASC`,
    [jobId]
  );

  const changesRes = await exec.query(
    `SELECT id, job_id, requested_by, reason, new_total, original_scope_possible,
            status, decision_action, decided_by, decided_at, created_at
     FROM change_requests
     WHERE job_id = $1
     ORDER BY created_at DESC`,
    [jobId]
  );

  const lastEventRes = await exec.query(
    `SELECT created_at FROM job_events WHERE job_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [jobId]
  );

  return {
    ...mapJobRow(row),
    parts: partsRes.rows,
    changes: changesRes.rows.map((c) => ({
      id: c.id,
      jobId: c.job_id,
      requestedBy: c.requested_by,
      reason: c.reason,
      newTotal: c.new_total,
      originalScopePossible: c.original_scope_possible,
      status: c.status,
      decisionAction: c.decision_action,
      decidedBy: c.decided_by,
      decidedAt: c.decided_at,
      createdAt: c.created_at,
    })),
    lastEventAt: lastEventRes.rows[0]?.created_at || null,
    contacts: {
      customer: {
        name: row.customer_name,
        phone: row.customer_phone,
        address: row.request_address ?? null,
      },
      technician: {
        id: row.technician_id,
        name: row.technician_name,
        verified: true,
        phone: row.technician_phone,
        workshopAddress: row.workshop_address ?? null,
      },
    },
  };
}

export function formatJobResponse(job, viewerRole) {
  const pendingChange = (job.changes || []).find((c) => c.status === 'PENDING') || null;

  let customerBlock = null;
  let technicianBlock = null;

  if (job.status !== 'CANCELLED') {
    if (viewerRole === 'TECHNICIAN' || viewerRole === 'ADMIN') {
      customerBlock = job.contacts?.customer || null;
    }
    if (viewerRole === 'CUSTOMER' || viewerRole === 'ADMIN') {
      technicianBlock = job.contacts?.technician || null;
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
    parts: job.parts || [],
    warrantyDays: job.warrantyDays,
    readyAt: job.readyAt,
    warrantyEndsAt: job.warrantyEndsAt,
    completedAt: job.completedAt,
    sentBackOnce: job.sentBackOnce,
    pendingChange,
    commission: {
      rate: job.commissionRate,
      amount: job.commissionAmount,
    },
    cancelledBy: job.cancelledBy,
    cancelReason: job.cancelReason,
    cancelledAt: job.cancelledAt,
    prompt: computeJobPrompt(job, job.lastEventAt, pendingChange),
    createdAt: job.createdAt,
  };
}

export async function listJobs(user, { status, page = 1, limit = 10 }) {
  const offset = (page - 1) * limit;
  const conditions = [user.role === 'CUSTOMER' ? 'j.customer_id = $1' : 'j.technician_id = $1'];
  const params = [user.id];

  if (status) {
    const statuses = status.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (statuses.length > 0) {
      params.push(statuses);
      conditions.push(`j.status = ANY($${params.length}::job_status[])`);
    }
  }

  const whereSql = `WHERE ${conditions.join(' AND ')}`;

  const countRes = await query(`SELECT COUNT(*)::int AS total FROM jobs j ${whereSql}`, params);
  const total = countRes.rows[0].total;

  const listParams = [...params, limit, offset];
  const { rows } = await query(
    `SELECT
       j.*,
       (
         SELECT json_build_object('id', cr.id, 'createdAt', cr.created_at)
         FROM change_requests cr
         WHERE cr.job_id = j.id AND cr.status = 'PENDING'
         LIMIT 1
       ) AS pending_change,
       (
         SELECT je.created_at
         FROM job_events je
         WHERE je.job_id = j.id
         ORDER BY je.created_at DESC
         LIMIT 1
       ) AS last_event_at
     FROM jobs j
     ${whereSql}
     ORDER BY j.created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    listParams
  );

  const items = rows.map((row) => {
    const mapped = mapJobRow(row);
    return {
      id: mapped.id,
      status: mapped.status,
      scheduledAt: mapped.scheduledAt,
      total: mapped.total,
      warrantyEndsAt: mapped.warrantyEndsAt,
      prompt: computeJobPrompt(mapped, row.last_event_at, row.pending_change),
    };
  });

  return { items, meta: { page, limit, total } };
}

export async function getJobById(jobId, user) {
  const job = await findAuthorizedJob(null, jobId, user, { allowAdmin: true });
  return { job: formatJobResponse(job, user.role) };
}

export async function listJobEvents(jobId, user, { page = 1, limit = 10 }) {
  await findAuthorizedJob(null, jobId, user, { allowAdmin: true });
  const offset = (page - 1) * limit;

  const countRes = await query(
    `SELECT COUNT(*)::int AS total FROM job_events WHERE job_id = $1`,
    [jobId]
  );
  const total = countRes.rows[0].total;

  const { rows } = await query(
    `SELECT
       je.id,
       je.type,
       je.from_status,
       je.to_status,
       je.note,
       je.actor_id,
       je.created_at,
       COALESCE(
         json_agg(json_build_object('id', m.id, 'url', m.url)) FILTER (WHERE m.id IS NOT NULL),
         '[]'::json
       ) AS photos
     FROM job_events je
     LEFT JOIN media m ON m.job_event_id = je.id
     WHERE je.job_id = $1
     GROUP BY je.id
     ORDER BY je.created_at ASC
     LIMIT $2 OFFSET $3`,
    [jobId, limit, offset]
  );

  return {
    items: rows.map((r) => ({
      id: r.id,
      type: r.type,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      note: r.note,
      actorId: r.actor_id,
      photos: r.photos,
      createdAt: r.created_at,
    })),
    meta: { page, limit, total },
  };
}

export async function advanceJob(jobId, technician, { to, note, mediaIds }) {
  if (!['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING'].includes(to)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid target status.');
  }

  return withTransaction(async (client) => {
    const job = await findAuthorizedJob(client, jobId, technician);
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

    const mediaRows = await validateMediaIds(client, mediaIds, technician.id, {
      required: to === 'DIAGNOSED',
    });

    await client.query(`UPDATE jobs SET status = $1, updated_at = NOW() WHERE id = $2`, [to, jobId]);

    const eventRes = await client.query(
      `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
       VALUES ($1, $2, 'STATUS_CHANGE', $3, $4, $5)
       RETURNING id`,
      [jobId, technician.id, job.status, to, note?.trim() || null]
    );

    await attachMediaToEvent(client, mediaRows, eventRes.rows[0].id);

    const updated = await findAuthorizedJob(client, jobId, technician);
    return { job: formatJobResponse(updated, technician.role) };
  });
}

export async function postJobEvent(jobId, technician, { note, mediaIds }) {
  if (!note || !note.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Note is required.');
  }

  return withTransaction(async (client) => {
    const job = await findAuthorizedJob(client, jobId, technician);
    if (job.status === 'AWAITING_APPROVAL' || ['COMPLETED', 'CANCELLED'].includes(job.status)) {
      throw new ApiError(409, 'INVALID_STATE', 'Cannot post updates in the current job state.');
    }

    const mediaRows = await validateMediaIds(client, mediaIds, technician.id, { required: false });

    const eventRes = await client.query(
      `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
       VALUES ($1, $2, 'UPDATE', $3, $3, $4)
       RETURNING id, type, from_status, to_status, note, actor_id, created_at`,
      [jobId, technician.id, job.status, note.trim()]
    );

    const ev = eventRes.rows[0];
    await attachMediaToEvent(client, mediaRows, ev.id);

    return {
      event: {
        id: ev.id,
        type: ev.type,
        fromStatus: ev.from_status,
        toStatus: ev.to_status,
        note: ev.note,
        actorId: ev.actor_id,
        photos: mediaRows,
        createdAt: ev.created_at,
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

  return withTransaction(async (client) => {
    const job = await findAuthorizedJob(client, jobId, technician);
    if (!['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING'].includes(job.status)) {
      throw new ApiError(409, 'INVALID_STATE', 'Parts and warranty can only be set between DIAGNOSED and REPAIRING.');
    }

    const resolvedWarrantyDays = warrantyDays !== undefined ? warrantyDays : job.warrantyDays;
    if (!Number.isInteger(resolvedWarrantyDays) || resolvedWarrantyDays < 7) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'warrantyDays must be an integer of 7 or more.');
    }

    await client.query(`DELETE FROM parts_used WHERE job_id = $1`, [jobId]);

    for (const part of parts) {
      await client.query(
        `INSERT INTO parts_used (job_id, name, grade, cost) VALUES ($1, $2, $3, $4)`,
        [jobId, part.name.trim(), part.grade, part.cost]
      );
    }

    await client.query(
      `UPDATE jobs SET warranty_days = $1, updated_at = NOW() WHERE id = $2`,
      [resolvedWarrantyDays, jobId]
    );

    const savedParts = await client.query(
      `SELECT id, name, grade, cost FROM parts_used WHERE job_id = $1 ORDER BY created_at ASC`,
      [jobId]
    );

    return { parts: savedParts.rows, warrantyDays: resolvedWarrantyDays };
  });
}

export async function markJobReady(jobId, technician, { note, mediaIds }) {
  return withTransaction(async (client) => {
    const job = await findAuthorizedJob(client, jobId, technician);
    if (job.status !== 'REPAIRING') {
      throw new ApiError(409, 'INVALID_STATE', 'Job must be in REPAIRING state before marking READY.');
    }
    if (!job.parts || job.parts.length === 0) {
      throw new ApiError(422, 'PARTS_REQUIRED', 'Record fitted parts before marking READY.');
    }
    if (!job.warrantyDays || job.warrantyDays < 7) {
      throw new ApiError(422, 'WARRANTY_REQUIRED', 'Set warrantyDays (7 or more) before marking READY.');
    }

    const mediaRows = await validateMediaIds(client, mediaIds, technician.id, { required: true });

    const reopenRes = await client.query(
      `SELECT 1 FROM job_events WHERE job_id = $1 AND type = 'CLAIM_REOPENED' LIMIT 1`,
      [jobId]
    );
    const hasClaimReopen = reopenRes.rowCount > 0;

    const now = new Date();
    const warrantyEndsAt = hasClaimReopen && job.warrantyEndsAt
      ? job.warrantyEndsAt
      : new Date(now.getTime() + job.warrantyDays * 24 * 60 * 60 * 1000);

    await client.query(
      `UPDATE jobs
       SET status = 'READY', ready_at = $1, warranty_ends_at = $2, updated_at = NOW()
       WHERE id = $3`,
      [now, warrantyEndsAt, jobId]
    );

    const eventRes = await client.query(
      `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
       VALUES ($1, $2, 'STATUS_CHANGE', 'REPAIRING', 'READY', $3)
       RETURNING id`,
      [jobId, technician.id, note?.trim() || 'Job marked READY.']
    );

    await attachMediaToEvent(client, mediaRows, eventRes.rows[0].id);

    const updated = await findAuthorizedJob(client, jobId, technician);
    return { job: formatJobResponse(updated, technician.role) };
  });
}

export async function cancelJob(jobId, user, { reason }) {
  return withTransaction(async (client) => {
    const job = await findAuthorizedJob(client, jobId, user, { allowAdmin: true });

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

    await client.query(
      `UPDATE change_requests
       SET status = 'REJECTED', decision_action = 'CANCEL', decided_by = $1, decided_at = $2
       WHERE job_id = $3 AND status = 'PENDING'`,
      [user.id, now, jobId]
    );

    await client.query(
      `UPDATE jobs
       SET status = 'CANCELLED',
           state_before_change = NULL,
           cancelled_by = $1,
           cancel_reason = $2,
           cancelled_at = $3,
           updated_at = NOW()
       WHERE id = $4`,
      [user.id, reason?.trim() || null, now, jobId]
    );

    await client.query(
      `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
       VALUES ($1, $2, 'CANCELLED', $3, 'CANCELLED', $4)`,
      [jobId, user.id, job.status, reason?.trim() || `Cancelled by ${user.role}`]
    );

    const updated = await findAuthorizedJob(client, jobId, user, { allowAdmin: true });
    return { job: formatJobResponse(updated, user.role) };
  });
}

export async function confirmJob(jobId, customer, { method, amount }) {
  if (!PAYMENT_METHODS.includes(method)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid payment method.');
  }

  return withTransaction(async (client) => {
    const job = await findAuthorizedJob(client, jobId, customer);
    if (job.status !== 'READY') {
      throw new ApiError(409, 'INVALID_STATE', 'Job must be READY before confirming completion.');
    }

    const paidAmount = amount !== undefined ? amount : job.total;
    if (!Number.isInteger(paidAmount) || paidAmount < 0) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'amount must be a whole integer.');
    }

    const now = new Date();
    const commissionAmount = Math.round((job.total * job.commissionRate) / 100);

    await client.query(
      `UPDATE jobs
       SET status = 'COMPLETED', completed_at = $1, commission_amount = $2, updated_at = NOW()
       WHERE id = $3`,
      [now, commissionAmount, jobId]
    );

    const paymentRes = await client.query(
      `INSERT INTO payments (job_id, kind, amount, method, recorded_by, recorded_at)
       VALUES ($1, 'REPAIR', $2, $3, $4, $5)
       RETURNING id, job_id, kind, amount, method, recorded_at`,
      [jobId, paidAmount, method, customer.id, now]
    );

    await client.query(
      `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
       VALUES ($1, $2, 'COMPLETED', 'READY', 'COMPLETED', 'Customer confirmed completion.')`,
      [jobId, customer.id]
    );

    const p = paymentRes.rows[0];
    const updated = await findAuthorizedJob(client, jobId, customer);

    return {
      job: formatJobResponse(updated, customer.role),
      payment: {
        id: p.id,
        jobId: p.job_id,
        kind: p.kind,
        amount: p.amount,
        method: p.method,
        recordedAt: p.recorded_at,
      },
    };
  });
}

export async function sendBackJob(jobId, customer, { reason, mediaIds }) {
  if (!reason || !reason.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Reason is required.');
  }

  return withTransaction(async (client) => {
    const job = await findAuthorizedJob(client, jobId, customer);
    if (job.status !== 'READY') {
      throw new ApiError(409, 'INVALID_STATE', 'Only a READY job can be sent back.');
    }
    if (job.sentBackOnce) {
      throw new ApiError(422, 'ALREADY_SENT_BACK', 'A job can be sent back only once.');
    }

    const mediaRows = await validateMediaIds(client, mediaIds, customer.id, { required: true });

    await client.query(
      `UPDATE jobs
       SET status = 'REPAIRING', sent_back_once = true, ready_at = NULL, warranty_ends_at = NULL, updated_at = NOW()
       WHERE id = $1`,
      [jobId]
    );

    const eventRes = await client.query(
      `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
       VALUES ($1, $2, 'SENT_BACK', 'READY', 'REPAIRING', $3)
       RETURNING id`,
      [jobId, customer.id, reason.trim()]
    );

    await attachMediaToEvent(client, mediaRows, eventRes.rows[0].id);

    const updated = await findAuthorizedJob(client, jobId, customer);
    return { job: formatJobResponse(updated, customer.role) };
  });
}