import { reaModules } from './rea-cache.mjs';
import { lazyGrammars } from './build-rea-assets.mjs';
import { dependencyRequire } from './dependencies.mjs';
import { cursorModules } from './cursor-modules.mjs';
import { optimizeBase64 } from './base64-transform.mjs';
import { createHash } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, readdir, rm } from 'node:fs/promises';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = dependencyRequire();
const { build } = require('esbuild');
const { parse } = require('acorn');
const { parse: parseModule } = require('@babel/parser');
const { cheap: visit } = require('@babel/traverse').default;
const lazyModules = new Set(JSON.parse(await readFile(resolve(root, 'src/client/rea/lazy-modules.json'), 'utf8')));
const resources = new Set(JSON.parse(await readFile(resolve(root, 'lib/rea-assets/manifest.json'), 'utf8')).map(record => record.file));
const decoderCounts = { 'app-initial-c468e3fd7f91.js': 5 };
// Use the same parser as REA extraction. Large flat barrels have thousands
// of exports. A scope-free walk suffices for the exact import.meta.url idiom.
function bundlePreloads(source) {
  if (!source.includes('import.meta.url')) return source;
  const ast = parseModule(source, { sourceType: 'module', attachComment: false });
  const edits = [];
  visit(ast, node => {
    if (node.type !== 'CallExpression' || node.arguments.length !== 3) return;
    const [callback, , url] = node.arguments;
    if (url.type !== 'MemberExpression' || source.slice(url.start, url.end) !== 'import.meta.url'
      || !['ArrowFunctionExpression', 'FunctionExpression'].includes(callback.type)) return;
    edits.push([node.start, callback.start, '('], [callback.end, node.end, ')()']);
  });
  if (!edits.length) return source;
  const parts = [];
  let offset = 0;
  for (const [start, end, text] of edits.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    // Preload expressions nested in discarded dependency arrays disappear
    // with their container. Nested callbacks remain in source order.
    if (start < offset) continue;
    parts.push(source.slice(offset, start), text);
    offset = end;
  }
  parts.push(source.slice(offset));
  return parts.join('');
}
const manifest = JSON.parse(await readFile(resolve(root, 'vendor/build-inputs/rea/manifest.json'), 'utf8'));
const originals = new Map(manifest.records.map(record => [basename(record.source), record]));
const { closure, sources, plugin: generatedRea } = reaModules();
const prefixes = new Set(closure.map(record => record.file.replace(/-[a-f0-9]+\.js$/, '-')));
const cssFiles = [...originals.keys()].filter(file => file.endsWith('.css') && [...prefixes].some(prefix => file.startsWith(prefix)));
// Markup canvases need their original overlay sizing, including on Retina displays.
// Require this lazy component's CSS explicitly so a missing vendor entry fails the build.
const styleFiles = [...new Set(['app-shared-9a94b907ed47.css', 'app-initial-99e8b4b455fa.css', 'app-primary-6a01c6b721a4.css', 'sketch-6b4d12fa567e.css', ...cssFiles])];
const styles = await Promise.all(styleFiles.map(async file => {
  const record = originals.get(file);
  if (!record) throw new Error(`Missing vendored REA style: ${file}`);
  const source = await readFile(resolve(root, record.vendor), 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== record.sha256) throw new Error(`REA style changed: ${file}`);
  return source;
}));
await mkdir(resolve(root, 'lib'), { recursive: true });
const pageRuntime = await build({
  absWorkingDir: root, entryPoints: ['src/client/page-annotations.mjs'], bundle: true, write: false,
  format: 'iife', globalName: 'OpenCUPageAnnotations', platform: 'browser', target: 'es2022',
  minify: true, keepNames: true,
  nodePaths: [resolve(root, '.local/frontend-deps/node_modules')],
});
// Served on first annotation install instead of riding in every client bundle.
await writeFile(resolve(root, 'lib/page-annotations.js'), pageRuntime.outputFiles[0].text);
// REA establishes layer order in its HTML before any dependency CSS loads.
const htmlRecord = originals.get('index.html');
const html = await readFile(resolve(root, htmlRecord.vendor), 'utf8');
if (createHash('sha256').update(html).digest('hex') !== htmlRecord.sha256) throw new Error('REA HTML changed');
const layerOrder = html.match(/@layer\s+theme,\s*base,\s*components,\s*utilities;/)?.[0];
if (!layerOrder) throw new Error('Missing REA stylesheet layer order');
// Only the document mount changes: selectors, tokens, and component rules remain REA's.
const sharedRecord = originals.get('app-shared-2f2228189a8d.js');
const sharedSource = await readFile(resolve(root, sharedRecord.vendor), 'utf8');
if (createHash('sha256').update(sharedSource).digest('hex') !== sharedRecord.sha256) throw new Error('REA notification source changed');
const toastStyle = sharedSource.match(/pFt\((`[^`]+`)\)/)?.[1];
if (!toastStyle) throw new Error('Missing original REA notification styles');
const toastCSS = parse(`const css=${toastStyle}`, { ecmaVersion: 'latest' }).body[0].declarations[0].init.quasis[0].value.cooked;
const originalStyles = `${layerOrder}\n${styles.join('\n')}\n${toastCSS}`;
// Chromium does not register @property inside a shadow tree. Preserve the original
// non-inheriting initial values locally rather than registering globals in DSH.
const propertyDefaults = new Map();
for (const [, name, body] of originalStyles.matchAll(/@property\s+(--[\w-]+)\s*\{([^{}]*)\}/g)) {
  if (!/inherits\s*:\s*false/.test(body)) continue;
  const initial = body.match(/initial-value\s*:\s*([^;]+)/)?.[1]?.trim();
  // Registered <length> zero computes to pixels before use in calc().
  propertyDefaults.set(name, initial === '0' && /syntax\s*:\s*"<length>"/.test(body) ? '0px' : initial ?? 'initial');
}
const isolatedStyles = `@layer properties;\n${originalStyles.replace(/:root\b/g, '[data-rea-root]')}` +
  `\n@layer properties { :where(*,::before,::after) { ${[...propertyDefaults].map(([name, value]) => `${name}:${value}`).join(';')} } }`;
await writeFile(resolve(root, 'src/client/rea-styles.css'), isolatedStyles);
const cursorTokens = ['--blue-300', '--app-color-accent-blue'].map(name => {
  const declaration = originalStyles.match(new RegExp(`${name}\\s*:[^;}]+`))?.[0];
  if (!declaration) throw new Error(`Missing original REA cursor color: ${name}`);
  return declaration;
});
await writeFile(resolve(root, 'src/client/cursor-styles.css'), `[data-rea-root]{${cursorTokens.join(';')}}\n`);
// One immutable input per file for this build. All client entry points
// share the same decoder, resource and preload transforms.
const processed = new Map();
async function transformModule(file) {
  let contents = sources.get(file);
  if (Object.hasOwn(decoderCounts, file)) contents = optimizeBase64(contents, decoderCounts[file]);
  const references = [...contents.matchAll(/new URL\(`([^`]+)`\s*,\s*import\.meta\.url\)\.href/g)];
  for (const [expression, file] of references) {
    if (file.startsWith('runtime.worker-') || file === 'pdf.worker.min-46513d3652c6.mjs') {
      if (!resources.has(file)) throw new Error(`Missing served REA worker: ${file}`);
      contents = contents.replace(expression, `new URL(${JSON.stringify(`/api/opencu/rea-assets/${file}`)}, document.baseURI).href`);
      continue;
    }
    const data = await readFile(resolve(root, 'vendor/build-inputs/rea/assets', file));
    const type = file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.png') ? 'image/png' : file.endsWith('.webp') ? 'image/webp' : file.endsWith('.avif') ? 'image/avif' : /\.m?js$/.test(file) ? 'text/javascript' : 'application/octet-stream';
    contents = contents.replace(expression, JSON.stringify(`data:${type};base64,${data.toString('base64')}`));
  }
  // esbuild owns the bundled lazy resources and CSS; Vite's deployment-relative
  // preload URLs are not valid inside DSH's module factory.
  contents = bundlePreloads(contents);
  if (file === 'walnut-reader-a850015a2722.js') contents = contents.replaceAll('import.meta.url', 'new URL("/api/opencu/rea-assets/walnut-reader-a850015a2722.js", document.baseURI).href');
  return contents;
}
const clientOptions = {
  absWorkingDir: root, entryPoints: ['src/client/index.jsx'], outfile: 'lib/client.js', bundle: true, format: 'cjs', banner: { js: 'window.__ModuleLoader__.load({id:"opencu",factory:(require)=>{var module={exports:{}};var exports=module.exports;' }, footer: { js: 'return module.exports;}});' }, platform: 'browser', target: 'es2022', jsx: 'automatic', charset: 'utf8', minifySyntax: true, minifyIdentifiers: true, minifyWhitespace: true, keepNames: true,
  nodePaths: [resolve(root, '.local/frontend-deps/node_modules')], external: ['react-host'], loader: { '.css': 'text', '.svg': 'dataurl', '.png': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': 'document.baseURI', 'import.meta.resolve': 'undefined' },
  plugins: [{ name: 'dsh-host-react', setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]client[\\/]rea[\\/].*\.js$/ }, async args => {
      const file = basename(args.path);
      if (!processed.has(file)) processed.set(file, transformModule(file));
      let contents = await processed.get(file);
      // This generated helper has no host consumers. Its unused back-edge to
      // the component adapters would run ES chunks before their helpers exist.
      if (file === 'rolldown-runtime-2d059c5e81f4.js' && build.initialOptions.format === 'esm') {
        contents = contents.replace('import * as Host from "../host-boundaries.mjs";\n', '');
        if (/\bHost\b/.test(contents)) throw new Error('REA runtime acquired host dependencies');
      }
      return { contents, loader: 'js', resolveDir: dirname(args.path) };
    });
    build.onResolve({ filter: /^react-host$/ }, () => build.initialOptions.format === 'esm'
      ? { path: resolve(root, 'src/client/host-react.mjs') } : build.initialOptions.format === 'cjs'
        ? { path: 'react', external: true } : { path: require.resolve('react') });
    build.onResolve({ filter: /^(react|react-dom|react-compiler-runtime)(\/|$)/ }, args => ({ path: require.resolve(args.path) }));
    build.onResolve({ filter: /^\.\// }, args => {
      if (args.kind !== 'dynamic-import') return;
      const file = basename(args.path);
      // Every OpenCU page is served from the DSH origin, so data-only modules load from the same route.
      if (lazyGrammars.has(file)) return { path: `/api/opencu/rea-assets/${file}`, external: true };
      if (!lazyModules.has(file)) return { path: args.path, external: true };
    });
  } }, generatedRea],
  logLevel: 'info',
};
// ES chunks preserve the original dynamic component boundaries and share the
// same state, services and renderer. The small CJS entry keeps DSH's public ABI.
for (const file of await readdir(resolve(root, 'lib/rea-assets'))) {
  if (/^opencu-(?:client|chunk)-[A-Z0-9]{8}\.js$/.test(file)) await rm(resolve(root, 'lib/rea-assets', file));
}
const runtime = await build({ ...clientOptions, entryPoints: ['src/client/runtime-entry.mjs'], outfile: undefined,
  outdir: 'lib/rea-assets', entryNames: 'opencu-client-[hash]', chunkNames: 'opencu-chunk-[hash]',
  format: 'esm', splitting: true, external: [], banner: {}, footer: {}, metafile: true, logLevel: 'warning' });
