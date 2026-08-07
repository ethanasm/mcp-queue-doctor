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
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

// The registry manifest is optional in the sense that the package works
// without it, so a missing file is not an error — but a present one must not
// go stale.
const registryFile = join(root, 'server.json');
if (existsSync(registryFile)) {
  const manifest = JSON.parse(readFileSync(registryFile, 'utf8'));
  manifest.version = version;
  for (const pkg of manifest.packages ?? []) {
    if (pkg.registryType === 'npm') pkg.version = version;
  }
  writeFileSync(registryFile, `${JSON.stringify(manifest, null, 2)}\n`);
  console.error(`server.json synced to ${version}`);

  // `npm version` commits the files it manages plus src/version.ts, but not
  // this one — so without an explicit stage the release commit ships a
  // manifest a version behind, pointing the registry at an npm version that
  // does not exist yet. Observed on the 0.2.2 release. The unit test cannot
  // catch it: it compares working-tree files, which are correctly in sync;
  // only the commit is wrong.
  const staged = spawnSync('git', ['add', registryFile], { cwd: root });
  if (staged.status !== 0) {
    // Not a git checkout (or git is absent) — the file is still written, which
    // is all a non-release run needs.
    console.error('server.json written but not staged (git unavailable)');
  }
}
