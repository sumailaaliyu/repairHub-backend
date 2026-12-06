import express from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import validate from '../middleware/validate.js';
import { authenticate } from '../middleware/auth.js';

// In-app notifications and push device tokens. Any signed-in user.
//   GET    /notifications?unread=true&page=&limit=
//   POST   /notifications/:id/read
//   POST   /notifications/read-all
//   POST   /devices              { token, platform }  register or refresh a device for push
//   DELETE /devices/:token       forget a device (call it on sign out)
// Nothing here sends push messages yet. That needs a push provider (see services/notify.js).
const router = express.Router();
const id = z.string().uuid();

const deviceSchema = z.object({
  token: z.string().trim().min(10).max(500),
  platform: z.enum(['ANDROID', 'IOS']),
});

const view = (n) => ({ id: n.id, type: n.event_type, payload: n.payload, readAt: n.read_at, createdAt: n.created_at });

router.get(
  '/notifications',
  authenticate,
  asyncHandler(async (req, res) => {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const unreadOnly = req.query.unread === 'true';
    const where = `user_id = $1${unreadOnly ? ' AND read_at IS NULL' : ''}`;

    const [total, unread, rows] = await Promise.all([
      pool.query(`SELECT count(*)::int AS n FROM notifications WHERE ${where}`, [req.user.id]),
      pool.query('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [req.user.id]),
      pool.query(
        `SELECT id, event_type, payload, read_at, created_at FROM notifications
          WHERE ${where} ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`,
        [req.user.id, limit, (page - 1) * limit]
      ),
    ]);

    ok(res, {
      items: rows.rows.map(view),
      unreadCount: unread.rows[0].n,
      meta: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  })
);

router.post(
  '/notifications/read-all',
  authenticate,
  asyncHandler(async (req, res) => {
    const r = await pool.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
    ok(res, { updated: r.rowCount });
  })
);

router.post(
  '/notifications/:id/read',
  authenticate,
  asyncHandler(async (req, res) => {
    if (!id.safeParse(req.params.id).success) throw new AppError(404, 'NOT_FOUND', 'Notification not found');
    const r = await pool.query(
      `UPDATE notifications SET read_at = COALESCE(read_at, now())
        WHERE id = $1 AND user_id = $2 RETURNING id, event_type, payload, read_at, created_at`,
      [req.params.id, req.user.id]
    );
    if (!r.rowCount) throw new AppError(404, 'NOT_FOUND', 'Notification not found');
    ok(res, { notification: view(r.rows[0]) });
  })
);

router.post(
  '/devices',
  authenticate,
  validate(deviceSchema),
  asyncHandler(async (req, res) => {
    await pool.query(
      `INSERT INTO device_tokens (user_id, token, platform) VALUES ($1, $2, $3::device_platform)
       ON CONFLICT (token) DO UPDATE
         SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, last_seen_at = now()`,
      [req.user.id, req.body.token, req.body.platform]
    );
    ok(res, { registered: true });
  })
);

router.delete(
  '/devices/:token',
  authenticate,
  asyncHandler(async (req, res) => {
    const r = await pool.query('DELETE FROM device_tokens WHERE token = $1 AND user_id = $2', [req.params.token, req.user.id]);
    ok(res, { removed: r.rowCount });
  })
);

export default router;
