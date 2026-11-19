import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopCapabilityStates } from '../src/client/desktop-capabilities.mjs';
import { createBrowserHost } from '../src/dsh/browser-host.mjs';
import { createStockBrowserGuest } from '../src/client/stock-browser-guest.mjs';
import { projectMonitorCursor } from '../src/dsh/native-presentation.mjs';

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

test('stock guest records committed cross-site history and retires the abandoned forward branch', async () => {
  const guest = createStockBrowserGuest({
    acquire: async () => ({ lease: 'fixture' }), release: async () => {}, onOpenRequested() {},
  }, 'fixture');
  const element = new EventTarget();
  let index = 0, urls = ['about:blank#private-lease'];
  element.getURL = () => urls[index];
  element.canGoToOffset = offset => index + offset >= 0 && index + offset < urls.length;
  await guest.acquireOpenCU(element);
  const snapshot = () => guest.automation('fixture', 'navigationSnapshot');
  assert.deepEqual((await snapshot()).entries, [{ url: 'about:blank' }]);
  urls.push('https://one.example.test/', 'https://two.example.test/');
  for (index of [1, 2]) element.dispatchEvent(new Event('did-navigate'));
  assert.deepEqual(await snapshot(), { index: 2, entries: [
    { url: 'about:blank' }, { url: urls[1] }, { url: urls[2] },
  ], restorable: true });
  index = 1; element.dispatchEvent(new Event('did-navigate'));
  assert.equal((await snapshot()).entries[2].url, urls[2]);
  urls = [urls[1]]; index = 0; element.dispatchEvent(new Event('did-navigate'));
  assert.deepEqual((await snapshot()).entries, [{ url: urls[0] }]);
});

test('a cloned sidebar history navigates only the selected cross-site entry', async () => {
  const guest = createStockBrowserGuest({
    acquire: async () => ({ lease: 'clone' }), release: async () => {}, onOpenRequested() {},
  }, 'fixture');
  const element = new EventTarget(), actual = ['about:blank#clone'], loads = [];
  element.canGoToOffset = offset => actual.length - 1 + offset >= 0 && offset <= 0;
  element.getURL = () => actual.at(-1);
  element.loadURL = async url => {
    loads.push(url); actual.push(url); element.dispatchEvent(new Event('did-navigate'));
  };
  await guest.acquireOpenCU(element);
  const entries = ['https://first.example.test/', 'https://second.example.test/', 'https://third.example.test/'].map(url => ({ url }));
  await guest.automation('clone', 'prepareNavigation', { entries, index: 1 });
  assert.deepEqual(loads, []);
  await guest.automation('clone', 'finishNavigation');
  const history = guest.history('clone');
  assert.deepEqual(loads, [entries[1].url]);
  assert.equal(history.canGo('back'), true);
  assert.equal(history.canGo('forward'), true);
  await history.go('back');
  assert.equal(history.canGo('back'), false);
  assert.deepEqual(history.snapshot(), { index: 0, entries, restorable: true });
  assert.deepEqual(loads, [entries[1].url, entries[0].url]);
});

test('monitor cursor accepts only positions within the visible target occurrence', () => {
  const frames = [{ presentationID: 'window', visibilityKey: 'current' }];
  const cursor = { visible: true, target: { id: 'window' }, bounds: { x: 90, y: 90, width: 200, height: 100 }, x: 140, y: 140 };
  assert.deepEqual(projectMonitorCursor(cursor, frames), { targetId: 'window', visibilityKey: 'current', x: .25, y: .5 });
  assert.equal(projectMonitorCursor({ ...cursor, x: 800 }, frames), null);
  assert.equal(projectMonitorCursor({ ...cursor, visible: false }, frames), null);
  assert.equal(projectMonitorCursor(cursor, []), null);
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
