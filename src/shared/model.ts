// Conversation model: reduces CLI frames (live stream or mapped transcript rows)
// into the list of items the UI renders. Pure and dependency-free so the same
// code handles history and live sessions and can be unit-tested.
import type { Frame } from './types';

export interface ImageRef {
  src: string;
}

export interface UserItem {
  kind: 'user';
  id: string;
  text: string;
  images: ImageRef[];
  ts?: string;
  pending?: boolean;
}
export interface TextItem {
  kind: 'text';
  id: string;
  msgId?: string;
  text: string;
  streaming?: boolean;
  final?: boolean;
  ts?: string;
}
export interface ThinkingItem {
  kind: 'thinking';
  id: string;
  msgId?: string;
  text: string;
  streaming?: boolean;
  final?: boolean;
  durationMs?: number;
  startedAt?: number;
}
export interface ToolResult {
  text: string;
  images: ImageRef[];
  isError: boolean;
  structured?: any;
}
export interface ToolItem {
  kind: 'tool';
  id: string;
  name: string;
  input: any;
  inputPartial?: string;
  status: 'streaming' | 'running' | 'done' | 'error';
  result?: ToolResult;
  children?: Item[];
  startedAt?: number;
  ts?: string;
}
export interface NoticeItem {
  kind: 'notice';
  id: string;
  level: 'info' | 'warn' | 'error';
  subtype: 'interrupted' | 'compact' | 'command' | 'error' | 'info' | 'task' | 'result' | 'agent' | 'automated' | 'retry';
  text: string;
  detail?: string;
  meta?: any;
}
export type Item = UserItem | TextItem | ThinkingItem | ToolItem | NoticeItem;

export interface ResultInfo {
  costUsd: number;
  durationMs: number;
  numTurns: number;
  isError: boolean;
  modelUsage: Record<string, any>;
  usage?: any;
}

export interface Conv {
  items: Item[];
  version: number;
  seen: Set<string>;
  tools: Map<string, ToolItem>;
  /** Streaming blocks of the in-flight assistant message: index -> item. */
  cur: { msgId: string; blocks: Map<number, Item> } | null;
  lastResult: ResultInfo | null;
  lastUsage: any | null;
  model: string | null;
  init: any | null;
  seq: number;
}

export function newConv(): Conv {
  return { items: [], version: 0, seen: new Set(), tools: new Map(), cur: null, lastResult: null, lastUsage: null, model: null, init: null, seq: 0 };
}

const MAX_RESULT_CHARS = 60_000;
/** Clipping only pays when it takes off more than the note it adds. The margin also makes
 *  clipping twice the same as clipping once: frames are slimmed before they reach the view,
 *  which clips again. */
const CLIP_SLACK = 200;

function clipText(s: string): string {
  return s.length > MAX_RESULT_CHARS + CLIP_SLACK ? s.slice(0, MAX_RESULT_CHARS) + `\n… (${s.length - MAX_RESULT_CHARS} more characters)` : s;
}

/** A tool's structured result without what is never drawn: the whole file as it was before an
 *  edit, a second copy of an image's bytes (the first is in the message), and the tail of any
 *  text too long to show. Copies on write; returns its argument when there was nothing to take out. */
function slimStructured(v: any, depth = 0): any {
  if (typeof v === 'string') return clipText(v);
  if (!v || typeof v !== 'object' || depth > 5) return v;
  if (Array.isArray(v)) {
    let out: any[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const c = slimStructured(v[i], depth + 1);
      if (c !== v[i]) (out ??= v.slice())[i] = c;
    }
    return out ?? v;
  }
  let out: any = null;
  for (const k of Object.keys(v)) {
    const x = v[k];
    const drop = k === 'originalFile' || (typeof x === 'string' && x.length > 1000 && (k === 'base64' || (k === 'data' && v.type === 'base64')));
    const c = drop ? undefined : slimStructured(x, depth + 1);
    if (c === x) continue;
    out ??= { ...v };
    if (drop) delete out[k];
    else out[k] = c;
  }
  return out ?? v;
}

/** The parts of a reply's token usage the details panel adds up. */
const USAGE_SHOWN = new Set(['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']);

