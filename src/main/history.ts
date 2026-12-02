// Session history: the sidebar index and transcript loading, for this machine
// and for ssh hosts.
//
// Transcripts are large (a short session is ~300 KB, long ones tens of MB) and
// mostly bookkeeping rows, so the index never parses whole files. It works from
// "slices": the small title rows, the first few user rows, and the head/tail of
// the last conversation row. A local file reader and a remote POSIX script both
// produce the same slices, so one parser serves both and is testable offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Environment, Frame, SessionMeta } from '@shared/types';
import { parseUserText, recordToFrame, slimFrame } from '@shared/model';
import { sshError } from './transport';
import { remote } from './remote';

export const projectsDir = () => process.env.MYCLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');

export interface Slices {
  file: string;
  mtime: number;
  size: number;
  meta: string[];
  users: { head: string; tail: string }[];
  last: { head: string; tail: string } | null;
}

const META_RE = /^\{"type":"(ai-title|custom-title|last-prompt|pr-link|summary)"/;
const HEAD = 6000;
const TAIL = 1200;

/** Decode a JSON string that may have been cut off mid-way. */
export function decodePartialJsonString(s: string): string {
  let end = -1;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '"') {
      end = i;
      break;
    }
  }
  let body = end >= 0 ? s.slice(0, end) : s;
  for (let cut = 0; cut < 8; cut++) {
    try {
      // A cut can also land between the halves of a surrogate pair.
      return (JSON.parse(`"${body}"`) as string).replace(/[\uD800-\uDBFF]$/, '');
    } catch {
      body = body.slice(0, -1);
    }
  }
  return body.replace(/\\n/g, '\n').replace(/\\"/g, '"');
}

function promptFromHead(head: string): string | null {
  if (/"isSidechain":true/.test(head.slice(0, 200))) return null;
  const k = head.indexOf('"message":{"role":"user","content":');
  if (k < 0) return null;
  const rest = head.slice(k + 35);
  let raw: string;
  if (rest[0] === '"') raw = decodePartialJsonString(rest.slice(1));
  else {
    const t = rest.indexOf('{"type":"text","text":"');
    const tr = rest.indexOf('"type":"tool_result"');
    if (t < 0 || (tr >= 0 && tr < t)) return null;
    raw = decodePartialJsonString(rest.slice(t + 23));
  }
  if (/^(This session is being continued from a previous conversation|\[Request interrupted|Another Claude session sent a message:|\[MyClaude auto-continue\])/.test(raw)) return null;
  const { text } = parseUserText(raw);
  return text ? text.replace(/\s+/g, ' ').trim() : null;
}

function field(name: string, s: string, last: boolean): string | null {
  const re = new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)"`, 'g');
  let m: RegExpExecArray | null;
  let hit: string | null = null;
  while ((m = re.exec(s))) {
    hit = m[1];
    if (!last) break;
  }
  if (hit == null) return null;
  try {
    return JSON.parse(`"${hit}"`);
  } catch {
    return hit;
  }
}
const pick = (name: string, row: { head: string; tail: string } | null) => (row ? field(name, row.tail, true) ?? field(name, row.head.slice(0, TAIL), false) : null);

