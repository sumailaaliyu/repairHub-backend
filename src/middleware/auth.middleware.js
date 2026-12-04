import jwt from 'jsonwebtoken';
import config from '../config.js';
import { query } from '../db.js';
import ApiError from '../utils/apiError.js';

export async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      throw new ApiError(401, 'NO_TOKEN', 'Authentication token is missing.');
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new ApiError(401, 'NO_TOKEN', 'Authentication token is missing.');
    }

    let payload;
    try {
      payload = jwt.verify(token, config.jwtSecret);
    } catch {
      throw new ApiError(401, 'INVALID_TOKEN', 'Authentication token is invalid or expired.');
    }

    const userId = payload.sub || payload.id || payload.userId;
    const { rows } = await query(
      `SELECT id, role, deleted_at FROM users WHERE id = $1`,
      [userId]
    );

    const user = rows[0];
    if (!user || user.deleted_at) {
      throw new ApiError(401, 'INVALID_TOKEN', 'Account is invalid or has been deleted.');
    }

    req.user = { id: user.id, role: user.role };
    next();
  } catch (err) {
    next(err);
  }
}

export function authorize(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return next(new ApiError(401, 'NO_TOKEN', 'Not authenticated.'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(new ApiError(403, 'FORBIDDEN', 'You do not have permission for this action.'));
    }
    next();
  };
}