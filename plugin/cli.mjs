#!/usr/bin/env node
// Paseo Workspace Factory — thin RPC client of the running Paseo plugin.
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { connectPluginRpc } from './server/core/paseo.mjs';
import { formatArchiveSuggestions } from './server/core/scopes-view.mjs';
import { FACTORY_PLUGIN_ID } from './server/core/findings.mjs';
import { formatCheckpointBlock } from './shared/checkpoint-block.mjs';

const USAGE = `Usage: paseo-factory <command> [options]
  plan [scope] --adopt <slot>=<agent-id> --detach [--source-checkpoint <scope>] [--json]
  status [scope] [--json]
  status --domain [<domain>] [--json]   domain and its child scopes
  scopes [--json]                       overview of all scopes
  resume [scope] [--agent <id>] [--json]   cold-start brief: task, next step, git, workers
  resume [scope] --agent <worker> --apply [--json]   continue an interrupted or partial worker via the plugin
  checkpoint [scope] --task <text> [--test <text>]... [--blocker <text>]... [--next <text>]
  checkpoint [scope] --from-agent <steer-id> [--next <text>]   take the CHECKPOINT block of its last answer
  switch [scope] (--to <slot> | --to-agent <id>) [--apply] [--no-send] [--wait] [--notify-previous] [--language en|de]
  assign <scope> --task <text> [--to <active slot>] [--test <text>]... [--blocker <text>]... [--next <text>] [--report-to <agent-id>] [--expect-epoch <n>] [--apply] [--no-send] [--json]   (report-to defaults to the calling agent)
  assign --confirm <hash> [--json]   apply the saved assignment
  workers [scope] [--prune] [--apply] [--json]   print the worker register (task, state, resumes); --prune removes entries whose agent is gone
  worker pick [scope] [--profile <name|id>] [--failed <profile> --reason <text>] [--json]   chosen worker profile plus paseo run flags
  worker start [scope] --task <text> [--profile <name|id>|--model <provider/model>] [--thinking <level>] [--mode <id>] [--title <title>] [--apply] [--json]   start a worker from the active steer
  worker list [scope] [--json]         worker priority with availability; → marks what worker pick returns
  steer add [scope] --slot <slot> [--model <provider/model>|--profile <name|id>] [--thinking <level>] [--mode <id>] [--apply] [--json]
  help

Requires the running workspace-factory Paseo plugin. Setup and management commands not listed here live in /factory in the Paseo composer.`;


const BOOL = { type: 'boolean' };
const STR = { type: 'string' };
const OPTIONS = {
  json: BOOL, help: { type: 'boolean', short: 'h' }, to: STR, apply: BOOL, 'no-send': BOOL,
  'to-agent': STR, wait: BOOL, 'notify-previous': BOOL, language: STR, task: STR,
  test: { type: 'string', multiple: true }, blocker: { type: 'string', multiple: true }, next: STR,
  'from-agent': STR, 'from-steer': STR, 'report-to': STR, 'expect-epoch': STR,
  adopt: { type: 'string', multiple: true }, detach: BOOL, 'source-checkpoint': STR,
  agent: STR, prune: BOOL, title: STR, failed: STR, reason: STR, confirm: STR,
  domain: BOOL, slot: STR, spec: STR, profile: STR, model: STR, thinking: STR, mode: STR,
};

function omit(obj, keys) {
  const copy = { ...obj };
  for (const k of keys) delete copy[k];
  return copy;
}

function need(res, method, field = 'text') {
  if (res?.[field] === undefined) {
    throw new Error(`Workspace Factory plugin (workspace-factory) is older than this CLI (missing ${method} ${field}); reload it with \`paseo plugin reload workspace-factory\`.`);
  }
  return res[field];
}

function noteAlias(res, scopeArg, err) {
  const scope = res?.scopeInfo ?? (res?.scope && typeof res.scope === 'object' ? res.scope : null);
  if (scopeArg && res?.deprecatedAlias && scope?.id) {
    err(`Note: ${JSON.stringify(scopeArg)} is a legacy alias for scope ${JSON.stringify(scope.id)} (${scope.kind}); prefer the scope id.`);
  }
}