export function metaFromSlices(s: Slices, envId: string): SessionMeta | null {
  let aiTitle = '';
  let customTitle = '';
  let lastPrompt = '';
  let prUrl = '';
  let summary = '';
  for (const line of s.meta) {
    try {
      const o = JSON.parse(line);
      if (o.type === 'ai-title') aiTitle = o.aiTitle || aiTitle;
      else if (o.type === 'custom-title') customTitle = o.customTitle || '';
      else if (o.type === 'last-prompt') lastPrompt = o.lastPrompt || lastPrompt;
      else if (o.type === 'pr-link') prUrl = o.prUrl || prUrl;
      else if (o.type === 'summary') summary = o.summary || summary;
    } catch {
      const m = /"(aiTitle|customTitle)":"((?:[^"\\]|\\.)*)/.exec(line);
      if (m?.[1] === 'aiTitle') aiTitle = decodePartialJsonString(m[2]);
      if (m?.[1] === 'customTitle') customTitle = decodePartialJsonString(m[2]);
    }
  }
  let firstPrompt = '';
  let firstRow: { head: string; tail: string } | null = null;
  // A session often opens with a local command (/model, /effort); the first real prompt titles it better.
  for (const u of s.users) {
    const p = promptFromHead(u.head);
    if (!p) continue;
    if (!firstPrompt) {
      firstPrompt = p;
      firstRow = u;
    }
    if (!/^\/[\w:-]+\s*$/.test(p)) {
      firstPrompt = p;
      firstRow = firstRow ?? u;
      break;
    }
  }
  if (!firstPrompt && !aiTitle && !customTitle) {
    if (!lastPrompt) return null; // nothing was ever asked in this session
    firstPrompt = parseUserText(lastPrompt).text.replace(/\s+/g, ' ');
    if (!firstPrompt) return null;
  }
  const lastRow = s.last ?? s.users[s.users.length - 1] ?? null;
  const cwd = pick('cwd', lastRow) ?? pick('cwd', firstRow) ?? '';
  const branch = pick('gitBranch', lastRow) ?? pick('gitBranch', firstRow) ?? '';
  const created = Date.parse(pick('timestamp', firstRow ?? s.users[0] ?? null) || '') || s.mtime;
  const updated = Date.parse(pick('timestamp', lastRow) || '') || s.mtime;
  const id = path.posix.basename(s.file.replace(/\\/g, '/'), '.jsonl');
  const title = customTitle || aiTitle || summary || firstPrompt;
  return {
    id,
    envId,
    title: title.length > 140 ? title.slice(0, 140) : title,
    firstPrompt: firstPrompt.slice(0, 400),
    cwd,
    gitBranch: branch === 'HEAD' ? '' : branch,
    createdAt: created,
    updatedAt: Math.max(updated, created),
    size: s.size,
    file: s.file.replace(/\\/g, '/'),
    customTitle: customTitle || undefined,
    prUrl: prUrl || undefined,
  };
}

