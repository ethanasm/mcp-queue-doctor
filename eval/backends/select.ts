import type { Backend } from '../agent.js';
import { apiBackend, apiIsUsable } from './api.js';
import { claudeBin, claudeCodeBackend } from './claude-code.js';

/**
 * `auto` uses the API when a key is set and answers a tiny request, and
 * Claude Code otherwise, so a set but unfunded key falls back cleanly.
 */
export async function chooseBackend(requested: string): Promise<Backend> {
  if (requested === 'api') return apiBackend();
  if (requested === 'claude-code') return claudeCodeBackend();
  if (requested !== 'auto') throw new Error(`unknown backend: ${requested}`);

  const api = await apiIsUsable();
  if (api.ok) {
    console.log('Backend: Claude API (ANTHROPIC_API_KEY answers).');
    return apiBackend();
  }
  console.log(`Backend: Claude Code headless (${claudeBin()} -p). API not used: ${api.reason}`);
  return claudeCodeBackend();
}
