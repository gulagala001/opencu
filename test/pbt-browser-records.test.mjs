import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createBrowserHistoryHost } from '../src/client/browser-history.mjs';
import { createBrowserHistory } from '../src/dsh/browser-history.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tick = () => new Promise(resolve => setImmediate(resolve));

// eb58445d, d10712d9. The summary counts the entire removable set. An older
// server can still answer with the original page of downloads.
test('history totals, repeated suggestions and profile disposal agree across host versions', async () => {
  for (const legacy of [false, true]) {
    const releases = [];
    const recent = { title: 'new', url: 'https://example.test', visitTime: 3 };
    const client = { async request(name, args) {
      if (name === 'history/search') return { value: [recent, { ...recent, title: 'old', visitTime: 1 }] };
      if (name === 'history/summary') return { value: { history: { siteCount: 1 } } };
      if (name === 'downloads/history') {
        if (!legacy && args.summarySince === 0) return { value: { count: 1500, downloads: [] } };
        return { value: { downloads: ['started','paused','failed','complete'].map(status => ({ startedAtMs: 1, status })) } };
      }
      throw Error(name);
    } };
    const desktop = { acquireOpenCU: async () => ({ lease: 'one' }), profile: async () => ({}), release: async key => releases.push(key) };
    const host = createBrowserHistoryHost(client, desktop);
    try {
      const summary = await host.browsingHistory.getBrowsingDataSummary('allTime');
      assert.equal(summary.downloads.count, legacy ? 2 : 1500);
      let rows;
      await host.browserAutocomplete.start({ requestId: 'one', input: { text: 'example' } }, result => { rows = result.result.matches; });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].description, 'new');
      assert.equal(JSON.parse(rows[0].deleteToken).visitTime, 3);
    } finally { await Promise.all([host.dispose(), host.dispose()]); }
    assert.deepEqual(releases, ['one']);
  }
});

test('history summary is correct when a cutoff crosses a visit, time jumps, or the file changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opencu-summary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createBrowserHistory(() => dir);
  t.mock.timers.enable({ apis: ['Date'], now: 4_000_000 });
  const rows = [1, 2, 3, 1, 5].map((n, i) => ({ url: 'https://host' + n + '.test/', visitTime: 400000 + i * 17 }));
  await writeFile(join(dir, 'browser-history.json'), JSON.stringify(rows));
  for (const delta of [0,1,16,17,18,51,68,69,56,2,-10,1000]) {
    t.mock.timers.setTime(4_000_000 + delta);
    const sites = [...new Set(rows.filter(r => r.visitTime >= 400000 + delta).map(r => new URL(r.url).hostname))];
    assert.deepEqual((await store.handle('summary', { timeRange: 'lastHour' })).history, { siteCount: sites.length, firstSite: sites[0] ?? '' });
  }
  const input = { url: rows[1].url, title: 'before', isActorVisit: true };
  const pending = store.handle('record', input);
  input.title = 'after'; input.isActorVisit = false;
  const recorded = await pending;
  assert.equal(recorded.title, 'before'); assert.equal(recorded.isActorVisit, true);
  const selection = [recorded], removed = store.handle('remove', { entries: selection });
  selection.length = 0;
  await removed;
  assert.deepEqual(await store.handle('search', { text: rows[1].url }), []);
  await store.close();
});

const code = await readFile(new URL('../src/client/downloads-host.mjs', import.meta.url), 'utf8');
async function downloads({ failSubscription = -1, failRelease = false, failConfigure = false } = {}) {
  const warnings = [], releases = [], retired = [], requests = [], actions = [];
  const context = vm.createContext({ Symbol, console, setTimeout: () => 0, clearTimeout() {}, document: { hidden: false } });
  const module = new vm.SourceTextModule(code, { context });
  await module.link(() => new vm.SyntheticModule(['WFt', 'e1t', '$$t'], function () {
    this.setExport('WFt', () => ({ danger: msg => warnings.push(msg) }));
    this.setExport('e1t', () => {}); this.setExport('$$t', { stateChanged() {} });
  }, { context }));
  await module.evaluate();
  let subscriptions = 0;
  const settings = { readAll: async () => ({ values: {} }), async subscribe() {
    const n = subscriptions++;
    return { [Symbol.dispose]() { retired.push(n); if (n === failSubscription) { failSubscription = -1; throw Error('subscription'); } } };
  } };
  const client = { async request(name, args) {
    requests.push([name, args]);
    if (name === 'downloads/configure') return { directory: 'local' };
    return { value: { downloads: args?.id ? [{ id: args.id, filename: 'retained' }] : [] } };
  } };
  const desktop = { acquireOpenCU: async () => ({ lease: 'owned' }), async release(lease) {
    releases.push(lease); if (failRelease) { failRelease = false; throw Error('release'); }
  }, async downloads(lease, op, args) {
    if (lease === 'owned' && op === 'configure' && failConfigure) { failConfigure = false; throw Error('config'); }
    if (op === 'list') return [];
    if (op !== 'configure') actions.push({ lease, op, args });
    return true;
  } };
  const host = module.namespace.createDownloadsHost({ desktop, client, settings });
  await tick();
  return { host, desktop, client, releases, warnings, actions, requests, retired };
}

test('download commands fetch the chosen ID and closing the host drains accepted commands once', async () => {
  for (const op of ['pause','resume','cancel','open','showInFolder']) {
    const f = await downloads(), gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const execute = f.desktop.downloads;
    f.desktop.downloads = async (lease, operation, args) => {
      if (operation === op) { entered.resolve(); await gate.promise; }
      return execute(lease, operation, args);
    };
    const command = f.host.service[op]({ id: 'outside-page' });
    const started = await Promise.race([entered.promise.then(() => true), command.then(() => false, () => false)]);
    if (!started) { await f.host.dispose(); await command; assert.fail('not started'); }
    const closing = Promise.all([f.host.dispose(), f.host.dispose()]);
    await tick();
    try { assert.deepEqual(f.releases, []); } finally { gate.resolve(); await closing; }
    assert.equal(await command, true);
    assert.equal(f.actions.length, 1);
    assert.equal(f.actions[0].args.filename, 'retained');
    assert.deepEqual(f.releases, ['owned']);
    await assert.rejects(f.host.service[op]({ id: 'outside-page' }));
    assert.equal(f.actions.length, 1);
  }
});

test('one failed download cleanup never strands a sibling subscription or an owned lease', async () => {
  for (let i = 1; i < 8; i++) {
    const failSubscription = i & 1 ? 0 : -1, failRelease = Boolean(i & 2), failConfigure = Boolean(i & 4);
    const f = await downloads({ failSubscription, failRelease, failConfigure });
    const result = await Promise.allSettled([f.host.dispose(), f.host.dispose()]);
    assert.equal(result[0].status, result[1].status);
    assert.deepEqual(f.retired.toSorted(), [0, 1]);
    await f.host.dispose();
    assert.deepEqual(f.releases, failRelease ? ['owned', 'owned'] : ['owned']);
    assert.deepEqual(f.retired.toSorted(), failSubscription < 0 ? [0,1] : [0,0,1]);
  }
});
