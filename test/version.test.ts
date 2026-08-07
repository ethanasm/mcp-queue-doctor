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

/**
 * The MCP registry hosts metadata, not artifacts: its entry points at a
 * specific npm version. If server.json drifts ahead of what is published, the
 * registry sends clients to a version that does not exist — worse than a stale
 * entry, because it fails at install rather than merely being old.
 * `npm version` syncs it; this makes sure nothing un-syncs it.
 */
describe('registry manifest', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    name: string;
    version: string;
    mcpName?: string;
  };
  const manifest = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8')) as {
    name: string;
    description: string;
    version: string;
    packages: { registryType: string; identifier: string; version: string }[];
  };

  it('declares the same version as the package', () => {
    expect(manifest.version).toBe(pkg.version);
  });

  it('points at the npm version that will actually exist', () => {
    const npm = manifest.packages.find((p) => p.registryType === 'npm');
    expect(npm?.identifier).toBe(pkg.name);
    expect(npm?.version).toBe(pkg.version);
  });

  it('matches the mcpName the registry reads off npm to prove ownership', () => {
    // Ownership is checked against the *published* manifest, so these two
    // disagreeing means the registry publish is rejected.
    expect(pkg.mcpName).toBe(manifest.name);
  });

  /**
   * Constraints from the registry's own schema
   * (static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json),
   * asserted locally rather than by fetching it — a test that needs the
   * network fails for reasons that have nothing to do with the code.
   *
   * These exist because the first publish attempt was rejected with a 422 on
   * a 154-character description. That is a slow way to find a length limit:
   * the error arrives only after install, login, and a round trip to a
   * registry that is still in preview.
   */
  it('keeps the description inside the registry limit', () => {
    expect(manifest.description.length).toBeGreaterThan(0);
    expect(manifest.description.length).toBeLessThanOrEqual(100);
  });

  it('uses a name the registry will accept', () => {
    expect(manifest.name.length).toBeGreaterThanOrEqual(3);
    expect(manifest.name.length).toBeLessThanOrEqual(200);
    expect(manifest.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  });
});
