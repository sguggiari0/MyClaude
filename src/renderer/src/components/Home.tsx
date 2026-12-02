import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Folder, FolderOpen, Hand, Laptop, ListChecks, Loader2, Server, ArrowUp } from 'lucide-react';
import type { DirListing, EffortLevel, PermissionMode } from '@shared/types';
import { api, baseName, cleanError, relTime, useStore } from '../store';
import { Composer, ModelPicker, ModePicker } from './Composer';
import { Menu, Modal, Spark, type MenuItem } from './ui';

function greeting(): string {
  const h = new Date().getHours();
  return h < 5 ? 'Evening' : h < 12 ? 'Morning' : h < 18 ? 'Afternoon' : 'Evening';
}

export function FolderBrowser({ envId, start, onPick, onClose }: { envId: string; start: string | null; onPick(p: string): void; onClose(): void }) {
  const [listing, setListing] = useState<DirListing | null>(null);
  const [input, setInput] = useState(start || '');
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);
  const go = async (p: string | null) => {
    // A slow listing must not replace the one for a folder clicked after it.
    const mine = ++asked.current;
    setBusy(true);
    const l = await api.listDir(envId, p).catch((e): DirListing => ({ path: p || '', parent: null, dirs: [], error: cleanError(e) }));
    if (mine !== asked.current) return;
    setBusy(false);
    setListing(l);
    if (!l.error) setInput(l.path);
  };
  useEffect(() => {
    go(start);
  }, []);
  const sep = listing?.path.includes('\\') ? '\\' : '/';
  return (
    <Modal title="Choose a folder" onClose={onClose} width={560} testId="folder-browser">
      <div className="browser-path">
        <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go(input)} placeholder="/path/to/folder" spellCheck={false} />
        <button className="btn" onClick={() => go(input)}>Go</button>
      </div>
      <div className="browser-list">
        {busy && <div className="browser-msg"><Loader2 size={16} className="spin" /> Loading…</div>}
        {listing?.error && <div className="browser-msg err">{listing.error}</div>}
        {!busy && listing && !listing.error && (
          <>
            {listing.parent && <button className="browser-row" onClick={() => go(listing.parent)}><FolderOpen size={16} /><span>..</span></button>}
            {listing.dirs.map((d) => (
              <button key={d} className="browser-row" onClick={() => go(listing.path.replace(/[\\/]+$/, '') + sep + d)}><Folder size={16} /><span>{d}</span><ChevronRight size={14} className="muted" /></button>
            ))}
            {!listing.dirs.length && <div className="browser-msg">No subfolders</div>}
          </>
        )}
      </div>
      <div className="modal-actions">
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!listing || !!listing.error} onClick={() => listing && onPick(listing.path)} data-testid="browser-pick">Use this folder</button>
      </div>
    </Modal>
  );
}

