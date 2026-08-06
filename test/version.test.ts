import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { SERVER_NAME, SERVER_VERSION } from '../src/version.js';

/**
 * SERVER_VERSION is compiled in rather than read from the manifest at runtime,
 * so the published bundle never depends on its own package.json. The tradeoff
 * is that the two can drift — a published package advertising the wrong
 * version over the MCP handshake is a confusing thing to debug. `npm version`
 * syncs them; this makes sure nothing silently un-syncs them.
 */
describe('version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    name: string;
    version: string;
  };

  it('matches the version in package.json', () => {
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  it('matches the package name', () => {
    expect(SERVER_NAME).toBe(pkg.name);
  });
});
