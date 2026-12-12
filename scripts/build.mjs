import { writeFile, rm, readFile } from 'node:fs/promises';
import { buildExtensionZip } from '../src/extension/distribution.mjs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {checkMacHelperDistribution} from '../src/native/macos-identity.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
// A standard source build does not verify a separate installed host SDK graph.
// Never inherit an older build's claim; build-targets writes its verified record
// only after the complete build and prepack lifecycle have succeeded.
await rm(join(root, 'lib/host-build.json'), { force: true });
if (process.platform === 'darwin') await checkMacHelperDistribution(root);
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (pkg.exports['./client']) {
  const client = spawnSync(process.execPath, ['scripts/build-client.mjs'], {cwd: root, stdio: 'inherit'});
  if (client.status !== 0) process.exit(client.status ?? 1);
}
for (const entry of Object.values(pkg.exports)) await readFile(join(root, entry));
// Parse each module in V8 without linking or evaluating it. A single
// dedicated checker avoids starting a fresh Node process for every file.
const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning',
  'scripts/check-modules.mjs'], {cwd: root, stdio: 'inherit'});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

await writeFile(join(root, 'lib/extension.zip'), await buildExtensionZip(root));
