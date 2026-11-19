import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopCapabilityStates } from '../src/client/desktop-capabilities.mjs';
import { createBrowserHost } from '../src/dsh/browser-host.mjs';
import { createStockBrowserGuest } from '../src/client/stock-browser-guest.mjs';

test('a loaded plugin reports the actual stock desktop limits and Workbench fallbacks', async () => {
  const states = await desktopCapabilityStates({
    sidebar: true, connected: true, previews: new Set(['opencu.document', 'opencu.image']), workbench: true,
    localDesktop: true, platform: 'win32',
    bridge: { acquire() {}, release() {} },
  });
  assert.deepEqual(states, {
    sidebar: 'available', webpageAnnotations: 'available', documentPreview: 'available',
    imagePreview: 'available', floatingMonitor: 'adapter', extensionFolder: 'available',
    workbenchLogin: 'degraded', workbenchDownloads: 'degraded',
  });
});

test('partial adapters report the registered viewers and each Workbench capability independently', async () => {
  const options = {
    desktop: { files() {}, presentation() {} }, connected: false, sidebar: false,
    previews: new Set(['opencu.image']), workbench: true,
    bridge: { acquire() {}, release() {}, capabilities: async () => ({ downloads: true }) },
  };
  const states = await desktopCapabilityStates(options);
  assert.equal(states.floatingMonitor, 'disconnected');
  assert.equal(states.documentPreview, 'unavailable');
  assert.equal(states.imagePreview, 'available');
  assert.equal(states.extensionFolder, 'available');
  assert.equal(states.workbenchLogin, 'degraded');
  assert.equal(states.workbenchDownloads, 'available');
  assert.equal((await desktopCapabilityStates({ ...options, connected: true })).floatingMonitor, 'available');
});

test('stock guest duplicates the current page and only exposes adjacent same-origin history', async () => {
  const guest = createStockBrowserGuest({
    acquire: async () => ({ lease: 'fixture' }), release: async () => {}, onOpenRequested() {},
  }, 'fixture');
  const element = new EventTarget();
  let adjacent = 'https://example.test/previous';
  element.getURL = () => 'https://example.test/current';
  element.executeJavaScript = async () => adjacent;
  await guest.acquireOpenCU(element);
  const snapshot = direction => guest.automation('fixture', 'navigationSnapshot', { direction });
  const current = { index: 0, entries: [{ url: element.getURL() }], restorable: false };
  assert.deepEqual(await snapshot(), current);
  assert.deepEqual(await snapshot('back'), { index: 1, entries: [{ url: adjacent }, ...current.entries], restorable: false });
  adjacent = 'https://another.example.test/';
  assert.deepEqual(await snapshot('back'), current);
  element.executeJavaScript = async () => {
    element.dispatchEvent(new Event('did-navigate-in-page'));
    return 'https://example.test/changed';
  };
  await assert.rejects(snapshot('forward'), /navigated/);
});

test('a monitor-only renderer can present without becoming a browser provider', async t => {
  const host = createBrowserHost();
  t.after(() => host.close());
  const { rendererId, connectionId } = await host.handle('browser/connect', {
    browser: false, presentation: true, sessionIds: ['conversation'],
  });
  assert.equal(host.presentationOwner({}, 'conversation'), rendererId);
  assert.equal(host.isPresentationSession(rendererId, 'conversation'), true);
  assert.deepEqual(await host.backend.listBrowsers(), []);
  assert.deepEqual(host.browsersForSession('conversation'), []);
  assert.equal(host.backend.getDiagnostics().code, 'DSH_RENDERER_UNAVAILABLE');
  await assert.rejects(host.handle('browser/publish', { rendererId, connectionId, targets: [{}] }),
    { code: 'INVALID_TARGET' });
  await host.handle('browser/publish', { rendererId, connectionId, targets: [] });
});
