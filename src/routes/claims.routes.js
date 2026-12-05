
import express from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import { attachMedia, getPhotosFor } from '../services/media.js';
import { notify } from '../services/notify.js';

const router = express.Router();
const id = z.string().uuid();

const customer = [authenticate, requireRole('CUSTOMER')];
const technician = [authenticate, requireRole('TECHNICIAN'), requireVerified];

const notFound = () => new AppError(404, 'NOT_FOUND', 'Claim not found');

const raiseSchema = z.object({
  description: z.string().trim().min(1).max(3000),
  mediaIds: z.array(id).min(1).max(5),
});

const respondSchema = z.object({
  action: z.enum(['ACCEPT', 'DECLINE']),
  reason: z.string().trim().max(1000).optional(),
}).refine(
  (v) => v.action !== 'DECLINE' || Boolean(v.reason),
  { message: 'A reason is required when declining', path: ['reason'] }
);

const claimView = (c, photos = []) => ({
  id: c.id,
  jobId: c.job_id,
  status: c.status,
  description: c.description,
  photos,
  respondBy: new Date(new Date(c.created_at).getTime() + 24 * 60 * 60 * 1000).toISOString(),
  declineReason: c.decline_reason,
  outcome: c.outcome ? {
    text: c.outcome,
    reason: c.outcome_reason,
    resolvedAt: c.resolved_at,
  } : null,
  createdAt: c.created_at,
});

// POST /jobs/:id/claims
router.post(
  '/jobs/:id/claims',
  ...customer,
  validate(raiseSchema),
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw notFound();

    const result = await withTransaction(async (client) => {
      const job = (await client.query(
        `SELECT * FROM jobs
          WHERE id = $1 AND customer_id = $2
          FOR UPDATE`,
        [req.params.id, req.user.id]
      )).rows[0];

      if (!job) throw notFound();

      if (job.status !== 'COMPLETED') {
        throw new AppError(409, 'INVALID_STATE', 'A claim can only be raised on a completed job');
      }

      if (!job.warranty_ends_at || new Date(job.warranty_ends_at) < new Date()) {
        throw new AppError(422, 'WARRANTY_EXPIRED', 'The warranty period has expired');
      }

      const existing = await client.query(
        "SELECT id FROM claims WHERE job_id = $1 AND status = 'OPEN'",
        [job.id]
      );

      if (existing.rowCount) {
        throw new AppError(409, 'CLAIM_OPEN', 'This job already has an open claim');
      }

      const claim = (await client.query(
        `INSERT INTO claims (job_id, customer_id, description)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [job.id, req.user.id, req.body.description]
      )).rows[0];

      await attachMedia(client, {
        mediaIds: req.body.mediaIds,
        userId: req.user.id,
        parent: 'claim',
        parentId: claim.id,
        min: 1,
      });

      return { claim, technicianId: job.technician_id };
    });

    notify(result.technicianId, 'CLAIM_RAISED', {
      jobId: req.params.id,
      claimId: result.claim.id,
    });

    const photos = await getPhotosFor(pool, 'claim', [result.claim.id]);
    ok(res, { claim: claimView(result.claim, photos.get(result.claim.id)) }, 201);
  })
);

// GET /claims
router.get(
  '/claims',
  authenticate,
  requireRole('CUSTOMER', 'TECHNICIAN'),
  asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 100);
    const status = req.query.status || null;

    const ownership = req.user.role === 'CUSTOMER'
      ? 'c.customer_id = $1'
      : 'j.technician_id = $1';

    const params = [req.user.id, status, limit, (page - 1) * limit];

    const total = await pool.query(
      `SELECT count(*)::int AS n
         FROM claims c JOIN jobs j ON j.id = c.job_id
        WHERE ${ownership} AND ($2::text IS NULL OR c.status::text = $2)`,
      params.slice(0, 2)
    );

    const rows = await pool.query(
      `SELECT c.*
         FROM claims c JOIN jobs j ON j.id = c.job_id
        WHERE ${ownership} AND ($2::text IS NULL OR c.status::text = $2)
        ORDER BY c.created_at DESC
        LIMIT $3 OFFSET $4`,
      params
    );

    const photos = await getPhotosFor(pool, 'claim', rows.rows.map((c) => c.id));

    ok(res, {
      items: rows.rows.map((c) => claimView(c, photos.get(c.id))),
      meta: {
        page,
        limit,
        total: total.rows[0].n,
        totalPages: Math.ceil(total.rows[0].n / limit),
      },
    });
  })
);

// GET /claims/:id
router.get(
  '/claims/:id',
  authenticate,
  requireRole('CUSTOMER', 'TECHNICIAN', 'ADMIN'),
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw notFound();

    const result = await pool.query(
      `SELECT c.*
         FROM claims c
         JOIN jobs j ON j.id = c.job_id
        WHERE c.id = $1
          AND (
            $2::user_role = 'ADMIN'
            OR ($2::user_role = 'CUSTOMER' AND c.customer_id = $3)
            OR ($2::user_role = 'TECHNICIAN' AND j.technician_id = $3)
          )`,
      [req.params.id, req.user.role, req.user.id]
    );

    const claim = result.rows[0];
    if (!claim) throw notFound();

    const photos = await getPhotosFor(pool, 'claim', [claim.id]);
    ok(res, { claim: claimView(claim, photos.get(claim.id)) });
  })
);

// POST /claims/:id/respond
router.post(
  '/claims/:id/respond',
  ...technician,
  validate(respondSchema),
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw notFound();

    const result = await withTransaction(async (client) => {
      const claim = (await client.query(
        `SELECT c.*, j.technician_id, j.status AS job_status
           FROM claims c
           JOIN jobs j ON j.id = c.job_id
          WHERE c.id = $1 AND j.technician_id = $2
          FOR UPDATE OF c, j`,
        [req.params.id, req.user.id]
      )).rows[0];

      if (!claim) throw notFound();
      if (claim.status !== 'OPEN') {
        throw new AppError(409, 'INVALID_STATE', 'This claim has already been decided');
      }

      const accepted = req.body.action === 'ACCEPT';

      const updated = (await client.query(
        `UPDATE claims
            SET status = $2::claim_status,
                responded_at = now(),
                decline_reason = $3,
                updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [claim.id, accepted ? 'ACCEPTED' : 'DECLINED', accepted ? null : req.body.reason]
      )).rows[0];

      let job = null;

      if (accepted) {
        job = (await client.query(
          `UPDATE jobs
              SET status = 'REPAIRING',
                  ready_at = NULL,
                  updated_at = now()
            WHERE id = $1
            RETURNING *`,
          [claim.job_id]
        )).rows[0];

        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
           VALUES ($1, $2, 'CLAIM_REOPENED', $3, 'REPAIRING', $4)`,
          [claim.job_id, req.user.id, claim.job_status, 'Technician accepted warranty claim']
        );
      }

      return { claim: updated, job, customerId: claim.customer_id };
    });

    notify(result.customerId, 'CLAIM_RESPONDED', {
      claimId: result.claim.id,
      action: req.body.action,
    });

    ok(res, {
      claim: claimView(result.claim),
      job: result.job ? {
        id: result.job.id,
        status: result.job.status,
      } : null,
    });
  })
);

export default router;
