import express from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { notify } from '../services/notify.js';

// Reviews (optional feature, needs migration 007: npm run migrate -- --with-optional).
//   POST /jobs/:id/review                        customer rates a COMPLETED job, once
//   GET  /jobs/:id/review                        the customer or technician of the job ({ review: null } if none yet)
//   GET  /reviews?technicianId=&page=&limit=     any signed-in user: a technician's reviews and average rating
// The public list shows the reviewer's first name only and never the job id.
const router = express.Router();
const id = z.string().uuid();
const notFound = () => new AppError(404, 'NOT_FOUND', 'Job not found');

const reviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).optional(),
});

const view = (r) => ({ id: r.id, jobId: r.job_id, rating: r.rating, comment: r.comment, createdAt: r.created_at });

// POST /jobs/:id/review   { rating, comment? }
router.post(
  '/jobs/:id/review',
  authenticate,
  requireRole('CUSTOMER'),
  validate(reviewSchema),
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw notFound();
    const b = req.body;

    const job = (
      await pool.query('SELECT id, status, technician_id FROM jobs WHERE id = $1 AND customer_id = $2', [req.params.id, req.user.id])
    ).rows[0];
    if (!job) throw notFound();
    if (job.status !== 'COMPLETED') throw new AppError(409, 'INVALID_STATE', 'Only a completed job can be reviewed');

    let review;
    try {
      review = (
        await pool.query(
          `INSERT INTO reviews (job_id, customer_id, technician_id, rating, comment)
           VALUES ($1, $2, $3, $4, $5) RETURNING *`,
          [job.id, req.user.id, job.technician_id, b.rating, b.comment ?? null]
        )
      ).rows[0];
    } catch (err) {
      if (err.code === '23505') throw new AppError(409, 'ALREADY_REVIEWED', 'You already reviewed this job');
      throw err;
    }

    notify(job.technician_id, 'REVIEW_RECEIVED', { jobId: job.id, rating: b.rating });
    ok(res, { review: view(review) }, 201);
  })
);

// GET /jobs/:id/review
router.get(
  '/jobs/:id/review',
  authenticate,
  requireRole('CUSTOMER', 'TECHNICIAN'),
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw notFound();
    const job = await pool.query('SELECT id FROM jobs WHERE id = $1 AND (customer_id = $2 OR technician_id = $2)', [
      req.params.id,
      req.user.id,
    ]);
    if (!job.rowCount) throw notFound();

    const r = await pool.query('SELECT * FROM reviews WHERE job_id = $1', [req.params.id]);
    ok(res, { review: r.rows[0] ? view(r.rows[0]) : null });
  })
);

// GET /reviews?technicianId=&page=&limit=
router.get(
  '/reviews',
  authenticate,
  asyncHandler(async (req, res) => {
    const technicianId = req.query.technicianId;
    if (!technicianId || !id.safeParse(technicianId).success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'technicianId is required and must be a valid id');
    }
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);

    const tech = await pool.query('SELECT 1 FROM technician_profiles WHERE user_id = $1', [technicianId]);
    if (!tech.rowCount) throw new AppError(404, 'NOT_FOUND', 'Technician not found');

    const [summary, rows] = await Promise.all([
      pool.query('SELECT count(*)::int AS n, round(avg(rating)::numeric, 2) AS average FROM reviews WHERE technician_id = $1', [technicianId]),
      pool.query(
        `SELECT r.id, r.rating, r.comment, r.created_at, split_part(u.full_name, ' ', 1) AS first_name
           FROM reviews r JOIN users u ON u.id = r.customer_id
          WHERE r.technician_id = $1
          ORDER BY r.created_at DESC, r.id LIMIT $2 OFFSET $3`,
        [technicianId, limit, (page - 1) * limit]
      ),
    ]);
    const n = summary.rows[0].n;

    ok(res, {
      items: rows.rows.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        createdAt: r.created_at,
        reviewer: { firstName: r.first_name },
      })),
      summary: { count: n, average: n ? Number(summary.rows[0].average) : null },
      meta: { page, limit, total: n, totalPages: Math.ceil(n / limit) },
    });
  })
);

// If the optional migration has not been run, say so clearly instead of a bare 500
router.use((err, req, res, next) => {
  if (err && err.code === '42P01' && /\/reviews?(\/|$)/.test(req.path)) {
    return next(new AppError(503, 'REVIEWS_NOT_ENABLED', 'Reviews are not enabled yet. Run: npm run migrate -- --with-optional'));
  }
  next(err);
});

export default router;
