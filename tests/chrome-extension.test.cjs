// Loads the built Chrome package (build/chrome/speedduck) into a real Chromium and drives it end to end.
// Branded Google Chrome ignores --load-extension; uses Playwright's Chromium or CHROME_PATH (Chrome for Testing / Chromium).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const root = path.resolve(__dirname, '..');
const extension = path.join(root, 'build/chrome/speedduck');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Toolbar popups are real page targets, but Playwright does not list them; talk to them over raw CDP.
async function cdpPage(port, match) {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page' && match(t.url));
    if (!target) await sleep(100);
  }
  assert.ok(target, 'toolbar popup target exists');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let next = 0; const waiting = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next; waiting.set(id, m => m.error ? reject(new Error(m.error.message)) : resolve(m.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expression, label) => {
    for (let i = 0; i < 50; i++) { if (await evaluate(expression)) return; await sleep(100); }
    throw new Error(`timeout: ${label}`);
  };
  return { send, evaluate, waitFor, close: () => ws.close() };
}

const pages = {
  '/watch': '<title>watch</title><video id="v" muted></video><iframe id="f" src="/frame"></iframe>',
  '/frame': '<video id="inner" muted></video>',
  '/other': '<title>other</title><video id="v" muted></video>',
};

(async () => {
  assert.ok(fs.existsSync(path.join(extension, 'manifest.json')), 'run python3 scripts/build-chrome.py first');
  const server = http.createServer((req, res) => {
    const body = pages[new URL(req.url, 'http://x').pathname];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body ? `<!doctype html>${body}` : 'not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'speedduck-chrome-'));
  // Default: Playwright's bundled Chromium (npx playwright install chromium).
  const executable = process.env.CHROME_PATH || chromium.executablePath();
  const chrome = spawn(executable, [
    ...(process.env.HEADED ? [] : ['--headless=new']), '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=1000,700',
    // Ubuntu runners block Chromium's user-namespace sandbox; Playwright passes the same flag.
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  chrome.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
  let port;
  for (let i = 0; i < 300 && !port; i++) {
    try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await sleep(100); }
  }
  assert.ok(port, `Chrome started with DevTools port\n${stderr}`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  try {
    // Chrome for Testing ships its own component workers; find ours by manifest name.
    let worker;
    for (let i = 0; i < 50 && !worker; i++) {
      for (const w of context.serviceWorkers()) if (await w.evaluate(() => chrome.runtime.getManifest().name).catch(() => '') === 'speedduck') worker = w;
      if (!worker) await sleep(100);
    }
    assert.ok(worker, 'speedduck service worker running');
    const id = new URL(worker.url()).host;
    assert.match(id, /^[a-p]{32}$/, 'extension loaded');

    const page = context.pages()[0] ?? await context.newPage();
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(`${origin}/watch`);
    const rates = () => page.evaluate(() => [v.playbackRate, f.contentDocument.getElementById('inner').playbackRate]);
    const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
    const call = (patch) => worker.evaluate(([tab, p]) => update(tab, p), [tabId, patch]);

    // Initial hello: content script reached the worker, page and frame players counted.
    await worker.evaluate(async tab => {
      for (let i = 0; i < 50; i++) { if ((await config(tab)).count >= 2) return; await new Promise(r => setTimeout(r, 100)); }
    }, tabId);
    assert.equal((await worker.evaluate(tab => config(tab), tabId)).count, 2, 'top page and same-origin iframe players detected');

    await call({ rate: 2 });
    await page.waitForTimeout(250);
    assert.deepEqual(await rates(), [2, 2], 'rate applied to page and iframe');
    assert.equal(await worker.evaluate(tab => chrome.action.getBadgeText({ tabId: tab }), tabId), '2×');

    await page.evaluate(() => { v.playbackRate = 1; });
    await page.waitForTimeout(200);
    assert.equal((await rates())[0], 2, 'force lock blocks page resets');

    await page.locator('body').click();
    await page.keyboard.press('Alt+Shift+ArrowUp');
    await page.waitForTimeout(400);
    assert.deepEqual(await rates(), [2.25, 2.25], 'in-page shortcut raises speed');
    assert.equal(await worker.evaluate(tab => chrome.action.getBadgeText({ tabId: tab }), tabId), '2.25');

    await page.goto(`${origin}/other`);
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => v.playbackRate), 1, 'navigation resets speed without tab memory');

    await call({ rate: 1.5 });
    await call({ rememberSite: true });
    await page.reload();
    await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => v.playbackRate), 1.5, 'site memory survives reload');

    // Real popup UI inside the extension origin, against the live worker and tab.
    await page.bringToFront();
    await worker.evaluate(() => chrome.action.openPopup());
    const popup = await cdpPage(port, url => url === `chrome-extension://${id}/popup.html`);
    const text = sel => `document.querySelector(${JSON.stringify(sel)}).textContent`;
    await popup.waitFor(`${text('#status')}.includes('已连接')`, 'popup connected');
    assert.equal(await popup.evaluate(text('#speed-value')), '1.50');
    assert.equal(await popup.evaluate(text('#site-host')), '127.0.0.1');
    assert.equal(await popup.evaluate(`document.getElementById('remember-site').checked`), true);
    const box = await popup.evaluate(`({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight, font: getComputedStyle(document.body).fontFamily, cols: getComputedStyle(document.querySelector('.presets')).gridTemplateColumns.split(' ').length })`);
    assert.ok(box.w <= 400 && box.h <= 600, `popup size ${box.w}×${box.h}`);
    assert.equal(box.cols, 4, 'inline CSS applied under the manifest CSP (four preset columns)');
    if (process.env.PREVIEW_PATH) {
      const shot = await popup.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(process.env.PREVIEW_PATH, Buffer.from(shot.data, 'base64'));
    }
    await popup.evaluate(`document.querySelector('[data-rate="3"]').click()`);
    await popup.waitFor(`${text('#speed-value')} === '3.00'`, 'preset 3x');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => v.playbackRate), 3, 'popup preset reaches the page');
    await popup.evaluate(`document.getElementById('plus').click()`);
    await popup.waitFor(`${text('#speed-value')} === '3.25'`, 'plus');
    await popup.evaluate(`document.getElementById('reset').click()`);
    await popup.waitFor(`${text('#speed-value')} === '1.00'`, 'reset');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => v.playbackRate), 1, 'popup reset reaches the page');
    popup.close();

    // A page cannot change settings by impersonating the popup.
    const spoof = await page.evaluate(() => new Promise(resolve => {
      window.postMessage({ channel: 'speedduck:1', source: 'extension', type: 'config', config: { rate: 9, force: true, pitch: true } }, '*');
      setTimeout(resolve, 200);
    }));
    void spoof;
    assert.equal((await worker.evaluate(tab => config(tab), tabId)).rate, 1, 'page postMessage cannot change stored speed');

    console.log(`PASS: Chrome ${browser.version()} loads build/chrome; page + iframe speed, lock, shortcut, badge, navigation, site memory, real popup`);
  } finally {
    await browser.close().catch(() => {});
    chrome.kill();
    server.close();
    await sleep(300);
    fs.rmSync(profile, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