function formatPluginRpcError(error, method) {
  const msg = error instanceof Error ? error.message : String(error);
  if (/Plugin is not available|Plugin service is unavailable/i.test(msg)) {
    return new Error('Workspace Factory plugin (workspace-factory) is not running; enable or install it in Paseo Settings -> Plugins (or run `paseo plugin ls workspace-factory`).');
  }
  if (/does not contribute RPC/i.test(msg)) {
    return new Error(`Workspace Factory plugin (workspace-factory) is older than this CLI (missing ${method}); reload it with \`paseo plugin reload workspace-factory\`.`);
  }
  return error instanceof Error ? error : new Error(msg);
}

async function openRpc(connectRpc) {
  let rpc;
  try {
    rpc = await connectRpc();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Workspace Factory plugin is not reachable (${msg}); check the daemon connection and that workspace-factory is running (\`paseo plugin ls workspace-factory\`).`);
  }
  return {
    async call(method, input) {
      try {
        return await rpc.invokePluginRpc(FACTORY_PLUGIN_ID, method, input);
      } catch (error) {
        throw formatPluginRpcError(error, method);
      }
    },
    close: () => rpc?.close?.().catch(() => {}),
  };
}

function targetInput(scope, env) {
  if (scope) return { repo: scope };
  if (env.PASEO_WORKSPACE_ID) return { workspaceId: env.PASEO_WORKSPACE_ID };
  return {};
}

function oneScope(command, args) {
  if (args.length > 1) throw new Error(`${command} takes at most one scope, got ${args.length}`);
  return args[0] ?? null;
}

function formatScopes(rows) {
  if (!rows.length) return 'No scopes.';
  const sorted = [...rows].sort((a, b) => String(a.domain ?? a.id).localeCompare(String(b.domain ?? b.id)) ||
    Number(Boolean(a.domain)) - Number(Boolean(b.domain)) || a.id.localeCompare(b.id));
  return sorted.map((row) => `${row.id} (${row.kind}${row.domain ? ` · domain ${row.domain}` : ''}) · ${row.active ? `Steer ${row.active.slot} (${row.active.id})` : 'no active steer'} · epoch ${row.epoch ?? '-'} · ${row.openWorkers ?? 0} open workers${row.archiveSuggestions?.length ? ` · ${formatArchiveSuggestions(row.archiveSuggestions.length)}` : ''}`).join('\n');
}

