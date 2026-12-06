import express from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import { attachMedia, getPhotosFor } from '../services/media.js';
import { notify } from '../services/notify.js';

// The end of a job's life.
//   POST /jobs/:id/send-back   customer: the repair is not right, send it back (once)
//   POST /jobs/:id/complete    technician: payment received, record it and close the job
// Not here yet: cancellation and change requests.
const router = express.Router();
const id = z.string().uuid();
const notFound = () => new AppError(404, 'NOT_FOUND', 'Job not found');
const checkId = (v) => {
  if (!id.safeParse(v).success) throw notFound();
};

const customer = [authenticate, requireRole('CUSTOMER')];
const technician = [authenticate, requireRole('TECHNICIAN'), requireVerified];

const sendBackSchema = z.object({
  reason: z.string().trim().min(1, 'is required').max(1000),
  mediaIds: z.array(id).max(5).optional(),
});

const partSchema = z.object({
  name: z.string().trim().min(1).max(200),
  grade: z.enum(['ORIGINAL', 'COMPATIBLE', 'USED']),
  cost: z.number().int().min(0),
});

const completeSchema = z.object({
  paymentMethod: z.enum(['CASH', 'TRANSFER', 'CARD', 'OTHER']),
  parts: z.array(partSchema).max(50).optional(), // defaults to the parts on the accepted quote
  note: z.string().trim().max(1000).optional(),
});

const jobView = (j) => ({
  id: j.id,
  status: j.status,
  total: j.total,
  readyAt: j.ready_at,
  sentBackOnce: j.sent_back_once,
  warrantyDays: j.warranty_days,
  completedAt: j.completed_at,
  warrantyEndsAt: j.warranty_ends_at,
  updatedAt: j.updated_at,
});

const eventView = (e, photos = []) => ({
  id: e.id,
  type: e.type,
  fromStatus: e.from_status,
  toStatus: e.to_status,
  note: e.note,
  byUserId: e.actor_id,
  createdAt: e.created_at,
  photos,
});

// POST /jobs/:id/send-back   { reason, mediaIds? }
router.post(
  '/jobs/:id/send-back',
  ...customer,
  validate(sendBackSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;

    const out = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND customer_id = $2 FOR UPDATE', [req.params.id, req.user.id])
      ).rows[0];
      if (!job) throw notFound();
      if (job.status !== 'READY') throw new AppError(409, 'INVALID_STATE', 'Only a job that is READY can be sent back');
      if (job.sent_back_once) throw new AppError(409, 'ALREADY_SENT_BACK', 'A job can only be sent back once');

      const updated = (
        await client.query(
          `UPDATE jobs SET status = 'REPAIRING', sent_back_once = true, ready_at = NULL, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [job.id]
        )
      ).rows[0];
      const event = (
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
           VALUES ($1, $2, 'SENT_BACK', 'READY', 'REPAIRING', $3) RETURNING *`,
          [job.id, req.user.id, b.reason]
        )
      ).rows[0];
      await attachMedia(client, { mediaIds: b.mediaIds, userId: req.user.id, parent: 'jobEvent', parentId: event.id });
      return { job: updated, event };
    });

    notify(out.job.technician_id, 'JOB_SENT_BACK', { jobId: out.job.id });
    const photos = await getPhotosFor(pool, 'jobEvent', [out.event.id]);
    ok(res, { job: jobView(out.job), event: eventView(out.event, photos.get(out.event.id)) });
  })
);

// POST /jobs/:id/complete   { paymentMethod, parts?, note? }
router.post(
  '/jobs/:id/complete',
  ...technician,
  validate(completeSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;

    const out = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND technician_id = $2 FOR UPDATE', [req.params.id, req.user.id])
      ).rows[0];
      if (!job) throw notFound();
      if (job.status !== 'READY') throw new AppError(409, 'INVALID_STATE', 'Only a job that is READY can be completed');

      const quote = (await client.query('SELECT warranty_days FROM quotes WHERE id = $1', [job.quote_id])).rows[0];

      const payment = (
        await client.query(
          `INSERT INTO payments (job_id, kind, amount, method, recorded_by)
           VALUES ($1, 'REPAIR', $2, $3::payment_method, $4) RETURNING *`,
          [job.id, job.total, b.paymentMethod, req.user.id]
        )
      ).rows[0];

      if (b.parts) {
        for (const p of b.parts) {
          await client.query('INSERT INTO parts_used (job_id, name, grade, cost) VALUES ($1, $2, $3::part_grade, $4)', [
            job.id,
            p.name,
            p.grade,
            p.cost,
          ]);
        }
      } else {
        await client.query(
          `INSERT INTO parts_used (job_id, name, grade, cost)
           SELECT $1::uuid, name, grade, cost FROM quote_lines WHERE quote_id = $2::uuid
           UNION ALL
           SELECT $1::uuid, l.name, l.grade, l.cost
             FROM change_request_lines l JOIN change_requests c ON c.id = l.change_request_id
            WHERE c.job_id = $1::uuid AND c.status = 'APPROVED'`,
          [job.id, job.quote_id]
        );
      }

      const updated = (
        await client.query(
          `UPDATE jobs
              SET status = 'COMPLETED',
                  completed_at = now(),
                  warranty_days = $2::int,
                  warranty_ends_at = now() + make_interval(days => $2::int),
                  commission_amount = round(total * commission_rate / 100)::int,
                  updated_at = now()
            WHERE id = $1 RETURNING *`,
          [job.id, quote.warranty_days]
        )
      ).rows[0];

      const event = (
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
           VALUES ($1, $2, 'COMPLETED', 'READY', 'COMPLETED', $3) RETURNING *`,
          [job.id, req.user.id, b.note ?? null]
        )
      ).rows[0];

      return { job: updated, payment, event };
    });

    notify(out.job.customer_id, 'JOB_COMPLETED', { jobId: out.job.id });
    ok(res, {
      job: jobView(out.job),
      payment: {
        kind: out.payment.kind,
        amount: out.payment.amount,
        method: out.payment.method,
        recordedAt: out.payment.recorded_at,
      },
      event: eventView(out.event),
    });
  })
);

export default router;
