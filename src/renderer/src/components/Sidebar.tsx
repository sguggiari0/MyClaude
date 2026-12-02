import { useMemo, useState } from 'react';
import { Archive, ArchiveRestore, ChevronDown, Copy, FolderOpen, GitBranch, GitFork, Hand, ListFilter, Loader2, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Server, Settings as Cog, SlidersHorizontal, Terminal, Trash2, Unplug } from 'lucide-react';
import type { GroupBy, SessionMeta } from '@shared/types';
import { api, baseName, cleanError, useStore } from '../store';
import { Menu, type MenuItem } from './ui';

function dateBucket(ms: number): string {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= start) return 'Today';
  if (ms >= start - 86_400_000) return 'Yesterday';
  if (ms >= start - 7 * 86_400_000) return 'Previous 7 days';
  if (ms >= start - 30 * 86_400_000) return 'Previous 30 days';
  return 'Older';
}

export function Sidebar() {
  const sessions = useStore((s) => s.sessions);
  const settings = useStore((s) => s.settings)!;
  const statuses = useStore((s) => s.statuses);
  const unread = useStore((s) => s.unread);
  const envErrors = useStore((s) => s.envErrors);
  const current = useStore((s) => s.current);
  const view = useStore((s) => s.view);
  const { open, patchSettings, setModal, setToast } = useStore.getState();
  const fail = (e: unknown) => setToast(cleanError(e));
  const [envFilter, setEnvFilter] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [limit, setLimit] = useState(60);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const envName = (id: string) => settings.environments.find((e) => e.id === id)?.name || id;
  const multiEnv = settings.environments.length > 1;

  const groups = useMemo(() => {
    const list = sessions.filter((m) => (showArchived ? m.archived : !m.archived) && (!envFilter || m.envId === envFilter)).sort((a, b) => b.updatedAt - a.updatedAt);
    const keyOf = (m: SessionMeta) =>
      settings.groupBy === 'date' ? dateBucket(m.updatedAt) : settings.groupBy === 'folder' ? (m.cwd ? baseName(m.cwd) : 'No folder') + (multiEnv && m.envId !== 'local' ? ` · ${envName(m.envId)}` : '') : settings.groupBy === 'branch' ? m.gitBranch || 'No branch' : envName(m.envId);
    const map = new Map<string, SessionMeta[]>();
    for (const m of list.slice(0, limit)) {
      const k = keyOf(m);
      if (!map.has(k)) map.set(k, []);
      map.get(k)!.push(m);
    }
    return { groups: [...map], total: list.length };
  }, [sessions, settings.groupBy, envFilter, showArchived, limit, settings.environments]);

  const rowMenu = (m: SessionMeta): MenuItem[] => [
    { key: 'rename', label: 'Rename', icon: <Pencil size={15} />, onSelect: () => setRenaming(m.id) },
    { key: 'fork', label: 'Fork into a new session', icon: <GitFork size={15} />, onSelect: () => api.forkSession(m.id).then((r) => open(r.sessionId)).catch(fail) },
    { key: 'copy', label: 'Copy session ID', icon: <Copy size={15} />, onSelect: () => navigator.clipboard.writeText(m.id) },
    ...(m.envId === 'local' && m.cwd
      ? [
          { key: 'folder', label: 'Open folder', icon: <FolderOpen size={15} />, onSelect: () => api.openPath(m.cwd).catch(fail) },
          { key: 'term', label: 'Open terminal here', icon: <Terminal size={15} />, onSelect: () => api.openTerminal(m.cwd).catch(fail) },
        ]
      : []),
    { key: 's', separator: true, label: '' },
    { key: 'archive', label: m.archived ? 'Unarchive' : 'Archive', icon: m.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />, onSelect: () => api.archiveSession(m.id, !m.archived).catch(fail) },
    ...(m.envId === 'local' ? [{ key: 'delete', label: 'Delete (to Recycle Bin)', danger: true, icon: <Trash2 size={15} />, onSelect: () => { if (current === m.id) open(null); api.deleteSession(m.id).catch(fail); } }] : []),
  ];
  // An environment that cannot be reached still shows what was known of it; say that this is why nothing new appears.
  const unreachable = settings.environments.filter((e) => envErrors[e.id] && (!envFilter || envFilter === e.id));
  const refresh = async () => {
    setRefreshing(true);
    await api.listSessions(true).catch(fail);
    setTimeout(() => setRefreshing(false), 900);
  };

  const GROUP_LABEL: Record<GroupBy, string> = { date: 'Date', folder: 'Folder', branch: 'Branch', environment: 'Environment' };

  return (
    <aside className="sidebar" data-testid="sidebar">
      <nav className="nav">
        <button className={`nav-item${view === 'home' ? ' on' : ''}`} onClick={() => open(null)} data-testid="nav-new"><Plus size={18} /><span>New</span></button>
        <button className="nav-item" onClick={() => setModal('search')} data-testid="nav-search"><Search size={18} /><span>Search</span></button>
        <button className="nav-item" onClick={() => setModal('settings')} data-testid="nav-settings"><SlidersHorizontal size={18} /><span>Customize</span></button>
      </nav>
      <div className="side-head">
        <Menu
          className="side-title"
          width={240}
          items={[
            { key: 'all', label: 'All environments', checked: !envFilter, onSelect: () => setEnvFilter(null) },
            ...settings.environments.map((e) => ({ key: e.id, label: e.name, hint: e.kind === 'ssh' ? e.host : undefined, checked: envFilter === e.id, onSelect: () => setEnvFilter(e.id) })),
            { key: 's', separator: true, label: '' },
            { key: 'arch', label: 'Show archived', checked: showArchived, onSelect: () => setShowArchived((v) => !v) },
          ]}
          trigger={<><span>{showArchived ? 'Archived' : envFilter ? envName(envFilter) : 'Sessions'}</span><ChevronDown size={14} /></>}
        />
        <div className="spacer" />
        <button className="icon-btn sm" title="Refresh" onClick={refresh}>
          <RefreshCw size={15} className={refreshing ? 'spin' : ''} />
        </button>
        <Menu
          className="icon-btn sm"
          align="right"
          width={200}
          title="Group sessions"
          testId="group-menu"
          items={[{ key: 'h', heading: true, label: 'Group by' }, ...(['date', 'folder', 'branch', 'environment'] as GroupBy[]).map((g) => ({ key: g, label: GROUP_LABEL[g], checked: settings.groupBy === g, onSelect: () => patchSettings({ groupBy: g }) }))]}
          trigger={<ListFilter size={16} />}
        />
      </div>
      <div className="side-list" data-testid="session-list">
        {unreachable.map((e) => (
          <button key={e.id} className="side-warn" title={`${envErrors[e.id]}\nClick to try again.`} onClick={refresh} data-testid="env-error">
            <Unplug size={14} />
            <span>Can't reach {e.name}</span>
          </button>
        ))}
        {groups.groups.length === 0 && <div className="side-empty">{showArchived ? 'Nothing archived.' : 'No sessions yet. Start one with New.'}</div>}
        {groups.groups.map(([label, list]) => (
          <div key={label} className="side-group">
            <div className="side-group-label">{settings.groupBy === 'branch' && label !== 'No branch' ? <GitBranch size={12} /> : null}{label}</div>
            {list.map((m) => {
              const st = statuses[m.id];
              const running = st?.state === 'running' || st?.state === 'starting';
              const needs = st?.state === 'requires_action';
              return (
                <div key={m.id} className={`side-row${current === m.id && view === 'chat' ? ' on' : ''}`} onClick={() => renaming !== m.id && open(m.id)} title={`${m.title}\n${m.cwd}${m.gitBranch ? ' · ' + m.gitBranch : ''}`} data-testid="session-row">
                  <span className="side-status">
                    {needs ? <Hand size={15} className="needs" /> : running ? <Loader2 size={14} className="spin" /> : unread[m.id] ? <span className="dot unread" /> : <span className="dot" />}
                  </span>
                  {renaming === m.id ? (
                    <input
                      autoFocus
                      className="side-rename"
                      defaultValue={m.title}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={() => setRenaming(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const v = e.currentTarget.value;
                          setRenaming(null);
                          api.renameSession(m.id, v).catch((err) => setToast(cleanError(err)));
                        } else if (e.key === 'Escape') setRenaming(null);
                      }}
                    />
                  ) : (
                    <span className="side-text">{m.title}</span>
                  )}
                  {m.envId !== 'local' && <span title={envName(m.envId)} className="side-remote"><Server size={12} /></span>}
                  <Menu className="side-more" align="right" width={230} items={() => rowMenu(m)} trigger={<MoreHorizontal size={16} />} />
                </div>
              );
            })}
          </div>
        ))}
        {groups.total > limit && <button className="side-viewall" onClick={() => setLimit((l) => l + 100)}>View all ({groups.total})</button>}
      </div>
      <div className="side-foot">
        <span className="avatar">{(settings.displayName[0] || '?').toUpperCase()}</span>
        <span className="side-user">{settings.displayName}</span>
        <div className="spacer" />
        <button className="icon-btn sm" title="Settings" onClick={() => setModal('settings')}><Cog size={16} /></button>
      </div>
    </aside>
  );
}
