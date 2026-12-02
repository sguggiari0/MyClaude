// The main process's helpers that read files or a child's output. Offline: everything
// happens in a temporary folder, and nothing is started.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Environment, PermissionRequest, SessionMeta } from '../src/shared/types';
import { LineReader } from '../src/main/lines';
import { cachedFiles, rank, walkFiles } from '../src/main/files';
import { attentionForRequest, attentionForTurn } from '../src/main/attention';
import { loadLocalTranscript, loadRemoteTranscript, pruneRemoteCache, searchLocal } from '../src/main/history';
import { remote } from '../src/main/remote';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'myclaude-main-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

describe('reading a process a line at a time', () => {
  const lines = ['{"text":"an em dash — an arrow → 日本語 and 😀"}', '{"n":2}'];
  const bytes = Buffer.from(lines.join('\n') + '\n', 'utf8');

  it('keeps a character whole when a chunk ends inside it', () => {
    // Decoding each chunk by itself turns the two halves into replacement characters, and the line still parses.
    for (let cut = 1; cut < bytes.length; cut++) {
      const r = new LineReader();
      expect([...r.push(bytes.subarray(0, cut)), ...r.push(bytes.subarray(cut))]).toEqual(lines);
    }
  });

  it('holds a line back until its newline arrives, however many chunks that takes', () => {
    const r = new LineReader();
    const out: string[] = [];
    for (const b of bytes) out.push(...r.push(Buffer.from([b])));
    expect(out).toEqual(lines);
    const long = 'x'.repeat(300_000);
    expect(r.push(Buffer.from(long.slice(0, 100_000)))).toEqual([]);
    expect(r.push(Buffer.from(long.slice(100_000)))).toEqual([]);
    expect(r.push(Buffer.from('\nnext\nrest'))).toEqual([long, 'next']);
    expect(r.push(Buffer.from('\n'))).toEqual(['rest']);
  });
});

describe('files offered after @', () => {
  const root = path.join(tmp, 'tree');
  beforeAll(() => {
    for (const f of ['a.txt', 'src/b.ts', 'src/deep/c.ts', 'src/deep/deeper/readme.md', 'node_modules/x/index.js', '.git/HEAD', 'out/main.js']) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), '');
    }
  });

  it('lists a folder nearest first and leaves out what is built or downloaded', async () => {
    expect(await walkFiles(root)).toEqual(['a.txt', 'src/b.ts', 'src/deep/c.ts', 'src/deep/deeper/readme.md']);
    // When there is more than can be listed, it is the deep end that goes.
    expect(await walkFiles(root, 2)).toEqual(['a.txt', 'src/b.ts']);
    expect(await walkFiles(path.join(root, 'no-such-folder'))).toEqual([]);
  });

  it('ranks by file name before path', () => {
    const files = ['docs/readme.md', 'src/read.ts', 'src/thread/pool.ts', 'bread.txt'];
    expect(rank(files, 'read')).toEqual(['src/read.ts', 'docs/readme.md', 'bread.txt', 'src/thread/pool.ts']);
    expect(rank(files, '')).toEqual(['bread.txt', 'src/read.ts', 'docs/readme.md', 'src/thread/pool.ts']);
    expect(rank(files, 'nothing-like-it')).toEqual([]);
  });

  it('lists once for everyone who asks meanwhile, and does not keep a failure', async () => {
    let calls = 0;
    const load = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return ['x'];
    };
    const [a, b] = await Promise.all([cachedFiles('k', 60_000, load), cachedFiles('k', 60_000, load)]);
    expect([a, b, calls]).toEqual([['x'], ['x'], 1]);
    await cachedFiles('k', 60_000, load);
    expect(calls).toBe(1);
    await cachedFiles('k', 0, load); // too old
    expect(calls).toBe(2);
    let fails = 0;
    const bad = async () => {
      fails++;
      throw new Error('unreachable');
    };
    await expect(cachedFiles('bad', 60_000, bad)).rejects.toThrow('unreachable');
    await expect(cachedFiles('bad', 60_000, bad)).rejects.toThrow('unreachable');
    expect(fails).toBe(2);
  });
});

