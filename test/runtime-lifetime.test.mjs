import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPluginRuntime } from '../src/dsh/runtime.mjs';

test('d10712d9 — unload wins any queued directory switch and all close callers retain one receipt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'opencu-lifetime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Exhaust all two-owner switch queues through length four and vary close fan-out.
  for (let pattern = 1; pattern < 32; pattern++) {
    let dataDir = join(root, 'owner');
    const runtime = createPluginRuntime({ getConfig: () => ({ dataDir }) });
    const queue = [];
    for (const key of pattern.toString(2).slice(1)) {
      dataDir = join(root, key);
      queue.push(assert.rejects(runtime.request('pending', {}), /unloading/));
    }
    const results = await Promise.all(Array.from({ length: 1 + pattern % 5 }, () => runtime.close()));
    await Promise.all(queue);
    assert.equal(results[0].ok, true);
    assert.ok(results.every(receipt => receipt === results[0]));
    assert.equal(await runtime.close(), results[0]);
    assert.equal(runtime.started(), false);
    assert.deepEqual(runtime.pendingAppApprovals(), []);
    await assert.rejects(runtime.request('pending', {}), /unloading/);
  }
});
