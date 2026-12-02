import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowDown, Bot, ChevronDown, Copy, Folder, FolderOpen, GitBranch, GitFork, Info, Laptop, Layers, PanelRight, Pencil, Power, RotateCw, Server, Terminal, TerminalSquare, Workflow } from 'lucide-react';
import type { EffortLevel, PermissionMode } from '@shared/types';
import type { Item } from '@shared/model';
import { api, baseName, cleanError, useConv, useStore } from '../store';
import { Composer, ModelPicker, ModePicker } from './Composer';
import { CopyButton, Markdown } from './Markdown';
import { PermissionCard } from './Permission';
import { LiveContext, Thinking, ToolRow } from './Tools';
import { Boundary, Menu, Spark } from './ui';

const PAGE = 120;

const Row = memo(function Row({ item, waiting }: { item: Item; waiting: boolean }) {
  switch (item.kind) {
    case 'user':
      return (
        <div className={`msg user${item.pending ? ' pending' : ''}`} data-testid="user-msg">
          <div className="bubble">
            {item.images.length > 0 && <div className="bubble-images">{item.images.map((im, k) => <img key={k} src={im.src} alt="" />)}</div>}
            {item.text && <div className="bubble-text">{item.text}</div>}
          </div>
        </div>
      );
    case 'text':
      return (
        <div className={`msg assistant${item.streaming ? ' streaming' : ''}`} data-testid="assistant-msg">
          <Markdown text={item.text} />
          {!item.streaming && <div className="msg-actions"><CopyButton text={item.text} /></div>}
        </div>
      );
    case 'thinking':
      return <Thinking item={item} />;
    case 'tool':
      return <ToolRow item={item} waiting={waiting} />;
    case 'notice':
      if (item.subtype === 'interrupted') return <div className="notice interrupted">Interrupted</div>;
      if (item.subtype === 'compact') return <NoticeFold icon={<Layers size={14} />} title={item.text} detail={item.detail} />;
      if (item.subtype === 'task') return <NoticeFold icon={<Info size={14} />} title={item.text} detail={item.detail} />;
      if (item.subtype === 'agent') return <NoticeFold icon={<Bot size={14} />} title={item.text} detail={item.detail} testId="agent-msg" />;
      if (item.subtype === 'automated') return <NoticeFold icon={<Workflow size={14} />} title={item.text} detail={item.detail} testId="automated-msg" />;
      if (item.subtype === 'retry') return <div className="notice" data-testid="auto-continue"><RotateCw size={15} /><span>{item.text}</span></div>;
      if (item.subtype === 'command') return <div className="notice command"><Markdown text={item.text} /></div>;
      return (
        <div className={`notice ${item.level}`} data-testid={`notice-${item.level}`}>
          {item.level === 'error' ? <AlertTriangle size={15} /> : <Info size={15} />}
          <span>{item.text}</span>
        </div>
      );
  }
});

const ROW_FAILED = (
  <div className="notice warn" data-testid="row-error">
    <AlertTriangle size={15} />
    <span>This part of the conversation could not be displayed.</span>
  </div>
);

function NoticeFold({ icon, title, detail, testId }: { icon: React.ReactNode; title: string; detail?: string; testId?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="notice fold" data-testid={testId}>
      <button className="notice-line" onClick={() => detail && setOpen((o) => !o)}>
        <span className="rule" />{icon}<span>{title}</span><span className="rule" />
      </button>
      {open && detail && <div className="notice-detail"><Markdown text={detail} /></div>}
    </div>
  );
}

