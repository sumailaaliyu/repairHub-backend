import express from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import { attachMedia, getPhotosFor } from '../services/media.js';
import { notify } from '../services/notify.js';

// Jobs: created when a customer accepts a quote (see quotes.routes.js).
//   GET  /jobs               my jobs (customer: jobs I booked, technician: jobs I was booked for)
//   GET  /jobs/:id           one job with its timeline and photos
//   POST /jobs/:id/status    technician moves the job forward
//   POST /jobs/:id/updates   technician posts a progress note with optional photos
// Not here yet: change requests, cancellation, claims.
const router = express.Router();
const id = z.string().uuid();
const notFound = () => new AppError(404, 'NOT_FOUND', 'Job not found');
const checkId = (v) => {
  if (!id.safeParse(v).success) throw notFound();
};

const both = [authenticate, requireRole('CUSTOMER', 'TECHNICIAN')];
const technician = [authenticate, requireRole('TECHNICIAN'), requireVerified];

// Where a technician can move a job next. Change this table if the rules change.
// AWAITING_APPROVAL belongs to change requests, COMPLETED to completion, CANCELLED to cancel.
const NEXT = {
  BOOKED: ['DIAGNOSED'],
  DIAGNOSED: ['PARTS_ORDERED', 'REPAIRING'],
  PARTS_ORDERED: ['REPAIRING'],
  REPAIRING: ['READY'],
};
const STILL_OPEN = ['BOOKED', 'DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING', 'AWAITING_APPROVAL', 'READY'];

const statusSchema = z.object({
  status: z.enum(['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING', 'READY']),
  note: z.string().trim().max(1000).optional(),
  mediaIds: z.array(id).max(5).optional(),
});

const updateSchema = z.object({
  note: z.string().trim().min(1, 'is required').max(1000),
  mediaIds: z.array(id).max(5).optional(),
});

const num = (v) => (v === null || v === undefined ? null : Number(v));

const jobView = (j) => ({
  id: j.id,
  requestId: j.request_id,
  quoteId: j.quote_id,
  status: j.status,
  serviceMode: j.service_mode,
  scheduledAt: j.scheduled_at,
  diagnosisFee: j.diagnosis_fee,
  total: j.total,
  readyAt: j.ready_at,
  sentBackOnce: j.sent_back_once,
  cancelledBy: j.cancelled_by,
  cancelReason: j.cancel_reason,
  cancelledAt: j.cancelled_at,
  warrantyDays: j.warranty_days,
  completedAt: j.completed_at,
  warrantyEndsAt: j.warranty_ends_at,
  createdAt: j.created_at,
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

// GET /jobs?status=&page=&limit=
router.get(
  '/jobs',
  ...both,
  asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const status = req.query.status || null;
    const uid = req.user.id;

    const where = '(j.customer_id = $1 OR j.technician_id = $1) AND ($2::text IS NULL OR j.status::text = $2)';
    const total = await pool.query(`SELECT count(*)::int AS n FROM jobs j WHERE ${where}`, [uid, status]);
    const { rows } = await pool.query(
      `SELECT j.*, r.device_brand, r.device_model,
              cu.full_name AS customer_name, tu.full_name AS technician_name
         FROM jobs j
         JOIN requests r ON r.id = j.request_id
         JOIN users cu ON cu.id = j.customer_id
         JOIN users tu ON tu.id = j.technician_id
        WHERE ${where}
        ORDER BY j.created_at DESC LIMIT $3 OFFSET $4`,
      [uid, status, limit, (page - 1) * limit]
    );

    ok(res, {
      items: rows.map((j) => ({
        ...jobView(j),
        request: { deviceBrand: j.device_brand, deviceModel: j.device_model },
        counterpart:
          j.technician_id === uid
            ? { id: j.customer_id, fullName: j.customer_name }
            : { id: j.technician_id, fullName: j.technician_name },
      })),
      meta: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  })
);

// GET /jobs/:id
router.get(
  '/jobs/:id',
  ...both,
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const uid = req.user.id;

    const found = await pool.query(
      `SELECT j.*, r.device_brand, r.device_model, r.description, r.address, r.lat, r.lng,
              cu.full_name AS customer_name, cu.phone AS customer_phone,
              tu.full_name AS technician_name, tu.phone AS technician_phone,
              tp.workshop_address
         FROM jobs j
         JOIN requests r ON r.id = j.request_id
         JOIN users cu ON cu.id = j.customer_id
         JOIN users tu ON tu.id = j.technician_id
         JOIN technician_profiles tp ON tp.user_id = j.technician_id
        WHERE j.id = $1 AND (j.customer_id = $2 OR j.technician_id = $2)`,
      [req.params.id, uid]
    );
    const j = found.rows[0];
    if (!j) throw notFound();

    const [payment, parts, quote, lines, events] = await Promise.all([
      pool.query('SELECT kind, amount, method, recorded_at FROM payments WHERE job_id = $1', [j.id]),
      pool.query('SELECT name, grade, cost FROM parts_used WHERE job_id = $1 ORDER BY created_at, name', [j.id]),
      pool.query('SELECT diagnosis_fee, labour, estimated_hours, warranty_days, total FROM quotes WHERE id = $1', [j.quote_id]),
      pool.query('SELECT name, grade, cost FROM quote_lines WHERE quote_id = $1 ORDER BY name', [j.quote_id]),
      pool.query(
        `SELECT id, actor_id, type, from_status, to_status, note, created_at
           FROM job_events WHERE job_id = $1 ORDER BY created_at, id`,
        [j.id]
      ),
    ]);
    const photos = await getPhotosFor(pool, 'jobEvent', events.rows.map((e) => e.id));
    const q = quote.rows[0];
    const isTechnician = j.technician_id === uid;

    ok(res, {
      job: {
        ...jobView(j),
        request: {
          id: j.request_id,
          deviceBrand: j.device_brand,
          deviceModel: j.device_model,
          description: j.description,
          address: j.address,
          lat: num(j.lat),
          lng: num(j.lng),
        },
        counterpart: isTechnician
          ? { id: j.customer_id, fullName: j.customer_name, phone: j.customer_phone }
          : { id: j.technician_id, fullName: j.technician_name, phone: j.technician_phone, workshopAddress: j.workshop_address },
        quote: {
          diagnosisFee: q.diagnosis_fee,
          labour: q.labour,
          estimatedHours: q.estimated_hours,
          warrantyDays: q.warranty_days,
          total: q.total,
          lines: lines.rows,
        },
        events: events.rows.map((e) => eventView(e, photos.get(e.id))),
        payment: payment.rows[0]
          ? {
              kind: payment.rows[0].kind,
              amount: payment.rows[0].amount,
              method: payment.rows[0].method,
              recordedAt: payment.rows[0].recorded_at,
            }
          : null,
        parts: parts.rows,
        diagnosisFeeDue:
          j.status === 'CANCELLED' &&
          j.cancelled_by === j.customer_id &&
          !payment.rows[0] &&
          events.rows.some((e) => e.to_status === 'DIAGNOSED'),
      },
    });
  })
);

