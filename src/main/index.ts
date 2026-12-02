import { app, BrowserWindow, dialog, ipcMain, nativeImage, Notification, screen, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Attachment, DirListing, EffortLevel, Environment, EnvInfo, Frame, LiveStatus, PermissionMode, PermissionRequest, SessionMeta, SessionSnapshot, Settings, StartOptions } from '@shared/types';
import { ClaudeSession } from './session';
import { HistoryIndex, loadLocalTranscript, loadRemoteTranscript, projectsDir, pruneRemoteCache, searchLocal, titleRecords } from './history';
import { AppState, defaultSettings, defaultState, guessName, JsonFile } from './store';
import { setSshPath, sshError } from './transport';
import { detectShell, remote, remoteParent, shellLabel } from './remote';
import { cachedFiles, rank, walkFiles } from './files';
import { attentionForRequest, attentionForTurn } from './attention';

// Tests run beside the real app with a data folder of their own; otherwise there is one instance,
// and a second one only brings the first to the front.
const primary = !!process.env.MYCLAUDE_USER_DATA || app.requestSingleInstanceLock();
if (process.env.MYCLAUDE_USER_DATA) app.setPath('userData', process.env.MYCLAUDE_USER_DATA);
if (!primary) app.quit();

const dataDir = app.getPath('userData');
const settings = new JsonFile<Settings>(path.join(dataDir, 'settings.json'), defaultSettings());
const state = new JsonFile<AppState>(path.join(dataDir, 'state.json'), defaultState());
if (!settings.value.environments.some((e) => e.id === 'local')) settings.value.environments.unshift({ id: 'local', kind: 'local', name: 'Local' });
if (primary && !settings.value.displayName) {
  settings.value.displayName = guessName();
  settings.save();
}
// "Bypass" is on offer only while its setting is on; a default saved earlier does not outlive it.
if (!settings.value.allowBypass && settings.value.defaultMode === 'bypassPermissions') settings.value.defaultMode = 'default';
setSshPath(settings.value.sshPath);
const index = new HistoryIndex(dataDir);

let win: BrowserWindow | null = null;
const send = (channel: string, payload: unknown) => {
  if (win && !win.isDestroyed()) win.webContents.send(`ev:${channel}`, payload);
};

interface Live {
  session: ClaudeSession;
  base: Frame[];
  meta: SessionMeta;
  /** Frames we synthesised (the user's own messages) before the CLI echoes them. */
  ready: Promise<void>;
}
const live = new Map<string, Live>();

const envById = (id: string): Environment => {
  const e = settings.value.environments.find((x) => x.id === id);
  if (!e) throw new Error(`Unknown environment: ${id}`);
  return e;
};

/** Learn (once) which shell an ssh host gives us; every remote command depends on it. */
async function ensureShell(env: Environment): Promise<Environment> {
  if (env.kind !== 'ssh' || env.shell) return env;
  env.shell = await detectShell(env);
  settings.save();
  return env;
}

/** "Bypass" can only be asked for while the setting that offers it is on. */
const allowedMode = (m: PermissionMode): PermissionMode => (m === 'bypassPermissions' && !settings.value.allowBypass ? 'default' : m);

// ------------------------------------------------------------------ sessions list

function allSessions(): SessionMeta[] {
  const byId = new Map<string, SessionMeta>();
  for (const env of settings.value.environments) for (const m of index.cached(env.id)) byId.set(m.id, m);
  for (const [id, l] of live) {
    const known = byId.get(id);
    if (!known) byId.set(id, l.meta);
    else if (l.session.busy) byId.set(id, { ...known, updatedAt: Math.max(known.updatedAt, Date.now()) });
  }
  return [...byId.values()].map((m) => (state.value.archived[m.id] ? { ...m, archived: true } : m));
}

function findMeta(id: string): SessionMeta | null {
  return allSessions().find((m) => m.id === id) ?? null;
}

/** What the window was last given; a refresh usually finds nothing new, and then it is left alone. */
let sentSessions = '';
function sendSessions() {
  const list = allSessions();
  const json = JSON.stringify(list);
  if (json === sentSessions) return;
  sentSessions = json;
  send('sessions', list);
}

const refreshing = new Map<string, Promise<void>>();
const lastRefresh = new Map<string, number>();
const envErrors = new Map<string, string>();

