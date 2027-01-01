import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { available, call, close, endpoint, root } from './acceptance-lib.mjs';

const { chromium } = await import(join(root, 'browser/node_modules/playwright-core/index.mjs'));
const origin = `http://${endpoint.host}`;
const workspaceFile = join(root, 'ui-workspace');
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
const label = (page, text) => page.getByText(text, { exact: true });
const tid = (page, id) => page.getByTestId(id);
const composer = (page) => page.locator('[contenteditable=true], textarea').filter({ visible: true }).last();
const dashboard = (page) => tid(page, 'factory-dashboard');

async function browserPage(viewport, locale, colorScheme) {
  const page = await browser.newPage({ viewport, locale, colorScheme });
  await page.route('**/*', (route) => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  page.setDefaultTimeout(20_000);
  return page;
}

async function approve(page) {
  const allow = tid(page, 'plugin-execution-approval-allow');
  const skip = label(page, 'Skip setup');
  const sidebar = tid(page, 'plugin-sidebar-workspace-factory-factory');
  try {
    await allow.or(skip).or(sidebar).filter({ visible: true }).first().waitFor();
  } catch (error) {
    throw new Error(`The settings or approval screen did not load at ${page.url()}: ${(await page.locator('body').innerText()).slice(0, 400)}`, { cause: error });
  }
  if (await skip.isVisible()) await skip.click();
  if (await allow.isVisible()) await allow.click();
}

async function showFactory(page) {
  if (await dashboard(page).isVisible()) return;
  const tab = tid(page, /^workspace-tab-plugin_.*factory$/);
  if (await tab.isVisible()) await tab.click();
  else {
    await page.keyboard.press('Control+k');
    await page.locator('input').filter({ visible: true }).last().fill('Factory');
    await label(page, 'Factory: open panel').click();
  }
  try {
    await dashboard(page).waitFor({ timeout: 8000 });
  } catch (error) {
    throw new Error(`Factory did not open: ${(await page.locator('body').innerText()).slice(0, 430)}`, { cause: error });
  }
}

async function setup(useExisting) {
  const page = await browserPage({ width: 1400, height: 900 }, 'en-US', 'light');
  try {
    await available('demo-b');
    await page.goto(origin);
    await approve(page);
    if (!useExisting) {
      await tid(page, 'sidebar-add-project').click();
      await tid(page, 'add-project-flow-input').fill(join(root, 'warehouse'));
      await tid(page, 'add-project-flow-submit').click();
      await tid(page, 'combined-model-selector').click();
      await tid(page, 'model-provider-demo-b').click();
      await tid(page, 'model-row-demo-b-max').click();
      await composer(page).fill('QA: primer ui');
      await tid(page, 'workspace-create-submit').click();
    } else {
      await tid(page, /^sidebar-workspace-row-/).filter({ hasText: 'QA: primer ui' }).click();
    }
    await page.waitForURL(/\/workspace\/wks_/);
    await showFactory(page);
    const register = dashboard(page).getByRole('button', { name: 'Register workspace', exact: true });
    if (!useExisting || await register.isVisible()) {
      await register.click();
      await label(page, 'Register').click();
      await register.waitFor({ state: 'hidden' });
    }
    const workspaceId = new URL(page.url()).pathname.split('/').at(-1);
    const status = await call('factory.status', { workspaceId });
    assert.equal(status.state.activeSteer, 'A');
    assert.equal(status.state.epoch, 1);
    assert.ok(page.url().endsWith(status.workspace.id));
    writeFileSync(workspaceFile, page.url());
    console.log('a PASS project, workspace and Factory registration via UI; read-only RPC verified A/epoch 1');
  } finally {
    await page.close();
  }
}

async function openWorkspace(page, workspaceUrl) {
  await page.goto(origin);
  await approve(page);
  const id = new URL(workspaceUrl).pathname.split('/').at(-1);
  const row = tid(page, new RegExp(`^sidebar-workspace-row-.*:${id}$`));
  if (!await row.isVisible() && await tid(page, 'menu-button').getAttribute('aria-label') === 'Open menu') {
    await tid(page, 'menu-button').click();
  }
  await row.click();
  await page.waitForURL(/\/workspace\/wks_/);
}

async function inspect(locale, theme, width, workspaceUrl) {
  const page = await browserPage({ width, height: 870 }, locale, theme);
  try {
    await openWorkspace(page, workspaceUrl);
    await showFactory(page);
    for (const name of ['Usage', 'Activity', 'Diagnostics']) {
      assert.equal(await dashboard(page).getByRole('button', { name, exact: true }).count(), 0);
    }
    const layout = await dashboard(page).evaluate((panel) => {
      const bounds = panel.getBoundingClientRect();
      let background = 'transparent';
      for (let parent = panel; parent; parent = parent.parentElement) {
        const color = getComputedStyle(parent).backgroundColor;
        if (color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)') {
          background = color;
          break;
        }
      }
      return { overflow: panel.scrollWidth - panel.clientWidth, right: bounds.right, background, width: innerWidth };
    });
    assert.ok(layout.right <= layout.width + 1 && layout.overflow <= 1, JSON.stringify(layout));
    const steer = dashboard(page).getByText(/^Steer [A-Z]$/).filter({ visible: true }).first();
    const name = await steer.boundingBox();
    assert.ok(name && name.height < 32 && name.width > 40, `Steer name is squeezed at ${width}px: ${JSON.stringify(name)}`);
    if (process.env.DEMO_SHOTS) await page.screenshot({ path: join(process.env.DEMO_SHOTS, `${locale}-${theme}-${width}.png`) });
    console.log(`k ${locale} ${theme} ${width}px: dashboard within viewport, background ${layout.background}`);
    return layout.background;
  } finally {
    await page.close();
  }
}

async function matrix() {
  const url = readFileSync(workspaceFile, 'utf8');
  assert.equal(new URL(url).origin, origin);
  for (const width of [1400, 390]) {
    const light = await inspect('en-US', 'light', width, url);
    const dark = await inspect('en-US', 'dark', width, url);
    assert.notEqual(light, dark);
  }
  await inspect('de-DE', 'light', 390, url);
  const page = await browserPage({ width: 1400, height: 900 }, 'de-DE', 'dark');
  try {
    await page.goto(origin);
    await approve(page);
    await tid(page, 'sidebar-settings').click();
    await label(page, 'App language').waitFor();
    await page.getByRole('button', { name: 'System', exact: true }).click();
    await label(page, 'English').waitFor();
    const german = await page.getByText(/Deutsch|German/).count();
    console.log(`k German app option: ${german ? 'present' : 'absent'}; de-DE browser locale tested`);
  } finally {
    await page.close();
  }
}

try {
  const action = process.argv[2] ?? 'all';
  assert.ok(['all', 'setup', 'matrix', 'existing', 'restricted'].includes(action));
  if (action === 'restricted') {
    const page = await browserPage({ width: 390, height: 870 }, 'en-US', 'dark');
    await openWorkspace(page, `${origin}/workspace/${process.argv[3]}`);
    await showFactory(page);
    const warning = dashboard(page).getByRole('alert').filter({ hasText: 'Factory agent tools are disabled or restricted' });
    await warning.waitFor();
    assert.match(await warning.innerText(), /Disabled tools worker.*Use this panel/);
    const box = await dashboard(page).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 391, JSON.stringify(box));
    console.log('Factory tool warning visible in the 390 px workspace panel');
  } else {
    if (action !== 'matrix') await setup(action === 'existing');
    if (action === 'all' || action === 'matrix') await matrix();
  }
} finally {
  await close();
  await browser.close();
}