describe('search in message text', () => {
  const projects = path.join(tmp, 'projects');
  const row = (o: object) => JSON.stringify({ parentUuid: null, isSidechain: false, ...o });
  const meta = (id: string, updatedAt: number): SessionMeta => ({ id, envId: 'local', title: id, firstPrompt: '', cwd: '', gitBranch: '', createdAt: 0, updatedAt, size: 0, file: `p/${id}.jsonl` });
  const metas = [meta('old', 1), meta('new', 2)];
  let before: string | undefined;

  beforeAll(() => {
    before = process.env.MYCLAUDE_PROJECTS_DIR;
    process.env.MYCLAUDE_PROJECTS_DIR = projects;
    fs.mkdirSync(path.join(projects, 'p'), { recursive: true });
    fs.writeFileSync(
      path.join(projects, 'p', 'old.jsonl'),
      [
        row({ type: 'user', uuid: '1', message: { role: 'user', content: 'fix the "parser" bug in C:\\dev\\x\nplease' } }),
        row({ type: 'assistant', uuid: '2', message: { role: 'assistant', content: [{ type: 'text', text: 'Done — the Parser is fixed.' }] } }),
        row({ type: 'user', uuid: '3', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'only in a tool result: zebra' }] } }),
        row({ isSidechain: true, type: 'assistant', uuid: '4', message: { role: 'assistant', content: [{ type: 'text', text: 'a subagent said: quokka' }] } }),
      ].join('\n') + '\n',
    );
    fs.writeFileSync(path.join(projects, 'p', 'new.jsonl'), row({ type: 'user', uuid: '5', message: { role: 'user', content: 'another parser question' } }) + '\n');
  });
  afterAll(() => {
    if (before === undefined) delete process.env.MYCLAUDE_PROJECTS_DIR;
    else process.env.MYCLAUDE_PROJECTS_DIR = before;
  });

  it('finds text whatever its case, newest session first, with the words around it', async () => {
    const hits = await searchLocal(metas, 'PARSER');
    expect(hits.map((h) => h.id)).toEqual(['new', 'old']);
    expect(hits[1].snippet).toBe('fix the "parser" bug in C:\\dev\\x please');
    expect((await searchLocal(metas, 'parser is fixed'))[0]).toMatchObject({ id: 'old', snippet: 'Done — the Parser is fixed.' });
    expect(await searchLocal(metas, 'parser', 1)).toHaveLength(1);
  });

  it('finds a query with a quote or a backslash in it', async () => {
    // In the file these are written \" and \\, which is not what was typed.
    expect((await searchLocal(metas, '"parser"')).map((h) => h.id)).toEqual(['old']);
    expect((await searchLocal(metas, 'c:\\dev')).map((h) => h.id)).toEqual(['old']);
    expect((await searchLocal(metas, 'x\nplease')).map((h) => h.id)).toEqual(['old']);
  });

  it('looks only at what the conversation shows as said', async () => {
    expect(await searchLocal(metas, 'zebra')).toEqual([]);
    expect(await searchLocal(metas, 'quokka')).toEqual([]);
    expect(await searchLocal(metas, '')).toEqual([]);
  });

  it('stops when a newer search has taken its place, and survives a transcript that is gone', async () => {
    expect(await searchLocal(metas, 'parser', 40, () => true)).toEqual([]);
    let asked = 0;
    expect((await searchLocal(metas, 'parser', 40, () => ++asked > 1)).map((h) => h.id)).toEqual(['new']);
    expect((await searchLocal([meta('missing', 3), ...metas], 'parser')).map((h) => h.id)).toEqual(['new', 'old']);
  });

  it('reads a transcript into frames', async () => {
    const frames = await loadLocalTranscript('p/old.jsonl');
    expect(frames.map((f) => f.uuid)).toEqual(['1', '2', '3']); // the subagent's row is not part of it
  });
});

