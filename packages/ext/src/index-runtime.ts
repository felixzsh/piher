/**
 * Index process-mode planner (the two delegation facts, master-manifest gate): a pure function of
 * process env that must stay testable without booting the composition root. */
import { detectCoreEnv } from './core-client.ts';

/**
 * S14: the second fact's carrier. The spawn writes `1` only for a role whose manifest declares
 * `delegate` — and writes `undefined` for one that does not, because a child's environment is the
 * spawner's environment plus overrides: omitting the key would INHERIT a delegating parent's `1`
 * and hand a worker a master tree no role granted it (S2, S13). Absence is a removal, never silence.
 */
export const DELEGATE_ENV = 'PIHER_DELEGATE';

/** The env patch a spawn adds for its target: the fact, or its explicit removal (`undefined` is a
 *  key dropped from the child environment — see `childEnvironment`). */
export function delegateEnv(declares: boolean): Record<string, string | undefined> {
  return { [DELEGATE_ENV]: declares ? '1' : undefined };
}

/**
 * S6: the belt's carrier. A root resolves the ceiling once — the operator's number, else what its own
 * written graph bounds — and hands the resolved value down, because an absolute level means the same
 * thing at every depth and a child cannot measure its parent's subtree. `undefined` is the explicit
 * removal, exactly like `delegateEnv`: a tree with no bound must not inherit one from the host.
 */
export const LEVEL_CEILING_ENV = 'PIHER_MAX_LEVEL';

/** The operator's number, or null when it is unset. A value that is not an integer is NOT read as
 *  "no ceiling": it is refused here with the same rule the registry applies (`min: 1`), so
 *  `/piher-config check` names it and the caller falls back to the derived default rather than to a
 *  bound nobody asked for. */
export function parseLevelCeiling(raw: string | undefined): number | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const value = Number(raw.trim());
  return Number.isInteger(value) && value >= 1 ? value : null;
}

/** The same read, with the reason a value was refused: the spawn reports it instead of silently
 *  treating a typo as "no ceiling". */
export function readLevelCeiling(raw: string | undefined):
  | { kind: 'unset' }
  | { kind: 'set'; ceiling: number }
  | { kind: 'invalid'; reason: string } {
  if (typeof raw !== 'string' || raw.trim() === '') return { kind: 'unset' };
  const ceiling = parseLevelCeiling(raw);
  if (ceiling !== null) return { kind: 'set', ceiling };
  return {
    kind: 'invalid',
    reason: `PIHER_MAX_LEVEL="${raw}" is not a level: it must be an integer >= 1 (the root is level 1)`,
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
    return {
      refusal:
        `Error: ${setting.reason}. Set an integer >= 1, or unset it for the ceiling the role graph `
        + 'implies — piher refuses to guess which of the two you meant.',
    };
  }
  return { ceiling: setting.kind === 'set' ? setting.ceiling : input.derived() };
}

export function levelCeilingEnv(ceiling: number | null): Record<string, string | undefined> {
  return { [LEVEL_CEILING_ENV]: ceiling === null ? undefined : String(ceiling) };
}

export interface IndexMode {
  /** S10, first fact — `PIHER_SUBAGENT=1`: this process is a child (settlement, delegation identity,
   *  command watch, the prompt section). True at every level, whatever else it can do. */
  readonly isSubagent: boolean;
  /** S10, second fact — `PIHER_DELEGATE=1`: this process's role declares `delegate`, so it mounts the
   *  master tree. Only ever carried by a spawn: the root is not a child and needs no flag. */
  readonly mayDelegate: boolean;
  /** HC_TERMINAL_SOCKET + HC_TERMINAL_ID are present. */
  readonly hasCore: boolean;
  /** Has a core and may delegate (every root, a child whose role declares it) → the master mount. */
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