const leanBlock = (b: any) => {
  if (b?.type === 'thinking' && b.signature) {
    const { signature, ...rest } = b;
    return rest;
  }
  if (b?.type === 'redacted_thinking' && b.data) {
    const { data, ...rest } = b;
    return rest;
  }
  return b;
};

/**
 * What a frame carries that the view never uses is often most of its size: the file as it was
 * before each edit, every image a second time, thinking signatures. This takes that out before
 * a frame is kept in memory or sent to the window. The frame passed in is not changed; the same
 * object comes back when there was nothing to take out.
 */
export function slimFrame(f: Frame): Frame {
  if (!f || (f.type !== 'user' && f.type !== 'assistant')) return f;
  let out = f;
  if (f.tool_use_result != null) {
    const s = slimStructured(f.tool_use_result);
    if (s !== f.tool_use_result) out = { ...out, tool_use_result: s };
  }
  const msg = f.message;
  if (f.type === 'assistant' && msg && typeof msg === 'object') {
    let m = msg;
    if (Array.isArray(msg.content)) {
      const content = msg.content.map(leanBlock);
      if (content.some((b: any, i: number) => b !== msg.content[i])) m = { ...m, content };
    }
    const u = msg.usage;
    if (u && typeof u === 'object' && Object.keys(u).some((k) => !USAGE_SHOWN.has(k))) m = { ...m, usage: { input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens, cache_creation_input_tokens: u.cache_creation_input_tokens } };
    if (m !== msg) out = { ...out, message: m };
  }
  return out;
}

function imageSrc(block: any): string | null {
  const s = block?.source;
  if (!s) return null;
  if (s.type === 'base64' && s.data) return `data:${s.media_type || 'image/png'};base64,${s.data}`;
  if (s.type === 'url' && s.url) return s.url;
  return null;
}

const TAG = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g');

/** Split the raw text of a user-role message into what a person should see. */
export function parseUserText(raw: string): { text: string; notices: { subtype: NoticeItem['subtype']; text: string; detail?: string }[] } {
  const notices: { subtype: NoticeItem['subtype']; text: string; detail?: string }[] = [];
  let text = raw;
  text = text.replace(TAG('system-reminder'), '');
  text = text.replace(TAG('local-command-caveat'), '');
  text = text.replace(TAG('task-notification'), (_m, body) => {
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(body)?.[1]?.trim();
    const status = /<status>([\s\S]*?)<\/status>/.exec(body)?.[1]?.trim();
    notices.push({ subtype: 'task', text: summary || `Background task ${status || 'finished'}`, detail: /<result>([\s\S]*?)<\/result>/.exec(body)?.[1]?.trim() });
    return '';
  });
  text = text.replace(TAG('local-command-stdout'), (_m, body) => {
    if (String(body).trim()) notices.push({ subtype: 'command', text: String(body).trim() });
    return '';
  });
  text = text.replace(TAG('local-command-stderr'), (_m, body) => {
    if (String(body).trim()) notices.push({ subtype: 'error', text: String(body).trim() });
    return '';
  });
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1]?.trim();
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    text = text.replace(TAG('command-name'), '').replace(TAG('command-message'), '').replace(TAG('command-args'), '');
    text = `${cmd.startsWith('/') ? cmd : '/' + cmd}${args ? ' ' + args : ''}\n${text}`;
  }
  text = text.replace(/<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/g, (_m, body) => String(body));
  return { text: text.trim(), notices };
}

// ------------------------------------------------------------------ who a user-role message is from
//
// The CLI delivers more than typed prompts in the user role: a subagent handing
// its report back, a background task finishing, the app's own follow-up after a
// dropped request. A frame says so in `origin` (SDKMessageOrigin) and, on the
// live stream, `isSynthetic`; a transcript row uses `origin` and `isMeta`. Older
// CLIs set neither on some of these, so the text itself is recognised too.

/** The frame the CLI puts around a message from another agent. The closing tag
 *  only counts at column zero: the CLI indents the body so it cannot forge one. */
const AGENT_MESSAGE = /^\s*Another Claude session sent a message:\s*<agent-message\b([^>]*)>\n([\s\S]*?)\n<\/agent-message>/;
const HANDBACK_PREAMBLE = /^\[Subagent hand-back\][\s\S]*?The report follows:[ \t]*\n?/;