export function Chat({ id }: { id: string }) {
  const conv = useConv(id);
  const meta = useStore((s) => s.sessions.find((m) => m.id === id));
  const status = useStore((s) => s.statuses[id]);
  const loadState = useStore((s) => s.loadState[id]);
  const loadError = useStore((s) => s.loadError[id]);
  const settings = useStore((s) => s.settings)!;
  const { open, patchSettings, setToast, loadEnvInfo } = useStore.getState();
  const [limit, setLimit] = useState(PAGE);
  const [renaming, setRenaming] = useState(false);
  const [waking, setWaking] = useState(false);
  const [away, setAway] = useState(false);
  const [draftModel, setDraftModel] = useState<string | null>(null);
  const [draftEffort, setDraftEffort] = useState<EffortLevel | null>(null);
  const [draftMode, setDraftMode] = useState<PermissionMode>(settings.defaultMode);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const envId = meta?.envId || 'local';
  const env = settings.environments.find((e) => e.id === envId);
  const liveNow = !!status && status.state !== 'exited';
  const busy = (liveNow && (status.state === 'running' || status.state === 'requires_action' || status.state === 'starting')) || (waking && !liveNow);
  const fail = (e: unknown) => setToast(cleanError(e));

  useEffect(() => {
    setLimit(PAGE);
    stick.current = true;
    loadEnvInfo(envId);
  }, [id]);

  const items = conv?.items || [];
  const shown = items.length > limit ? items.slice(items.length - limit) : items;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });

  const waiting = useMemo(() => new Set((status?.pending || []).map((p) => p.toolUseId)), [status?.pending]);
  const last = items[items.length - 1];
  const streamingNow = !!last && ((last.kind === 'text' || last.kind === 'thinking') && last.streaming);
  const activity = !busy ? null : !liveNow || status!.state === 'starting' ? 'Starting Claude…' : status!.state === 'requires_action' ? null : status!.retry ? `Request dropped. Continuing automatically (attempt ${status!.retry.attempt} of ${status!.retry.of})…` : status!.thinkingTokens ? `Thinking… ${status!.thinkingTokens.toLocaleString()} tokens` : streamingNow ? null : last?.kind === 'text' && last.final ? 'Finishing up…' : 'Working…';

  const title = meta?.title || 'Session';
  // Before there is a process these show what the next message will start it with, which is the
  // CLI's own default unless something is picked here. (The model a past reply came from is in
  // the details panel; resuming does not go back to it.)
  const model = liveNow ? status!.model : draftModel;
  const effort = liveNow ? status!.effort : draftEffort;
  const mode = liveNow ? status!.mode : draftMode === 'bypassPermissions' && !settings.allowBypass ? 'default' : draftMode;

  return (
    <div className="chat" data-testid="chat">
      <header className="chat-head">
        {renaming ? (
          <input
            autoFocus
            className="title-input"
            defaultValue={title}
            onBlur={() => setRenaming(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const v = e.currentTarget.value;
                setRenaming(false);
                api.renameSession(id, v).catch(fail);
              } else if (e.key === 'Escape') setRenaming(false);
            }}
          />
        ) : (
          <Menu
            className="chat-title"
            width={250}
            testId="chat-title"
            items={[
              { key: 'rename', label: 'Rename', icon: <Pencil size={15} />, onSelect: () => setRenaming(true) },
              { key: 'fork', label: 'Fork into a new session', icon: <GitFork size={15} />, onSelect: () => api.forkSession(id).then((r) => open(r.sessionId)).catch(fail) },
              { key: 'copy', label: 'Copy session ID', icon: <Copy size={15} />, onSelect: () => navigator.clipboard.writeText(id) },
              { key: 'cmd', label: 'Copy resume command', icon: <TerminalSquare size={15} />, onSelect: () => navigator.clipboard.writeText(`claude --resume ${id}`) },
              ...(env?.kind === 'local' && meta?.cwd
                ? [
                    { key: 'folder', label: 'Open folder', icon: <FolderOpen size={15} />, onSelect: () => api.openPath(meta.cwd).catch(fail) },
                    { key: 'term', label: 'Open terminal here', icon: <Terminal size={15} />, onSelect: () => api.openTerminal(meta.cwd).catch(fail) },
                  ]
                : []),
              ...(liveNow ? [{ key: 's', separator: true, label: '' }, { key: 'stop', label: 'Close Claude process', hint: 'The conversation is kept', icon: <Power size={15} />, onSelect: () => api.stopSession(id).catch(fail) }] : []),
            ]}
            trigger={<><span className="chat-title-text">{title}</span><ChevronDown size={16} /></>}
          />
        )}
        <div className="chat-meta">
          <span className="meta-chip" title={env?.kind === 'ssh' ? `ssh ${env.host}` : 'This computer'}>{env?.kind === 'ssh' ? <Server size={13} /> : <Laptop size={13} />}{env?.name || envId}</span>
          {meta?.cwd && <span className="meta-chip" title={meta.cwd}><Folder size={13} />{baseName(meta.cwd)}</span>}
          {meta?.gitBranch && <span className="meta-chip" title="Git branch"><GitBranch size={13} />{meta.gitBranch}</span>}
        </div>
        <div className="spacer drag" />
        <button className={`icon-btn panel-toggle${settings.panelOpen ? ' on' : ''}`} title="Toggle details panel" data-testid="panel-toggle" onClick={() => patchSettings({ panelOpen: !settings.panelOpen })}><PanelRight size={18} /></button>
      </header>

      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          if (away === stick.current) setAway(!stick.current);
          if (el.scrollTop < 200 && items.length > limit) {
            const before = el.scrollHeight;
            setLimit((l) => l + PAGE);
            requestAnimationFrame(() => (el.scrollTop += el.scrollHeight - before));
          }
        }}
      >
        <div className="chat-col">
          {loadState === 'loading' && <div className="chat-loading"><Spark size={22} spin /> Loading conversation…</div>}
          {loadState === 'error' && <div className="notice error"><AlertTriangle size={15} /><span>Could not load this conversation: {loadError}</span></div>}
          {items.length > limit && <button className="link-btn earlier" onClick={() => setLimit((l) => l + PAGE)}>Show earlier messages</button>}
          {/* A call with no result is still running only if there is a process to be running it. */}
          <LiveContext.Provider value={liveNow}>
            {shown.map((it) => (
              <Boundary key={it.id} resetKey={it} fallback={ROW_FAILED}>
                <Row item={it} waiting={it.kind === 'tool' && waiting.has(it.id)} />
              </Boundary>
            ))}
          </LiveContext.Provider>
          {activity && <div className="activity" data-testid="activity"><Spark size={18} spin /><span>{activity}</span></div>}
          {status?.error && <div className="notice error" data-testid="session-error"><AlertTriangle size={15} /><span>{status.error}</span></div>}
          {(status?.pending || []).slice(0, 1).map((p) => <PermissionCard key={p.requestId} sessionId={id} req={p} more={status!.pending.length - 1} />)}
        </div>
      </div>

      <div className="chat-foot">
        {away && (
          <button
            className="jump"
            title="Jump to the latest"
            data-testid="jump-latest"
            onClick={() => {
              const el = scroller.current;
              stick.current = true;
              setAway(false);
              if (el) el.scrollTop = el.scrollHeight;
            }}
          >
            <ArrowDown size={16} />
          </button>
        )}
        <Composer
          variant="chat"
          autoFocus
          draftKey={id}
          envId={envId}
          cwd={meta?.cwd || ''}
          busy={busy}
          placeholder={busy ? 'Queue another message…' : 'Reply to Claude…'}
          onStop={() => api.interrupt(id).catch(fail)}
          onSubmit={async (text, attachments) => {
            stick.current = true;
            setAway(false);
            setWaking(true);
            try {
              await api.sendMessage(id, text, attachments, liveNow ? undefined : { model: draftModel, effort: draftEffort, mode });
            } finally {
              setWaking(false);
            }
          }}
          model={
            <ModelPicker
              up
              envId={envId}
              model={model}
              effort={effort}
              onModel={(m) => (liveNow ? api.setModel(id, m).catch(fail) : setDraftModel(m))}
              onEffort={(e) => (liveNow ? api.setEffort(id, e).catch(fail) : setDraftEffort(e))}
            />
          }
          below={
            <>
              <ModePicker up mode={mode} onChange={(m) => (liveNow ? api.setMode(id, m).catch(fail) : setDraftMode(m))} />
              {!liveNow && items.length > 0 && <span className="resume-hint">Sending a message resumes this session</span>}
            </>
          }
        />
      </div>
    </div>
  );
}
