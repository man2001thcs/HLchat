import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ok, request } from '../helpers.mjs';

test('readiness returns 503 and liveness remains 200 during a database outage', async () => {
  const ready = await request('GET', '/readyz', { status: 503, expect: { ready: 'boolean' } });
  assert.equal(ready.ready, false);
  assert.deepEqual(await request('GET', '/healthz', { expect: ok }), { ok: true });
});
