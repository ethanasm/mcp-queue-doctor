/**
 * Advertised in the MCP initialize handshake. Kept as a constant rather than
 * read from package.json at runtime so the published bundle has no reliance on
 * its own manifest being present or resolvable.
 *
 * Kept in step with package.json automatically: `npm version` runs
 * scripts/sync-version.mjs, and a unit test fails if the two ever diverge.
 */
export const SERVER_NAME = 'mcp-queue-doctor';
export const SERVER_VERSION = '0.2.1';
