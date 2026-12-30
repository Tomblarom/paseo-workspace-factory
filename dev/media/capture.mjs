import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { available, close, done, endpoint, eventually, root, scope, send, setting } from '../demo/acceptance-lib.mjs';

const origin = `http://${endpoint.host}`;
const here = fileURLToPath(new URL('.', import.meta.url));
const assets = join(here, '../../plugin/assets');
const frames = join(here, 'frames.tmp');
const fonts = join(here, 'fonts.conf');
const { chromium } = await import(join(root, 'browser/node_modules/playwright-core/index.mjs'));
const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  env: { ...process.env, FONTCONFIG_FILE: fonts },
});

const viewport = { width: 1400, height: 680 };
const capture = { x: 320, y: 0, width: 1080, height: 680 };
const handoverHeight = 790;
const label = (page, text) => page.getByText(text, { exact: true });
const dashboard = (page) => page.getByTestId('factory-dashboard');
const tid = (page, id) => page.getByTestId(id);
const tab = (page, id) => tid(page, `workspace-tab-agent_${id}`);
const status = () => scope('storefront');

async function newPage(size, colorScheme, storageState) {
  const page = await browser.newPage({ viewport: size, colorScheme, storageState,
    deviceScaleFactor: 2, locale: 'en-US', timezoneId: 'UTC' });
  await page.route('**/*', (route) => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  page.setDefaultTimeout(12_000);
  return page;
}

async function openWorkspace(page, id) {
  await page.goto(origin);
  const allow = tid(page, 'plugin-execution-approval-allow');
  const skip = label(page, 'Skip setup');
  const menu = tid(page, 'menu-button');
  await allow.or(skip).or(menu).filter({ visible: true }).first().waitFor();
  if (await skip.isVisible()) await skip.click();
  if (await allow.isVisible()) await allow.click();
  const row = tid(page, new RegExp(`^sidebar-workspace-row-.*:${id}$`));
  if (!await row.isVisible() && await menu.getAttribute('aria-label') === 'Open menu') await menu.click();
  await row.click();
  await page.waitForURL(/\/workspace\/wks_/);
}

async function nameHost(page) {
  await tid(page, 'sidebar-hosts-trigger').click();
  await tid(page, 'host-picker-manage-hosts').click();
  await tid(page, /^client-host-row-/).click();
  await tid(page, 'host-page-label-edit-button').click();
  await tid(page, 'host-page-rename-modal-input').fill('Demo host');
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  await tid(page, 'client-host-detail-title').filter({ hasText: 'Demo host' }).waitFor();
  await tid(page, 'settings-back-to-workspace').click();
  await page.waitForURL(/\/workspace\/wks_/);
}

async function openExplorer(page) {
  const explorer = tid(page, 'workspace-explorer-sidebar');
  if (await explorer.getByTestId(/^workspace-tab-plugin_.*factory$/).isVisible()) {
    await explorer.getByTestId(/^workspace-tab-plugin_.*factory$/).click();
  } else {
    if (!await explorer.isVisible()) await tid(page, 'workspace-explorer-toggle').click();
    await explorer.getByTestId('workspace-new-tab-button').click();
    await tid(page, 'workspace-new-tab-menu-plugin:workspace-factory:factory').click();
  }
  await dashboard(page).waitFor();
  const box = await explorer.boundingBox();
  assert.ok(box && box.width >= 500, 'Factory must fit in the Explorer sidebar');
  await page.mouse.move(70, 70);
}

async function safeShot(page, options) {
  // Native UI label is set above. Refuse captures if another surface shows the raw hostname.
  const body = await page.locator('body').innerText();
  assert.ok(!body.toLowerCase().includes(hostname().toLowerCase()), 'Raw hostname in capture');
  assert.doesNotMatch(body, /\bunknown\b/i, 'Unknown placeholder in capture');
  assert.equal(await dashboard(page).getByText('Error', { exact: true }).count(), 0, 'Error shown for the scripted limit');
  return page.screenshot({ animations: 'disabled', caret: 'hide', ...options });
}

function desktopShot(page, name) {
  return safeShot(page, { clip: capture, path: join(assets, `${name}.png`) });
}

const videoCuts = [];
async function still(page, stage, seconds) {
  const filename = `frame-${String(videoCuts.length).padStart(3, '0')}.jpg`;
  await safeShot(page, { clip: capture, path: join(frames, filename), type: 'jpeg', quality: 91, scale: 'css' });
  videoCuts.push({ stage, filename, seconds });
}

async function motion(page, stage, action) {
  let settled = false;
  const result = action().finally(() => { settled = true; });
  try {
    for (let frame = 0; frame < 10 && !settled; frame++) {
      await still(page, stage, 0.16);
      await sleep(95);
    }
  } finally {
    await result;
  }
}

async function openPhone(page) {
  await page.keyboard.press('Control+k');
  const opener = page.getByText('Factory: open panel', { exact: true });
  const input = page.locator('input').filter({ visible: true }).last();
  await input.fill('Factory');
  await opener.click();
  await dashboard(page).waitFor();
  await dashboard(page).getByText('Workers', { exact: true }).waitFor();
}


try {
  await mkdir(frames, { recursive: true });
  await available('demo-a', 'demo-b', 'demo-c');
  await setting('factory-supervision', (values) => ({ ...values, wakeDebounceSeconds: 0 }));
  const initial = await status();
  const workspace = initial.workspace.id;
  const a = initial.state.activeAgentId;
  const b = initial.steers.find(({ slot }) => slot === 'B').id;
  assert.equal(initial.state.activeSteer, 'A', 'Start with a fresh demo');
  if (!initial.checkpoint) await send(a, 'Add CSV export for archived invoices.');
  await eventually('The first checkpoint and both workers must be ready', async () => {
    const current = await status();
    return current.checkpoint?.tests?.includes('pending worker checks') && current.workers.length === 2;
  });
  const page = await newPage(viewport, 'light');
  await openWorkspace(page, workspace);
  await nameHost(page);
  await tab(page, a).click();
  await openExplorer(page);
  await page.getByText('Both workers are running.', { exact: false }).first().waitFor();
  await dashboard(page).getByText('CSV serializer', { exact: true }).waitFor();
  await desktopShot(page, 'desktop');

  await still(page, 1, 0.65);
  const limit = page.getByText(/hit your 5-hour usage limit/i).filter({ visible: true }).first();
  await motion(page, 1, async () => {
    const composer = page.locator('[contenteditable=true], textarea').filter({ visible: true }).last();
    await composer.fill('Continue with the export.');
    await composer.press('Enter');
    await limit.waitFor({ timeout: 20_000 });
  });
  await dashboard(page).getByText("Limit reached", { exact: true }).waitFor();
  await still(page, 1, 2.85);
  const active = await eventually('The limit did not hand over to Steer B', async () => {
    const current = await status();
    return current.state.activeAgentId === b && current;
  });
  assert.equal(active.state.epoch, initial.state.epoch + 1);
  assert.equal(active.workers.length, 2);
  assert.ok(active.workers.every(({ status }) => status === 'running'));
  await dashboard(page).getByRole('button', { name: 'Hand over from Steer B' }).waitFor();
  await still(page, 2, 1.7);
  await tab(page, b).click();
  await page.mouse.move(70, 70);
  const continuation = page.getByText(/Picking up where Steer A stopped.*Both workers are still running/).first();
  await continuation.waitFor({ timeout: 30_000 });
  await done(b);
  const chat = tid(page, `agent-chat-${b}`);
  const expandBrief = chat.getByText('Show more', { exact: true }).first();
  if (await expandBrief.isVisible()) await expandBrief.click();
  const chatScroll = chat.getByTestId('agent-chat-scroll');
  await chatScroll.hover();
  await page.mouse.wheel(0, 3000);
  await page.mouse.move(70, 70);
  await sleep(250);
  await still(page, 2, 3.15);

  // The hero needs the old agent's status and the new agent's reply in one view.
  // Leave the workers running and use a taller native viewport to show both cards.
  await page.setViewportSize({ ...viewport, height: handoverHeight });
  const previousLimit = dashboard(page).getByText('Limit reached', { exact: true });
  await previousLimit.waitFor();
  const limitBox = await previousLimit.boundingBox();
  assert.ok(limitBox && limitBox.y >= 0 && limitBox.y + limitBox.height <= handoverHeight,
    'The hero must visibly include the previous agent’s limit');
  await chatScroll.hover();
  await page.mouse.wheel(0, 3000);
  await page.mouse.move(70, 70);
  await continuation.scrollIntoViewIfNeeded();
  assert.equal(await dashboard(page).getByText('Working', { exact: true }).count(), 2);
  await safeShot(page, { clip: { ...capture, height: handoverHeight }, path: join(assets, 'handover.png') });
  await page.setViewportSize(viewport);

  const report = page.getByText(/Report received\. The CSV serializer exports archived invoices/).first();
  await motion(page, 3, async () => {
    await writeFile(join(root, 'gate/csv'), '');
    await report.waitFor({ timeout: 60_000 });
  });
  await eventually('CSV worker did not finish and report', async () => {
    const current = await status();
    return current.checkpoint?.tests?.includes('CSV filtering and escaping checks passed') &&
      current.workers.some(({ title, supervisedState }) => title === 'CSV serializer' && supervisedState === 'done') &&
      current.workers.some(({ title, status }) => title === 'Download endpoint' && status === 'running');
  });
  await dashboard(page).getByText('Done', { exact: true }).waitFor();
  await dashboard(page).getByText('Tests · CSV filtering and escaping checks passed', { exact: true }).waitFor({ timeout: 40_000 });
  await still(page, 3, 4.7);
  const storage = await page.context().storageState();
  const dark = await newPage(viewport, 'dark', storage);
  await openWorkspace(dark, workspace);
  await tab(dark, b).click();
  await openExplorer(dark);
  await dark.getByText(/Report received\. The CSV serializer exports archived invoices/).first().waitFor();
  await desktopShot(dark, 'dark');

  await writeFile(join(frames, 'cuts.json'), JSON.stringify(videoCuts, null, 2));
  // Use fresh browser settings for compact layout so it opens Factory in the
  // workspace, without restoring the desktop Explorer drawer.
  const phoneSetup = await newPage(viewport, 'light');
  await openWorkspace(phoneSetup, workspace);
  await nameHost(phoneSetup);
  const phone = await newPage({ width: 390, height: 760 }, 'light', await phoneSetup.context().storageState());
  await openWorkspace(phone, workspace);
  await openPhone(phone);
  await label(phone, "Demo host").waitFor();
  const panel = await dashboard(phone).boundingBox();
  assert.ok(panel && panel.x >= 0 && panel.x + panel.width <= 391, 'Factory panel overflows the compact layout');
  await safeShot(phone, { path: join(assets, 'phone.png') });
  console.log(`Captured ${videoCuts.length} frames and four views of the scripted workflow.`);
} finally {
  await close();
  await browser.close();
}
