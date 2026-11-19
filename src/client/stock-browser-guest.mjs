import { loadPageSource } from './annotation-host.mjs';

export const stockBrowserCapabilities = ['screenshot', 'navigation', 'tabs', 'focus', 'mouse', 'keyboard'];

function viewport() {
  return {
    width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio, scrollX, scrollY,
    visualScale: visualViewport?.scale ?? 1, visualOffsetX: visualViewport?.offsetLeft ?? 0,
    visualOffsetY: visualViewport?.offsetTop ?? 0, visualWidth: visualViewport?.width ?? innerWidth,
    visualHeight: visualViewport?.height ?? innerHeight,
  };
}

function unsupported(operation) {
  throw Object.assign(new Error(`The standard browser guest does not expose ${operation}`),
    { code: 'UNSUPPORTED_ACTION', details: { inputDispatched: false } });
}

/** Use the public methods of the guest issued by the stock desktop bridge. */
function bindGuest(element) {
  const pressed = new Map();
  let pending = Promise.resolve(), revision = 0, closed = false, documentId = crypto.randomUUID(), navigation = 0;
  element.addEventListener('did-start-navigation', event => { if (event.isMainFrame !== false && !event.isInPlace) navigation++; });
  element.addEventListener('did-navigate-in-page', event => { if (event.isMainFrame !== false) navigation++; });
  element.addEventListener('did-navigate', () => { documentId = crypto.randomUUID(); });
  const retire = () => { closed = true; revision++; pressed.clear(); };
  element.addEventListener('destroyed', retire);
  element.addEventListener('render-process-gone', retire);
  element.addEventListener('dom-ready', () => { closed = false; });
  const enqueue = (inputDocumentId, work) => {
    const expected = revision;
    const result = pending.then(() => {
      if (closed || expected !== revision) throw Object.assign(new Error('The browser guest input was cancelled'),
        { code: 'CONTROL_STOPPED', details: { inputDispatched: false } });
      if (inputDocumentId != null && inputDocumentId !== documentId) throw Object.assign(new Error('The browser navigated before the input was dispatched'),
        { code: 'STALE_ELEMENT', details: { inputDispatched: false } });
      return work();
    });
    pending = result.catch(() => {});
    return result;
  };
  const pageState = async () => {
    const expected = documentId;
    const state = await element.executeJavaScript(`({ url: location.href, title: document.title,
      focused: document.hasFocus(), viewport: (${viewport.toString()})() })`);
    if (expected !== documentId || state.url !== element.getURL()) throw Object.assign(new Error('The browser navigated during the read'),
      { code: 'STALE_OBSERVATION', details: { inputDispatched: false } });
    return { ...state, documentId: expected };
  };
  const snapshot = async args => {
    const source = await loadPageSource();
    return element.executeJavaScript(`if (!globalThis.OpenCUPageAnnotations) { ${source}
      globalThis.OpenCUPageAnnotations = OpenCUPageAnnotations; }
      globalThis.OpenCUPageAnnotations.snapshotDOM(${JSON.stringify(args ?? {})});`);
  };
  const release = async () => {
    revision++;
    await pending;
    for (const [key, event] of [...pressed].reverse()) {
      await element.sendInputEvent(event);
      pressed.delete(key);
    }
    return { released: true, ...(closed ? { closed: true, retired: true } : {}) };
  };
  const keyFor = event => event.keyCode ?? (event.type === 'mouseDown' || event.type === 'mouseUp' ? event.button : null);
  return async (operation, args = {}) => {
    switch (operation) {
      case 'capture': {
        const image = await element.capturePage();
        if (image.isEmpty()) throw new Error('The browser guest has no rendered frame');
        return { ...image.getSize(), dataUrl: image.toDataURL() };
      }
      case 'pageState': {
        const { viewport: geometry, ...state } = await pageState();
        return { ...state, ...geometry };
      }
      case 'navigationState': {
        if (args.downloadCursor) return unsupported('download attribution');
        const expected = documentId, navigationId = String(navigation);
        const state = await element.executeJavaScript('({ url: location.href, readyState: document.readyState })');
        if (expected !== documentId || state.url !== element.getURL())
          return { url: element.getURL(), documentId, navigationId: String(navigation), readyState: 'loading' };
        return { ...state, documentId: expected, navigationId };
      }
      case 'navigationSnapshot': {
        const expected = documentId, revision = navigation, url = element.getURL();
        // Navigation API entries are same-origin. Use the native current URL
        // for ordinary duplication and never infer a hidden cross-origin URL.
        if (!args.direction) return { index: 0, entries: [{ url }], restorable: false };
        const adjacent = await element.executeJavaScript(`(() => {
          const navigation = window.navigation, current = navigation?.currentEntry;
          if (!current || current.url !== location.href) return null;
          const entry = navigation.entries().find(entry => entry.index === current.index + ${args.direction === 'back' ? -1 : 1});
          return entry?.url ?? null;
        })()`);
        if (expected !== documentId || revision !== navigation || url !== element.getURL())
          throw new Error('The browser navigated while reading its history');
        if (typeof adjacent !== 'string' || !URL.canParse(adjacent) || new URL(adjacent).origin !== new URL(url).origin
          || !['http:', 'https:'].includes(new URL(adjacent).protocol)) return { index: 0, entries: [{ url }], restorable: false };
        return args.direction === 'back'
          ? { index: 1, entries: [{ url: adjacent }, { url }], restorable: false }
          : { index: 0, entries: [{ url }, { url: adjacent }], restorable: false };
      }
      case 'observe': {
        const state = await pageState();
        const visiblePage = args.format === 'screenshot' ? null : await snapshot({});
        if (state.documentId !== documentId || state.url !== element.getURL()) throw new Error('The browser navigated during the observation');
        return { ...state, ...(visiblePage === null ? {} : { ax: 'DOM snapshot (coordinate input)\n' + visiblePage }),
          observationId: crypto.randomUUID(), coordinateSpace: 'viewport-css-pixels' };
      }
      case 'domSnapshot': return { value: await snapshot(args.args) };
      case 'getDialog': return { dialog: null }; // The stock guest disables JavaScript dialogs.
      case 'inputMarker': {
        if (args.method === 'expect') return element.executeJavaScript(
          `globalThis.__opencuAnnotations?.expectInput(${JSON.stringify(args.events)}, ${args.pending === true})`);
        if (args.method === 'finish') return element.executeJavaScript(
          `globalThis.__opencuAnnotations?.finishInput(${JSON.stringify(args.marker)}, ${args.dispatched === true})`);
        return element.executeJavaScript('globalThis.__opencuAnnotations?.clearInput()');
      }
      case 'input': return enqueue(args.inputDocumentId, async () => {
        const { type, x, y, keyCode, deltaX, deltaY, clickCount, button, modifiers } = args;
        const event = Object.fromEntries(Object.entries({ type, x, y, keyCode, deltaX, deltaY, clickCount, modifiers,
          ...(button && button !== 'none' ? { button } : {}) }).filter(([, value]) => value !== undefined));
        const key = keyFor(event);
        if (type === 'mouseDown' || type === 'keyDown') pressed.set(key, { ...event,
          type: type === 'mouseDown' ? 'mouseUp' : 'keyUp', modifiers: [] });
        await element.sendInputEvent(event);
        if (type === 'mouseUp' || type === 'keyUp') pressed.delete(key);
        return { dispatched: true };
      });
      case 'insertText':
        if (args.elementId || args.screenshot) return unsupported(operation);
        return enqueue(args.inputDocumentId, async () => { await element.insertText(args.text); return { dispatched: true }; });
      case 'releaseInput': return release();
      case 'closedState': return closed ? { closed: true, released: true, retired: true } : { closed: false };
      case 'cancelUpload': case 'cancelSiteTool': return { cancelled: false };
      case 'siteTools': return { tools: [], available: false };
      default: return unsupported(operation);
    }
  };
}

export function createStockBrowserGuest(bridge, workspace) {
  if (!['acquire', 'release', 'onOpenRequested'].every(name => typeof bridge?.[name] === 'function')) return undefined;
  const guests = new Map();
  return {
    stock: true, browserCapabilities: stockBrowserCapabilities,
    acquireOpenCU: async element => {
      const reservation = await bridge.acquire(workspace);
      guests.set(reservation.lease, bindGuest(element));
      return reservation;
    },
    onOpenRequested: (...args) => bridge.onOpenRequested(...args),
    async release(lease) { await bridge.release(lease); guests.delete(lease); },
    automation(lease, operation, args) {
      const guest = guests.get(lease);
      if (!guest) throw new Error('The original browser guest is unavailable');
      return guest(operation, args);
    },
  };
}
