// End-to-end test in a real browser (Chromium via Playwright) against a real native MeshCore
// peer (`meshcore run`, built from crates/meshcore-cli). Two isolated browser contexts are two
// peers; browsers cannot listen, so they sync through the native peer.
//
// Fails loudly (non-zero exit) when Playwright, Chromium, dist/ or the native binary is
// missing. Never skips. Usage: npm run build && npm run e2e
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '../serve.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, '..');
const repo = resolve(app, '../..');
const shots = join(here, 'screenshots');
const tmpOut = join(here, '.tmp');

function fail(msg) {
  console.error(`\ne2e: FAIL: ${msg}`);
  process.exit(1);
}

// ---------------------------------------------------------------- prerequisites
function loadPlaywright() {
  for (const base of [import.meta.url, '/opt/node-tools/node_modules/']) {
    try {
      return createRequire(base)('playwright');
    } catch {
      /* try next */
    }
  }
  return null;
}
const pw = loadPlaywright();
if (!pw) fail('Playwright is not resolvable (neither from this package nor /opt/node-tools/node_modules/playwright).');
if (!existsSync(join(app, 'dist/index.html')) || !existsSync(join(app, 'dist/app.js'))) fail('dist/ is missing: run `npm run build` first.');

let BIN = process.env.MESHCORE_BIN ?? join(process.env.CARGO_TARGET_DIR ?? join(repo, 'target'), 'debug/meshcore');
if (!process.env.MESHCORE_BIN) {
  console.log('e2e: building the native peer (cargo build --locked -p meshcore-cli)…');
  const r = spawnSync('cargo', ['build', '--locked', '-p', 'meshcore-cli'], { cwd: repo, stdio: 'inherit' });
  if (r.status !== 0) fail('cargo build -p meshcore-cli failed (needed for the native peer).');
}
if (!existsSync(BIN)) fail(`native peer binary not found at ${BIN}`);

