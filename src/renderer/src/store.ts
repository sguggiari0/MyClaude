import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import type { Api, Attachment, EffortLevel, EnvInfo, Frame, LiveStatus, PermissionMode, SessionMeta, Settings, StartOptions } from '@shared/types';
import { applyFrame, newConv, type Conv } from '@shared/model';

export const api = (window as any).api as Api & { pathForFile(f: File): string };

/** Conversations are mutable and large, so they live outside React state. */
const convs = new Map<string, Conv>();
const loading = new Map<string, Frame[]>();
export const getConv = (id: string | null) => (id ? convs.get(id) : undefined);

// A conversation changes many times a second while it streams. Whoever draws one is told at most
// once a frame, and re-renders only if the conversation it is showing is the one that changed.
const watchers = new Set<() => void>();
const watch = (cb: () => void) => {
  watchers.add(cb);
  return () => {
    watchers.delete(cb);
  };
};
const tell = () => {
  for (const w of [...watchers]) w();
};
let raf = 0;
const bump = () => {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    tell();
  });
};

/** How many conversations are kept besides the open one and those with a process. The rest are
 *  read again when they are opened; a long one with screenshots is tens of megabytes. */
const KEEP = 6;
/** Opened conversations, most recent last. */
const recent: string[] = [];
function remember(id: string) {
  const i = recent.indexOf(id);
  if (i >= 0) recent.splice(i, 1);
  recent.push(id);
}
function forget() {
  const { current, statuses } = useStore.getState();
  const idle = recent.filter((id) => convs.has(id) && id !== current && !(statuses[id] && statuses[id].state !== 'exited'));
  for (const id of idle.slice(0, Math.max(0, idle.length - KEEP))) {
    convs.delete(id);
    recent.splice(recent.indexOf(id), 1);
  }
}

function newId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

interface State {
  settings: Settings | null;
  sessions: SessionMeta[];
  statuses: Record<string, LiveStatus>;
  envInfo: Record<string, EnvInfo>;
  /** Environments whose history could not be read, with the reason. */
  envErrors: Record<string, string>;
  current: string | null;
  view: 'home' | 'chat';
  loadState: Record<string, 'loading' | 'ready' | 'error'>;
  loadError: Record<string, string>;
  unread: Record<string, boolean>;
  toast: string | null;
  modal: null | 'settings' | 'search';
  history: (string | null)[];
  historyPos: number;
  init(): Promise<void>;
  patchSettings(p: Partial<Settings>): Promise<void>;
  open(id: string | null, fromHistory?: boolean): void;
  nav(delta: number): void;
  start(o: StartOptions): Promise<void>;
  send(id: string, text: string, attachments: Attachment[], o?: { model?: string | null; effort?: EffortLevel | null; mode?: PermissionMode }): Promise<void>;
  loadEnvInfo(envId: string, refresh?: boolean): Promise<void>;
  setToast(t: string | null): void;
  setModal(m: State['modal']): void;
}

async function load(id: string) {
  if (convs.has(id) || loading.has(id)) return;
  loading.set(id, []);
  useStore.setState((s) => ({ loadState: { ...s.loadState, [id]: 'loading' } }));
  try {
    const snap = await api.loadSession(id);
    const conv = newConv();
    for (const f of snap.frames) applyFrame(conv, f);
    // Frames that arrived while loading: partial-stream events may overlap the snapshot, whole messages de-duplicate by uuid.
    for (const f of loading.get(id) || []) if (f.type !== 'stream_event') applyFrame(conv, f);
    convs.set(id, conv);
    useStore.setState((s) => ({ loadState: { ...s.loadState, [id]: 'ready' }, statuses: snap.status ? { ...s.statuses, [id]: snap.status } : s.statuses }));
    tell();
  } catch (e: any) {
    useStore.setState((s) => ({ loadState: { ...s.loadState, [id]: 'error' }, loadError: { ...s.loadError, [id]: cleanError(e) } }));
  } finally {
    loading.delete(id);
  }
}

