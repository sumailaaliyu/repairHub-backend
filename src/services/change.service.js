import { query, withTransaction } from '../db.js';
import ApiError from '../utils/apiError.js';
import { findAuthorizedJob, formatJobResponse } from './job.service.js';

const LINE_GRADES = ['ORIGINAL', 'COMPATIBLE', 'USED'];
const POST_DIAGNOSIS_STATES = ['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING'];

function mapChangeRow(row, lines = []) {
  return {
    id: row.id,
    jobId: row.job_id,
    requestedBy: row.requested_by,
    reason: row.reason,
    newTotal: row.new_total,
    originalScopePossible: row.original_scope_possible,
    status: row.status,
    decisionAction: row.decision_action,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
    lines,
  };
}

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

  return withTransaction(async (client) => {
    const job = await findAuthorizedJob(client, jobId, technician);

    if (job.status === 'AWAITING_APPROVAL') {
      throw new ApiError(409, 'CHANGE_PENDING', 'A price change is already pending on this job.');
    }

    if (!POST_DIAGNOSIS_STATES.includes(job.status)) {
      throw new ApiError(409, 'INVALID_STATE', 'Price changes are only allowed after diagnosis.');
    }

    const newTotal = job.total + addedSum;

    const changeRes = await client.query(
      `INSERT INTO change_requests (job_id, requested_by, reason, new_total, original_scope_possible, status)
       VALUES ($1, $2, $3, $4, $5, 'PENDING')
       RETURNING *`,
      [jobId, technician.id, reason.trim(), newTotal, originalScopePossible]
    );

    const savedLines = [];
    for (const line of lines) {
      const lineRes = await client.query(
        `INSERT INTO change_request_lines (change_request_id, name, grade, cost)
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, grade, cost`,
        [changeRes.rows[0].id, line.name.trim(), line.grade, line.cost]
      );
      savedLines.push(lineRes.rows[0]);
    }

    await client.query(
      `UPDATE jobs SET status = 'AWAITING_APPROVAL', state_before_change = $1, updated_at = NOW() WHERE id = $2`,
      [job.status, jobId]
    );

    await client.query(
      `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
       VALUES ($1, $2, 'CHANGE_REQUESTED', $3, 'AWAITING_APPROVAL', $4)`,
      [jobId, technician.id, job.status, reason.trim()]
    );

    return { change: mapChangeRow(changeRes.rows[0], savedLines) };
  });
}

export async function listJobChanges(jobId, user) {
  await findAuthorizedJob(null, jobId, user, { allowAdmin: true });

  const { rows } = await query(
    `SELECT
       cr.*,
       COALESCE(
         json_agg(json_build_object('id', crl.id, 'name', crl.name, 'grade', crl.grade, 'cost', crl.cost))
         FILTER (WHERE crl.id IS NOT NULL),
         '[]'::json
       ) AS lines
     FROM change_requests cr
     LEFT JOIN change_request_lines crl ON crl.change_request_id = cr.id
     WHERE cr.job_id = $1
     GROUP BY cr.id
     ORDER BY cr.created_at ASC`,
    [jobId]
  );

  return { items: rows.map((r) => mapChangeRow(r, r.lines)) };
}

