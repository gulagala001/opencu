import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { createPageSiteTools } from '../src/browser/page-site-tools.mjs';

test('stock WebMCP binds a call to the document, the tool revision and the cancellation receipt', async () => {
  const changed = new EventTarget(), entered = Promise.withResolvers();
  let documentId = 1, calls = 0, stall = false, replaceOnInvoke = false;
  const world = { location: new URL('https://site.example/path'), AbortController, AbortSignal, crypto };
  world.listen = (...args) => changed.addEventListener(...args);
  world.execute = async (_tool, input, { signal }) => {
    calls++;
    if (!stall) return JSON.parse(input).value;
    entered.resolve();
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const context = createContext(world);
  runInContext(`globalThis.window = globalThis; globalThis.document = { modelContext: {
    addEventListener: listen, executeTool: execute,
    getTools: async () => [{ name: 'demo', origin: location.origin, window, inputSchema: '{}' }]
  } };`, context);
  const guest = { getURL: () => world.location.href, executeJavaScript: code => {
    if (replaceOnInvoke && code.includes('"operation":"invoke"')) {
      runInContext("for (const key of Object.keys(globalThis)) if (key.startsWith('__opencuSiteTools_')) delete globalThis[key];", context);
    }
    return runInContext(code, context);
  } };
  const adapter = createPageSiteTools(guest, () => documentId, () => documentId);
  const tool = async () => (await adapter.list()).tools[0].registrationId;
  const initial = await tool();
  assert.equal(await tool(), initial);
  const invoke = (registrationId, requestId) => adapter.invoke({ registrationId, requestId, input: { value: 'synthetic' } });
  assert.equal((await invoke(initial, 'one')).output, 'synthetic');
  changed.dispatchEvent(new Event('toolchange'));
  await assert.rejects(invoke(initial, 'expired'), { code: 'STALE_SITE_TOOL' });
  assert.equal(calls, 1);
  stall = true;
  const invocation = invoke(await tool(), 'cancel');
  const result = assert.rejects(invocation, /abort/i);
  await entered.promise;
  assert.deepEqual(await adapter.cancel('cancel'), { cancelled: true });
  await result;
  const old = await tool();
  documentId++;
  await assert.rejects(invoke(old, 'other-document'), { code: 'STALE_SITE_TOOL' });
  stall = false;
  replaceOnInvoke = true;
  await assert.rejects(invoke(await tool(), 'unannounced-reload'), { code: 'STALE_SITE_TOOL' });
  assert.equal(calls, 2);
});
