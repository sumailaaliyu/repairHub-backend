import express from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import { attachMedia, getPhotosFor } from '../services/media.js';
import { notify } from '../services/notify.js';

// Warranty claims.
//   POST /jobs/:id/claims             customer raises a claim on a COMPLETED job, inside the warranty
//   GET  /claims?status=              customer: mine, technician: on my jobs, admin: all
//   GET  /claims/:id
//   POST /claims/:id/respond          technician: { action: ACCEPT | DECLINE, reason? } (OPEN claims)
//   POST /claims/:id/resolve          technician: the accepted claim has been fixed
//   GET  /admin/claims?queue=         admin: queue=escalated (default) or all
//   POST /admin/claims/:id/resolve    admin: { outcome: UPHELD | DISMISSED, reason }
// A claim is ESCALATED to the admin queue when the technician declines it, or when it has stayed
// OPEN for more than 24 hours. One unresolved claim per job at a time.
const router = express.Router();
const id = z.string().uuid();
const notFound = () => new AppError(404, 'NOT_FOUND', 'Claim not found');
const checkId = (v) => {
  if (!id.safeParse(v).success) throw notFound();
};

const customer = [authenticate, requireRole('CUSTOMER')];
const technician = [authenticate, requireRole('TECHNICIAN'), requireVerified];
const admin = [authenticate, requireRole('ADMIN')];
const anyRole = [authenticate, requireRole('CUSTOMER', 'TECHNICIAN', 'ADMIN')];

const raiseSchema = z.object({
  description: z.string().trim().min(10, 'is too short').max(2000),
  mediaIds: z.array(id).max(5).optional(),
});

const respondSchema = z
  .object({
    action: z.enum(['ACCEPT', 'DECLINE']),
    reason: z.string().trim().max(1000).optional(),
  })
  .superRefine((d, ctx) => {
    if (d.action === 'DECLINE' && (!d.reason || d.reason.length < 3)) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: 'is required when declining' });
    }
  });

const technicianResolveSchema = z.object({ note: z.string().trim().max(1000).optional() });

const adminResolveSchema = z.object({
  outcome: z.enum(['UPHELD', 'DISMISSED']),
  reason: z.string().trim().min(3, 'is too short').max(1000),
});

const ESCALATED = `(c.status = 'DECLINED' OR (c.status = 'OPEN' AND c.created_at < now() - interval '24 hours'))`;

const SELECT = `
  SELECT c.id, c.job_id, c.customer_id, c.description, c.status, c.responded_at, c.decline_reason,
         c.outcome, c.outcome_reason, c.resolved_at, c.created_at,
         ${ESCALATED} AS escalated,
         j.technician_id, r.device_brand, r.device_model
    FROM claims c
    JOIN jobs j ON j.id = c.job_id
    JOIN requests r ON r.id = j.request_id`;

const view = (c, photos = []) => ({
  id: c.id,
  jobId: c.job_id,
  customerId: c.customer_id,
  technicianId: c.technician_id,
  description: c.description,
  status: c.status,
  escalated: c.escalated,
  respondedAt: c.responded_at,
  declineReason: c.decline_reason,
  outcome: c.outcome,
  outcomeReason: c.outcome_reason,
  resolvedAt: c.resolved_at,
  createdAt: c.created_at,
  job: { id: c.job_id, deviceBrand: c.device_brand, deviceModel: c.device_model },
  photos,
});

// Who may see claims: the customer who raised it, the technician on the job, any admin
const scopeFor = (user) => {
  if (user.role === 'CUSTOMER') return 'c.customer_id = $1';
  if (user.role === 'TECHNICIAN') return 'j.technician_id = $1';
  return '$1::uuid IS NOT NULL';
};

