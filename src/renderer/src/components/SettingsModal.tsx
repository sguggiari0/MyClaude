import { useEffect, useRef, useState } from 'react';
import { Laptop, Loader2, Plus, Server, Trash2 } from 'lucide-react';
import type { Environment } from '@shared/types';
import { api, relTime, useStore } from '../store';
import { Modal } from './ui';

function EnvRow({ env, onChange, onRemove }: { env: Environment; onChange(e: Environment): void; onRemove(): void }) {
  const [test, setTest] = useState<{ busy?: boolean; ok?: boolean; detail?: string }>({});
  const info = useStore((s) => s.envInfo[env.id]);
  const run = async () => {
    setTest({ busy: true });
    const r = await api.testEnvironment(env).catch((e) => ({ ok: false, detail: String(e?.message || e) }));
    setTest(r);
    if (r.ok) useStore.getState().loadEnvInfo(env.id, false);
  };
  return (
    <div className="env-card" data-testid="env-card">
      <div className="env-top">
        {env.kind === 'ssh' ? <Server size={16} /> : <Laptop size={16} />}
        <input className="env-name" value={env.name} onChange={(e) => onChange({ ...env, name: e.target.value })} placeholder="Name" />
        <button className="btn sm" onClick={run} disabled={test.busy || (env.kind === 'ssh' && !env.host)} data-testid="env-test">{test.busy ? <Loader2 size={13} className="spin" /> : 'Test'}</button>
        {env.id !== 'local' && <button className="icon-btn sm" title="Remove" onClick={onRemove}><Trash2 size={15} /></button>}
      </div>
      {env.kind === 'ssh' && (
        <label className="field">
          <span>SSH host</span>
          <input value={env.host || ''} onChange={(e) => onChange({ ...env, host: e.target.value.trim() })} placeholder="my-workspace.coder  (what you type after ssh)" spellCheck={false} data-testid="env-host" />
        </label>
      )}
      <label className="field">
        <span>Claude command</span>
        <input value={env.claudeCommand || ''} onChange={(e) => onChange({ ...env, claudeCommand: e.target.value || undefined })} placeholder={env.kind === 'ssh' ? 'claude  (found automatically)' : 'claude.exe  (found automatically)'} spellCheck={false} />
      </label>
      {test.detail && <div className={`env-test ${test.ok ? 'ok' : 'bad'}`} data-testid="env-test-result">{test.detail}</div>}
      {!test.detail && info?.version && <div className="env-test">Claude Code {info.version} · {info.models.length} models</div>}
    </div>
  );
}

export function SettingsModal() {
  const settings = useStore((s) => s.settings)!;
  const { patchSettings, setModal } = useStore.getState();
  const [envs, setEnvs] = useState<Environment[]>(settings.environments);
  const [name, setName] = useState(settings.displayName);
  const dirty = useRef(false);
  const save = (next: Environment[]) => {
    setEnvs(next);
    dirty.current = true;
  };
  const close = async () => {
    const clean = envs.filter((e) => e.kind === 'local' || e.host).map((e) => ({ ...e, name: e.name.trim() || e.host || 'Remote' }));
    await patchSettings({ displayName: name.trim() || settings.displayName, ...(dirty.current ? { environments: clean } : {}) });
    if (dirty.current) api.listSessions(true);
    setModal(null);
  };
  return (
    <Modal title="Customize" onClose={close} width={620} testId="settings">
      <h3>Environments</h3>
      <p className="help">Where Claude runs. A remote environment is any machine you can reach with <code>ssh &lt;host&gt;</code> without a password prompt, with Claude Code installed on it.</p>
      {envs.map((e, i) => (
        <EnvRow key={e.id} env={e} onChange={(n) => save(envs.map((x, k) => (k === i ? n : x)))} onRemove={() => save(envs.filter((_, k) => k !== i))} />
      ))}
      <button className="btn" data-testid="env-add" onClick={() => save([...envs, { id: 'ssh-' + Math.random().toString(36).slice(2, 8), kind: 'ssh', name: '', host: '' }])}><Plus size={15} /> Add SSH environment</button>

      <h3>General</h3>
      <label className="field">
        <span>Your name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} data-testid="display-name" />
      </label>
      <label className="check">
        <input type="checkbox" checked={settings.allowBypass} onChange={(e) => patchSettings({ allowBypass: e.target.checked })} data-testid="allow-bypass" />
        <span>
          <b>Offer "Bypass" permission mode</b>
          <span className="help">Lets a session run every command and edit without asking. Only applies to sessions started after turning this on.</span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={settings.autoContinue} onChange={(e) => patchSettings({ autoContinue: e.target.checked })} data-testid="auto-continue-setting" />
        <span>
          <b>Continue by itself when a request is dropped</b>
          <span className="help">When a turn ends with "API Error: 499 Client Closed Request", send a follow-up automatically instead of waiting for you to type "continue". Gives up after a few attempts in a row.</span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={settings.notify} onChange={(e) => patchSettings({ notify: e.target.checked })} data-testid="notify-setting" />
        <span>
          <b>Tell me when a session needs me or has finished</b>
          <span className="help">While this window is in the background: flashes its taskbar button and shows a notification. Clicking the notification opens the session.</span>
        </span>
      </label>
      <div className="modal-actions"><button className="btn primary" onClick={close} data-testid="settings-done">Done</button></div>
    </Modal>
  );
}

