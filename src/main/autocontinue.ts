// When the app should follow up by itself after a request the gateway dropped.
//
// The CLI retries most API failures on its own. A 499 ("Client Closed Request":
// the gateway gave up on a request that ran long) is not one of them: the turn
// ends on the error and the session sits idle until somebody types "continue".
// Kept free of timers and I/O so the rules can be unit-tested.
import type { Frame } from '@shared/types';
import { apiErrorFromText, apiErrorOf, type ApiError } from '@shared/model';

/** API statuses that end the turn although the same request succeeds when repeated. */
const RETRYABLE_STATUS = new Set([499]);

/** How long to wait before each follow-up. The length is also the cap on
 *  follow-ups in a row, counted until the model gets a reply out again. */
export const AUTO_CONTINUE_DELAYS_MS = [3_000, 20_000, 60_000];

/** The most follow-ups between two messages from the user, however much got through in
 *  between. Each one resends the whole conversation, and nobody may be watching: a request
 *  that is dropped at the same point every time must not be repeated without end. */
export const AUTO_CONTINUE_MAX_PER_PROMPT = 10;

export interface AutoContinuePlan {
  delayMs: number;
  attempt: number;
  of: number;
  reason: string;
}

/** Thinking alone is not a reply: a request dropped after it has still said and done nothing. */
function saysSomething(f: Frame): boolean {
  const content = f.message?.content;
  return Array.isArray(content) && content.some((b: any) => b && b.type !== 'thinking' && b.type !== 'redacted_thinking' && (b.type !== 'text' || !!String(b.text ?? '').trim()));
}

export class AutoContinue {
  private error: ApiError | null = null;
  private attempts = 0;
  private sincePrompt = 0;

  constructor(
    private readonly delays: number[] = AUTO_CONTINUE_DELAYS_MS,
    private readonly maxPerPrompt: number = AUTO_CONTINUE_MAX_PER_PROMPT,
  ) {}

  /** The user sent something of their own, so the allowance of follow-ups starts again. */
  onUserPrompt() {
    this.sincePrompt = 0;
  }

  /** Feed every assistant frame of the main conversation (not a subagent's). */
  onAssistant(f: Frame) {
    this.error = apiErrorOf(f);
    if (!this.error && saysSomething(f)) this.attempts = 0;
  }

  /**
   * Call once per `result` frame. Returns the follow-up to schedule, or null when
   * the turn should simply end.
   * @param o.stopRequested the user asked to stop during this turn
   * @param o.queued another turn is already waiting, so the conversation moves on without help
   */
  onResult(f: Frame, o: { enabled: boolean; stopRequested: boolean; queued: boolean }): AutoContinuePlan | null {
    // The result repeats the error text, in case the assistant frame came without its error flag.
    const err = this.error ?? (f.is_error && typeof f.result === 'string' ? apiErrorFromText(f.result) : null);
    this.error = null;
    // A turn that ran to its end is a reply, whatever it consisted of.
    if (!err && !f.is_error) this.attempts = 0;
    if (!err || err.status == null || !RETRYABLE_STATUS.has(err.status)) return null;
    if (!o.enabled || o.stopRequested || o.queued) return null;
    if (this.attempts >= this.delays.length || this.sincePrompt >= this.maxPerPrompt) return null;
    this.sincePrompt++;
    const delayMs = this.delays[this.attempts++];
    return { delayMs, attempt: this.attempts, of: this.delays.length, reason: err.text };
  }
}
