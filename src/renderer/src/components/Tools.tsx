import { createContext, memo, useContext, useMemo, useState } from 'react';
import { structuredPatch } from 'diff';
import { AlertCircle, Bot, Check, ChevronRight, FileText, FilePen, FilePlus, Globe, ListChecks, Loader2, MessageCircleQuestion, Plug, Search, Sparkles, Terminal, Wrench, ClipboardList } from 'lucide-react';
import { toolSummary, type Item, type ToolItem } from '@shared/model';
import { CodeBlock, Markdown, langForPath } from './Markdown';
import { Boundary } from './ui';

/** Whether the conversation being drawn has a process. A call without a result is only "running"
 *  when it does; in a transcript that was cut off, it simply never finished. */
export const LiveContext = createContext(true);

export function toolIcon(name: string, size = 15) {
  const p = { size, strokeWidth: 1.8 };
  if (name === 'Bash' || name === 'PowerShell') return <Terminal {...p} />;
  if (name === 'Read') return <FileText {...p} />;
  if (name === 'Edit' || name === 'NotebookEdit') return <FilePen {...p} />;
  if (name === 'Write') return <FilePlus {...p} />;
  if (name === 'Grep' || name === 'Glob' || name === 'ToolSearch') return <Search {...p} />;
  if (name === 'WebFetch' || name === 'WebSearch') return <Globe {...p} />;
  if (name === 'Agent' || name === 'Task') return <Bot {...p} />;
  if (name === 'TodoWrite' || name.startsWith('Task')) return <ListChecks {...p} />;
  if (name === 'AskUserQuestion') return <MessageCircleQuestion {...p} />;
  if (name === 'ExitPlanMode' || name === 'EnterPlanMode') return <ClipboardList {...p} />;
  if (name === 'Skill') return <Sparkles {...p} />;
  if (name.startsWith('mcp__')) return <Plug {...p} />;
  return <Wrench {...p} />;
}

interface Hunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}

