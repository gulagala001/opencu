import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSidebarDownloads } from '../src/dsh/downloads.mjs';
import { createBrowserHistory } from '../src/dsh/browser-history.mjs';
import { createDeliveryStore } from '../src/browser/deliveries.mjs';
import { createPluginRuntime } from '../src/dsh/runtime.mjs';
import { createBrowserWaits } from '../src/dsh/browser-waits.mjs';

const id = i => '00000000-0000-0000-0000-' + String(i).padStart(12, '0');
const row = (i, patch) => ({ id: id(i), filename: '文件 ' + i + '.txt', url: 'https://example.test/' + i,
  status: 'failed', startedAtMs: i, updatedAtMs: i + 1, tag: { i }, ...patch });
async function directory(t) {
  const folder = await mkdtemp(join(tmpdir(), 'opencu-records-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
async function seed(t, records) {
  const root = await directory(t), dir = join(root, 'sidebar-downloads');
  await mkdir(dir); await writeFile(join(dir, 'index.json'), JSON.stringify(records));
  return { root, dir, open: () => createSidebarDownloads(() => root) };
}

// 866799b7, dc873312. Admission takes a snapshot and publishes no mutable
// reference to the indexed receipt. Terminal status and removals survive restart.
test('download receipts and returned views cannot mutate one another across the write queue', async t => {
  const { open } = await seed(t, []);
  const store = open();
  for (const [n, status] of ['failed', 'canceled', 'paused', 'started', 'in_progress'].entries()) {
    const input = row(n, { status }), work = store.update(input);
    input.filename = 'later'; input.tag.i = -1;
    const value = await work;
    assert.equal(value.filename, row(n).filename);
    assert.equal(value.tag.i, n);
    value.status = 'complete'; value.tag.i = -2;
    const visible = await store.list({ id: id(n) });
    assert.equal(visible.length, 1); assert.equal(visible[0].status, status);
    visible[0].tag.i = -3;
    assert.equal((await store.list({ id: id(n) }))[0].tag.i, n);
    await store.update(row(n, { status: 'canceled' }));
    await store.update(row(n, { status: 'started', updatedAtMs: 999 }));
    assert.equal((await open().list({ id: id(n) }))[0].status, n === 0 ? 'failed' : 'canceled');
  }
  for (const invalid of ['', false, null, 0, {}]) {
    await assert.rejects(async () => store.remove(invalid));
    assert.equal((await open().list()).length, 5);
  }
  await store.remove(id(1)); await store.update(row(1));
  assert.deepEqual(await open().list({ id: id(1) }), []);
  await store.close();
});

test('matching completion re-verifies missing bytes under both historical size spellings', async t => {
  const { dir, open } = await seed(t, []);
  for (const [i, property] of ['bytes', 'receivedBytes'].entries()) {
    const store = open(), receipt = row(i, { status: 'complete', [property]: 4 });
    assert.equal((await store.update(receipt)).fileExists, false);
    await mkdir(join(dir, receipt.id));
    const file = join(dir, receipt.id, receipt.filename);
    await writeFile(file, 'test');
    const confirmed = await store.update(receipt);
    assert.equal(confirmed.fileExists, true);
    assert.equal(confirmed.sha256, createHash('sha256').update('test').digest('hex'));
    await rm(file);
    assert.equal((await store.list({ id: id(i) }))[0].fileExists, false);
    await store.close();
  }
});

// f629c38d, 866799b7. The projection limit must not truncate a selected
// download or cause a later page to change the chosen record.
test('single-ID delivery reaches every page and page caches track durable edits', async t => {
  const source = Array.from({ length: 1234 }, (_, i) => row((i * 17) % 1234));
  const { root, open } = await seed(t, source);
  const store = open();
  for (const needle of ['', '文件 2', 'EXAMPLE.TEST/12', 'not found']) {
    const projected = source.filter(r => (r.filename + '\n' + r.url).toLowerCase().includes(needle.toLowerCase())).sort((a,b) => b.startedAtMs - a.startedAtMs);
    for (const offset of [0, 17, 100, 995, 1121, 1234]) {
      const actual = await store.list({ text: needle, offset, maxResults: 23 });
      assert.deepEqual(actual.map(item => item.id), projected.slice(offset, offset + 23).map(item => item.id));
    }
  }
  await store.update(row(2000));
  assert.equal((await store.list())[0].id, id(2000));
  await store.remove(id(2000)); assert.equal((await store.list())[0].id, id(1233));
  await store.close();
  const runtime = createPluginRuntime({ dataDir: root, nativeEnabled: false, extensionEnabled: false,
    browser: { listTargets: async () => [], select: async () => {}, verify: async () => ({}), observe: async () => ({}),
      deliveries: async () => [{ id: 'unrelated', status: 'failed' }], act: async () => ({}), release: async () => ({ released: true }), close: async () => {} } });
  try {
    for (const n of [0, 1, 211, 233, 234, 1233, 2000]) {
      const response = await runtime.request('deliveries', { emit: false, id: id(n) }, { sessionKey: 'retained' });
      assert(response.ok, response.error?.message);
      assert.deepEqual(response.deliveries.map(item => item.id), n === 2000 ? [] : [id(n)]);
    }
  } finally { await runtime.close(); }
});

test('browser delivery lookups group by retained ID and extension source ID', async t => {
  const root = await directory(t), dir = join(root, 'deliveries');
  const records = Array.from({ length: 25 }, (_, n) => ({ id: id(n), sourceId: id(n + 100), status: 'failed' }));
  await mkdir(dir);
  await writeFile(join(dir, 'index.json'), JSON.stringify(records));
  const store = await createDeliveryStore(root);
  for (const entry of records) {
    assert.deepEqual(await store.list({ id: entry.id }), [entry]);
    assert.deepEqual(await store.list({ sourceId: entry.sourceId }), [entry]);
  }
  assert.deepEqual(await store.list({ id: 'unknown' }), []);
  assert.deepEqual(await store.list(), records);
});

test('a targeted wait stays on the first eligible record despite unrelated new pages', async () => {
  const now = Date.now() + 1000, selected = row(2, { startedAtMs: now, status: 'in_progress' });
  const calls = []; let stage = 0;
  const waits = createBrowserWaits({ supported: () => true, track: work => work(new AbortController().signal),
    state: async () => ({ downloadIds: [id(1)] }), ownsDownload: record => record.id !== id(0), deliver() {},
    downloads: async (emit, requested) => {
      calls.push([emit, requested]);
      if (++stage === 1) return [];
      if (stage === 2) return [row(0, { startedAtMs: now }), row(1, { startedAtMs: now }), selected];
      if (requested !== selected.id) throw Error('the unfiltered page can no longer see this download');
      return [{ ...selected, status: 'complete', fileExists: true, file: emit ? { attachmentId: 'receipt' } : undefined }];
    } });
  assert.equal((await waits.waitForEvent('download', { timeoutMs: 1000 })).id, selected.id);
  assert.deepEqual(calls.slice(2), [[false, selected.id], [true, selected.id]]);
});

// d10712d9, eb58445d. Reads must remain scoped to the current file and
// filters, including after a different writer atomically replaces the index.
test('history summaries and search pages agree with a fresh traversal after changes', async t => {
  const root = await directory(t), file = join(root, 'browser-history.json');
  const store = createBrowserHistory(() => root);
  const source = Array.from({ length: 317 }, (_, i) => ({ id: id(i), visitTime: i, isActorVisit: Boolean(i % 2),
    url: 'https://host' + (i % 19) + '.example.test/' + i, title: '页面 ' + (i % 7) }));
  for (const rows of [source, source.slice(90).reverse(), []]) {
    await writeFile(file + '.new', JSON.stringify(rows)); await rename(file + '.new', file);
    for (const visitSource of [undefined, 'agent', 'other']) for (const text of ['', '页面 2', 'HOST1']) {
      const selected = rows.filter(r => r.visitTime >= 5 && r.visitTime < 301 && (r.title + ' ' + r.url).toLowerCase().includes(text.toLowerCase())
        && (!visitSource || r.isActorVisit === (visitSource === 'agent')));
      for (const offset of [10, 300, 0, 1, 51]) {
        const found = await store.handle('search', { text, offset, maxResults: 27, visitSource, startTime: 5, endTime: 301 });
        assert.deepEqual(found, selected.slice(offset, offset + 27));
        if (found[0]) found[0].title = 'edited outside';
      }
    }
    const sites = [...new Set(rows.map(r => new URL(r.url).hostname))];
    assert.deepEqual((await store.handle('summary', { timeRange: 'allTime' })).history, { siteCount: sites.length, firstSite: sites[0] ?? '' });
    await store.handle('clear', { dataTypes: [], timeRange: 'allTime' });
    assert.deepEqual(JSON.parse(await readFile(file)), rows);
  }
  await assert.rejects(store.handle('summary', { timeRange: 'unknown' }));
  await store.close();
});