function setEnvError(envId: string, error: string | null) {
  if ((envErrors.get(envId) ?? null) === error) return;
  if (error) envErrors.set(envId, error);
  else envErrors.delete(envId);
  send('envErrors', Object.fromEntries(envErrors));
}

/**
 * Bring an environment's index up to date.
 * @param fresh something is known to have changed just now. A refresh already under way may
 *   have read past it, so another follows that one.
 */
function refreshEnv(env: Environment, fresh = false): Promise<void> {
  const running = refreshing.get(env.id);
  if (running) return fresh ? running.then(() => refreshEnv(env)) : running;
  lastRefresh.set(env.id, Date.now());
  const p = (env.kind === 'local' ? index.refreshLocal(env.id) : ensureShell(env).then((e) => index.refreshRemote(e)))
    .then(
      () => setEnvError(env.id, null),
      (e) => setEnvError(env.id, String(e?.message || e)),
    )
    .finally(() => {
      refreshing.delete(env.id);
      sendSessions();
    });
  refreshing.set(env.id, p);
  return p;
}
const refreshTimers = new Map<string, NodeJS.Timeout>();
function refreshSoon(envId: string, ms = 1200) {
  clearTimeout(refreshTimers.get(envId));
  refreshTimers.set(
    envId,
    setTimeout(() => {
      try {
        refreshEnv(envById(envId), true);
      } catch {}
    }, ms),
  );
}

// ------------------------------------------------------------------ attention

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const toasts = new Set<Notification>();

/** A session wants the user, or has finished, and they are looking at something else. */
function attention(l: Live, body: string) {
  if (!settings.value.notify || !win || win.isDestroyed() || win.isFocused()) return;
  win.flashFrame(true);
  if (process.env.MYCLAUDE_QUIET || !Notification.isSupported()) return;
  const id = l.session.sessionId;
  const toast = new Notification({ title: (findMeta(id) ?? l.meta).title.slice(0, 80) || 'MyClaude', body });
  // Kept until it goes away: a notification nothing refers to can be collected before it is clicked.
  toasts.add(toast);
  const done = () => toasts.delete(toast);
  toast.on('close', done);
  toast.on('failed', done);
  toast.on('click', () => {
    done();
    showWindow();
    send('open', id);
  });
  toast.show();
  if (toasts.size > 20) toasts.delete(toasts.values().next().value!);
}

// ------------------------------------------------------------------ live sessions

function rememberFolder(envId: string, cwd: string) {
  const s = settings.value;
  s.lastFolder = { ...s.lastFolder, [envId]: cwd };
  const prev = (s.recentFolders[envId] || []).filter((f) => f.toLowerCase() !== cwd.toLowerCase());
  s.recentFolders = { ...s.recentFolders, [envId]: [cwd, ...prev].slice(0, 12) };
  settings.save();
}

const envInfoFailed = new Map<string, { at: number; info: EnvInfo }>();

function attach(session: ClaudeSession, base: Frame[], meta: SessionMeta): Live {
  const l: Live = { session, base, meta, ready: Promise.resolve() };
  session.setAutoContinue(settings.value.autoContinue);
  live.set(session.sessionId, l);
  state.value.envOf[session.sessionId] = session.env.id;
  state.save();
  session.on('frames', (frames: Frame[]) => send('frames', { sessionId: session.sessionId, frames }));
  session.on('status', (s: LiveStatus) => send('status', s));
  session.on('permission', (p: PermissionRequest) => {
    // Calls made side by side ask side by side; one notice covers them.
    if (session.status.pending.length === 1) attention(l, attentionForRequest(p));
  });
  session.on('turn', (result: Frame) => {
    refreshSoon(session.env.id);
    // Not idle when another turn is queued, or a follow-up is about to go out by itself.
    const news = session.status.state === 'idle' ? attentionForTurn(result) : null;
    if (news) attention(l, news);
  });
  session.on('rekey', (from: string, to: string) => {
    live.delete(from);
    live.set(to, l);
    l.meta = { ...l.meta, id: to };
    send('rekey', { from, to });
  });
  session.on('exit', () => {
    // Keep a failed start visible; a clean exit just becomes history again.
    setTimeout(() => {
      if (live.get(session.sessionId) === l && !session.status.error) live.delete(session.sessionId);
      refreshSoon(session.env.id, 300);
    }, 800);
  });
  l.ready = session.start().then(() => {
    const info = session.info;
    if (!info.models?.length) return;
    const prev = state.value.envInfo[session.env.id];
    // What the CLI applied is its own default only when a new session asked for nothing in particular.
    const o = session.opts;
    const plainModel = !o.resume && (!o.model || o.model === 'default');
    const plainEffort = !o.resume && !o.effort;
    state.value.envInfo[session.env.id] = {
      envId: session.env.id,
      models: info.models,
      commands: info.commands || [],
      version: info.version || '',
      defaultModel: (plainModel ? info.defaultModel : null) ?? prev?.defaultModel ?? null,
      defaultEffort: (plainEffort ? info.defaultEffort : null) ?? prev?.defaultEffort ?? null,
      fetchedAt: Date.now(),
    };
    state.save();
    envInfoFailed.delete(session.env.id);
  });
  l.ready.catch(() => {});
  send('status', { ...session.status });
  sendSessions();
  return l;
}

