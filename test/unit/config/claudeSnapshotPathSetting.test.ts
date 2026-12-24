import * as assert from 'node:assert/strict';
import {
  type PathInspection,
  resolveClaudeSnapshotPathSetting,
} from '../../../src/config/claudeSnapshotPathSetting';

const DEFAULT = { defaultValue: '' } as const;

suite('Claude snapshot path setting precedence', () => {
  test('Both unset: the shared default, from no key', () => {
    assert.deepEqual(resolveClaudeSnapshotPathSetting(DEFAULT, DEFAULT), {
      key: 'none',
      level: 'default',
      value: '',
    });
  });

  test('Shared User value only', () => {
    const result = resolveClaudeSnapshotPathSetting({ ...DEFAULT, globalValue: '/s' }, DEFAULT);
    assert.deepEqual(result, { key: 'shared', level: 'global', value: '/s' });
  });

  test('Per-machine User value only', () => {
    const result = resolveClaudeSnapshotPathSetting(DEFAULT, { ...DEFAULT, globalValue: '/m' });
    assert.deepEqual(result, { key: 'perMachine', level: 'global', value: '/m' });
  });

  test('Both at User level: per-machine wins', () => {
    const result = resolveClaudeSnapshotPathSetting(
      { ...DEFAULT, globalValue: '/s' },
      { ...DEFAULT, globalValue: '/m' },
    );
    assert.deepEqual(result, { key: 'perMachine', level: 'global', value: '/m' });
  });

  test('Shared Workspace value beats a per-machine User value', () => {
    const result = resolveClaudeSnapshotPathSetting(
      { ...DEFAULT, workspaceValue: '/ws' },
      { ...DEFAULT, globalValue: '/m' },
    );
    assert.deepEqual(result, { key: 'shared', level: 'workspace', value: '/ws' });
  });

  test('Per-machine Workspace value beats a shared Workspace value', () => {
    const result = resolveClaudeSnapshotPathSetting(
      { ...DEFAULT, workspaceValue: '/ws' },
      { ...DEFAULT, workspaceValue: '/mws' },
    );
    assert.deepEqual(result, { key: 'perMachine', level: 'workspace', value: '/mws' });
  });

  test('Shared Folder value beats a per-machine Workspace value', () => {
    const result = resolveClaudeSnapshotPathSetting(
      { ...DEFAULT, workspaceFolderValue: '/f' },
      { ...DEFAULT, workspaceValue: '/mws' },
    );
    assert.deepEqual(result, { key: 'shared', level: 'workspaceFolder', value: '/f' });
  });

  test('An empty, blank or non-string per-machine value falls through', () => {
    for (const blank of ['', '   ', 42, null, true, { path: '/m' }]) {
      const result = resolveClaudeSnapshotPathSetting(
        { ...DEFAULT, globalValue: '/s' },
        { ...DEFAULT, globalValue: blank },
      );
      const expected = { key: 'shared', level: 'global', value: '/s' };
      assert.deepEqual(result, expected, JSON.stringify(blank));
    }
  });

  test('An explicit shared empty Workspace value still wins over a per-machine User value', () => {
    const result = resolveClaudeSnapshotPathSetting(
      { ...DEFAULT, workspaceValue: '' },
      { ...DEFAULT, globalValue: '/m' },
    );
    assert.deepEqual(result, { key: 'shared', level: 'workspace', value: '' });
  });

  test('Missing inspections resolve to no key and no value', () => {
    assert.deepEqual(resolveClaudeSnapshotPathSetting(undefined, undefined), {
      key: 'none',
      level: 'default',
      value: undefined,
    });
  });

  // Upgrade invariant: with the per-machine key unset at every level, the
  // effective value is exactly what VS Code's get() returned for the shared key.
  test('Per-machine unset: folder ?? workspace ?? global ?? default, unchanged', () => {
    const values = [undefined, '', '/a', '~/b'] as const;
    let cases = 0;
    for (const folder of values) {
      for (const workspace of values) {
        for (const global of values) {
          const shared: PathInspection = {
            defaultValue: '',
            ...(folder !== undefined ? { workspaceFolderValue: folder } : {}),
            ...(workspace !== undefined ? { workspaceValue: workspace } : {}),
            ...(global !== undefined ? { globalValue: global } : {}),
          };
          const expected = folder ?? workspace ?? global ?? '';
          for (const perMachine of [undefined, DEFAULT, { ...DEFAULT, globalValue: '' }]) {
            const result = resolveClaudeSnapshotPathSetting(shared, perMachine);
            assert.equal(result.value, expected, JSON.stringify({ shared, perMachine }));
            assert.notEqual(result.key, 'perMachine');
            cases += 1;
          }
        }
      }
    }
    assert.equal(cases, 192);
  });
});
