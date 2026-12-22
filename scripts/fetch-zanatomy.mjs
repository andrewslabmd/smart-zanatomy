import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BASE_URL =
  'https://raw.githubusercontent.com/Z-Anatomy/Models-of-human-anatomy/master/';

const FILES = [
  'Z-Anatomy.zip',
  'TA2.csv',
  'License.txt',
  'Readme.md',
];

const outDir = resolve(process.cwd(), 'data/raw');
mkdirSync(outDir, { recursive: true });

function formatMB(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

for (const name of FILES) {
  const dest = join(outDir, name);
  if (existsSync(dest) && statSync(dest).size > 0) {
    console.log(`skip ${name} (${formatMB(statSync(dest).size)} already exists)`);
    continue;
  }

  const url = `${BASE_URL}${encodeURIComponent(name)}`;
  console.log(`downloading ${name}...`);
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status} ${res.statusText}`);
  }

  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
  console.log(`saved ${name} (${formatMB(statSync(dest).size)})`);
}
