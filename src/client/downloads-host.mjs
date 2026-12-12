import * as Shared from './rea/app-shared-2f2228189a8d.js';

/** REA download commands operate on the current DSH window's owned desktop leases. */
export function createDownloadsHost({ desktop, client, settings, downloadUrl }) {
  if (typeof desktop?.downloads !== 'function') return { service: undefined, attach: async () => {}, dispose: async () => {} };
  let owner, timer, pending, disposed = false, configuring = Promise.resolve(), lastError, historyRevision, transferring = false;
  const report = error => {
    if (!disposed && lastError !== error.message) { lastError = error.message; Shared.WFt().danger(error.message); }
  };
  const leases = new Set(), signatures = new Map();
  const subscriptions = [], commands = new Set();
  let closing, retiring;
  async function release() {
    if (!retiring) return;
    await desktop.release(retiring.lease);
    retiring = undefined;
  }
  async function configuration() {
    const [{ directory }, { values }] = await Promise.all([client.request('downloads/configure'), settings.readAll()]);
    return { directory, exportDirectory: values['browser-download-directory'] ?? null, prompt: values['browser-download-prompt-enabled'] ?? false };
  }
  async function control() {
    owner ??= (async () => {
      await release();
      const lease = await desktop.acquireOpenCU();
      try {
        await desktop.downloads(lease.lease, 'configure', await configuration());
        return lease;
      } catch (error) {
        retiring = lease;
        try { await release(); }
        catch (cleanup) { throw new AggregateError([error, cleanup], 'Download configuration and release failed'); }
        throw error;
      }
    })().catch(error => { owner = undefined; throw error; });
    return owner;
  }
  async function sync() {
    pending ??= (async () => {
      const lease = await control();
      const live = await desktop.downloads(lease.lease, 'list', {});
      transferring = live.some(download => download.status === 'in_progress');
      for (const download of live) {
        const signature = JSON.stringify(download);
        if (signatures.get(download.id) === signature) continue;
        await client.request('downloads/update', { download });
        signatures.set(download.id, signature);
        if (download.exportError) report(new Error(download.exportError));
      }
      const result = await client.request('downloads/history', { maxResults: 1000, conditional: true, after: historyRevision });
      if (!disposed && !result.unchanged) { historyRevision = result.revision; Shared.e1t(); Shared.$$t.stateChanged(result.value); }
      return result.value;
    })().catch(error => { historyRevision = undefined; throw error; }).finally(() => { pending = undefined; });
    return pending;
  }
  async function poll() {
    try { await sync(); lastError = undefined; } catch (error) { report(error); }
    // Live progress needs a fast cadence; idle or hidden windows only pick up new downloads.
    if (!disposed) timer = setTimeout(poll, document.hidden ? 5000 : transferring ? 1000 : 2500);
  }
  function retained(promise) {
    promise[Symbol.dispose] = () => { promise.catch(error => console.error('OpenCU download command', error)); };
    return promise;
  }
  // Close waits for commands already accepted by the adapter. No new
  // command may borrow a retired lease or accidentally acquire another.
  function command(run) {
    if (disposed) return retained(Promise.reject(new Error('The download host is closing')));
    const work = (async () => run())();
    commands.add(work);
    const done = () => commands.delete(work);
    work.then(done, done);
    return retained(work);
  }
  async function syncAfterAction(result) {
    if (disposed) return result;
    // The adapter already completed the command. The history poll can retry
    // independently; never turn a refresh failure into a command failure.
    historyRevision = undefined;
    if (pending) await pending.catch(() => {});
    try { await sync(); }
    catch (error) { report(new Error('Download action completed, but history could not refresh: ' + error.message)); }
    return result;
  }
  async function action(operation, args = {}) {
    const lease = await control();
    if (args.id !== undefined) {
      if (typeof args.id !== 'string' || !args.id) throw new Error('Invalid download ID');
      const { value } = await client.request('downloads/history', { id: args.id, maxResults: 1000 });
      const record = value.downloads.find(item => item.id === args.id);
      if (!record) throw new Error('The download is no longer in history');
      args = { ...args, filename: record.filename };
    }
    return syncAfterAction(await desktop.downloads(lease.lease, operation, args));
  }
  const service = {
    downloadUrl: url => command(() => downloadUrl(url)),
    searchHistory: args => command(async () => { await sync(); return (await client.request('downloads/history', args)).value; }),
    chooseDownloadDirectory: () => command(() => action('chooseDownloadDirectory')),
    removeFromHistory: args => command(async () => {
      if (!args?.id) throw new Error('A download ID is required');
      return syncAfterAction(await client.request('downloads/remove', args));
    }),
    clearHistory: () => command(() => client.request('downloads/remove').then(syncAfterAction)),
  };
  for (const operation of ['pause', 'resume', 'cancel', 'open', 'showInFolder', 'showDownloadsFolder']) {
    service[operation] = args => command(() => action(operation, args));
  }
  const starting = (async () => {
    try {
      for (const key of ['browser-download-directory', 'browser-download-prompt-enabled']) {
        if (disposed) break;
        subscriptions.push(await settings.subscribe(key, () => {
          configuring = configuring.catch(() => undefined).then(async () => {
            if (disposed) return;
            const config = await configuration(), lease = await control();
            if (disposed) return;
            await Promise.all([lease.lease, ...leases].map(id => desktop.downloads(id, 'configure', config)));
          });
          void configuring.catch(report);
        }));
      }
    } finally { if (!disposed) void poll(); }
  })();
  starting.catch(report);
  async function drain() {
    await starting.catch(() => undefined);
    const failures = [];
    for (const subscription of subscriptions.splice(0)) {
      try { await subscription[Symbol.dispose](); }
      catch (error) { failures.push(error); subscriptions.push(subscription); }
    }
    await Promise.allSettled([pending, configuring, ...commands]);
    if (owner) {
      const lease = await owner.catch(() => undefined);
      if (lease) {
        try { await sync(); } catch (error) { failures.push(error); }
        retiring = lease;
        owner = undefined;
      }
    }
    try { await release(); } catch (error) { failures.push(error); }
    leases.clear();
    if (failures.length) throw new AggregateError(failures, 'Download host cleanup failed');
  }
  return {
    service,
    attach: lease => command(async () => {
      await desktop.downloads(lease, 'configure', await configuration());
      if (disposed) throw new Error('The download host is closing');
      leases.add(lease);
      return () => leases.delete(lease);
    }),
    dispose() {
      disposed = true; clearTimeout(timer);
      return closing ??= drain().catch(error => { closing = undefined; throw error; });
    },
  };
}
