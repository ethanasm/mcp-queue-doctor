/**
 * Advertised in the MCP initialize handshake. Kept as a constant rather than
 * read from package.json at runtime so the published bundle has no reliance on
 * its own manifest being present or resolvable.
 *
 * Keep in step with the `version` field in package.json.
 */
export const SERVER_NAME = 'mcp-queue-doctor';
export const SERVER_VERSION = '0.0.1';