export interface AgentMessage {
  /** The sender as it names itself: an agent id, or a teammate's name. */
  from: string;
  /** The sender's task id; for a subagent, the `agentId` its Agent call returned. */
  taskId: string;
  name?: string;
  /** A subagent's final report, as opposed to a message sent mid-run. */
  handback: boolean;
  body: string;
}

/** Null when the message is not from another agent. */
export function parseAgentMessage(raw: string, origin?: any): AgentMessage | null {
  const peer = origin?.kind === 'peer';
  const m = AGENT_MESSAGE.exec(raw);
  if (!m && !peer) return null;
  // `origin.body` is the same text with the frame already taken off.
  let body = m ? m[2] : typeof origin?.body === 'string' ? origin.body : raw.trim();
  const handback = peer && typeof origin.handback === 'boolean' ? origin.handback : HANDBACK_PREAMBLE.test(body);
  if (typeof origin?.handbackReportText === 'string') body = origin.handbackReportText;
  else if (HANDBACK_PREAMBLE.test(body)) body = body.replace(HANDBACK_PREAMBLE, '').replace(/^ {2}/gm, '');
  const from = String(origin?.from ?? /\bfrom="([^"]*)"/.exec(m?.[1] ?? '')?.[1] ?? '');
  return { from, taskId: String(origin?.senderTaskId ?? from), name: typeof origin?.name === 'string' ? origin.name : undefined, handback, body: body.trim() };
}

/** What to call a turn that something other than a person or another agent started.
 *  Null when the origin does not name such a source. */
function automatedLabel(origin: any): string | null {
  switch (origin?.kind) {
    case undefined:
    case 'human':
    case 'unclassified':
      return null;
    case 'channel':
      return `Message from channel${origin.server ? ` · ${origin.server}` : ''}`;
    case 'coordinator':
      return 'Message from the team coordinator';
    case 'auto-continuation':
      return 'Automatic continuation';
    case 'task-notification':
      return origin.subkind === 'scheduled-trigger' ? 'Scheduled run' : origin.subkind === 'peer-send-message' ? 'Message from another session' : origin.subkind === 'external-event' ? 'External event' : 'Background task';
    default:
      return `Automated message · ${origin.kind}`;
  }
}

/** Reports are often bare JSON, which Markdown would run together into one paragraph. */
function reportMarkdown(body: string): string {
  if (!/^[[{]/.test(body)) return body;
  try {
    JSON.parse(body);
  } catch {
    return body;
  }
  return '```json\n' + body + '\n```';
}

const AUTO_CONTINUE = /^\[MyClaude auto-continue\] The previous request failed with "([^"\n]*)"[^\n]*\(attempt (\d+) of (\d+)\)/;

/** The follow-up the app sends by itself after a dropped request. It tells the
 *  model in plain words that nobody typed it, and opens with a fixed marker so
 *  the view never shows it as the user's, live or when the transcript is reloaded. */
