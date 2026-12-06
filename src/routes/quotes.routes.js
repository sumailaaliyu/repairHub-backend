import express from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import { notify } from '../services/notify.js';

const router = express.Router();
const id = z.string().uuid();

const notFound = () => new AppError(404, 'NOT_FOUND', 'Not found');
const checkId = (v) => {
  if (!id.safeParse(v).success) throw notFound();
};
const windowClosed = () => new AppError(422, 'WINDOW_CLOSED', 'The quote window for this request is closed');
const isPast = (d) => new Date(d) <= new Date();

const lineSchema = z.object({
  name: z.string().trim().min(1).max(200),
  grade: z.enum(['ORIGINAL', 'COMPATIBLE', 'USED']),
  cost: z.number().int().min(0),
});

const quoteSchema = z.object({
  diagnosisFee: z.number().int().min(0),
  labour: z.number().int().min(0),
  estimatedHours: z.number().int().positive().max(1000),
  warrantyDays: z.number().int().min(7),
  lines: z.array(lineSchema).max(50),
});

const acceptSchema = z.object({
  scheduledAt: z
    .string()
    .datetime()
    .refine((v) => new Date(v) > new Date(), 'must be in the future'),
  serviceMode: z.enum(['DROP_OFF', 'HOME_VISIT']).optional(),
});

async function loadQuote(db, quoteId) {
  const q = await db.query('SELECT * FROM quotes WHERE id = $1', [quoteId]);
  if (!q.rows.length) return null;
  const l = await db.query('SELECT * FROM quote_lines WHERE quote_id = $1', [quoteId]);
  return { ...q.rows[0], lines: l.rows };
}

// POST /requests/:id/quotes  (verified technician)
router.post(
  '/requests/:id/quotes',
  authenticate,
  requireRole('TECHNICIAN'),
  requireVerified,
  validate(quoteSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;
    const uid = req.user.id;

    const result = await withTransaction(async (client) => {
      const r = (await client.query('SELECT * FROM requests WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!r) throw notFound();
      if (!['OPEN', 'QUOTED'].includes(r.status) || isPast(r.quote_deadline)) throw windowClosed();

      const match = await client.query(
        `SELECT 1 FROM technician_categories tc
           JOIN technician_service_areas ta ON ta.technician_id = tc.technician_id
          WHERE tc.technician_id = $1 AND tc.category_id = $2 AND ta.service_area_id = $3`,
        [uid, r.category_id, r.service_area_id]
      );
      if (!match.rowCount) throw new AppError(422, 'NOT_MATCHING', 'This request does not match your categories and areas');

      const dup = await client.query(
        `SELECT 1 FROM quotes WHERE request_id = $1 AND technician_id = $2 AND status = 'ACTIVE'`,
        [r.id, uid]
      );
      if (dup.rowCount) throw new AppError(409, 'QUOTE_EXISTS', 'You already have an active quote on this request');

      const parts = b.lines.reduce((sum, l) => sum + l.cost, 0);
      const total = b.diagnosisFee + b.labour + parts;

      const ins = await client.query(
        `INSERT INTO quotes
           (request_id, technician_id, diagnosis_fee, labour, estimated_hours, warranty_days, total, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE') RETURNING id`,
        [r.id, uid, b.diagnosisFee, b.labour, b.estimatedHours, b.warrantyDays, total]
      );
      const quoteId = ins.rows[0].id;

      for (const l of b.lines) {
        await client.query(
          'INSERT INTO quote_lines (quote_id, name, grade, cost) VALUES ($1,$2,$3,$4)',
          [quoteId, l.name, l.grade, l.cost]
        );
      }

      const firstQuote = r.status === 'OPEN';
      if (firstQuote) {
        await client.query(`UPDATE requests SET status = 'QUOTED', updated_at = now() WHERE id = $1`, [r.id]);
      }
      return { quoteId, firstQuote, customerId: r.customer_id, requestId: r.id };
    });

    if (result.firstQuote) notify(result.customerId, 'QUOTE_RECEIVED', { requestId: result.requestId });
    ok(res, { quote: await loadQuote(pool, result.quoteId) }, 201);
  })
);

// GET /requests/:id/quotes  (customer: all active; technician: own)
router.get(
  '/requests/:id/quotes',
  authenticate,
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const uid = req.user.id;
    let rows;

    if (req.user.role === 'CUSTOMER') {
      const own = await pool.query('SELECT 1 FROM requests WHERE id = $1 AND customer_id = $2', [req.params.id, uid]);
      if (!own.rowCount) throw notFound();
      rows = (await pool.query(`SELECT id FROM quotes WHERE request_id = $1 AND status = 'ACTIVE'`, [req.params.id])).rows;
    } else if (req.user.role === 'TECHNICIAN') {
      rows = (await pool.query('SELECT id FROM quotes WHERE request_id = $1 AND technician_id = $2', [req.params.id, uid])).rows;
    } else {
      throw notFound();
    }

    const items = await Promise.all(rows.map((r) => loadQuote(pool, r.id)));
    ok(res, { items });
  })
);

