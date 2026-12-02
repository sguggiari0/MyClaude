import { useEffect } from 'react';
import { AlertTriangle, ArrowLeft, ArrowRight, PanelLeft } from 'lucide-react';
import { useStore } from './store';
import { Sidebar } from './components/Sidebar';
import { Home } from './components/Home';
import { Chat } from './components/Chat';
import { RightPanel } from './components/RightPanel';
import { SettingsModal, SearchModal } from './components/SettingsModal';
import { Boundary } from './components/ui';

// Sessions run in the main process, so reloading the window loses nothing that is under way.
const VIEW_FAILED = (
  <div className="view-error" data-testid="view-error">
    <AlertTriangle size={22} />
    <p>This view could not be displayed.</p>
    <button className="btn" onClick={() => location.reload()}>Reload the window</button>
  </div>
);

export function App() {
  const settings = useStore((s) => s.settings);
  const view = useStore((s) => s.view);
  const current = useStore((s) => s.current);
  const modal = useStore((s) => s.modal);
  const toast = useStore((s) => s.toast);
  const canBack = useStore((s) => s.historyPos > 0);
  const canFwd = useStore((s) => s.historyPos < s.history.length - 1);
  const { init, nav, patchSettings, open, setModal, setToast } = useStore.getState();

  useEffect(() => {
    init();
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') { e.preventDefault(); open(null); }
      else if (e.ctrlKey && e.key.toLowerCase() === 'k') { e.preventDefault(); setModal('search'); }
      else if (e.ctrlKey && e.key === ',') { e.preventDefault(); setModal('settings'); }
      else if (e.altKey && e.key === 'ArrowLeft') nav(-1);
      else if (e.altKey && e.key === 'ArrowRight') nav(1);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  if (!settings) return <div className="boot" />;
  const showPanel = view === 'chat' && current && settings.panelOpen;
  return (
    <div className={`app${settings.sidebarOpen ? '' : ' no-sidebar'}`}>
      <div className="titlebar">
        <div className="titlebar-left">
          <button className="icon-btn" title="Toggle sidebar" data-testid="sidebar-toggle" onClick={() => patchSettings({ sidebarOpen: !settings.sidebarOpen })}><PanelLeft size={18} /></button>
          <button className="icon-btn" title="Back (Alt+Left)" disabled={!canBack} onClick={() => nav(-1)}><ArrowLeft size={18} /></button>
          <button className="icon-btn" title="Forward (Alt+Right)" disabled={!canFwd} onClick={() => nav(1)}><ArrowRight size={18} /></button>
        </div>
      </div>
      {settings.sidebarOpen && <Sidebar />}
      <main className="main">
        <Boundary resetKey={`${view}:${current}`} fallback={VIEW_FAILED}>
          {view === 'chat' && current ? <Chat key={current} id={current} /> : <Home />}
        </Boundary>
      </main>
      {showPanel && (
        <Boundary resetKey={current} fallback={null}>
          <RightPanel id={current!} />
        </Boundary>
      )}
      {modal === 'settings' && <SettingsModal />}
      {modal === 'search' && <SearchModal />}
      {toast && <div className="toast" data-testid="toast" onClick={() => setToast(null)}>{toast}</div>}
    </div>
  );
}
