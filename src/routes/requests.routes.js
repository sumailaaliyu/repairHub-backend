import express from "express";
import { z } from "zod";
import { pool, withTransaction } from '../db.js';
import { AppError, ok, asyncHandler } from "../utils/respond.js";
import validate from "../middleware/validate.js";
import { authenticate, requireRole } from "../middleware/auth.js";
import { attachMedia } from "../services/media.js";
import { notify } from "../services/notify.js";

const router = express.Router();
router.use("/requests", authenticate, requireRole("CUSTOMER"));

const id = z.string().uuid();

const createSchema = z
  .object({
    categoryId: id,
    serviceAreaId: id,
    deviceBrand: z.string().trim().min(1).max(50),
    deviceModel: z.string().trim().min(1).max(100),
    description: z.string().trim().min(10).max(2000),
    serviceMode: z.enum(["DROP_OFF", "HOME_VISIT"]),
    address: z.string().trim().min(5).max(300).optional(),
    preferredTime: z.string().datetime().optional(),
    mediaIds: z.array(id).optional(),
  })
  .superRefine((d, ctx) => {
    if (d.serviceMode === "HOME_VISIT" && !d.address) {
      ctx.addIssue({
        code: "custom",
        path: ["address"],
        message: "is required for home visits",
      });
    }
  });

router.post(
  "/requests",
  validate(createSchema),
  asyncHandler(async (req, res) => {
    const b = req.body;

    if (b.mediaIds && b.mediaIds.length > 5) {
      throw new AppError(
        422,
        "LIMIT_EXCEEDED",
        "A request can have at most 5 photos",
      );
    }

    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO requests
           (customer_id, category_id, service_area_id, device_brand, device_model,
            description, service_mode, address, preferred_time, quote_deadline, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + interval '48 hours', 'OPEN')
         RETURNING *`,
        [
          req.user.id,
          b.categoryId,
          b.serviceAreaId,
          b.deviceBrand,
          b.deviceModel,
          b.description,
          b.serviceMode,
          b.address ?? null,
          b.preferredTime ?? null,
        ],
      );
      const request = rows[0];

      if (b.mediaIds?.length) {
        await attachMedia(client, {
          mediaIds: b.mediaIds,
          userId: req.user.id,
          parent: "request",
          parentId: request.id,
          min: 0,
        });
      }

      const matched = await client.query(
        `SELECT tp.user_id
           FROM technician_profiles tp
           JOIN technician_categories tc ON tc.technician_id = tp.user_id
           JOIN technician_service_areas ta ON ta.technician_id = tp.user_id
          WHERE tp.verification_status = 'APPROVED'
            AND tc.category_id = $1
            AND ta.service_area_id = $2`,
        [b.categoryId, b.serviceAreaId],
      );

      return { request, technicianIds: matched.rows.map((r) => r.user_id) };
    });

    for (const techId of result.technicianIds) {
      notify(techId, "NEW_REQUEST", { requestId: result.request.id });
    }

    ok(
      res,
      {
        request: result.request,
        matchedTechnicians: result.technicianIds.length,
      },
      201,
    );
  }),
);

router.get(
  '/requests',
  asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const status = req.query.status || null;

    const where = 'customer_id = $1 AND ($2::text IS NULL OR status::text = $2)';
    const params = [req.user.id, status];

    const total = await pool.query(`SELECT count(*)::int AS n FROM requests WHERE ${where}`, params);
    const { rows } = await pool.query(
      `SELECT * FROM requests WHERE ${where}
        ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
      [...params, limit, (page - 1) * limit]
    );

    ok(res, {
      items: rows,
      meta: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  })
);

router.get(
  '/requests/:id',
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) {
      throw new AppError(404, 'NOT_FOUND', 'Request not found');
    }

    // Close it first if the window has passed and it is still open
    await pool.query(
      `UPDATE requests SET status = 'EXPIRED', updated_at = now()
        WHERE id = $1 AND customer_id = $2 AND status = 'OPEN' AND quote_deadline < now()`,
      [req.params.id, req.user.id]
    );

    const { rows } = await pool.query(
      'SELECT * FROM requests WHERE id = $1 AND customer_id = $2',
      [req.params.id, req.user.id]
    );
    if (!rows.length) throw new AppError(404, 'NOT_FOUND', 'Request not found');

    ok(res, { request: rows[0] });
  })
);

const rejectSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

async function loadOwned(client, requestId, userId) {
  if (!id.safeParse(requestId).success) {
    throw new AppError(404, 'NOT_FOUND', 'Request not found');
  }
  const { rows } = await client.query(
    'SELECT * FROM requests WHERE id = $1 AND customer_id = $2 FOR UPDATE',
    [requestId, userId]
  );
  if (!rows.length) throw new AppError(404, 'NOT_FOUND', 'Request not found');
  return rows[0];
}

router.post(
  '/requests/:id/cancel',
  asyncHandler(async (req, res) => {
    const request = await withTransaction(async (client) => {
      const r = await loadOwned(client, req.params.id, req.user.id);
      if (r.status !== 'OPEN') {
        throw new AppError(409, 'INVALID_STATE', 'This request is already closed');
      }
      const upd = await client.query(
        `UPDATE requests
            SET status = 'CLOSED', closed_reason = 'CANCELLED', updated_at = now()
          WHERE id = $1 RETURNING *`,
        [r.id]
      );
      return upd.rows[0];
    });
    ok(res, { request });
  })
);

router.post(
  '/requests/:id/reject-quotes',
  validate(rejectSchema),
  asyncHandler(async (req, res) => {
    const request = await withTransaction(async (client) => {
      const r = await loadOwned(client, req.params.id, req.user.id);
      if (r.status !== 'OPEN') {
        throw new AppError(409, 'INVALID_STATE', 'This request is already closed');
      }

      const q = await client.query(
        `UPDATE quotes SET status = 'REJECTED', updated_at = now()
          WHERE request_id = $1 AND status = 'PENDING'`,
        [r.id]
      );
      if (!q.rowCount) {
        throw new AppError(409, 'INVALID_STATE', 'There are no quotes to reject');
      }

      const upd = await client.query(
        `UPDATE requests
            SET status = 'CLOSED', closed_reason = 'REJECTED', updated_at = now()
          WHERE id = $1 RETURNING *`,
        [r.id]
      );
      return upd.rows[0];
    });
    ok(res, { request });
  })
);

export default router;
