import config from './config.js';
import app from './app.js';
import { pool } from './db.js';
import { expireOverdueRequests } from './services/expiry.js';

const server = app.listen(config.port, () => {
  console.log(`RepairHub API listening on port ${config.port} (${config.env})`);
});

// Close overdue requests every 5 minutes
setInterval(expireOverdueRequests, 5 * 60 * 1000).unref();

function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
