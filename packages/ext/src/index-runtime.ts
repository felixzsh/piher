/**
 * Index process-mode planner (the two delegation facts, master-manifest gate): a pure function of
 * process env that must stay testable without booting the composition root. */
import { detectCoreEnv } from './core-client.ts';

/**
 * S14: the second fact's carrier. The spawn writes `1` only for a role whose manifest declares
 * `delegate`, so a child can be a master and a worker at the same time — and a role that declares
 * nothing stays a worker without a flag to unset.
 */
export const DELEGATE_ENV = 'PIHER_DELEGATE';

/** The env patch a spawn adds for a delegating target: empty for a worker, so the fact is absent. */
export function delegateEnv(declares: boolean): Record<string, string> {
  return declares ? { [DELEGATE_ENV]: '1' } : {};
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