export async function runCli(argv = process.argv.slice(2), { connectRpc = connectPluginRpc, env = process.env,
  cwd = process.cwd(), out = console.log, err = console.error,
  setExitCode = (code) => { process.exitCode = code; } } = {}) {
  if (argv[0] === 'plan' && !argv.includes('--detach')) {
    throw new Error('Use /factory plan in the Paseo composer, or pass --adopt and --detach for a CLI takeover.');
  }
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  const [command, ...args] = positionals;
  if (!command || command === 'help' || values.help) return out(USAGE);
  const creation = ['steer add', 'worker start'].includes(`${command} ${args[0] ?? ''}`);
  if (!creation && ['model', 'thinking', 'mode'].some((key) => values[key] !== undefined)) {
    throw new Error('--model, --thinking and --mode require steer add or worker start');
  }
  const routeOptions = {
    ...(values.thinking !== undefined ? { thinking: values.thinking } : {}),
    ...(values.mode !== undefined ? { mode: values.mode } : {}),
  };
  if (values.model !== undefined && !/^\s*[^/\s]+\/\S/.test(values.model)) throw new Error('--model needs provider/model');
  if (values.prune && command !== 'workers') throw new Error('--prune is only accepted with workers');
  if (values.confirm !== undefined && command !== 'assign') throw new Error('--confirm is only accepted with assign');
  if (values.domain && command !== 'status') throw new Error('--domain is only accepted with status');
  if (values.profile !== undefined && !values.profile.trim()) throw new Error('--profile needs a non-empty name');

  if (command === 'scopes' || (command === 'status' && values.domain)) {
    const domain = command === 'status' ? oneScope('status --domain', args) : null;
    if (command === 'scopes' && args.length) throw new Error('scopes takes no arguments');
    const client = await openRpc(connectRpc);
    try {
      const res = await client.call('factory.scopes', {});
      if (!Array.isArray(res.rows)) throw new Error('factory.scopes returned no scope rows');
      let rows = res.rows;
      if (command === 'status') {
        const selected = domain ?? rows.find((row) => row.workspaceId === env.PASEO_WORKSPACE_ID)?.id;
        if (!selected) throw new Error('status --domain needs a domain or a Factory workspace');
        if (!rows.some((row) => row.id.toLowerCase() === selected.toLowerCase())) throw new Error(`Unknown domain ${JSON.stringify(selected)}`);
        rows = rows.filter((row) => row.id.toLowerCase() === selected.toLowerCase() || row.domain?.toLowerCase() === selected.toLowerCase());
      }
      return out(values.json ? JSON.stringify({ rows }, null, 2) : formatScopes(rows));
    } finally {
      await client.close();
    }
  }

  if (command === 'steer') {
    const [sub, ...rest] = args;
    if (sub !== 'add') throw new Error('Use `paseo-factory steer add` or /factory for other steer commands');
    const scope = oneScope('steer add', rest);
    if (!values.slot) throw new Error('steer add needs --slot <slot>');
    if (values.spec !== undefined && !values.spec.trim()) throw new Error('--spec needs a non-empty value');
    if ([values.spec, values.model, values.profile].filter(Boolean).length > 1) throw new Error('Use either --model, --spec or --profile');
    const spec = values.model ?? values.spec;
    const input = { ...targetInput(scope, env), slot: values.slot, projectMode: true, ...routeOptions,
      ...(spec ? { spec } : {}), ...(values.profile ? { profile: values.profile } : {}) };
    const client = await openRpc(connectRpc);
    try {
      const preview = await client.call('factory.steer.add.preview', input);
      if (!values.apply) return out(values.json ? JSON.stringify(omit(preview, ['text', 'values']), null, 2) : need(preview, 'factory.steer.add.preview'));
      if (!preview.fingerprint) throw new Error('Steer creation preview cannot be applied; review its warnings');
      const selected = preview.profileId && (values.profile || (spec && !spec.includes('/')))
        ? { ...input, spec: undefined, profile: `id:${preview.profileId}` } : input;
      const result = await client.call('factory.steer.add', { ...selected, fingerprint: preview.fingerprint, revision: preview.revision, creationId: preview.creationId });
      return out(values.json ? JSON.stringify(omit(result, ['text']), null, 2) : need(result, 'factory.steer.add'));
    } finally {
      await client.close();
    }
  }

  if (command === 'worker') {
    const [sub, ...rest] = args;
    if (!['pick', 'list', 'start'].includes(sub)) {
      throw new Error(`Unknown worker command ${sub ?? '(none)'}; use \`paseo-factory worker pick|list|start\`, or \`/factory worker\` in the Paseo composer.`);
    }
    if (rest.length > 1) throw new Error(`worker ${sub} takes at most one scope`);
    if (sub !== 'pick' && values.failed !== undefined) throw new Error('--failed is only accepted with worker pick');
    if (sub === 'list' && values.profile !== undefined) throw new Error('--profile is accepted with worker pick and worker start');
    if (values.failed !== undefined && !values.reason) throw new Error('worker pick --failed needs --reason <text>');
    if (values.reason !== undefined && values.failed === undefined) throw new Error('worker pick --reason needs --failed <profile>');
    if (sub === 'start') {
      if (values.model && values.profile) throw new Error('Use either --model or --profile');
      if (!values.task?.trim()) throw new Error('worker start needs --task <text>');
      if (!env.PASEO_AGENT_ID) throw new Error('Run worker start from the active steer');
    }
    const client = await openRpc(connectRpc);
    try {
      const base = {
        ...targetInput(rest[0] ?? null, env),
        ...(env.PASEO_AGENT_ID ? { agentId: env.PASEO_AGENT_ID } : {}),
        ...(cwd ? { cwd } : {}),
      };
      const res = sub === 'pick'
        ? await client.call('factory.worker.pick', { ...base, ...(values.profile ? { profile: values.profile } : {}), ...(values.failed !== undefined ? { failed: values.failed, reason: values.reason } : {}) })
        : sub === 'list'
          ? await client.call('factory.worker.list', base)
          : await client.call('factory.worker.start', {
            ...base, callerId: env.PASEO_AGENT_ID, task: values.task, projectMode: true, ...routeOptions,
            ...(values.model ? { spec: values.model } : {}),
            ...(values.profile ? { profile: values.profile } : {}),
            ...(values.title ? { title: values.title } : {}), ...(values.apply ? { apply: true } : {}),
          });
      return out(values.json ? JSON.stringify(omit(res, ['text']), null, 2) : need(res, `factory.worker.${sub}`));
    } finally {
      await client.close();
    }
  }

  if (command === 'plan') {
    const scope = oneScope(command, args);
    if (!values.detach || !values.adopt?.length ||
        Object.keys(values).some((option) => !['adopt', 'detach', 'source-checkpoint', 'json'].includes(option))) {
      throw new Error('Use plan [scope] --adopt <slot>=<agent-id> --detach [--source-checkpoint <scope>], or /factory plan for other enrollment options.');
    }
    const adopt = {};
    for (const pair of values.adopt) {
      const match = pair.match(/^([A-Z])=([^=\s]+)$/i);
      if (!match || adopt[match[1].toUpperCase()]) throw new Error('Each --adopt must name a distinct slot A-Z and an agent id');
      adopt[match[1].toUpperCase()] = match[2];
    }
    const client = await openRpc(connectRpc);
    try {
      const result = await client.call('factory.plan', {
        ...(scope ? { repos: [scope] } : targetInput(null, env)),
        adopt, detach: true, ...(values['source-checkpoint'] ? { sourceCheckpoint: values['source-checkpoint'] } : {}),
      });
      if (values.json) return out(JSON.stringify(result, null, 2));
      for (const plan of result.plans ?? []) {
        out(`${plan.repo} · ${plan.status}`);
        for (const op of plan.ops ?? []) out(`- ${op.summary}`);
        for (const conflict of plan.conflicts ?? []) out(`! ${conflict.reason}`);
        for (const note of plan.notes ?? []) out(note);
      }
      return out(`Plan ${result.hash}. Apply in Paseo with /factory apply ${result.hash}`);
    } finally {
      await client.close();
    }
  }

  if (!['status', 'resume', 'checkpoint', 'workers', 'switch', 'assign'].includes(command)) {
    throw new Error(`Unknown command "${command}"; use \`/factory\` in the Paseo composer for management commands or \`paseo-factory --help\` for CLI commands.`);
  }

  const scope = oneScope(command, args);
  const agentId = env.PASEO_AGENT_ID ?? null;
  const base = targetInput(scope, env);

  if (command === 'switch') {
    if (Boolean(values.to) === Boolean(values['to-agent'])) throw new Error('switch needs exactly one of --to <slot> or --to-agent <id>');
    if (values.language && !['en', 'de'].includes(values.language)) throw new Error('--language must be en or de');
  } else if (command === 'checkpoint') {
    if (values['from-agent'] && values.task) throw new Error('use either --task or --from-agent');
    if (!values.task && !values['from-agent'] && !values['from-steer']) throw new Error('checkpoint needs --task or --from-agent');
  } else if (command === 'assign') {
    if (values.confirm !== undefined) {
      if (scope || Object.keys(values).some((option) => !['confirm', 'json'].includes(option))) {
        throw new Error('assign --confirm uses the saved scope and options; pass only the preview hash and optional --json');
      }
      if (!/^[0-9a-f]{16}$/.test(values.confirm)) throw new Error('--confirm needs the 16-character assignment preview hash');
    } else if (!values.task) {
      throw new Error('assign needs --task <text> or --confirm <hash>');
    } else if (values.to !== undefined && !/^[A-Z]$/i.test(values.to)) {
      throw new Error('assign --to needs the expected active steer slot A–Z');
    } else if (values['expect-epoch'] !== undefined && !Number.isInteger(Number.parseInt(values['expect-epoch'], 10))) {
      throw new Error('--expect-epoch needs an integer epoch from the preview');
    }
  }

  const client = await openRpc(connectRpc);
  try {
    if (command === 'status') {
      const res = await client.call('factory.status', { ...base, ...(!scope && agentId ? { agentId } : {}) });
      noteAlias(res, scope, err);
      return out(values.json ? JSON.stringify(omit(res, ['scope', 'deprecatedAlias', 'text']), null, 2) : need(res, 'factory.status'));
    }
    if (command === 'workers') {
      const res = await client.call('factory.workers', {
        ...base, ...(!scope && agentId ? { agentId } : {}),
        ...(values.prune ? { prune: true } : {}), ...(values.apply ? { apply: true } : {}),
      });
      noteAlias(res, scope, err);
      if (values.json) {
        const payload = values.prune
          ? (values.apply ? { scope: res.scope, epoch: res.epoch, removed: res.removed, applied: true } : { scope: res.scope, epoch: res.epoch, stale: res.stale, applied: false })
          : { scope: res.scope, epoch: res.epoch, workers: res.workers };
        return out(JSON.stringify(payload, null, 2));
      }
      return out(need(res, 'factory.workers'));
    }
    if (command === 'resume') {
      const targetAgent = values.agent ?? agentId ?? null;
      if (values.apply) {
        const status = await client.call('factory.status', { ...base, ...(!scope && targetAgent ? { agentId: targetAgent } : {}) });
        noteAlias(status, scope, err);
        if (!values.agent || !(status.workers ?? []).some((w) => w.id === values.agent)) {
          throw new Error('resume --apply needs --agent <worker id> from the scope');
        }
        const applied = await client.call('factory.resume.apply', { workspaceId: status.workspace.id, agentId: values.agent });
        out(values.json ? JSON.stringify(applied, null, 2) : need(applied, 'factory.resume.apply', 'detail'));
        if (applied.status === 'blocked') setExitCode(1);
        return;
      }
      const res = await client.call('factory.resume', { ...base, ...(cwd ? { cwd } : {}), ...(targetAgent ? { agentId: targetAgent } : {}),
        ...(agentId && agentId !== targetAgent ? { callerId: agentId } : {}) });
      noteAlias(res, scope, err);
      if (values.json) {
        return out(JSON.stringify({
          scope: res.scope, kind: res.kind ?? null, epoch: res.epoch ?? null, agentId: res.agentId ?? null, brief: res.brief,
          openWorkers: res.openWorkers ?? [], interrupted: res.interrupted ?? null,
          ...(res.restartInterrupted?.length ? { restartInterrupted: res.restartInterrupted } : {}),
        }, null, 2));
      }
      return out(need(res, 'factory.resume', 'brief'));
    }
    if (command === 'checkpoint') {
      const payload = {
        ...base,
        ...(values.task ? { task: values.task } : {}),
        ...(values['from-agent'] ? { fromAgent: values['from-agent'] } : {}),
        ...(values['from-steer'] ? { fromSteer: values['from-steer'] } : {}),
        tests: values.test ?? [],
        blockers: values.blocker ?? [],
        ...(values.next ? { next: values.next } : {}),
      };
      const preview = await client.call('factory.checkpoint.preview', payload);
      noteAlias(preview, scope, err);
      const written = await client.call('factory.checkpoint', { ...payload, fingerprint: preview.fingerprint, ...(agentId ? { callerId: agentId } : {}) });
      return out(JSON.stringify(need(written, 'factory.checkpoint', 'checkpoint'), null, 2));
    }
    if (command === 'switch') {
      const common = { ...base, ...(cwd ? { cwd } : {}), ...(values['to-agent'] ? { toAgentId: values['to-agent'] } : { to: values.to }), ...(agentId ? { callerId: agentId } : {}), ...(values.language ? { language: values.language } : {}) };
      const preview = await client.call('factory.switch.preview', common);
      noteAlias(preview, scope, err);
      let result = preview;
      if (values.apply) {
        try {
          result = await client.call('factory.switch', {
            ...common, fingerprint: preview.fingerprint, deliver: values['no-send'] ? 'none' : 'send',
            notifyPrevious: Boolean(values['notify-previous']), ...(values.wait ? { wait: true } : {}),
          });
        } catch (error) {
          if (error.code !== 'DAEMON_REQUEST_TIMEOUT' && !/timed out|timeout waiting/i.test(error.message)) throw error;
          const status = await client.call('factory.status', { workspaceId: preview.workspaceId }).catch(() => null);
          const state = status?.workspace?.id === preview.workspaceId && preview.workspaceId ? status.state : null;
          if (preview.toId && state && state.epoch === preview.epoch && state.activeSteer === preview.to && state.activeAgentId === preview.toId) {
            const confirmation = `Switched: Steer ${preview.from} → ${preview.to} (epoch ${state.epoch}) · confirmed after RPC timeout`;
            if (agentId === preview.toId) {
              const checkpoint = status.checkpoint;
              const current = checkpoint?.task && !checkpoint.adoptedFrom &&
                (checkpoint.epoch === state.epoch || checkpoint.epoch === state.epoch - 1);
              return out(current ? `${confirmation}\n---\n${formatCheckpointBlock(checkpoint)}` : confirmation);
            }
            return out(confirmation + (values['no-send'] ? '' : ' · brief delivery unconfirmed'));
          }
          const queued = state?.queuedSwitch;
          if (queued && preview.requestingTurn && state.epoch === preview.epoch - 1 &&
              queued.to === preview.to && queued.toId === preview.toId && queued.fromId === preview.fromId &&
              queued.turnId === preview.requestingTurn) {
            return out(`Handoff to Steer ${preview.to} queued, waiting for ${queued.waitingFor ?? 'the final CHECKPOINT'}.`);
          }
          throw new Error(`Switch RPC timed out and the handoff could not be verified. Check status before trying again. (${error.message})`, { cause: error });
        }
      }
      need(result, 'factory.switch', 'packet');
      if (result.queued) {
        return out(`Handoff to Steer ${result.to} queued, waiting for the final CHECKPOINT. Factory switches after recording it and observing the steer idle.`);
      }
      if (!values.apply && preview.requestingTurn) {
        return out(`Dry-run: Steer ${result.from} → ${result.to}. Applying queues the handoff for the end of this turn.`);
      }
      out(`${result.applied ? 'Switched' : 'Dry-run'}: Steer ${result.from} → ${result.to} (epoch ${result.epoch}) · handoff ${result.packetChars} characters, built without a model call${result.checkpoint ? '' : ' · NO task checkpoint'}${result.delivered ? ' · delivered' : ''}${result.deliveryPending ? ' · brief queued pending context renewal' : ''}${result.previousNotified ? ' · previous steer notified' : ''}${result.previousNoticeDetail ? ` · previous steer: ${result.previousNoticeDetail}` : ''}${result.deliveryError ? ` · delivery failed: ${result.deliveryError}` : ''}${result.renameError ? ` · title rename failed: ${result.renameError}` : ''}\n---\n${result.packet}`);
      if (result.reply !== null && result.reply !== undefined) out(`--- reply of Steer ${result.to}\n${result.reply ?? '(no answer text)'}`);
      return;
    }
    const caller = agentId ? { callerId: agentId } : {};
    let result;
    if (values.confirm !== undefined) {
      result = await client.call('factory.assign.confirm', { hash: values.confirm, ...caller });
    } else {
      const expectEpoch = values['expect-epoch'] !== undefined ? Number.parseInt(values['expect-epoch'], 10) : undefined;
      const send = !values['no-send'];
      const assignInput = {
        ...base, ...(cwd ? { cwd } : {}), task: values.task, tests: values.test ?? [], blockers: values.blocker ?? [],
        ...(values.to ? { to: values.to.toUpperCase() } : {}),
        ...(values.next ? { next: values.next } : {}), ...(values['report-to'] ? { reportTo: values['report-to'] } : {}),
        ...caller, ...(expectEpoch !== undefined ? { expectEpoch } : {}),
      };
      const preview = await client.call('factory.assign.preview', values.apply ? assignInput : { ...assignInput, save: { send } });
      noteAlias(preview, scope, err);
      if (values.apply) {
        const announce = values.json ? err : out;
        announce(`Assigning to Steer ${preview.slot} (${preview.steerId}) in ${preview.scope}.`);
      }
      result = values.apply
        ? await client.call('factory.assign', { ...assignInput, fingerprint: preview.fingerprint, send })
        : preview;
      if (!values.apply) need(preview, 'factory.assign.preview', 'confirmationHash');
    }
    if (!values.json) need(result, 'factory.assign', 'packet');
    if (values.json) return out(JSON.stringify(omit(result, ['fingerprint', 'deprecatedAlias', 'scopeInfo']), null, 2));
    out(`${result.applied ? 'Assigned' : 'Dry-run'}: ${result.scope} epoch ${result.epoch} · Steer ${result.slot} ${result.steerId}${result.domain ? ` · domain ${result.domain}` : ''}${(result.domainChildren ?? []).length ? ` · domain of ${result.domainChildren.length} (${result.domainChildren.join(', ')})` : ''}${result.previous ? '' : ' · NO previous checkpoint'}${result.delivered ? ' · delivered' : ''}${result.deliveryError ? ` · delivery failed: ${result.deliveryError}` : ''}${result.send === false ? ' · delivery disabled' : ''}`);
    if (result.previous) out(`Replaces task: ${result.previous}`);
    out(`---\n${result.packet}`);
    if (result.confirmationHash) out(`---\nConfirm: paseo-factory assign --confirm ${result.confirmationHash}`);
  } finally {
    await client.close();
  }
}

const invokedAsMain = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsMain) {
  runCli().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