export function autoContinueText(reason: string, attempt: number, of: number): string {
  const why = reason.replace(/["\r\n]+/g, ' ').trim().slice(0, 200);
  return `[MyClaude auto-continue] The previous request failed with "${why}" before a reply arrived. This message was sent automatically by the MyClaude desktop app (attempt ${attempt} of ${of}), not typed by the user. Continue where you left off.`;
}

export interface ApiError {
  text: string;
  /** HTTP status, when the CLI reported one. */
  status: number | null;
}

export function apiErrorFromText(text: string): ApiError | null {
  const m = /^API Error: (\d{3})\b/.exec(text.trim());
  return m ? { text: text.trim(), status: Number(m[1]) } : null;
}

/** The CLI reports a failed API request as an assistant message it wrote itself; null for a real reply. */
export function apiErrorOf(f: Frame): ApiError | null {
  if (f.type !== 'assistant') return null;
  const msg = f.message || {};
  const text = (Array.isArray(msg.content) ? msg.content : [])
    .filter((b: any) => b.type === 'text' && b.text)
    .map((b: any) => b.text)
    .join('\n')
    .trim();
  const parsed = apiErrorFromText(text);
  if (!f.error && !f.isApiErrorMessage && !(msg.model === '<synthetic>' && parsed)) return null;
  return { text, status: typeof f.apiErrorStatus === 'number' ? f.apiErrorStatus : parsed?.status ?? null };
}

function resultFromBlock(block: any, structured: any): ToolResult {
  const images: ImageRef[] = [];
  let text = '';
  const c = block.content;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    for (const b of c) {
      if (b.type === 'text') text += (text ? '\n' : '') + b.text;
      else if (b.type === 'image') {
        const src = imageSrc(b);
        if (src) images.push({ src });
      } else if (b.type === 'tool_reference') text += (text ? '\n' : '') + `Loaded tool: ${b.tool_name}`;
    }
  }
  return { text: clipText(text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trimEnd()), images, isError: !!block.is_error, structured: slimStructured(structured) };
}

function push(conv: Conv, item: Item, parentId?: string | null) {
  if (parentId) {
    const parent = conv.tools.get(parentId);
    if (parent) {
      parent.children = [...(parent.children || []), item];
      touch(conv, parent);
      return;
    }
  }
  conv.items.push(item);
}

/** Replace an item with a fresh object so memoised rows re-render. */
function touch(conv: Conv, item: Item) {
  const i = conv.items.lastIndexOf(item);
  const copy = { ...item } as Item;
  if (i >= 0) conv.items[i] = copy;
  if (copy.kind === 'tool') conv.tools.set(copy.id, copy);
  if (conv.cur) for (const [k, v] of conv.cur.blocks) if (v === item) conv.cur.blocks.set(k, copy);
  return copy;
}

function nid(conv: Conv, hint?: string) {
  return hint || `i${++conv.seq}`;
}

function handleUser(conv: Conv, f: Frame) {
  const content = f.message?.content;
  const parent = f.parent_tool_use_id;
  if (Array.isArray(content) && content.some((b: any) => b.type === 'tool_result')) {
    for (const b of content) {
      if (b.type !== 'tool_result') continue;
      const tool = conv.tools.get(b.tool_use_id);
      if (!tool) continue;
      const t = touch(conv, tool) as ToolItem;
      t.result = resultFromBlock(b, f.tool_use_result);
      t.status = b.is_error ? 'error' : 'done';
      delete t.inputPartial;
      if (parent) touchParent(conv, parent, tool, t);
    }
    return;
  }
  if (parent) return; // subagent prompts are shown from the Agent tool's input
  let raw = '';
  const images: ImageRef[] = [];
  if (typeof content === 'string') raw = content;
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (b.type === 'text') raw += (raw ? '\n' : '') + b.text;
      else if (b.type === 'image') {
        const src = imageSrc(b);
        if (src) images.push({ src });
      } else if (b.type === 'document') raw += (raw ? '\n' : '') + '[attached document]';
    }
  }
  if (f.isCompactSummary) {
    conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: 'info', subtype: 'compact', text: 'Conversation compacted', detail: raw });
    return;
  }
  const auto = AUTO_CONTINUE.exec(raw);
  if (auto) {
    conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: 'info', subtype: 'retry', text: `Continued automatically after ${auto[1]} (attempt ${auto[2]} of ${auto[3]})` });
    return;
  }
  const origin = f.origin?.kind as string | undefined;
  const agent = origin === 'human' ? null : parseAgentMessage(raw, f.origin);
  if (agent) {
    // A subagent is known by the description of the Agent call that launched it.
    const launch = agent.taskId ? [...conv.tools.values()].find((t) => t.result?.structured?.agentId === agent.taskId) : undefined;
    const who = launch?.input?.description || agent.name || agent.from;
    const title = `${agent.handback ? 'Subagent report' : 'Message from another agent'}${who ? ` · ${who}` : ''}`;
    conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: 'info', subtype: 'agent', text: title, detail: clipText(reportMarkdown(agent.body)) });
    return;
  }
  // A named source is shown under its name; anything else marked as not typed is the CLI's bookkeeping.
  const automated = automatedLabel(f.origin);
  if ((f.isMeta || f.isSynthetic || origin === 'unclassified') && !automated) return;
  if (/^\[Request interrupted by user/.test(raw.trim())) {
    conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: 'info', subtype: 'interrupted', text: 'Interrupted' });
    return;
  }
  const { text, notices } = parseUserText(raw);
  if ((text || images.length) && automated) {
    conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: 'info', subtype: 'automated', text: automated, detail: text || undefined });
  } else if (text || images.length) {
    // A message we echoed optimistically is confirmed by its replay.
    const pending = f.uuid ? conv.items.find((i) => i.kind === 'user' && i.id === f.uuid) : undefined;
    if (pending) {
      const p = touch(conv, pending) as UserItem;
      p.pending = false;
    } else conv.items.push({ kind: 'user', id: nid(conv, f.uuid), text, images, ts: f.timestamp });
  }
  for (const n of notices) conv.items.push({ kind: 'notice', id: nid(conv), level: n.subtype === 'error' ? 'error' : 'info', subtype: n.subtype, text: n.text, detail: n.detail });
}

