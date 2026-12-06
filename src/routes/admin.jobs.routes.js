import express from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import { authenticate, requireRole } from '../middleware/auth.js';

// Admin view of every job.
//   GET /admin/jobs?status=&page=&limit=
//   GET /admin/jobs/:id     the whole job: parties, timeline, payment, parts, changes and claims
const router = express.Router();
const id = z.string().uuid();
const admin = [authenticate, requireRole('ADMIN')];

const jobView = (j) => ({
  id: j.id,
  requestId: j.request_id,
  quoteId: j.quote_id,
  status: j.status,
  serviceMode: j.service_mode,
  scheduledAt: j.scheduled_at,
  diagnosisFee: j.diagnosis_fee,
  total: j.total,
  sentBackOnce: j.sent_back_once,
  readyAt: j.ready_at,
  warrantyDays: j.warranty_days,
  completedAt: j.completed_at,
  warrantyEndsAt: j.warranty_ends_at,
  commissionRate: Number(j.commission_rate),
  commissionAmount: j.commission_amount,
  cancelledBy: j.cancelled_by,
  cancelReason: j.cancel_reason,
  cancelledAt: j.cancelled_at,
  createdAt: j.created_at,
  updatedAt: j.updated_at,
});

router.get(
  '/admin/jobs',
  ...admin,
  asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const status = req.query.status || null;
    const where = `($1::text IS NULL OR j.status::text = $1)`;

    const total = await pool.query(`SELECT count(*)::int AS n FROM jobs j WHERE ${where}`, [status]);
    const { rows } = await pool.query(
      `SELECT j.*, r.device_brand, r.device_model, cu.full_name AS customer_name, tu.full_name AS technician_name
         FROM jobs j
         JOIN requests r ON r.id = j.request_id
         JOIN users cu ON cu.id = j.customer_id
         JOIN users tu ON tu.id = j.technician_id
        WHERE ${where}
        ORDER BY j.created_at DESC LIMIT $2 OFFSET $3`,
      [status, limit, (page - 1) * limit]
    );

    ok(res, {
      items: rows.map((j) => ({
        ...jobView(j),
        request: { deviceBrand: j.device_brand, deviceModel: j.device_model },
        customer: { id: j.customer_id, fullName: j.customer_name },
        technician: { id: j.technician_id, fullName: j.technician_name },
      })),
      meta: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  })
);

router.get(
  '/admin/jobs/:id',
  ...admin,
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw new AppError(404, 'NOT_FOUND', 'Job not found');

    const found = await pool.query(
      `SELECT j.*, r.device_brand, r.device_model, r.description, r.address,
              cu.full_name AS customer_name, cu.email AS customer_email, cu.phone AS customer_phone,
              tu.full_name AS technician_name, tu.email AS technician_email, tu.phone AS technician_phone,
              tp.workshop_address
         FROM jobs j
         JOIN requests r ON r.id = j.request_id
         JOIN users cu ON cu.id = j.customer_id
         JOIN users tu ON tu.id = j.technician_id
         JOIN technician_profiles tp ON tp.user_id = j.technician_id
        WHERE j.id = $1`,
      [req.params.id]
    );
    const j = found.rows[0];
    if (!j) throw new AppError(404, 'NOT_FOUND', 'Job not found');

    const [events, payment, parts, changes, claims] = await Promise.all([
      pool.query(
        `SELECT id, actor_id, type, from_status, to_status, note, created_at FROM job_events WHERE job_id = $1 ORDER BY created_at, id`,
        [j.id]
      ),
      pool.query('SELECT kind, amount, method, recorded_at FROM payments WHERE job_id = $1', [j.id]),
      pool.query('SELECT name, grade, cost FROM parts_used WHERE job_id = $1 ORDER BY created_at, name', [j.id]),
      pool.query('SELECT id, reason, new_total, status, decision_action, created_at, decided_at FROM change_requests WHERE job_id = $1 ORDER BY created_at', [j.id]),
      pool.query('SELECT id, status, description, created_at, resolved_at FROM claims WHERE job_id = $1 ORDER BY created_at', [j.id]),
    ]);

    ok(res, {
      job: {
        ...jobView(j),
        request: { deviceBrand: j.device_brand, deviceModel: j.device_model, description: j.description, address: j.address },
        customer: { id: j.customer_id, fullName: j.customer_name, email: j.customer_email, phone: j.customer_phone },
        technician: {
          id: j.technician_id,
          fullName: j.technician_name,
          email: j.technician_email,
          phone: j.technician_phone,
          workshopAddress: j.workshop_address,
        },
        events: events.rows.map((e) => ({
          id: e.id,
          type: e.type,
          fromStatus: e.from_status,
          toStatus: e.to_status,
          note: e.note,
          byUserId: e.actor_id,
          createdAt: e.created_at,
        })),
        payment: payment.rows[0]
          ? { kind: payment.rows[0].kind, amount: payment.rows[0].amount, method: payment.rows[0].method, recordedAt: payment.rows[0].recorded_at }
          : null,
        parts: parts.rows,
        changes: changes.rows.map((c) => ({
          id: c.id,
          reason: c.reason,
          newTotal: c.new_total,
          status: c.status,
          decisionAction: c.decision_action,
          createdAt: c.created_at,
          decidedAt: c.decided_at,
        })),
        claims: claims.rows.map((c) => ({
          id: c.id,
          status: c.status,
          description: c.description,
          createdAt: c.created_at,
          resolvedAt: c.resolved_at,
        })),
      },
    });
  })
);

export default router;
