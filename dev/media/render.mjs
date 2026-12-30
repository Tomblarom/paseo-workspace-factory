import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = process.env.DEMO_ROOT;
assert.equal(root, '/tmp/factory-demo');
const assets = join(here, '../../plugin/assets');
const media = join(here, '../../docs/media');
const frames = join(here, 'frames.tmp');
const { chromium } = await import(join(root, 'browser/node_modules/playwright-core/index.mjs'));
const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  env: { ...process.env, FONTCONFIG_FILE: join(here, 'fonts.conf') },
});

try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 940 }, deviceScaleFactor: 2 });
  await page.goto(new URL('./hero.html', import.meta.url).href);
  await page.locator('figure img').evaluate(async (img) => {
    await img.decode();
    await document.fonts.ready;
  });
  await page.screenshot({ path: join(assets, 'hero.png') });
} finally {
  await browser.close();
}

const [ffmpeg = 'ffmpeg', font = '/usr/share/fonts/truetype/roboto/unhinted/RobotoTTF/Roboto-Regular.ttf'] =
  process.argv.slice(2);
const cuts = JSON.parse(await readFile(join(frames, 'cuts.json'), 'utf8'));
const headings = [
  '01  An agent hits its limit',
  '02  The next one gets the checkpoint',
  '03  Workers keep running',
];
const concat = [];
const spans = new Map();
let time = 0;
for (const { stage, filename, seconds } of cuts) {
  concat.push(`file '${filename}'`, `duration ${seconds}`);
  const span = spans.get(stage) ?? { start: time };
  time += seconds;
  spans.set(stage, { ...span, end: time });
}
assert.ok(time >= 10 && time <= 20, 'Demo must be 10–20 seconds');
concat.push(`file '${cuts.at(-1).filename}'`);
const reel = join(frames, 'reel.ffconcat');
await writeFile(reel, concat.join('\n') + '\n');

const textStyle = `fontfile=${font}:y=19`;
const titles = [...spans].map(([stage, { start, end }]) =>
  `drawtext=${textStyle}:text='${headings[stage - 1]}':x=22:fontsize=23:fontcolor=0xecf3ff:enable='gte(t,${start})*lt(t,${end})'`);
const disclaimer = `drawtext=${textStyle}:text='Scripted agents · simulated limit · waiting time cut':x=w-tw-22:y=23:fontsize=16:fontcolor=0xaac1e4`;
const intro = ['fps=10', 'pad=iw:ih+56:0:56:color=0x172842', ...titles, disclaimer];
const run = (...args) => execFileSync(ffmpeg, ['-loglevel', 'error', '-y', ...args], { stdio: 'inherit' });
const mp4 = join(media, 'demo.mp4');
const gif = join(media, 'demo.gif');
run('-f', 'concat', '-safe', '0', '-i', reel, '-vf', intro.join(','), '-t', String(time),
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '17', '-movflags', '+faststart', mp4);
run('-i', mp4, '-vf',
  'fps=8,scale=1000:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=160[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
  '-loop', '0', gif);
for (const file of [mp4, gif]) assert.ok((await stat(file)).size < 6_000_000, `${file} exceeds 6 MB`);
console.log(`Rendered hero and ${time.toFixed(1)} seconds of real UI capture.`);