export async function approveChange(changeId, customer) {
  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT cr.*, j.customer_id, j.state_before_change
       FROM change_requests cr
       JOIN jobs j ON j.id = cr.job_id
       WHERE cr.id = $1`,
      [changeId]
    );

    const change = res.rows[0];
    if (!change || change.customer_id !== customer.id) {
      throw new ApiError(404, 'NOT_FOUND', 'Change request not found.');
    }

    if (change.status !== 'PENDING' || change.state_before_change === null) {
      throw new ApiError(409, 'INVALID_STATE', 'This change request has already been decided.');
    }

    const restoredStatus = change.state_before_change || 'REPAIRING';
    const now = new Date();

    const updatedChangeRes = await client.query(
      `UPDATE change_requests
       SET status = 'APPROVED', decision_action = NULL, decided_by = $1, decided_at = $2
       WHERE id = $3
       RETURNING *`,
      [customer.id, now, changeId]
    );

    await client.query(
      `UPDATE jobs SET status = $1, state_before_change = NULL, total = $2, updated_at = NOW() WHERE id = $3`,
      [restoredStatus, change.new_total, change.job_id]
    );

    await client.query(
      `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
       VALUES ($1, $2, 'CHANGE_APPROVED', 'AWAITING_APPROVAL', $3, 'Customer approved price change.')`,
      [change.job_id, customer.id, restoredStatus]
    );

    const linesRes = await client.query(
      `SELECT id, name, grade, cost FROM change_request_lines WHERE change_request_id = $1`,
      [changeId]
    );

    const job = await findAuthorizedJob(client, change.job_id, customer);
    return {
      change: mapChangeRow(updatedChangeRes.rows[0], linesRes.rows),
      job: formatJobResponse(job, customer.role),
    };
  });
}

export async function rejectChange(changeId, customer, { action }) {
  if (!['CANCEL', 'CONTINUE_ORIGINAL'].includes(action)) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'action must be CANCEL or CONTINUE_ORIGINAL.');
  }

  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT cr.*, j.customer_id, j.state_before_change, j.diagnosis_fee
       FROM change_requests cr
       JOIN jobs j ON j.id = cr.job_id
       WHERE cr.id = $1`,
      [changeId]
    );

    const change = res.rows[0];
    if (!change || change.customer_id !== customer.id) {
      throw new ApiError(404, 'NOT_FOUND', 'Change request not found.');
    }

    if (change.status !== 'PENDING') {
      throw new ApiError(409, 'INVALID_STATE', 'This change request has already been decided.');
    }

    if (action === 'CONTINUE_ORIGINAL' && !change.original_scope_possible) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'Original scope is not possible for this job.');
    }

    const now = new Date();
    const restoredStatus = change.state_before_change || 'DIAGNOSED';

    const updatedChangeRes = await client.query(
      `UPDATE change_requests
       SET status = 'REJECTED', decision_action = $1, decided_by = $2, decided_at = $3
       WHERE id = $4
       RETURNING *`,
      [action, customer.id, now, changeId]
    );

    let payment = null;

    if (action === 'CONTINUE_ORIGINAL') {
      await client.query(
        `UPDATE jobs SET status = $1, state_before_change = NULL, updated_at = NOW() WHERE id = $2`,
        [restoredStatus, change.job_id]
      );

      await client.query(
        `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
         VALUES ($1, $2, 'CHANGE_REJECTED', 'AWAITING_APPROVAL', $3, 'Rejected change; continuing on original quote.')`,
        [change.job_id, customer.id, restoredStatus]
      );
    } else {
      await client.query(
        `UPDATE jobs
         SET status = 'CANCELLED',
             state_before_change = NULL,
             cancelled_by = $1,
             cancel_reason = 'Rejected price change.',
             cancelled_at = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [customer.id, now, change.job_id]
      );

      if (POST_DIAGNOSIS_STATES.includes(restoredStatus) && change.diagnosis_fee > 0) {
        const payRes = await client.query(
          `INSERT INTO payments (job_id, kind, amount, method, recorded_by, recorded_at)
           VALUES ($1, 'DIAGNOSIS_FEE', $2, 'OTHER', $3, $4)
           RETURNING id, job_id, kind, amount, method, recorded_at`,
          [change.job_id, change.diagnosis_fee, customer.id, now]
        );
        const p = payRes.rows[0];
        payment = {
          id: p.id,
          jobId: p.job_id,
          kind: p.kind,
          amount: p.amount,
          method: p.method,
          recordedAt: p.recorded_at,
        };
      }

      await client.query(
        `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
         VALUES ($1, $2, 'CANCELLED', 'AWAITING_APPROVAL', 'CANCELLED', 'Rejected price change and cancelled job.')`,
        [change.job_id, customer.id]
      );
    }

    const linesRes = await client.query(
      `SELECT id, name, grade, cost FROM change_request_lines WHERE change_request_id = $1`,
      [changeId]
    );

    const job = await findAuthorizedJob(client, change.job_id, customer);

    return {
      change: mapChangeRow(updatedChangeRes.rows[0], linesRes.rows),
      job: formatJobResponse(job, customer.role),
      payment,
    };
  });
}