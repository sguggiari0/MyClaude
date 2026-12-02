// Visual pass over screens that need no live session. Read-only against real history.
import { launch } from './drive.mjs';

const { app, page, shot } = await launch({ size: { width: 1500, height: 1000 } });
const log = (...a) => console.log(...a);
try {
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-row"]').length > 5, null, { timeout: 30_000 });
  const list = await page.evaluate(() => window.api.listSessions());
  // A sizeable real session: the one with most content that is not from the probe folder.
  const big = list.filter((m) => !/probe-cwd/.test(m.cwd)).sort((a, b) => b.size - a.size)[2] || list[0];
  log('opening', Math.round(big.size / 1e6) + ' MB session');
  const t0 = Date.now();
  await page.evaluate((id) => window.__open?.(id), big.id);
  await page.locator('[data-testid="session-row"]').filter({ hasText: big.title.slice(0, 18) }).first().click();
  await page.waitForSelector('.chat-col .msg', { timeout: 120_000 });
  log('loaded in', Date.now() - t0, 'ms; rows rendered:', await page.locator('.chat-col > *').count());
  await page.waitForTimeout(600);
  await shot('40-real-bottom');

  // find a code block and an Edit tool, bring them into view
  const code = page.locator('.msg.assistant .codeblock').last();
  if (await code.count()) { await code.scrollIntoViewIfNeeded(); await page.waitForTimeout(300); await shot('41-real-code'); }
  const edit = page.locator('.tool[data-tool="Edit"] .tool-row').last();
  if (await edit.count()) { await edit.scrollIntoViewIfNeeded(); await edit.click(); await page.waitForTimeout(400); await page.locator('.tool.open').last().scrollIntoViewIfNeeded(); await shot('42-real-diff'); }
  const bash = page.locator('.tool[data-tool="Bash"] .tool-row').last();
  if (await bash.count()) { await bash.scrollIntoViewIfNeeded(); await bash.click(); await page.waitForTimeout(300); await shot('43-real-bash'); }
  const think = page.locator('.thinking-row:not([disabled])').last();
  log('expandable thinking blocks:', await page.locator('.thinking-row:not([disabled])').count(), 'empty:', await page.locator('.thinking-row[disabled]').count());
  if (await think.count()) { await think.scrollIntoViewIfNeeded(); await think.click(); await page.waitForTimeout(300); await shot('44-real-thinking'); }

  // grouping
  await page.click('[data-testid="group-menu"]');
  await page.locator('.menu-item').filter({ hasText: 'Folder' }).click();
  await page.waitForTimeout(300);
  log('folder groups:', (await page.locator('.side-group-label').allTextContents()).join(' | '));
  await page.click('[data-testid="group-menu"]');
  await page.locator('.menu-item').filter({ hasText: 'Branch' }).click();
  await page.waitForTimeout(300);
  log('branch groups:', (await page.locator('.side-group-label').allTextContents()).join(' | '));
  await shot('45-group-branch');

  // search
  await page.click('[data-testid="nav-search"]');
  await page.fill('[data-testid="search-input"]', 'parser');
  await page.waitForTimeout(2500);
  log('search results:', await page.locator('.search-row').count());
  await shot('46-search');
  await page.keyboard.press('Escape');

  // settings
  await page.click('[data-testid="nav-settings"]');
  await page.click('[data-testid="env-add"]');
  await page.fill('[data-testid="env-host"]', 'my-workspace.coder');
  await shot('47-settings');
  await page.keyboard.press('Escape');

  // model menu on home
  await page.click('[data-testid="nav-new"]');
  await page.waitForFunction(() => !/Default$/.test(document.querySelector('[data-testid="model-picker"]')?.textContent || 'Default'), null, { timeout: 60_000 }).catch(() => {});
  await page.click('[data-testid="model-picker"]');
  await page.waitForTimeout(300);
  await shot('48-model-menu');
} catch (e) {
  log('ERROR', e.message.split('\n')[0]);
  await shot('96-visual-error');
}
await app.close();