function mediaType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/png';
}
const isImagePath = (p: string) => /\.(png|jpe?g|gif|webp)$/i.test(p);

/** The image types the API takes as they are. */
const API_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** Keep images inside what the API accepts (5 MB, sensible dimensions, a type it knows). */
function fitImage(dataUrl: string): { media_type: string; data: string } {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!m) throw new Error('unsupported image');
  let media_type = m[1];
  let data = m[2];
  if (data.length > 3_500_000 || !API_IMAGES.has(media_type)) {
    let img = nativeImage.createFromDataURL(dataUrl);
    // Decoding fails quietly, and what it leaves would only come back as an API error in the middle of a turn.
    if (img.isEmpty()) throw new Error(API_IMAGES.has(media_type) ? 'That image is too large to send as it is, and could not be scaled down.' : `Images of type ${media_type} cannot be sent. Convert it to PNG or JPEG first.`);
    const { width, height } = img.getSize();
    const scale = Math.min(1, 1800 / Math.max(width, height));
    if (scale < 1) img = img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' });
    data = img.toJPEG(85).toString('base64');
    media_type = 'image/jpeg';
  }
  return { media_type, data };
}

async function buildContent(env: Environment, text: string, attachments: Attachment[]): Promise<any> {
  const blocks: any[] = [];
  const mentions: string[] = [];
  for (const a of attachments) {
    if (a.kind === 'image') {
      const url = a.dataUrl || (a.path ? `data:${mediaType(a.path)};base64,${fs.readFileSync(a.path).toString('base64')}` : null);
      if (url) blocks.push({ type: 'image', source: { type: 'base64', ...fitImage(url) } });
      continue;
    }
    if (!a.path) continue;
    let target = a.path;
    if (env.kind === 'ssh') {
      // The file lives here; the session lives there.
      await ensureShell(env);
      const name = path.basename(a.path).replace(/[^\w.\- ]/g, '_');
      const r = await remote.upload(env, randomUUID().slice(0, 8), name, fs.readFileSync(a.path));
      if (r.code !== 0 || !r.stdout.trim()) throw new Error(`Could not upload ${name}: ${sshError(r)}`);
      target = r.stdout.trim();
    }
    mentions.push(/\s/.test(target) ? `@"${target}"` : `@${target}`);
  }
  const full = [text.trim(), mentions.join(' ')].filter(Boolean).join('\n\n');
  if (!blocks.length) return full;
  return [...(full ? [{ type: 'text', text: full }] : []), ...blocks];
}

async function deliver(l: Live, text: string, attachments: Attachment[]) {
  const content = await buildContent(l.session.env, text, attachments);
  const uuid = randomUUID();
  // Show the message immediately; the CLI's replay carries the same uuid and is de-duplicated.
  // `origin` records that a person typed it, whatever the text looks like.
  const echo: Frame = { type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, timestamp: new Date().toISOString(), origin: { kind: 'human' } };
  l.session.log.push(echo);
  send('frames', { sessionId: l.session.sessionId, frames: [echo] });
  await l.ready;
  l.session.sendUser(content, uuid);
}