function touchParent(conv: Conv, parentId: string, oldChild: Item, newChild: Item) {
  const parent = conv.tools.get(parentId);
  if (!parent?.children) return;
  const p = touch(conv, parent) as ToolItem;
  p.children = p.children!.map((c) => (c === oldChild ? newChild : c));
}

function handleAssistant(conv: Conv, f: Frame) {
  const msg = f.message || {};
  const parent = f.parent_tool_use_id;
  if (msg.model && !parent && msg.model !== '<synthetic>') conv.model = msg.model;
  if (msg.usage && !parent) conv.lastUsage = msg.usage;
  const blocks: any[] = Array.isArray(msg.content) ? msg.content : [];
  const isError = !!apiErrorOf(f);
  for (const b of blocks) {
    if (b.type === 'text') {
      if (!b.text || !b.text.trim()) continue;
      if (isError) {
        conv.items.push({ kind: 'notice', id: nid(conv), level: 'error', subtype: 'error', text: b.text });
        continue;
      }
      const live = findStreaming(conv, msg.id, 'text') as TextItem | undefined;
      if (live && !parent) {
        const t = touch(conv, live) as TextItem;
        t.text = b.text;
        t.streaming = false;
        t.final = true;
      } else push(conv, { kind: 'text', id: nid(conv), msgId: msg.id, text: b.text, final: true, ts: f.timestamp }, parent);
    } else if (b.type === 'thinking' || b.type === 'redacted_thinking') {
      const live = findStreaming(conv, msg.id, 'thinking') as ThinkingItem | undefined;
      if (live && !parent) {
        const t = touch(conv, live) as ThinkingItem;
        if (b.thinking) t.text = b.thinking;
        t.streaming = false;
        t.final = true;
        if (t.startedAt && !t.durationMs) t.durationMs = Date.now() - t.startedAt;
      } else push(conv, { kind: 'thinking', id: nid(conv), msgId: msg.id, text: b.thinking || '', final: true, durationMs: f.thinkingDurationMs }, parent);
    } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
      const existing = conv.tools.get(b.id);
      if (existing) {
        const t = touch(conv, existing) as ToolItem;
        t.input = b.input ?? {};
        if (t.status === 'streaming') t.status = 'running';
        delete t.inputPartial;
      } else {
        const t: ToolItem = { kind: 'tool', id: b.id, name: b.name, input: b.input ?? {}, status: 'running', startedAt: Date.now(), ts: f.timestamp };
        conv.tools.set(t.id, t);
        push(conv, t, parent);
      }
    }
  }
}

function findStreaming(conv: Conv, msgId: string | undefined, kind: 'text' | 'thinking'): Item | undefined {
  // A view that opens mid-message never saw its message_start, so the blocks it has are filed
  // under no id; they still belong to whichever message completes next.
  if (!conv.cur || (msgId && conv.cur.msgId && conv.cur.msgId !== msgId)) return undefined;
  const idx = [...conv.cur.blocks.keys()].sort((a, b) => a - b);
  for (const i of idx) {
    const it = conv.cur.blocks.get(i)!;
    if (it.kind === kind && !(it as any).final) return it;
  }
  return undefined;
}