const resourcesPath = resolve(root, 'lib/rea-assets/manifest.json');
const resourcesManifest = JSON.parse(await readFile(resourcesPath, 'utf8')).filter(record => record.source !== 'opencu-client-build');
let runtimeFile;
for (const [file, output] of Object.entries(runtime.metafile.outputs)) {
  const bytes = await readFile(resolve(root, file));
  resourcesManifest.push({ file: basename(file), sha256: createHash('sha256').update(bytes).digest('hex'), source: 'opencu-client-build' });
  if (output.entryPoint === 'src/client/runtime-entry.mjs') runtimeFile = basename(file);
}
if (!runtimeFile) throw new Error('Missing OpenCU client runtime entry');
await writeFile(resourcesPath, JSON.stringify(resourcesManifest, null, 2) + '\n');
const result = await build({ ...clientOptions, entryPoints: ['src/client/client-entry.mjs'], write: false,
  external: [...clientOptions.external, '/api/opencu/rea-assets/*'],
  define: { ...clientOptions.define, __OPENCU_RUNTIME_URL__: JSON.stringify(`/api/opencu/rea-assets/${runtimeFile}`) } });
const clientBundle = result.outputFiles[0].text;
await writeFile(resolve(root, 'lib/client.js'), clientBundle);
if (!clientBundle.startsWith(clientOptions.banner.js) || !clientBundle.trimEnd().endsWith(clientOptions.footer.js)) throw new Error('Unexpected OpenCU client wrapper');
await build({ ...clientOptions, entryPoints: ['src/client/browser-surface.jsx'], outfile: 'lib/browser-surface.js', format: 'iife', banner: {}, footer: {} });
await writeFile(resolve(root, 'lib/browser-surface.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script src="browser-surface.js"></script></body></html>\n');
await build({ ...clientOptions, entryPoints: ['src/client/presentation.jsx'], outfile: 'lib/presentation.js', format: 'iife', banner: {}, footer: {} });
await build({ ...clientOptions, entryPoints: ['src/client/page-cursor.mjs'], outfile: 'lib/page-cursor.js', format: 'iife', banner: {}, footer: {}, minify: true, keepNames: false, plugins: [await cursorModules(root, sources), ...clientOptions.plugins] });
await writeFile(resolve(root, 'extension/page-cursor.js'), await readFile(resolve(root, 'lib/page-cursor.js')));
await writeFile(resolve(root, 'lib/cursor.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'unsafe-inline\'; img-src data: blob:;"></head><body style="margin:0;background:transparent"><script src="page-cursor.js"></script></body></html>\n');
await writeFile(resolve(root, 'lib/presentation.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src data: blob:; media-src blob:; worker-src data: blob:"></head><body><div id="root"></div><script src="presentation.js"></script></body></html>\n');
console.log('OpenCU client bundle built; product UI acceptance is separate');
