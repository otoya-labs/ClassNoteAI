// Checks that a full set of user data survives the update from 0.7.3 or later.
//
//   node data.mjs seed  <app executable> <version> <screenshot folder>
//   node data.mjs check <app executable> <version> <screenshot folder> <pid of the updated app>
//
// seed:  in the starting version, sign in, add two courses with three lectures,
//        restore three interrupted recordings (the app itself writes the audio
//        files and the captions), type notes, switch to the dark theme and close
//        the app. An AI summary, a chat and some settings cannot be made without
//        an AI service, so they are written to the database.
// check: compare every row and every audio file with the state before the update,
//        then open the updated app and look at each lecture.
//
// Prints a table with the numbers before and after. Any difference fails.
//
// Only for the throwaway profile of a GitHub-hosted runner.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

const [mode, executable, version, shots, updatedPid] = process.argv.slice(2);
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.SMOKE_RUNNER === 'github-hosted');
assert(['seed', 'check'].includes(mode) && existsSync(executable) && version && shots);

const USER = 'smoke';
const SETTINGS_KEY = `${USER}::app_settings`;
const dataDir = process.platform === 'win32'
  ? join(process.env.APPDATA, 'com.classnoteai')
  : join(homedir(), 'Library', 'Application Support', 'com.classnoteai');
const audioDir = join(dataDir, 'audio');
const inProgress = join(audioDir, 'in-progress');
const attachFile = join(dataDir, 'agent-bridge.json');
const setupFile = join(dataDir, 'setup_complete.json');
const beforeFile = join(process.env.RUNNER_TEMP, 'updater-smoke-data.json');

const COURSES = [{ title: 'Course A', lectures: 2 }, { title: 'Course B', lectures: 1 }];
const LECTURES = [
  { seconds: 24, captions: 12, note: 'Note one: gradient descent\n- step size\n- 第一堂筆記' },
  { seconds: 15, captions: 7, note: 'Note two: 第二堂筆記 & <tags> "quotes"' },
  { seconds: 9, captions: 5, note: 'Note three: 第三堂筆記' },
];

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
const elements = async () => (await call('/v1/ui/snapshot')).state?.elements ?? [];
const names = (e) => [e.text, e.label].filter(Boolean);
/** Waits for an element. `match` gets the element; throws with what is on the page. */
async function find(what, match, tries = 60) {
  let all = [];
  for (let i = 0; i < tries; i++) {
    all = await elements();
    const found = all.find(match);
    if (found) return found;
    await sleep(500);
  }
  throw new Error(`Not on the page: ${what}. There is: ${all.map((e) => names(e)[0]).join(' | ').slice(0, 900)}`);
}
const button = (name) => (e) => e.tag === 'button' && e.enabled !== false && names(e).some((n) => (name instanceof RegExp ? name.test(n) : n === name));
async function click(name, tries) {
  const { selector } = await find(`button ${name}`, button(name), tries);
  await call('/v1/ui/click', { selector });
  await sleep(1_000);
}
/** The text on the page. Needs 0.7.4 or later. */
const read = async () => (await call('/v1/ui/query', { selector: 'body' })).result.matches.map((m) => m.text).join('\n');
const type = async (selector, text) => {
  await call('/v1/ui/wait-for', { selector, timeoutMs: 40_000 });
  await call('/v1/ui/type', { selector, text, clear: true });
};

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
  for (let i = 0; (await call('/v1/ui/tree')).source !== 'renderer-dom'; i++) {
    assert(i < 240, 'The page did not load');
    await sleep(500);
  }
  return app;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function close(app) {
  await sleep(8_000); // the web view writes to disk with a delay
  await call('/v1/ui/click', { selector: 'button[aria-label="關閉視窗"]' }).catch(() => {});
  for (let i = 0; i < 40 && app.exitCode === null && app.signalCode === null; i++) await sleep(500);
  assert(app.exitCode !== null || app.signalCode !== null, 'The app did not close');
  rmSync(attachFile, { force: true });
}

function withDatabase(use) {
  const db = new DatabaseSync(join(dataDir, 'classnoteai.db'));
  try { return use(db); } finally { db.close(); }
}
const lectureIds = () => withDatabase((db) => db.prepare(
  'SELECT l.id FROM lectures l JOIN courses c ON c.id = l.course_id ORDER BY c.title, l.created_at').all().map((r) => r.id));

/** 16 kHz mono. A quiet tone, different for each lecture. */
function pcm(seconds, hertz) {
  const out = Buffer.alloc(seconds * 16_000 * 2);
  for (let i = 0; i < seconds * 16_000; i++) out.writeInt16LE(Math.round(400 * Math.sin((2 * Math.PI * hertz * i) / 16_000)), i * 2);
  return out;
}

