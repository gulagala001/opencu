export async function desktopCapabilityStates({ desktop, guest, sidebar, connected, previews, localDesktop, platform, workbench, workbenchManaged, bridge }) {
  const attached = supported => !supported ? 'adapter' : connected ? 'available' : 'disconnected';
  const preview = registered => registered ? 'available' : 'unavailable';
  const states = {
    sidebar: attached(sidebar),
    webpageAnnotations: attached(sidebar),
    documentPreview: preview(previews.has('opencu.document')),
    imagePreview: preview(previews.has('opencu.image')),
    floatingMonitor: attached(desktop?.presentation),
    extensionFolder: desktop?.files || localDesktop && ['darwin', 'win32'].includes(platform) ? 'available' : 'degraded',
  };
  if (guest?.stock) Object.assign(states, {
    sidebarDownloads: 'degraded',
    sidebarPermissions: 'degraded',
    sidebarExtensions: 'degraded',
    sidebarProfile: 'unavailable',
    sidebarHistoryBranch: 'degraded',
    sidebarUpload: 'unavailable',
    sidebarSiteTools: 'degraded',
    sidebarBackgroundInput: 'degraded',
    floatingMonitorCursor: attached(desktop?.presentation),
  });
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
    const state = supported => localDesktop && workbenchManaged || supported === true ? 'available' : hasGuest ? 'degraded' : 'adapter';
    states.workbenchLogin = state(capabilities?.persistentProfiles);
    states.workbenchDownloads = state(capabilities?.downloads);
  }
  return states;
}