export const cleanError = (e: any) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export const useStore = create<State>((set, get) => ({
  settings: null,
  sessions: [],
  statuses: {},
  envInfo: {},
  envErrors: {},
  current: null,
  view: 'home',
  loadState: {},
  loadError: {},
  unread: {},
  toast: null,
  modal: null,
  history: [null],
  historyPos: 0,

  async init() {
    api.on('frames', ({ sessionId, frames }) => {
      const conv = convs.get(sessionId);
      if (conv) {
        for (const f of frames) applyFrame(conv, f);
        bump();
      } else loading.get(sessionId)?.push(...frames);
    });
    api.on('status', (st) => {
      const prev = get().statuses[st.sessionId];
      const done = prev && (prev.state === 'running' || prev.state === 'requires_action') && st.state === 'idle';
      const needs = st.state === 'requires_action' && prev?.state !== 'requires_action';
      set((s) => ({
        statuses: { ...s.statuses, [st.sessionId]: st },
        unread: (done || needs) && s.current !== st.sessionId ? { ...s.unread, [st.sessionId]: true } : s.unread,
      }));
    });
    api.on('sessions', (sessions) => set({ sessions }));
    api.on('envErrors', (envErrors) => set({ envErrors }));
    api.on('open', (id) => get().open(id));
    api.on('rekey', ({ from, to }) => {
      const c = convs.get(from);
      if (c) {
        convs.delete(from);
        convs.set(to, c);
      }
      const i = recent.indexOf(from);
      if (i >= 0) recent[i] = to;
      set((s) => ({ current: s.current === from ? to : s.current, loadState: { ...s.loadState, [to]: s.loadState[from] } }));
      tell();
    });
    // Something asked of the main process failed and nobody was waiting for the answer: say so
    // rather than leave a button that appears to do nothing.
    window.addEventListener('unhandledrejection', (e) => {
      if (!/^Error invoking remote method/.test(String(e.reason?.message || ''))) return;
      e.preventDefault();
      get().setToast(cleanError(e.reason));
    });
    const [settings, live, envErrors] = await Promise.all([api.getSettings(), api.liveStatuses(), api.envErrors()]);
    // Sessions that were already running when this window (re)loaded.
    set((s) => ({ settings, envErrors, statuses: { ...Object.fromEntries(live.map((st) => [st.sessionId, st])), ...s.statuses } }));
    set({ sessions: await api.listSessions(true) });
    get().loadEnvInfo(settings.defaultEnvId);
  },

  async patchSettings(p) {
    set({ settings: await api.setSettings(p) });
  },

  open(id, fromHistory) {
    set((s) => {
      const unread = { ...s.unread };
      if (id) delete unread[id];
      const next: Partial<State> = { current: id, view: id ? 'chat' : 'home', unread };
      if (!fromHistory && s.history[s.historyPos] !== id) {
        const h = [...s.history.slice(0, s.historyPos + 1), id].slice(-50);
        next.history = h;
        next.historyPos = h.length - 1;
      }
      return next;
    });
    if (id) {
      remember(id);
      load(id);
    }
    forget();
  },

  nav(delta) {
    const { history, historyPos } = get();
    const pos = historyPos + delta;
    if (pos < 0 || pos >= history.length) return;
    set({ historyPos: pos });
    get().open(history[pos], true);
  },

  async start(o) {
    // The id is chosen here, so the conversation is in place before its first frame can arrive:
    // the message just typed is shown at once, whichever of the reply and the frame gets here first.
    let sessionId = newId();
    const conv = newConv();
    convs.set(sessionId, conv);
    try {
      const r = await api.startSession({ ...o, sessionId });
      if (r.sessionId !== sessionId) {
        convs.delete(sessionId);
        sessionId = r.sessionId;
        convs.set(sessionId, conv);
      }
    } catch (e) {
      convs.delete(sessionId);
      throw e;
    }
    set((s) => ({ loadState: { ...s.loadState, [sessionId]: 'ready' }, settings: s.settings ? { ...s.settings, lastFolder: { ...s.settings.lastFolder, [o.envId]: o.cwd }, defaultEnvId: o.envId, defaultMode: o.mode, defaultModel: o.model, defaultEffort: o.effort } : s.settings }));
    get().open(sessionId);
    api.getSettings().then((settings) => set({ settings }));
  },

  async send(id, text, attachments, o) {
    await api.sendMessage(id, text, attachments, o);
  },

  async loadEnvInfo(envId, refresh) {
    const info = await api.envInfo(envId, refresh);
    set((s) => ({ envInfo: { ...s.envInfo, [envId]: info } }));
  },

  setToast(t) {
    set({ toast: t });
    if (t) setTimeout(() => get().toast === t && set({ toast: null }), 6000);
  },
  setModal(m) {
    set({ modal: m });
  },
}));

/** The conversation, re-rendering the caller when (and only when) it changes. */
export function useConv(id: string | null): Conv | undefined {
  useSyncExternalStore(watch, () => (id ? convs.get(id)?.version ?? -1 : -1));
  return getConv(id);
}

export function relTime(ms: number): string {
  const d = Date.now() - ms;
  if (d < 60_000) return 'just now';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} min ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} h ago`;
  const days = Math.floor(d / 86_400_000);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
