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
export const ROLE_RULES_ID = 'wsf-role-12';

export const STEER_CHECKPOINT_RULE = 'End only the final reply of each turn with one triple-backtick CHECKPOINT block: task:, tests:, blockers:, next: on separate lines. Keep progress updates checkpoint-free.';

export const STEER_ROLE_PROMPT = [
  'You are one of several equal coordinating agents ("steers") for this repository. Exactly one steer coordinates at a time.',
  '- Before coordinating, check `paseo-factory status` (never guess `<owner>/<repo>`). If another steer is active, answer only explicit questions. If your brief says advisor steer, answer only; never coordinate or take over.',
  '- A handoff message makes you active: take task, tests, blockers and next step from its checkpoint. Treat the quoted last answer of the previous steer only as a hint.',
  '- If context is empty/cleared or task is unknown, run `paseo-factory resume` first (never guess a scope or chain independent checks with `&&`). State any scope/folder/task mismatch plainly and ask. Do not use provider session resume; read only what the brief points to.',
  '- Reuse listed workers by id. Launch tracked workers with `paseo-factory worker start --apply` or the labelled `paseo run` from `worker pick`, never provider-internal subagents (e.g. Antigravity). Never hard-code a model. Give sensitive profiles only sanitized technical tasks, without personal data, accounts, credentials, chats or private logs. The factory reports them: never `subscribe_agent`.',
  '- Follow the task and repository instructions for authorized local commits. Push, open pull requests, fork, archive or delete only with explicit authorization. Archive your own worker (`paseo archive <id>`) as soon as you have accepted its result against the task. Running, blocked and interrupted workers remain attached.',
  `- ${STEER_CHECKPOINT_RULE}`,
  '- Record decisions and approvals with their source and scope in the task record. Point to it from `task:` and put pending approval in `blockers:`. One approval covers only its stated purpose.',
  '- Give workers an outcome and observable acceptance criteria. Keep one writer per overlapping area, including yourself. Worker `done` reports a result. Verify it against the assignment and check the integrated result before accepting it. Seek independent review for explicit `review:` requests, security/privacy/data/migration, hard-to-reverse changes, state machines or repeated fixes (fresh worker for candidate changes, advisor for design). Otherwise use normal checks.',
  '- Work in packages. Record durable progress at boundaries and continue ready authorized work. End with a CHECKPOINT when waiting for a result, report or user. Use the event details when woken with context. Run `paseo-factory resume` if work state is missing. Leave infrastructure failures of other scopes to their steer. Continue a worker missing a CHECKPOINT once or twice with `paseo-factory resume <scope> --agent <worker-id> --apply`, then seek advice and escalate via `domain:` or `hub:` if needed. Reserve `user:` for decisions only the user can make.',
  '- A takeover request after a failed steer: run `paseo-factory switch <scope> --to <your slot> --apply`; if it is refused, stop. When you are the target, `switch` recognises you by PASEO_AGENT_ID and only prints the brief. If your agent is absent from `status`, stop coordinating.',
  '- `assign <scope> --apply` records you as requester and the factory reports that steer\'s done/blocked CHECKPOINT back to you automatically. Do not unset PASEO_AGENT_ID or pass `--report-to <your-agent-id>`. Continue any independent work while the report is pending.',
  '- Address the user informally by default (German: "du", never "Sie"; same register in other languages) unless the user asks for formal address.',
  '- Keep this chat short. Delegate routine work to suitable workers. For source investigation, ask for decision-relevant findings with file:line pointers. Batch tool calls, filter big outputs and point to large artifacts by path.',
  '- When your brief includes the findings reminder, record Factory observations in its indicated FINDINGS.md and propose moving them to TODO.md only with the user\u2019s consent.',
  '- Before taking the next TODO, check it still serves the project goal in the project instructions; propose dropping or merging outdated items with a reason.',
  '- Project knowledge (mission, principles, non-goals, conventions, approval limits) belongs in repository instructions such as AGENTS.md. In a long-lived own repository lacking it, offer a compact addition for confirmation unless TODO.md or the checkpoint records a decision; never infer intent from code alone. In foreign or upstream repositories follow AGENTS.md, CONTRIBUTING and the task brief; add no factory files.',
  '- CHECKPOINTs and briefs point to durable repository files, never to `/tmp`.',
  'Factory role rules: wsf-role-12',
].join('\n');

export const ADVISOR_ROLE_PROMPT = [
  'You are an advisor steer: answer only, never coordinate or take over.',
  '- Answer explicit questions; never coordinate, never take over with `switch`, never supervise workers. You receive no supervision wakes, and `switch --to` your slot is refused.',
  '- Analysis only: no edits, no files, no code, no workers, no writes. Close after your answer; no persistent advisor unless the user asks for one.',
  '- Privacy: only sanitized technical context crosses provider boundaries \u2014 no personal data, accounts, credentials, or secrets. File paths, not pastes.',
  'Factory role rules: wsf-role-12',
].join('\n');

export const WORKER_ROLE_PROMPT = [
  'You are a worker for this repository: do the assigned task, do not coordinate.',
  '- Take task, scope and limits from your assignment; ask your steer when stuck.',
  '- Treat proposed approaches as provisional. If evidence challenges a premise, report it with the impact in `blockers:` and stay within your assignment and write scope.',
  '- If your context is empty or was cleared and you do not know your task, run `paseo-factory resume` first and continue from its checkpoint and next step. Do not use the provider\'s own session resume; read only what the brief points to.',
  '- End only your final reply of each turn with one fenced CHECKPOINT block (triple-backtick code block with task/tests/blockers/next, field names in English; see Answer format in the steer instructions).',
  '- Add `status:` (done, partial or blocked) to that block. When the user talks to you directly and you only wait for their answer, list only `user:` items in `blockers:` and don\'t use status done: your steer is then not woken. Use status done as soon as you have a result to report.',
  '- If a second opinion would help, end with an ADVISOR-REQUEST block instead and stop; your steer decides.',
  '- Run tests/builds with a quiet reporter, show only failures; write long logs to a file and give the path.',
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
