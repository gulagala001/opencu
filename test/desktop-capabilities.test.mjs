import assert from 'node:assert/strict';
import test from 'node:test';
import { desktopCapabilityStates } from '../src/client/desktop-capabilities.mjs';
import { createBrowserHost } from '../src/dsh/browser-host.mjs';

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
