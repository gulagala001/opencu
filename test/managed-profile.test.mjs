import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { withIsolatedBrowser } from '../src/browser/automation.mjs';
import { clearManagedBrowserData, managedProfileLaunch } from '../src/browser/managed-profile.mjs';
import { createPageSiteTools } from '../src/browser/page-site-tools.mjs';

test('the owned Chromium profile clears HttpOnly cookies, site storage and HTTP cache', async t => {
  let resources = 0;
  const server = createServer((request, response) => {
    if (request.url === '/cache') {
      resources++;
      response.writeHead(200, { 'Cache-Control': 'public, max-age=3600' });
      response.end('cache fixture');
    } else {
      response.writeHead(200, { 'Content-Type': 'text/html', ...(request.url === '/seed' ? { 'Set-Cookie': 'owned=1; HttpOnly; Path=/' } : {}) });
      response.end('<!doctype html><title>OpenCU profile</title>');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  await withIsolatedBrowser(async ({ context }) => {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(origin + '/seed');
    await page.evaluate(() => document.modelContext.registerTool({
      name: 'echo_fixture', description: 'Echo a fixture value', inputSchema: { type: 'object' }, execute: input => input.value,
    }));
    let policy;
    const tools = createPageSiteTools({ getURL: () => page.url(), executeJavaScript: code => page.evaluate(code) },
      () => page.url(), () => page.url(), () => policy);
    const { registrationId } = (await tools.list()).tools[0];
    assert.equal((await tools.invoke({ registrationId, requestId: 'real', input: { value: 'fixture output' } })).output, 'fixture output');
    policy = { enabled: false };
    assert.deepEqual(await tools.list(), { available: false, tools: [] });
    await assert.rejects(tools.invoke({ registrationId, requestId: 'denied', input: {} }), { code: 'STALE_SITE_TOOL' });
    await page.evaluate(() => localStorage.setItem('fixture', 'owned'));
    const cached = () => page.evaluate(() => fetch('/cache').then(response => response.text()));
    await cached(); await cached(); assert.equal(resources, 1);
    assert.ok((await context.cookies(origin)).some(value => value.name === 'owned' && value.httpOnly));
    await assert.rejects(clearManagedBrowserData(context, { dataTypes: ['siteData'], timeRange: 'lastHour' }), /All time/);
    assert.deepEqual(await clearManagedBrowserData(context, { dataTypes: ['siteData', 'cache'] }), { cleared: true });
    await page.goto(origin + '/after');
    assert.equal(await page.evaluate(() => localStorage.getItem('fixture')), null);
    assert.deepEqual(await context.cookies(origin), []);
    await cached(); assert.equal(resources, 2);
  }, { launchOptions: managedProfileLaunch({ channel: 'chromium' }) });
});
