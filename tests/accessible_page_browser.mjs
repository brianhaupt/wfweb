// The accessible page in a real browser, on the wfweb that
// tests/test_accessible_page.py runs against the IC-7300 mock (WFWEB_A11Y_URL).
//
// `controls` - what an operator does, by keyboard where the page has a key:
//  - the page connects and shows the radio's frequency and mode as text;
//  - Space, the arrows and letters on the page send nothing to the radio;
//  - frequency box, tuning chords, mode list and a level slider reach the
//    radio, and the changes are spoken (the two live regions);
//  - swap, copy and split are spoken as the radio reports them, and are not
//    offered on a radio without them;
//  - Transmit is refused in voice until audio is on; in CW it keys, and
//    Escape, Alt+Shift+T and Alt+Shift+X each bring the radio back.
// `axe` - axe-core finds no WCAG 2.1 A / AA or best-practice violation, dark
//  and light, as loaded and with every hidden section (sign-in, seat, account)
//  shown.
//
// Needs playwright-core and a Chromium (found like start_screen_browser.mjs),
// and for `axe` axe-core (node_modules, or WFWEB_AXE_CORE=<axe.min.js>);
// `--probe <part>` only reports whether they were found.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');

// The newest copy of an npm package in the npx cache or the repo's node_modules.
function findPackage(name) {
  const cands = [];
  for (const base of [path.join(os.homedir(), '.npm', '_npx'), path.join(ROOT, 'node_modules')]) {
    if (!fs.existsSync(base)) continue;
    const dirs = base.endsWith('node_modules') ? [base] : fs.readdirSync(base).map(d => path.join(base, d, 'node_modules'));
    for (const d of dirs) {
      const p = path.join(d, name);
      if (fs.existsSync(path.join(p, 'package.json'))) cands.push({ p, v: JSON.parse(fs.readFileSync(path.join(p, 'package.json'))).version });
    }
  }
  cands.sort((a, b) => b.v.localeCompare(a.v, undefined, { numeric: true }));
  return cands.length ? cands[0].p : null;
}

function findBrowser() {
  const core = process.env.WFWEB_PLAYWRIGHT_CORE || findPackage('playwright-core');
  let chrome = process.env.WFWEB_CHROMIUM || null;
  if (!chrome) {
    const base = path.join(os.homedir(), '.cache', 'ms-playwright');
    if (fs.existsSync(base)) {
      const revs = fs.readdirSync(base).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => parseInt(b.slice(9)) - parseInt(a.slice(9)));
      for (const r of revs) {
        for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
          const p = path.join(base, r, sub);
          if (fs.existsSync(p)) { chrome = p; break; }
        }
        if (chrome) break;
      }
    }
    if (!chrome) for (const p of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) if (fs.existsSync(p)) { chrome = p; break; }
  }
  return core && chrome ? { core, chrome } : null;
}

function findAxe() {
  if (process.env.WFWEB_AXE_CORE) return process.env.WFWEB_AXE_CORE;
  const pkg = findPackage('axe-core');
  return pkg ? path.join(pkg, 'axe.min.js') : null;
}

const probe = process.argv.includes('--probe');
const part = process.argv.slice(2).find(a => !a.startsWith('--'));
if (part !== 'controls' && part !== 'axe') { console.error('usage: accessible_page_browser.mjs [--probe] controls|axe'); process.exit(2); }
const found = findBrowser();
const axe = part === 'axe' ? findAxe() : null;
const lacking = !found ? 'playwright-core / Chromium' : part === 'axe' && !axe ? 'axe-core' : null;
if (probe) { console.log(lacking || `playwright-core ${found.core}\nchromium ${found.chrome}\naxe-core ${axe}`); process.exit(lacking ? 3 : 0); }
if (lacking) { console.error('not found: ' + lacking); process.exit(3); }
const { chromium } = createRequire(import.meta.url)(found.core);

const URL_ = process.env.WFWEB_A11Y_URL;
if (!URL_) { console.error('WFWEB_A11Y_URL is not set: run through tests/test_accessible_page.py'); process.exit(2); }

let fails = 0;
function check(ok, msg) { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) fails++; }

const browser = await chromium.launch({ executablePath: found.chrome, args: ['--ignore-certificate-errors'] });
const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', e => errs.push(String(e)));

