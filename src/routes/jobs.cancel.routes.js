import express from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import { notify } from '../services/notify.js';

// Cancelling a job.
//   POST /jobs/:id/cancel         customer or technician, until the device is READY
//   POST /jobs/:id/diagnosis-fee  technician records the diagnosis fee a customer owes after cancelling
// The diagnosis fee is owed when the CUSTOMER cancels (or rejects a changed price) after the job
// was diagnosed. It is never recorded automatically, because the server cannot know it was paid.
const router = express.Router();
const id = z.string().uuid();
const notFound = () => new AppError(404, 'NOT_FOUND', 'Job not found');
const checkId = (v) => {
  if (!id.safeParse(v).success) throw notFound();
};

const both = [authenticate, requireRole('CUSTOMER', 'TECHNICIAN')];
const technician = [authenticate, requireRole('TECHNICIAN'), requireVerified];

const CANCELLABLE = ['BOOKED', 'DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING', 'AWAITING_APPROVAL'];

const cancelSchema = z.object({
  reason: z.string().trim().min(3, 'is too short').max(1000),
});

const feeSchema = z.object({
  paymentMethod: z.enum(['CASH', 'TRANSFER', 'CARD', 'OTHER']),
});

const wasDiagnosed = async (db, jobId) =>
  (await db.query(`SELECT EXISTS (SELECT 1 FROM job_events WHERE job_id = $1 AND to_status = 'DIAGNOSED') AS yes`, [jobId]))
    .rows[0].yes;

// POST /jobs/:id/cancel   { reason }
router.post(
  '/jobs/:id/cancel',
  ...both,
  validate(cancelSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const uid = req.user.id;

    const out = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND (customer_id = $2 OR technician_id = $2) FOR UPDATE', [
          req.params.id,
          uid,
        ])
      ).rows[0];
      if (!job) throw notFound();
      if (!CANCELLABLE.includes(job.status)) {
        throw new AppError(409, 'INVALID_STATE', `A job that is ${job.status} cannot be cancelled`);
      }

      const updated = (
        await client.query(
          `UPDATE jobs
              SET status = 'CANCELLED', cancelled_by = $2, cancel_reason = $3, cancelled_at = now(),
                  state_before_change = NULL, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [job.id, uid, req.body.reason]
        )
      ).rows[0];

      // A change request waiting for the customer is closed with the job
      await client.query(
        `UPDATE change_requests SET status = 'REJECTED', decided_by = $2, decided_at = now()
          WHERE job_id = $1 AND status = 'PENDING'`,
        [job.id, uid]
      );

      await client.query(
        `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
         VALUES ($1, $2, 'CANCELLED', $3::job_status, 'CANCELLED', $4)`,
        [job.id, uid, job.status, req.body.reason]
      );

      const byCustomer = job.customer_id === uid;
      const feeDue = byCustomer && (await wasDiagnosed(client, job.id));
      return { job: updated, feeDue, otherParty: byCustomer ? job.technician_id : job.customer_id };
    });

    notify(out.otherParty, 'JOB_CANCELLED', { jobId: out.job.id });
    ok(res, {
      job: {
        id: out.job.id,
        status: out.job.status,
        cancelledBy: out.job.cancelled_by,
        cancelReason: out.job.cancel_reason,
        cancelledAt: out.job.cancelled_at,
      },
      diagnosisFeeDue: out.feeDue,
      diagnosisFee: out.job.diagnosis_fee,
    });
  })
);

// POST /jobs/:id/diagnosis-fee   { paymentMethod }
router.post(
  '/jobs/:id/diagnosis-fee',
  ...technician,
  validate(feeSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);

    const payment = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND technician_id = $2 FOR UPDATE', [req.params.id, req.user.id])
      ).rows[0];
      if (!job) throw notFound();

      const due = job.status === 'CANCELLED' && job.cancelled_by === job.customer_id && (await wasDiagnosed(client, job.id));
      if (!due) throw new AppError(409, 'NOT_DUE', 'No diagnosis fee is due on this job');

      const existing = await client.query('SELECT 1 FROM payments WHERE job_id = $1', [job.id]);
      if (existing.rowCount) throw new AppError(409, 'ALREADY_RECORDED', 'A payment is already recorded for this job');

      return (
        await client.query(
          `INSERT INTO payments (job_id, kind, amount, method, recorded_by)
           VALUES ($1, 'DIAGNOSIS_FEE', $2, $3::payment_method, $4) RETURNING *`,
          [job.id, job.diagnosis_fee, req.body.paymentMethod, req.user.id]
        )
      ).rows[0];
    });

    ok(res, {
      payment: { kind: payment.kind, amount: payment.amount, method: payment.method, recordedAt: payment.recorded_at },
    }, 201);
  })
);

export default router;
