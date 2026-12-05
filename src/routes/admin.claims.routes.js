
import express from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { getPhotosFor } from '../services/media.js';
import { notify } from '../services/notify.js';

const router = express.Router();
const admin = [authenticate, requireRole('ADMIN')];
const id = z.string().uuid();

const notFound = () => new AppError(404, 'NOT_FOUND', 'Claim not found');

const resolveSchema = z.object({
  outcome: z.string().trim().min(1).max(2000),
  reason: z.string().trim().min(1).max(2000),
});

const claimView = (c, photos = []) => ({
  id: c.id,
  jobId: c.job_id,
  status: c.status,
  description: c.description,
  photos,
  respondBy: new Date(new Date(c.created_at).getTime() + 86400000).toISOString(),
  declineReason: c.decline_reason,
  outcome: c.outcome ? {
    text: c.outcome,
    reason: c.outcome_reason,
    resolvedAt: c.resolved_at,
  } : null,
  createdAt: c.created_at,
});

// GET /admin/claims?queue=escalated|open|all&page=&limit=
router.get(
  '/admin/claims',
  ...admin,
  asyncHandler(async (req, res) => {
    const queue = req.query.queue || 'escalated';
    if (!['escalated', 'open', 'all'].includes(queue)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid claims queue');
    }

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 100);

    const condition = queue === 'escalated'
      ? "(c.status = 'DECLINED' OR (c.status = 'OPEN' AND c.created_at <= now() - interval '24 hours'))"
      : queue === 'open'
        ? "c.status = 'OPEN'"
        : 'TRUE';

    const total = await pool.query(
      `SELECT count(*)::int AS n FROM claims c WHERE ${condition}`
    );

    const result = await pool.query(
      `SELECT c.id AS claim_id, c.job_id, c.status, c.created_at,
              c.created_at + interval '24 hours' AS respond_by,
              CASE
                WHEN c.status = 'DECLINED' THEN 'DECLINED'
                WHEN c.status = 'OPEN' AND c.created_at <= now() - interval '24 hours'
                  THEN 'NO_RESPONSE_24H'
                ELSE NULL
              END AS escalated_because
         FROM claims c
        WHERE ${condition}
        ORDER BY c.created_at ASC
        LIMIT $1 OFFSET $2`,
      [limit, (page - 1) * limit]
    );

    ok(res, {
      items: result.rows.map((c) => ({
        claimId: c.claim_id,
        jobId: c.job_id,
        status: c.status,
        createdAt: c.created_at,
        respondBy: c.respond_by,
        escalatedBecause: c.escalated_because,
      })),
      meta: {
        page,
        limit,
        total: total.rows[0].n,
        totalPages: Math.ceil(total.rows[0].n / limit),
      },
    });
  })
);