/** Leaves the files of a recording that was cut off, so the app offers to restore it. */
function interruptRecordings() {
  mkdirSync(inProgress, { recursive: true });
  lectureIds().forEach((id, n) => {
    const { seconds, captions } = LECTURES[n];
    writeFileSync(join(inProgress, `${id}.pcm`), pcm(seconds, 220 * (n + 1)));
    writeFileSync(join(inProgress, `${id}.meta.json`), JSON.stringify({ sample_rate: 16_000, channels: 1, started_at: new Date().toISOString() }));
    writeFileSync(join(inProgress, `${id}.transcript.jsonl`), Array.from({ length: captions }, (_, i) => `${JSON.stringify({
      id: `sub-${id}-${i}`, timestamp: i * 1.5, text_en: `Lecture ${n + 1}, sentence ${i + 1}.`, text_zh: `第 ${n + 1} 堂，第 ${i + 1} 句。`,
      type: 'rough', speaker_role: 'unknown', speaker_id: null,
    })}\n`).join(''));
    withDatabase((db) => db.prepare("UPDATE lectures SET status = 'recording', title = ? WHERE id = ?").run(`Lecture ${n + 1}`, id));
  });
}

function writeWhatNeedsAnAiService() {
  const now = new Date().toISOString();
  const [first] = lectureIds();
  withDatabase((db) => {
    db.prepare('INSERT INTO notes (lecture_id, title, content, generated_at, is_deleted) VALUES (?, ?, ?, ?, 0)').run(first, 'Lecture 1',
      JSON.stringify({ summary: '測試摘要：三個重點。', sections: [{ title: '第一節', content: '內容', timestamp: 0 }], qa_records: [] }), now);
    db.prepare('INSERT INTO chat_sessions (id, lecture_id, user_id, title, created_at, updated_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, 0)').run('chat-1', first, USER, 'Chat', now, now);
    for (const [i, role] of ['user', 'assistant'].entries()) {
      db.prepare('INSERT INTO chat_messages (id, session_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(`message-${i}`, 'chat-1', role, `測試訊息 ${i + 1}`, now);
    }
    const settings = JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY).value);
    settings.subtitle = { ...settings.subtitle, font_size: 26, background_opacity: 0.6 };
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(settings), SETTINGS_KEY);
  });
}

const TABLES = ['courses', 'lectures', 'subtitles', 'notes', 'chat_sessions', 'chat_messages', 'settings', 'local_users'];
const KEY = { notes: 'lecture_id', settings: 'key', local_users: 'username' };
/** Everything on disk: each row by its id, and each audio file by its name. */
const readDisk = () => withDatabase((db) => {
  const tables = Object.fromEntries(TABLES.map((table) => [table,
    Object.fromEntries(db.prepare(`SELECT * FROM ${table}`).all().map((row) => [row[KEY[table] ?? 'id'], { ...row }]))]));
  const audio = Object.fromEntries(readdirSync(audioDir).filter((name) => name.endsWith('.wav')).map((name) => {
    const bytes = readFileSync(join(audioDir, name));
    assert.equal(bytes.toString('latin1', 0, 4) + bytes.toString('latin1', 8, 12), 'RIFFWAVE', `${name} is not a sound file`);
    return [name, { sha256: createHash('sha256').update(bytes).digest('hex'), seconds: bytes.readUInt32LE(40) / bytes.readUInt32LE(28) }];
  }));
  return { ...tables, audio };
});

/** Opens a lecture from the home page and reads what the page shows. */
async function readLecture(id, n) {
  const course = n < COURSES[0].lectures ? COURSES[0] : COURSES[1];
  await click('首頁');
  await click(course.title);
  await click(new RegExp(`Lecture ${n + 1}(?!\\d)`));
  await click('筆記');
  await click('✎ 編輯');
  const note = (await find('the notes box', (e) => e.tag === 'textarea' && names(e).includes('我的筆記'))).value;
  await click('✓ 完成');
  return { note };
}

async function dismissUpdate() {
  for (let i = 0; i < 24; i++) {
    const later = (await elements()).find(button('稍後再說'));
    if (later) return call('/v1/ui/click', { selector: later.selector });
    await sleep(500);
  }
}

