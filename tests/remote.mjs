// Remote-environment checks against a stand-in ssh (see fake-ssh.mjs).
// Compares the remote index (built by POSIX scripts) with the local one on the same transcripts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, root } from './drive.mjs';

const live = process.argv.includes('--live');
const HOST = (process.argv.find((a) => a.startsWith('--host=')) || '--host=fake-host').slice(7);
const WIN = HOST !== 'fake-host';
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };
const sshEnv = { MYCLAUDE_SSH: process.execPath, MYCLAUDE_SSH_ARGS: JSON.stringify([path.join(root, 'tests', 'fake-ssh.mjs')]) };

async function titles(page) {
  await page.waitForTimeout(500);
  return page.evaluate(() => window.__sessions?.() ?? null);
}

// 1. local index, as the reference
let ref;
{
  const { app, page } = await launch();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-row"]').length > 5, null, { timeout: 30_000 });
  await page.waitForTimeout(1500);
  ref = await page.evaluate(() => window.api.listSessions());
  await app.close();
}
console.log('local sessions:', ref.length);

// 2. the same transcripts seen through the "remote" scripts; local projects dir pointed at nothing
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-remote-'));
const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-empty-'));
const cwdPosix = WIN ? path.join(root, '.scratch', 'probe-cwd') : '/c/dev/myclaude2/.scratch/probe-cwd';
fs.mkdirSync(path.join(root, '.scratch', 'probe-cwd'), { recursive: true });
fs.writeFileSync(path.join(root, '.scratch', 'probe-cwd', 'sample-notes.md'), ['# Sample', '', 'hello from the probe', ''].join(String.fromCharCode(10)));
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({
  environments: [{ id: 'local', kind: 'local', name: 'Local' }, { id: 'ssh-dev', kind: 'ssh', name: 'Devspace', host: HOST }, { id: 'ssh-bad', kind: 'ssh', name: 'Broken', host: 'unreachable-host' }],
  defaultEnvId: 'ssh-dev', defaultModel: 'haiku', lastFolder: { 'ssh-dev': cwdPosix },
}));
const { app, page, shot } = await launch({ userData, env: { ...sshEnv, MYCLAUDE_PROJECTS_DIR: empty } });
try {
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="session-row"]').length > 5, null, { timeout: 90_000 });
  await page.waitForTimeout(1500);
  const remote = await page.evaluate(() => window.api.listSessions());
  check('remote index finds every session', remote.length === ref.length, `${remote.length} vs ${ref.length}`);
  const byId = new Map(remote.map((m) => [m.id, m]));
  let same = 0; const diffs = [];
  for (const m of ref) {
    const r = byId.get(m.id);
    const ok = r && r.title === m.title && r.cwd === m.cwd && r.gitBranch === m.gitBranch && Math.abs(r.updatedAt - m.updatedAt) < 2000 && Math.abs(r.createdAt - m.createdAt) < 2000;
    if (ok) same++; else diffs.push({ id: m.id.slice(0, 8), local: [m.title.slice(0, 30), m.cwd, m.gitBranch, m.updatedAt, m.createdAt], remote: r && [r.title.slice(0, 30), r.cwd, r.gitBranch, r.updatedAt, r.createdAt] });
  }
  check('remote titles, folders, branches and dates match local parsing', same === ref.length, `${same}/${ref.length}`);
  for (const d of diffs.slice(0, 4)) console.log('   diff', JSON.stringify(d));
  check('all remote sessions tagged with their environment', remote.every((m) => m.envId === 'ssh-dev'));

  // open a remote transcript and compare with the local parse of the same file
  const target = ref.filter((m) => m.size > 200_000 && m.size < 6_000_000).sort((a, b) => b.size - a.size)[0] || ref[0];
  const t0 = Date.now();
  const snap = await page.evaluate((id) => window.api.loadSession(id), target.id);
  console.log(`   remote transcript ${Math.round(target.size / 1024)} KB -> ${snap.frames.length} frames in ${Date.now() - t0} ms`);
  check('remote transcript loads', snap.frames.length > 0);
  await page.locator(`[data-testid="session-row"]`).filter({ hasText: target.title.slice(0, 20) }).first().click();
  await page.waitForSelector('.chat-col .msg', { timeout: 60_000 });
  await shot('20-remote-chat');
  check('remote session shows its environment', (await page.textContent('.chat-meta')).includes('Devspace'));

  // folder browser
  await page.click('[data-testid="nav-new"]');
  const dir = await page.evaluate((p) => window.api.listDir('ssh-dev', p), WIN ? root : '/c/dev/myclaude2');
  check('remote folder listing', dir.dirs.includes('src') && dir.parent === (WIN ? path.dirname(root) : '/c/dev'), JSON.stringify([dir.path, dir.parent, dir.dirs.slice(0, 5)]));
  const home = await page.evaluate(() => window.api.listDir('ssh-dev', null));
  check('remote home folder listing', !home.error && home.dirs.length > 0, home.path);
  const files = await page.evaluate((c) => window.api.fileSuggestions('ssh-dev', c, 'sample'), cwdPosix);
  check('remote @file suggestions', files.some((f) => f.includes('sample-notes.md')), JSON.stringify(files.slice(0, 3)));
  const rf = await page.evaluate((c) => window.api.readFile('ssh-dev', c + '/sample-notes.md'), cwdPosix);
  check('remote file read', rf.contents.includes('hello from the probe'));
  const bad = await page.evaluate(() => window.api.testEnvironment({ id: 'ssh-bad', kind: 'ssh', name: 'Broken', host: 'unreachable-host' }));
  check('unreachable host reports a clear error', !bad.ok && /resolve hostname/i.test(bad.detail), bad.detail.slice(0, 90));

  if (live) {
    const good = await page.evaluate((h) => window.api.testEnvironment({ id: 'ssh-dev', kind: 'ssh', name: 'Devspace', host: h }), HOST);
    check('environment test starts claude over the ssh pipe', good.ok, good.detail);
    check('remote shell detected', good.detail.includes(HOST === 'fake-ps' ? 'PowerShell' : HOST === 'fake-cmd' ? 'cmd' : 'POSIX'), good.detail);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC', 'base64');
    fs.writeFileSync(path.join(root, '.scratch', 'probe-cwd', 'red.png'), png);
    const img = await page.evaluate((c) => window.api.readFile('ssh-dev', c + '/red.png'), cwdPosix);
    check('remote image read is byte-exact', img.contents === 'data:image/png;base64,' + png.toString('base64'), img.error || String(img.contents).length);
    await page.waitForFunction(() => /Haiku/.test(document.querySelector('[data-testid="model-picker"]')?.textContent || ''), null, { timeout: 60_000 });
    check('home targets the remote environment', (await page.textContent('[data-testid="env-picker"]')).includes('Devspace'));
    await page.fill('[data-testid="composer-input"]', 'Run the shell command `pwd` with the Bash tool and reply with only its output.');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="chat"]');
    const card = await Promise.race([page.waitForSelector('[data-testid="permission-card"]', { timeout: 120_000 }).then(() => true), page.waitForFunction(() => document.querySelectorAll('[data-testid="assistant-msg"]').length > 0 && !document.querySelector('[data-testid="activity"]'), null, { timeout: 120_000 }).then(() => false)]);
    if (card) await page.click('[data-testid="perm-allow"]');
    await page.waitForFunction(() => !document.querySelector('[data-testid="activity"]') && !document.querySelector('[data-testid="stop"]') && document.querySelectorAll('[data-testid="assistant-msg"]').length > 0, null, { timeout: 120_000 });
    const reply = await page.locator('[data-testid="assistant-msg"]').last().textContent();
    check('live remote session ran in the remote folder', /probe-cwd/.test(reply), reply.slice(0, 80));
    await shot('21-remote-live');
  }
} catch (e) {
  console.log('ERROR', e.message.split('\n')[0]);
  await shot('98-remote-error');
  results.push(false);
}
await app.close();
console.log(results.every(Boolean) ? 'ALL PASSED' : 'SOME FAILED');
