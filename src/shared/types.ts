// Types shared by the main process, preload and renderer.

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions' | 'dontAsk';
export type RemoteShell = 'posix' | 'powershell' | 'cmd';
export type GroupBy = 'date' | 'folder' | 'branch' | 'environment';

export interface Environment {
  id: string;
  kind: 'local' | 'ssh';
  name: string;
  /** What you would type after `ssh` (ssh environments only). */
  host?: string;
  /** Which shell the host's sshd gives us; detected on first contact. */
  shell?: RemoteShell;
  /** Override for the claude executable / command on that machine. */
  claudeCommand?: string;
}

export interface Settings {
  displayName: string;
  environments: Environment[];
  defaultEnvId: string;
  defaultModel: string | null;
  defaultEffort: EffortLevel | null;
  defaultMode: PermissionMode;
  /** Launch sessions with bypass mode available as an option. Off by default. */
  allowBypass: boolean;
  groupBy: GroupBy;
  panelOpen: boolean;
  sidebarOpen: boolean;
  lastFolder: Record<string, string>;
  recentFolders: Record<string, string[]>;
  sshPath: string | null;
  showThinking: boolean;
  /** Send a follow-up by itself when a turn ends on a dropped request (API Error 499). On by default. */
  autoContinue: boolean;
  /** Flash the taskbar and show a notification when a session needs the user or finishes while the window is in the background. On by default. */
  notify: boolean;
}

export interface SessionMeta {
  id: string;
  envId: string;
  title: string;
  firstPrompt: string;
  cwd: string;
  gitBranch: string;
  createdAt: number;
  updatedAt: number;
  size: number;
  /** Path of the transcript relative to ~/.claude/projects on its machine. */
  file: string;
  customTitle?: string;
  archived?: boolean;
  prUrl?: string;
}

export interface ModelInfo {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: EffortLevel[];
}

export interface SlashCommand {
  name: string;
  description: string;
  argumentHint?: string;
  builtin?: boolean;
}

/** What an environment's CLI reports about itself (cached between runs). */
export interface EnvInfo {
  envId: string;
  models: ModelInfo[];
  commands: SlashCommand[];
  version: string;
  defaultModel: string | null;
  defaultEffort: EffortLevel | null;
  fetchedAt: number;
  error?: string;
}

export type LiveState = 'starting' | 'idle' | 'running' | 'requires_action' | 'exited';

export interface PermissionRequest {
  requestId: string;
  toolName: string;
  toolUseId: string;
  input: any;
  title?: string;
  description?: string;
  decisionReason?: string;
  suggestions?: any[];
  blockedPath?: string;
}

export interface LiveStatus {
  sessionId: string;
  state: LiveState;
  model: string | null;
  effort: EffortLevel | null;
  mode: PermissionMode;
  pending: PermissionRequest[];
  error?: string;
  /** Running totals from the latest `result`. */
  costUsd?: number;
  startedAt: number;
  thinkingTokens?: number;
  /** Set while the app waits to follow up on a dropped request; `state` stays `running` meanwhile. */
  retry?: { attempt: number; of: number; reason: string };
}

/** A conversation record in the shape the CLI streams it (transcript rows are mapped to this). */
export interface Frame {
  type: string;
  subtype?: string;
  uuid?: string;
  timestamp?: string;
  message?: any;
  parent_tool_use_id?: string | null;
  tool_use_result?: any;
  [k: string]: any;
}

export interface Attachment {
  kind: 'image' | 'file';
  name: string;
  /** Local path, when the file exists on disk. */
  path?: string;
  /** data: URL for images. */
  dataUrl?: string;
  size?: number;
}

export interface StartOptions {
  envId: string;
  cwd: string;
  model: string | null;
  effort: EffortLevel | null;
  mode: PermissionMode;
  text: string;
  attachments: Attachment[];
  /** Chosen by the window, so that the conversation exists there before its first frame arrives. */
  sessionId?: string;
}

export interface SessionSnapshot {
  meta: SessionMeta | null;
  frames: Frame[];
  status: LiveStatus | null;
}

export interface DirListing {
  path: string;
  parent: string | null;
  dirs: string[];
  error?: string;
}

export interface ContextUsage {
  totalTokens: number;
  maxTokens: number;
  percentage: number;
  model: string;
  categories: { name: string; tokens: number; kind: string }[];
  memoryFiles?: { path: string; type: string; tokens: number }[];
  mcpTools?: { name: string; serverName: string; tokens: number }[];
}