if (mode === 'seed') {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(setupFile, '{"complete":true}');
  let app = await open();
  await dismissUpdate();
  await type('[data-agent-id="auth.username"]', USER);
  await call('/v1/ui/click', { selector: '[data-agent-id="auth.submit"]' });
  await find('the home page', button('首頁'));
  for (const { title, lectures } of COURSES) {
    await click('新增課程');
    await type('[role="dialog"][aria-label="新增課程"] input[placeholder="例：計算機網路"]', title);
    await click('✦ 建立');
    await find(title, button(title));
    for (let i = 0; i < lectures; i++) {
      await click('首頁');
      await click(title);
      await click('新增 →');
      // It asks first when the course already has an empty lecture.
      if (i > 0) await click('新增空白');
      await find('the recording page', button('● 開始錄音'));
    }
  }
  await click('首頁');
  await click('切換主題');
  await close(app);
  assert.equal(lectureIds().length, LECTURES.length);
  interruptRecordings();

  app = await open();
  await dismissUpdate();
  await click(/全部還原/);
  for (let i = 0; readdirSync(audioDir).filter((f) => f.endsWith('.wav')).length < LECTURES.length; i++) {
    assert(i < 60, 'The recordings were not restored');
    await sleep(500);
  }
  await sleep(2_000);
  for (const [n, id] of lectureIds().entries()) {
    await readLecture(id, n);
    await click('✎ 編輯');
    await type('textarea[aria-label="我的筆記"]', LECTURES[n].note);
    await click('✓ 完成');
  }
  const notes = [];
  for (const [n, id] of lectureIds().entries()) notes.push((await readLecture(id, n)).note);
  assert.deepEqual(notes, LECTURES.map((l) => l.note), 'The notes were not stored');
  await close(app);
  writeWhatNeedsAnAiService();
  const disk = readDisk();
  assert.equal(Object.keys(disk.subtitles).length, LECTURES.reduce((sum, l) => sum + l.captions, 0));
  assert.equal(Object.keys(disk.audio).length, LECTURES.length);
  assert.equal(JSON.parse(disk.settings[SETTINGS_KEY].value).theme, 'dark');
  writeFileSync(beforeFile, JSON.stringify({ disk, notes }));
  console.log(`Prepared ${version}: ${Object.entries(disk).map(([k, v]) => `${k} ${Object.keys(v).length}`).join(', ')}, typed notes ${notes.length}.`);
} else {
  const pid = Number(updatedPid);
  assert(Number.isInteger(pid) && pid > 1);
  if (alive(pid)) process.kill(pid);
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(500);
  assert(!alive(pid), 'The updated app did not close');
  const before = JSON.parse(readFileSync(beforeFile, 'utf8'));
  const problems = [];
  const rows = [];
  const contains = (now, was) => (was && typeof was === 'object'
    ? now && typeof now === 'object' && Object.keys(was).every((k) => contains(now[k], was[k])) : now === was);
  const compare = (moment, after) => {
    for (const [kind, was] of Object.entries(before.disk)) {
      const now = after[kind];
      // Only what was there before: a newer version may add columns, settings and rows of its own.
      const same = Object.keys(was).filter((id) => now[id] && Object.keys(was[id]).every((column) => {
        if (kind === 'settings' && column === 'updated_at') return true;
        if (kind === 'settings' && column === 'value') {
          try { return contains(JSON.parse(now[id].value), JSON.parse(was[id].value)); } catch { /* not JSON */ }
        }
        if (now[id][column] === was[id][column]) return true;
        problems.push(`${moment}: ${kind} ${id} ${column}: ${JSON.stringify(was[id][column])} → ${JSON.stringify(now[id][column])}`);
        return false;
      }));
      const [a, b] = [Object.keys(was).length, Object.keys(now).length];
      rows.push([moment, kind, a, b, same.length]);
      if (a !== b || same.length !== a) problems.push(`${moment}: ${kind} ${a} before, ${b} after, ${same.length} unchanged`);
    }
  };
  assert(existsSync(setupFile), 'setup_complete.json is missing');
  compare('right after the update', readDisk());

  const app = await open();
  await find('the home page without a login', button('首頁'));
  const notes = [];
  for (const [n, id] of lectureIds().entries()) {
    notes.push((await readLecture(id, n)).note);
    await click('雙語');
    await click('逐句');
    const page = await read();
    const shown = Array.from({ length: LECTURES[n].captions }, (_, i) => i + 1)
      .filter((i) => page.includes(`Lecture ${n + 1}, sentence ${i}.`) && page.includes(`第 ${n + 1} 堂，第 ${i} 句。`)).length;
    rows.push(['on screen', `lecture ${n + 1} captions`, LECTURES[n].captions, shown, shown]);
    if (shown !== LECTURES[n].captions) problems.push(`Lecture ${n + 1} shows ${shown} of ${LECTURES[n].captions} captions`);
    await click('展開播放器');
    await sleep(2_000);
    const player = await read();
    const length = `0:${String(LECTURES[n].seconds).padStart(2, '0')}`;
    // The player shows the position, then the length: "00:00 00:24".
    const plays = new RegExp(`錄音播放器[^✕]*00:00\\s*0${length}`).test(player);
    if (!plays) problems.push(`Lecture ${n + 1}: the player does not show ${length}: ${player.slice(-200)}`);
    rows.push(['on screen', `lecture ${n + 1} recording length`, length, plays ? length : 'missing', '']);
    await call('/v1/ui/screenshot', { path: join(shots, `data-lecture-${n + 1}.png`) }).catch(() => {});
  }
  const kept = notes.filter((text, n) => text === before.notes[n]).length;
  rows.push(['on screen', 'typed notes', before.notes.length, notes.length, kept]);
  if (kept !== before.notes.length) problems.push(`Typed notes differ: ${JSON.stringify(notes)}`);
  await close(app);
  compare('after using it', readDisk());

  const table = ['| When | What | Before | After | Unchanged |', '|---|---|---|---|---|', ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
  console.log(table);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${table}\n`);
  for (const problem of problems) console.log(`::error::${problem}`);
  assert.equal(problems.length, 0, 'The data changed');
  console.log(`Opened ${version}: all data from before the update is there.`);
}
process.exit(0);
