export async function desktopCapabilityStates({ desktop, sidebar, connected, previews, workbench, bridge }) {
  const attached = supported => !supported ? 'adapter' : connected ? 'available' : 'disconnected';
  const preview = registered => !desktop?.files ? 'adapter' : registered ? 'available' : 'unavailable';
  const states = {
    sidebar: attached(sidebar),
    webpageAnnotations: attached(sidebar),
    documentPreview: preview(previews.has('opencu.document')),
    imagePreview: preview(previews.has('opencu.image')),
    floatingMonitor: attached(desktop?.presentation),
    extensionFolder: desktop?.files ? 'available' : 'degraded',
  };
  if (workbench) {
    let capabilities;
    const hasGuest = typeof bridge?.acquire === 'function' && typeof bridge?.release === 'function';
    if (hasGuest && typeof bridge.capabilities === 'function') {
      let timeout;
      try {
        capabilities = await Promise.race([
          bridge.capabilities(), new Promise(resolve => { timeout = setTimeout(resolve, 1500); }),
        ]);
      } catch { /* An optional Workbench probe cannot block OpenCU settings. */ }
      finally { clearTimeout(timeout); }
    }
    const state = supported => !hasGuest ? 'adapter' : supported === true ? 'available' : 'degraded';
    states.workbenchLogin = state(capabilities?.persistentProfiles);
    states.workbenchDownloads = state(capabilities?.downloads);
  }
  return states;
}