export async function localSlices(root: string, rel: string): Promise<Slices> {
  const abs = path.join(root, rel);
  const st = fs.statSync(abs);
  const metaByType = new Map<string, string>();
  const users: { head: string; tail: string }[] = [];
  let last: { head: string; tail: string } | null = null;
  const rl = readline.createInterface({ input: fs.createReadStream(abs, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.startsWith('{"type":"')) {
      const m = META_RE.exec(line);
      if (m) metaByType.set(m[1], line.slice(0, 3000));
    } else if (line.startsWith('{"parentUuid"')) {
      const row = { head: line.slice(0, HEAD), tail: line.slice(-TAIL) };
      if (users.length < 8 && row.head.slice(0, TAIL).includes('"type":"user"')) users.push(row);
      last = { head: row.head.slice(0, TAIL), tail: row.tail };
    }
  }
  return { file: rel.replace(/\\/g, '/'), mtime: st.mtimeMs, size: st.size, meta: [...metaByType.values()], users, last };
}

// ------------------------------------------------------------------ index

interface CacheEntry {
  mtime: number;
  size: number;
  meta: SessionMeta | null;
}
type Cache = Record<string, CacheEntry>;

export class HistoryIndex {
  private caches = new Map<string, Cache>();
  constructor(private dataDir: string) {}

  private cacheFile(envId: string) {
    return path.join(this.dataDir, `index-${envId.replace(/[^\w.-]/g, '_')}.json`);
  }
  private load(envId: string): Cache {
    let c = this.caches.get(envId);
    if (!c) {
      try {
        c = JSON.parse(fs.readFileSync(this.cacheFile(envId), 'utf8'));
      } catch {
        c = {};
      }
      this.caches.set(envId, c!);
    }
    return c!;
  }
  private save(envId: string) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.cacheFile(envId), JSON.stringify(this.caches.get(envId) || {}));
    } catch {}
  }

  /** What we knew last time, without touching disk or network. */
  cached(envId: string): SessionMeta[] {
    return Object.values(this.load(envId))
      .map((e) => e.meta)
      .filter((m): m is SessionMeta => !!m);
  }

  find(envId: string, id: string): SessionMeta | null {
    return this.cached(envId).find((m) => m.id === id) ?? null;
  }

  async refreshLocal(envId: string): Promise<SessionMeta[]> {
    const root = projectsDir();
    const cache = this.load(envId);
    const seen = new Set<string>();
    let dirty = false;
    let projects: string[] = [];
    try {
      projects = fs.readdirSync(root);
    } catch {}
    for (const proj of projects) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(path.join(root, proj)).filter((n) => n.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const name of names) {
        const rel = `${proj}/${name}`;
        seen.add(rel);
        try {
          const st = fs.statSync(path.join(root, rel));
          const c = cache[rel];
          if (c && c.size === st.size && Math.abs(c.mtime - st.mtimeMs) < 2) continue;
          const meta = metaFromSlices(await localSlices(root, rel), envId);
          cache[rel] = { mtime: st.mtimeMs, size: st.size, meta };
          dirty = true;
        } catch {}
      }
    }
    for (const k of Object.keys(cache))
      if (!seen.has(k)) {
        delete cache[k];
        dirty = true;
      }
    if (dirty) this.save(envId);
    return this.cached(envId);
  }

  async refreshRemote(env: Environment): Promise<SessionMeta[]> {
    const cache = this.load(env.id);
    const list = await remote.list(env);
    if (list.code !== 0 && !list.stdout) throw new Error(sshError(list));
    const current = new Map<string, { mtime: number; size: number }>();
    for (const line of list.stdout.split('\n')) {
      const [tag, file, mtime, size] = line.replace(/\r$/, '').split('\t');
      if (tag === 'F' && file) current.set(file, { mtime: Number(mtime) * 1000, size: Number(size) });
    }
    const changed = [...current].filter(([f, s]) => !(cache[f] && cache[f].size === s.size && cache[f].mtime === s.mtime)).map(([f]) => f);
    for (const k of Object.keys(cache)) if (!current.has(k)) delete cache[k];
    for (let i = 0; i < changed.length; i += 60) {
      const batch = changed.slice(i, i + 60);
      const r = await remote.slices(env, batch);
      for (const s of parseRemoteSlices(r.stdout)) {
        const st = current.get(s.file);
        if (!st) continue;
        s.mtime = st.mtime;
        s.size = st.size;
        cache[s.file] = { mtime: st.mtime, size: st.size, meta: metaFromSlices(s, env.id) };
      }
    }
    this.save(env.id);
    return this.cached(env.id);
  }

  forget(envId: string, file: string) {
    const c = this.load(envId);
    delete c[file];
    this.save(envId);
  }
}

export function parseRemoteSlices(out: string): Slices[] {
  const res: Slices[] = [];
  let cur: Slices | null = null;
  for (const line of out.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const tag = line.slice(0, tab);
    const body = line.slice(tab + 1).replace(/\r$/, '');
    if (tag === 'F') {
      cur = { file: body, mtime: 0, size: 0, meta: [], users: [], last: null };
      res.push(cur);
    } else if (!cur) continue;
    else if (tag === 'M') cur.meta.push(body);
    else if (tag === 'U' || tag === 'L') {
      const [head, tail = ''] = body.split('\x1f');
      if (tag === 'U') cur.users.push({ head, tail });
      else cur.last = { head, tail };
    }
  }
  return res;
}

// ------------------------------------------------------------------ transcripts

/** One transcript line as a frame, or null for the rows that are not part of the conversation. */
function frameFromLine(line: string): Frame | null {
  if (!line.startsWith('{"parentUuid"')) return null;
  if (line.slice(0, 160).includes('"attachment":{')) return null;
  let rec: any;
  try {
    rec = JSON.parse(line);
  } catch {
    return null;
  }
  if (rec.type === 'attachment') return null;
  const f = recordToFrame(rec);
  return f ? slimFrame(f) : null;
}

export function linesToFrames(lines: Iterable<string>): Frame[] {
  const frames: Frame[] = [];
  for (const line of lines) {
    const f = frameFromLine(line);
    if (f) frames.push(f);
  }
  return frames;
}

export async function loadLocalTranscript(rel: string): Promise<Frame[]> {
  // Parsed a line at a time: the text of a long transcript is never all in memory at once.
  const frames: Frame[] = [];
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(projectsDir(), rel), { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    const f = frameFromLine(line);
    if (f) frames.push(f);
  }
  return frames;
}

