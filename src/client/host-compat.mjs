import { unwrapOpenCU } from './ipc-result.mjs';

// Probe each independently usable interface. A version label does not describe
// which optional operations the installed preload actually exports.
export function desktopBrowserHost() {
  const bridge = globalThis.dshDesktop?.browser;
  if (!bridge) return undefined;
  const has = name => typeof bridge[name] === 'function';
  const lease = has('acquireOpenCU') && has('release');
  const desktop = {};
  const presentation = has('presentation') && has('onPresentationEvent');
  for (const name of ['files', 'presentation', 'onPresentationEvent']) {
    if (has(name) && (name === 'files' || presentation)) desktop[name] = bridge[name].bind(bridge);
  }
  if (lease) {
    for (const name of ['acquire', 'acquireOpenCU', 'release', 'onOpenRequested', 'downloads', 'permissions', 'extensions', 'onExtensionEvent', 'profile']) {
      if (has(name)) desktop[name] = bridge[name].bind(bridge);
    }
    const structured = bridge.openCU?.capabilities?.includes?.('structuredErrors') === true;
    for (const name of ['automation', 'surface']) {
      if (!has(name) || name === 'surface' && !has('onSurfaceEvent')) continue;
      desktop[name] = async (...args) => {
        const reply = await bridge[name](...args);
        if (structured || reply?.opencuReply !== undefined) return unwrapOpenCU(reply);
        if (reply?.ok === false) throw Object.assign(new Error(reply.error?.message || 'Desktop operation failed'), reply.error);
        return reply;
      };
    }
    if (desktop.surface) desktop.onSurfaceEvent = bridge.onSurfaceEvent.bind(bridge);
  }
  return Object.keys(desktop).length ? desktop : undefined;
}

export function resolveDesktopBrowserHost() {
  const desktop = desktopBrowserHost();
  const error = globalThis.dshDesktop?.browser && !desktop?.automation
    ? 'This window provides the standard sidebar browser. Computer Use can open a managed browser on demand.' : null;
  return { desktop, error };
}
