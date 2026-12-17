/**
 * Index process-mode planner (the two delegation facts, master-manifest gate): a pure function of
 * process env that must stay testable without booting the composition root. */
import { detectCoreEnv } from './core-client.ts';

/**
 * S14: the second fact's carrier. The spawn writes `1` only for an agent whose manifest declares
 * `delegate` — and writes `undefined` for one that does not, because a child's environment is the
 * spawner's environment plus overrides: omitting the key would INHERIT a delegating parent's `1`
 * and hand a worker a master tree no agent granted it (S2, S13). Absence is a removal, never silence.
 */
export const DELEGATE_ENV = 'PIHER_DELEGATE';

/** The env patch a spawn adds for its target: the fact, or its explicit removal (`undefined` is a
 *  key dropped from the child environment — see `childEnvironment`). */
export function delegateEnv(declares: boolean): Record<string, string | undefined> {
  return { [DELEGATE_ENV]: declares ? '1' : undefined };
}

/**
 * S6: the belt's carrier and its grammar, in one place. Absent (`unset`) means the DERIVED ceiling;
 * `0` means NO ceiling — an operator's explicit choice, and what a tree with no derived bound hands its
 * children, so one grammar covers both ends; `n >= 1` is the ceiling; anything else is refused rather
 * than read as either. A child is always told the resolved value, never left to derive a different one,
 * and a host's exported number is always overwritten instead of inherited.
 */
export const LEVEL_CEILING_ENV = 'PIHER_MAX_LEVEL';

/** The knob's own values in words, so a refusal and the registry say the same thing. */
export const LEVEL_CEILING_GRAMMAR = 'unset for the derived ceiling, 0 for no ceiling, or an integer >= 1';

export type LevelCeilingSetting =
  | { kind: 'unset' }
  | { kind: 'none' }
  | { kind: 'set'; ceiling: number }
  | { kind: 'invalid'; reason: string };

export function readLevelCeiling(raw: string | undefined): LevelCeilingSetting {
  if (typeof raw !== 'string' || raw.trim() === '') return { kind: 'unset' };
  const value = Number(raw.trim());
  if (value === 0) return { kind: 'none' };
  if (Number.isInteger(value) && value >= 1) return { kind: 'set', ceiling: value };
  return {
    kind: 'invalid',
    reason: `PIHER_MAX_LEVEL="${raw}" is not a level: use ${LEVEL_CEILING_GRAMMAR}`,
  };
}

/**
 * S6: the ceiling a spawn acts on — the operator's number, else what the caller's declaration measures
 * right now. A value that is set but unparsable is a REFUSAL, never "no ceiling": the operator asked
 * for a bound, and a typo must not be the thing that silently removes it.
 */
export function planLevelCeilingSetting(input: {
  /** The raw `PIHER_MAX_LEVEL` this process read. */
  raw: string | undefined;
  /** Measured only when the knob is unset — the live declaration, at this process's level. */
  derived: () => number | null;
}): { ceiling: number | null } | { refusal: string } {
  const setting = readLevelCeiling(input.raw);
  if (setting.kind === 'invalid') {
    return { refusal: `Error: ${setting.reason} — piher refuses to guess which of them you meant.` };
  }
  if (setting.kind === 'set') return { ceiling: setting.ceiling };
  if (setting.kind === 'none') return { ceiling: null };
  return { ceiling: input.derived() };
}

/** The value a child is handed: the resolved level, or `0` when the tree has no ceiling. */
export function levelCeilingEnv(ceiling: number | null): Record<string, string> {
  return { [LEVEL_CEILING_ENV]: ceiling === null ? '0' : String(ceiling) };
}

export interface IndexMode {
  /** S10, first fact — `PIHER_SUBAGENT=1`: this process is a child (settlement, delegation identity,
   *  command watch, the prompt section). True at every level, whatever else it can do. */
  readonly isSubagent: boolean;
  /** S10, second fact — `PIHER_DELEGATE=1`: this process's agent declares `delegate`, so it mounts the
   *  master tree. Only ever carried by a spawn: the root is not a child and needs no flag. */
  readonly mayDelegate: boolean;
  /** HC_TERMINAL_SOCKET + HC_TERMINAL_ID are present. */
  readonly hasCore: boolean;
  /** Has a core and may delegate (every root, a child whose agent declares it) → the master mount. */
  readonly composeMaster: boolean;
}

export function planIndexMode(env: NodeJS.ProcessEnv = process.env): IndexMode {
  const isSubagent = env.PIHER_SUBAGENT === '1';
  const mayDelegate = env[DELEGATE_ENV] === '1';
  const hasCore = Boolean(detectCoreEnv(env));
  return {
    isSubagent,
    mayDelegate,
    hasCore,
    composeMaster: hasCore && (!isSubagent || mayDelegate),
  };
}