function provisionalMeta(id: string, envId: string, cwd: string, title: string): SessionMeta {
  const now = Date.now();
  const t = title.replace(/\s+/g, ' ').trim() || 'New session';
  return { id, envId, title: t.slice(0, 140), firstPrompt: t.slice(0, 400), cwd, gitBranch: '', createdAt: now, updatedAt: now, size: 0, file: '' };
}

async function loadTranscript(meta: SessionMeta): Promise<Frame[]> {
  if (!meta.file) return [];
  const env = envById(meta.envId);
  return env.kind === 'local' ? loadLocalTranscript(meta.file) : loadRemoteTranscript(await ensureShell(env), meta, path.join(dataDir, 'remote-cache'));
}

interface WakeOptions {
  model?: string | null;
  effort?: EffortLevel | null;
  mode?: PermissionMode;
  fork?: boolean;
}

const waking = new Map<string, Promise<Live>>();

/** The live session for a conversation, starting its process when it has none (or a fork of it). */
function wake(id: string, o: WakeOptions = {}): Promise<Live> {
  if (o.fork) return startProcess(id, o);
  // Two messages sent in quick succession must reach one process, not start one each on the same transcript.
  let p = waking.get(id);
  if (!p) {
    p = startProcess(id, o).finally(() => waking.delete(id));
    waking.set(id, p);
  }
  return p;
}

async function startProcess(id: string, o: WakeOptions): Promise<Live> {
  const existing = live.get(id);
  if (existing && !o.fork && !existing.session.exited && !existing.session.closing) return existing;
  const meta = findMeta(id);
  if (!meta) throw new Error('That session no longer exists.');
  if (existing && !o.fork) {
    // One that is shutting down takes no more input: let it go, then start again.
    await existing.session.close();
    if (live.get(id) === existing) live.delete(id);
  }
  const env = envById(meta.envId);
  await ensureShell(env);
  if (env.kind === 'local' && meta.cwd && !fs.existsSync(meta.cwd)) throw new Error(`The session's folder no longer exists: ${meta.cwd}`);
  // What an earlier process of this session showed is already in memory.
  const base = existing ? [...existing.base, ...existing.session.log] : await loadTranscript(meta);
  const session = new ClaudeSession({ env, cwd: meta.cwd || os.homedir(), resume: id, fork: o.fork, model: o.model ?? null, effort: o.effort ?? null, mode: allowedMode(o.mode ?? settings.value.defaultMode), allowBypass: settings.value.allowBypass });
  const m = o.fork ? { ...meta, id: session.sessionId, title: `${meta.title} (fork)`, customTitle: undefined, createdAt: Date.now(), updatedAt: Date.now(), file: '' } : meta;
  return attach(session, base, m);
}

// Idle processes hold a few hundred MB each; a session left alone goes back to being history.
// Its next message wakes it with --resume.
const IDLE_MS = 30 * 60_000;
setInterval(() => {
  for (const { session } of live.values()) {
    if (!session.exited && !session.closing && session.status.state === 'idle' && Date.now() - session.lastActivity > IDLE_MS) session.close();
  }
}, 60_000).unref();

// ------------------------------------------------------------------ environment helpers

async function fetchEnvInfo(env: Environment): Promise<EnvInfo> {
  await ensureShell(env);
  const session = new ClaudeSession({ env, cwd: env.kind === 'local' ? os.homedir() : '.', mode: 'default' });
  try {
    await session.start();
    const i = session.info;
    return { envId: env.id, models: i.models || [], commands: i.commands || [], version: i.version || '', defaultModel: i.defaultModel ?? null, defaultEffort: i.defaultEffort ?? null, fetchedAt: Date.now() };
  } finally {
    session.close(true);
  }
}

const envInfoFlights = new Map<string, Promise<EnvInfo>>();

/** Ask an environment's CLI about itself. Never rejects: what went wrong is in the answer. */
async function loadEnvInfo(envId: string): Promise<EnvInfo> {
  const cached = state.value.envInfo[envId];
  try {
    const info = await fetchEnvInfo(envById(envId));
    state.value.envInfo[envId] = info;
    state.save();
    envInfoFailed.delete(envId);
    return info;
  } catch (e: any) {
    const info: EnvInfo = { envId, models: cached?.models || [], commands: cached?.commands || [], version: cached?.version || '', defaultModel: cached?.defaultModel ?? null, defaultEffort: cached?.defaultEffort ?? null, fetchedAt: Date.now(), error: String(e.message || e) };
    envInfoFailed.set(envId, { at: Date.now(), info });
    return info;
  }
}

