const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createReadyHandler,
  liveHandler,
  readinessTimeoutMs,
} = require('../routes/health');

function mockResponse() {
  return {
    headers: {},
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test('liveness reports that the backend process is responding', () => {
  const response = mockResponse();

  liveHandler({}, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(response.body.status, 'ok');
  assert.equal(response.body.checks.process, 'up');
  assert.equal(typeof response.body.uptime_seconds, 'number');
  assert.doesNotThrow(() => new Date(response.body.timestamp).toISOString());
});

test('readiness reports ready when the database responds', async () => {
  const calls = [];
  const database = {
    async query(query) {
      calls.push(query);
      return { rows: [{ '?column?': 1 }] };
    },
  };
  const response = mockResponse();

  await createReadyHandler(database, 100)({}, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.status, 'ready');
  assert.equal(response.body.checks.database, 'up');
  assert.deepEqual(calls, [{ text: 'SELECT 1', query_timeout: 100 }]);
});

test('readiness reports unavailable when the database check fails', async () => {
  const database = {
    async query() {
      throw new Error('database unavailable');
    },
  };
  const response = mockResponse();

  await createReadyHandler(database, 100)({}, response);

  assert.equal(response.statusCode, 503);
  assert.equal(response.body.status, 'not_ready');
  assert.equal(response.body.checks.database, 'down');
  assert.equal(Object.hasOwn(response.body, 'error'), false);
});

test('readiness times out a stalled database check', async () => {
  const database = { query: () => new Promise(() => {}) };
  const response = mockResponse();

  await createReadyHandler(database, 5)({}, response);

  assert.equal(response.statusCode, 503);
  assert.equal(response.body.status, 'not_ready');
});

test('readiness timeout configuration accepts only positive integers', () => {
  assert.equal(readinessTimeoutMs('750'), 750);
  assert.equal(readinessTimeoutMs('0'), 2000);
  assert.equal(readinessTimeoutMs('invalid'), 2000);
});
