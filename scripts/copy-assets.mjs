/**
 * tsc only emits JavaScript; the dashboard and any other static assets live in
 * src/public and must be copied into dist so `npm start` serves them.
 */
import { cp, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const from = join(root, 'src', 'public');
const to = join(root, 'dist', 'public');

if (!existsSync(from)) {
  console.log('no public assets to copy');
  process.exit(0);
}

await mkdir(to, { recursive: true });
await cp(from, to, { recursive: true });
console.log(`copied public assets → ${to}`);
