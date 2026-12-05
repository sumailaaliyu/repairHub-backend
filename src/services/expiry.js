// Closes requests whose quote window has passed, and their still-active quotes. Never throws.
import { pool } from '../db.js';

async function expireOverdueRequests(db = pool) {
  try {
    await db.query(
      `WITH expired AS (
         UPDATE requests
            SET status = 'CLOSED', closed_reason = 'EXPIRED', closed_at = now(), updated_at = now()
          WHERE status IN ('OPEN', 'QUOTED') AND quote_deadline < now()
          RETURNING id
       )
       UPDATE quotes SET status = 'CLOSED', updated_at = now()
        WHERE request_id IN (SELECT id FROM expired) AND status = 'ACTIVE'`
    );
  } catch (err) {
    console.error('Could not expire overdue requests', err);
  }
}

export { expireOverdueRequests };