// POST /jobs/:id/status   { status, note?, mediaIds? }
router.post(
  '/jobs/:id/status',
  ...technician,
  validate(statusSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;

    const out = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND technician_id = $2 FOR UPDATE', [req.params.id, req.user.id])
      ).rows[0];
      if (!job) throw notFound();

      if (!(NEXT[job.status] || []).includes(b.status)) {
        throw new AppError(409, 'INVALID_TRANSITION', `A job that is ${job.status} cannot move to ${b.status}`);
      }

      const updated = (
        await client.query(
          `UPDATE jobs
              SET status = $2::job_status,
                  ready_at = CASE WHEN $2::job_status = 'READY' THEN now() ELSE ready_at END,
                  updated_at = now()
            WHERE id = $1 RETURNING *`,
          [job.id, b.status]
        )
      ).rows[0];

      const event = (
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
           VALUES ($1, $2, 'STATUS_CHANGE', $3::job_status, $4::job_status, $5) RETURNING *`,
          [job.id, req.user.id, job.status, b.status, b.note ?? null]
        )
      ).rows[0];
      await attachMedia(client, { mediaIds: b.mediaIds, userId: req.user.id, parent: 'jobEvent', parentId: event.id });

      return { job: updated, event };
    });

    notify(out.job.customer_id, 'JOB_STATUS_CHANGED', { jobId: out.job.id, status: out.job.status });
    const photos = await getPhotosFor(pool, 'jobEvent', [out.event.id]);
    ok(res, { job: jobView(out.job), event: eventView(out.event, photos.get(out.event.id)) });
  })
);

// POST /jobs/:id/updates   { note, mediaIds? }
router.post(
  '/jobs/:id/updates',
  ...technician,
  validate(updateSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;

    const out = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND technician_id = $2 FOR UPDATE', [req.params.id, req.user.id])
      ).rows[0];
      if (!job) throw notFound();
      if (!STILL_OPEN.includes(job.status)) throw new AppError(409, 'INVALID_STATE', 'This job is already closed');

      const event = (
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, note) VALUES ($1, $2, 'UPDATE', $3) RETURNING *`,
          [job.id, req.user.id, b.note]
        )
      ).rows[0];
      await attachMedia(client, { mediaIds: b.mediaIds, userId: req.user.id, parent: 'jobEvent', parentId: event.id });
      return { job, event };
    });

    notify(out.job.customer_id, 'JOB_UPDATE', { jobId: out.job.id });
    const photos = await getPhotosFor(pool, 'jobEvent', [out.event.id]);
    ok(res, { event: eventView(out.event, photos.get(out.event.id)) }, 201);
  })
);

export default router;
