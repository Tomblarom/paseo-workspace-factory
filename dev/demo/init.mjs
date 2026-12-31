// Writes the throwaway daemon home, a neutral sample repository and the factory settings.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [here, port, plugin] = process.argv.slice(2);
const root = process.env.DEMO_ROOT;
const real = process.env.DEMO_REAL === '1';
const agentTools = process.env.DEMO_AGENT_TOOLS === '1';
const ref = process.env.DEMO_PLUGIN_REF;
if (existsSync(root)) throw new Error(`${root} already exists; remove it first`);
const json = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
for (const dir of ['daemon/plugin-settings/workspace-factory', 'home', 'agent', 'storefront', 'warehouse', 'gate', 'codex/5', 'codex/7']) {
  mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
}
cpSync(join(here, 'demo-agent.mjs'), join(root, 'agent/demo-agent.mjs'));
cpSync(join(here, 'provider-failures.mjs'), join(root, 'agent/provider-failures.mjs'));
cpSync(join(here, 'codex-demo'), join(root, 'agent/codex-demo'));
const claude = agentTools && real;
if (claude) {
  cpSync(join(here, 'claude-demo'), join(root, 'agent/claude-demo'));
  mkdirSync(join(root, 'home/.claude'), { mode: 0o700 });
  writeFileSync(join(root, 'home/.claude/.credentials.json'), '', { mode: 0o600 });
}
if (real) {
  for (const number of [5, 7]) {
    writeFileSync(join(root, `codex/${number}/config.toml`),
      'force_login_method = "chatgpt"\nmodel_provider = "openai"\ncli_auth_credentials_store = "file"\n');
  }
}
if (ref) {
  if (!/^[\da-f]{40}$/.test(ref)) throw new Error('DEMO_PLUGIN_REF needs a full commit SHA');
  const archive = execFileSync('git', ['-C', join(here, '../..'), 'archive', ref, 'plugin'], { maxBuffer: 8 * 1024 ** 2 });
  execFileSync('tar', ['-xf', '-', '-C', root], { input: archive });
} else {
  cpSync(plugin, join(root, 'plugin'), {
    recursive: true,
    filter: (source) => !source.endsWith('/node_modules') && !source.endsWith('/test'),
  });
}

const provider = (key, label, model, modelLabel) => ({
  extends: 'acp',
  label,
  command: ['node', join(root, 'agent/demo-agent.mjs'), key],
  models: [{ id: model, label: modelLabel, isDefault: true,
    thinkingOptions: [{ id: 'focused', label: 'Focused' }] }],
});
const demoWorker = provider('c', 'Demo C', 'fast', 'Fast');
demoWorker.models.push({ id: 'gpt-6-fixture', label: 'Recoverable sample', isDefault: false,
  thinkingOptions: demoWorker.models[0].thinkingOptions });
const model = 'gpt-6.2-sol';
/** Codex homes of the two signed-in subscriptions on this host. */
function loginHome(name) {
  const value = process.env[name] || (agentTools && (process.env.DEMO_CODEX_HOME_5 || process.env.DEMO_CODEX_HOME_7));
  if (!value) throw new Error(`Set ${name} to a signed-in Codex home for the live phase`);
  return value;
}
const codex = (number, home) => ({
  extends: 'codex',
  label: `Subscription ${number}`,
  command: [join(root, 'agent/codex-demo')],
  env: { CODEX_HOME: home, DEMO_ACCOUNT: String(number) },
  paseoTools: { enabled: agentTools },
  models: [{
    id: model, label: 'GPT-6.2 Sol', isDefault: true,
    thinkingOptions: [{ id: 'low', label: 'Low', isDefault: true }],
  }],
});
const off = Object.fromEntries(['claude', 'codex', 'copilot', 'opencode', 'pi', 'omp', 'cursor', 'gemini', 'kimi', 'hermes', 'qoder', 'trae', 'antigravity', 'mistral-vibe', 'muse']
  .map((name) => [name, { enabled: false }]));