// POST /jobs/:id/claims
router.post(
  '/jobs/:id/claims',
  ...customer,
  validate(raiseSchema),
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw new AppError(404, 'NOT_FOUND', 'Job not found');
    const b = req.body;

    const out = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND customer_id = $2 FOR UPDATE', [req.params.id, req.user.id])
      ).rows[0];
      if (!job) throw new AppError(404, 'NOT_FOUND', 'Job not found');
      if (job.status !== 'COMPLETED') throw new AppError(409, 'INVALID_STATE', 'Claims can only be raised on a completed job');
      if (!job.warranty_ends_at || new Date(job.warranty_ends_at) <= new Date()) {
        throw new AppError(409, 'WARRANTY_EXPIRED', 'The warranty on this job has ended');
      }

      const open = await client.query(`SELECT 1 FROM claims WHERE job_id = $1 AND status <> 'RESOLVED'`, [job.id]);
      if (open.rowCount) throw new AppError(409, 'CLAIM_ALREADY_OPEN', 'This job already has an unresolved claim');

      const claim = (
        await client.query('INSERT INTO claims (job_id, customer_id, description) VALUES ($1, $2, $3) RETURNING id', [
          job.id,
          req.user.id,
          b.description,
        ])
      ).rows[0];
      await attachMedia(client, { mediaIds: b.mediaIds, userId: req.user.id, parent: 'claim', parentId: claim.id });
      return { job, claimId: claim.id };
    });

    notify(out.job.technician_id, 'CLAIM_RAISED', { jobId: out.job.id, claimId: out.claimId });
    const row = (await pool.query(`${SELECT} WHERE c.id = $1`, [out.claimId])).rows[0];
    const photos = await getPhotosFor(pool, 'claim', [out.claimId]);
    ok(res, { claim: view(row, photos.get(out.claimId)) }, 201);
  })
);

// GET /claims?status=&page=&limit=
router.get(
  '/claims',
  ...anyRole,
  asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const status = req.query.status || null;
    const where = `${scopeFor(req.user)} AND ($2::text IS NULL OR c.status::text = $2)`;

    const total = await pool.query(
      `SELECT count(*)::int AS n FROM claims c JOIN jobs j ON j.id = c.job_id WHERE ${where}`,
      [req.user.id, status]
    );
    const { rows } = await pool.query(`${SELECT} WHERE ${where} ORDER BY c.created_at DESC LIMIT $3 OFFSET $4`, [
      req.user.id,
      status,
      limit,
      (page - 1) * limit,
    ]);
    const photos = await getPhotosFor(pool, 'claim', rows.map((c) => c.id));
    ok(res, {
      items: rows.map((c) => view(c, photos.get(c.id))),
      meta: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  })
);

// GET /claims/:id
router.get(
  '/claims/:id',
  ...anyRole,
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const { rows } = await pool.query(`${SELECT} WHERE c.id = $2 AND ${scopeFor(req.user)}`, [req.user.id, req.params.id]);
    if (!rows.length) throw notFound();
    const photos = await getPhotosFor(pool, 'claim', [rows[0].id]);
    ok(res, { claim: view(rows[0], photos.get(rows[0].id)) });
  })
);

// Loads and locks a claim on one of this technician's jobs
const lockForTechnician = async (client, claimId, technicianId) =>
  (
    await client.query(
      `SELECT c.*, j.customer_id AS job_customer_id FROM claims c JOIN jobs j ON j.id = c.job_id
        WHERE c.id = $1 AND j.technician_id = $2 FOR UPDATE OF c`,
      [claimId, technicianId]
    )
  ).rows[0];

