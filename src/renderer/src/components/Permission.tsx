import { useState } from 'react';
import { Check, ShieldQuestion } from 'lucide-react';
import type { PermissionRequest } from '@shared/types';
import { toolSummary, type ToolItem } from '@shared/model';
import { api, cleanError, useStore } from '../store';
import { Markdown } from './Markdown';
import { ToolDetail, toolIcon } from './Tools';
import { Boundary } from './ui';

/** Answering can fail (the request was withdrawn, the process went away); the card must say so. */
const answerOrToast = (sessionId: string, requestId: string, response: any) => api.answerPermission(sessionId, requestId, response).catch((e) => useStore.getState().setToast(cleanError(e)));

function describeRule(s: any): string {
  if (s?.type === 'setMode') return s.mode === 'acceptEdits' ? 'Allow all edits this session' : `Switch to ${s.mode} mode`;
  if (s?.type === 'addRules' && s.rules?.length) {
    const r = s.rules[0];
    const what = r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName;
    return `Always allow ${what}${s.rules.length > 1 ? ` +${s.rules.length - 1}` : ''}${s.destination === 'session' ? ' this session' : ''}`;
  }
  if (s?.type === 'addDirectories') return `Allow access to ${s.directories?.[0]}`;
  return 'Always allow';
}

function Question({ sessionId, req }: { sessionId: string; req: PermissionRequest }) {
  const questions: any[] = req.input.questions || [];
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  const [other, setOther] = useState<Record<number, string>>({});
  const answerOf = (k: number) => [...(picked[k] || []).filter((l) => l !== '__other'), ...((picked[k] || []).includes('__other') && other[k]?.trim() ? [other[k].trim()] : [])];
  const complete = questions.every((_q, k) => answerOf(k).length > 0);
  const toggle = (k: number, label: string, multi: boolean) =>
    setPicked((p) => {
      const cur = p[k] || [];
      return { ...p, [k]: multi ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : [label] };
    });
  const submit = () => {
    const answers: Record<string, string> = {};
    questions.forEach((q, k) => (answers[q.question] = answerOf(k).join(', ')));
    answerOrToast(sessionId, req.requestId, { behavior: 'allow', updatedInput: { ...req.input, answers } });
  };
  return (
    <div className="perm question" data-testid="question-card">
      {questions.map((q, k) => (
        <div key={k} className="q-block">
          <div className="q-head">
            {q.header && <span className="q-chip">{q.header}</span>}
            <span className="q-text">{q.question}</span>
          </div>
          <div className="q-options">
            {(q.options || []).map((o: any) => {
              const on = (picked[k] || []).includes(o.label);
              return (
                <button key={o.label} className={`q-option${on ? ' on' : ''}`} onClick={() => toggle(k, o.label, !!q.multiSelect)}>
                  <span className={`q-mark${q.multiSelect ? ' multi' : ''}`}>{on && <Check size={12} />}</span>
                  <span>
                    <span className="q-label">{o.label}</span>
                    {o.description && <span className="q-desc">{o.description}</span>}
                  </span>
                </button>
              );
            })}
            <div className={`q-option other${(picked[k] || []).includes('__other') ? ' on' : ''}`}>
              <span className={`q-mark${q.multiSelect ? ' multi' : ''}`} onClick={() => toggle(k, '__other', !!q.multiSelect)}>{(picked[k] || []).includes('__other') && <Check size={12} />}</span>
              <input
                placeholder="Something else…"
                value={other[k] || ''}
                onFocus={() => !(picked[k] || []).includes('__other') && toggle(k, '__other', !!q.multiSelect)}
                onChange={(e) => setOther((o) => ({ ...o, [k]: e.target.value }))}
                onKeyDown={(e) => e.key === 'Enter' && complete && submit()}
              />
            </div>
          </div>
        </div>
      ))}
      <div className="perm-actions">
        <button className="btn ghost" onClick={() => answerOrToast(sessionId, req.requestId, { behavior: 'deny', message: 'The user chose not to answer these questions. Ask in plain text if you still need the information, or proceed with your best judgement.' })}>
          Skip
        </button>
        <button className="btn primary" disabled={!complete} onClick={submit} data-testid="question-submit">
          Submit
        </button>
      </div>
    </div>
  );
}

