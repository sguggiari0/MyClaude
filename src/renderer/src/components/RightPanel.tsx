import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight, ExternalLink, FileText, FilePen, FilePlus, Loader2, X } from 'lucide-react';
import type { ContextUsage } from '@shared/types';
import { derive } from '@shared/model';
import { api, baseName, cleanError, useConv, useStore } from '../store';
import { shortModel } from '@shared/types';
import { CodeBlock, langForPath } from './Markdown';
import { toolIcon } from './Tools';
import { Modal } from './ui';

function Section({ title, count, children, defaultOpen = true }: { title: string; count?: number; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={`panel-section${open ? ' open' : ''}`}>
      <button className="panel-title" onClick={() => setOpen((o) => !o)}>
        <span>{title}</span>
        {count ? <span className="panel-count">{count}</span> : null}
        <ChevronRight size={15} className="chev" />
      </button>
      {open && <div className="panel-body">{children}</div>}
    </section>
  );
}

const fmt = (n: number) => (n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n));

export function RightPanel({ id }: { id: string }) {
  const conv = useConv(id);
  const status = useStore((s) => s.statuses[id]);
  const meta = useStore((s) => s.sessions.find((m) => m.id === id));
  const patchSettings = useStore((s) => s.patchSettings);
  const [ctx, setCtx] = useState<ContextUsage | null>(null);
  const [preview, setPreview] = useState<{ path: string; contents: string; isImage?: boolean; error?: string } | null>(null);
  // Keyed on the conversation as well as its version: two sessions can be at the same count,
  // and the panel is the same component when the user goes from one to the other.
  const d = useMemo(() => derive(conv?.items || []), [conv, conv?.version]);
  const liveIdle = status?.state === 'idle';

  useEffect(() => {
    setCtx(null);
  }, [id]);
  useEffect(() => {
    let dead = false;
    if (liveIdle) api.contextUsage(id).then((c) => !dead && c && setCtx(c), () => {});
    return () => {
      dead = true;
    };
  }, [id, liveIdle, conv?.lastResult]);

  const envId = meta?.envId || 'local';
  const openFile = async (p: string) => {
    setPreview({ path: p, contents: '' });
    const r = await api.readFile(envId, p).catch((e) => ({ contents: '', error: cleanError(e) }));
    // Unless another file was opened, or the preview closed, while this one was being read.
    setPreview((now) => (now?.path === p ? { path: p, ...r } : now));
  };

  const u = conv?.lastUsage;
  const approx = u ? (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0) : 0;
  const total = ctx?.totalTokens ?? approx;
  const max = ctx?.maxTokens ?? 0;
  const pct = max ? Math.min(100, Math.round((total / max) * 100)) : 0;
  const done = d.todos.filter((t) => t.status === 'completed').length;
  const cost = status?.costUsd ?? conv?.lastResult?.costUsd;
  const model = status?.model || conv?.model;

  return (
    <aside className="panel" data-testid="right-panel">
      <button className="icon-btn panel-close" title="Close panel" onClick={() => patchSettings({ panelOpen: false })}><X size={18} /></button>
      <Section title="Progress" count={d.todos.length ? done : undefined}>
        {d.todos.length ? (
          <ul className="todo-list">
            {d.todos.map((t, k) => (
              <li key={k} className={t.status}>
                <span className="todo-box">{t.status === 'completed' ? <Check size={12} /> : t.status === 'in_progress' ? <Loader2 size={11} className="spin" /> : null}</span>
                <span>{t.text}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="panel-empty">Steps appear here when Claude plans a longer task.</p>
        )}
      </Section>
      <Section title="Outputs" count={d.outputs.length || undefined}>
        {d.outputs.length || d.links.length ? (
          <div className="file-list">
            {d.outputs.map((f) => (
              <button key={f.path} className="file-row" title={f.path} onClick={() => openFile(f.path)}>
                {f.action === 'created' ? <FilePlus size={15} /> : <FilePen size={15} />}
                <span className="file-name">{baseName(f.path)}</span>
                <span className="file-tag">{f.action}{f.count > 1 ? ` ×${f.count}` : ''}</span>
              </button>
            ))}
            {d.links.map((l) => (
              <a key={l} className="file-row" href={l} target="_blank" rel="noreferrer"><ExternalLink size={15} /><span className="file-name">{l.replace(/^https?:\/\//, '')}</span></a>
            ))}
          </div>
        ) : (
          <p className="panel-empty">Files Claude creates or edits are listed here.</p>
        )}
      </Section>
      <Section title="Context">
        {total > 0 && (
          <div className="ctx">
            <div className="ctx-top"><span>{fmt(total)} tokens{max ? ` of ${fmt(max)}` : ''}</span>{max ? <span>{pct}%</span> : null}</div>
            {max ? <div className="ctx-bar"><span style={{ width: `${Math.max(1, pct)}%` }} /></div> : null}
            {ctx && (
              <div className="ctx-cats">
                {ctx.categories.filter((c) => c.kind === 'used' && c.tokens > 0).map((c) => (
                  <div key={c.name} className="ctx-cat"><span>{c.name}</span><span>{fmt(c.tokens)}</span></div>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="kv-list">
          {model && <div className="kv"><span>Model</span><span>{shortModel(model)}</span></div>}
          {cost != null && cost > 0 && <div className="kv"><span>Cost</span><span>${cost.toFixed(2)}</span></div>}
          {meta?.cwd && <div className="kv"><span>Folder</span><span title={meta.cwd}>{meta.cwd}</span></div>}
          {meta?.gitBranch && <div className="kv"><span>Branch</span><span>{meta.gitBranch}</span></div>}
        </div>
        {d.toolCounts.length > 0 && (
          <>
            <div className="panel-sub">Tools used</div>
            <div className="tool-chips">
              {d.toolCounts.slice(0, 12).map(([name, n]) => (
                <span key={name} className="tool-chip">{toolIcon(name, 13)}{name.startsWith('mcp__') ? name.split('__').slice(1).join(' › ') : name}<b>{n}</b></span>
              ))}
            </div>
          </>
        )}
        {d.reads.length > 0 && (
          <>
            <div className="panel-sub">Referenced files</div>
            <div className="file-list">
              {d.reads.slice(-30).reverse().map((f) => (
                <button key={f.path} className="file-row" title={f.path} onClick={() => openFile(f.path)}><FileText size={15} /><span className="file-name">{baseName(f.path)}</span></button>
              ))}
            </div>
          </>
        )}
        {total === 0 && !d.toolCounts.length && <p className="panel-empty">Track tools and referenced files used in this task.</p>}
      </Section>
      {preview && (
        <Modal title={baseName(preview.path)} onClose={() => setPreview(null)} width={860}>
          <div className="preview-path">
            <span>{preview.path}</span>
            {envId === 'local' && <button className="link-btn" onClick={() => api.openPath(preview.path)}>Open</button>}
            {envId === 'local' && <button className="link-btn" onClick={() => api.showInFolder(preview.path)}>Show in folder</button>}
          </div>
          {preview.error ? <div className="notice error">{preview.error}</div> : preview.isImage ? <img className="preview-img" src={preview.contents} alt="" /> : <CodeBlock code={preview.contents} lang={langForPath(preview.path)} plain />}
        </Modal>
      )}
    </aside>
  );
}