// GET /quotes/:id
router.get(
  '/quotes/:id',
  authenticate,
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const uid = req.user.id;
    const q = await loadQuote(pool, req.params.id);
    if (!q) throw notFound();

    if (req.user.role === 'TECHNICIAN') {
      if (q.technician_id !== uid) throw notFound();
    } else if (req.user.role === 'CUSTOMER') {
      const own = await pool.query('SELECT 1 FROM requests WHERE id = $1 AND customer_id = $2', [q.request_id, uid]);
      if (!own.rowCount) throw notFound();
    } else {
      throw notFound();
    }
    ok(res, { quote: q });
  })
);

// POST /quotes/:id/withdraw  (technician, own)
router.post(
  '/quotes/:id/withdraw',
  authenticate,
  requireRole('TECHNICIAN'),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    await withTransaction(async (client) => {
      const q = (await client.query('SELECT * FROM quotes WHERE id = $1 AND technician_id = $2 FOR UPDATE', [req.params.id, req.user.id])).rows[0];
      if (!q) throw notFound();
      const r = (await client.query('SELECT * FROM requests WHERE id = $1 FOR UPDATE', [q.request_id])).rows[0];

      if (q.status !== 'ACTIVE') throw new AppError(409, 'INVALID_STATE', 'This quote is not active');
      if (r.status !== 'QUOTED' || isPast(r.quote_deadline)) throw windowClosed();

      await client.query(`UPDATE quotes SET status = 'WITHDRAWN', updated_at = now() WHERE id = $1`, [q.id]);

      const left = await client.query(`SELECT 1 FROM quotes WHERE request_id = $1 AND status = 'ACTIVE'`, [r.id]);
      if (!left.rowCount) {
        await client.query(`UPDATE requests SET status = 'OPEN', updated_at = now() WHERE id = $1`, [r.id]);
      }
    });
    ok(res, { quote: await loadQuote(pool, req.params.id) });
  })
);

// POST /quotes/:id/accept  (customer, own request)
router.post(
  '/quotes/:id/accept',
  authenticate,
  requireRole('CUSTOMER'),
  validate(acceptSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;
    const uid = req.user.id;

    const out = await withTransaction(async (client) => {
      const first = (await client.query('SELECT request_id FROM quotes WHERE id = $1', [req.params.id])).rows[0];
      if (!first) throw notFound();
      const r = (await client.query('SELECT * FROM requests WHERE id = $1 AND customer_id = $2 FOR UPDATE', [first.request_id, uid])).rows[0];
      if (!r) throw notFound();

      const q = (await client.query('SELECT * FROM quotes WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (q.status !== 'ACTIVE' || r.status !== 'QUOTED') throw new AppError(409, 'INVALID_STATE', 'This quote cannot be accepted');
      if (isPast(r.quote_deadline)) throw windowClosed();

      await client.query(
        `UPDATE quotes SET status = 'CLOSED', updated_at = now()
          WHERE request_id = $1 AND id <> $2 AND status = 'ACTIVE'`,
        [r.id, q.id]
      );
      await client.query(`UPDATE quotes SET status = 'ACCEPTED', updated_at = now() WHERE id = $1`, [q.id]);

      const job = (
        await client.query(
          `INSERT INTO jobs
             (request_id, quote_id, customer_id, technician_id, scheduled_at, service_mode, diagnosis_fee, total, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'BOOKED') RETURNING *`,
          [r.id, q.id, uid, q.technician_id, b.scheduledAt, b.serviceMode ?? r.service_mode, q.diagnosis_fee, q.total]
        )
      ).rows[0];

      await client.query(
        `UPDATE requests SET status = 'CLOSED', closed_reason = 'ACCEPTED', closed_at = now(), updated_at = now() WHERE id = $1`,
        [r.id]
      );
      await client.query(
        `INSERT INTO job_events (job_id, actor_id, type, to_status, note)
         VALUES ($1, $2, 'STATUS_CHANGE', 'BOOKED', 'Quote accepted')`,
        [job.id, uid]
      );
      return { job, technicianId: q.technician_id };
    });

    notify(out.technicianId, 'QUOTE_ACCEPTED', { jobId: out.job.id });
    ok(res, { job: out.job }, 201);
  })
);

export default router;