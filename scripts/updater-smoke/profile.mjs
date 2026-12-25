// Prepares and checks the user data of an update on a test channel.
//
//   node profile.mjs seed  <app executable> <channel> <version>
//   node profile.mjs check <app executable> <channel> <version> <pid of the updated app>
//
// seed:  sign in, add a course and choose the channel in the baseline app, the
//        way a user does, then close it.
// check: close the updated app, open it again and make sure the user, the
//        course, the channel and the finished setup are still there. Leaves the
//        app open so the caller can take a picture.
//
// The test data has no lectures, so a pass says nothing about recordings,
// subtitles or notes.
//
// Only for the throwaway profile of a GitHub-hosted runner.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

const [mode, executable, channel, version, updatedPid] = process.argv.slice(2);
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.SMOKE_RUNNER === 'github-hosted');
assert(['seed', 'check'].includes(mode) && ['alpha', 'beta'].includes(channel) && existsSync(executable) && version);

const USER = 'smoke';
const COURSE = 'Update Check';
const SETTINGS_KEY = `${USER}::app_settings`;
const dataDir = process.platform === 'win32'
  ? join(process.env.APPDATA, 'com.classnoteai')
  : join(homedir(), 'Library', 'Application Support', 'com.classnoteai');
const setupFile = join(dataDir, 'setup_complete.json');
const attachFile = join(dataDir, 'agent-bridge.json');
const marker = join(process.env.RUNNER_TEMP, 'updater-smoke-course.txt');

let bridge;
async function call(path, body) {
  const response = await fetch(bridge.url + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(`${path} ${JSON.stringify(body)}: ${JSON.stringify(payload).slice(0, 300)}`);
  return payload;
}
const waitFor = (selector) => call('/v1/ui/wait-for', { selector, timeoutMs: 40_000 });
const click = async (selector) => { await waitFor(selector); await call('/v1/ui/click', { selector }); };
const type = async (selector, text) => { await waitFor(selector); await call('/v1/ui/type', { selector, text, clear: true }); };
const agentId = (id) => `[data-agent-id="${id}"]`;
async function clickText(text) {
  for (let i = 0; i < 40; i++) {
    const { state } = await call('/v1/ui/snapshot');
    const found = state?.elements?.find((e) => e.tag === 'button' && `${e.text} ${e.label}`.includes(text));
    if (found) return call('/v1/ui/click', { selector: found.selector });
    await sleep(500);
  }
  throw new Error(`No button "${text}"`);
}

/**
 * A new profile starts on the stable channel. If stable already has a newer
 * version, the app offers it a few seconds after each start, on top of the page.
 * "Later" only lasts until the app closes, so the next start still updates.
 */
async function dismissStableUpdate() {
  for (let i = 0; i < 30; i++) {
    const { state } = await call('/v1/ui/snapshot');
    const later = state?.elements?.find((e) => e.tag === 'button' && e.text === '稍後再說');
    if (later) return call('/v1/ui/click', { selector: later.selector });
    await sleep(500);
  }
}

async function open() {
  rmSync(attachFile, { force: true });
  const app = spawn(executable, [], {
    cwd: dirname(executable),
    env: { ...process.env, CNAI_AGENT_BRIDGE: '1', CNAI_AGENT_BRIDGE_PORT: '0' },
    detached: true,
    stdio: 'ignore',
  });
  app.unref();
  for (let i = 0; i < 240 && !existsSync(attachFile); i++) await sleep(500);
  await sleep(500);
  bridge = JSON.parse(readFileSync(attachFile, 'utf8'));
  const { app: running } = await call('/v1/handshake');
  assert.equal(running.version, version, 'The running app is not the expected version');
  // An action sent before the page has loaded is lost.
  for (let i = 0; (await call('/v1/ui/tree')).source !== 'renderer-dom'; i++) {
    assert(i < 240, 'The page did not load');
    await sleep(500);
  }
  return app;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function close(app) {
  await sleep(8_000); // the web view writes the signed-in user to disk with a delay
  await call('/v1/ui/click', { selector: 'button[aria-label="關閉視窗"]' }).catch(() => {});
  for (let i = 0; i < 40 && app.exitCode === null && app.signalCode === null; i++) await sleep(500);
  if (app.exitCode === null && app.signalCode === null) { app.kill(); await sleep(2_000); }
  rmSync(attachFile, { force: true });
}

function withDatabase(use) {
  const db = new DatabaseSync(join(dataDir, 'classnoteai.db'));
  try { return use(db); } finally { db.close(); }
}
function readSettings(db) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY);
  return row ? JSON.parse(row.value) : {};
}

