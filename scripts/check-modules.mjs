import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SourceTextModule } from 'node:vm';

const root = fileURLToPath(new URL('../src', import.meta.url));
const files = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory() && entry.name.endsWith('.mjs'));
for (const entry of files) {
  const identifier = join(entry.parentPath, entry.name);
  try { new SourceTextModule(readFileSync(identifier, 'utf8'), { identifier }); }
  catch (error) { throw Error('Invalid ESM module ' + identifier, { cause: error }); }
}
console.log('OpenCU ESM build: ' + files.length + ' source modules checked');