// What the page sends to the server, off the wire.
let sent = [];
page.on('websocket', ws => ws.on('framesent', f => {
  if (typeof f.payload !== 'string') return;
  try { const m = JSON.parse(f.payload); if (m.cmd) sent.push(m); } catch (e) { /* not a command */ }
}));
// What a screen reader is given to speak: every text the live regions take.
await page.addInitScript(() => {
  window.__said = [];
  document.addEventListener('DOMContentLoaded', () => {
    for (const id of ['a11yPolite', 'a11yAlert']) {
      const el = document.getElementById(id);
      new MutationObserver(() => { if (el.textContent) window.__said.push(el.textContent); })
        .observe(el, { childList: true, characterData: true, subtree: true });
    }
  });
});

const text = id => page.textContent('#' + id);
const value = id => page.$eval('#' + id, e => e.value);
const didSend = (cmd, val) => sent.some(m => m.cmd === cmd && (val === undefined || m.value === val));
async function until(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return true;
    await page.waitForTimeout(50);
  }
  return !!(await fn());
}
const spoke = (re, ms) => until(async () => (await page.evaluate(() => window.__said)).some(s => re.test(s)), ms);
const said = () => page.evaluate(() => window.__said.join(' | '));
async function forget() { sent = []; await page.evaluate(() => { window.__said = []; }); }
async function setFreq(mhz) {
  await page.fill('#freqInput', mhz);
  await page.press('#freqInput', 'Enter');
}
async function setMode(mode) {
  await page.selectOption('#modeSel', mode);
  await until(() => didSend('setMode', mode));
  await page.waitForTimeout(1000);   // the radio's answer, not the list's own value
  return (await value('modeSel')) === mode;
}