const looksBinary = (s: string) => s.slice(0, 8000).includes('\u0000');
const NOT_TEXT = 'This file is not text, so there is nothing to preview.';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let searches = 0;

// ------------------------------------------------------------------ IPC

const handlers: Record<string, (...a: any[]) => any> = {
  getSettings: () => settings.value,
  setSettings(patch: Partial<Settings>) {
    if (patch.environments) {
      // The renderer's copy may predate shell detection; keep what we learned unless the host changed.
      patch.environments = patch.environments.map((e) => {
        const old = settings.value.environments.find((x) => x.id === e.id);
        return old && old.host === e.host ? { ...e, shell: e.shell ?? old.shell } : { ...e, shell: undefined };
      });
    }
    Object.assign(settings.value, patch);
    if (!settings.value.environments.some((e) => e.id === settings.value.defaultEnvId)) settings.value.defaultEnvId = 'local';
    if (!settings.value.allowBypass && settings.value.defaultMode === 'bypassPermissions') settings.value.defaultMode = 'default';
    setSshPath(settings.value.sshPath);
    settings.save();
    for (const l of live.values()) l.session.setAutoContinue(settings.value.autoContinue);
    if (patch.environments) {
      for (const id of [...envErrors.keys()]) if (!settings.value.environments.some((e) => e.id === id)) setEnvError(id, null);
      for (const env of settings.value.environments) refreshEnv(env);
    }
    return settings.value;
  },
  listSessions(refresh?: boolean) {
    for (const env of settings.value.environments) if (env.kind === 'local' || refresh) refreshEnv(env);
    const list = allSessions();
    sentSessions = JSON.stringify(list);
    return list;
  },
  liveStatuses: (): LiveStatus[] => [...live.values()].map((l) => ({ ...l.session.status, pending: [...l.session.status.pending] })),
  envErrors: () => Object.fromEntries(envErrors),
  async loadSession(id: string): Promise<SessionSnapshot> {
    const l = live.get(id);
    if (l) return { meta: findMeta(id) ?? l.meta, frames: [...l.base, ...l.session.log], status: { ...l.session.status } };
    const meta = findMeta(id);
    if (!meta) return { meta: null, frames: [], status: null };
    return { meta, frames: await loadTranscript(meta), status: null };
  },
  async startSession(o: StartOptions) {
    const env = envById(o.envId);
    if (!o.cwd) throw new Error('Choose a folder first.');
    await ensureShell(env);
    if (env.kind === 'local' && !fs.existsSync(o.cwd)) throw new Error(`Folder not found: ${o.cwd}`);
    const mode = allowedMode(o.mode);
    rememberFolder(env.id, o.cwd);
    settings.value.defaultEnvId = env.id;
    settings.value.defaultMode = mode;
    settings.value.defaultModel = o.model;
    settings.value.defaultEffort = o.effort;
    settings.save();
    // The window may have chosen the id, so that the conversation exists there before its first frame arrives.
    const sessionId = o.sessionId && SESSION_ID.test(o.sessionId) && !live.has(o.sessionId) && !findMeta(o.sessionId) ? o.sessionId : undefined;
    const session = new ClaudeSession({ env, cwd: o.cwd, sessionId, model: o.model, effort: o.effort, mode, allowBypass: settings.value.allowBypass });
    const l = attach(session, [], provisionalMeta(session.sessionId, env.id, o.cwd, o.text || o.attachments.map((a) => a.name).join(', ')));
    deliver(l, o.text, o.attachments).catch((e) => {
      if (!session.exited) send('status', { ...session.status, error: String(e.message || e) });
    });
    return { sessionId: session.sessionId };
  },
  async sendMessage(id: string, text: string, attachments: Attachment[], o?: { model?: string | null; effort?: EffortLevel | null; mode?: PermissionMode }) {
    const l = await wake(id, o);
    await deliver(l, text, attachments);
  },
  interrupt: (id: string) => live.get(id)?.session.interrupt(),
  async stopSession(id: string) {
    const l = live.get(id);
    if (!l) return;
    await l.session.close(l.session.busy);
    if (l.session.status.error && live.get(id) === l) live.delete(id);
    sendSessions();
  },
  setMode(id: string, mode: PermissionMode) {
    if (allowedMode(mode) !== mode) throw new Error('Bypass mode is turned off in Customize.');
    return live.get(id)?.session.setMode(mode);
  },
  setModel: (id: string, model: string) => live.get(id)?.session.setModel(model),
  setEffort: (id: string, effort: EffortLevel) => live.get(id)?.session.setEffort(effort),
  answerPermission: (id: string, requestId: string, response: any) => live.get(id)?.session.answer(requestId, response),
  async renameSession(id: string, title: string) {
    title = title.trim();
    if (!title) return;
    const l = live.get(id);
    const meta = findMeta(id);
    if (l && !l.session.exited && !l.session.closing) {
      await l.ready;
      await l.session.rename(title);
      l.meta = { ...l.meta, title, customTitle: title };
    } else if (meta?.file) {
      const env = envById(meta.envId);
      if (env.kind === 'local') fs.appendFileSync(path.join(projectsDir(), meta.file), titleRecords(id, title));
      else {
        const r = await remote.append(await ensureShell(env), meta.file, titleRecords(id, title));
        if (r.code !== 0) throw new Error(sshError(r));
      }
    }
    if (meta) await refreshEnv(envById(meta.envId), true);
    sendSessions();
  },
  archiveSession(id: string, archived: boolean) {
    if (archived) state.value.archived[id] = true;
    else delete state.value.archived[id];
    state.save();
    sendSessions();
  },
  async deleteSession(id: string) {
    let meta = findMeta(id);
    const l = live.get(id);
    if (l) {
      await l.session.close(true);
      if (live.get(id) === l) live.delete(id);
    }
    const env = meta ? settings.value.environments.find((e) => e.id === meta!.envId) : undefined;
    if (meta && env?.kind === 'local') {
      // A session that has only just started is not in the index yet; its transcript can be on disk all the same.
      if (!meta.file) {
        await refreshEnv(env, true);
        meta = index.find(env.id, id) ?? meta;
      }
      if (meta.file) {
        const abs = path.join(projectsDir(), meta.file);
        try {
          if (fs.existsSync(abs)) await shell.trashItem(abs);
        } catch (e: any) {
          sendSessions();
          throw new Error(`Could not move this session to the Recycle Bin: ${String(e?.message || e)}`);
        }
        await shell.trashItem(abs.replace(/\.jsonl$/, '')).catch(() => {}); // its subagents' transcripts, when it has any
        index.forget(meta.envId, meta.file);
      }
      delete state.value.archived[id];
    } else if (meta) state.value.archived[id] = true; // remote transcripts are hidden, never removed
    state.save();
    sendSessions();
  },
  async forkSession(id: string) {
    const l = await wake(id, { fork: true });
    return { sessionId: l.session.sessionId };
  },
  async contextUsage(id: string) {
    const l = live.get(id);
    if (!l || l.session.exited) return null;
    await l.ready;
    return l.session.contextUsage();
  },
  envInfo(envId: string, refresh?: boolean): EnvInfo | Promise<EnvInfo> {
    const cached = state.value.envInfo[envId];
    if (cached && !refresh && cached.models.length) return cached;
    // Asking means starting a CLI there, and every view that shows a model asks: one at a time
    // per environment, and not again straight after it failed.
    const failed = envInfoFailed.get(envId);
    if (failed && !refresh && Date.now() - failed.at < 60_000) return failed.info;
    let flight = envInfoFlights.get(envId);
    if (!flight) {
      flight = loadEnvInfo(envId);
      envInfoFlights.set(envId, flight);
      flight.finally(() => envInfoFlights.delete(envId));
    }
    return flight;
  },
  async testEnvironment(env: Environment) {
    if (env.kind === 'local') {
      try {
        const info = await fetchEnvInfo(env);
        return { ok: true, detail: `Claude Code ${info.version} · ${info.models.length} models` };
      } catch (e: any) {
        return { ok: false, detail: String(e.message || e) };
      }
    }
    // Always re-detect here: the host may have been edited since it was last probed.
    let shell;
    try {
      shell = await detectShell(env);
    } catch (e: any) {
      return { ok: false, detail: String(e.message || e) };
    }
    env = { ...env, shell };
    const saved = settings.value.environments.find((x) => x.id === env.id && x.host === env.host);
    if (saved && saved.shell !== shell) {
      saved.shell = shell;
      settings.save();
    }
    try {
      const info = await fetchEnvInfo(env);
      state.value.envInfo[env.id] = info;
      state.save();
      envInfoFailed.delete(env.id);
      return { ok: true, detail: `Connected (${shellLabel(shell)}) · Claude Code ${info.version} · ${info.models.length} models` };
    } catch (e: any) {
      return { ok: false, detail: `Connected, but claude did not start: ${String(e.message || e)}` };
    }
  },
  async listDir(envId: string, p: string | null): Promise<DirListing> {
    const env = envById(envId);
    if (env.kind === 'local') {
      const dir = p || os.homedir();
      try {
        const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('$')).map((e) => e.name).sort((a, b) => a.localeCompare(b));
        const parent = path.dirname(dir);
        return { path: dir, parent: parent === dir ? null : parent, dirs };
      } catch (e: any) {
        return { path: dir, parent: path.dirname(dir), dirs: [], error: e.message };
      }
    }
    let r;
    try {
      r = await remote.dir(await ensureShell(env), p);
    } catch (e: any) {
      return { path: p || '~', parent: null, dirs: [], error: String(e.message || e) };
    }
    if (r.code !== 0 && !r.stdout) return { path: p || '~', parent: null, dirs: [], error: sshError(r) };
    const lines = r.stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
    if (!lines.length || lines[0] === 'E') return { path: p || '~', parent: p ? remoteParent(p) : null, dirs: [], error: 'No such folder' };
    const cur = lines[0];
    return { path: cur, parent: remoteParent(cur), dirs: lines.slice(1).filter((d) => d !== '.git' && !d.startsWith('$')).sort((a, b) => a.localeCompare(b)) };
  },
  async fileSuggestions(envId: string, cwd: string, query: string): Promise<string[]> {
    const env = envById(envId);
    const list =
      env.kind === 'local'
        ? () => walkFiles(cwd)
        : async () => {
            const r = await remote.files(await ensureShell(env), cwd);
            if (r.code !== 0 && !r.stdout) throw new Error(sshError(r));
            return r.stdout.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
          };
    try {
      return rank(await cachedFiles(`${envId}:${cwd}`, env.kind === 'local' ? 30_000 : 60_000, list), query);
    } catch {
      return []; // the menu simply does not open; the session's own errors say why the host is out of reach
    }
  },
  async pickFolder() {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'], defaultPath: settings.value.lastFolder.local });
    return r.canceled ? null : r.filePaths[0];
  },
  async pickFiles(): Promise<Attachment[]> {
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    return r.filePaths.map((p) => {
      const size = fs.statSync(p).size;
      if (isImagePath(p) && size < 20_000_000) return { kind: 'image', name: path.basename(p), path: p, size, dataUrl: `data:${mediaType(p)};base64,${fs.readFileSync(p).toString('base64')}` };
      return { kind: 'file', name: path.basename(p), path: p, size };
    });
  },
  async readFile(envId: string, p: string) {
    const env = envById(envId);
    const LIMIT = 400_000;
    try {
      if (env.kind === 'local') {
        if (isImagePath(p)) return { contents: `data:${mediaType(p)};base64,${fs.readFileSync(p).toString('base64')}`, isImage: true };
        const fd = fs.openSync(p, 'r');
        const buf = Buffer.alloc(LIMIT);
        let n = 0;
        try {
          n = fs.readSync(fd, buf, 0, LIMIT, 0);
        } finally {
          fs.closeSync(fd);
        }
        if (buf.subarray(0, Math.min(n, 8000)).includes(0)) return { contents: '', error: NOT_TEXT };
        return { contents: buf.subarray(0, n).toString('utf8') };
      }
      await ensureShell(env);
      if (isImagePath(p)) {
        const r = await remote.readBase64(env, p);
        if (r.code !== 0) return { contents: '', error: sshError(r) };
        return { contents: `data:${mediaType(p)};base64,${r.stdout.trim()}`, isImage: true };
      }
      const r = await remote.readText(env, p, LIMIT);
      if (r.code !== 0) return { contents: '', error: sshError(r) };
      if (looksBinary(r.stdout)) return { contents: '', error: NOT_TEXT };
      return { contents: r.stdout };
    } catch (e: any) {
      return { contents: '', error: e.message };
    }
  },
  openPath: (p: string) => shell.openPath(p).then(() => {}),
  showInFolder: (p: string) => shell.showItemInFolder(p),
  openTerminal(cwd: string) {
    if (!cwd || !fs.existsSync(cwd)) throw new Error(`Folder not found: ${cwd}`);
    // `start` opens a console of its own, which begins in the folder this one is given. The
    // path is never part of a command line, so nothing in it can be read as a command.
    spawn('cmd.exe', ['/d', '/c', 'start', 'cmd.exe'], { cwd, detached: true, windowsHide: false, stdio: 'ignore' }).unref();
  },
  openExternal(url: string) {
    if (/^(https?|mailto):/i.test(url)) return shell.openExternal(url);
  },
  search(query: string) {
    // Each keystroke asks again; only the latest question is worth reading files for.
    const mine = ++searches;
    const local = allSessions().filter((m) => m.file && settings.value.environments.find((e) => e.id === m.envId)?.kind === 'local');
    return searchLocal(local, query, 40, () => mine !== searches);
  },
  windowAction(action: string) {
    if (!win) return;
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
    else win.close();
  },
};
for (const [name, fn] of Object.entries(handlers)) ipcMain.handle(name, (_e, ...args) => fn(...args));

