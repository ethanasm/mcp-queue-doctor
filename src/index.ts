#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { ConfigError, loadConfig } from './config.js';
import { createReadOnlyDb } from './db/pool.js';
import { createLogger, serializeError } from './logger.js';
import { createLogProvider } from './logs/index.js';
import { createAdapter } from './queue/factory.js';
import { buildServer } from './server.js';
import { SERVER_NAME, SERVER_VERSION } from './version.js';
import { createWriteToolDeps, loadWriteConfig, type WriteConfig } from './write/index.js';

function main(): void {
  let config;
  let writeConfig: WriteConfig | null;
  try {
    config = loadConfig();
    writeConfig = loadWriteConfig(process.env, process.argv.slice(2), config);
  } catch (err) {
    if (err instanceof ConfigError) {
      // Startup config failures predate the logger, and they are the most
      // common way a user first meets this server. Print every problem at
      // once, in plain text, on stderr.
      process.stderr.write(`${SERVER_NAME} ${SERVER_VERSION} failed to start.\n${err.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const logger = createLogger(config.logLevel, { service: SERVER_NAME });
  const db = createReadOnlyDb(config);
  const adapter = createAdapter(db, config);
  const logProvider = createLogProvider(config, logger);
  // Write deps are built once per process, outside the per-connection factory:
  // one write pool and one confirmation store, whichever connection asks.
  const writer = writeConfig === null ? undefined : createWriteToolDeps(writeConfig, config, logger);

  // serveStdio owns the protocol-era decision: the opening message pins the
  // connection to the 2026-07-28 revision (per-request `_meta`, no handshake)
  // or to the 2025 family (`initialize`), and the factory builds the one server
  // that connection keeps. Hand-wiring `server.connect(new StdioServerTransport())`
  // would serve 2025 clients only.
  const stdio = serveStdio(({ era }) => buildServer({ adapter, config, logger, logProvider, era, writer }), {
    onerror: (err) =>
      logger.warn('MCP transport error', { event: 'server.transport_error', err: serializeError(err) }),
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down', { event: 'server.shutdown', signal });
    try {
      await stdio.close();
    } catch (err) {
      logger.warn('Error closing MCP server', {
        event: 'server.shutdown.failed',
        err: serializeError(err),
      });
    }
    try {
      await db.close();
      await writer?.db.close();
    } catch (err) {
      logger.warn('Error closing database pool', {
        event: 'server.shutdown.db_failed',
        err: serializeError(err),
      });
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // Note the destination: stderr. stdout belongs to the JSON-RPC stream.
  logger.info('Ready', {
    event: 'server.ready',
    version: SERVER_VERSION,
    schema: config.schema,
    backend: config.backend,
    adapter: adapter.name,
    logProvider: logProvider.name,
    // Which door we went through matters when reading a later failure: over
    // HTTP the timeout and row cap are the endpoint's, not ours.
    transport: config.httpSql === null ? 'postgres' : 'http',
    ...(config.httpSql === null ? {} : { endpoint: config.httpSql.url }),
    writes:
      writeConfig === null
        ? 'disabled'
        : { enabled: true, target: writeConfig.target, maxJobsPerCall: writeConfig.maxJobsPerCall },
  });
}

try {
  main();
} catch (err: unknown) {
  process.stderr.write(
    `${SERVER_NAME} crashed: ${JSON.stringify(serializeError(err), null, 2)}\n`,
  );
  process.exit(1);
}
