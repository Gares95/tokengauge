// The cockpit pipeline through the production runtime: the real gates, pass,
// loop and card builder exactly as the extension composes them, fed by a fake
// gather and an in-process probe that starts nothing, on fake clocks. The tests
// never compose the transform chain themselves; the spies only observe what the
// chain hands to the Claude gate and the stabilization pass.

import * as assert from 'node:assert/strict';
import * as claudeGateModule from '../../../src/cockpit/ClaudeSnapshotStabilityGate';
import { type CockpitRuntime, createCockpitRuntime } from '../../../src/cockpit/CockpitRuntime';
import * as passModule from '../../../src/cockpit/CockpitStabilizationPass';
import type { GaugeCardViewModel } from '../../../src/cockpit/GaugeCardViewModel';
import * as loopModule from '../../../src/cockpit/NativeStatusRefreshLoop';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import {
  buildCockpitStatusTooltip,
  formatCockpitStatusBarText,
} from '../../../src/status/StatusBarUsageItem';

const NOW_MS = Date.parse('2026-06-11T12:00:00.000Z');

const restorers: (() => void)[] = [];

// Replaces a module export for one test. The runtime calls its imports through
// the module object, so the replacement is what it constructs.
function replaceExport<M extends object, K extends keyof M>(target: M, key: K, value: M[K]): void {
  const original = target[key];
  assert.ok(Reflect.set(target, key, value), `cannot replace ${String(key)}`);
  restorers.push(() => {
    Reflect.set(target, key, original);
  });
}

function claudeStatusline(producedAtMs: number): SourceCandidate {
  return {
    sourceTier: 'statusline_snapshot',
    producedAtMs,
    scope: { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-4' },
    confidence: 'high',
    session: { usedPct: 42 },
    model: 'claude-opus-4',
  };
}

function codexStatus(producedAtMs: number): SourceCandidate {
  return {
    sourceTier: 'codex_status_snapshot',
    producedAtMs,
    scope: { provider: 'openai', agent: 'codex' },
    confidence: 'high',
    session: { usedPct: 12, leftPct: 88 },
    weekly: { usedPct: 30, leftPct: 70 },
  };
}

function makeRuntime(now: () => Date, posts: GaugeCardViewModel[][]): CockpitRuntime {
  return createCockpitRuntime({
    snapshotPaths: [],
    configuredAgents: ['claude-code', 'codex'],
    gather: () => [claudeStatusline(now().getTime())],
    runProbe: async () => [codexStatus(now().getTime())],
    probeEnabled: true,
    pollIntervalSeconds: 15,
    post: (viewModels) => {
      posts.push(viewModels);
    },
    diagnostics: { record: () => {} },
    now,
    setIntervalFn: () => ({}),
    clearIntervalFn: () => {},
  });
}

suite('Cockpit runtime — Codex pipeline', () => {
  teardown(() => {
    for (const restore of restorers.splice(0).reverse()) restore();
  });

  test('Fresh Claude and Codex values reach the status bar and tooltip as pinned text', async () => {
    const posts: GaugeCardViewModel[][] = [];
    const runtime = makeRuntime(() => new Date(NOW_MS), posts);
    // Settles the startup refresh, which probes.
    await runtime.loop.refresh('poll');
    runtime.dispose();

    const cards = posts[0];
    assert.ok(cards !== undefined, 'the startup refresh posted no cards');
    const text = formatCockpitStatusBarText(cards);
    assert.equal(text, 'TG: Claude 42% 5h · Codex 12% 5h');
    assert.ok(!text.includes('(last known)'));
    assert.equal(
      buildCockpitStatusTooltip(cards),
      [
        'TokenGauge',
        'Claude Code (claude-opus-4)',
        '  5-hour: 42% used',
        '  Reported by Claude Code; not an official billing total.',
        'Codex',
        '  5-hour: 12% used',
        '  Weekly: 30% used',
        '  Reported by Codex; not an official billing total.',
        'Click to open the TokenGauge Cockpit.',
        'For technical details, run TokenGauge: Cockpit Diagnostics.',
      ].join('\n'),
    );
  });

  test('The transform hands the evaluation instant to the Claude gate and the stabilization pass', async () => {
    const contexts: loopModule.RefreshTransformContext[] = [];
    const settleInstants: number[] = [];
    const passInputs: { candidates: readonly SourceCandidate[]; evaluatedAtMs?: number }[] = [];

    const createLoop = loopModule.createNativeStatusRefreshLoop;
    replaceExport(loopModule, 'createNativeStatusRefreshLoop', (options) => {
      const transform = options.transformCandidates;
      assert.ok(transform !== undefined, 'the runtime wires a transform');
      return createLoop({
        ...options,
        transformCandidates: (merged, context) => {
          contexts.push(context);
          return transform(merged, context);
        },
      });
    });
    const createGate = claudeGateModule.createClaudeSnapshotStabilityGate;
    replaceExport(claudeGateModule, 'createClaudeSnapshotStabilityGate', (deps) => {
      const gate = createGate(deps);
      return {
        step: (candidates) => gate.step(candidates),
        settle: (candidates, evaluatedAtMs) => {
          settleInstants.push(evaluatedAtMs);
          return gate.settle(candidates, evaluatedAtMs);
        },
      };
    });
    const createPass = passModule.createCockpitStabilizationPass;
    replaceExport(passModule, 'createCockpitStabilizationPass', (options) => {
      const pass = createPass(options);
      return {
        step: (candidates, evaluatedAtMs) => {
          passInputs.push({ candidates, evaluatedAtMs });
          return pass.step(candidates, evaluatedAtMs);
        },
      };
    });

    // Every clock read returns a new instant, so two separate reads never agree.
    let clockMs = NOW_MS;
    const now = (): Date => {
      clockMs += 1;
      return new Date(clockMs);
    };
    const runtime = makeRuntime(now, []);
    await runtime.loop.refresh('poll');
    await runtime.loop.refresh('manual');
    runtime.dispose();

    assert.equal(contexts.length, 3, 'startup, poll and manual ticks');
    assert.deepEqual(
      settleInstants,
      contexts.map((context) => context.evaluatedAtMs),
    );
    assert.deepEqual(
      passInputs.map((input) => input.evaluatedAtMs),
      contexts.map((context) => context.evaluatedAtMs),
    );
    const probed = passInputs[0].candidates.find((c) => c.scope.agent === 'codex');
    assert.equal(probed?.session?.usedPct, 12, 'the pass sees the retained probe result');
  });
});
