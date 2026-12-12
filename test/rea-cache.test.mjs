import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { reaModules } from '../scripts/rea-cache.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

test('every bundled REA module is pinned once and lazy grammars stay external', async () => {
  const { sources, closure } = reaModules();
  const served = new Set(JSON.parse(await readFile(new URL('../scripts/lazy-grammars.json', import.meta.url))));
  assert.equal(sources.size + served.size, closure.length);
  assert.equal(new Set(closure.map(row => row.file)).size, closure.length);
  for (const row of closure) {
    if (served.has(row.file)) assert.equal(sources.has(row.file), false);
    else assert.equal(hash(sources.get(row.file)), row.outputSha256, row.file);
  }
});

test('repeated cache writes preserve exact bytes and refuse a different source, key or damaged entry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rea-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'scripts'));
  const file = join(dir, 'scripts/rea-cache.mjs');
  await cp(new URL('../scripts/rea-cache.mjs', import.meta.url), file);
  const { readGenerated, storeModule } = await import(pathToFileURL(file));
  for (const text of ['', 'export const a = 1;', 'a\0b', 'x😀\n'.repeat(1000)]) {
    const row = { file: 'test.js', outputSha256: hash(text) };
    assert.equal(storeModule(text), row.outputSha256);
    assert.equal(storeModule(text, row.outputSha256), row.outputSha256);
    assert.equal(readGenerated(row), text);
    assert.throws(() => storeModule(text + '!', row.outputSha256), /differs/);
    assert.throws(() => readGenerated({ ...row, outputSha256: '../test' }), /invalid/);
    const path = join(dir, '.cache/rea', row.outputSha256 + '.js');
    await writeFile(path, text + '!');
    assert.throws(() => storeModule(text), /Invalid generated/);
    assert.throws(() => readGenerated(row), /Invalid generated/);
    assert.equal(await readFile(path, 'utf8'), text + '!');
  }
});

test('the batch checker validates every ESM file without executing modules or resolving dependencies', async t => {
  const { execFileSync } = await import('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'opencu-module-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'scripts'));
  await mkdir(join(dir, 'src/nested'), { recursive: true });
  await cp(new URL('../scripts/check-modules.mjs', import.meta.url), join(dir, 'scripts/check-modules.mjs'));
  const check = () => execFileSync(process.execPath, ['--experimental-vm-modules', 'scripts/check-modules.mjs'],
    { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  await writeFile(join(dir, 'src/top.mjs'), "import 'absent'; await Promise.resolve(); throw Error('not executed')");
  const nested = join(dir, 'src/nested/deep.mjs');
  await writeFile(nested, 'export default 1');
  assert.match(check(), /2 source modules/);
  for (const invalid of ['return 1;', 'const b = ;', 'export {missing};', 'let x; let x;']) {
    await writeFile(nested, invalid);
    assert.throws(check, /deep\.mjs/);
  }
});
