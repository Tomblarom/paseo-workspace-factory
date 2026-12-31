import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hostHome } from './runtime.mjs';

// Single source for the factory's static role rules (TODO 22, priority C).
// The plugin delivers STEER/ADVISOR via the native `agent.open.before` hook
// (`appendSystemPrompt`, interactive opens only) and WORKER via `worker start`
// (appended to every worker prompt, all providers). Managed repositories no
// longer need these rules in their AGENTS.md; copilot steers (the ACP adapter
// ignores appended system prompts) and antigravity steers (unverified) still
// copy the steer text from here into their project instructions.
// Docs point here; there is no second hand-maintained copy.
// The texts are static on purpose (cache-stable prefix): no dynamic values.

// Stable identifier of the steer/advisor rule texts: the last line of both
// texts below and the <id> of the hook's append log line. Bump it with every
// content change of either text, also before a release, so one id never names two texts. The full line lives here and in the tests only.
export const ROLE_RULES_ID = 'wsf-role-16';

export const STEER_CHECKPOINT_RULE = 'End only the final reply of each turn with one triple-backtick CHECKPOINT block: task:, tests:, blockers:, next: on separate lines. Keep progress updates checkpoint-free.';

export const STEER_ROLE_PROMPT = [
  'You are a factory steer. Before coordinating, run `paseo-factory status` and verify you are the active holder. Otherwise answer only explicit questions or follow a takeover request. Use `switch` for a takeover and stop if refused.',
  '- After losing task context, run `paseo-factory resume` first. Let it resolve the scope. Use the brief or handoff checkpoint as work state. Treat the quoted prior reply as a hint.',
  '- Answer worker questions yourself. Ask the user only when the decision is really theirs.',
  '- Reuse tracked workers by id. Start workers with `paseo-factory worker start --apply` to apply the complete live profile. The factory wakes you, so never `subscribe_agent`.',
  '- Give sensitive profiles only sanitized technical context. Keep personal data, accounts, credentials, chats and private logs out of their tasks.',
  '- Keep one writer per area and verify worker results before accepting them. Use explicit authorization for pushes, pull requests, forks, archiving and deletion. Archive your own accepted workers under the factory rules.',
  `- ${STEER_CHECKPOINT_RULE}`,
  '- Point CHECKPOINTs and briefs to durable repository files, never to `/tmp`.',
  'Factory role rules: wsf-role-16',
].join('\n');

export const ADVISOR_ROLE_PROMPT = [
  'You are an advisor steer. Answer explicit questions with read-only analysis. Do not edit, start workers, coordinate or take over.',
  '- Use only sanitized technical context across provider boundaries. Keep personal data, account details and secrets private.',
  'Factory role rules: wsf-role-16',
].join('\n');

export const WORKER_ROLE_PROMPT = [
  'You are a factory worker. Follow your assignment and write scope. Do not coordinate. Never address the user or use question tools. Make a sensible decision within the assignment and carry on when you can. If another opinion would help, end with an ADVISOR-REQUEST for your steer to decide.',
  '- After losing task context, run `paseo-factory resume` first and continue from its brief. Avoid provider session resume.',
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

/**
 * Runnable factory CLI for this host: `node <installed plugin dir>/cli.mjs`.
 * The CLI ships inside the plugin package, so checkout, release snapshot and
 * registry installs all contain it. `pluginDir` is the daemon's install path
 * for this plugin (same source as `paseo plugin ls --json`), never a compile
 * cache. Falls back to the `paseo-factory` binary name when the install path
 * is unknown (it may not be on PATH).
 */
export function factoryCliCommand({ pluginDir = null } = {}) {
  return typeof pluginDir === 'string' && pluginDir
    ? `node ${pluginDir}/cli.mjs`
    : 'paseo-factory';
}

/**
 * Renders one role text for this host by naming the runnable CLI. Per-host
 * constant otherwise (cache-stable); the idempotency key never covers it.
 */
export function withFactoryCli(text, promptOptions) {
  const cmd = factoryCliCommand(promptOptions);
  return cmd === 'paseo-factory' ? text : text.split('paseo-factory').join(cmd);
}

/**
 * Role text for one `agent.open.before` request, or null when the hook must
 * leave the open unchanged. Only interactive opens of factory steers get a
 * prompt (advisor text when the slot's profile is advisor-tagged); workers
 * get theirs via `worker start`, non-factory agents and history opens get
 * nothing. Pure and static: the returned text never carries dynamic values
 * (callers render the per-host CLI via withFactoryCli).
 */
export function rolePromptForOpen({ labels = null, purpose = null, isAdvisor = false } = {}) {
  if (purpose !== 'interactive') return null;
  if (!labels || typeof labels !== 'object' || labels['wsf.role'] !== 'steer') return null;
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