async function controls() {
  const freq0 = await text('freqText'), mode0 = await value('modeSel');
  check(/^\d+\.\d{3,6} MHz$/.test(freq0), `the frequency is text (got "${freq0}")`);
  check(!!mode0, `the mode list shows the radio's mode (got "${mode0}")`);

  // ---- plain keys are the screen reader's ----------------------------------
  await forget();
  await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  for (const k of ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'Enter', 't', 'm', '1']) await page.keyboard.press(k);
  await page.waitForTimeout(500);
  check(sent.length === 0, `plain keys send nothing (sent ${JSON.stringify(sent)})`);

  // ---- tuning --------------------------------------------------------------
  await setFreq('7.040');
  check(await until(async () => (await text('freqText')) === '7.040 MHz'), `the frequency box tunes (got "${await text('freqText')}")`);
  check(await spoke(/7\.040 MHz/), `and the frequency is spoken (${await said()})`);
  await forget();
  await page.keyboard.press('Alt+Shift+ArrowUp');
  check(await until(async () => (await text('freqText')) === '7.041 MHz'), `Alt+Shift+Up tunes one step from inside the box (got "${await text('freqText')}")`);
  await page.keyboard.press('Alt+Shift+ArrowDown');
  check(await until(async () => (await text('freqText')) === '7.040 MHz'), 'Alt+Shift+Down tunes back');

  // ---- VFO B, copy, swap, split: what is said is what the radio did ---------
  const press = async (id, re, what) => {
    await forget();
    await page.focus('#' + id); await page.keyboard.press('Enter');
    check(await spoke(re), `${what} (${await said()})`);
  };
  const vfoLine = () => text('vfoText');
  await press('vfoBBtn', /VFO B/, 'VFO B is spoken');
  await setFreq('7.100');
  check(await until(async () => /VFO B\. VFO A is 7\.040 MHz/.test(await vfoLine())), `B tunes and A stays (got "${await vfoLine()}")`);
  await press('swapBtn', /Swapped A and B/, 'a swap is spoken once the radio shows it');
  await press('swapBtn', /Swapped A and B/, 'and back');
  await press('equalBtn', /Copied B to A/, 'with B in use, the copy is B to A');
  await press('vfoABtn', /VFO A/, 'VFO A is spoken');
  await setFreq('7.040');
  check(await until(async () => /VFO A\. VFO B is 7\.100 MHz/.test(await vfoLine())), `A tunes and B stays (got "${await vfoLine()}")`);
  await press('equalBtn', /Copied A to B/, 'with A in use, the copy is A to B');
  await press('splitBtn', /Split on/, 'split on is spoken');
  check(await page.getAttribute('#splitBtn', 'aria-pressed') === 'true', 'and the button shows it');
  await press('splitBtn', /Split off/, 'split off is spoken');
  check(await page.getAttribute('#splitBtn', 'aria-pressed') === 'false', 'and the button shows it');

  // The same page on a radio that has no swap and no split (TS-590SG).
  const bare = await ctx.newPage();
  await bare.routeWebSocket(/.*/, ws => {
    const server = ws.connectToServer();
    server.onMessage(m => {
      if (typeof m === 'string' && /"type":"rig(Info|Connected)"/.test(m)) m = JSON.stringify({ ...JSON.parse(m), hasSplit: false, hasVfoSwap: false });
      ws.send(m);
    });
  });
  await bare.goto(URL_);
  check(await until(async () => await bare.isHidden('#splitBtn') && await bare.isHidden('#swapBtn') && await bare.isVisible('#equalBtn')),
        'a radio without swap and split is not offered them');
  await bare.close();

  // ---- a level, by keyboard ------------------------------------------------
  await forget();
  const pwr0 = parseInt(await value('rfPower'), 10);
  const down = pwr0 >= 10;
  await page.focus('#rfPower');
  await page.keyboard.press(down ? 'PageDown' : 'PageUp');
  check(await until(() => didSend('setRfPower')), 'Page Up / Down on a slider sends the level');
  const spokenLevel = await page.getAttribute('#rfPower', 'aria-valuetext');
  check(/\d/.test(spokenLevel || ''), `the slider's value is in words (got "${spokenLevel}")`);
  await page.waitForTimeout(500);
  await page.keyboard.press(down ? 'PageUp' : 'PageDown');
  await page.waitForTimeout(500);

  // ---- transmit ------------------------------------------------------------
  check(await setMode('USB'), 'the mode list sets USB');
  await forget();
  await page.click('#pttBtn');
  check(await spoke(/Turn on (Receive audio|the Microphone) first/), `in voice Transmit asks for audio first (${await said()})`);
  check(!didSend('setPTT', true), 'and does not key');

  check(await setMode('CW'), 'the mode list sets CW');
  for (const [name, key, release] of [
    ['the Transmit button', () => page.click('#pttBtn'), 'Escape'],
    ['Alt+Shift+T', () => page.keyboard.press('Alt+Shift+T'), 'Alt+Shift+T'],
    ['Alt+Shift+T', () => page.keyboard.press('Alt+Shift+T'), 'Alt+Shift+X'],
  ]) {
    await forget();
    await key();
    check(await until(async () => (await text('txState')) === 'Transmitting') && didSend('setPTT', true), `${name} keys in CW`);
    check(await spoke(/Transmitting/), `and it is spoken (${await said()})`);
    await forget();
    await page.keyboard.press(release);
    check(await until(async () => (await text('txState')) === 'Receiving') && didSend('setPTT', false), `${release} brings the radio back to receive`);
    check(await spoke(/Receiving/), `and it is spoken (${await said()})`);
  }

  // ---- leave the mock where it was -----------------------------------------
  check(await setMode(mode0), `back in ${mode0}`);
  await setFreq(freq0.replace(' MHz', ''));
  check(await until(async () => (await text('freqText')) === freq0), `back on ${freq0}`);
}

async function audit() {
  await page.addScriptTag({ path: axe });
  const run = async what => {
    const v = await page.evaluate(async () => (await window.axe.run(document, {
      runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] })).violations
      .map(x => `${x.id} (${x.impact}): ${x.nodes.map(n => n.target.join(' ')).join(', ')}`));
    check(v.length === 0, `axe-core, ${what}: ${v.length ? v.join('; ') : 'no violations'}`);
  };
  for (const scheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme: scheme });
    await run(scheme);
  }
  await page.evaluate(() => document.querySelectorAll('main [hidden]').forEach(e => { e.hidden = false; }));
  for (const scheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme: scheme });
    await run(scheme + ', every section shown');
  }
}

try {
  await page.goto(URL_);
  check(await until(async () => /^Connected to /.test(await text('connText')) && / MHz$/.test(await text('freqText')), 20000),
        `the page connects (got "${await text('connText')}", "${await text('freqText')}")`);
  await page.waitForTimeout(1500);   // the first status round: modes, filters, levels
  await (part === 'axe' ? audit() : controls());
  check(errs.length === 0, `no page errors (${errs.join(' | ')})`);
} catch (e) {
  console.log('FAIL exception: ' + (e && e.stack || e));
  fails++;
} finally {
  await browser.close();      // pagehide unkeys, if a check above stopped half way
}
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