export interface Api {
  getSettings(): Promise<Settings>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  listSessions(refresh?: boolean): Promise<SessionMeta[]>;
  /** The sessions that have a process right now, for a window that has just (re)loaded. */
  liveStatuses(): Promise<LiveStatus[]>;
  /** Environments whose history could not be read, with the reason. */
  envErrors(): Promise<Record<string, string>>;
  loadSession(id: string): Promise<SessionSnapshot>;
  startSession(opts: StartOptions): Promise<{ sessionId: string }>;
  sendMessage(id: string, text: string, attachments: Attachment[], opts?: { model?: string | null; effort?: EffortLevel | null; mode?: PermissionMode }): Promise<void>;
  interrupt(id: string): Promise<void>;
  stopSession(id: string): Promise<void>;
  setMode(id: string, mode: PermissionMode): Promise<void>;
  setModel(id: string, model: string): Promise<void>;
  setEffort(id: string, effort: EffortLevel): Promise<void>;
  answerPermission(id: string, requestId: string, response: any): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  archiveSession(id: string, archived: boolean): Promise<void>;
  deleteSession(id: string): Promise<void>;
  forkSession(id: string): Promise<{ sessionId: string }>;
  contextUsage(id: string): Promise<ContextUsage | null>;
  envInfo(envId: string, refresh?: boolean): Promise<EnvInfo>;
  testEnvironment(env: Environment): Promise<{ ok: boolean; detail: string }>;
  listDir(envId: string, path: string | null): Promise<DirListing>;
  fileSuggestions(envId: string, cwd: string, query: string): Promise<string[]>;
  pickFolder(): Promise<string | null>;
  pickFiles(): Promise<Attachment[]>;
  readFile(envId: string, path: string, sessionId?: string): Promise<{ contents: string; isImage?: boolean; error?: string }>;
  openPath(path: string): Promise<void>;
  showInFolder(path: string): Promise<void>;
  /** A console window in a folder on this computer. */
  openTerminal(cwd: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  search(query: string): Promise<{ id: string; snippet: string }[]>;
  windowAction(action: 'minimize' | 'maximize' | 'close'): Promise<void>;
  on(channel: 'frames', cb: (p: { sessionId: string; frames: Frame[] }) => void): () => void;
  on(channel: 'status', cb: (p: LiveStatus) => void): () => void;
  on(channel: 'sessions', cb: (p: SessionMeta[]) => void): () => void;
  on(channel: 'rekey', cb: (p: { from: string; to: string }) => void): () => void;
  on(channel: 'envErrors', cb: (p: Record<string, string>) => void): () => void;
  /** The user clicked a notification about this session. */
  on(channel: 'open', cb: (sessionId: string) => void): () => void;
}

export const EFFORT_LABEL: Record<EffortLevel, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' };

export const MODE_INFO: Record<PermissionMode, { label: string; hint: string }> = {
  default: { label: 'Manual', hint: 'Ask before edits and commands' },
  acceptEdits: { label: 'Accept edits', hint: 'Edit files without asking; ask for commands' },
  plan: { label: 'Plan', hint: 'Explore and propose a plan before changing anything' },
  auto: { label: 'Auto', hint: 'Run routine actions; ask only for risky ones' },
  bypassPermissions: { label: 'Bypass', hint: 'Never ask. Runs everything unprompted' },
  dontAsk: { label: "Don't ask", hint: 'Deny anything not pre-approved' },
};

/** "Fable 5.2" from the CLI's model row. */
export function modelLabel(m: ModelInfo | undefined, value?: string | null): string {
  if (!m) return value ? shortModel(value) : 'Default';
  if (m.value === 'default') {
    const inner = /\(currently ([^)]+)\)/.exec(m.description)?.[1];
    return inner ? `Default (${inner})` : 'Default';
  }
  const head = m.description.split(' · ')[0];
  if (m.description.includes(' · ') && head.length < 28) return head;
  return m.displayName || shortModel(m.value);
}

export function shortModel(id: string): string {
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?![\d])/.exec(id);
  if (!m) return id;
  const name = m[1][0].toUpperCase() + m[1].slice(1);
  return `${name} ${m[2]}${m[3] ? '.' + m[3] : ''}${id.includes('[1m]') ? ' (1M)' : ''}`;
}