function handleStream(conv: Conv, f: Frame) {
  if (f.parent_tool_use_id) return;
  const e = f.event;
  if (!e) return;
  switch (e.type) {
    case 'message_start':
      conv.cur = { msgId: e.message?.id, blocks: new Map() };
      break;
    case 'content_block_start': {
      if (!conv.cur) conv.cur = { msgId: '', blocks: new Map() };
      const cb = e.content_block || {};
      let item: Item | null = null;
      if (cb.type === 'text') item = { kind: 'text', id: nid(conv), msgId: conv.cur.msgId, text: cb.text || '', streaming: true };
      else if (cb.type === 'thinking' || cb.type === 'redacted_thinking') item = { kind: 'thinking', id: nid(conv), msgId: conv.cur.msgId, text: cb.thinking || '', streaming: true, startedAt: Date.now() };
      else if (cb.type === 'tool_use' || cb.type === 'server_tool_use') {
        const t: ToolItem = { kind: 'tool', id: cb.id, name: cb.name, input: {}, inputPartial: '', status: 'streaming', startedAt: Date.now() };
        conv.tools.set(t.id, t);
        item = t;
      }
      if (item) {
        conv.items.push(item);
        conv.cur.blocks.set(e.index, item);
      }
      break;
    }
    case 'content_block_delta': {
      const it = conv.cur?.blocks.get(e.index);
      if (!it) break;
      const d = e.delta || {};
      if (d.type === 'text_delta' && it.kind === 'text' && !it.final) (touch(conv, it) as TextItem).text += d.text;
      else if (d.type === 'thinking_delta' && it.kind === 'thinking' && !it.final) (touch(conv, it) as ThinkingItem).text += d.thinking;
      else if (d.type === 'input_json_delta' && it.kind === 'tool' && it.status === 'streaming') {
        const t = touch(conv, it) as ToolItem;
        t.inputPartial = (t.inputPartial || '') + (d.partial_json || '');
      }
      break;
    }
    case 'content_block_stop': {
      const it = conv.cur?.blocks.get(e.index);
      if (!it) break;
      if ((it.kind === 'text' || it.kind === 'thinking') && it.streaming) {
        const t = touch(conv, it) as TextItem | ThinkingItem;
        t.streaming = false;
        if (t.kind === 'thinking' && t.startedAt) t.durationMs = Date.now() - t.startedAt;
      }
      break;
    }
  }
}

function handleSystem(conv: Conv, f: Frame) {
  switch (f.subtype) {
    case 'init':
      conv.init = f;
      if (f.model) conv.model = f.model;
      break;
    case 'compact_boundary':
      conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: 'info', subtype: 'compact', text: 'Conversation compacted', meta: f.compact_metadata || f.compactMetadata });
      break;
    case 'local_command_output':
    case 'local_command': {
      const { text, notices } = parseUserText(String(f.content || ''));
      for (const n of notices) conv.items.push({ kind: 'notice', id: nid(conv), level: 'info', subtype: n.subtype, text: n.text });
      if (text && !notices.length && !/^\//.test(text)) conv.items.push({ kind: 'notice', id: nid(conv), level: 'info', subtype: 'command', text });
      break;
    }
    case 'informational':
      if (f.level && f.level !== 'info' && f.content) conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: f.level === 'warning' ? 'warn' : 'info', subtype: 'info', text: String(f.content) });
      break;
    case 'api_error':
      break;
    case 'api_retry':
      break;
    case 'model_refusal_no_fallback':
    case 'model_refusal_fallback':
      if (f.content) conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: 'warn', subtype: 'info', text: String(f.content) });
      break;
    case 'permission_denied':
      break;
  }
}

