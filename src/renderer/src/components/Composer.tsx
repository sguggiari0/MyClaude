import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, ChevronDown, FileText, Plus, Square, X } from 'lucide-react';
import { EFFORT_LABEL, MODE_INFO, modelLabel, type Attachment, type EffortLevel, type ModelInfo, type PermissionMode } from '@shared/types';
import { api, cleanError, useStore } from '../store';
import { Menu, type MenuItem } from './ui';

const EFFORTS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function findModel(models: ModelInfo[], value: string | null | undefined): ModelInfo | undefined {
  if (!value) return undefined;
  return models.find((m) => m.value === value) || models.find((m) => m.value !== 'default' && m.resolvedModel === value) || models.find((m) => m.resolvedModel && value.replace(/\[1m\]$/, '').endsWith(m.resolvedModel.replace(/^us\.|^eu\.|^global\./, '')));
}

export function ModelPicker(props: { envId: string; model: string | null; effort: EffortLevel | null; onModel(m: string): void; onEffort(e: EffortLevel): void; up?: boolean }) {
  const info = useStore((s) => s.envInfo[props.envId]);
  const models = info?.models || [];
  const effective = props.model ?? info?.defaultModel ?? null;
  const cur = findModel(models, effective);
  const effort = props.effort ?? info?.defaultEffort ?? null;
  const levels = cur ? cur.supportedEffortLevels || [] : EFFORTS;
  const items = (): MenuItem[] => [
    { key: 'h1', heading: true, label: 'Model' },
    ...(models.length
      ? models
          .filter((m) => m.value !== 'default')
          .sort((a, b) => Number(/legacy/i.test(a.description)) - Number(/legacy/i.test(b.description)))
          .map((m) => ({ key: m.value, label: modelLabel(m), hint: m.description.includes(' · ') ? m.description.split(' · ').slice(1).join(' · ') : undefined, checked: cur?.value === m.value, onSelect: () => props.onModel(m.value) }))
      : [{ key: 'none', label: info?.error ? 'Could not load models' : 'Loading models…', hint: info?.error, disabled: true }]),
    ...(levels.length
      ? [{ key: 's', separator: true, label: '' }, { key: 'h2', heading: true, label: 'Effort' }, ...levels.map((e) => ({ key: e, label: EFFORT_LABEL[e], checked: effort === e, onSelect: () => props.onEffort(e) }))]
      : []),
  ];
  return (
    <Menu
      className="chip model-chip"
      align="right"
      up={props.up}
      width={320}
      testId="model-picker"
      items={items}
      trigger={
        <>
          <span>{modelLabel(cur, effective)}</span>
          {effort && levels.includes(effort) && <span className="muted">{EFFORT_LABEL[effort]}</span>}
        </>
      }
    />
  );
}

export function ModePicker(props: { mode: PermissionMode; onChange(m: PermissionMode): void; up?: boolean }) {
  const allowBypass = useStore((s) => s.settings?.allowBypass);
  const modes: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto', ...(allowBypass || props.mode === 'bypassPermissions' ? (['bypassPermissions'] as PermissionMode[]) : [])];
  return (
    <Menu
      className={`chip${props.mode === 'bypassPermissions' ? ' warn' : ''}`}
      up={props.up}
      width={300}
      testId="mode-picker"
      items={modes.map((m) => ({ key: m, label: MODE_INFO[m].label, hint: MODE_INFO[m].hint, checked: props.mode === m, onSelect: () => props.onChange(m) }))}
      trigger={<span>{MODE_INFO[props.mode]?.label || props.mode}</span>}
    />
  );
}

interface Suggest {
  kind: 'slash' | 'file';
  items: { label: string; hint?: string; insert: string }[];
  start: number;
  index: number;
}

