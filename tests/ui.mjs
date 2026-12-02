// The window's own behaviour, checked through the real UI against the stand-in CLI
// (fake-claude.mjs, reached through the stand-in ssh) and transcripts written for the
// purpose. No model calls, the real claude is never started, and the user's own history
// is not read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, root } from './drive.mjs';

const results = [];
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + String(extra).slice(0, 160) : ''}`); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-ui-'));
const userData = path.join(tmp, 'data');
const projects = path.join(tmp, 'projects');
const home = path.join(tmp, 'home');
const journalFile = path.join(tmp, 'journal.jsonl');
const received = path.join(tmp, 'received.jsonl');
for (const d of [userData, path.join(projects, 'C--dev-x'), path.join(home, '.claude', 'projects', '-tmp')]) fs.mkdirSync(d, { recursive: true });
for (const f of [journalFile, received]) fs.writeFileSync(f, '');
const sh = (p) => p.replace(/\\/g, '/');

fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({
  environments: [
    { id: 'local', kind: 'local', name: 'Local' },
    { id: 'ssh-standin', kind: 'ssh', name: 'Stand-in', host: 'fake-host', shell: 'posix', claudeCommand: `'${sh(process.execPath)}' '${sh(path.join(root, 'tests', 'fake-claude.mjs'))}'` },
    { id: 'ssh-bad', kind: 'ssh', name: 'Broken', host: 'unreachable-host' },
  ],
  defaultEnvId: 'ssh-standin', lastFolder: { 'ssh-standin': '/tmp' },
  // Left over from when Bypass was on offer.
  allowBypass: false, defaultMode: 'bypassPermissions',
}));
// Cached, so that no view starts a CLI just to ask for its model list.
const info = (envId) => ({ envId, models: [{ value: 'default', displayName: 'Default', description: 'Default' }], commands: [], version: 'stand-in', defaultModel: null, defaultEffort: null, fetchedAt: Date.now() });
fs.writeFileSync(path.join(userData, 'state.json'), JSON.stringify({ archived: {}, envOf: {}, envInfo: { local: info('local'), 'ssh-standin': info('ssh-standin') } }));

// Transcripts shaped like the rows the CLI writes (2.1.328).
function transcript(sid, cwd, rows) {
  let prev = null;
  return rows.map((o, k) => {
    const uuid = `${sid.slice(0, 8)}-0000-4000-8000-${String(k + 1).padStart(12, '0')}`;
    const line = JSON.stringify({ parentUuid: prev, isSidechain: false, ...o, uuid, timestamp: new Date(Date.UTC(2026, 10, 30, 10, 0, 0) + k * 1000).toISOString(), userType: 'external', cwd, sessionId: sid, version: '2.1.328', gitBranch: 'main' });
    prev = uuid;
    return line;
  }).join('\n') + '\n';
}
const typed = (text) => ({ type: 'user', message: { role: 'user', content: text }, origin: { kind: 'human' }, promptSource: 'typed' });
const said = (content) => ({ type: 'assistant', message: { id: `msg_${Math.random().toString(36).slice(2)}`, role: 'assistant', model: 'claude-fable-5-2', content } });
const text = (t) => said([{ type: 'text', text: t }]);

// 1. What a model sends is not always the shape a view expects; and a reply can name an image on the web.
const ODD = 'aaaaaaaa-1111-4111-8111-111111111111';
fs.writeFileSync(path.join(projects, 'C--dev-x', `${ODD}.jsonl`), transcript(ODD, 'C:\\dev\\x', [
  typed('Odd shapes session'),
  said([{ type: 'tool_use', id: 'toolu_todo', name: 'TodoWrite', input: { todos: 'not a list' } }]),
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_todo', content: 'Todos have been modified' }] }, toolUseResult: { oldTodos: [], newTodos: [] } },
  text('Here is the chart: ![chart](https://example.invalid/pixel.png?q=something-from-the-conversation) and that is all.'),
  // The process was killed here: a call that never got its result.
  said([{ type: 'tool_use', id: 'toolu_cut', name: 'Bash', input: { command: 'sleep 600', description: 'Wait a long time' } }]),
]));
// 2. Long enough to scroll, with something to search for.
const LONG = 'bbbbbbbb-2222-4222-8222-222222222222';
const turns = [typed('Long session for scrolling')];
for (let i = 1; i <= 70; i++) turns.push(text(`Answer ${i}\n\n${i === 33 ? 'The "needle-phrase" is right here.' : 'Nothing to see in this one.'}\n\n- one\n- two\n- three`), typed(`Question ${i}`));
fs.writeFileSync(path.join(projects, 'C--dev-x', `${LONG}.jsonl`), transcript(LONG, 'C:\\dev\\x', turns));
// 3. On the stand-in "remote": renamed, so its first prompt is no longer its title. Its folder
//    begins with a dash, as every project folder does on a POSIX machine.
const ASLEEP = 'cccccccc-3333-4333-8333-333333333333';
fs.writeFileSync(path.join(home, '.claude', 'projects', '-tmp', `${ASLEEP}.jsonl`), transcript(ASLEEP, '/tmp', [typed('Tidy the build scripts'), text('Ready when you are.')]) + JSON.stringify({ type: 'custom-title', customTitle: 'Renamed remote session', sessionId: ASLEEP }) + '\n');

const env = {
  MYCLAUDE_SSH: process.execPath,
  MYCLAUDE_SSH_ARGS: JSON.stringify([path.join(root, 'tests', 'fake-ssh.mjs')]),
  MYCLAUDE_PROJECTS_DIR: projects,
  MYCLAUDE_CLAUDE: path.join(tmp, 'no-claude-here.exe'),
  HOME: sh(home), // the stand-in "remote" is this machine, with a home folder of its own
  FAKE_CLAUDE_LOG: received,
  FAKE_CLAUDE_JOURNAL: journalFile,
  MYCLAUDE_QUIET: '', // notifications are part of what is checked; see watchMain
};

let app, page, shot;
const count = (sel) => page.locator(sel).count();
const chatText = () => page.textContent('.chat-col');
const say = async (t) => { await page.fill('[data-testid="composer-input"]', t); await page.keyboard.press('Enter'); };
const idle = (ms = 30_000) => page.waitForFunction(() => !document.querySelector('[data-testid="activity"]') && !document.querySelector('[data-testid="stop"]') && !!document.querySelector('[data-testid="send"]'), null, { timeout: ms });
const sawText = (re, ms = 30_000) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector('.chat-col')?.textContent || ''), re.source, { timeout: ms });
const replies = (n, ms = 30_000) => page.waitForFunction((n) => document.querySelectorAll('[data-testid="assistant-msg"]').length >= n, n, { timeout: ms });
const journal = () => fs.readFileSync(journalFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const sent = () => fs.readFileSync(received, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const until = async (fn, ms = 15_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
const openRow = (title) => page.locator('[data-testid="session-row"]').filter({ hasText: title }).first().click();

// Notifications are recorded instead of shown, and the window is in the background when the test says so.
const watchMain = () => app.evaluate(({ Notification, BrowserWindow }) => {
  globalThis.__toasts = [];
  globalThis.__flashes = 0;
  globalThis.__front = true;
  Notification.prototype.show = function () { globalThis.__toasts.push({ title: this.title, body: this.body }); };
  const w = BrowserWindow.getAllWindows()[0];
  const flash = w.flashFrame.bind(w);
  w.isFocused = () => globalThis.__front;
  w.flashFrame = (on) => { if (on) globalThis.__flashes++; flash(on); };
});
const background = (yes) => app.evaluate((_e, yes) => { globalThis.__front = !yes; }, yes);
const toasts = () => app.evaluate(() => ({ list: globalThis.__toasts, flashes: globalThis.__flashes }));

try {
  // ------------------------------------------------------------------ a slow start
  ({ app, page, shot } = await launch({ userData, env: { ...env, FAKE_CLAUDE_INIT_DELAY: '2500' } }));
  await watchMain();
  await page.waitForSelector('[data-testid="composer-input"]', { timeout: 30_000 });

  const s0 = await page.evaluate(() => window.api.getSettings());
  check('a saved Bypass default does not outlive the setting that offers it', s0.defaultMode === 'default' && (await page.textContent('[data-testid="mode-picker"]')).includes('Manual'), `${s0.defaultMode} / ${await page.textContent('[data-testid="mode-picker"]')}`);
  check('the user is greeted by a name worked out once', typeof s0.displayName === 'string' && s0.displayName.length > 0 && JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).displayName === s0.displayName, s0.displayName);

  await page.waitForSelector('[data-testid="env-error"]', { timeout: 60_000 });
  const warn = page.locator('[data-testid="env-error"]');
  check('an environment that cannot be reached says so in the sidebar', (await warn.textContent()).includes('Broken') && /resolve hostname/i.test(await warn.getAttribute('title')), await warn.getAttribute('title'));

  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="session-row"]')].some((r) => r.textContent.includes('Renamed remote session')), null, { timeout: 60_000 });
  check('a session in a folder that begins with a dash is listed', true);

  await say('echo: The first reply');
  await page.waitForSelector('[data-testid="chat"]', { timeout: 20_000 });
  const early = await page.waitForFunction(() => document.querySelectorAll('[data-testid="user-msg"]').length === 1 && /Starting Claude/.test(document.querySelector('[data-testid="activity"]')?.textContent || ''), null, { timeout: 2000 }).then(() => true, () => false);
  check('a new session shows what was typed while the CLI is still starting', early);
  await replies(1);
  await idle();
  check('and shows it once, after the CLI has repeated it back', (await count('[data-testid="user-msg"]')) === 1 && (await count('[data-testid="assistant-msg"]')) === 1);
  await app.close();
  app = null;

  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'state.json'), 'utf8')).window;
  check('where the window was is remembered', saved && saved.width >= 760 && saved.height >= 520 && typeof saved.maximized === 'boolean', JSON.stringify(saved));

  // ------------------------------------------------------------------ the rest, with a CLI that starts at once
  ({ app, page, shot } = await launch({ userData, env }));
  await watchMain();
  await page.waitForSelector('[data-testid="composer-input"]', { timeout: 30_000 });

  await say('echo: hello there');
  await page.waitForSelector('[data-testid="chat"]', { timeout: 20_000 });
  await replies(1);
  await idle();
  const liveId = (await page.evaluate(() => window.api.liveStatuses()))[0].sessionId;

  // --- told about it when the window is in the background, and only then
  await say('echo: seen while watching');
  await replies(2);
  await idle();
  check('nothing is said while the window has the focus', (await toasts()).list.length === 0, JSON.stringify(await toasts()));
  await background(true);
  await say('echo: finished in the background');
  await replies(3);
  await idle();
  let t = await toasts();
  check('a finished turn is announced when the window is in the background', t.list.length === 1 && t.list[0].body === 'Claude has finished.' && t.list[0].title === 'echo: hello there' && t.flashes >= 1, JSON.stringify(t));

  // --- a permission prompt, all the way round
  await say('ask permission');
  await page.waitForSelector('[data-testid="permission-card"]', { timeout: 30_000 });
  t = await toasts();
  check('a permission request is announced with what it is for', t.list.length === 2 && t.list[1].body === 'Waiting for your permission: Push the branch', JSON.stringify(t.list[1]));
  check('the permission card shows the command', /git push/.test(await page.textContent('[data-testid="permission-card"]')));
  // The card comes with the status; the row it refers to comes with the frames, a moment later.
  check('the call is marked as waiting for approval', await sawText(/Waiting for approval/, 5000).then(() => true, () => false));
  await shot('50-permission');
  await page.click('[data-testid="perm-allow"]');
  await sawText(/Pushed\./);
  await idle();
  check('allowing it lets the turn finish', journal().some((j) => j.answer === 'allow' && j.tool === 'Bash'));
  await background(false);

  // --- a request whose input is not the shape its view expects can still be seen and answered
  await say('malformed permission');
  await page.waitForSelector('[data-testid="permission-card"]', { timeout: 30_000 });
  check('a request that cannot be drawn is shown as it came', /not a list/.test(await page.locator('[data-testid="permission-card"] .perm-raw').textContent().catch(() => '')));
  await page.click('[data-testid="perm-deny"]');
  await page.click('[data-testid="perm-deny-confirm"]');
  await sawText(/Understood, I will not\./);
  await idle();
  check('and can still be denied', journal().some((j) => j.answer === 'deny' && j.tool === 'TodoWrite') && (await count('[data-testid="chat"]')) === 1);

  // --- Bypass is not to be had while it is not on offer
  const forced = await page.evaluate(() => window.api.startSession({ envId: 'ssh-standin', cwd: '/tmp', model: null, effort: null, mode: 'bypassPermissions', text: 'echo: forced', attachments: [] }));
  await until(() => journal().some((j) => j.started === forced.sessionId));
  const argv = journal().find((j) => j.started === forced.sessionId)?.argv || [];
  check('a session cannot be started in Bypass while it is not on offer', argv[argv.indexOf('--permission-mode') + 1] === 'default' && !argv.includes('--allow-dangerously-skip-permissions'), argv.join(' ').slice(0, 200));
  const refused = await page.evaluate((id) => window.api.setMode(id, 'bypassPermissions').then(() => 'switched', (e) => e.message), liveId);
  check('nor switched to', /turned off/.test(refused), refused);
  await page.evaluate((id) => window.api.stopSession(id), forced.sessionId);

  // --- turning automatic follow-ups off calls off the one that is waiting
  await say('Review this change with a background subagent.');
  await sawText(/Noted the second report/, 60_000);
  await idle();
  await say('Carry on with the fixes.');
  await page.waitForFunction(() => /Continuing automatically \(attempt 1 of 3\)/.test(document.querySelector('[data-testid="activity"]')?.textContent || ''), null, { timeout: 30_000 });
  await page.evaluate(() => window.api.setSettings({ autoContinue: false }));
  const calledOff = await idle(2000).then(() => true, () => false);
  await page.waitForTimeout(4000); // longer than the wait before the first follow-up
  check('switching follow-ups off calls off the one that was waiting', calledOff && !sent().some((m) => m.startsWith('[MyClaude auto-continue]')), `${sent().filter((m) => m.startsWith('[MyClaude auto-continue]')).length} sent`);
  await page.evaluate(() => window.api.setSettings({ autoContinue: true }));

  // --- a window that has reloaded still knows what is running
  await page.reload();
  await page.waitForSelector('[data-testid="home"]', { timeout: 30_000 });
  const active = await page.waitForSelector('[data-testid="active-list"]', { timeout: 10_000 }).then((el) => el.textContent(), () => '');
  check('a reloaded window still lists the session that is running', active.includes('echo: hello there'), active.slice(0, 120));
  await openRow('echo: hello there');
  await sawText(/Understood, I will not\./);
  check('and shows its conversation again', (await count('[data-testid="user-msg"]')) >= 5, `${await count('[data-testid="user-msg"]')} bubbles`);

  // --- two messages sent at once to a session that has no process yet
  await openRow('Renamed remote session');
  await sawText(/Ready when you are\./);
  // Without the copy kept from showing it, waking the session has to fetch the transcript again,
  // as it does whenever the session has changed since it was last looked at. That takes long
  // enough for a second message to arrive before the first has a process to go to.
  fs.rmSync(path.join(userData, 'remote-cache'), { recursive: true, force: true });
  await page.evaluate((id) => Promise.all([window.api.sendMessage(id, 'echo: reply one', []), window.api.sendMessage(id, 'echo: reply two', [])]), ASLEEP);
  await replies(3);
  await idle();
  const started = journal().filter((j) => j.started === ASLEEP);
  check('two messages sent at once wake one process, not two', started.length === 1 && started[0].argv.includes('--resume'), `${started.length} started`);
  check('and both are answered there', /reply one/.test(await chatText()) && /reply two/.test(await chatText()) && (await count('[data-testid="user-msg"]')) === 3, `${await count('[data-testid="user-msg"]')} bubbles`);

  // --- a transcript with things in it a view does not expect
  await openRow('Odd shapes session');
  await sawText(/Here is the chart/);
  check('before there is a process the picker shows what will be used, not what was', !/Fable/.test(await page.textContent('[data-testid="model-picker"]')) && /Fable 5\.2/.test(await page.textContent('[data-testid="right-panel"]')), `${await page.textContent('[data-testid="model-picker"]')} / panel has the model`);
  check('an image on the web is a link, not a request', (await count('.chat-col img')) === 0 && (await count('[data-testid="md-img-link"]')) === 1 && (await page.getAttribute('[data-testid="md-img-link"]', 'href')).startsWith('https://example.invalid/'));
  check('a call cut off without a result is not shown as still running', (await count('.tool[data-tool="Bash"]')) === 1 && (await count('.tool[data-tool="Bash"] .spin')) === 0);
  await page.locator('.tool[data-tool="TodoWrite"] .tool-row').click();
  const contained = await page.waitForSelector('[data-testid="tool-detail-error"]', { timeout: 5000 }).then(() => true, () => false);
  check('a call whose input cannot be drawn says so, and the rest stays', contained && (await count('[data-testid="user-msg"]')) === 1 && (await count('[data-testid="sidebar"]')) === 1);
  await page.locator('.tool[data-tool="TodoWrite"] .tool-row').click();
  check('and its row still closes', (await count('[data-testid="tool-detail-error"]')) === 0);
  await shot('51-odd-shapes');

  // --- search: message text with a quote in it, the keyboard, a first prompt behind a rename
  await page.click('[data-testid="nav-search"]');
  await page.fill('[data-testid="search-input"]', '"needle-phrase"');
  const found = await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="search-row"]')].some((r) => r.textContent.includes('Long session for scrolling') && r.textContent.includes('needle-phrase')), null, { timeout: 15_000 }).then(() => true, () => false);
  check('message text is found when the query has quotes in it', found, (await page.locator('[data-testid="search-row"]').allTextContents()).join(' | '));
  await page.keyboard.press('Enter');
  await sawText(/Answer 70/);
  check('Enter opens the result that is selected', (await page.textContent('[data-testid="chat-title"]')).includes('Long session for scrolling'));
  await page.click('[data-testid="nav-search"]');
  await page.fill('[data-testid="search-input"]', 'tidy the build');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="search-row"]').length > 0, null, { timeout: 5000 }).catch(() => {});
  check('a renamed session is still found by what was first asked in it', (await page.locator('[data-testid="search-row"]').allTextContents()).some((r) => r.includes('Renamed remote session')), (await page.locator('[data-testid="search-row"]').allTextContents()).join(' | '));
  await page.fill('[data-testid="search-input"]', 'needle');
  await page.fill('[data-testid="search-input"]', 'ne');
  await page.waitForTimeout(1200);
  check('the search does not go on saying it is searching', !/Searching message text/.test(await page.textContent('[data-testid="search"]')));
  await page.fill('[data-testid="search-input"]', '');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  check('the arrow keys move through the results', (await page.locator('[data-testid="search-row"]').nth(2).getAttribute('class')).includes('on'));
  await page.keyboard.press('Escape');

  // --- back to the latest
  await page.evaluate(() => { document.querySelector('.chat-scroll').scrollTop = 0; });
  const offered = await page.waitForSelector('[data-testid="jump-latest"]', { timeout: 5000 }).then(() => true, () => false);
  await page.click('[data-testid="jump-latest"]').catch(() => {});
  const back = await page.waitForFunction(() => { const el = document.querySelector('.chat-scroll'); return el.scrollHeight - el.scrollTop - el.clientHeight < 80 && !document.querySelector('[data-testid="jump-latest"]'); }, null, { timeout: 5000 }).then(() => true, () => false);
  check('scrolling up offers a way back to the latest', offered && back);

  // --- Customize: Escape keeps what was typed, like every other way out
  await page.click('[data-testid="nav-settings"]');
  await page.fill('[data-testid="display-name"]', 'Zed');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-testid="settings"]', { state: 'detached', timeout: 5000 });
  check('Escape in Customize keeps what was typed', (await page.evaluate(() => window.api.getSettings())).displayName === 'Zed', (await page.evaluate(() => window.api.getSettings())).displayName);

  // --- history made somewhere else shows up when the window comes back to the front
  const LATE = 'dddddddd-4444-4444-8444-444444444444';
  fs.writeFileSync(path.join(projects, 'C--dev-x', `${LATE}.jsonl`), transcript(LATE, 'C:\\dev\\x', [typed('Started in a terminal meanwhile'), text('Hello from the terminal.')]));
  await page.waitForTimeout(4200); // the window is not asked to look more often than this
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].emit('focus'));
  const appeared = await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="session-row"]')].some((r) => r.textContent.includes('Started in a terminal meanwhile')), null, { timeout: 10_000 }).then(() => true, () => false);
  check('a session started elsewhere appears when the window comes back to the front', appeared);

  // --- @ completion lists the folder without holding everything else up
  const files = await page.evaluate((cwd) => window.api.fileSuggestions('local', cwd, 'packa'), root);
  check('files are offered for @', files.includes('package.json') && !files.some((f) => f.startsWith('node_modules/')), JSON.stringify(files.slice(0, 4)));
} catch (e) {
  console.log('ERROR', e.message.split('\n')[0]);
  await shot?.('95-ui-error');
  results.push(false);
}
await app?.close();
console.log(results.every(Boolean) ? 'ALL PASSED' : 'SOME FAILED');
process.exit(results.every(Boolean) ? 0 : 1);
