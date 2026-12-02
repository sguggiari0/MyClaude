// Live end-to-end: a real session through the UI (costs a few cents on Haiku).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, root } from './drive.mjs';

const cwd = path.join(root, '.scratch', 'probe-cwd');
fs.mkdirSync(cwd, { recursive: true });
for (const f of ['e2e-allow.txt', 'e2e-deny.txt']) fs.rmSync(path.join(cwd, f), { force: true });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-live-'));
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ lastFolder: { local: cwd }, defaultModel: 'haiku' }));
const { app, page, shot } = await launch({ userData });
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };
const idle = async (ms = 120_000) => { await page.waitForSelector('[data-testid="send"]', { timeout: ms }); await page.waitForFunction(() => !document.querySelector('[data-testid="activity"]') && !document.querySelector('[data-testid="stop"]'), null, { timeout: ms }); };
const say = async (t) => { await page.fill('[data-testid="composer-input"]', t); await page.keyboard.press('Enter'); };

try {
  await page.waitForFunction(() => /Haiku/.test(document.querySelector('[data-testid="model-picker"]')?.textContent || ''), null, { timeout: 60_000 });
  check('model list loaded from the CLI', true, await page.textContent('[data-testid="model-picker"]'));
  check('folder preselected', (await page.textContent('[data-testid="folder-picker"]')).includes('probe-cwd'));
  await shot('10-home-ready');

  await say('Use the Write tool to create a file named e2e-allow.txt containing the single word hello. Then reply with just: done');
  await page.waitForSelector('[data-testid="chat"]', { timeout: 20_000 });
  check('user message shown immediately', (await page.locator('[data-testid="user-msg"]').count()) === 1);
  await page.waitForSelector('[data-testid="permission-card"]', { timeout: 120_000 });
  await shot('11-permission');
  check('permission card shows the file', (await page.textContent('[data-testid="permission-card"]')).includes('e2e-allow.txt'));
  await page.click('[data-testid="perm-allow"]');
  await idle();
  check('allowed write landed on disk', fs.existsSync(path.join(cwd, 'e2e-allow.txt')));
  check('assistant replied', (await page.locator('[data-testid="assistant-msg"]').count()) >= 1, (await page.locator('[data-testid="assistant-msg"]').last().textContent()).slice(0, 60));
  check('output listed in panel', (await page.textContent('[data-testid="right-panel"]')).includes('e2e-allow.txt'));
  await shot('12-after-allow');

  await say('Use the Write tool to create a file named e2e-deny.txt containing hello. If you are not allowed, reply with just: denied');
  await page.waitForSelector('[data-testid="permission-card"]', { timeout: 120_000 });
  await page.click('[data-testid="perm-deny"]');
  await page.click('[data-testid="perm-deny-confirm"]');
  await idle();
  check('denied write did not happen', !fs.existsSync(path.join(cwd, 'e2e-deny.txt')));

  await say('Use the AskUserQuestion tool to ask me one question: "Which colour do you prefer?" with header "Colour" and options Red and Blue. Then reply with just the colour I chose.');
  await page.waitForSelector('[data-testid="question-card"]', { timeout: 120_000 });
  await shot('13-question');
  await page.click('.q-option:has-text("Blue")');
  await page.click('[data-testid="question-submit"]');
  await idle();
  const lastText = await page.locator('[data-testid="assistant-msg"]').last().textContent();
  check('question answer reached Claude', /blue/i.test(lastText), lastText.slice(0, 60));

  // Stop mid-stream, then make sure the session still works.
  await say('Count from 1 to 300, one number per line, each followed by a short poetic phrase.');
  await page.waitForSelector('[data-testid="assistant-msg"].streaming', { timeout: 120_000 });
  await page.waitForTimeout(1200);
  await shot('14-streaming');
  await page.click('[data-testid="stop"]');
  await idle(60_000);
  check('interrupt shows a marker', await page.waitForSelector('.notice.interrupted', { timeout: 10_000 }).then(() => true, () => false));
  await say('Reply with exactly: still alive');
  await idle();
  check('session usable after interrupt', /still alive/i.test(await page.locator('[data-testid="assistant-msg"]').last().textContent()));
  await shot('15-final');
  check('sidebar lists the new session', (await page.locator('.side-row.on .side-text').textContent()).startsWith('Use the Write tool'));
} catch (e) {
  console.log('ERROR', e.message.split('\n')[0]);
  await shot('99-error');
  results.push(false);
}
await app.close();
console.log(results.every(Boolean) ? 'ALL PASSED' : 'SOME FAILED');
