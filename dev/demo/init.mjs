// Writes the throwaway daemon home, a neutral sample repository and the factory settings.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [here, port, plugin] = process.argv.slice(2);
const root = process.env.DEMO_ROOT;
const real = process.env.DEMO_REAL === '1';
const ref = process.env.DEMO_PLUGIN_REF;
if (existsSync(root)) throw new Error(`${root} already exists; remove it first`);
const json = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
for (const dir of ['daemon/plugin-settings/workspace-factory', 'home', 'agent', 'storefront', 'warehouse', 'gate', 'codex/5', 'codex/7']) {
  mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
}
cpSync(join(here, 'demo-agent.mjs'), join(root, 'agent/demo-agent.mjs'));
cpSync(join(here, 'codex-demo'), join(root, 'agent/codex-demo'));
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
  models: [{ id: model, label: modelLabel, isDefault: true }],
});
const model = 'gpt-6.2-sol';
/** Codex homes of the two signed-in subscriptions on this host. */
function loginHome(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} to a signed-in Codex home for the live phase`);
  return value;
}
const codex = (number, home) => ({
  extends: 'codex',
  label: `Subscription ${number}`,
  command: [join(root, 'agent/codex-demo')],
  env: { CODEX_HOME: home, DEMO_ACCOUNT: String(number) },
  paseoTools: { enabled: false },
  models: [{
    id: model, label: 'GPT-6.2 Sol', isDefault: true,
    thinkingOptions: [{ id: 'low', label: 'Low', isDefault: true }],
  }],
});
const off = Object.fromEntries(['claude', 'codex', 'copilot', 'opencode', 'pi', 'omp', 'cursor', 'gemini', 'kimi', 'hermes', 'qoder', 'trae', 'antigravity', 'mistral-vibe', 'muse']
  .map((name) => [name, { enabled: false }]));
json(join(root, 'daemon/config.json'), {
  version: 1,
  pluginsEnabled: true,
  daemon: { listen: `127.0.0.1:${port}`, relay: { enabled: false }, usage: { enabled: false } },
  features: { webUi: { enabled: true }, dictation: { enabled: false }, voiceMode: { enabled: false } },
  agents: {
    providers: {
      ...off,
      'demo-a': provider('a', 'Demo A', 'large', 'Large'),
      'demo-b': provider('b', 'Demo B', 'max', 'Max'),
      'demo-c': provider('c', 'Demo C', 'fast', 'Fast'),
      ...(real ? {
        'demo-sub7': codex(7, loginHome('DEMO_CODEX_HOME_7')),
        'demo-sub5': codex(5, loginHome('DEMO_CODEX_HOME_5')),
      } : {}),
    },
  },
});

const profile = (name, model) => ({
  provider: name, model,
  thinking: name.startsWith('demo-sub') ? 'low' : null,
  mode: name.startsWith('demo-sub') ? 'full-access' : null,
});
json(join(root, 'daemon/plugin-settings/workspace-factory/factory-config.json'), {
  version: 4,
  values: {
    profiles: {
      lead: real ? profile('demo-sub7', model) : profile('demo-a', 'large'),
      backup: real ? profile('demo-sub5', model) : profile('demo-b', 'max'),
      helper: real ? profile('demo-sub5', model) : profile('demo-c', 'fast'),
      scripted: profile('demo-c', 'fast'),
    },
    slots: { A: 'lead', B: 'backup' },
    prepare: ['A'],
    initialActive: 'A',
    workerPriority: ['helper'],
    steerPriority: ['lead', 'backup'],
    ...(real ? { noSuitableSteer: 'wait' } : {}),
    githubOwner: 'example',
    checkoutRoot: root,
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
      'Use only the scratch checkout and the gate named in the worker prompt.',
      'Do not start other agents, access credentials, call Paseo or use the network.',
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
