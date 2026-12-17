/** restoreTasks: a restarted master must find the children it spawned into other checkouts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restoreTasks, type TaskBoardHost } from '../src/subagent-lifecycle.ts';
import { existingLeadOwner } from '../src/subagent-spawn.ts';
import { recordSpawn, writeTaskRecord, writeTaskView } from '../src/task-store.ts';
import type { CoreClientLike } from '../src/core-client.ts';
import type { TaskEntry } from '../src/task-row.ts';
import { taskRow } from './test-utils.ts';

function repoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'piher-restore-repo-'));
  mkdirSync(join(dir, '.git'), { recursive: true });
  return dir;
}

function sessionFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'piher-restore-sess-')),
    '2026-01-01T00-00-00-000Z_aaaaaaaa-0000-4000-8000-000000000000.jsonl');
}

function board(master: string, file: string): TaskBoardHost {
  return {
    client: {} as CoreClientLike,
    tasks: new Map<string, TaskEntry>(),
    panes: new Map<string, string>(),
    restoreCwd: () => master,
    sessionFile: () => file,
    viewIds: [],
  };
}

test('restoreTasks: a cross-repo lead record is found through the spawn index', () => {
  const master = repoDir();
  const childRepo = repoDir();
  const file = sessionFile();
  try {
    const row = taskRow({ taskId: 'lead-1', kind: 'lead', cwd: childRepo, paneId: 't99' });
    assert.equal(writeTaskRecord(childRepo, row), true);
    recordSpawn(master, 'lead-1', {
      master, cwd: childRepo, paneId: 't99', description: 'lead', at: 1_000,
    });
    assert.equal(writeTaskView(file, ['lead-1']), true);
    const host = board(master, file);
    restoreTasks(host);
    assert.ok(host.tasks.has('lead-1'), 'the lead is back on the board after a restart');
    assert.equal(host.panes.get('t99'), 'lead-1');
    assert.equal(host.tasks.get('lead-1')?.cwd, childRepo);
  } finally {
    rmSync(master, { recursive: true, force: true });
    rmSync(childRepo, { recursive: true, force: true });
  }
});

test('restoreTasks: a retired cross-repo record is not resurrected', () => {
  const master = repoDir();
  const childRepo = repoDir();
  const file = sessionFile();
  try {
    const row = taskRow({
      taskId: 'lead-2', kind: 'lead', cwd: childRepo, paneId: 't98', retiredAt: 123,
    });
    assert.equal(writeTaskRecord(childRepo, row), true);
    recordSpawn(master, 'lead-2', {
      master, cwd: childRepo, paneId: 't98', description: 'lead', at: 1_000,
    });
    assert.equal(writeTaskView(file, ['lead-2']), true);
    const host = board(master, file);
    restoreTasks(host);
    assert.equal(host.tasks.has('lead-2'), false, 'retire is final across sessions');
  } finally {
    rmSync(master, { recursive: true, force: true });
    rmSync(childRepo, { recursive: true, force: true });
  }
});

test('existingLeadOwner: board first, then the spawn index; retired rows never own', () => {
  const master = repoDir();
  const childRepo = repoDir();
  try {
    const row = taskRow({ taskId: 'lead-3', kind: 'lead', cwd: childRepo, paneId: 't96' });
    assert.equal(writeTaskRecord(childRepo, row), true);
    recordSpawn(master, 'lead-3', {
      master, cwd: childRepo, paneId: 't96', description: 'lead', at: 1_000,
    });
    const board = new Map<string, TaskEntry>();
    assert.equal(existingLeadOwner(board, master, childRepo)?.taskId, 'lead-3',
      'an empty board still finds the indexed lead');
    assert.equal(existingLeadOwner(board, master, master), null, 'another checkout has no owner');
    board.set('lead-3', row);
    assert.equal(existingLeadOwner(board, master, childRepo)?.taskId, 'lead-3');
    const retired = taskRow({
      taskId: 'lead-4', kind: 'lead', cwd: childRepo, paneId: 't95', retiredAt: 5,
    });
    assert.equal(writeTaskRecord(childRepo, retired), true);
    recordSpawn(master, 'lead-4', {
      master, cwd: childRepo, paneId: 't95', description: 'lead', at: 2_000,
    });
    board.delete('lead-3');
    assert.equal(existingLeadOwner(board, master, childRepo)?.taskId, 'lead-3',
      'the retired record does not shadow the live one');
  } finally {
    rmSync(master, { recursive: true, force: true });
    rmSync(childRepo, { recursive: true, force: true });
  }
});

test('restoreTasks: a same-repo record still restores without an index entry', () => {
  const master = repoDir();
  const file = sessionFile();
  try {
    const row = taskRow({ taskId: 'own-1', kind: 'lead', cwd: master, paneId: 't97' });
    assert.equal(writeTaskRecord(master, row), true);
    assert.equal(writeTaskView(file, ['own-1']), true);
    const host = board(master, file);
    restoreTasks(host);
    assert.ok(host.tasks.has('own-1'));
  } finally {
    rmSync(master, { recursive: true, force: true });
  }
});
