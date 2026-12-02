// Runs the real remote commands through the stand-in ssh for each shell kind and
// checks they agree. Needs Git Bash and Windows PowerShell on this machine; no
// model calls. Skipped elsewhere.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Environment, RemoteShell } from '../src/shared/types';
import { detectShell, remote } from '../src/main/remote';
import { parseRemoteSlices, metaFromSlices } from '../src/main/history';

const bash = 'C:/Program Files/Git/bin/bash.exe';
const usable = process.platform === 'win32' && fs.existsSync(bash) && fs.existsSync(path.join(os.homedir(), '.claude', 'projects'));
const hosts: [string, RemoteShell][] = [['fake-host', 'posix'], ['fake-ps', 'powershell'], ['fake-cmd', 'cmd']];
const env = (host: string, shell?: RemoteShell): Environment => ({ id: host, kind: 'ssh', name: host, host, shell });

describe.skipIf(!usable)('remote commands per shell', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-rs-'));
  const sample = path.join(tmp, 'héllo wörld.txt');
  const bytes = Buffer.from('line one\nünïcödé ✓ 日本\nline three\n', 'utf8');

  beforeAll(() => {
    process.env.MYCLAUDE_SSH = process.execPath;
    process.env.MYCLAUDE_SSH_ARGS = JSON.stringify([path.resolve(__dirname, 'fake-ssh.mjs')]);
    fs.writeFileSync(sample, bytes);
    fs.mkdirSync(path.join(tmp, 'sub dir'));
  });

  it.each(hosts)('detects %s as %s', async (host, shell) => {
    expect(await detectShell(env(host))).toBe(shell);
  }, 60_000);

  const lists: Record<string, string[]> = {};
  it.each(hosts)('lists transcripts on %s', async (host, shell) => {
    const r = await remote.list(env(host, shell));
    expect(r.stderr.trim()).toBe('');
    const rows = r.stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean).sort();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row).toMatch(/^F\t[^\t]+\/[^\t]+\.jsonl\t\d{9,}\t\d+$/);
    lists[shell] = rows;
  }, 120_000);

  it('all shells list the same files with the same sizes and times', () => {
    expect(lists.powershell).toEqual(lists.posix);
    expect(lists.cmd).toEqual(lists.posix);
  });

  it('index slices agree between POSIX and PowerShell', async () => {
    const files = lists.posix.map((l) => l.split('\t')[1]).slice(0, 12);
    const metas: Record<string, unknown[]> = {};
    for (const [host, shell] of hosts) {
      const r = await remote.slices(env(host, shell), files);
      expect(r.stderr.trim()).toBe('');
      metas[shell] = parseRemoteSlices(r.stdout)
        .map((s) => metaFromSlices(s, 'x'))
        .map((m) => m && { id: m.id, title: m.title, cwd: m.cwd, branch: m.gitBranch, created: m.createdAt, updated: m.updatedAt })
        .sort((a, b) => String(a?.id).localeCompare(String(b?.id)));
      expect(metas[shell].length).toBe(files.length);
    }
    expect(metas.powershell).toEqual(metas.posix);
    expect(metas.cmd).toEqual(metas.posix);
  }, 300_000);

  it('transcript fetch agrees between POSIX and PowerShell', async () => {
    const smallest = lists.posix.map((l) => l.split('\t')).sort((a, b) => Number(a[3]) - Number(b[3])).find((p) => Number(p[3]) > 20_000)!;
    const a = await remote.transcript(env('fake-host', 'posix'), smallest[1]);
    const b = await remote.transcript(env('fake-ps', 'powershell'), smallest[1]);
    const norm = (s: string) => s.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
    expect(norm(a.stdout).length).toBeGreaterThan(0);
    expect(norm(b.stdout)).toEqual(norm(a.stdout));
  }, 180_000);

  it('finds sessions in project folders whose names begin with a dash, as every one does on a POSIX machine', async () => {
    // /home/me/my-proj is kept under -home-me-my-proj. This machine's own folders start with a
    // drive letter, so the stand-in never met one until it was given a home folder of its own.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-home-'));
    const id = '11111111-2222-4333-8444-555555555555';
    const rel = `-home-me-my-proj/${id}.jsonl`;
    const row = (o: object, n: number) => JSON.stringify({ parentUuid: null, isSidechain: false, ...o, uuid: String(n), timestamp: `2026-11-30T10:00:0${n}.000Z`, cwd: '/home/me/my-proj', sessionId: id, version: '2.1.328', gitBranch: 'main' });
    fs.mkdirSync(path.join(home, '.claude', 'projects', '-home-me-my-proj'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'projects', rel), [row({ type: 'user', message: { role: 'user', content: 'fix the parser' } }, 1), row({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] } }, 2)].join('\n') + '\n');
    const before = process.env.HOME;
    process.env.HOME = home.replace(/\\/g, '/');
    try {
      const e = env('fake-host', 'posix');
      const list = await remote.list(e);
      expect(list.stdout.split('\n').filter(Boolean).map((l) => l.split('\t')[1])).toEqual([rel]);
      const slices = parseRemoteSlices((await remote.slices(e, [rel])).stdout);
      expect(slices).toHaveLength(1);
      expect(metaFromSlices(slices[0], 'x')).toMatchObject({ id, title: 'fix the parser', cwd: '/home/me/my-proj', gitBranch: 'main' });
      expect((await remote.transcript(e, rel)).stdout.split('\n').filter(Boolean)).toHaveLength(2);
      expect((await remote.append(e, rel, '{"type":"custom-title","customTitle":"Mine"}\n')).code).toBe(0);
      expect(metaFromSlices(parseRemoteSlices((await remote.slices(e, [rel])).stdout)[0], 'x')!.title).toBe('Mine');
    } finally {
      if (before === undefined) delete process.env.HOME;
      else process.env.HOME = before;
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it.each(hosts.slice(1))('folder listing, file read, upload and append on %s', async (host, shell) => {
    const e = env(host, shell);
    const d = await remote.dir(e, tmp);
    const lines = d.stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
    expect(lines[0].toLowerCase()).toBe(fs.realpathSync(tmp).toLowerCase());
    expect(lines.slice(1)).toEqual(['sub dir']);
    expect((await remote.dir(e, path.join(tmp, 'nope'))).stdout.trim()).toBe('E');
    expect((await remote.dir(e, null)).stdout.split('\n')[0].trim().toLowerCase()).toBe(os.homedir().toLowerCase());

    const t = await remote.readText(e, sample, 400_000);
    expect(t.stdout).toBe(bytes.toString('utf8'));
    const b64 = await remote.readBase64(e, sample);
    expect(b64.stdout.trim()).toBe(bytes.toString('base64'));

    const binary = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
    const id = 'test-' + shell;
    const up = await remote.upload(e, id, 'blob.bin', binary);
    expect(up.code).toBe(0);
    const dest = up.stdout.trim();
    try {
      expect(fs.readFileSync(dest).equals(binary)).toBe(true);
    } finally {
      fs.rmSync(path.dirname(dest), { recursive: true, force: true });
    }

    const files = await remote.files(e, tmp);
    expect(files.stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean)).toContain('héllo wörld.txt');
  }, 180_000);
});
