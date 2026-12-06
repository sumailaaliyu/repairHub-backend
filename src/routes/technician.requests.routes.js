import express from 'express';
import { pool } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import { getPhotosFor } from '../services/media.js';
import { expireOverdueRequests } from '../services/expiry.js';

// Open requests matching a verified technician's categories and areas. Address, lat and lng are never shown.
const router = express.Router();
const guard = [authenticate, requireRole('TECHNICIAN'), requireVerified];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SELECT = `
  SELECT r.id, r.category_id, r.service_area_id, r.device_brand, r.device_model, r.description,
         r.service_mode, r.preferred_time, r.status, r.quote_deadline, r.created_at,
         EXISTS (SELECT 1 FROM quotes q
                  WHERE q.request_id = r.id AND q.technician_id = $1 AND q.status = 'ACTIVE') AS has_active_quote
    FROM requests r`;

const MATCH = `
  EXISTS (SELECT 1 FROM technician_categories tc
           WHERE tc.technician_id = $1 AND tc.category_id = r.category_id)
  AND EXISTS (SELECT 1 FROM technician_service_areas ta
               WHERE ta.technician_id = $1 AND ta.service_area_id = r.service_area_id)
  AND r.status IN ('OPEN', 'QUOTED')
  AND r.quote_deadline > now()`;

const toView = (row, photos = []) => ({
  id: row.id,
  categoryId: row.category_id,
  serviceAreaId: row.service_area_id,
  deviceBrand: row.device_brand,
  deviceModel: row.device_model,
  description: row.description,
  serviceMode: row.service_mode,
  preferredTime: row.preferred_time,
  status: row.status,
  quoteDeadline: row.quote_deadline,
  createdAt: row.created_at,
  hasQuoted: row.has_active_quote,
  photos,
});

router.get(
  '/technicians/requests',
  ...guard,
  asyncHandler(async (req, res) => {
    await expireOverdueRequests();
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const uid = req.user.id;

    const total = await pool.query(`SELECT count(*)::int AS n FROM requests r WHERE ${MATCH}`, [uid]);
    const { rows } = await pool.query(
      `${SELECT} WHERE ${MATCH} ORDER BY r.created_at DESC LIMIT $2 OFFSET $3`,
      [uid, limit, (page - 1) * limit]
    );
    const photos = await getPhotosFor(pool, 'request', rows.map((r) => r.id));

    ok(res, {
      items: rows.map((r) => toView(r, photos.get(r.id))),
      meta: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  })
);

router.get(
  '/technicians/requests/:id',
  ...guard,
  asyncHandler(async (req, res) => {
    if (!UUID.test(req.params.id)) throw new AppError(404, 'NOT_FOUND', 'Request not found');
    await expireOverdueRequests();

    const { rows } = await pool.query(`${SELECT} WHERE r.id = $2 AND ${MATCH}`, [req.user.id, req.params.id]);
    if (!rows.length) throw new AppError(404, 'NOT_FOUND', 'Request not found');

    const photos = await getPhotosFor(pool, 'request', [rows[0].id]);
    ok(res, { request: toView(rows[0], photos.get(rows[0].id)) });
  })
);

export default router;
