import express from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import { notify } from '../services/notify.js';

// Change requests: the technician finds the repair needs a different price or parts.
//   POST /jobs/:id/changes                       technician asks for a new total (job -> AWAITING_APPROVAL)
//   GET  /jobs/:id/changes                       customer or technician of the job
//   POST /jobs/:id/changes/:changeId/decision    customer approves or rejects
// Rejecting needs an action: CANCEL (the job is cancelled, the diagnosis fee is owed) or
// CONTINUE_ORIGINAL (only if the technician said the original repair is still possible).
const router = express.Router();
const id = z.string().uuid();
const notFound = () => new AppError(404, 'NOT_FOUND', 'Job not found');
const checkId = (v) => {
  if (!id.safeParse(v).success) throw notFound();
};

const both = [authenticate, requireRole('CUSTOMER', 'TECHNICIAN')];
const technician = [authenticate, requireRole('TECHNICIAN'), requireVerified];
const customer = [authenticate, requireRole('CUSTOMER')];

const ALLOWED_FROM = ['DIAGNOSED', 'PARTS_ORDERED', 'REPAIRING'];

const lineSchema = z.object({
  name: z.string().trim().min(1).max(200),
  grade: z.enum(['ORIGINAL', 'COMPATIBLE', 'USED']),
  cost: z.number().int().min(0),
});

const createSchema = z.object({
  reason: z.string().trim().min(3, 'is too short').max(1000),
  newTotal: z.number().int().min(0),
  originalScopePossible: z.boolean().default(false),
  lines: z.array(lineSchema).max(50).default([]),
});

const decisionSchema = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    action: z.enum(['CANCEL', 'CONTINUE_ORIGINAL']).optional(),
  })
  .superRefine((d, ctx) => {
    if (d.decision === 'REJECT' && !d.action) {
      ctx.addIssue({ code: 'custom', path: ['action'], message: 'is required when rejecting' });
    }
    if (d.decision === 'APPROVE' && d.action) {
      ctx.addIssue({ code: 'custom', path: ['action'], message: 'is only used when rejecting' });
    }
  });

const changeView = (c, lines = []) => ({
  id: c.id,
  jobId: c.job_id,
  requestedBy: c.requested_by,
  reason: c.reason,
  newTotal: c.new_total,
  originalScopePossible: c.original_scope_possible,
  status: c.status,
  decisionAction: c.decision_action,
  decidedAt: c.decided_at,
  createdAt: c.created_at,
  lines,
});

const loadLines = async (db, changeIds) => {
  const map = new Map(changeIds.map((x) => [x, []]));
  if (!changeIds.length) return map;
  const r = await db.query(
    'SELECT change_request_id, name, grade, cost FROM change_request_lines WHERE change_request_id = ANY($1::uuid[]) ORDER BY name',
    [changeIds]
  );
  for (const l of r.rows) map.get(l.change_request_id).push({ name: l.name, grade: l.grade, cost: l.cost });
  return map;
};

// POST /jobs/:id/changes
router.post(
  '/jobs/:id/changes',
  ...technician,
  validate(createSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const b = req.body;

    const out = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND technician_id = $2 FOR UPDATE', [req.params.id, req.user.id])
      ).rows[0];
      if (!job) throw notFound();
      if (!ALLOWED_FROM.includes(job.status)) {
        throw new AppError(409, 'INVALID_STATE', `A change cannot be requested while the job is ${job.status}`);
      }

      const change = (
        await client.query(
          `INSERT INTO change_requests (job_id, requested_by, reason, new_total, original_scope_possible)
           VALUES ($1, $2, $3, $4, $5) RETURNING *`,
          [job.id, req.user.id, b.reason, b.newTotal, b.originalScopePossible]
        )
      ).rows[0];
      for (const l of b.lines) {
        await client.query(
          'INSERT INTO change_request_lines (change_request_id, name, grade, cost) VALUES ($1, $2, $3::part_grade, $4)',
          [change.id, l.name, l.grade, l.cost]
        );
      }

      await client.query(
        `UPDATE jobs SET status = 'AWAITING_APPROVAL', state_before_change = $2::job_status, updated_at = now() WHERE id = $1`,
        [job.id, job.status]
      );
      await client.query(
        `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
         VALUES ($1, $2, 'CHANGE_REQUESTED', $3::job_status, 'AWAITING_APPROVAL', $4)`,
        [job.id, req.user.id, job.status, b.reason]
      );
      return { job, change };
    });

    notify(out.job.customer_id, 'CHANGE_REQUESTED', { jobId: out.job.id, changeId: out.change.id });
    ok(
      res,
      {
        change: changeView(out.change, b.lines.map((l) => ({ name: l.name, grade: l.grade, cost: l.cost }))),
        job: { id: out.job.id, status: 'AWAITING_APPROVAL' },
      },
      201
    );
  })
);

