// Launches the built app under Playwright for end-to-end checks.
import { _electron as electron } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const shots = path.join(root, 'test-results');
fs.mkdirSync(shots, { recursive: true });

export async function launch({ userData, env = {}, size = { width: 1380, height: 900 } } = {}) {
  const dir = userData || fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-test-'));
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|CLAUDECODE|CLAUDE_EFFORT|CLAUDE_PID)$/.test(k) || /^CLAUDE_CODE_(CHILD_|MESSAGING_|SESSION_|ENTRYPOINT|EXECPATH)/.test(k)) delete clean[k];
  const app = await electron.launch({
    executablePath: process.env.MYCLAUDE_EXE || path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: process.env.MYCLAUDE_EXE ? [] : [root],
    // MYCLAUDE_QUIET: no Windows notifications from a test run (a test that is about them turns it back off).
    env: { ...clean, MYCLAUDE_USER_DATA: dir, MYCLAUDE_QUIET: '1', ...env },
  });
  const page = await app.firstWindow();
  await page.setViewportSize(size).catch(() => {});
  page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && console.log(`[renderer ${m.type()}]`, m.text().slice(0, 400)));
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.waitForSelector('[data-testid="sidebar"], [data-testid="home"]', { timeout: 30_000 });
  const shot = (name) => page.screenshot({ path: path.join(shots, `${name}.png`) });
  return { app, page, shot, userData: dir };
}