/** Versions before 0.7.4 cannot pick from a menu through the bridge. Store what their pages would have. */
const writeDirectly = () => withDatabase((db) => {
  const now = new Date().toISOString();
  db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at, user_id) VALUES (?, ?, ?, ?)')
    .run(SETTINGS_KEY, JSON.stringify({ ...readSettings(db), updates: { channel } }), now, USER);
  db.prepare('INSERT INTO courses (id, user_id, title, created_at, updated_at, is_deleted) VALUES (?, ?, ?, ?, ?, 0)')
    .run('update-check', USER, COURSE, now, now);
});

/** Without this file the app shows the first-run setup instead of the courses. */
const verifySetup = () => assert(existsSync(setupFile), 'setup_complete.json is missing');

/** Returns the id of the one course. */
const verify = () => withDatabase((db) => {
  assert.equal(readSettings(db).updates?.channel, channel, 'The update channel is not stored');
  const courses = db.prepare('SELECT id, title, user_id FROM courses').all();
  assert.equal(courses.length, 1, `Expected one course, found ${courses.length}`);
  assert.equal(courses[0].title, COURSE);
  assert.equal(courses[0].user_id, USER);
  return courses[0].id;
});

if (mode === 'seed') {
  const throughTheApp = !/^0\.7\.[0-3]$/.test(version);
  // Skips the first-run setup, which downloads a speech model. Only here: when
  // checking, a missing file has to stay missing.
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(setupFile, '{"complete":true}');
  const app = await open();
  await dismissStableUpdate();
  await type(agentId('auth.username'), USER);
  await click(agentId('auth.submit'));
  await waitFor('button[aria-label="首頁"]');
  if (throughTheApp) {
    await click('button[aria-label="新增課程"]');
    await type('[role="dialog"][aria-label="新增課程"] input[placeholder="例：計算機網路"]', COURSE);
    await click(`${agentId('course.create')}:not([disabled])`);
    await waitFor(`button[aria-label="${COURSE}"]`);
    await click('button[aria-label="個人頁"]');
    await clickText('關於與更新');
    // The page ignores a choice made before the settings have loaded.
    for (let i = 0; withDatabase(readSettings).updates?.channel !== channel; i++) {
      assert(i < 10, 'The app did not store the update channel');
      await type('select', 'stable');
      await type('select', channel);
      await sleep(2_000);
    }
  }
  await close(app);
  if (!throughTheApp) writeDirectly();
  verifySetup();
  writeFileSync(marker, verify());
  console.log(`Signed in to ${version}, added a course and chose the ${channel} channel ${throughTheApp ? 'in the app' : 'in its database'}.`);
} else {
  const pid = Number(updatedPid);
  assert(Number.isInteger(pid) && pid > 1);
  if (alive(pid)) process.kill(pid);
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(500);
  assert(!alive(pid), 'The updated app did not close');
  verifySetup();
  await open();
  // Still signed in: the course is on the home page without a login.
  await waitFor(`button[aria-label="${COURSE}"]`);
  verifySetup();
  assert.equal(verify(), readFileSync(marker, 'utf8'), 'The course was replaced');
  await sleep(3_000);
  console.log(`Opened ${version}: still signed in, same course, still on the ${channel} channel, setup still finished.`);
}
process.exit(0);