export function Home() {
  const settings = useStore((s) => s.settings)!;
  const sessions = useStore((s) => s.sessions);
  const statuses = useStore((s) => s.statuses);
  const { start, open, setModal, setToast, loadEnvInfo } = useStore.getState();
  const [envId, setEnvId] = useState(settings.defaultEnvId);
  const env = settings.environments.find((e) => e.id === envId) || settings.environments[0];
  const [cwd, setCwd] = useState<string>(settings.lastFolder[env.id] || '');
  const [model, setModel] = useState<string | null>(settings.defaultModel);
  const [effort, setEffort] = useState<EffortLevel | null>(settings.defaultEffort);
  const [pickedMode, setMode] = useState<PermissionMode>(settings.defaultMode);
  // "Bypass" stays chosen only while Customize still offers it.
  const mode = pickedMode === 'bypassPermissions' && !settings.allowBypass ? 'default' : pickedMode;
  const [browse, setBrowse] = useState(false);

  useEffect(() => {
    setCwd(settings.lastFolder[env.id] || '');
    loadEnvInfo(env.id);
  }, [env.id]);

  const folders = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (f: string) => {
      const k = f.toLowerCase();
      if (f && !seen.has(k)) {
        seen.add(k);
        out.push(f);
      }
    };
    (settings.recentFolders[env.id] || []).forEach(add);
    [...sessions].filter((m) => m.envId === env.id).sort((a, b) => b.updatedAt - a.updatedAt).forEach((m) => add(m.cwd));
    return out.slice(0, 12);
  }, [sessions, settings.recentFolders, env.id]);

  const pick = async () => {
    if (env.kind === 'local') {
      const p = await api.pickFolder();
      if (p) setCwd(p);
    } else setBrowse(true);
  };

  const folderItems = (): MenuItem[] => [
    ...(folders.length ? [{ key: 'h', heading: true, label: 'Recent' } as MenuItem] : []),
    ...folders.map((f) => ({ key: f, label: baseName(f), hint: f, checked: f === cwd, icon: <Folder size={15} />, onSelect: () => setCwd(f) })),
    ...(folders.length ? [{ key: 's', separator: true, label: '' } as MenuItem] : []),
    { key: 'browse', label: env.kind === 'local' ? 'Choose a folder…' : `Browse ${env.name}…`, icon: <FolderOpen size={15} />, onSelect: pick },
  ];

  const active = sessions.filter((m) => statuses[m.id] && statuses[m.id].state !== 'exited').sort((a, b) => b.updatedAt - a.updatedAt);

  return (
    <div className="home" data-testid="home">
      <div className="home-inner">
        <h1 className="greeting"><Spark size={44} /><span>{greeting()}, {settings.displayName}</span></h1>
        <Composer
          variant="home"
          autoFocus
          draftKey="new"
          envId={env.id}
          cwd={cwd}
          placeholder={cwd ? 'What should Claude work on?  Type / for commands, @ for files' : 'Choose a folder below, then describe the task'}
          model={<ModelPicker envId={env.id} model={model} effort={effort} onModel={setModel} onEffort={setEffort} />}
          onSubmit={async (text, attachments) => {
            if (!cwd) throw new Error('Choose a folder for this session first.');
            await start({ envId: env.id, cwd, model, effort, mode, text, attachments }).catch((e) => { throw new Error(cleanError(e)); });
          }}
          below={
            <>
              <Menu
                testId="env-picker"
                width={280}
                items={[
                  ...settings.environments.map((e) => ({ key: e.id, label: e.name, hint: e.kind === 'ssh' ? `ssh ${e.host}` : 'This computer', icon: e.kind === 'ssh' ? <Server size={15} /> : <Laptop size={15} />, checked: e.id === env.id, onSelect: () => setEnvId(e.id) })),
                  { key: 's', separator: true, label: '' },
                  { key: 'manage', label: 'Add or manage environments…', onSelect: () => setModal('settings') },
                ]}
                trigger={<>{env.kind === 'ssh' ? <Server size={15} /> : <Laptop size={15} />}<span>{env.name}</span></>}
              />
              <Menu testId="folder-picker" width={380} items={folderItems} trigger={<><Folder size={15} /><span>{cwd ? baseName(cwd) : 'Project or folder'}</span></>} title={cwd || 'Choose the folder Claude works in'} />
              <ModePicker mode={mode} onChange={setMode} />
            </>
          }
        />
        {active.length > 0 && (
          <div className="active" data-testid="active-list">
            <div className="active-head">
              <span>Active</span>
              <button className="link-btn" onClick={() => active.forEach((m) => { const st = statuses[m.id]; if (st && st.state === 'idle') api.stopSession(m.id).catch((e) => setToast(cleanError(e))); })}>Clear active</button>
            </div>
            {active.map((m) => {
              const st = statuses[m.id];
              const needs = st.state === 'requires_action';
              return (
                <div key={m.id} className="active-row" onClick={() => open(m.id)}>
                  <span className={`active-icon ${st.state}`}>{needs ? <Hand size={17} /> : st.state === 'running' || st.state === 'starting' ? <Loader2 size={17} className="spin" /> : <ListChecks size={17} />}</span>
                  <span className="active-text">
                    <span className="active-title">{m.title}</span>
                    <span className="active-sub">{needs ? 'Permissions needed' : st.state === 'running' ? 'Working' : st.state === 'starting' ? 'Starting' : 'Ready'} · {baseName(m.cwd)} · {relTime(m.updatedAt)}</span>
                  </span>
                  {needs ? <button className="btn sm">Review</button> : <ArrowUp size={16} className="muted rot90" />}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {browse && <FolderBrowser envId={env.id} start={cwd || null} onClose={() => setBrowse(false)} onPick={(p) => { setCwd(p); setBrowse(false); }} />}
    </div>
  );
}