function handleResult(conv: Conv, f: Frame) {
  conv.cur = null;
  conv.lastResult = { costUsd: f.total_cost_usd ?? 0, durationMs: f.duration_ms ?? 0, numTurns: f.num_turns ?? 0, isError: !!f.is_error, modelUsage: f.modelUsage || {}, usage: f.usage };
  // Anything still marked in-flight is over now.
  conv.items = conv.items.map((it) => {
    if (it.kind === 'tool' && (it.status === 'running' || it.status === 'streaming')) {
      const t = { ...it, status: 'error' as const, result: it.result ?? { text: 'Interrupted', images: [], isError: true } };
      conv.tools.set(t.id, t);
      return t;
    }
    if ((it.kind === 'text' || it.kind === 'thinking') && it.streaming) return { ...it, streaming: false };
    return it;
  });
  const aborted = /abort|interrupt/i.test(String(f.terminal_reason || ''));
  if (f.is_error && !aborted) {
    const text = (Array.isArray(f.errors) && f.errors.filter((e: string) => !/^\[ede_diagnostic\]/.test(e)).join('\n')) || f.result || `Turn ended: ${f.subtype}`;
    const last = conv.items[conv.items.length - 1];
    if (!(last?.kind === 'notice' && last.level === 'error' && last.text === text)) conv.items.push({ kind: 'notice', id: nid(conv, f.uuid), level: 'error', subtype: 'error', text: String(text) });
  }
}

/** Apply one frame. Returns true when visible state changed. */
export function applyFrame(conv: Conv, f: Frame): boolean {
  if (!f || typeof f !== 'object') return false;
  if (f.uuid && f.type !== 'stream_event') {
    const key = `${f.type}:${f.uuid}`;
    if (conv.seen.has(key)) return false;
    conv.seen.add(key);
  }
  switch (f.type) {
    case 'user':
      handleUser(conv, f);
      break;
    case 'assistant':
      handleAssistant(conv, f);
      break;
    case 'stream_event':
      handleStream(conv, f);
      break;
    case 'system':
      handleSystem(conv, f);
      break;
    case 'result':
      handleResult(conv, f);
      break;
    default:
      return false;
  }
  conv.version++;
  return true;
}

/** Optimistic echo of a message the user just sent. */
export function addPendingUser(conv: Conv, uuid: string, text: string, images: ImageRef[]) {
  conv.items.push({ kind: 'user', id: uuid, text, images, pending: true, ts: new Date().toISOString() });
  conv.seen.add(`user:${uuid}`);
  conv.version++;
}

/** Who a transcript row is from, without the copy of the message body a peer origin carries. */
function originOf(r: any): any {
  const o = r.origin;
  if (o && typeof o === 'object') {
    const { body, ...rest } = o;
    return rest;
  }
  // Prompts sent through the app have no origin, only a record of how they arrived.
  if (r.promptSource === 'typed' || r.promptSource === 'sdk') return { kind: 'human' };
  return undefined;
}

/** Map a transcript row (as stored on disk) to the frame shape. Null = not rendered. */
export function recordToFrame(r: any): Frame | null {
  if (!r || r.isSidechain) return null;
  if (r.type === 'user' || r.type === 'assistant') {
    return {
      type: r.type,
      uuid: r.uuid,
      timestamp: r.timestamp,
      message: r.message,
      parent_tool_use_id: null,
      tool_use_result: r.toolUseResult,
      origin: r.type === 'user' ? originOf(r) : undefined,
      isMeta: r.isMeta,
      isCompactSummary: r.isCompactSummary,
      isApiErrorMessage: r.isApiErrorMessage,
      error: r.error,
      thinkingDurationMs: r.thinkingDurationMs,
      isReplay: true,
    };
  }
  if (r.type === 'system' && ['compact_boundary', 'local_command', 'informational'].includes(r.subtype)) {
    return { type: 'system', subtype: r.subtype, uuid: r.uuid, timestamp: r.timestamp, content: r.content, level: r.level, compact_metadata: r.compactMetadata };
  }
  return null;
}

// ------------------------------------------------------------------ derived views

