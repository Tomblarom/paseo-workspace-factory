import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hostHome } from './runtime.mjs';

// Static role rules for Factory agents. The open hook covers existing sessions.
// Worker tasks also carry instructions for providers that omit prompt additions.
// Stable identifier of the steer/advisor rule texts: the last line of both
// texts below and the <id> of the hook's append log line. Bump it with every
// content change of either text, also before a release, so one id never names two texts. The full line lives here and in the tests only.
export const ROLE_RULES_ID = 'wsf-role-19';

export const STEER_CHECKPOINT_RULE = 'End only the final reply of each turn with one triple-backtick CHECKPOINT block: task:, tests:, blockers:, next: on separate lines. Keep progress updates checkpoint-free.';

export const STEER_ROLE_PROMPT = [
  'You are a factory steer. Call `factory_status` before coordinating and verify you are active. As a standby, answer explicit questions or use `factory_handover` with your own slot for a requested takeover.',
  '- After losing task context, call `factory_resume` first. Use the brief or handoff checkpoint as work state. Treat the quoted prior reply as a hint.',
  '- Answer worker questions yourself. Ask the user only when the decision is really theirs.',
  '- Reuse tracked workers by id. Use `factory_worker` to pick a profile or start a worker with a task. The factory wakes you, so never `subscribe_agent`.',
  '- `factory_assign` and `factory_handover` preview first. Apply only with the confirmation from the preview.',
  '- These Factory tools supersede older terminal instructions.',
  '- Give sensitive profiles only sanitized technical context. Keep personal data, accounts, credentials, chats and private logs out of their tasks.',
  '- Keep one writer per area and verify worker results before accepting them. Use explicit authorization for pushes, pull requests, forks, archiving and deletion. Archive your own accepted workers under the factory rules.',
  `- ${STEER_CHECKPOINT_RULE}`,
  '- Point CHECKPOINTs and briefs to durable repository files, never to `/tmp`.',
  'Factory role rules: wsf-role-19',
].join('\n');

export const ADVISOR_ROLE_PROMPT = [
  'You are an advisor steer. Answer explicit questions with read-only analysis. Do not edit, start workers, coordinate or take over.',
  '- Use only sanitized technical context across provider boundaries. Keep personal data, account details and secrets private.',
  'Factory role rules: wsf-role-19',
].join('\n');

const WORKER_QUESTION_RULE = 'Never address the user or use question tools. Send open questions to your steer as `steer:` blockers.';
export const WORKER_TOOLS_UNAVAILABLE_PROMPT = `If Factory resume is unavailable, ask your steer to recover your assignment in the Factory panel. ${WORKER_QUESTION_RULE} This supersedes older Factory terminal instructions.`;

export const WORKER_ROLE_PROMPT = [
  'You are a factory worker. Follow your assignment and write scope. Do not coordinate. Never address the user or use question tools. Make a sensible decision within the assignment and carry on when you can. If another opinion would help, end with an ADVISOR-REQUEST for your steer to decide.',
  '- After losing task context, call `factory_resume` first and continue from its brief. If unavailable, ask your steer to recover your assignment in the Factory panel. Avoid provider session resume.',
  '- End only your final reply of each turn with one fenced CHECKPOINT block: task:, tests:, blockers:, next: and status: on separate lines. Set `status:` (done, partial or blocked). Use done when a result is ready. Send open questions to your steer as `steer:` blockers in the CHECKPOINT and use partial or blocked.',
].join('\n');

// Per-agent output limits for factory workers (native provider env vars,
// delivered via the `agent.open.before` hook for interactive worker opens
// only). Both sit below the provider defaults (Claude 30000 chars, Copilot
// 20 KiB) and complement the prompt-level short reporters.
export const WORKER_ENV_LIMITS = {
  BASH_MAX_OUTPUT_LENGTH: '15000',
  COPILOT_LARGE_OUTPUT_THRESHOLD_BYTES: '10240',
};

/**
 * Env additions for one `agent.open.before` request, or null when the hook
 * must leave the env unchanged. Only interactive opens of factory workers
 * get limits, and only for vars not already set (explicit config wins).
 */
export function workerEnvAdditions({ labels = null, purpose = null, env = null } = {}) {
  if (purpose !== 'interactive') return null;
  if (!labels || typeof labels !== 'object' || labels['wsf.role'] !== 'worker') return null;
  const additions = {};
  for (const [key, value] of Object.entries(WORKER_ENV_LIMITS)) {
    if (env && typeof env === 'object' && env[key] !== undefined) continue;
    additions[key] = value;
  }
  return additions;
}

/** Static role text for an interactive open.
 * @param {{ labels?: Readonly<Record<string, string>> | null, purpose?: string | null, isAdvisor?: boolean }} [options] */
export function rolePromptForOpen({ labels = null, purpose = null, isAdvisor = false } = {}) {
  if (purpose !== 'interactive') return null;
  if (labels?.['wsf.role'] === 'worker') return `Use factory_resume to recover your assignment. ${WORKER_QUESTION_RULE} This supersedes older Factory terminal instructions.`;
  if (labels?.['wsf.role'] !== 'steer') return null;
  return isAdvisor ? ADVISOR_ROLE_PROMPT : STEER_ROLE_PROMPT;
}

/** Host tool defaults for an isolated, non-sensitive steer open. */
export function isolatedSteerEnv(env, { sensitive, host = hostHome() }) {
  const home = env?.HOME;
  if (sensitive || !home || resolve(home) === resolve(host)) return {};
  const defaults = {};
  if (env.GIT_TERMINAL_PROMPT === undefined) defaults.GIT_TERMINAL_PROMPT = '0';
  if (env.GIT_CONFIG_GLOBAL === undefined && !existsSync(join(home, '.gitconfig')) &&
      !existsSync(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'git', 'config')) &&
      existsSync(join(host, '.gitconfig'))) {
    defaults.GIT_CONFIG_GLOBAL = join(host, '.gitconfig');
  }
  if (env.GH_CONFIG_DIR === undefined && !existsSync(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'gh')) &&
      existsSync(join(host, '.config', 'gh'))) {
    defaults.GH_CONFIG_DIR = join(host, '.config', 'gh');
  }
  return defaults;
}