// ------------------------------------------------------------------ window

/** Where the window was last time, as long as that is still somewhere it can be seen. */
function savedBounds(): Partial<Electron.Rectangle> {
  const w = state.value.window;
  if (!w || !(w.width >= 760) || !(w.height >= 520)) return {};
  const size = { width: Math.round(w.width), height: Math.round(w.height) };
  if (!Number.isFinite(w.x) || !Number.isFinite(w.y)) return size;
  // The monitor it was on may have gone; enough of the title bar has to be on one that is there.
  const visible = screen.getAllDisplays().some(({ workArea: a }) => w.x + w.width > a.x + 120 && w.x < a.x + a.width - 120 && w.y >= a.y - 8 && w.y < a.y + a.height - 80);
  return visible ? { ...size, x: Math.round(w.x), y: Math.round(w.y) } : size;
}

/** History from somewhere other than this app (a terminal, VS Code) is noticed when the window comes back to the front. */
const FOCUS_REFRESH_MS = { local: 4_000, ssh: 180_000 };

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 900,
    ...savedBounds(),
    minWidth: 760,
    minHeight: 520,
    show: false,
    backgroundColor: '#1f1e1d',
    title: 'MyClaude',
    icon: path.join(__dirname, '../../resources/icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#c2c0b6', height: 44 },
    webPreferences: { preload: path.join(__dirname, '../preload/index.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true },
  });
  win.setMenuBarVisibility(false);
  if (state.value.window?.maximized) win.maximize();
  if (!process.env.MYCLAUDE_HIDDEN) win.once('ready-to-show', () => win?.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    handlers.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win!.webContents.getURL()) {
      e.preventDefault();
      handlers.openExternal(url);
    }
  });
  win.on('focus', () => {
    win?.flashFrame(false);
    for (const env of settings.value.environments) {
      if (Date.now() - (lastRefresh.get(env.id) ?? 0) > FOCUS_REFRESH_MS[env.kind]) refreshSoon(env.id, 250);
    }
  });
  win.on('close', () => {
    if (!win || win.isDestroyed()) return;
    state.value.window = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    state.save();
  });
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

app.on('second-instance', showWindow);
app.whenReady().then(() => {
  if (!primary) return;
  app.setAppUserModelId('com.myclaude.desktop');
  createWindow();
  for (const env of settings.value.environments) if (env.kind === 'ssh') refreshEnv(env);
  setTimeout(() => pruneRemoteCache(path.join(dataDir, 'remote-cache')), 15_000).unref();
});
app.on('window-all-closed', () => app.quit());
let quitting = false;
app.on('before-quit', (e) => {
  if (quitting || !live.size) return;
  quitting = true;
  e.preventDefault();
  // Never leave claude (or ssh) processes behind.
  Promise.all([...live.values()].map((l) => l.session.close(true))).finally(() => app.quit());
});
