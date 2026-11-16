/** S1/S2/S5: which space a spawned pane belongs in, decided from the app's spaces joined to the
 *  core's terminal cwds — no app, socket or process is involved in any of it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAppPlacement, type AppSpace } from '../src/space-placement.ts';
import { HerdrApp } from '../src/worktree-io.ts';

/** The app's `ls`, cut to what a placement reads: a space, its tabs, the terminals inside them. */
const spaces: AppSpace[] = [
  { id: 'sp-b', tabs: [{ id: 'tb-b', terminals: ['tB'] }] },
  { id: 'sp-a', tabs: [{ id: 'tb-a1', terminals: ['tA'] }, { id: 'tb-a2', terminals: [] }] },
  { id: 'sp-c', tabs: [{ id: 'tb-c', terminals: ['tC'] }] },
  { id: 'sp-empty', tabs: [] },
];
/** What the core says each terminal runs in: the join that decides, never the space's name. */
const terminalCwds = new Map([
  ['tA', '/repos/piher'],
  ['tB', '/repos/piher/'],
  ['tC', '/repos/other'],
]);

test('S2: the cwd names the space whose terminal runs there, and the tab the pane joins', () => {
  // Two spaces hold a terminal in the same directory: without a caller, the lowest id wins, so a
  // repeated spawn never alternates.
  assert.deepEqual(
    resolveAppPlacement({ cwd: '/repos/piher', spaces, terminalCwds }),
    { spaceId: 'sp-a', tabId: 'tb-a1' },
  );
  // The caller's own space wins that tie even when its id is the higher one.
  assert.deepEqual(
    resolveAppPlacement({ cwd: '/repos/piher', spaces, terminalCwds, ownSpaceId: 'sp-b' }),
    { spaceId: 'sp-b', tabId: 'tb-b' },
  );
  // Inside the directory is inside the space: a worker given a subdirectory of the repo lands in the
  // repo's space, not nowhere.
  assert.deepEqual(
    resolveAppPlacement({ cwd: '/repos/piher/packages/ext', spaces, terminalCwds, ownSpaceId: 'sp-b' }),
    { spaceId: 'sp-b', tabId: 'tb-b' },
  );
  // A trailing separator is the same directory.
  assert.deepEqual(
    resolveAppPlacement({ cwd: '/repos/other/', spaces, terminalCwds }),
    { spaceId: 'sp-c', tabId: 'tb-c' },
  );
});

test('S2: the nearest space wins when one directory holds another\'s terminal', () => {
  // A terminal deep inside the repo is a space of its own: the spawn there belongs to it, not to the
  // space of the repo that contains it.
  const nested: AppSpace[] = [
    { id: 'sp-repo', tabs: [{ id: 'tb-repo', terminals: ['tRepo'] }] },
    { id: 'sp-pkg', tabs: [{ id: 'tb-pkg', terminals: ['tPkg'] }] },
  ];
  const cwds = new Map([['tRepo', '/repos/piher'], ['tPkg', '/repos/piher/packages/ext']]);
  assert.deepEqual(
    resolveAppPlacement({ cwd: '/repos/piher/packages/ext', spaces: nested, terminalCwds: cwds }),
    { spaceId: 'sp-pkg', tabId: 'tb-pkg' },
  );
  // Nothing under it: the containing space is still the answer.
  assert.deepEqual(
    resolveAppPlacement({ cwd: '/repos/piher/docs', spaces: nested, terminalCwds: cwds }),
    { spaceId: 'sp-repo', tabId: 'tb-repo' },
  );
});

test('S5: a cwd in no space answers nothing, and never falls back to the caller\'s', () => {
  // `/repos/piher-x` is not inside `/repos/piher`: a sibling is a different directory.
  assert.equal(
    resolveAppPlacement({ cwd: '/repos/piher-x', spaces, terminalCwds, ownSpaceId: 'sp-b' }),
    null,
  );
  assert.equal(resolveAppPlacement({ cwd: '/elsewhere', spaces, terminalCwds, ownSpaceId: 'sp-b' }), null);
  // The app answers but the core's join is empty: no terminal is known to run there, so no space.
  assert.equal(resolveAppPlacement({ cwd: '/repos/piher', spaces, terminalCwds: new Map() }), null);
  assert.equal(resolveAppPlacement({ cwd: '/repos/piher', spaces: [], terminalCwds }), null);
});

test('S2: a space with several tabs is joined at its first one, never a new tab', () => {
  // The person arranged that space: its first tab is the one the space was made with, and it is where
  // a pane lands instead of a fresh tab of its own.
  const many: AppSpace[] = [
    { id: 'sp-many', tabs: [{ id: 'tb-one', terminals: [] }, { id: 'tb-two', terminals: ['tY'] }] },
  ];
  const cwds = new Map([['tY', '/repos/many']]);
  assert.deepEqual(
    resolveAppPlacement({ cwd: '/repos/many', spaces: many, terminalCwds: cwds }),
    { spaceId: 'sp-many', tabId: 'tb-one' },
  );
});

test('S6: the app boundary reads the window\'s spaces, and a closed app answers nothing', async () => {
  const calls: string[][] = [];
  const ls = JSON.stringify({
    spaces: [
      {
        id: 'sp-1',
        name: 'piher',
        folder: '/repos/piher',
        tabs: [{
          id: 'tb-1',
          name: '1',
          active: true,
          terminals: [
            { terminal: 't1', pane: 'p1', status: null, app: null, name: null, sub_agents: [] },
            { terminal: 't2', pane: 'p2', status: null, app: null, name: null, sub_agents: [] },
          ],
        }],
      },
      { id: 'sp-2', name: 'empty', folder: '/repos/empty', tabs: [] },
    ],
  });
  const app = new HerdrApp('herdr-app', 1_000, async (file, args) => {
    calls.push([file, ...args]);
    return { stdout: ls, stderr: '' };
  });
  assert.deepEqual(await app.list(), [
    { id: 'sp-1', tabs: [{ id: 'tb-1', terminals: ['t1', 't2'] }] },
    { id: 'sp-2', tabs: [] },
  ]);
  assert.deepEqual(calls, [['herdr-app', 'ls']], 'one read, no command the window must confirm');

  // The window is closed or the app is not installed: no answer, never an error (S5/S6).
  const closed = new HerdrApp('herdr-app', 1_000, async () => {
    throw new Error('spawn herdr-app ENOENT');
  });
  assert.equal(await closed.list(), null);
  // An answer that is not the app's list is no answer either.
  const garbled = new HerdrApp('herdr-app', 1_000, async () => ({ stdout: 'not json', stderr: '' }));
  assert.equal(await garbled.list(), null);
});