// POST /claims/:id/respond   { action, reason? }
router.post(
  '/claims/:id/respond',
  ...technician,
  validate(respondSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;

    const claim = await withTransaction(async (client) => {
      const c = await lockForTechnician(client, req.params.id, req.user.id);
      if (!c) throw notFound();
      if (c.status !== 'OPEN') throw new AppError(409, 'INVALID_STATE', `This claim is already ${c.status}`);

      if (b.action === 'ACCEPT') {
        await client.query(`UPDATE claims SET status = 'ACCEPTED', responded_at = now(), updated_at = now() WHERE id = $1`, [c.id]);
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, note) VALUES ($1, $2, 'CLAIM_REOPENED', 'Warranty claim accepted')`,
          [c.job_id, req.user.id]
        );
      } else {
        await client.query(
          `UPDATE claims SET status = 'DECLINED', decline_reason = $2, responded_at = now(), updated_at = now() WHERE id = $1`,
          [c.id, b.reason]
        );
      }
      return c;
    });

    notify(claim.customer_id, 'CLAIM_RESPONDED', { claimId: claim.id, jobId: claim.job_id, action: b.action });
    const row = (await pool.query(`${SELECT} WHERE c.id = $1`, [claim.id])).rows[0];
    ok(res, { claim: view(row) });
  })
);

// POST /claims/:id/resolve   { note? }   the technician fixed an accepted claim
router.post(
  '/claims/:id/resolve',
  ...technician,
  validate(technicianResolveSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);

    const claim = await withTransaction(async (client) => {
      const c = await lockForTechnician(client, req.params.id, req.user.id);
      if (!c) throw notFound();
      if (c.status !== 'ACCEPTED') throw new AppError(409, 'INVALID_STATE', 'Only an accepted claim can be marked as fixed');
      await client.query(
        `UPDATE claims SET status = 'RESOLVED', outcome = 'FIXED', outcome_reason = $2, resolved_at = now(), updated_at = now() WHERE id = $1`,
        [c.id, req.body.note ?? null]
      );
      return c;
    });

    notify(claim.customer_id, 'CLAIM_RESOLVED', { claimId: claim.id, jobId: claim.job_id, outcome: 'FIXED' });
    const row = (await pool.query(`${SELECT} WHERE c.id = $1`, [claim.id])).rows[0];
    ok(res, { claim: view(row) });
  })
);

// GET /admin/claims?queue=escalated|all&status=&page=&limit=
router.get(
  '/admin/claims',
  ...admin,
  asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const status = req.query.status || null;
    const queue = req.query.queue === 'all' ? 'TRUE' : ESCALATED;
    const where = `${queue} AND ($1::text IS NULL OR c.status::text = $1)`;

    const total = await pool.query(`SELECT count(*)::int AS n FROM claims c WHERE ${where}`, [status]);
    const { rows } = await pool.query(`${SELECT} WHERE ${where} ORDER BY c.created_at LIMIT $2 OFFSET $3`, [
      status,
      limit,
      (page - 1) * limit,
    ]);
    const photos = await getPhotosFor(pool, 'claim', rows.map((c) => c.id));
    ok(res, {
      items: rows.map((c) => view(c, photos.get(c.id))),
      meta: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  })
);

// POST /admin/claims/:id/resolve   { outcome, reason }
router.post(
  '/admin/claims/:id/resolve',
  ...admin,
  validate(adminResolveSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;

    const claim = await withTransaction(async (client) => {
      const c = (
        await client.query(
          `SELECT c.*, j.technician_id AS job_technician_id,
                  (c.status = 'DECLINED' OR (c.status = 'OPEN' AND c.created_at < now() - interval '24 hours')) AS escalated
             FROM claims c JOIN jobs j ON j.id = c.job_id WHERE c.id = $1 FOR UPDATE OF c`,
          [req.params.id]
        )
      ).rows[0];
      if (!c) throw notFound();
      if (!c.escalated) throw new AppError(409, 'NOT_ESCALATED', 'Only a declined claim, or one unanswered for 24 hours, can be resolved by an admin');

      await client.query(
        `UPDATE claims SET status = 'RESOLVED', admin_id = $2, outcome = $3, outcome_reason = $4, resolved_at = now(), updated_at = now()
          WHERE id = $1`,
        [c.id, req.user.id, b.outcome, b.reason]
      );
      if (b.outcome === 'UPHELD') {
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, note) VALUES ($1, $2, 'CLAIM_REOPENED', 'Warranty claim upheld by an admin')`,
          [c.job_id, req.user.id]
        );
      }
      return c;
    });

    const payload = { claimId: claim.id, jobId: claim.job_id, outcome: b.outcome };
    notify(claim.customer_id, 'CLAIM_RESOLVED', payload);
    notify(claim.job_technician_id, 'CLAIM_RESOLVED', payload);
    const row = (await pool.query(`${SELECT} WHERE c.id = $1`, [claim.id])).rows[0];
    ok(res, { claim: view(row) });
  })
);

export default router;