describe('copies of remote transcripts', () => {
  const cache = path.join(tmp, 'remote-cache');
  const env: Environment = { id: 'ssh-x', kind: 'ssh', name: 'x', host: 'x', shell: 'posix' };
  const meta: SessionMeta = { id: 'abc', envId: 'ssh-x', title: 't', firstPrompt: '', cwd: '', gitBranch: '', createdAt: 0, updatedAt: 0, size: 500, file: 'p/abc.jsonl' };
  const line = (n: number) => JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', uuid: String(n), message: { role: 'user', content: `message ${n}` } });
  const cached = () => (fs.existsSync(path.join(cache, 'ssh-x')) ? fs.readdirSync(path.join(cache, 'ssh-x')) : []);

  it('keeps a copy only when the whole transcript arrived', async () => {
    const fetch = vi.spyOn(remote, 'transcript');
    // The connection dropped part-way: what came is shown, and it is asked for again next time.
    fetch.mockResolvedValueOnce({ code: null, stdout: line(1) + '\n', stderr: 'timed out after 240000 ms' });
    expect(await loadRemoteTranscript(env, meta, cache)).toHaveLength(1);
    expect(cached()).toEqual([]);
    fetch.mockResolvedValueOnce({ code: 0, stdout: [line(1), line(2), line(3)].join('\n') + '\n', stderr: '' });
    expect(await loadRemoteTranscript(env, meta, cache)).toHaveLength(3);
    expect(cached()).toEqual(['abc.500.jsonl']);
    expect(await loadRemoteTranscript(env, meta, cache)).toHaveLength(3);
    expect(fetch).toHaveBeenCalledTimes(2); // the third time it came from the copy
    fetch.mockResolvedValueOnce({ code: 255, stdout: '', stderr: 'ssh: connect to host x port 22: Connection refused' });
    await expect(loadRemoteTranscript(env, { ...meta, size: 900 }, cache)).rejects.toThrow('Connection refused');
    fetch.mockRestore();
  });

  it('removes copies nobody has opened for a month', () => {
    const dir = path.join(cache, 'ssh-x');
    const stale = path.join(dir, 'old.100.jsonl');
    fs.writeFileSync(stale, 'x');
    const longAgo = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(stale, longAgo, longAgo);
    expect(pruneRemoteCache(cache)).toBe(1);
    expect(cached()).toEqual(['abc.500.jsonl']);
    expect(pruneRemoteCache(path.join(tmp, 'no-such-cache'))).toBe(0);
  });
});

describe('what the user is told when the window is in the background', () => {
  const ask = (toolName: string, input: any): PermissionRequest => ({ requestId: 'r', toolName, toolUseId: 't', input });

  it('says what a session is waiting for', () => {
    expect(attentionForRequest(ask('AskUserQuestion', { questions: [] }))).toBe('Claude has a question for you.');
    expect(attentionForRequest(ask('ExitPlanMode', { plan: 'x' }))).toBe('Claude has a plan ready for you to review.');
    expect(attentionForRequest(ask('Bash', { command: 'git push', description: 'Push the branch' }))).toBe('Waiting for your permission: Push the branch');
    expect(attentionForRequest(ask('Edit', { file_path: 'C:\\dev\\x\\parser.ts' }))).toBe('Waiting for your permission: Edit parser.ts');
    expect(attentionForRequest(ask('Bash', { command: 'x'.repeat(500) })).length).toBeLessThanOrEqual(180);
  });

  it('says how a turn ended, unless the user ended it', () => {
    expect(attentionForTurn({ type: 'result', is_error: false, result: 'All done.' })).toBe('Claude has finished.');
    expect(attentionForTurn({ type: 'result', is_error: true, result: 'API Error: 529 Overloaded' })).toBe('Stopped on an error: API Error: 529 Overloaded');
    expect(attentionForTurn({ type: 'result', is_error: true })).toBe('Stopped on an error.');
    expect(attentionForTurn({ type: 'result', is_error: true, terminal_reason: 'aborted_streaming' })).toBeNull();
  });
});
