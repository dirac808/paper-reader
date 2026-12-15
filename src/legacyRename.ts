import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

// The project used to be called Paper Reader. These constants are only used to migrate existing
// user data after the extension identity changed to dirac808.readex.
const OLD_EXTENSION_ID = 'dirac808.paper-reader';
const OLD_SETTINGS_FILE = 'paper-reader-settings.json';
const NEW_SETTINGS_FILE = 'readex-settings.json';
const OLD_SETTING_PREFIXES = ['dipe-paper-reader.', 'paper-reader.'];
const NEW_SETTING_PREFIX = 'readex.';
const OLD_EDITOR_ASSOCIATIONS: { [key: string]: string } = {
  'paper-reader.markdownEditor': 'readex.markdownEditor',
  'dipe.paperReader': 'dipe.readex',
};

type SettingTarget = {
  config: vscode.WorkspaceConfiguration;
  target: vscode.ConfigurationTarget;
  field: 'globalValue' | 'workspaceValue' | 'workspaceFolderValue';
};

function transformSettingValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const placeholderFixed = value.replace(/PAPER_READER_/g, 'READEX_');
  return placeholderFixed === 'paper-reader-output' ? 'readex-output' : placeholderFixed;
}

function migrateStoredSettingsObject(input: unknown): { [key: string]: unknown } {
  const source = (input && typeof input === 'object' ? input : {}) as {
    [key: string]: unknown;
  };
  const result: { [key: string]: unknown } = {};
  for (const key of Object.keys(source)) {
    if (
      key.startsWith('paper-reader.') ||
      key.startsWith('dipe-paper-reader.')
    ) {
      continue;
    }
    result[key] = transformSettingValue(source[key]);
  }
  for (const prefix of ['dipe-paper-reader.', 'paper-reader.']) {
    for (const key of Object.keys(source)) {
      if (!key.startsWith(prefix)) continue;
      result[`${NEW_SETTING_PREFIX}${key.slice(prefix.length)}`] =
        transformSettingValue(source[key]);
    }
  }
  return result;
}

function copyLegacyDirectory(sourceRoot: string, targetRoot: string): void {
  for (const entry of fs.readdirSync(sourceRoot)) {
    const sourcePath = path.join(sourceRoot, entry);
    const targetPath = path.join(targetRoot, entry);
    const stat = fs.statSync(sourcePath);
    if (stat.isDirectory()) {
      fs.mkdirSync(targetPath, { recursive: true });
      copyLegacyDirectory(sourcePath, targetPath);
      continue;
    }
    if (entry === OLD_SETTINGS_FILE || fs.existsSync(targetPath)) continue;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, fs.readFileSync(sourcePath));
  }
}

export function migrateLegacyGlobalStorage(
  context: vscode.ExtensionContext
): void {
  try {
    const newRoot = context.globalStoragePath;
    const oldRoot = path.join(path.dirname(newRoot), OLD_EXTENSION_ID);
    if (!fs.existsSync(oldRoot)) return;
    fs.mkdirSync(newRoot, { recursive: true });
    copyLegacyDirectory(oldRoot, newRoot);

    const oldSettingsPath = path.join(oldRoot, OLD_SETTINGS_FILE);
    const newSettingsPath = path.join(newRoot, NEW_SETTINGS_FILE);
    if (fs.existsSync(oldSettingsPath) && !fs.existsSync(newSettingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(oldSettingsPath, 'utf8'));
      fs.writeFileSync(
        newSettingsPath,
        JSON.stringify(migrateStoredSettingsObject(parsed), null, 2),
        'utf8'
      );
    }
  } catch {
    // Best effort: a migration failure must never prevent activation.
  }
}

function getSettingTargets(): SettingTarget[] {
  const targets: SettingTarget[] = [];
  const rootConfig = vscode.workspace.getConfiguration();
  targets.push({
    config: rootConfig,
    target: vscode.ConfigurationTarget.Global,
    field: 'globalValue',
  });
  if (vscode.workspace.workspaceFolders?.length) {
    targets.push({
      config: rootConfig,
      target: vscode.ConfigurationTarget.Workspace,
      field: 'workspaceValue',
    });
  }
  for (const folder of vscode.workspace.workspaceFolders || []) {
    targets.push({
      config: vscode.workspace.getConfiguration(undefined, folder.uri),
      target: vscode.ConfigurationTarget.WorkspaceFolder,
      field: 'workspaceFolderValue',
    });
  }
  return targets;
}

async function migrateSetting(
  newKey: string,
  oldKeys: string[],
  targets: SettingTarget[]
): Promise<void> {
  for (const { config, target, field } of targets) {
    const newInspect = config.inspect(newKey) as
      | { [key: string]: unknown }
      | undefined;
    if (!newInspect || newInspect[field] === undefined) {
      for (const oldKey of oldKeys) {
        const oldInspect = config.inspect(oldKey) as
          | { [key: string]: unknown }
          | undefined;
        const oldValue = oldInspect?.[field];
        if (oldValue === undefined) continue;
        try {
          await config.update(
            newKey,
            transformSettingValue(oldValue),
            target
          );
        } catch {
          // Continue with the next target/key; migration is best effort.
        }
        break;
      }
    }
    const migrated = config.inspect(newKey) as
      | { [key: string]: unknown }
      | undefined;
    if (!migrated || migrated[field] === undefined) continue;
    for (const oldKey of oldKeys) {
      const oldInspect = config.inspect(oldKey) as
        | { [key: string]: unknown }
        | undefined;
      if (oldInspect?.[field] === undefined) continue;
      try {
        await config.update(oldKey, undefined, target);
      } catch {
        // Old value cleanup is optional.
      }
    }
  }
}

async function migrateEditorAssociations(
  targets: SettingTarget[]
): Promise<void> {
  for (const { config, target, field } of targets) {
    const inspected = config.inspect('workbench.editorAssociations') as
      | { [key: string]: unknown }
      | undefined;
    const value = inspected?.[field];
    if (!value || typeof value !== 'object') continue;
    const associations = { ...(value as { [key: string]: string }) };
    let changed = false;
    for (const pattern of Object.keys(associations)) {
      const replacement = OLD_EDITOR_ASSOCIATIONS[associations[pattern]];
      if (!replacement) continue;
      associations[pattern] = replacement;
      changed = true;
    }
    if (!changed) continue;
    try {
      await config.update(
        'workbench.editorAssociations',
        associations,
        target
      );
    } catch {
      // Best effort.
    }
  }
}

export async function migrateLegacyVsCodeSettings(
  context: vscode.ExtensionContext
): Promise<void> {
  try {
    const packagePath = path.join(context.extensionPath, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    const properties =
      packageJson?.contributes?.configuration?.properties || {};
    const newKeys = Object.keys(properties).filter((key) =>
      key.startsWith(NEW_SETTING_PREFIX)
    );
    const targets = getSettingTargets();
    for (const newKey of newKeys) {
      const suffix = newKey.slice(NEW_SETTING_PREFIX.length);
      const oldKeys = OLD_SETTING_PREFIXES.map(
        (prefix) => `${prefix}${suffix}`
      );
      await migrateSetting(newKey, oldKeys, targets);
    }
    await migrateEditorAssociations(targets);
  } catch {
    // Best effort; never block activation.
  }
}
