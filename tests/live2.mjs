// Live end-to-end, part 2: plan approval, live model/mode switching, attachments,
// slash and @ pickers, rename, resume after restart, fork. Runs on Haiku.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, root } from './drive.mjs';

const cwd = path.join(root, '.scratch', 'probe-cwd');
fs.mkdirSync(cwd, { recursive: true });
fs.rmSync(path.join(cwd, 'plan-e2e.txt'), { force: true });
fs.writeFileSync(path.join(cwd, 'sample-notes.md'), '# Sample\n\nhello from the probe\n');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-live2-'));
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ lastFolder: { local: cwd }, defaultModel: 'haiku' }));
const RED = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC';

const results = [];
const check = (name, ok, extra = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + String(extra).slice(0, 110) : ''}`); };
let app, page, shot;
const idle = async (ms = 150_000) => { await page.waitForFunction(() => !document.querySelector('[data-testid="activity"]') && !document.querySelector('[data-testid="stop"]') && !!document.querySelector('[data-testid="send"]'), null, { timeout: ms }); };
const say = async (t) => { await page.fill('[data-testid="composer-input"]', t); await page.keyboard.press('Enter'); };
const lastReply = () => page.locator('[data-testid="assistant-msg"]').last().textContent();
const pickMenu = async (testId, label) => { await page.click(`[data-testid="${testId}"]`); await page.locator('.menu-item').filter({ hasText: label }).first().click(); };

try {
  ({ app, page, shot } = await launch({ userData }));
  await page.waitForFunction(() => /Haiku/.test(document.querySelector('[data-testid="model-picker"]')?.textContent || ''), null, { timeout: 60_000 });

  // --- plan mode
  await pickMenu('mode-picker', 'Plan');
  check('mode picker switches to Plan', (await page.textContent('[data-testid="mode-picker"]')).includes('Plan'));
  await say('Make a two-line plan for creating a file named plan-e2e.txt containing the word hi, then immediately call ExitPlanMode with that plan. Do not explore the codebase.');
  await page.waitForSelector('[data-testid="plan-card"]', { timeout: 180_000 });
  await shot('30-plan');
  check('plan card shows the plan', /plan-e2e/.test(await page.textContent('[data-testid="plan-card"]')));
  await page.click('[data-testid="plan-approve"]');
  await idle();
  check('approved plan was carried out', fs.existsSync(path.join(cwd, 'plan-e2e.txt')));
  check('mode moved to Accept edits after approval', (await page.textContent('[data-testid="mode-picker"]')).includes('Accept edits'), await page.textContent('[data-testid="mode-picker"]'));
  const id = await page.evaluate(() => document.querySelector('.side-row.on') && window.api.listSessions().then((l) => l.sort((a, b) => b.updatedAt - a.updatedAt)[0].id));

  // --- live switches (no turn, no cost)
  await pickMenu('model-picker', 'Sonnet 5.5');
  await page.waitForFunction(() => /Sonnet 5\.5/.test(document.querySelector('[data-testid="model-picker"]')?.textContent || ''), null, { timeout: 20_000 });
  check('live model switch', true, await page.textContent('[data-testid="model-picker"]'));
  await pickMenu('model-picker', 'High');
  await page.waitForFunction(() => /High/.test(document.querySelector('[data-testid="model-picker"]')?.textContent || ''), null, { timeout: 20_000 });
  check('live effort switch', true, await page.textContent('[data-testid="model-picker"]'));
  await pickMenu('model-picker', 'Haiku');
  await page.waitForFunction(() => /Haiku/.test(document.querySelector('[data-testid="model-picker"]')?.textContent || ''), null, { timeout: 20_000 });
  await pickMenu('mode-picker', 'Manual');
  await page.waitForFunction(() => /Manual/.test(document.querySelector('[data-testid="mode-picker"]')?.textContent || ''), null, { timeout: 20_000 });
  check('live permission-mode switch', true);

  // --- attachments: an image and a file
  await page.evaluate(([sid, png, file]) => window.api.sendMessage(sid, 'Two questions, answer both in one short line. (1) What single colour fills the attached image? (2) What is the heading word on the first line of the attached file?', [{ kind: 'image', name: 'red.png', dataUrl: 'data:image/png;base64,' + png }, { kind: 'file', name: 'sample-notes.md', path: file }]), [id, RED, path.join(cwd, 'sample-notes.md')]);
  await page.waitForTimeout(800);
  check('image attachment shown in the message', (await page.locator('[data-testid="user-msg"]').last().locator('img').count()) === 1);
  await page.waitForTimeout(1500);
  const card = await Promise.race([page.waitForSelector('[data-testid="permission-card"]', { timeout: 150_000 }).then(() => true), idle().then(() => false)]);
  if (card) { await page.click('[data-testid="perm-allow"]'); await idle(); }
  const att = await lastReply();
  check('image content reached Claude', /red/i.test(att), att);
  check('attached file reached Claude', /sample/i.test(att), att);

  // --- slash and @ pickers
  await page.fill('[data-testid="composer-input"]', '/conte');
  await page.waitForSelector('[data-testid="suggest"]');
  check('slash-command menu', /\/context/.test(await page.textContent('[data-testid="suggest"]')));
  await page.keyboard.press('Enter');
  check('slash completion inserted', (await page.inputValue('[data-testid="composer-input"]')) === '/context ');
  await page.keyboard.press('Enter');
  const ctxOk = await page.waitForFunction(() => /Context Usage/i.test(document.querySelector('.chat-col')?.textContent || ''), null, { timeout: 60_000 }).then(() => true, () => false);
  await idle(60_000);
  check('/context output rendered', ctxOk);
  await page.fill('[data-testid="composer-input"]', 'see @sam');
  await page.waitForSelector('[data-testid="suggest"]');
  check('@file menu', /sample-notes\.md/.test(await page.textContent('[data-testid="suggest"]')));
  await page.keyboard.press('Tab');
  check('@file completion inserted', (await page.inputValue('[data-testid="composer-input"]')) === 'see @sample-notes.md ');
  await page.fill('[data-testid="composer-input"]', '');

  // --- rename while live
  await page.evaluate((sid) => window.api.renameSession(sid, 'E2E renamed session'), id);
  await page.waitForFunction(() => document.querySelector('.side-row.on .side-text')?.textContent === 'E2E renamed session', null, { timeout: 20_000 });
  check('rename shows in the sidebar', true);
  await shot('31-live2');
  await app.close();

  // --- restart: history from disk, then resume by typing
  ({ app, page, shot } = await launch({ userData }));
  await page.locator('[data-testid="session-row"]').filter({ hasText: 'E2E renamed session' }).first().click();
  await page.waitForSelector('[data-testid="user-msg"]', { timeout: 30_000 });
  check('rename persisted in the transcript', true);
  check('history reloads after restart', (await page.locator('[data-testid="user-msg"]').count()) >= 2 && /plan-e2e/.test(await page.textContent('.chat-col')));
  check('past image attachment re-renders', (await page.locator('[data-testid="user-msg"] img').count()) >= 1);
  await shot('32-reloaded');
  const before = await page.locator('[data-testid="assistant-msg"]').count();
  await say('Which file did you create earlier in this conversation? Reply with only the file name.');
  check('resuming shows activity straight away', await page.waitForSelector('[data-testid="activity"]', { timeout: 3000 }).then(() => true, () => false));
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid="assistant-msg"]').length > n, before, { timeout: 150_000 });
  await idle();
  check('resume keeps the conversation', /plan-e2e/.test(await lastReply()), await lastReply());

  // --- fork
  const fork = await page.evaluate((sid) => window.api.forkSession(sid), id);
  await page.evaluate((fid) => window.api.sendMessage(fid, 'Reply with exactly: forked ok', []), fork.sessionId);
  await page.locator('[data-testid="session-row"]').filter({ hasText: '(fork)' }).first().click();
  await page.waitForFunction(() => /forked ok/i.test([...document.querySelectorAll('[data-testid="assistant-msg"]')].pop()?.textContent || ''), null, { timeout: 150_000 });
  check('fork continues independently with shared history', fork.sessionId !== id && /plan-e2e/.test(await page.textContent('.chat-col')));
} catch (e) {
  console.log('ERROR', e.message.split('\n')[0]);
  await shot?.('97-live2-error');
  results.push(false);
}
await app?.close();
console.log(results.every(Boolean) ? 'ALL PASSED' : 'SOME FAILED');