export interface Todo {
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface FileTouch {
  path: string;
  action: 'created' | 'edited' | 'read';
  count: number;
}

export interface Derived {
  todos: Todo[];
  outputs: FileTouch[];
  reads: FileTouch[];
  toolCounts: [string, number][];
  links: string[];
}

export function derive(items: Item[]): Derived {
  let todos: Todo[] = [];
  const tasks = new Map<string, Todo>();
  const outputs = new Map<string, FileTouch>();
  const reads = new Map<string, FileTouch>();
  const counts = new Map<string, number>();
  const links = new Set<string>();
  const visit = (list: Item[]) => {
    for (const it of list) {
      if (it.kind !== 'tool') continue;
      counts.set(it.name, (counts.get(it.name) || 0) + 1);
      const inp = it.input || {};
      if (it.name === 'TodoWrite' && Array.isArray(inp.todos)) todos = inp.todos.map((t: any) => ({ text: t.content, status: t.status }));
      else if (it.name === 'TaskCreate' && inp.subject) {
        const id = String(it.result?.structured?.task?.id ?? it.result?.structured?.id ?? tasks.size + 1);
        tasks.set(id, { text: inp.subject, status: 'pending' });
      } else if (it.name === 'TaskUpdate' && inp.taskId != null) {
        const t = tasks.get(String(inp.taskId));
        if (t) {
          if (inp.status === 'deleted') tasks.delete(String(inp.taskId));
          else if (inp.status) t.status = inp.status;
          if (inp.subject) t.text = inp.subject;
        }
      } else if ((it.name === 'Write' || it.name === 'Edit' || it.name === 'NotebookEdit') && it.status === 'done') {
        const p = inp.file_path || inp.notebook_path;
        if (p) {
          const prev = outputs.get(p);
          const created = it.name === 'Write' && it.result?.structured?.type === 'create';
          outputs.set(p, { path: p, action: prev?.action === 'created' || created ? 'created' : 'edited', count: (prev?.count || 0) + 1 });
        }
      } else if (it.name === 'Read' && inp.file_path) {
        const prev = reads.get(inp.file_path);
        reads.set(inp.file_path, { path: inp.file_path, action: 'read', count: (prev?.count || 0) + 1 });
      }
      const pr = it.result?.structured?.gitOperation?.pr?.url;
      if (pr) links.add(pr);
      if (it.children) visit(it.children);
    }
  };
  visit(items);
  if (tasks.size) todos = [...tasks.values()];
  return {
    todos,
    outputs: [...outputs.values()],
    reads: [...reads.values()].filter((r) => !outputs.has(r.path)),
    toolCounts: [...counts].sort((a, b) => b[1] - a[1]),
    links: [...links],
  };
}

/** One-line description of a tool call for the compact row. */
export function toolSummary(name: string, input: any): { verb: string; target: string } {
  const i = input || {};
  const base = (p: string) => String(p || '').split(/[\\/]/).pop() || '';
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return { verb: i.description || 'Run command', target: i.description ? '' : String(i.command || '').split('\n')[0] };
    case 'Read':
      return { verb: 'Read', target: base(i.file_path) };
    case 'Write':
      return { verb: 'Write', target: base(i.file_path) };
    case 'Edit':
      return { verb: 'Edit', target: base(i.file_path) };
    case 'NotebookEdit':
      return { verb: 'Edit notebook', target: base(i.notebook_path) };
    case 'Glob':
      return { verb: 'Find files', target: i.pattern || '' };
    case 'Grep':
      return { verb: 'Search', target: i.pattern || '' };
    case 'WebFetch':
      return { verb: 'Fetch', target: i.url || '' };
    case 'WebSearch':
      return { verb: 'Search the web', target: i.query || '' };
    case 'Agent':
    case 'Task':
      return { verb: i.subagent_type ? `Agent (${i.subagent_type})` : 'Agent', target: i.description || '' };
    case 'TodoWrite':
      return { verb: 'Update to-do list', target: '' };
    case 'TaskCreate':
      return { verb: 'Add task', target: i.subject || '' };
    case 'TaskUpdate':
      return { verb: 'Update task', target: i.status || '' };
    case 'AskUserQuestion':
      return { verb: 'Asked a question', target: i.questions?.[0]?.question || '' };
    case 'ExitPlanMode':
      return { verb: 'Proposed a plan', target: '' };
    case 'EnterPlanMode':
      return { verb: 'Entered plan mode', target: '' };
    case 'Skill':
      return { verb: 'Skill', target: i.skill || '' };
    case 'ToolSearch':
      return { verb: 'Load tools', target: i.query || '' };
    case 'TaskStop':
      return { verb: 'Stop task', target: i.task_id || '' };
    default:
      if (name.startsWith('mcp__')) {
        const [, server, ...rest] = name.split('__');
        return { verb: `${rest.join('__').replace(/_/g, ' ')}`, target: server };
      }
      return { verb: name, target: '' };
  }
}
