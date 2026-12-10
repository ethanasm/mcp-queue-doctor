import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ServerLaunch } from './mcp.js';
import type { Severity } from './types.js';

const here = dirname(fileURLToPath(import.meta.url));

export type AnalystBackend = 'api' | 'claude-code';

export interface AgentConfig {
  readonly server: ServerLaunch;
  /** The same server without write access: what the Claude Code analyst is given. */
  readonly readServer: ServerLaunch;
  readonly analyst: AnalystBackend;
  readonly claudeBin: string;
  readonly writesEnabled: boolean;
  readonly stateDir: string;
  readonly model: string;
  readonly effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  readonly maxTurns: number;
  readonly minSeverity: Severity;
  readonly cooldownHours: number;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const SEVERITIES = ['info', 'warning', 'critical'] as const;
const ANALYSTS = ['api', 'claude-code'] as const;

/**
 * The agent configures mcp-queue-doctor the same way any MCP client does:
 * through the server's own environment variables. Write access is whatever
 * the server is given. With no QUEUE_DOCTOR_WRITE_DATABASE_URL the server
 * starts read-only and the agent can still diagnose and propose, but nothing
 * it proposes can be previewed or executed.
 */
export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const problems: string[] = [];
  const pick = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === '') return fallback;
    if ((allowed as readonly string[]).includes(raw)) return raw as T;
    problems.push(`${name} must be one of ${allowed.join('|')} (got ${raw})`);
    return fallback;
  };
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer between ${min} and ${max} (got ${raw})`);
      return fallback;
    }
    return value;
  };

  if ((env['QUEUE_DOCTOR_DATABASE_URL'] ?? env['DATABASE_URL'] ?? '') === '' && !env['QUEUE_DOCTOR_HTTP_SQL_URL']) {
    problems.push('QUEUE_DOCTOR_DATABASE_URL is required: the database the queue lives in.');
  }

  const serverEntry = env['TRIAGE_SERVER_ENTRY'] ?? resolve(here, '../../dist/index.js');
  if (!existsSync(serverEntry)) {
    problems.push(`mcp-queue-doctor is not built at ${serverEntry}. Run "npm run build" in the repo root.`);
  }

  const writesEnabled = (env['QUEUE_DOCTOR_WRITE_DATABASE_URL'] ?? '') !== '';
  const serverEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && (key.startsWith('QUEUE_DOCTOR_') || key === 'PATH' || key === 'HOME')) {
      serverEnv[key] = value;
    }
  }
  serverEnv['QUEUE_DOCTOR_LOG_LEVEL'] ??= 'warn';

  const readEnv = { ...serverEnv };
  delete readEnv['QUEUE_DOCTOR_WRITE_DATABASE_URL'];
  delete readEnv['QUEUE_DOCTOR_ALLOW_WRITES'];

  const config: AgentConfig = {
    server: {
      command: process.execPath,
      args: writesEnabled ? [serverEntry, '--allow-writes'] : [serverEntry],
      env: serverEnv,
    },
    readServer: { command: process.execPath, args: [serverEntry], env: readEnv },
    analyst: pick('TRIAGE_ANALYST', ANALYSTS, 'api'),
    claudeBin: env['TRIAGE_CLAUDE_BIN']?.trim() || 'claude',
    writesEnabled,
    stateDir: resolve(env['TRIAGE_STATE_DIR'] ?? '.triage'),
    model: env['TRIAGE_MODEL']?.trim() || 'claude-opus-5-5',
    effort: pick('TRIAGE_EFFORT', EFFORTS, 'medium'),
    maxTurns: int('TRIAGE_MAX_TURNS', 8, 1, 30),
    minSeverity: pick('TRIAGE_MIN_SEVERITY', SEVERITIES, 'warning'),
    cooldownHours: int('TRIAGE_COOLDOWN_HOURS', 6, 0, 24 * 30),
  };

  if (problems.length > 0) throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  return config;
}