// GET /admin/claims/:id
router.get(
  '/admin/claims/:id',
  ...admin,
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw notFound();

    const result = await pool.query(
      `SELECT c.*,
              j.status AS job_status, j.service_mode, j.scheduled_at,
              j.total, j.warranty_days, j.ready_at, j.warranty_ends_at,
              cu.full_name AS customer_name, cu.phone AS customer_phone,
              tu.full_name AS technician_name, tu.phone AS technician_phone
         FROM claims c
         JOIN jobs j ON j.id = c.job_id
         JOIN users cu ON cu.id = c.customer_id
         JOIN users tu ON tu.id = j.technician_id
        WHERE c.id = $1`,
      [req.params.id]
    );

    const c = result.rows[0];
    if (!c) throw notFound();

    const [events, changes, parts, quote] = await Promise.all([
      pool.query(
        `SELECT id, type, from_status, to_status, note, actor_id, created_at
           FROM job_events WHERE job_id = $1 ORDER BY created_at`,
        [c.job_id]
      ),
      pool.query(
        `SELECT * FROM change_requests WHERE job_id = $1 ORDER BY created_at`,
        [c.job_id]
      ),
      pool.query(
        `SELECT name, grade, cost FROM parts_used WHERE job_id = $1 ORDER BY created_at`,
        [c.job_id]
      ),
      pool.query(
        `SELECT q.id, q.diagnosis_fee, q.labour, q.estimated_hours,
                q.warranty_days, q.total
           FROM quotes q JOIN jobs j ON j.quote_id = q.id
          WHERE j.id = $1`,
        [c.job_id]
      ),
    ]);

    const eventPhotos = await getPhotosFor(pool, 'jobEvent', events.rows.map((e) => e.id));
    const claimPhotos = await getPhotosFor(pool, 'claim', [c.id]);

    const changeLines = await pool.query(
      `SELECT change_request_id, name, grade, cost
         FROM change_request_lines
        WHERE change_request_id = ANY($1::uuid[])`,
      [changes.rows.map((x) => x.id)]
    );

    const linesByChange = new Map();
    for (const line of changeLines.rows) {
      if (!linesByChange.has(line.change_request_id)) {
        linesByChange.set(line.change_request_id, []);
      }
      linesByChange.get(line.change_request_id).push({
        name: line.name,
        grade: line.grade,
        cost: line.cost,
      });
    }

    ok(res, {
      claim: claimView(c, claimPhotos.get(c.id)),
      job: {
        id: c.job_id,
        status: c.job_status,
        serviceMode: c.service_mode,
        scheduledAt: c.scheduled_at,
        total: c.total,
        warrantyDays: c.warranty_days,
        readyAt: c.ready_at,
        warrantyEndsAt: c.warranty_ends_at,
        quote: quote.rows[0] || null,
        parts: parts.rows,
      },
      events: events.rows.map((e) => ({
        id: e.id,
        type: e.type,
        fromStatus: e.from_status,
        toStatus: e.to_status,
        note: e.note,
        actorId: e.actor_id,
        photos: eventPhotos.get(e.id),
        createdAt: e.created_at,
      })),
      changes: changes.rows.map((change) => ({
        id: change.id,
        jobId: change.job_id,
        reason: change.reason,
        lines: linesByChange.get(change.id) || [],
        newTotal: change.new_total,
        originalScopePossible: change.original_scope_possible,
        status: change.status,
        decisionAction: change.decision_action,
        decidedAt: change.decided_at,
        createdAt: change.created_at,
      })),
      customer: { name: c.customer_name, phone: c.customer_phone },
      technician: { name: c.technician_name, phone: c.technician_phone },
    });
  })
);

