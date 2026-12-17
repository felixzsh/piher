/**
 * A settlement travels as a custom `piher.settlement` message: the transcript draws a card
 * (name, agent, outcome, elapsed) while the text the model reads stays exactly the settlement
 * notice. A host without custom-message support gets the same text as a plain user message, so
 * delivery never depends on the rendering.
 */

export const SETTLEMENT_CUSTOM_TYPE = 'piher.settlement';

/** Why the worker left: normal settlement, a dead pane / settle timeout, or a reclaimed row. */
export type SettlementOutcome = 'settled' | 'failed' | 'closed';

/** Card fields only — the notice text itself is the message content. */
export interface SettlementCard {
  name: string;
  /** Agent name from the ledger row's `kind`; `null` for a plain task. */
  agent: string | null;
  outcome: SettlementOutcome;
  /** Worker lifetime, spawn → settlement; `null` when the row is gone. */
  elapsedMs: number | null;
}

/** `12s` / `3m04s` / `2h11m`: short enough for a card header, unambiguous at a glance. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
}

/** `kind` is the ledger row's agent label; `'task'` (the default) means the worker ran no agent. */
export function settlementAgent(kind: string | null | undefined): string | null {
  return typeof kind === 'string' && kind !== '' && kind !== 'task' ? kind : null;
}

export function settlementCard(input: {
  name: string;
  kind?: string | null;
  outcome: SettlementOutcome;
  startedAt?: number | null;
  now?: number;
}): SettlementCard {
  const now = input.now ?? Date.now();
  const startedAt = typeof input.startedAt === 'number' && Number.isFinite(input.startedAt)
    ? input.startedAt
    : null;
  return {
    name: input.name,
    agent: settlementAgent(input.kind),
    outcome: input.outcome,
    elapsedMs: startedAt === null ? null : Math.max(0, now - startedAt),
  };
}

export interface SettlementMessageApi {
  sendMessage?(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    opts?: { deliverAs?: string; triggerTurn?: boolean },
  ): void;
  sendUserMessage?(content: string, opts?: { deliverAs?: string; triggerTurn?: boolean }): void;
}

/**
 * Deliver one settlement notice. Custom message first (card rendered, content untouched), then the
 * plain notice when the host has no custom messages or the renderer could not be registered. The
 * answer says whether pi was given the message at all: `false` means the host has no send method, so
 * nothing may be recorded as delivered. A synchronous throw propagates so the caller can retry
 * instead of losing the settlement.
 */
export async function sendSettlementNotice(
  api: SettlementMessageApi,
  input: {
    content: string;
    mode: 'steer' | 'followUp';
    /** Absent for a collapsed batch: the card describes one settlement, the batch text covers many. */
    card?: SettlementCard | null;
    /** False when no `registerMessageRenderer` exists, so a card would render as raw JSON. */
    cardsRendered: boolean;
    /** False stores the notice in the session without starting a turn (the wake planner's
     *  `STORE` verdict): the card still renders and the text joins the next turn's context.
     *  Only the custom-message path can store silently — a plain user message always prompts —
     *  so a host without it falls back to waking rather than requeueing a notice forever. */
    triggerTurn?: boolean;
  },
): Promise<boolean> {
  const canStore = input.cardsRendered && typeof api.sendMessage === 'function';
  const triggerTurn = input.triggerTurn === false && canStore ? false : true;
  const opts = { deliverAs: input.mode, triggerTurn };
  if (input.cardsRendered && typeof api.sendMessage === 'function') {
    try {
      api.sendMessage({
        customType: SETTLEMENT_CUSTOM_TYPE,
        content: input.content,
        display: true,
        ...(input.card ? { details: input.card } : {}),
      }, opts);
      return true;
    } catch {
      /* Older host or a rejected custom message: the plain notice below is the delivery. */
    }
  }
  if (typeof api.sendUserMessage !== 'function') return false;
  // The plain path cannot store silently (above), so it always wakes — including after a
  // rejected custom message that was asked to store.
  api.sendUserMessage(input.content, { deliverAs: input.mode, triggerTurn: true });
  return true;
}
