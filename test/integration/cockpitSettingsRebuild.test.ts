// Cockpit setting changes in a real Extension Host: the old loop is stopped
// and replaced without breaking the refresh and diagnostics commands. The
// Codex probe stays at its default (off) throughout, so nothing here can start
// a Codex process.

import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { TokenGaugeTestApi } from '../../src/extension';

const EXTENSION_ID = 'gares-extensions.tokengauge-vscode';
const NEUTRAL_STATUS_BAR_TEXT = 'TG: open cockpit';

async function activate(): Promise<TokenGaugeTestApi> {
  const extension = vscode.extensions.getExtension<TokenGaugeTestApi>(EXTENSION_ID);
  assert.ok(extension, `extension not loaded: ${EXTENSION_ID}`);
  const api = await extension.activate();
  await api.saltReady;
  return api;
}

suite('Cockpit settings rebuild', () => {
  test('INT-1 toggling the Codex card off and on without waiting still refreshes, spawns nothing and keeps the status bar populated', async () => {
    const api = await activate();
    const config = vscode.workspace.getConfiguration('tokenGauge');
    const prior = config.inspect<boolean>('display.cards.codex.visible');
    try {
      const hide = config.update(
        'display.cards.codex.visible',
        false,
        vscode.ConfigurationTarget.Global,
      );
      const show = config.update(
        'display.cards.codex.visible',
        true,
        vscode.ConfigurationTarget.Global,
      );
      await Promise.all([hide, show]);
      await api.refreshCockpitForTest();

      assert.equal(api.codexProbeSpawnCountForTest(), 0);
      const current = vscode.workspace.getConfiguration('tokenGauge');
      const cardVisible =
        current.get<boolean>('display.cards.claude.visible') !== false ||
        current.get<boolean>('display.cards.codex.visible') !== false;
      assert.ok(cardVisible, 'a card is visible');
      assert.notEqual(api.statusBarText(), NEUTRAL_STATUS_BAR_TEXT);
    } finally {
      await config.update(
        'display.cards.codex.visible',
        prior?.globalValue,
        vscode.ConfigurationTarget.Global,
      );
    }
  });

  test('INT-2 Cockpit Diagnostics completes after two rapid setting changes', async () => {
    const api = await activate();
    const config = vscode.workspace.getConfiguration('tokenGauge');
    const priorPoll = config.inspect<number>('pollIntervalSeconds');
    const priorClaude = config.inspect<boolean>('display.cards.claude.visible');
    try {
      const poll = config.update('pollIntervalSeconds', 12, vscode.ConfigurationTarget.Global);
      const claude = config.update(
        'display.cards.claude.visible',
        false,
        vscode.ConfigurationTarget.Global,
      );
      await Promise.all([poll, claude]);
      await vscode.commands.executeCommand('tokenGauge.cockpitDiagnostics');
      assert.equal(api.codexProbeSpawnCountForTest(), 0);
    } finally {
      await config.update(
        'pollIntervalSeconds',
        priorPoll?.globalValue,
        vscode.ConfigurationTarget.Global,
      );
      await config.update(
        'display.cards.claude.visible',
        priorClaude?.globalValue,
        vscode.ConfigurationTarget.Global,
      );
    }
  });
});