export const Diff = memo(function Diff({ hunks, path }: { hunks: Hunk[]; path?: string }) {
  let add = 0;
  let del = 0;
  for (const h of hunks) for (const l of h.lines) l[0] === '+' ? add++ : l[0] === '-' ? del++ : 0;
  return (
    <div className="diff">
      {path && (
        <div className="diff-head">
          <span className="diff-path">{path}</span>
          <span className="diff-stat">
            <span className="add">+{add}</span> <span className="del">−{del}</span>
          </span>
        </div>
      )}
      <div className="diff-body">
        {hunks.map((h, hi) => {
          let o = h.oldStart;
          let n = h.newStart;
          return (
            <div key={hi} className="diff-hunk">
              {hi > 0 && <div className="diff-gap">⋯</div>}
              {h.lines.map((l, i) => {
                const kind = l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l[0] === '\\' ? 'meta' : 'ctx';
                const ln = kind === 'add' ? n++ : kind === 'del' ? o++ : kind === 'ctx' ? (o++, n++) : '';
                return (
                  <div key={i} className={`diff-line ${kind}`}>
                    <span className="ln">{ln}</span>
                    <span className="sign">{kind === 'add' ? '+' : kind === 'del' ? '−' : ' '}</span>
                    <span className="code">{l.slice(1).replace(/\r$/, '') || ' '}</span>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
});

export function hunksFor(oldText: string, newText: string): Hunk[] {
  if (oldText.length + newText.length > 400_000) return [{ oldStart: 1, newStart: 1, lines: newText.split('\n').slice(0, 400).map((l) => '+' + l) }];
  return structuredPatch('a', 'b', oldText, newText, '', '', { context: 3 }).hunks;
}

function Output({ text, error }: { text: string; error?: boolean }) {
  const [all, setAll] = useState(false);
  const lines = useMemo(() => text.split('\n'), [text]);
  const shown = all || lines.length <= 40 ? text : lines.slice(0, 40).join('\n');
  if (!text.trim()) return <div className="tool-empty">No output</div>;
  return (
    <div className={`tool-output${error ? ' error' : ''}`}>
      <pre>{shown}</pre>
      {!all && lines.length > 40 && (
        <button className="link-btn" onClick={() => setAll(true)}>
          Show all {lines.length} lines
        </button>
      )}
    </div>
  );
}

/** Expanded body of a tool call: what went in and what came out. */
export function ToolDetail({ item, preview }: { item: ToolItem; preview?: boolean }) {
  const i = item.input || {};
  const r = item.result;
  const s = r?.structured;
  const images = r?.images?.length ? (
    <div className="tool-images">
      {r.images.map((im, k) => (
        <img key={k} src={im.src} alt="" />
      ))}
    </div>
  ) : null;

  switch (item.name) {
    case 'Bash':
    case 'PowerShell':
      return (
        <>
          <CodeBlock code={String(i.command || '')} lang={item.name === 'Bash' ? 'bash' : 'powershell'} />
          {r && <Output text={[s?.stdout ?? (s ? '' : r.text), s?.stderr].filter(Boolean).join('\n') || r.text} error={r.isError} />}
          {images}
        </>
      );
    case 'Edit': {
      const hunks = s?.structuredPatch?.length ? s.structuredPatch : hunksFor(String(i.old_string ?? ''), String(i.new_string ?? ''));
      return (
        <>
          <Diff hunks={hunks} path={i.file_path} />
          {r?.isError && <Output text={r.text} error />}
        </>
      );
    }
    case 'Write': {
      const hunks = s?.structuredPatch?.length ? s.structuredPatch : null;
      return (
        <>
          {hunks ? <Diff hunks={hunks} path={i.file_path} /> : <CodeBlock code={String(i.content ?? '').slice(0, 60_000)} lang={langForPath(String(i.file_path || ''))} />}
          {r?.isError && <Output text={r.text} error />}
        </>
      );
    }
    case 'Read': {
      if (images) return images;
      const content = s?.file?.content ?? r?.text?.replace(/^\s*\d+[→\t]/gm, '') ?? '';
      return r?.isError ? <Output text={r.text} error /> : <CodeBlock code={String(content).slice(0, 60_000)} lang={langForPath(String(i.file_path || ''))} />;
    }
    case 'ExitPlanMode':
      return <div className="plan-box"><Markdown text={String(i.plan || s?.plan || '')} /></div>;
    case 'AskUserQuestion': {
      const answers = s?.answers || i.answers || {};
      return (
        <div className="qa">
          {(i.questions || []).map((q: any, k: number) => (
            <div key={k} className="qa-row">
              <div className="qa-q">{q.question}</div>
              <div className="qa-a">{answers[q.question] || (r?.isError ? 'Not answered' : '…')}</div>
            </div>
          ))}
        </div>
      );
    }
    case 'TodoWrite':
      return (
        <ul className="todo-list">
          {(i.todos || []).map((t: any, k: number) => (
            <li key={k} className={t.status}>
              <span className="todo-box">{t.status === 'completed' ? <Check size={12} /> : null}</span>
              {t.content}
            </li>
          ))}
        </ul>
      );
    case 'Agent':
    case 'Task':
      return (
        <>
          {!preview && item.children?.length ? <div className="subagent"><ItemList items={item.children} /></div> : <div className="agent-prompt"><Markdown text={String(i.prompt || '')} /></div>}
          {r && <div className="agent-result"><Markdown text={typeof s?.content === 'string' ? s.content : Array.isArray(s?.content) ? s.content.map((b: any) => b.text || '').join('\n') : r.text} /></div>}
        </>
      );
    case 'WebFetch':
    case 'WebSearch':
      return (
        <>
          <div className="kv"><span>{item.name === 'WebFetch' ? 'URL' : 'Query'}</span><code>{i.url || i.query}</code></div>
          {r && <div className="agent-result"><Markdown text={String(s?.result ?? r.text)} /></div>}
        </>
      );
    default: {
      const input = JSON.stringify(i, null, 2);
      return (
        <>
          {input !== '{}' && <CodeBlock code={input} lang="json" />}
          {r && <Output text={r.text} error={r.isError} />}
          {images}
        </>
      );
    }
  }
}

function statusIcon(item: ToolItem, live: boolean) {
  if (item.status === 'running' || item.status === 'streaming') return live ? <Loader2 size={14} className="spin" /> : null;
  if (item.status === 'error') return <AlertCircle size={14} className="err" />;
  return null;
}

function resultHint(item: ToolItem): string {
  const s = item.result?.structured;
  if (!item.result || !s || typeof s !== 'object') return '';
  if (item.name === 'Grep') return s.numFiles != null ? `${s.numLines ?? s.numFiles} ${s.numLines != null ? 'lines' : 'files'}` : '';
  if (item.name === 'Glob') return s.numFiles != null ? `${s.numFiles} files` : '';
  if (item.name === 'Read' && s.file?.numLines) return `${s.file.numLines} lines`;
  if ((item.name === 'Edit' || item.name === 'Write') && Array.isArray(s.structuredPatch)) {
    let a = 0;
    let d = 0;
    for (const h of s.structuredPatch) for (const l of Array.isArray(h?.lines) ? h.lines : []) l[0] === '+' ? a++ : l[0] === '-' ? d++ : 0;
    return a || d ? `+${a} −${d}` : '';
  }
  return '';
}

export const ToolRow = memo(function ToolRow({ item, waiting }: { item: ToolItem; waiting?: boolean }) {
  const [open, setOpen] = useState(false);
  const live = useContext(LiveContext);
  const { verb, target } = toolSummary(item.name, item.status === 'streaming' ? safeParse(item.inputPartial) : item.input);
  return (
    <div className={`tool ${item.status}${open ? ' open' : ''}`} data-tool={item.name}>
      <button className="tool-row" onClick={() => setOpen((o) => !o)}>
        <span className="tool-icon">{toolIcon(item.name)}</span>
        <span className="tool-verb">{verb}</span>
        {target && <span className="tool-target">{target}</span>}
        <span className="tool-hint">{waiting ? (item.name === 'AskUserQuestion' ? 'Waiting for your answer' : item.name === 'ExitPlanMode' ? 'Waiting for your review' : 'Waiting for approval') : resultHint(item)}</span>
        {statusIcon(item, live)}
        <ChevronRight size={14} className="chev" />
      </button>
      {open && (
        <div className="tool-detail">
          {/* The row stays, and can be closed again, when what the call carried is not the shape its view expects. */}
          <Boundary resetKey={item} fallback={<div className="tool-empty" data-testid="tool-detail-error">The details of this call could not be displayed.</div>}>
            <ToolDetail item={item} />
          </Boundary>
        </div>
      )}
    </div>
  );
});

function safeParse(partial?: string): any {
  if (!partial) return {};
  try {
    return JSON.parse(partial);
  } catch {
    // Pull out whichever simple string fields have streamed so far.
    const out: any = {};
    for (const k of ['description', 'command', 'file_path', 'pattern', 'url', 'query', 'subject']) {
      const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(partial);
      if (m) out[k] = m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    return out;
  }
}

export const Thinking = memo(function Thinking({ item }: { item: Extract<Item, { kind: 'thinking' }> }) {
  const [open, setOpen] = useState(false);
  const has = !!item.text.trim();
  // Models that return no thinking text leave nothing worth a row once they are done.
  if (!has && !item.streaming) return null;
  const secs = item.durationMs ? Math.max(1, Math.round(item.durationMs / 1000)) : 0;
  return (
    <div className={`thinking${open ? ' open' : ''}`}>
      <button className="thinking-row" onClick={() => has && setOpen((o) => !o)} disabled={!has}>
        <Sparkles size={14} className={item.streaming ? 'pulse' : ''} />
        <span>{item.streaming ? 'Thinking…' : secs ? `Thought for ${secs}s` : 'Thought'}</span>
        {has && <ChevronRight size={14} className="chev" />}
      </button>
      {(open || (item.streaming && has)) && <div className="thinking-body"><Markdown text={item.text} /></div>}
    </div>
  );
});

/** Nested rendering used inside subagent cards. */
export function ItemList({ items }: { items: Item[] }) {
  return (
    <>
      {items.map((it) =>
        it.kind === 'tool' ? <ToolRow key={it.id} item={it} /> : it.kind === 'text' ? <div key={it.id} className="sub-text"><Markdown text={it.text} /></div> : it.kind === 'thinking' ? <Thinking key={it.id} item={it} /> : null,
      )}
    </>
  );
}
