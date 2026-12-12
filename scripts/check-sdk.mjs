import { createRequire } from 'node:module';
import { readFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const require = createRequire(resolve(process.argv[2], 'package.json'));
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
for (const [name, version] of Object.entries(manifest.peerDependencies)) {
  const actual = require(`${name}/package.json`).version;
  if (actual !== version) throw new Error(`SDK mismatch: ${name}: expected ${version}, got ${actual}`);
}
const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')));
const { createScope, scopeOf } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-scope')));
const plugin = await import('../src/dsh/index.mjs');
const { installToolDefinitions, TOOLS } = await import('../src/dsh/tools.mjs');
if (typeof plugin.Config !== 'function' || typeof plugin.apply !== 'function' || typeof plugin.acquireOpenCU !== 'function' || typeof installToolDefinitions !== 'function') throw new Error('OpenCU Host SDK exports are unavailable');
const ctx = new Context();
const key = { type: 'session', id: 'opencu-sdk-check' };
const scope = createScope(ctx, key);
if (scopeOf(scope.ctx) !== key) throw new Error('DSH scope identity was not retained');
await scope.dispose();
const { default: ToolRuntime } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tools')));
const { default: SystemPrompt } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-system-prompt')));
const runtime = new Context();
let owner, dataDir;
try {
  await runtime.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false });
  await runtime.plugin(ToolRuntime);
  const NativeExecutor = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tool-executor-native')));
  await runtime.plugin(NativeExecutor);
  const scratch = join(resolve(process.argv[2]), '.local');
  await mkdir(scratch, { recursive: true });
  dataDir = await mkdtemp(join(scratch, 'opencu-runtime-'));
  const { default: LocalAttachmentStore } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-attachment-local')));
  await runtime.plugin(LocalAttachmentStore, { dshHome: dataDir });
  // rc hosts expose a real ToolRuntime but no desktop CU provider. Exercise
  // both service lifetimes with inert capability markers, without GUI input.
  const tools = runtime.get('tools');
  const browserTools = TOOLS.filter(tool => tool.name !== 'opencu_permissions');
  const expectTools = async active => {
    for (let i = 0; i < 100; i++) {
      const mismatch = TOOLS.find(tool => Boolean(tools.get(tool.name)) !== (active && browserTools.includes(tool)));
      if (!mismatch) return;
      if (i === 99) throw Error(`Unexpected tool registration (${active ? 'active' : 'inactive'}): ${mismatch.name}`);
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  owner = await runtime.plugin(plugin, { dataDir, browserEnabled: false, nativeEnabled: false, extensionEnabled: false });
  await expectTools(false);
  runtime.provide('computerUse', {});
  await expectTools(false);
  const withdraw = runtime.provide('cuaAccess', {});
  await expectTools(true);
  const batch = await tools.execute({ calls: [{ type: 'tool-call', id: 'opencu-sdk-state', name: 'opencu_state', arguments: '{}' }], signal: new AbortController().signal });
  if (batch.results.length !== 1) throw new Error('Expected exactly one native state result');
  const result = batch.results[0].result;
  if (result.isError) throw new Error(JSON.stringify(result));
  const state = JSON.parse(result.content.find(block => block.type === 'text').text);
  if (!state.ok || state.state.releasePending) throw new Error('OpenCU state did not execute through matching ToolRuntime');
  await withdraw();
  await expectTools(false);
  runtime.provide('cuaAccess', {});
  await expectTools(true);
  await owner.dispose(); owner = undefined;
  await expectTools(false);
  const retained = JSON.parse(await readFile(join(dataDir, 'controller.json'), 'utf8'));
  if (!retained.closed || retained.releasePending) throw new Error('OpenCU unload did not retain successful release state');
} finally {
  try { if (owner) await owner.dispose(); }
  finally { try { await runtime.fiber.dispose(); } finally { if (dataDir) await rm(dataDir, { recursive: true, force: true }); } }
}
console.log(`OpenCU matching Host SDK loaded; scope retained; browser registrations followed both provider lifetimes; native state ran; close receipt retained`);