export function SearchModal() {
  const sessions = useStore((s) => s.sessions);
  const { open, setModal } = useStore.getState();
  const [qy, setQy] = useState('');
  const [deep, setDeep] = useState<{ id: string; snippet: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDeep([]);
    setSel(0);
    const text = qy.trim();
    if (text.length < 3) {
      setBusy(false);
      return;
    }
    setBusy(true);
    // Answers can come back out of order, or after the query has moved on; only the latest counts.
    let current = true;
    const t = setTimeout(() => {
      api
        .search(text)
        .then((r) => current && setDeep(r))
        .catch(() => {})
        .finally(() => current && setBusy(false));
    }, 350);
    return () => {
      current = false;
      clearTimeout(t);
    };
  }, [qy]);

  const ql = qy.trim().toLowerCase();
  const shown = sessions.filter((m) => !m.archived);
  const titled = ql
    ? shown.filter((m) => m.title.toLowerCase().includes(ql) || m.cwd.toLowerCase().includes(ql) || m.gitBranch.toLowerCase().includes(ql) || m.firstPrompt.toLowerCase().includes(ql))
    : [...shown].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12);
  const seen = new Set(titled.map((m) => m.id));
  const rows = [
    ...titled.slice(0, 30).map((m) => ({ id: m.id, title: m.title, sub: `${m.cwd} · ${relTime(m.updatedAt)}` })),
    ...deep.filter((d) => !seen.has(d.id)).map((d) => ({ id: d.id, title: sessions.find((s) => s.id === d.id)?.title || d.id, sub: d.snippet })),
  ];
  const at = Math.min(sel, rows.length - 1);

  useEffect(() => {
    list.current?.querySelector('.search-row.on')?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const go = (id: string) => {
    setModal(null);
    open(id);
  };
  return (
    <Modal title="Search sessions" onClose={() => setModal(null)} width={640} testId="search">
      <input
        autoFocus
        className="search-input"
        placeholder="Search titles, folders, branches and message text…"
        value={qy}
        onChange={(e) => setQy(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (rows.length) setSel(Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))));
          } else if (e.key === 'Enter' && rows[at]) go(rows[at].id);
        }}
        data-testid="search-input"
      />
      <div className="search-results" ref={list}>
        {rows.map((r, k) => (
          <button key={r.id} className={`search-row${k === at ? ' on' : ''}`} onClick={() => go(r.id)} onMouseMove={() => k !== at && setSel(k)} data-testid="search-row">
            <span className="search-title">{r.title}</span>
            <span className="search-sub">{r.sub}</span>
          </button>
        ))}
        {busy && <div className="browser-msg"><Loader2 size={15} className="spin" /> Searching message text…</div>}
        {!busy && ql && !rows.length && <div className="browser-msg">No matches</div>}
      </div>
    </Modal>
  );
}