function Plan({ sessionId, req }: { sessionId: string; req: PermissionRequest }) {
  const [feedback, setFeedback] = useState('');
  const [revise, setRevise] = useState(false);
  const approve = (mode: 'acceptEdits' | 'default') => answerOrToast(sessionId, req.requestId, { behavior: 'allow', updatedInput: req.input, updatedPermissions: [{ type: 'setMode', mode, destination: 'session' }] });
  return (
    <div className="perm plan" data-testid="plan-card">
      <div className="perm-title">Claude's plan</div>
      <div className="plan-box"><Markdown text={String(req.input.plan || '')} /></div>
      {revise && <textarea autoFocus className="perm-input" placeholder="What should change about this plan?" value={feedback} onChange={(e) => setFeedback(e.target.value)} />}
      <div className="perm-actions">
        {revise ? (
          <>
            <button className="btn ghost" onClick={() => setRevise(false)}>Back</button>
            <button className="btn primary" disabled={!feedback.trim()} onClick={() => answerOrToast(sessionId, req.requestId, { behavior: 'deny', message: `The user wants changes to the plan before you start: ${feedback.trim()}` })}>Send feedback</button>
          </>
        ) : (
          <>
            <button className="btn ghost" onClick={() => setRevise(true)}>Keep planning</button>
            <button className="btn" onClick={() => approve('default')}>Approve, ask before edits</button>
            <button className="btn primary" onClick={() => approve('acceptEdits')} data-testid="plan-approve">Approve and auto-accept edits</button>
          </>
        )}
      </div>
    </div>
  );
}

export function PermissionCard({ sessionId, req, more }: { sessionId: string; req: PermissionRequest; more: number }) {
  const [denying, setDenying] = useState(false);
  const [msg, setMsg] = useState('');
  if (req.toolName === 'AskUserQuestion') return <Question sessionId={sessionId} req={req} />;
  if (req.toolName === 'ExitPlanMode') return <Plan sessionId={sessionId} req={req} />;
  const { verb, target } = toolSummary(req.toolName, req.input);
  const fake: ToolItem = { kind: 'tool', id: req.toolUseId, name: req.toolName, input: req.input, status: 'running' };
  const answer = (response: any) => answerOrToast(sessionId, req.requestId, response);
  return (
    <div className="perm" data-testid="permission-card">
      <div className="perm-title">
        <ShieldQuestion size={16} />
        <span>Allow Claude to {permVerb(req.toolName)}?</span>
        {more > 0 && <span className="perm-more">+{more} more waiting</span>}
      </div>
      <div className="perm-sub">
        <span className="tool-icon">{toolIcon(req.toolName)}</span>
        <span>{req.title || verb}</span>
        {target && <span className="tool-target">{target}</span>}
      </div>
      {req.decisionReason && <div className="perm-reason">{req.decisionReason}</div>}
      <div className="perm-detail">
        {/* Whatever the request carries, it has to stay possible to see it and to answer it. */}
        <Boundary resetKey={req.requestId} fallback={<pre className="perm-raw">{JSON.stringify(req.input, null, 2)}</pre>}>
          <ToolDetail item={fake} preview />
        </Boundary>
      </div>
      {denying && <textarea autoFocus className="perm-input" placeholder="Tell Claude what to do instead (optional)" value={msg} onChange={(e) => setMsg(e.target.value)} />}
      <div className="perm-actions">
        {denying ? (
          <>
            <button className="btn ghost" onClick={() => setDenying(false)}>Back</button>
            <button className="btn danger" data-testid="perm-deny-confirm" onClick={() => answer({ behavior: 'deny', message: msg.trim() ? `The user declined this action and said: ${msg.trim()}` : 'The user declined this action.', decisionClassification: 'user_reject' })}>Deny</button>
          </>
        ) : (
          <>
            <button className="btn ghost" data-testid="perm-deny" onClick={() => setDenying(true)}>Deny</button>
            {(req.suggestions || []).slice(0, 2).map((s, k) => (
              <button key={k} className="btn" onClick={() => answer({ behavior: 'allow', updatedInput: req.input, updatedPermissions: [s], decisionClassification: 'user_permanent' })}>
                {describeRule(s)}
              </button>
            ))}
            <button className="btn primary" data-testid="perm-allow" onClick={() => answer({ behavior: 'allow', updatedInput: req.input, decisionClassification: 'user_temporary' })}>Allow once</button>
          </>
        )}
      </div>
    </div>
  );
}

function permVerb(tool: string): string {
  if (tool === 'Bash' || tool === 'PowerShell') return 'run this command';
  if (tool === 'Edit' || tool === 'NotebookEdit') return 'edit this file';
  if (tool === 'Write') return 'write this file';
  if (tool === 'Read') return 'read this file';
  if (tool === 'WebFetch') return 'fetch this page';
  if (tool.startsWith('mcp__')) return `use ${tool.split('__')[1]}`;
  return `use ${tool}`;
}