// GET /jobs/:id/changes
router.get(
  '/jobs/:id/changes',
  ...both,
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    const job = await pool.query('SELECT id FROM jobs WHERE id = $1 AND (customer_id = $2 OR technician_id = $2)', [
      req.params.id,
      req.user.id,
    ]);
    if (!job.rowCount) throw notFound();

    const { rows } = await pool.query('SELECT * FROM change_requests WHERE job_id = $1 ORDER BY created_at, id', [req.params.id]);
    const lines = await loadLines(pool, rows.map((c) => c.id));
    ok(res, { items: rows.map((c) => changeView(c, lines.get(c.id))) });
  })
);

// POST /jobs/:id/changes/:changeId/decision   { decision, action? }
router.post(
  '/jobs/:id/changes/:changeId/decision',
  ...customer,
  validate(decisionSchema),
  asyncHandler(async (req, res) => {
    checkId(req.params.id);
    if (!id.safeParse(req.params.changeId).success) throw new AppError(404, 'NOT_FOUND', 'Change request not found');
    const b = req.body;
    const uid = req.user.id;

    const out = await withTransaction(async (client) => {
      const job = (
        await client.query('SELECT * FROM jobs WHERE id = $1 AND customer_id = $2 FOR UPDATE', [req.params.id, uid])
      ).rows[0];
      if (!job) throw notFound();

      const change = (
        await client.query('SELECT * FROM change_requests WHERE id = $1 AND job_id = $2 FOR UPDATE', [req.params.changeId, job.id])
      ).rows[0];
      if (!change) throw new AppError(404, 'NOT_FOUND', 'Change request not found');
      if (change.status !== 'PENDING') throw new AppError(409, 'ALREADY_DECIDED', 'This change was already decided');
      if (job.status !== 'AWAITING_APPROVAL' || !job.state_before_change) {
        throw new AppError(409, 'INVALID_STATE', 'This job is not waiting for a decision');
      }

      let updatedJob;
      if (b.decision === 'APPROVE') {
        await client.query(`UPDATE change_requests SET status = 'APPROVED', decided_by = $2, decided_at = now() WHERE id = $1`, [
          change.id,
          uid,
        ]);
        updatedJob = (
          await client.query(
            `UPDATE jobs SET total = $2, status = state_before_change, state_before_change = NULL, updated_at = now()
              WHERE id = $1 RETURNING *`,
            [job.id, change.new_total]
          )
        ).rows[0];
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
           VALUES ($1, $2, 'CHANGE_APPROVED', 'AWAITING_APPROVAL', $3::job_status, $4)`,
          [job.id, uid, updatedJob.status, `New total ${change.new_total}`]
        );
      } else if (b.action === 'CONTINUE_ORIGINAL') {
        if (!change.original_scope_possible) {
          throw new AppError(409, 'CANNOT_CONTINUE', 'The technician said the original repair is not possible');
        }
        await client.query(
          `UPDATE change_requests SET status = 'REJECTED', decision_action = 'CONTINUE_ORIGINAL', decided_by = $2, decided_at = now()
            WHERE id = $1`,
          [change.id, uid]
        );
        updatedJob = (
          await client.query(
            `UPDATE jobs SET status = state_before_change, state_before_change = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
            [job.id]
          )
        ).rows[0];
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
           VALUES ($1, $2, 'CHANGE_REJECTED', 'AWAITING_APPROVAL', $3::job_status, 'Continue with the original repair')`,
          [job.id, uid, updatedJob.status]
        );
      } else {
        await client.query(
          `UPDATE change_requests SET status = 'REJECTED', decision_action = 'CANCEL', decided_by = $2, decided_at = now()
            WHERE id = $1`,
          [change.id, uid]
        );
        updatedJob = (
          await client.query(
            `UPDATE jobs SET status = 'CANCELLED', cancelled_by = $2, cancel_reason = 'Customer rejected the changed price',
                    cancelled_at = now(), state_before_change = NULL, updated_at = now()
              WHERE id = $1 RETURNING *`,
            [job.id, uid]
          )
        ).rows[0];
        await client.query(
          `INSERT INTO job_events (job_id, actor_id, type, from_status, to_status, note)
           VALUES ($1, $2, 'CHANGE_REJECTED', 'AWAITING_APPROVAL', 'CANCELLED', 'Customer rejected the changed price and cancelled')`,
          [job.id, uid]
        );
      }

      const decided = (await client.query('SELECT * FROM change_requests WHERE id = $1', [change.id])).rows[0];
      const lines = await loadLines(client, [change.id]);
      return { job: updatedJob, change: decided, lines: lines.get(change.id) };
    });

    notify(out.job.technician_id, 'CHANGE_DECIDED', {
      jobId: out.job.id,
      changeId: out.change.id,
      decision: b.decision,
      action: b.action ?? null,
    });
    const cancelled = out.job.status === 'CANCELLED';
    ok(res, {
      change: changeView(out.change, out.lines),
      job: { id: out.job.id, status: out.job.status, total: out.job.total },
      ...(cancelled ? { diagnosisFeeDue: true, diagnosisFee: out.job.diagnosis_fee } : {}),
    });
  })
);

export default router;
