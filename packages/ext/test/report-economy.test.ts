/**
 * Report economy: the standing block every piher child carries about its closing message.
 *
 * The planner answers one question — child or not — and the text answers the rest: answer or
 * `BLOCKED:` first, evidence only, cite-don't-paste, a size target under the 4 KiB delivery
 * budget, and the floors (negations, numbers, failures, unverified work) that compression
 * never crosses. The block governs parent-facing messages only; persisted artifacts stay in
 * normal language, and the brief may always override the target.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  REPORT_ECONOMY_SECTION,
  REPORT_ECONOMY_TARGET_CHARS,
  REPORT_ECONOMY_TEXT,
  planReportEconomySection,
} from '../src/report-economy.ts';

test('report economy: any piher child carries the block, with or without an agent', () => {
  assert.equal(planReportEconomySection({ isSubagent: true }), REPORT_ECONOMY_TEXT);
  assert.equal(REPORT_ECONOMY_SECTION, 'piher-report-economy');
});

test('report economy: the root and a standalone pi carry nothing', () => {
  assert.equal(planReportEconomySection({ isSubagent: false }), null);
});

test('report economy: the block states the contract, the floors, and the override', () => {
  const text = REPORT_ECONOMY_TEXT;
  // The existing answer-or-BLOCKED contract rides first, unchanged.
  assert.match(text, /First line: the answer, or `BLOCKED:/);
  // Evidence, cited rather than pasted, with at most the shortest decisive error line.
  assert.match(text, /Cite, don't paste/);
  assert.match(text, /shortest error line that decides the issue/);
  assert.match(text, /only evidence the parent needs to verify or act/);
  // Payload floors: negations and numbers survive compression verbatim.
  assert.match(text, /Numbers, units, and negations \(not\/never\/no\/only\/except\) stay exact/);
  // Failures, uncertainty, and the unverified are never compressed away.
  assert.match(text, /Never compress away failures, negative results/);
  assert.match(text, /anything you did not verify/);
});

test('report economy: size guidance sits under the delivery budget, brief wins', () => {
  // 2,000 chars travels inline in a 4 KiB batch beside siblings; it is guidance, not a cap.
  assert.equal(REPORT_ECONOMY_TARGET_CHARS, 2000);
  assert.match(REPORT_ECONOMY_TEXT, /Aim under 2,000 characters unless the brief asked for a full/);
  assert.match(REPORT_ECONOMY_TEXT, /Detail beyond that goes in a file or commit body, with a/);
});

test('report economy: the block scopes itself to parent messages, never to persisted work', () => {
  assert.match(REPORT_ECONOMY_TEXT, /This governs only messages to your parent/);
  assert.match(REPORT_ECONOMY_TEXT, /Code, comments,\s+commits, and docs stay in normal, complete/);
  assert.match(REPORT_ECONOMY_TEXT, /language/);
  // No process narration and no closing recap — the two sentences every terse prior art deletes.
  assert.match(REPORT_ECONOMY_TEXT, /No process narration, no restating the brief,/);
  assert.match(REPORT_ECONOMY_TEXT, /no closing recap/);
});

test('report economy: the block itself is cheap and cache-stable', () => {
  // Paid per turn per child: a constant, variable-free text a section diff can hold steady.
  assert.ok(REPORT_ECONOMY_TEXT.length < 2000, `block is ${REPORT_ECONOMY_TEXT.length} chars`);
  assert.ok(REPORT_ECONOMY_TEXT.length > 800, 'the block constrains enough to be worth carrying');
});