// POST /admin/claims/:id/resolve
router.post(
  '/admin/claims/:id/resolve',
  ...admin,
  validate(resolveSchema),
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw notFound();

    const result = await withTransaction(async (client) => {
      const claim = (await client.query(
        'SELECT * FROM claims WHERE id = $1 FOR UPDATE',
        [req.params.id]
      )).rows[0];

      if (!claim) throw notFound();

      if (!['OPEN', 'DECLINED'].includes(claim.status)) {
        throw new AppError(409, 'INVALID_STATE', 'This claim has already been resolved');
      }

      const updated = (await client.query(
        `UPDATE claims
            SET status = 'RESOLVED',
                admin_id = $2,
                outcome = $3,
                outcome_reason = $4,
                resolved_at = now(),
                updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [claim.id, req.user.id, req.body.outcome, req.body.reason]
      )).rows[0];

      const job = (await client.query(
        'SELECT technician_id FROM jobs WHERE id = $1',
        [claim.job_id]
      )).rows[0];

      return { claim: updated, customerId: claim.customer_id, technicianId: job.technician_id };
    });

    notify(result.customerId, 'CLAIM_RESOLVED', { claimId: result.claim.id });
    notify(result.technicianId, 'CLAIM_RESOLVED', { claimId: result.claim.id });

    ok(res, { claim: claimView(result.claim) });
  })
);

// GET /admin/jobs?queue=stalled&page=&limit=
router.get(
  '/admin/jobs',
  ...admin,
  asyncHandler(async (req, res) => {
    if (req.query.queue && req.query.queue !== 'stalled') {
      throw new AppError(400, 'VALIDATION_ERROR', 'Queue must be stalled');
    }

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 100);

    const result = await pool.query(
      `WITH job_activity AS (
         SELECT j.*,
                cu.full_name AS customer_name, cu.phone AS customer_phone,
                tu.full_name AS technician_name, tu.phone AS technician_phone,
                COALESCE(last_event.created_at, j.created_at) AS last_update,
                pending_change.created_at AS change_created
           FROM jobs j
           JOIN users cu ON cu.id = j.customer_id
           JOIN users tu ON tu.id = j.technician_id
           LEFT JOIN LATERAL (
             SELECT created_at FROM job_events
              WHERE job_id = j.id ORDER BY created_at DESC LIMIT 1
           ) last_event ON TRUE
           LEFT JOIN LATERAL (
             SELECT created_at FROM change_requests
              WHERE job_id = j.id AND status = 'PENDING'
              ORDER BY created_at DESC LIMIT 1
           ) pending_change ON TRUE
       ),
       stalled AS (
         SELECT *,
           CASE
             WHEN status = 'BOOKED'
               AND scheduled_at < now() - interval '48 hours'
               THEN 'TECHNICIAN_NO_START'
             WHEN status IN ('DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING')
               AND last_update < now() - interval '96 hours'
               THEN 'TECHNICIAN_NO_UPDATE'
             WHEN status = 'AWAITING_APPROVAL'
               AND change_created < now() - interval '48 hours'
               THEN 'CHANGE_UNANSWERED'
             WHEN status = 'READY'
               AND ready_at < now() - interval '72 hours'
               THEN 'CUSTOMER_NOT_CONFIRMING'
             ELSE NULL
           END AS stalled_reason,
           CASE
             WHEN status = 'BOOKED' THEN scheduled_at
             WHEN status = 'AWAITING_APPROVAL' THEN change_created
             WHEN status = 'READY' THEN ready_at
             ELSE last_update
           END AS stalled_since
         FROM job_activity
       )
       SELECT id AS job_id, status, stalled_reason, stalled_since,
              floor(extract(epoch FROM (now() - stalled_since)) / 3600)::int AS hours_stalled,
              customer_name, customer_phone, technician_name, technician_phone
         FROM stalled
        WHERE stalled_reason IS NOT NULL
        ORDER BY stalled_since ASC
        LIMIT $1 OFFSET $2`,
      [limit, (page - 1) * limit]
    );

    const count = await pool.query(
      `SELECT count(*)::int AS n FROM (
         SELECT j.id
           FROM jobs j
           LEFT JOIN LATERAL (
             SELECT created_at FROM job_events
              WHERE job_id = j.id ORDER BY created_at DESC LIMIT 1
           ) e ON TRUE
           LEFT JOIN LATERAL (
             SELECT created_at FROM change_requests
              WHERE job_id = j.id AND status = 'PENDING'
              ORDER BY created_at DESC LIMIT 1
           ) c ON TRUE
          WHERE
            (j.status = 'BOOKED' AND j.scheduled_at < now() - interval '48 hours')
            OR (j.status IN ('DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING')
                AND COALESCE(e.created_at, j.created_at) < now() - interval '96 hours')
            OR (j.status = 'AWAITING_APPROVAL'
                AND c.created_at < now() - interval '48 hours')
            OR (j.status = 'READY' AND j.ready_at < now() - interval '72 hours')
       ) s`
    );

    ok(res, {
      items: result.rows.map((j) => ({
        jobId: j.job_id,
        status: j.status,
        stalledReason: j.stalled_reason,
        stalledSince: j.stalled_since,
        hoursStalled: j.hours_stalled,
        customer: { name: j.customer_name, phone: j.customer_phone },
        technician: { name: j.technician_name, phone: j.technician_phone },
      })),
      meta: {
        page,
        limit,
        total: count.rows[0].n,
        totalPages: Math.ceil(count.rows[0].n / limit),
      },
    });
  })
);

export default router;
