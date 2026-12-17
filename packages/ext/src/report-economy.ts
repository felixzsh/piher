/**
 * Report economy: the standing context every piher child carries about its closing message.
 *
 * A worker's final turn text is not chat — it is the settlement report the parent reads (and
 * every ancestor re-reads), priced per token in both directions. Piher's own sessions measured
 * the shape: median report 374 B, p90 8,108 B, 93% of bytes from 41% of settlements
 * (`index-notices.ts`), so the bound is set at the source — a routine report under the target
 * travels inline beside its siblings — while the per-delivery budget stays as the backstop and
 * `output` stays the on-demand read. There is no session-lifetime ceiling behind it: that quota
 * degraded long orchestrator sessions to pointers forever and was retired 2026-12-10.
 *
 * The block is piher-owned and constant (never per-agent JSON, where it would drift, and never
 * variable text, so the section diff stays cache-stable). It governs only parent-facing
 * messages: anything persisted — code, commits, docs, third-party text — stays in normal,
 * complete language, the break-glass rule every terse-report prior art shares. The brief can
 * always override the size target by asking for a full report.
 *
 * Research notes: `docs/research/report-economy-subagents/`.
 */

/** Prompt-section key for the standing report block, beside `piher-agent` and `piher-agents`. */
export const REPORT_ECONOMY_SECTION = 'piher-report-economy';

/** Routine closing-message target, in characters: under the 4 KiB per-delivery budget with
 *  room for siblings in the same batch. Guidance, not a cap — the brief overrides it. */
export const REPORT_ECONOMY_TARGET_CHARS = 2000;

/** The standing block, verbatim. Structure over voice: the reader branches on this text
 *  (answer vs `BLOCKED:`), so it stays decodable prose with exact payloads, never fragments. */
export const REPORT_ECONOMY_TEXT = `Report economy: your final message is a report to your parent,
not a chat reply. The parent reads it in its settlement notice and pays
context per token; every ancestor pays again.
- First line: the answer, or \`BLOCKED: <decision or resource needed>\`.
- Then only evidence the parent needs to verify or act: changes
  (\`path:line\`, commit hashes), checks run with results, decisions
  and deviations, concerns.
- No process narration, no restating the brief, no closing recap.
- Cite, don't paste: point to diffs and logs by path or commit;
  quote only the shortest error line that decides the issue.
  Numbers, units, and negations (not/never/no/only/except) stay exact.
- Aim under 2,000 characters unless the brief asked for a full
  report. Detail beyond that goes in a file or commit body, with a
  pointer here.
- Never compress away failures, negative results, relevant failed
  attempts, uncertainty, or anything you did not verify. Security
  and irreversible-action caveats go in full sentences.
- This governs only messages to your parent. Code, comments,
  commits, and docs stay in normal, complete language.`;

/**
 * Whether this process carries the report block, and with what text. `PIHER_SUBAGENT=1` is the
 * one fact that marks a piher-spawned child at every level and whatever agent it carries —
 * including a plain task with no agent manifest at all. The root (and any standalone pi) is
 * nobody's subagent and carries nothing.
 */
export function planReportEconomySection(input: {
  isSubagent: boolean;
}): string | null {
  return input.isSubagent ? REPORT_ECONOMY_TEXT : null;
}
