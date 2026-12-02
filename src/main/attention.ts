// What to tell the user when a session wants them while the window is in the background.
// Only wording lives here, so it can be unit-tested; index.ts decides when to say it.
import type { Frame, PermissionRequest } from '@shared/types';
import { toolSummary } from '@shared/model';

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export function attentionForRequest(p: PermissionRequest): string {
  if (p.toolName === 'AskUserQuestion') return 'Claude has a question for you.';
  if (p.toolName === 'ExitPlanMode') return 'Claude has a plan ready for you to review.';
  const { verb, target } = toolSummary(p.toolName, p.input);
  return clip(`Waiting for your permission: ${[verb, target].filter(Boolean).join(' ')}`.replace(/\s+/g, ' '), 180);
}

/** Null when the end of the turn is not news: the user stopped it themselves. */
export function attentionForTurn(result: Frame): string | null {
  if (/abort|interrupt/i.test(String(result.terminal_reason || ''))) return null;
  if (!result.is_error) return 'Claude has finished.';
  const why = typeof result.result === 'string' ? result.result.replace(/\s+/g, ' ').trim() : '';
  return clip(why ? `Stopped on an error: ${why}` : 'Stopped on an error.', 180);
}
