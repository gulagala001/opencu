import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { approvalFeedbackFixture } from './fixtures/app-approval-feedback.mjs';
import { desktopBridge } from './fixtures/extension-folder.mjs';

// The actual slot module has no JSX syntax. Keep production bytes intact and
// isolate React/DOM/REA dependencies; this is not a real-browser UI test.
async function fixture() {
  const source = await readFile(new URL('../src/client/browser-slot.jsx', import.meta.url), 'utf8');
  const context = vm.createContext({});
  const NativeBrowserSlot = () => {};
  const createElement = (type, props, ...children) => ({ type, props, children });
  const dependencies = {
    'react-host': { createElement }, 'react': { default: { createElement } },
    'react-dom/client': { createRoot: () => { throw new Error('Unexpected REA root'); } },
    './rea-root.jsx': { ReaRoot: () => {} }, './rea-styles.css': { default: '' },
    './portal-host.mjs': { adoptReaStyles: () => { throw new Error('Unexpected styles'); }, createReaPortal: () => { throw new Error('Unexpected portal'); } },
    './native-browser-slot.jsx': { NativeBrowserSlot },
  };
  const module = new vm.SourceTextModule(source, { context });
  await module.link(specifier => {
    const values = dependencies[specifier];
    assert.ok(values, `Unexpected dependency: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [name, value] of Object.entries(values)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return { BrowserSlot: module.namespace.BrowserSlot, NativeBrowserSlot };
}

test('native surface retains the native component and exact props', async () => {
  const { BrowserSlot, NativeBrowserSlot } = await fixture();
  const props = { updateBounds() {}, sessionId: 'session' };
  const result = BrowserSlot(props);
  assert.equal(result.type, NativeBrowserSlot);
  assert.equal(result.props, props);
});

test('embedded surface retains its component and exact props', async () => {
  const { BrowserSlot } = await fixture();
  const props = { sessionId: 'session' };
  const result = BrowserSlot(props);
  assert.equal(result.type.name, 'EmbeddedBrowserSlot');
  assert.equal(result.props, props);
});

test('only a compatible desktop host takes over the sidebar browser', async () => {
  const stock = { acquire() {}, release() {}, onOpenRequested() {} };
  const compatible = desktopBridge(() => {});
  const old = { ...compatible, openCU: { ...compatible.openCU, revision: 1 } };
  for (const [browser, available] of [[undefined, false], [stock, false], [old, false], [compatible, true]]) {
    const globals = { AbortController, AbortSignal, ...(browser ? { dshDesktop: { browser } } : {}) };
    const client = await approvalFeedbackFixture({ realClient: true, browserAvailable: true, globals });
    assert.equal(client.browserTabs.length, available ? 1 : 0);
    assert.equal(client.effects.includes('opencu: REA browser body'), available);
    assert.equal(client.effects.includes('opencu: REA browser title and activity'), available);
    assert.equal(client.effects.includes('opencu: computer and browser settings'), true);
  }
});