export function Composer(props: {
  placeholder: string;
  busy?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  draftKey: string;
  envId: string;
  cwd: string;
  variant: 'home' | 'chat';
  below?: ReactNode;
  model: ReactNode;
  onSubmit(text: string, attachments: Attachment[]): Promise<void> | void;
  onStop?(): void;
}) {
  const [text, setText] = useState(() => localStorage.getItem(`draft:${props.draftKey}`) || '');
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  const [drag, setDrag] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const commands = useStore((s) => s.envInfo[props.envId]?.commands);
  const setToast = useStore((s) => s.setToast);
  const reqId = useRef(0);

  useEffect(() => {
    setText(localStorage.getItem(`draft:${props.draftKey}`) || '');
    setAtts([]);
    setSuggest(null);
    if (props.autoFocus) ta.current?.focus();
  }, [props.draftKey]);

  useEffect(() => {
    if (text) localStorage.setItem(`draft:${props.draftKey}`, text);
    else localStorage.removeItem(`draft:${props.draftKey}`);
    const el = ta.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 320) + 'px';
    }
  }, [text]);

  const slashItems = useMemo(() => (commands || []).map((c) => ({ label: '/' + c.name, hint: c.description, insert: '/' + c.name + ' ' })), [commands]);

  const update = (value: string, caret: number) => {
    setText(value);
    const before = value.slice(0, caret);
    const slash = /^\/([\w:-]*)$/.exec(before);
    if (slash) {
      const qy = slash[1].toLowerCase();
      const items = slashItems.filter((i) => i.label.slice(1).toLowerCase().includes(qy)).sort((a, b) => Number(b.label.slice(1).toLowerCase().startsWith(qy)) - Number(a.label.slice(1).toLowerCase().startsWith(qy))).slice(0, 12);
      setSuggest(items.length ? { kind: 'slash', items, start: 0, index: 0 } : null);
      return;
    }
    const at = /(^|\s)@([^\s@]*)$/.exec(before);
    if (at && props.cwd) {
      const start = caret - at[2].length - 1;
      const id = ++reqId.current;
      api.fileSuggestions(props.envId, props.cwd, at[2]).then((files) => {
        if (id !== reqId.current) return;
        setSuggest(files.length ? { kind: 'file', items: files.map((f) => ({ label: f, insert: (/\s/.test(f) ? `@"${f}"` : '@' + f) + ' ' })), start, index: 0 } : null);
      }).catch(() => {});
      return;
    }
    reqId.current++;
    setSuggest(null);
  };

  const accept = (k: number) => {
    if (!suggest) return;
    const el = ta.current!;
    const caret = el.selectionStart;
    const it = suggest.items[k];
    const value = text.slice(0, suggest.start) + it.insert + text.slice(caret);
    setText(value);
    setSuggest(null);
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = suggest.start + it.insert.length;
    });
  };

  const addFiles = async (files: File[]) => {
    const next: Attachment[] = [];
    for (const f of files) {
      const p = api.pathForFile?.(f) || undefined;
      if (f.type.startsWith('image/')) {
        const dataUrl = await new Promise<string>((res, rej) => {
          const r = new FileReader();
          r.onload = () => res(String(r.result));
          r.onerror = () => rej(r.error);
          r.readAsDataURL(f);
        });
        next.push({ kind: 'image', name: f.name || 'pasted image', path: p, dataUrl, size: f.size });
      } else if (p) next.push({ kind: 'file', name: f.name, path: p, size: f.size });
      else setToast(`${f.name} can't be attached: it has no path on disk.`);
    }
    if (next.length) setAtts((a) => [...a, ...next]);
  };

  const submit = async () => {
    const t = text.trim();
    if ((!t && !atts.length) || props.disabled) return;
    const sent = atts;
    setText('');
    setAtts([]);
    setSuggest(null);
    try {
      await props.onSubmit(t, sent);
    } catch (e: any) {
      // Give back what was not sent, ahead of anything typed while it was on its way.
      setText((now) => (now ? `${t}\n${now}` : t));
      setAtts((now) => [...sent, ...now]);
      setToast(cleanError(e));
    }
  };

  const canSend = (!!text.trim() || atts.length > 0) && !props.disabled;
  return (
    <div className={`composer v-${props.variant}`}>
      <div
        className={`composer-box${drag ? ' drag' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); addFiles([...e.dataTransfer.files]); }}
      >
        {suggest && (
          <div className="suggest" data-testid="suggest">
            {suggest.items.map((it, k) => (
              <button key={it.label} className={`suggest-item${k === suggest.index ? ' on' : ''}`} onMouseDown={(e) => { e.preventDefault(); accept(k); }} onMouseEnter={() => setSuggest({ ...suggest, index: k })}>
                <span className="suggest-label">{it.label}</span>
                {it.hint && <span className="suggest-hint">{it.hint}</span>}
              </button>
            ))}
          </div>
        )}
        {atts.length > 0 && (
          <div className="atts">
            {atts.map((a, k) => (
              <div key={k} className={`att ${a.kind}`} title={a.path || a.name}>
                {a.kind === 'image' ? <img src={a.dataUrl} alt="" /> : <><FileText size={15} /><span>{a.name}</span></>}
                <button className="att-x" onClick={() => setAtts((x) => x.filter((_, i) => i !== k))} title="Remove"><X size={12} /></button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={ta}
          rows={props.variant === 'home' ? 2 : 1}
          value={text}
          placeholder={props.placeholder}
          data-testid="composer-input"
          onChange={(e) => update(e.target.value, e.target.selectionStart)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (suggest) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const n = suggest.items.length;
                setSuggest({ ...suggest, index: (suggest.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n });
                return;
              }
              if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                e.preventDefault();
                accept(suggest.index);
                return;
              }
              if (e.key === 'Escape') {
                e.stopPropagation();
                setSuggest(null);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            } else if (e.key === 'Escape' && props.busy) props.onStop?.();
          }}
        />
        <div className="composer-row">
          <button className="icon-btn" title="Attach files or images" data-testid="attach" onClick={() => api.pickFiles().then((picked) => picked.length && setAtts((a) => [...a, ...picked]), (e) => setToast(cleanError(e)))}>
            <Plus size={20} />
          </button>
          <div className="spacer" />
          {props.variant === 'home' && props.model}
          {props.busy && !canSend ? (
            <button className="send stop" title="Stop (Esc)" data-testid="stop" onClick={props.onStop}><Square size={13} fill="currentColor" /></button>
          ) : (
            <button className="send" title="Send (Enter)" data-testid="send" disabled={!canSend} onClick={submit}><ArrowUp size={18} /></button>
          )}
        </div>
      </div>
      <div className="composer-below">
        {props.below}
        <div className="spacer" />
        {props.variant === 'chat' && props.model}
      </div>
    </div>
  );
}

export function Chevron() {
  return <ChevronDown size={14} className="muted" />;
}