const profile = (provider, model, name) => ({
  provider, model, name,
  thinkingOptionId: provider.startsWith('demo-sub') ? 'low' : 'focused',
  ...(provider.startsWith('demo-sub') ? { modeId: 'full-access' } : {}),
});
const profiles = {
  lead: real ? profile('demo-sub7', model, 'Lead') : profile('demo-a', 'large', 'Lead'),
  backup: real ? profile('demo-sub5', model, 'Backup') : profile('demo-b', 'max', 'Backup'),
  helper: real && !agentTools ? profile('demo-sub5', model, 'Helper') : profile('demo-c', 'fast', 'Helper'),
  ...(claude ? { sonnet: { provider: 'demo-sonnet', model: 'sonnet', name: 'Sonnet' } } : {}),
  scripted: { ...profile('demo-c', 'fast', 'Scripted'), systemPrompt: 'Use the sample storefront vocabulary.' },
  nested: profile('demo-local', 'demo-local/some-model', 'Nested model'),
  recoverable: profile('demo-c', 'gpt-6-fixture', 'Recoverable sample'),
  review: profile('muse', 'review', 'Review'),
  replayGemini: { provider: 'demo-agy', model: 'gemini', name: 'Replay Gemini' },
  notes: profile('demo-a', 'large', 'Notes'),
  tasks: profile('demo-c', 'fast', 'Tasks'),
  checks: profile('demo-b', 'max', 'Checks'),
  reserve: profile('demo-a', 'large', 'Reserve'),
  restricted: profile('no-tools', 'fast', 'Restricted tools'),
};
const host = { githubOwner: 'example', checkoutRoot: root, ...(real ? { noSuitableSteer: 'wait' } : {}) };
const list = (...ids) => ids.map((id) => ({ id }));
json(join(root, 'daemon/plugin-settings/workspace-factory/factory-config.json'), ref ? {
  version: 4,
  values: {
    ...host,
    profiles: Object.fromEntries(Object.entries(profiles).filter(([id]) => id !== 'restricted').map(([id, p]) => [id, {
      provider: p.provider, model: p.model,
      ...(p.provider.startsWith('demo-sub') ? { mode: p.modeId, thinking: p.thinkingOptionId } : {}),
      sensitive: id === 'reserve',
    }])),
    slots: { A: 'lead', B: 'backup', C: 'review', E: 'notes', F: 'checks', G: 'reserve' },
    prepare: ['A'],
    initialActive: 'A',
    steerPriority: ['lead', 'backup', 'review', 'notes'],
    workerPriority: ['helper', 'scripted', 'tasks', 'checks'],
  },
} : {
  version: 5,
  values: {
    ...host,
    agentProfilePriority: {
      steerPriority: list('lead', 'backup'),
      workerPriority: list('helper', 'scripted'),
      advisorPriority: list('review'),
    },
    sensitiveProfileIds: ['review'],
  },
});

json(join(root, 'daemon/config.json'), {
  version: 1,
  pluginsEnabled: true,
  daemon: {
    listen: `127.0.0.1:${port}`, relay: { enabled: false }, usage: { enabled: false },
    agentProfiles: Object.entries(profiles).map(([id, profile]) => ({ id, ...profile })),
  },
  features: { webUi: { enabled: true }, dictation: { enabled: false }, voiceMode: { enabled: false } },
  agents: {
    providers: {
      ...off,
      'demo-a': provider('a', 'Demo A', 'large', 'Large'),
      'demo-b': provider('b', 'Demo B', 'max', 'Max'),
      'demo-c': demoWorker,
      'demo-local': provider('c', 'Demo Local', 'demo-local/some-model', 'Sample model'),
      'no-tools': { ...provider('c', 'Restricted tools', 'fast', 'Fast'), paseoTools: { enabled: false } },
      ...(claude ? { 'demo-sonnet': {
        extends: 'claude',
        label: 'Demo Sonnet',
        command: [join(root, 'agent/claude-demo')],
        env: { DEMO_CLAUDE_BIN: process.env.DEMO_CLAUDE_BIN, DEMO_CLAUDE_CREDENTIALS: process.env.DEMO_CLAUDE_CREDENTIALS },
        paseoTools: { enabled: true },
        models: [{ id: 'sonnet', label: 'Sonnet', isDefault: true }],
      } } : {}),
      ...(!real ? {
        'demo-agy': {
          ...provider('agy', 'Demo Antigravity adapter', 'gemini', 'Gemini fixture'),
          extends: 'antigravity',
          models: [{ id: 'gemini', label: 'Gemini fixture', isDefault: true }],
          command: ['node', join(root, 'agent/demo-agent.mjs'), 'agy', 'acp'],
        },
      } : {}),
      ...(real ? {
        'demo-sub7': codex(7, loginHome('DEMO_CODEX_HOME_7')),
        'demo-sub5': codex(5, loginHome('DEMO_CODEX_HOME_5')),
      } : {}),
    },
  },
});


for (const name of ['storefront', 'warehouse']) {
  const repo = join(root, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# Storefront\n\nSample shop used for demonstrations.\n');
  if (real) {
    writeFileSync(join(repo, 'AGENTS.md'), [
      '# Scratch acceptance test',
      '',
      'Follow the short test prompt. For a handover or worker report, acknowledge it and',
      'leave a checkpoint without running any tools. The test driver coordinates all work.',
      ...(agentTools ? [
        'Use Factory tools for the explicit tool test in the first task.',
        'Use only the scratch workspaces. Do not use the shell, access credentials or use external services.',
      ] : [
        'Use only the scratch checkout and the gate named in the worker prompt.',
        'Do not start other agents, access credentials, call Paseo or use the network.',
      ]),
      '',
    ].join('\n'));
  }
  writeFileSync(join(repo, 'src/invoices.js'), 'export const archived = (invoices) => invoices.filter((i) => i.archivedAt);\n');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', ...args], { stdio: 'ignore' });
  git('init', '-b', 'main');
  git('add', '-A');
  git('commit', '-m', 'Add invoice listing');
}
console.log(`demo root ready: ${root}`);