export async function loadRemoteTranscript(env: Environment, meta: SessionMeta, cacheDir: string): Promise<Frame[]> {
  const dir = path.join(cacheDir, env.id.replace(/[^\w.-]/g, '_'));
  const cacheFile = path.join(dir, `${meta.id}.${meta.size}.jsonl`);
  let text: string | null = null;
  try {
    text = fs.readFileSync(cacheFile, 'utf8');
    const now = new Date();
    fs.utimesSync(cacheFile, now, now); // still in use: see pruneRemoteCache
  } catch {}
  if (text == null) {
    const r = await remote.transcript(env, meta.file);
    if (r.code !== 0 && !r.stdout) throw new Error(sshError(r));
    text = r.stdout;
    // Only a complete copy is kept. One cut short by a dropped connection or a timeout would
    // otherwise be served from here, as if whole, until the session next changed size.
    if (r.code === 0) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        for (const old of fs.readdirSync(dir)) if (old.startsWith(meta.id + '.')) fs.rmSync(path.join(dir, old), { force: true });
        fs.writeFileSync(cacheFile, text);
      } catch {}
    }
  }
  return linesToFrames(text.split('\n'));
}

/** Copies of remote transcripts nobody has opened for a while are removed; they are fetched again when wanted. */
export function pruneRemoteCache(cacheDir: string, maxAgeMs = 30 * 86_400_000, now = Date.now()): number {
  let removed = 0;
  let envs: string[] = [];
  try {
    envs = fs.readdirSync(cacheDir);
  } catch {}
  for (const env of envs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(cacheDir, env));
    } catch {}
    for (const name of names) {
      const file = path.join(cacheDir, env, name);
      try {
        if (name.endsWith('.jsonl') && now - fs.statSync(file).mtimeMs > maxAgeMs) {
          fs.rmSync(file, { force: true });
          removed++;
        }
      } catch {}
    }
  }
  return removed;
}

export function titleRecords(sessionId: string, title: string): string {
  return JSON.stringify({ type: 'custom-title', customTitle: title, sessionId }) + '\n' + JSON.stringify({ type: 'agent-name', agentName: title, sessionId }) + '\n';
}

/**
 * Full-text search over local transcripts (prompts and replies), newest session first.
 * @param cancelled asked between files and every few hundred lines; a search that has been
 *   overtaken by a newer one stops reading and returns what it has
 */
export async function searchLocal(metas: SessionMeta[], query: string, limit = 40, cancelled: () => boolean = () => false): Promise<{ id: string; snippet: string }[]> {
  const needle = query.toLowerCase();
  // Lines are filtered as raw JSON before any is parsed, and there a quote or a backslash is escaped.
  const raw = JSON.stringify(needle).slice(1, -1);
  const out: { id: string; snippet: string }[] = [];
  if (!needle) return out;
  for (const m of [...metas].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (out.length >= limit || cancelled()) break;
    const stream = fs.createReadStream(path.join(projectsDir(), m.file), { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      let n = 0;
      for await (const line of rl) {
        if ((++n & 255) === 0 && cancelled()) break;
        if (!line.startsWith('{"parentUuid"') || line.slice(0, 160).includes('"attachment":{')) continue;
        if (!line.toLowerCase().includes(raw)) continue;
        let rec: any;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        if (rec.isSidechain) continue; // a subagent's own transcript is not part of what the session shows
        const c = rec.message?.content;
        const texts: string[] = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text) : [];
        const hit = texts.find((t) => t.toLowerCase().includes(needle));
        if (!hit) continue;
        const k = hit.toLowerCase().indexOf(needle);
        out.push({ id: m.id, snippet: (k > 50 ? '…' : '') + hit.slice(Math.max(0, k - 50), k + needle.length + 90).replace(/\s+/g, ' ') });
        break;
      }
    } catch {
      // A transcript that vanished or cannot be read is not a reason to fail the whole search.
    } finally {
      // Leaving the loop early does not close the file by itself.
      rl.close();
      stream.destroy();
    }
  }
  return out;
}
