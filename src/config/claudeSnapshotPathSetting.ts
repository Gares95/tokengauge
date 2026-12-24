// No `vscode` import: ConfigService loads this at activation.
//
// Precedence of the two Claude snapshot-path settings. The most specific
// settings level wins (folder, then workspace, then user/remote); at each level
// a non-empty per-machine value comes before the shared value. With the
// per-machine key unset everywhere the result is exactly what VS Code's get()
// returns for the shared key (folder ?? workspace ?? global ?? default), so no
// existing configuration changes meaning on upgrade. An explicit shared `''`
// at a level still wins at that level, as it did before.

export interface PathInspection {
  readonly workspaceFolderValue?: unknown;
  readonly workspaceValue?: unknown;
  readonly globalValue?: unknown;
  readonly defaultValue?: unknown;
}

export type ClaudeSnapshotPathSettingKey = 'perMachine' | 'shared' | 'none';
export type ClaudeSnapshotPathSettingLevel = 'workspaceFolder' | 'workspace' | 'global' | 'default';

export interface ClaudeSnapshotPathResolution {
  readonly key: ClaudeSnapshotPathSettingKey;
  readonly level: ClaudeSnapshotPathSettingLevel;
  readonly value: unknown;
}

const LEVELS = [
  ['workspaceFolder', 'workspaceFolderValue'],
  ['workspace', 'workspaceValue'],
  ['global', 'globalValue'],
] as const;

export function resolveClaudeSnapshotPathSetting(
  shared: PathInspection | undefined,
  perMachine: PathInspection | undefined,
): ClaudeSnapshotPathResolution {
  for (const [level, field] of LEVELS) {
    const machineValue = perMachine?.[field];
    if (typeof machineValue === 'string' && machineValue.trim().length > 0) {
      return { key: 'perMachine', level, value: machineValue };
    }
    const sharedValue = shared?.[field];
    if (sharedValue !== undefined) {
      return { key: 'shared', level, value: sharedValue };
    }
  }
  return { key: 'none', level: 'default', value: shared?.defaultValue };
}
