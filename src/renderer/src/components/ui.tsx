import { Component, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, X } from 'lucide-react';

/**
 * Keeps one part that cannot be drawn from taking the whole window with it. What a model sends
 * is not always the shape a view expects (a to-do list that is not a list, a patch without
 * lines), and without this a single such row leaves a blank window.
 * @param resetKey when this changes the children are tried again
 */
export class Boundary extends Component<{ children: ReactNode; fallback: ReactNode; resetKey?: unknown }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.error('could not render', error);
  }
  componentDidUpdate(prev: { resetKey?: unknown }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export interface MenuItem {
  key: string;
  label: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  heading?: boolean;
  onSelect?: () => void;
}

/** A button that opens an anchored menu. */
export function Menu(props: { trigger: ReactNode; items: MenuItem[] | (() => MenuItem[]); className?: string; align?: 'left' | 'right'; up?: boolean; title?: string; width?: number; testId?: string; footer?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !btn.current || !pop.current) return;
    const b = btn.current.getBoundingClientRect();
    const p = pop.current.getBoundingClientRect();
    let left = props.align === 'right' ? b.right - p.width : b.left;
    left = Math.max(8, Math.min(left, window.innerWidth - p.width - 8));
    let top = props.up ? b.top - p.height - 6 : b.bottom + 6;
    if (top + p.height > window.innerHeight - 8) top = Math.max(8, b.top - p.height - 6);
    if (top < 8) top = 8;
    setPos({ left, top });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (pop.current?.contains(e.target as Node) || btn.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', key);
    };
  }, [open]);

  const items = open ? (typeof props.items === 'function' ? props.items() : props.items) : [];
  return (
    <>
      <button ref={btn} type="button" className={props.className || 'chip'} title={props.title} data-testid={props.testId} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>
        {props.trigger}
      </button>
      {open &&
        createPortal(
          <div ref={pop} className="menu" style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width: props.width }} role="menu">
            {items.map((it) =>
              it.separator ? (
                <div key={it.key} className="menu-sep" />
              ) : it.heading ? (
                <div key={it.key} className="menu-heading">{it.label}</div>
              ) : (
                <button key={it.key} type="button" role="menuitem" disabled={it.disabled} className={`menu-item${it.danger ? ' danger' : ''}`} onClick={(e) => { e.stopPropagation(); setOpen(false); it.onSelect?.(); }}>
                  {it.icon && <span className="menu-icon">{it.icon}</span>}
                  <span className="menu-text">
                    <span>{it.label}</span>
                    {it.hint && <span className="menu-hint">{it.hint}</span>}
                  </span>
                  {it.checked && <Check size={15} className="menu-check" />}
                </button>
              ),
            )}
            {props.footer}
          </div>,
          document.body,
        )}
    </>
  );
}

export function Modal(props: { title: string; onClose: () => void; children: ReactNode; width?: number; testId?: string }) {
  // Escape must close the way the other ways out do, with what has been typed since the dialog
  // opened: the handler is registered once, so it reads the current onClose rather than the first.
  const onClose = useRef(props.onClose);
  onClose.current = props.onClose;
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose.current();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="modal" style={{ width: props.width ?? 560 }} data-testid={props.testId}>
        <div className="modal-head">
          <h2>{props.title}</h2>
          <button className="icon-btn" onClick={props.onClose} title="Close"><X size={18} /></button>
        </div>
        <div className="modal-body">{props.children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function Spark({ size = 28, spin = false }: { size?: number; spin?: boolean }) {
  // An eight-ray burst drawn here; not a reproduction of any logo file.
  const rays = [0, 45, 90, 135, 180, 225, 270, 315];
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={spin ? 'spark spin' : 'spark'} aria-hidden>
      {rays.map((r, i) => (
        <rect key={r} x="14.6" y={i % 2 ? 3.5 : 1.5} width="2.8" height={i % 2 ? 10 : 12} rx="1.4" fill="currentColor" transform={`rotate(${r} 16 16)`} />
      ))}
    </svg>
  );
}
