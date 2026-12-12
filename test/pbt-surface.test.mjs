import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { transform } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { installReaServices, services } from '../src/client/rea-services.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const source = await readFile(new URL('../src/client/browser-surface.jsx', import.meta.url), 'utf8');
const { code } = await transform(source, { loader: 'jsx', format: 'esm' });

// 42aabbf5, 686ba360. Duplicate service admission is atomic. An old cleanup
// cannot delete a reinstalled contribution, even when its object is reused.
test('REA services install all keys or none and release only their own lifetime', () => {
  for (let position = 0; position < 5; position++) {
    const value = {}, key = 'key' + position;
    const first = installReaServices({ [key]: value });
    const entries = Array.from({ length: 5 }, (_, i) => ['key' + i, {}]);
    try {
      assert.throws(() => installReaServices(Object.fromEntries(entries)), /installed/);
      assert.deepEqual(Object.keys(services), [key]);
      first();
      const next = installReaServices({ [key]: value });
      first();
      assert.equal(services[key], value);
      next();
    } finally { for (const [name] of entries) delete services[name]; }
  }
});

// Exercise the actual surface entry, substituting only the host/rendering
// boundaries. Throw at each acquisition and retain failed cleanup receipts.
async function mount(fault, failOnce) {
  const listeners = new Set(), live = new Set(), retired = [], replies = [], drivers = [], detach = [];
  const noop = () => {};
  const check = key => { if (key === fault) throw Error(key); };
  const own = key => {
    check(key); assert(!live.has(key), key); live.add(key);
    return () => {
      if (key === failOnce) { failOnce = null; throw Error('release:' + key); }
      assert(live.delete(key), 'released twice: ' + key); retired.push(key);
    };
  };
  const bridge = {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async call(method, args) {
      if (method === 'init') return { sessionId: 'demo', tabId: 'one' };
      if (method === 'requestOwner') { check('target'); return { identity: { rendererId: 'one' } }; }
      if (method === 'reply') replies.push(args);
    },
  };
  let submit;
  const target = { dataset: {}, style: {} };
  const context = vm.createContext({
    AbortController, opencuSurface: bridge, console: { error: noop },
    document: { documentElement: { style: {} }, body: { style: {}, append: noop }, getElementById: () => target, createElement: () => ({ setAttribute: noop }) },
    window: { addEventListener() { submit = own('submit'); }, removeEventListener() { submit(); } },
  });
  const stubs = {
    react: { default: { createElement: noop } }, 'react-dom': { createPortal: noop },
    'react-dom/client': { createRoot: () => ({ unmount: own('root'), render: () => check('render') }) },
    './rea-root.jsx': { initializeRea: () => check('initialize'), ReaProviders: noop, ReaRoot: noop },
    './rea/hidden-browser-use-webview-host-bdd4db5a6c73.js': { p: noop, b: noop },
    './portal-host.mjs': { adoptReaStyles: noop, createReaPortal: () => ({ dispose: own('portal') }), guestPortalStyles: '' },
    './rea-services.mjs': { installReaServices: () => own('services') },
    './core-client.mjs': { createCoreClient: () => ({ start: () => check('start'), dispose: own('client'), subscribe: () => own('sources') }) },
    './rea-browser-host.mjs': { createReaBrowserHost: ({ transport }) => ({ service: {}, dispose: own('host'), mountTab: noop, async readyFor() {
      for (let i = 0; i < 2; i++) detach.push(await transport.attach({}, {}));
      check('ready');
    } }) },
    './guest-driver.mjs': { createGuestDriver() {
      const i = drivers.length; drivers.push(0);
      return { metadata: () => ({}), release: () => { drivers[i]++; } };
    }, watchGuestClosure: () => noop },
    './browser-history.mjs': { createBrowserHistoryHost: () => ({ dispose: own('history') }) },
    './browser-settings.mjs': { createBrowserSettings: () => ({ dispose: own('settings') }) },
    './downloads-host.mjs': { createDownloadsHost: () => ({ dispose: own('downloads') }) },
    './rea/app-initial-c468e3fd7f91.js': { dBn: noop, AW: { subscribe: () => own('snapshots'), getSnapshot: noop } },
    './rea/app-shared-2f2228189a8d.js': { yHi: noop, n5: noop },
    './rea-styles.css': { default: '' },
    './host-compat.mjs': { desktopBrowserHost: () => ({}) },
    './ipc-result.mjs': { unwrapOpenCU: x => x },
  };
  const module = new vm.SourceTextModule(code, { context });
  await module.link(name => {
    const stub = stubs[name]; assert(stub, name);
    return new vm.SyntheticModule(Object.keys(stub), function () {
      for (const [key, value] of Object.entries(stub)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate(); await tick();
  function stop(id) { for (const listener of [...listeners]) listener({ id, type: 'request', method: 'dispose', args: {} }); }
  return { live, retired, replies, listeners, stop, drivers, detach };
}

test('7accdddb, dc873312 — a failed surface mount closes exactly the successfully acquired prefix', async () => {
  for (const stage of ['portal','client','start','target','history','downloads','host','sources','settings','services','initialize','snapshots','submit','root','render','ready']) {
    const f = await mount(stage);
    assert.deepEqual([...f.live], [], stage); assert.equal(f.listeners.size, 0, stage);
  }
});

test('surface shutdown coalesces requests, drains every disposer and retries only failures', async () => {
  for (const failed of [null, 'downloads', 'host', 'settings', 'sources', 'submit', 'root']) {
    const f = await mount(null, failed);
    await f.detach[0]();
    assert.deepEqual(f.drivers, [1, 0], 'late detach refers to the original guest');
    f.stop(1); f.stop(2); await tick();
    assert.equal(f.replies.length, 2);
    if (failed) {
      assert(f.replies.every(row => row.error));
      assert.deepEqual([...f.live], [failed]);
      f.stop(3); await tick();
    }
    assert.equal(f.replies.at(-1).result?.released, true);
    await Promise.all(f.detach.map(detach => detach()));
    assert.deepEqual(f.drivers, [1, 1]);
    assert.deepEqual([...f.live], []); assert.equal(f.listeners.size, 0);
    assert.equal(new Set(f.retired).size, f.retired.length);
  }
});
