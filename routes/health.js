const express = require('express');
const pool = require('../config/db_connection');

const DEFAULT_READINESS_TIMEOUT_MS = 2000;

function readinessTimeoutMs(value = process.env.HEALTH_CHECK_TIMEOUT_MS) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_READINESS_TIMEOUT_MS;
}

function sendHealthResponse(res, statusCode, body) {
  res.set('Cache-Control', 'no-store');
  return res.status(statusCode).json(body);
}

function liveHandler(req, res) {
  return sendHealthResponse(res, 200, {
    status: 'ok',
    checks: { process: 'up' },
    uptime_seconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
}

function createReadyHandler(database = pool, timeoutMs = readinessTimeoutMs()) {
  return async function readyHandler(req, res) {
    let timeout;

    try {
      await Promise.race([
        database.query({ text: 'SELECT 1', query_timeout: timeoutMs }),
        new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('Database health check timed out')), timeoutMs);
        }),
      ]);

      return sendHealthResponse(res, 200, {
        status: 'ready',
        checks: { database: 'up' },
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      return sendHealthResponse(res, 503, {
        status: 'not_ready',
        checks: { database: 'down' },
        timestamp: new Date().toISOString(),
      });
    } finally {
      clearTimeout(timeout);
    }
  };
}

function createHealthRouter(database = pool) {
  const router = express.Router();
  router.get('/live', liveHandler);
  router.get('/ready', createReadyHandler(database));
  return router;
}

module.exports = {
  createHealthRouter,
  createReadyHandler,
  liveHandler,
  readinessTimeoutMs,
};
