/** S1/S2/S5: which space a spawned pane belongs in, decided from the app's spaces joined to the
 *  core's terminal cwds — no app, socket or process is involved in any of it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  planChildPaneVisibility, resolveAppPlacement, spaceOfTerminal, type AppSpace,
} from '../src/space-placement.ts';
import { HerdrApp, workspaceSpacesOf } from '../src/worktree-io.ts';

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

test('S2: a directory kept in two workspaces lands in the caller\'s, not in the lowest id\'s', () => {
  // The same repo, opened in two spaces: one per workspace the person keeps. Both own the directory,
  // so the id decides — until the caller's workspace is known.
  const two: AppSpace[] = [
    { id: 'sp-aaa', tabs: [{ id: 'tb-aaa', terminals: ['tA'] }] },
    { id: 'sp-zzz', tabs: [{ id: 'tb-zzz', terminals: ['tZ'] }] },
  ];
  const cwds = new Map([
    ['tA', '/repos/botflota'],
    ['tZ', '/repos/botflota'],
  ]);
  const placed = (ownSpaceId: string | null, keep: readonly string[] | null) =>
    resolveAppPlacement({
      cwd: '/repos/botflota',
      spaces: two,
      terminalCwds: cwds,
      ownSpaceId,
      workspaceSpaceIds: keep ? new Set(keep) : null,
    });
  // No workspace to read: the old answer stands, so a repeated spawn still never alternates.
  assert.deepEqual(placed(null, null), { spaceId: 'sp-aaa', tabId: 'tb-aaa' });
  // The caller's workspace decides, even when its space is the higher id.
  assert.deepEqual(placed('sp-master', ['sp-master', 'sp-zzz']), {
    spaceId: 'sp-zzz',
    tabId: 'tb-zzz',
  });
  // A workspace that keeps neither candidate changes nothing.
  assert.deepEqual(placed('sp-master', ['sp-master']), { spaceId: 'sp-aaa', tabId: 'tb-aaa' });
  // The caller's own space still outranks its workspace.
  assert.deepEqual(placed('sp-zzz', ['sp-master', 'sp-aaa']), { spaceId: 'sp-zzz', tabId: 'tb-zzz' });
});

test('S2: a caller with no label is found by its terminal, and reads its workspace from there', () => {
  // A person's terminal carries no `herdr.space` label; the app still says which space holds it.
  assert.equal(spaceOfTerminal(spaces, 'tA'), 'sp-a');
  assert.equal(spaceOfTerminal(spaces, 'tZ'), null, 'a terminal in no space names nothing');
});

test('S2: the workspace groups are read from the app\'s shared state, and no answer is null', () => {
  const shared = JSON.stringify({
    desks: {
      list: [
        { id: 'dk-1', name: 'Bardo', keep: ['sp-a', 'sp-b'], hide: [] },
        { id: 'dk-2', name: 'Other', keep: ['sp-c'] },
      ],
    },
  });
  assert.deepEqual(workspaceSpacesOf(shared, 'sp-b'), ['sp-a', 'sp-b'], 'the workspace that keeps it');
  assert.deepEqual(workspaceSpacesOf(shared, 'sp-c'), ['sp-c']);
  assert.equal(workspaceSpacesOf(shared, 'sp-none'), null, 'a space in no workspace');
  assert.equal(workspaceSpacesOf('not json', 'sp-a'), null);
  assert.equal(workspaceSpacesOf(JSON.stringify({}), 'sp-a'), null, 'the groups are absent');
  assert.equal(
    workspaceSpacesOf(JSON.stringify({ desks: { list: [{ keep: ['sp-a', 7] }] } }), 'sp-a'),
    null,
    'a keep that is not all ids is no answer',
  );
});

test('S2: the app boundary answers a space\'s workspace, and a missing file is null', async () => {
  const home = mkdtempSync(join(tmpdir(), 'piher-app-workspaces-'));
  writeFileSync(
    join(home, 'shared.json'),
    JSON.stringify({ desks: { list: [{ id: 'dk-1', name: 'Bardo', keep: ['sp-a', 'sp-b'] }] } }),
  );
  const exec = async () => ({ stdout: '', stderr: '' });
  const app = new HerdrApp('herdr-app', 1_000, exec, home);
  assert.deepEqual(await app.spacesOf('sp-b'), ['sp-a', 'sp-b']);
  assert.equal(await app.spacesOf('sp-gone'), null);
  const missing = new HerdrApp('herdr-app', 1_000, exec, join(home, 'absent'));
  assert.equal(await missing.spacesOf('sp-b'), null, 'no shared state, no workspace, no error');
});

test('S32: a leaf in the caller\'s own space opens no pane — tab or not, persistent or not', () => {
  const base = { childSpaceId: 'sp-a', callerSpaceId: 'sp-a', mayDelegate: false, cwdNamed: true };
  assert.equal(planChildPaneVisibility({ ...base, explicitTab: false }), false);
  assert.equal(planChildPaneVisibility({ ...base, explicitTab: true }), false);
  // No cwd to resolve: the only landing would be the caller's own tab, which is the same exile.
  assert.equal(
    planChildPaneVisibility({
      childSpaceId: null, callerSpaceId: 'sp-a', mayDelegate: false, explicitTab: true, cwdNamed: false,
    }),
    false,
  );
  // A directory in no space opens none either (S5), tab or not.
  assert.equal(
    planChildPaneVisibility({
      childSpaceId: null, callerSpaceId: 'sp-a', mayDelegate: false, explicitTab: true, cwdNamed: true,
    }),
    false,
  );
});

test('S32: a leaf in another space, and every lead, still open their pane', () => {
  // Another workspace's space is the person's other work, not contamination.
  assert.equal(
    planChildPaneVisibility({
      childSpaceId: 'sp-b', callerSpaceId: 'sp-a', mayDelegate: false, explicitTab: false, cwdNamed: true,
    }),
    true,
  );
  // An unproven caller space never counts as the same space.
  assert.equal(
    planChildPaneVisibility({
      childSpaceId: 'sp-a', callerSpaceId: null, mayDelegate: false, explicitTab: false, cwdNamed: true,
    }),
    true,
  );
  // A lead beside its caller is the hierarchy made visible, tab or not.
  assert.equal(
    planChildPaneVisibility({
      childSpaceId: 'sp-a', callerSpaceId: 'sp-a', mayDelegate: true, explicitTab: false, cwdNamed: true,
    }),
    true,
  );
  // A lead given a tab and no directory joins the caller's tab, as it always did.
  assert.equal(
    planChildPaneVisibility({
      childSpaceId: null, callerSpaceId: 'sp-a', mayDelegate: true, explicitTab: true, cwdNamed: false,
    }),
    true,
  );
  // But a lead with a directory in no space still opens none (S5 decided, tab included).
  assert.equal(
    planChildPaneVisibility({
      childSpaceId: null, callerSpaceId: 'sp-a', mayDelegate: true, explicitTab: true, cwdNamed: true,
    }),
    false,
  );
});
