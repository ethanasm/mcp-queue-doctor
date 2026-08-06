#!/usr/bin/env node
/**
 * Keep src/version.ts in step with package.json.
 *
 * SERVER_VERSION is a compiled-in constant rather than a runtime read of the
 * manifest, so the published bundle never depends on its own package.json
 * being present or resolvable. The cost of that choice is drift — which is
 * what this removes: npm runs the `version` lifecycle script after bumping
 * package.json and before committing, so `npm version` updates both.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const versionFile = join(root, 'src', 'version.ts');

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const source = readFileSync(versionFile, 'utf8');
const updated = source.replace(
  /export const SERVER_VERSION = '[^']*';/,
  `export const SERVER_VERSION = '${version}';`,
);

if (updated === source && !source.includes(`'${version}'`)) {
  console.error('Could not find SERVER_VERSION in src/version.ts');
  process.exit(1);
}

writeFileSync(versionFile, updated);
console.error(`SERVER_VERSION synced to ${version}`);