// ---------------------------------------------------------------- helpers
const T = 30_000;
async function until(what, f, ms = T) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await f();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out after ${ms} ms: ${what}${last ? ` (last error: ${last.message})` : ''}`);
}
function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
}
let step = 0;
function ok(msg) {
  console.log(`  ok ${++step} - ${msg}`);
}

/** Native peer driven over its JSON-lines REPL (see tests/interop/rust-ts.test.ts). */
class NativePeer {
  constructor(args) {
    this.stderr = '';
    this.next = 1;
    this.pending = new Map();
    this.proc = spawn(BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-4000);
    });
    this.exited = new Promise((r) => this.proc.on('exit', r));
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.proc.on('exit', (c) => rejectReady(new Error(`native peer exited early (${c}): ${this.stderr}`)));
      createInterface({ input: this.proc.stdout }).on('line', (line) => {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.ready) resolveReady(m.ready);
        else if (m.id !== undefined && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) p.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { code: m.error.code }));
          else p.resolve(m.result);
        }
      });
    });
  }
  call(method, args = {}) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ id, method, args })}\n`);
    });
  }
  async stop() {
    if (this.proc.exitCode !== null) return;
    this.proc.stdin.end('quit\n');
    const t = setTimeout(() => this.proc.kill('SIGKILL'), 3000);
    await this.exited;
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------- run
const dataDir = await mkdtemp(join(tmpdir(), 'meshcore-e2e-'));
const port = await freePort();
const nativeArgs = ['--data', dataDir, '--ws-listen', `127.0.0.1:${port}`, 'run'];
let native = null;
let browser = null;
let server = null;
let pa = null;
let pb = null;

async function main() {
  try {
    browser = await pw.chromium.launch();
  } catch (e) {
    fail(`Chromium could not be launched: ${e.message}`);
  }
  server = await serveStatic(join(app, 'dist'));
  const url = `http://127.0.0.1:${server.address().port}/`;
  await mkdir(shots, { recursive: true });
  await mkdir(tmpOut, { recursive: true });
  console.log(`e2e: app at ${url}, native peer on ws://127.0.0.1:${port}, data ${dataDir}`);

  native = new NativePeer(nativeArgs);
  const ready = await native.ready;
  if (!ready.listen.includes(`ws://127.0.0.1:${port}`)) throw new Error(`unexpected listen addrs ${JSON.stringify(ready.listen)}`);
  ok('native peer started');

  const ctxOpts = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, acceptDownloads: true };
  const ca = await browser.newContext(ctxOpts);
  const cb = await browser.newContext(ctxOpts);
  pa = await ca.newPage();
  pb = await cb.newPage();
  for (const [n, p] of [['A', pa], ['B', pb]]) {
    p.on('pageerror', (e) => console.error(`[${n} pageerror] ${e.message}`));
    p.on('console', (m) => {
      // Refused WebSocket dials are expected while the native peer is down (reconnect backoff).
      if (m.type() === 'error' && !m.text().includes('ERR_CONNECTION_REFUSED')) console.error(`[${n} console.error] ${m.text()}`);
    });
  }
  await Promise.all([pa.goto(url), pb.goto(url)]);
  const peerA = await (await pa.getByTestId('peer-id')).inputValue();
  const peerB = await (await pb.getByTestId('peer-id')).inputValue();
  if (!/^[0-9a-f]{64}$/.test(peerA) || !/^[0-9a-f]{64}$/.test(peerB) || peerA === peerB) throw new Error('peer ids not shown / not distinct');
  ok('two isolated browser peers show their peer ids');

  // ---- (a) native creates + invites; both browsers join through the UI
  const { ws } = await native.call('create_workspace', { name: 'Acme Team' });
  const { ticket: ticketA } = await native.call('invite', { ws, peer: peerA, role: 'writer' });
  const { ticket: ticketB } = await native.call('invite', { ws, peer: peerB, role: 'writer' });
  for (const [p, t] of [[pa, ticketA], [pb, ticketB]]) {
    await p.getByTestId('join-ticket').fill(t);
    await p.getByTestId('join-submit').click();
  }
  for (const p of [pa, pb]) {
    await p.locator('[data-testid=ws-item]', { hasText: 'Acme Team' }).waitFor({ timeout: T });
    await p.getByTestId('role-badge').filter({ hasText: 'writer' }).waitFor({ timeout: T });
    await p.getByTestId('conn-status').filter({ hasText: '1 peer connected' }).waitFor({ timeout: T });
  }
  ok('A and B joined via ticket pasted in the UI and synced from the native peer');

  // A creates a project and a task; B sees it.
  await pa.getByTestId('project-name').fill('Website');
  await pa.getByTestId('project-create').click();
  await pa.getByTestId('task-title-new').fill('Ship landing page');
  await pa.getByTestId('task-create').click();
  await pa.getByTestId('task-title-new').fill('Write release notes');
  await pa.getByTestId('task-create').click();
  await pa.getByTestId('task-title-new').fill('Design review');
  await pa.getByTestId('task-create').click();
  const cardB = pb.locator('[data-testid=task-card][data-title="Ship landing page"]');
  await cardB.waitFor({ timeout: T });
  for (const t of ['Write release notes', 'Design review']) await pb.locator(`[data-testid=task-card][data-title="${t}"]`).waitFor({ timeout: T });
  // A moves two tasks with the keyboard-accessible buttons (for a varied board).
  await pa.locator('[data-testid=task-card][data-title="Write release notes"]').getByTestId('move-right').click();
  await pa.locator('[data-testid=column-in_progress] [data-title="Write release notes"]').waitFor({ timeout: T });
  for (let i = 0; i < 2; i++) {
    await pa.locator('[data-testid=task-card][data-title="Design review"]').getByTestId('move-right').click();
    await pa.locator(`[data-testid=column-${i === 0 ? 'in_progress' : 'review'}] [data-title="Design review"]`).waitFor({ timeout: T });
  }
  ok('three tasks created back-to-back by A appear on B’s board; A moved two with buttons');

  // B moves it: keyboard-accessible button (todo -> in progress), then drag-and-drop to done.
  await cardB.getByTestId('move-right').click();
  await pb.locator('[data-testid=column-in_progress] [data-title="Ship landing page"]').waitFor({ timeout: T });
  await pb.locator('[data-testid=column-in_progress] [data-title="Ship landing page"]').dragTo(pb.getByTestId('column-done'));
  await pa.locator('[data-testid=column-done] [data-title="Ship landing page"]').waitFor({ timeout: T });
  ok('B moved the task (button, then drag-and-drop) to Done; A sees it in Done');

  // Concurrent description edits converge.
  for (const p of [pa, pb]) {
    await p.getByRole('button', { name: 'Open task Ship landing page' }).click();
    await p.getByTestId('task-description').waitFor();
  }
  await Promise.all([pa.getByTestId('task-description').click(), pb.getByTestId('task-description').click()]);
  const sa = 'Alpha 🌍 from A. ';
  const sb = 'Beta 🚀 from B. ';
  await Promise.all([pa.keyboard.type(sa, { delay: 15 }), pb.keyboard.type(sb, { delay: 15 })]);
  const converged = async () => {
    const [a, b] = await Promise.all([pa.getByTestId('task-description').inputValue(), pb.getByTestId('task-description').inputValue()]);
    return a === b && [...a].length === [...sa].length + [...sb].length ? a : null;
  };
  const text1 = await until('A and B descriptions converge after concurrent typing', converged);
  if ([...text1].sort().join('') !== [...(sa + sb)].sort().join('')) throw new Error(`converged text lost characters: ${JSON.stringify(text1)}`);
  // Second round at different positions: A appends at the end, B prepends at the start.
  await pa.getByTestId('task-description').press('Control+End');
  await pb.getByTestId('task-description').press('Control+Home');
  await Promise.all([pa.keyboard.type('[end by A]', { delay: 15 }), pb.keyboard.type('[start by B] ', { delay: 15 })]);
  const text2 = await until('descriptions converge after the second concurrent round', async () => {
    const [a, b] = await Promise.all([pa.getByTestId('task-description').inputValue(), pb.getByTestId('task-description').inputValue()]);
    return a === b && a.startsWith('[start by B] ') && a.endsWith('[end by A]') ? a : null;
  });
  const tasksList = await native.call('list', { ws, coll: 'tasks' });
  const taskId = tasksList.find((t) => t.fields.title === 'Ship landing page').id;
  const nativeText = await until('native peer has the same description', async () => {
    const r = await native.call('text', { ws, coll: 'tasks', id: taskId, field: 'description' });
    return r.text === text2 ? r.text : null;
  });
  ok(`concurrent description edits converged identically on A, B and native (${JSON.stringify(nativeText)})`);

  // Comments.
  await pb.getByTestId('comment-input').fill('Looks good to me 👍');
  await pb.getByTestId('comment-add').click();
  await pa.getByTestId('comments').getByText('Looks good to me 👍').waitFor({ timeout: T });
  ok('comment by B appears for A');

  // Attachment: A uploads (300 KiB, more than one 256 KiB blob chunk).
  const bytes = randomBytes(300 * 1024);
  await pa.getByTestId('attachment-input').setInputFiles({ name: 'spec.bin', mimeType: 'application/octet-stream', buffer: bytes });
  const attA = pa.locator('[data-testid=attachment]', { hasText: 'spec.bin' });
  await attA.waitFor({ timeout: T });
  const hash = await attA.getAttribute('data-hash');
  const attB = pb.locator('[data-testid=attachment]', { hasText: 'spec.bin' });
  await attB.waitFor({ timeout: T });
  // Blobs are pulled on demand from connected members; B only talks to the native peer, which
  // does not have the bytes yet: the UI must say so clearly.
  await attB.getByTestId('attachment-download').click();
  await pb.locator('[data-testid=alerts] [data-code=not_found]').waitFor({ timeout: T });
  await pb.locator('[data-testid=alerts] button', { hasText: 'Dismiss' }).first().click();
  // The native relay pins the blob (pulls it from A), then B downloads identical bytes.
  await native.call('blob_fetch', { ws, hash });
  const [dl] = await Promise.all([pb.waitForEvent('download', { timeout: T }), attB.getByTestId('attachment-download').click()]);
  const got = await readFile(await dl.path());
  if (dl.suggestedFilename() !== 'spec.bin' || !got.equals(bytes)) throw new Error('downloaded attachment differs from the upload');
  ok(`attachment uploaded by A downloaded by B with identical bytes (${got.length} bytes, hash ${hash.slice(0, 12)}…)`);

  // Pages: nested tree + collaborative body.
  await pa.getByTestId('nav-pages').click();
  const newPageSelected = (n) =>
    until(`new page #${n} selected`, async () => (await pa.locator('.crumbs li').count()) === n && (await pa.getByTestId('page-title').inputValue()) === 'Untitled page');
  await pa.getByTestId('page-new').click();
  await newPageSelected(1);
  await pa.getByTestId('page-title').fill('Team handbook');
  await pa.getByTestId('page-title').press('Enter');
  await pa.getByTestId('page-body').click();
  await pa.keyboard.type('Welcome to Acme! 🎉\nHow we work: small PRs, kind reviews.', { delay: 5 });
  await pa.locator('[data-testid=page-body][data-sync=idle]').waitFor();
  await pa.getByTestId('page-new-child').click();
  await newPageSelected(2);
  await pa.getByTestId('page-title').fill('Onboarding');
  await pa.getByTestId('page-title').press('Enter');
  await pa.getByTestId('page-body').click();
  await pa.keyboard.type('Day 1: get invited with your peer id.', { delay: 5 });
  await pb.getByTestId('nav-pages').click();
  await pb.locator('.pagetree > li > ul > li [data-testid=page-link]', { hasText: 'Onboarding' }).waitFor({ timeout: T });
  await pb.getByTestId('page-link').filter({ hasText: 'Team handbook' }).click();
  await until('B sees the handbook body', async () => (await pb.getByTestId('page-body').inputValue()).includes('kind reviews.'));
  ok('nested page tree and page body synced to B');

  // Search and activity.
  await pa.getByTestId('search').fill('kind reviews');
  await pa.getByTestId('search-results').getByText('Team handbook').waitFor({ timeout: T });
  await pa.getByTestId('search').fill('Alpha');
  await pa.getByTestId('search-results').getByText('Ship landing page').waitFor({ timeout: T });
  await pa.getByTestId('search').fill('');
  await pa.getByTestId('nav-activity').click();
  await pa.getByTestId('activity').getByText('created the workspace').waitFor({ timeout: T });
  ok('search finds page bodies and task descriptions; activity feed shows history');

  // Screenshots (board + page).
  await pa.getByTestId('nav-pages').click();
  await pa.getByTestId('page-link').filter({ hasText: 'Team handbook' }).click();
  await pa.screenshot({ path: join(shots, 'page.png') });
  await pa.getByTestId('nav-board').click();
  await pa.locator('[data-testid=task-card]').first().waitFor();
  await pa.screenshot({ path: join(shots, 'board.png') });

  // Native owner downgrades B to reader: B's UI reflects it and the SDK refuses B's edits.
  await native.call('set_role', { ws, peer: peerB, role: 'reader' });
  await pb.getByTestId('role-badge').filter({ hasText: 'reader' }).waitFor({ timeout: T });
  await pb.getByTestId('nav-board').click();
  const doneCardB = pb.locator('[data-testid=column-done] [data-title="Ship landing page"]');
  await doneCardB.waitFor({ timeout: T });
  if ((await doneCardB.getByTestId('move-left').getAttribute('aria-disabled')) !== 'true') throw new Error('move button not marked disabled for a reader');
  // aria-disabled buttons stay focusable: activate it from the keyboard like a user would.
  await doneCardB.getByTestId('move-left').focus();
  await pb.keyboard.press('Enter');
  const alert = pb.locator('[data-testid=alerts] [data-code=not_authorized]');
  await alert.waitFor({ timeout: T });
  const alertText = await alert.innerText();
  if (!/not_authorized/.test(alertText) || !/reader/.test(alertText)) throw new Error(`unclear refusal message: ${alertText}`);
  await doneCardB.getByRole('button', { name: 'Open task Ship landing page' }).click();
  if (!(await pb.getByTestId('task-description').evaluate((el) => el.readOnly))) throw new Error('description editable for a reader');
  await pb.screenshot({ path: join(shots, 'reader-refused.png') });
  await new Promise((r) => setTimeout(r, 500));
  if ((await pa.locator('[data-testid=column-done] [data-title="Ship landing page"]').count()) !== 1) throw new Error('refused move leaked to A');
  ok(`after downgrade B is read-only and its edit is refused: "${alertText.replace(/\s*Dismiss$/, '')}"`);

  // ---- (b) offline: stop the native peer; A edits offline, reloads, native restarts, B gets it
  await native.stop();
  for (const p of [pa, pb]) await p.getByTestId('conn-status').filter({ hasText: 'Offline' }).waitFor({ timeout: T });
  ok('native peer stopped; both browsers show offline');
  await pa.getByTestId('task-title-new').fill('Offline task 📴');
  await pa.getByTestId('task-create').click();
  await pa.getByRole('button', { name: 'Open task Ship landing page' }).click();
  await pa.getByTestId('task-description').press('Control+End');
  await pa.keyboard.type(' +offline edit', { delay: 10 });
  const offlineText = await until('A offline edit applied locally', async () => {
    const v = await pa.getByTestId('task-description').inputValue();
    return v.endsWith('+offline edit') ? v : null;
  });
  // Wait until the editor reports its edits written to the local store ("Saved locally").
  await pa.locator('[data-testid=task-description][data-sync=idle]').waitFor({ timeout: T });
  await pa.reload();
  await pa.getByTestId('task-description').waitFor({ timeout: T });
  if ((await pa.getByTestId('task-description').inputValue()) !== offlineText) throw new Error('offline edit lost after reload');
  await pa.locator('[data-testid=task-card][data-title="Offline task 📴"]').waitFor({ timeout: T });
  ok('A edited offline and the edits survived a page reload (IndexedDB)');

  native = new NativePeer(nativeArgs);
  await native.ready;
  for (const p of [pa, pb]) await p.getByTestId('conn-status').filter({ hasText: '1 peer connected' }).waitFor({ timeout: T });
  await pb.locator('[data-testid=task-card][data-title="Offline task 📴"]').waitFor({ timeout: T });
  await until('B receives A’s offline description edit', async () => (await pb.getByTestId('task-description').inputValue()) === offlineText);
  ok('native peer restarted on the same data dir and port; A’s offline edits reached B');

  // ---- (c) workspace created in a browser, shared through the native peer as relay
  await pa.getByTestId('ws-name').fill('Side project');
  await pa.getByTestId('ws-create').click();
  await pa.getByTestId('role-badge').filter({ hasText: 'owner' }).waitFor({ timeout: T });
  await pa.getByTestId('project-name').fill('Experiments');
  await pa.getByTestId('project-create').click();
  await pa.getByTestId('task-title-new').fill('Try relay tickets');
  await pa.getByTestId('task-create').click();
  await pa.getByTestId('nav-members').click();
  // 1. Invite the native peer itself (it is not a member yet, so the ticket names this browser,
  //    which the native peer is already connected to).
  await pa.getByTestId('invite-peer').fill(ready.peer_id);
  await pa.getByTestId('invite-role').selectOption('reader');
  await pa.getByTestId('invite-submit').click();
  const relayJoinTicket = await until('ticket for the native peer', async () => pa.getByTestId('invite-ticket').inputValue());
  const { ws: ws2 } = await native.call('join', { ticket: relayJoinTicket });
  await until('native peer synced the browser-created workspace', async () => {
    const l = await native.call('workspaces');
    return l.some((w) => w.ws === ws2 && w.name === 'Side project');
  });
  // 2. Invite B: the ticket now points at the relay (a connected member) and its address.
  await pa.locator('tr[data-peer] td', { hasText: 'reader' }).first().waitFor({ timeout: T });
  await pa.getByTestId('invite-peer').fill(peerB);
  await pa.getByTestId('invite-role').selectOption('writer');
  await pa.getByTestId('invite-submit').click();
  const ticketB2 = await until('relay ticket for B', async () => {
    const t = await pa.getByTestId('invite-ticket').inputValue();
    return t !== relayJoinTicket ? t : null;
  });
  await pb.getByTestId('join-ticket').fill(ticketB2);
  await pb.getByTestId('join-submit').click();
  await pb.locator('[data-testid=ws-item]', { hasText: 'Side project' }).waitFor({ timeout: T });
  await pb.getByTestId('role-badge').filter({ hasText: 'writer' }).waitFor({ timeout: T });
  await pb.locator('[data-testid=task-card][data-title="Try relay tickets"]').waitFor({ timeout: T });
  ok('workspace created in browser A reached browser B through the native relay (relay ticket)');
}

let code = 0;
try {
  await main();
  console.log(`\ne2e: PASS (${step} checks). Screenshots in ${shots}`);
} catch (e) {
  code = 1;
  console.error(`\ne2e: FAIL: ${e.stack ?? e}`);
  if (native?.stderr) console.error(`native stderr (tail):\n${native.stderr}`);
  for (const [n, p] of [['A', pa], ['B', pb]]) {
    if (!p) continue;
    await p.screenshot({ path: join(tmpOut, `failure-${n}.png`) }).catch(() => {});
    const alerts = await p.locator('[data-testid=alerts]').innerText({ timeout: 1000 }).catch(() => '(none)');
    const live = await p.getByTestId('live').innerText({ timeout: 1000 }).catch(() => '');
    console.error(`[${n}] alerts: ${alerts}\n[${n}] live: ${live}`);
  }
  console.error(`failure screenshots: ${tmpOut}`);
} finally {
  await native?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  server?.close();
  await rm(dataDir, { recursive: true, force: true }).catch(() => {});
}
process.exit(code);
