import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const gateScript = path.join(repoRoot, 'tools/check-release-docs.mjs');
const pkgVersion = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

// A clean, passing set of release docs. Phrases mirror the real repo docs the
// gate enforces; the version is read from the real package.json.
const scanGuide =
  '4,096 directory entries, 1,026 matching names, 32 active snapshots, newest first, ties by filename. 5 seconds ahead, 90 seconds, 500 ms, 64 KiB. Never deletes snapshot files. Move inactive files, close unused sessions, check permissions and regenerate the snapshot. ';

function cleanDocs() {
  return {
    'package.json': JSON.stringify({ version: pkgVersion }),
    // reference material split out of the packaged README: the guidance must
    // still exist, in the document that now carries it.
    'docs/troubleshooting.md':
      '# Troubleshooting\n\nRun Source Doctor first when a provider card needs setup health. Run TokenGauge: Run Source Doctor without writing settings, reading logs, or running a Codex probe by itself. Cockpit Diagnostics is the advanced support report. ' +
      'strict schema rejects leaky or malformed snapshots. ' +
      'Point the setting at the snapshot, not the writer script. ' +
      'statusline_snapshot_missing_rate_limits means the snapshot file exists but the ' +
      'Claude card still shows no gauge; that is not a path problem and TokenGauge ' +
      'will not guess a usage window. Run claude auth status and claude doctor. ' +
      'Do not paste raw auth output. The card updates as soon as Claude Code reports.\n',
    'docs/remote-setups.md':
      '# Remote\n\nUse Remote settings rather than Local desktop User settings. ' +
      'Same-host setup is preferred. Cross-host paths are not the recommended setup.\n',
    // the writer body and both platform recipes now live in their own document
    'docs/claude-statusline-writer.md':
      '# The Claude statusLine writer\n\n' +
      'Claude Code must already run in the same environment; fix Claude Code first. ' +
      'Run node --version first. TokenGauge does not install Node or Claude Code. ' +
      'No `jq`, `sha256sum`, `chmod`, or `sed` step is needed. ' +
      'The timestamp records when the writer sanitized and wrote the snapshot. ' +
      'It does not prove that the provider limits changed. ' +
      'Do not enable Claude Code `statusLine.refreshInterval` only to make TokenGauge appear fresher unless the snapshot schema can distinguish source capture time from writer time.\n\n' +
      '## Updating the writer\n' +
      'Updating TokenGauge does not update a writer that is already on your machine. ' +
      'Run **TokenGauge: Set Up Claude statusLine** again. Re-running it ' +
      'points `tokenGauge.claude.statuslineSnapshotPathPerMachine` back at the single snapshot file.\n\n' +
      '## WSL, Linux, macOS, or Git Bash\n' +
      'Use this block in Bash-like shells only. It is not PowerShell syntax. ' +
      "mkdir -p ~/.tokengauge/claude\ncat > ~/.tokengauge/claude/claude-statusline-writer.mjs <<'TOKENGAUGE_STATUSLINE'\n" +
      'function outputPathFor(mode, target, snapshot) {}\nfunction statusLine(snapshot) {}\n' +
      'TOKENGAUGE_STATUSLINE\nrealpath ~/.tokengauge/claude/claude-statusline-writer.mjs\n' +
      '## PowerShell\n' +
      "$writer = Join-Path $HOME '.tokengauge\\claude\\claude-statusline-writer.mjs'\n" +
      'New-Item -ItemType Directory -Force -Path (Split-Path $writer)\n' +
      'Get-Clipboard | Set-Content -Path $writer -Encoding utf8\n' +
      'node --check $writer\n(Resolve-Path $writer).Path\n' +
      'If you intentionally keep a custom shell writer instead.\n',
    'docs/multiple-sessions.md': '# Multiple sessions\n\naccuracy is preserved per account.\n',
    'docs/adr/ADR-004-native-only-privacy-model.md':
      '# ADR-004\n\nA conversation log happens to contain provider-reported status fields. ' +
      'That is not the same thing as a bounded native status surface. ' +
      'It can be stale relative to the current account state. ' +
      'TokenGauge does not mine conversation logs even for fields that look provider-authored.\n',
    'README.md':
      scanGuide +
      '# TokenGauge\n\nSee docs/troubleshooting.md, docs/remote-setups.md, docs/multiple-sessions.md and docs/claude-statusline-writer.md. ' +
      'GitHub Release first distribution. Native multi-agent gauge cockpit for Codex and Claude. ' +
      'Open VSX is a separate distribution channel. Availability there is unconfirmed. Requires a Node extension host. ' +
      'no developer-controlled telemetry and no default outbound network. accuracy labeled.\n\n' +
      'TokenGauge is a native multi-agent gauge cockpit. It is native-first and ' +
      'does not scan your conversation logs by default.\n\n' +
      '## Quick start\n\nRun TokenGauge: Configure Cockpit. Set ' +
      'tokenGauge.claude.statuslineSnapshotPath to a per-session snapshot directory or ' +
      'single snapshot file. Create the writer with a TOKENGAUGE_STATUSLINE here-doc. ' +
      'TokenGauge reads only that exact directory, non-recursively. It considers ' +
      'up to 32 active snapshots and never deletes snapshot files. ' +
      'The strict schema rejects leaky or malformed snapshots. ' +
      // the PowerShell section saves the ONE writer body from the Bash block
      // above; a second body here now fails duplicate-powershell-writer-body.
      'If you intentionally keep a custom shell writer instead. ' +
      "Create claude-statusline-writer.mjs and check its syntax with VS Code's built-in Node runtime. " +
      "Set `tokenGauge.claude.statuslineSnapshotPathPerMachine` in this machine's settings; the order is Folder, then Workspace, then User or Remote. " +
      'Print the absolute writer path with realpath ~/.tokengauge/claude/claude-statusline-writer.mjs. ' +
      'No `jq`, `sha256sum`, `chmod`, or `sed` step is needed. ' +
      'Do not run bare `/statusline` for TokenGauge setup. ' +
      'Claude statusLine.command points to the writer script, but TokenGauge points to the snapshot output, not the writer script. ' +
      'Use --file /home/YOUR_USER/.tokengauge/claude/statusline-snapshot.json for single-file mode. ' +
      'Use --dir /home/YOUR_USER/.tokengauge/claude/statusline-snapshots for directory mode. ' +
      'If the snapshot file exists but the Claude card still shows no gauge, check statusline_snapshot_missing_rate_limits. ' +
      'That means TokenGauge read the snapshot, but Claude did not report limit fields. This is not a path problem. TokenGauge will not guess a usage window. ' +
      'Run claude auth status and claude doctor locally. Do not paste raw auth output in public issues. TokenGauge shows a gauge as soon as Claude Code reports fields. ' +
      'The writer timestamp records when the sanitized snapshot was written, not proof that the provider limits changed. ' +
      'Do not enable Claude Code `statusLine.refreshInterval` just to make TokenGauge look fresher unless the snapshot schema can distinguish source capture time from writer time. ' +
      'Use the absolute writer path printed by `realpath` or `Resolve-Path`. Merge it into the existing JSON object; do not delete unrelated settings. ' +
      'node \\"C:/Users/YOUR_USER/.tokengauge/claude/claude-statusline-writer.mjs\\". ' +
      '--file \\"C:/Users/YOUR_USER/.tokengauge/claude/statusline-snapshot.json\\". ' +
      'C:/Users/YOUR_USER/.tokengauge/claude/statusline-snapshot.json. ' +
      'The Configure snapshot path button opens this exact setting. ' +
      'Run TokenGauge: Run Source Doctor for a readonly provider-neutral setup health report. It does not read logs, write settings, synthesize usage, or run a Codex probe by itself. TokenGauge: Cockpit Diagnostics is a bounded, redacted cockpit health report. ' +
      'In remote windows use Remote settings or Workspace settings; Local User settings may not affect that window. ' +
      'Claude Code must already run in the same environment. If `claude` does not start, fix Claude Code first. ' +
      'Same-host setup is preferred. Cross-host paths can work but are not the recommended setup. ' +
      'Opt in to tokenGauge.providers.codex.nativeStatusProbe only when wanted and keep the Codex card visible for probes. ' +
      'Use tokenGauge.display.cards.claude.visible and tokenGauge.display.cards.codex.visible for card visibility. ' +
      'Use tokenGauge.display.showProvenanceFooter to hide the card footer. ' +
      'When both are hidden, the cockpit shows No cards visible. ' +
      'The status bar may show `· Codex 42% weekly`. Codex shows `off` only when the probe is disabled. ' +
      'In snapshot directory mode there is no file watcher; directory mode is poll-only. ' +
      'vsce rewrites relative links to absolute blob/HEAD URLs; releases use merge or tag-pin delivery. ' +
      "Claude Code runs the statusLine writer when it updates its status line, which includes every assistant response, and TokenGauge measures Claude freshness from the writer timestamp, so re-reading an unchanged snapshot does not extend its freshness window. An idle Claude Code session reads stale after about 5 minutes. That is expected, not an error: send Claude Code a message, and a new valid snapshot can restore fresh status when it supports the displayed values. A snapshot whose writer timestamp is missing, is not a valid date and time with a time zone, or is more than 5 seconds ahead of VS Code's clock is still read: it shows the last-known value with unknown freshness, and in both modes the Source Doctor reports which. If the writer's clock runs ahead of VS Code's, an unchanged sample that first showed unknown freshness can read fresh for up to about 5 minutes once VS Code's clock reaches its timestamp. That is a limitation of judging freshness by clock time, not a sign of a new write; correcting the clock resolves it. A snapshot that is malformed as a whole, including one whose `timestamp` field is empty, longer than 64 characters or not text, is different: the strict snapshot schema rejects it, TokenGauge reads nothing from it and keeps only a value it already had as last known, and in single-file mode the Source Doctor reports the snapshot as rejected. " +
      "When TokenGauge keeps an earlier, higher Claude usage value, a newer snapshot reporting a lower value in the same usage window does not refresh that value's freshness. The card can therefore show last-known data even while Claude Code keeps writing snapshots. " +
      "In snapshot-directory mode the Source Doctor checks each contributing writer's timestamp. " +
      'A probe already in progress is cancelled: on Windows TokenGauge asks only that process to end. If it exits on its own first, TokenGauge sends no further termination signal. ' +
      'Closing the cockpit view does not cancel a probe. After the computer wakes from sleep, the first background probe can wait. ' +
      'See [PRIVACY.md](PRIVACY.md) and jump to [setup](#quick-start).\n',
    '.vscodeignore':
      '**\n!dist/\n!package.json\n!README.md\n!LICENSE\n!CHANGELOG.md\n!THIRD_PARTY_NOTICES.md\n',
    'PRIVACY.md':
      'SecretStorage caveats. Local install salt is a non-credential value. ' +
      'TokenGauge does not clear SecretStorage on uninstall. no outbound network by default.\n' +
      'TokenGauge: Run Source Doctor is a local, readonly setup-health report. Running the Doctor does not run a new Codex app-server probe by itself. It does not write settings or make network calls.\n' +
      'Inspect with node -e \'const fs=require("node:fs"); const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); console.log(s.statusLine?.command ?? "")\' ~/.claude/settings.json\n',
    'SUPPORT.md': 'Run Source Doctor first. Cockpit Diagnostics is for advanced support.\n',
    'SECURITY.md':
      'Release Workflow Posture. Tag-only trigger. GitHub Environment approval. ' +
      'Publishing credentials remain isolated. Use one preverified VSIX. ' +
      'CodeQL scans GitHub Actions and JavaScript/TypeScript. ' +
      'Open VSX is independent of Marketplace publication. It requires separate authorization and the same verified VSIX. ' +
      'Marketplace publishing is disabled by default. TOKENGAUGE_ENABLE_MARKETPLACE_PUBLISH TOKENGAUGE_APPROVED_VSIX_SHA256. ' +
      'Only the protected Marketplace job can request an OIDC token for Trusted Publishing. ' +
      'No OIDC claim.\n',
    'CONTRIBUTING.md': 'npm run lint, npm run typecheck, npm run test, npm run check.\n',
    'ACCURACY.md':
      'Labels: exact, billing_authoritative, proxy_reported, ' +
      'partial, unknown. The cost unknown contract. ' +
      'Current v1 emits only `proxy_reported` and `unknown`; it never emits the ' +
      'partial label.\n\n' +
      '## Native limitations\n' +
      'No public Anthropic tokenizer. The stats-cache is a cost/model cache. Missing native data ' +
      'reads unavailable.\n' +
      'Claude freshness is measured from the writer timestamp, which records when the statusLine writer wrote the snapshot rather than when the provider limits last changed; because the writer runs only when Claude Code updates its status line, an idle Claude Code session reads stale after about 5 minutes.\n',
    'CHANGELOG.md':
      scanGuide +
      `# Changelog\n\n## [Unreleased]\n\n### Added\n\n- Added **TokenGauge: Run Source Doctor**, a readonly, local-only setup-health report without reading logs, writing settings, or running a Codex probe by itself.\n\n### Fixed\n\n- Cancelling a Codex probe asks the process TokenGauge started to end: on Linux and macOS its whole process group, on Windows only that process.\n\n## [0.0.4]\n\nMVP release.\n\n## ${pkgVersion}\n\nMVP release.\n`,
    'THIRD_PARTY_NOTICES.md': '# Third-Party Notices\n\nBundled runtime components.\n',
    LICENSE: 'Apache-2.0 stub\n',
  };
}

function writeFixture(dir, docs) {
  for (const [name, content] of Object.entries(docs)) {
    const target = path.join(dir, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function runGate(root) {
  const result = spawnSync('node', [gateScript, '--root', root], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
}

function runFixture(name, mutate, check) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `tokengauge-reldocs-${name}-`));
  try {
    const docs = cleanDocs();
    if (mutate) {
      mutate(docs);
    }
    writeFixture(dir, docs);
    check(runGate(dir), docs);
    console.log(`OK: ${name}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Test 1: clean docs fixture exits 0 with the success line.
runFixture('clean', null, (result) => {
  assert(result.status === 0, `clean fixture should pass, got:\n${result.output}`);
  assert(
    result.output.includes('OK: release docs gate passed'),
    'clean fixture should print the success line',
  );
});

// Test 2: missing a required doc exits nonzero with the rule name only.
for (const doc of ['PRIVACY.md', 'CONTRIBUTING.md', 'ACCURACY.md']) {
  runFixture(
    `missing-${doc}`,
    (docs) => {
      delete docs[doc];
    },
    (result) => {
      assert(result.status !== 0, `missing ${doc} should fail`);
      assert(result.output.includes('missing-doc'), `expected missing-doc rule for ${doc}`);
    },
  );
}

// Test 2b: the native-caveats gate. Positive: the clean fixture already carries
// the native limitations and passes (covered by Test 1). Negative: stripping the
// native limitations from ACCURACY.md fails with the missing-native-caveats rule
// and never leaks the doc body.
runFixture(
  'missing-native-caveats',
  (docs) => {
    docs['ACCURACY.md'] =
      'Labels: exact, billing_authoritative, proxy_reported, ' +
      'partial, unknown. The cost unknown contract.\n';
  },
  (result) => {
    assert(result.status !== 0, 'missing native-caveats section should fail');
    assert(
      result.output.includes('missing-native-caveats'),
      'expected missing-native-caveats rule',
    );
  },
);

// Test 2c: the native-first gate. Positive: the clean fixture
// carries the native-cockpit-primary marker and passes (covered by Test 1).
// Negative A: dropping the native-cockpit marker fails with not-native-first.
runFixture(
  'not-native-first-missing-marker',
  (docs) => {
    docs['README.md'] =
      '# TokenGauge\n\nGitHub Release first distribution. Native multi-agent gauge cockpit. ' +
      'no developer-controlled telemetry and no default outbound network. accuracy labeled.\n';
  },
  (result) => {
    assert(result.status !== 0, 'README missing native-cockpit marker should fail');
    assert(result.output.includes('not-native-first'), 'expected not-native-first rule');
  },
);

// Negative B: stale log-derived-as-primary framing fails even if the marker is present.
runFixture(
  'not-native-first-stale-framing',
  (docs) => {
    docs['README.md'] =
      `${docs['README.md']}\nReads local AI-agent logs and optional local tooling output.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'README with stale log-first framing should fail');
    assert(result.output.includes('not-native-first'), 'expected not-native-first rule');
  },
);

// Test 2d: setup guidance must remain discoverable in README without dumping
// the docs body on failure.
runFixture(
  'missing-setup-guidance',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace('TokenGauge: Configure Cockpit', 'settings');
  },
  (result) => {
    assert(result.status !== 0, 'README missing setup guidance should fail');
    assert(result.output.includes('missing-setup-guidance'), 'expected setup guidance rule');
    assert(
      !result.output.includes('per-session snapshot directory'),
      'gate output must not echo docs',
    );
  },
);

// The provenance-footer display setting must stay documented in the README.
runFixture(
  'missing-provenance-footer-setting',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      'Use tokenGauge.display.showProvenanceFooter to hide the card footer. ',
      '',
    );
  },
  (result) => {
    assert(result.status !== 0, 'README without the footer setting should fail');
    assert(result.output.includes('missing-setup-guidance'), 'expected setup guidance rule');
  },
);

runFixture(
  'powershell-bash-syntax-leak',
  (docs) => {
    // the PowerShell section lives in the writer doc now, not the README
    docs['docs/claude-statusline-writer.md'] = docs['docs/claude-statusline-writer.md'].replace(
      'node --check $writer\n(Resolve-Path $writer).Path\n',
      'node --check $writer\nrealpath ~/.tokengauge/claude/claude-statusline-writer.mjs\n',
    );
  },
  (result) => {
    assert(result.status !== 0, 'PowerShell section with Bash realpath should fail');
    assert(
      result.output.includes('powershell-bash-syntax-leak'),
      'expected PowerShell syntax leak rule',
    );
  },
);

runFixture(
  'automatic-claude-settings-edit',
  (docs) => {
    docs['README.md'] =
      `${docs['README.md']}\nSet-Content -Path ~/.claude/settings.json automatically.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'automatic Claude settings edit should fail');
    assert(
      result.output.includes('automatic-claude-settings-edit'),
      'expected automatic Claude settings edit rule',
    );
  },
);

runFixture(
  'stale-effective-scope-overclaim',
  (docs) => {
    docs['README.md'] =
      `${docs['README.md']}\nThe setup command sets the snapshot path in the scope this window reads.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'stale setup-scope overclaim should fail');
    assert(
      result.output.includes('over-detailed-windows-setup'),
      'expected stale scope wording rule',
    );
  },
);

runFixture(
  'missing-source-doctor-docs',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      'Run TokenGauge: Run Source Doctor for a readonly provider-neutral setup health report. It does not read logs, write settings, synthesize usage, or run a Codex probe by itself. TokenGauge: Cockpit Diagnostics is a bounded, redacted cockpit health report. ',
      '',
    );
  },
  (result) => {
    assert(result.status !== 0, 'README without Source Doctor contract should fail');
    assert(
      result.output.includes('missing-source-doctor-docs'),
      'expected Source Doctor docs rule',
    );
  },
);

runFixture(
  'missing-source-doctor-changelog',
  (docs) => {
    docs['CHANGELOG.md'] = docs['CHANGELOG.md'].replace(
      'TokenGauge: Run Source Doctor',
      'Troubleshooting',
    );
  },
  (result) => {
    assert(result.status !== 0, 'CHANGELOG without Source Doctor feature should fail');
    assert(
      result.output.includes('missing-source-doctor-changelog'),
      'expected Source Doctor changelog rule',
    );
  },
);

// Test 2e: the stale-removed-subsystem gate. Re-marketing a removed
// subsystem (here a JSONL usage store) as a current capability in README/PRIVACY
// fails, without leaking the doc body.
runFixture(
  'stale-removed-subsystem',
  (docs) => {
    docs['PRIVACY.md'] =
      `${docs['PRIVACY.md']}\nUsage metadata is written to a local JSONL store.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'PRIVACY re-marketing a JSONL usage store should fail');
    assert(
      result.output.includes('stale-removed-subsystem'),
      'expected stale-removed-subsystem rule',
    );
  },
);

runFixture(
  'stale-bridge-artifact-reference',
  (docs) => {
    docs['README.md'] =
      `${docs['README.md']}\nSee src/bridge/README-bridge-setup.md and claude-statusline-writer.example.sh.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'README pointing at deleted bridge artifacts should fail');
    assert(
      result.output.includes('stale-bridge-artifact-reference'),
      'expected stale-bridge-artifact-reference rule',
    );
  },
);

// Test 2e2 (17-E01): the stale-accuracy-architecture gate. Reintroducing the
// deleted accuracy-lattice helper, a stats-cache token-detail display claim, or
// the old "partial labels are expected" claim fails without leaking doc bodies.
runFixture(
  'stale-accuracy-architecture-combine',
  (docs) => {
    docs['ACCURACY.md'] =
      `${docs['ACCURACY.md']}\nThis logic lives in a single Accuracy.combine() helper.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'ACCURACY reintroducing Accuracy.combine should fail');
    assert(
      result.output.includes('stale-accuracy-architecture'),
      'expected stale-accuracy-architecture rule',
    );
  },
);

runFixture(
  'stale-accuracy-architecture-token-detail',
  (docs) => {
    docs['README.md'] =
      `${docs['README.md']}\nTokenGauge reads the local stats-cache.json token-detail file.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'README reintroducing token-detail claim should fail');
    assert(
      result.output.includes('stale-accuracy-architecture'),
      'expected stale-accuracy-architecture rule',
    );
  },
);

runFixture(
  'stale-accuracy-architecture-partial-expected',
  (docs) => {
    docs['ACCURACY.md'] =
      `${docs['ACCURACY.md']}\npartial and unknown labels are expected whenever sources disagree.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'ACCURACY claiming partial is expected should fail');
    assert(
      result.output.includes('stale-accuracy-architecture'),
      'expected stale-accuracy-architecture rule',
    );
  },
);

runFixture(
  'missing-emitted-label-truth',
  (docs) => {
    docs['ACCURACY.md'] = docs['ACCURACY.md'].replace(
      'Current v1 emits only `proxy_reported` and `unknown`; it never emits the partial label.',
      'All five labels appear in the cockpit.',
    );
  },
  (result) => {
    assert(result.status !== 0, 'ACCURACY without the emitted-label truth should fail');
    assert(
      result.output.includes('missing-emitted-label-truth'),
      'expected missing-emitted-label-truth rule',
    );
  },
);

// Test 2e2b (17-E02): the watch-versus-poll truth. The unqualified "reacts to
// file changes" wording fails, and dropping the poll-only distinction fails.
runFixture(
  'stale-directory-watch-claim',
  (docs) => {
    docs['README.md'] =
      `${docs['README.md']}\nThe cockpit re-checks every 15 seconds and also reacts to file changes as they happen.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'unqualified watch claim should fail');
    assert(
      result.output.includes('stale-directory-watch-claim'),
      'expected stale-directory-watch-claim rule',
    );
  },
);

runFixture(
  'missing-watch-poll-distinction',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      'In snapshot directory mode there is no file watcher; directory mode is poll-only. ',
      '',
    );
  },
  (result) => {
    assert(result.status !== 0, 'README without the watch/poll distinction should fail');
    assert(
      result.output.includes('missing-watch-poll-distinction'),
      'expected missing-watch-poll-distinction rule',
    );
  },
);

// Test 2e2c (17-E02): the platform-guide truth gate. The guides are optional;
// when present they must carry the truth markers and reject overclaims.
function cleanGuide(extensionHostLine) {
  return (
    scanGuide +
    'Directory mode: TokenGauge reads only that exact directory, non-recursively; ' +
    'it considers up to 32 active snapshots, treats files rewritten within ' +
    'about 90 seconds as active, and never deletes snapshot files. Directory mode is poll-only. ' +
    'Pass --file for a single snapshot or --dir for a per-session directory. ' +
    `${extensionHostLine} macOS is not covered by this guide.\n`
  );
}
function cleanGuides(docs) {
  docs['docs/setup/windows.md'] = cleanGuide(
    'This setup was smoke-tested with local Windows VS Code through PowerShell and Git Bash.',
  );
  docs['docs/setup/wsl.md'] = cleanGuide(
    'The configured snapshot path must be visible to the extension host that reads it.',
  );
}
function runGuideFixture(name, mutateGuides, check) {
  runFixture(
    name,
    (docs) => {
      cleanGuides(docs);
      if (mutateGuides) {
        mutateGuides(docs);
      }
    },
    check,
  );
}

for (const [file, marker] of [
  ['README.md', '1,026 matching names'],
  ['CHANGELOG.md', '64 KiB'],
  ['docs/setup/windows.md', '500 ms'],
  ['docs/setup/wsl.md', 'move inactive'],
]) {
  runGuideFixture(
    'missing-scan-marker-' + path.basename(file),
    (docs) => {
      docs[file] = docs[file].replace(new RegExp(marker, 'ig'), '');
    },
    (result) => {
      assert(
        result.status !== 0 && result.output.includes('missing-snapshot-scan-guidance'),
        'missing scan or recovery guidance must fail',
      );
    },
  );
}
runGuideFixture(
  'obsolete-scan-guidance',
  (docs) => {
    docs['README.md'] +=
      "In snapshot-directory mode it does not check each writer's timestamp yet.";
  },
  (result) => {
    assert(
      result.status !== 0 && result.output.includes('stale-snapshot-scan-guidance'),
      'stale timestamp claim must fail',
    );
  },
);

runGuideFixture('guides-clean', null, (result) => {
  assert(result.status === 0, `clean guides should pass, got:\n${result.output}`);
});

runGuideFixture(
  'guide-cross-platform-overclaim',
  (docs) => {
    docs['docs/setup/windows.md'] += 'This setup is cross-platform verified.\n';
  },
  (result) => {
    assert(result.status !== 0, 'cross-platform overclaim should fail');
    assert(result.output.includes('stale-guide-claim'), 'expected stale-guide-claim rule');
  },
);

runGuideFixture(
  'guide-macos-verified-overclaim',
  (docs) => {
    docs['docs/setup/wsl.md'] += 'Verified on macOS as well.\n';
  },
  (result) => {
    assert(result.status !== 0, 'macOS verified overclaim should fail');
    assert(result.output.includes('stale-guide-claim'), 'expected stale-guide-claim rule');
  },
);

runGuideFixture(
  'guide-recursive-scan-claim',
  (docs) => {
    docs['docs/setup/windows.md'] = docs['docs/setup/windows.md'].replace(
      'non-recursively',
      'recursively',
    );
  },
  (result) => {
    assert(result.status !== 0, 'recursive-scan wording should fail');
    assert(
      result.output.includes('missing-guide-truth-markers'),
      'expected missing-guide-truth-markers rule',
    );
  },
);

runGuideFixture(
  'guide-freshness-marker-removed',
  (docs) => {
    docs['docs/setup/wsl.md'] = docs['docs/setup/wsl.md'].replace('about 90 seconds', 'a while');
  },
  (result) => {
    assert(result.status !== 0, 'missing freshness marker should fail');
    assert(
      result.output.includes('missing-guide-truth-markers'),
      'expected missing-guide-truth-markers rule',
    );
  },
);

runGuideFixture(
  'guide-deleted-shell-writer',
  (docs) => {
    docs['docs/setup/windows.md'] += 'Or run claude-statusline-writer.example.sh instead.\n';
  },
  (result) => {
    assert(result.status !== 0, 'deleted shell-writer recommendation should fail');
    assert(result.output.includes('stale-guide-claim'), 'expected stale-guide-claim rule');
  },
);

runGuideFixture(
  'guide-raw-payload-inspection',
  (docs) => {
    docs['docs/setup/wsl.md'] += 'To debug, cat the raw payload and paste it into an issue.\n';
  },
  (result) => {
    assert(result.status !== 0, 'raw payload inspection instruction should fail');
    assert(result.output.includes('stale-guide-claim'), 'expected stale-guide-claim rule');
  },
);

runGuideFixture(
  'guide-second-writer-body',
  (docs) => {
    docs['docs/setup/wsl.md'] +=
      "cat > writer.mjs <<'TOKENGAUGE_STATUSLINE'\n...\nTOKENGAUGE_STATUSLINE\n";
  },
  (result) => {
    assert(result.status !== 0, 'embedded second writer body should fail');
    assert(result.output.includes('stale-guide-claim'), 'expected stale-guide-claim rule');
  },
);

runGuideFixture(
  'guide-windows-narrowing-removed',
  (docs) => {
    docs['docs/setup/windows.md'] = docs['docs/setup/windows.md'].replace(
      'smoke-tested with local Windows VS Code',
      'works everywhere',
    );
  },
  (result) => {
    assert(result.status !== 0, 'missing Windows narrowing should fail');
    assert(
      result.output.includes('missing-windows-evidence-narrowing'),
      'expected missing-windows-evidence-narrowing rule',
    );
  },
);

// Test 2e2d (17-G01): walkthrough-media truth. Each violation fails with its
// rule name only.
const GUIDE_NOTICE =
  '> **Visual walkthrough note:** Do not copy code or commands from the images or animations.\n';

runGuideFixture(
  'stale-walkthrough-without-notice',
  (docs) => {
    docs['docs/setup/windows.md'] += '![step](../images/setup/windows/demo.webp)\n';
  },
  (result) => {
    assert(result.status !== 0, 'stale walkthrough without notice should fail');
    assert(
      result.output.includes('missing-visual-walkthrough-notice'),
      'expected missing-visual-walkthrough-notice rule',
    );
  },
);

runGuideFixture(
  'image-commands-claimed-current',
  (docs) => {
    docs['docs/setup/wsl.md'] += 'You can copy the commands shown in the animation.\n';
  },
  (result) => {
    assert(result.status !== 0, 'claiming image commands are current should fail');
    assert(
      result.output.includes('stale-visual-overclaim'),
      'expected stale-visual-overclaim rule',
    );
  },
);

runGuideFixture(
  'missing-authoritative-writer-command',
  (docs) => {
    docs['docs/setup/windows.md'] = docs['docs/setup/windows.md'].replace(
      'Pass --file for a single snapshot or --dir for a per-session directory. ',
      '',
    );
  },
  (result) => {
    assert(result.status !== 0, 'guide without --file/--dir text should fail');
    assert(
      result.output.includes('missing-authoritative-writer-command'),
      'expected missing-authoritative-writer-command rule',
    );
  },
);

runGuideFixture(
  'media-included-in-vsix',
  (docs) => {
    docs['.vscodeignore'] = '**\n!docs/images/\n!README.md\n';
  },
  (result) => {
    assert(result.status !== 0, 'docs/images negation in .vscodeignore should fail');
    assert(result.output.includes('media-not-excluded'), 'expected media-not-excluded rule');
  },
);

runGuideFixture(
  'permanent-p09-branch-url',
  (docs) => {
    docs['README.md'] += '\nSee the guides on the docs/p09-setup-guides-and-visuals branch.\n';
  },
  (result) => {
    assert(result.status !== 0, 'P09-branch URL should fail');
    assert(result.output.includes('p09-branch-url'), 'expected p09-branch-url rule');
  },
);

runGuideFixture(
  'guide-media-target-missing',
  (docs) => {
    docs['docs/setup/wsl.md'] =
      `${GUIDE_NOTICE}${docs['docs/setup/wsl.md']}![step](../images/setup/wsl/missing.webp)\n`;
  },
  (result) => {
    assert(result.status !== 0, 'missing guide media target should fail');
    assert(
      result.output.includes('guide-media-target-missing'),
      'expected guide-media-target-missing rule',
    );
  },
);

runGuideFixture(
  'animation-described-as-packaged',
  (docs) => {
    docs['docs/setup/windows.md'] += 'The animations ship inside the VSIX.\n';
  },
  (result) => {
    assert(result.status !== 0, 'animation-packaged claim should fail');
    assert(
      result.output.includes('animation-packaged-claim'),
      'expected animation-packaged-claim rule',
    );
  },
);

// Test 2e3 (17-E01): the Node-first inspection contract. Reintroducing the
// jq-primary inspection command or dropping the Node command fails.
runFixture(
  'stale-jq-primary-inspection',
  (docs) => {
    docs['PRIVACY.md'] =
      `${docs['PRIVACY.md']}\nInspect with jq -r '.statusLine.command' ~/.claude/settings.json\n`;
  },
  (result) => {
    assert(result.status !== 0, 'PRIVACY reintroducing jq-primary inspection should fail');
    assert(
      result.output.includes('stale-jq-primary-inspection'),
      'expected stale-jq-primary-inspection rule',
    );
  },
);

runFixture(
  'missing-node-inspection-command',
  (docs) => {
    docs['PRIVACY.md'] =
      'SecretStorage caveats. Local install salt is a non-credential value. ' +
      'TokenGauge does not clear SecretStorage on uninstall. no outbound network by default.\n';
  },
  (result) => {
    assert(result.status !== 0, 'PRIVACY without the Node inspection command should fail');
    assert(
      result.output.includes('missing-node-inspection-command'),
      'expected missing-node-inspection-command rule',
    );
  },
);

runFixture(
  'missing-native-log-boundary-rationale',
  (docs) => {
    docs['docs/adr/ADR-004-native-only-privacy-model.md'] = '# ADR-004\n\nNative-only.\n';
  },
  (result) => {
    assert(result.status !== 0, 'ADR without log-boundary rationale should fail');
    assert(
      result.output.includes('missing-native-log-boundary-rationale'),
      'expected missing-native-log-boundary-rationale rule',
    );
  },
);

runFixture(
  'missing-statusline-freshness-guidance',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      'Do not enable Claude Code `statusLine.refreshInterval` just to make TokenGauge look fresher unless the snapshot schema can distinguish source capture time from writer time. ',
      '',
    );
  },
  (result) => {
    assert(result.status !== 0, 'README without statusLine freshness guidance should fail');
    assert(
      result.output.includes('missing-statusline-freshness-guidance'),
      'expected missing-statusline-freshness-guidance rule',
    );
  },
);

// The writer runs from a copy on the user's machine; the writer doc must keep
// explaining that an extension update does not refresh it.
runFixture(
  'missing-writer-update-guidance',
  (docs) => {
    docs['docs/claude-statusline-writer.md'] = docs['docs/claude-statusline-writer.md'].replace(
      'Updating TokenGauge does not update a writer that is already on your machine. ',
      '',
    );
  },
  (result) => {
    assert(result.status !== 0, 'writer doc without update guidance should fail');
    assert(
      result.output.includes('missing-writer-update-guidance'),
      'expected missing-writer-update-guidance rule',
    );
    assert(!result.output.includes('already on your machine'), 'gate output must not echo docs');
  },
);

runFixture(
  'missing-writer-update-dir-caveat',
  (docs) => {
    docs['docs/claude-statusline-writer.md'] = docs['docs/claude-statusline-writer.md'].replace(
      'points `tokenGauge.claude.statuslineSnapshotPathPerMachine` back at the single snapshot file',
      'updates the setting',
    );
  },
  (result) => {
    assert(result.status !== 0, 'writer doc without the directory-mode caveat should fail');
    assert(
      result.output.includes('missing-writer-update-guidance'),
      'expected missing-writer-update-guidance rule',
    );
  },
);

runFixture(
  'stale-statusline-freshness-guidance',
  (docs) => {
    docs['README.md'] += '\nThe snapshot file keeps being rewritten on a timer.\n';
  },
  (result) => {
    assert(result.status !== 0, 'stale timer-based freshness wording should fail');
    assert(
      result.output.includes('stale-statusline-freshness-guidance'),
      'expected stale-statusline-freshness-guidance rule',
    );
  },
);

runFixture(
  'missing-idle-staleness-guidance',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      'An idle Claude Code session reads stale after about 5 minutes. ',
      '',
    );
  },
  (result) => {
    assert(result.status !== 0, 'README without idle staleness guidance should fail');
    assert(
      result.output.includes('missing-idle-staleness-guidance'),
      'expected missing-idle-staleness-guidance rule',
    );
  },
);

runFixture(
  'missing-idle-staleness-guidance-accuracy',
  (docs) => {
    docs['ACCURACY.md'] = docs['ACCURACY.md'].replace(
      'measured from the writer timestamp',
      'based on the snapshot',
    );
  },
  (result) => {
    assert(result.status !== 0, 'ACCURACY without the writer-timestamp sentence should fail');
    assert(
      result.output.includes('missing-idle-staleness-guidance'),
      'expected missing-idle-staleness-guidance rule',
    );
  },
);

runFixture(
  'missing-idle-staleness-guidance-fold',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      "When TokenGauge keeps an earlier, higher Claude usage value, a newer snapshot reporting a lower value in the same usage window does not refresh that value's freshness.",
      '',
    );
  },
  (result, docs) => {
    assert(
      !docs['README.md'].includes("does not refresh that value's freshness"),
      'the fixture mutation must remove the kept-value sentence',
    );
    assert(result.status !== 0, 'README without the kept-value sentence should fail');
    assert(
      result.output.includes('missing-idle-staleness-guidance'),
      'expected missing-idle-staleness-guidance rule',
    );
  },
);

runFixture(
  'missing-idle-staleness-guidance-both-modes',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      'in both modes the Source Doctor reports which',
      'in single-file mode the Source Doctor reports which',
    );
  },
  (result, docs) => {
    assert(
      !docs['README.md'].includes('in both modes the Source Doctor reports which'),
      'the fixture mutation must remove the both-modes qualifier',
    );
    assert(result.status !== 0, 'README without the both-modes qualifier should fail');
    assert(
      result.output.includes('missing-idle-staleness-guidance'),
      'expected missing-idle-staleness-guidance rule',
    );
  },
);

runFixture(
  'missing-idle-staleness-guidance-directory',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      "In snapshot-directory mode the Source Doctor checks each contributing writer's timestamp. ",
      '',
    );
  },
  (result, docs) => {
    assert(
      !docs['README.md'].includes("checks each contributing writer's timestamp"),
      'the fixture mutation must remove the directory-mode sentence',
    );
    assert(result.status !== 0, 'README without the directory freshness check should fail');
    assert(
      result.output.includes('missing-idle-staleness-guidance'),
      'expected missing-idle-staleness-guidance rule',
    );
  },
);

// Test 2e4 (17-F01): the packaged-link closure gate. The clean fixture carries
// an approved link with an existing target plus a valid anchor; each closure
// violation fails with its rule name only.
runFixture(
  'broken-anchor',
  (docs) => {
    docs['README.md'] += '\nJump to [missing](#nonexistent-section).\n';
  },
  (result) => {
    assert(result.status !== 0, 'broken anchor should fail');
    assert(result.output.includes('broken-anchor'), 'expected broken-anchor rule');
  },
);

runFixture(
  'media-link-in-packaged-doc',
  (docs) => {
    docs['README.md'] += '\nSee the [demo](media/p9/demo.webp).\n';
  },
  (result) => {
    assert(result.status !== 0, 'media link in packaged doc should fail');
    assert(
      result.output.includes('media-link-in-packaged-doc'),
      'expected media-link-in-packaged-doc rule',
    );
  },
);

runFixture(
  'unapproved-relative-packaged-link',
  (docs) => {
    docs['README.md'] += '\nRead the [macOS guide](docs/setup/macos.md).\n';
  },
  (result) => {
    assert(result.status !== 0, 'unapproved relative packaged link should fail');
    assert(
      result.output.includes('unapproved-packaged-link'),
      'expected unapproved-packaged-link rule',
    );
  },
);

// 17-G01: an approved image target must still exist in the tree.
runFixture(
  'approved-image-target-missing',
  (docs) => {
    docs['README.md'] += '\n![hero](docs/images/tokengauge-hero.png)\n';
  },
  (result) => {
    assert(result.status !== 0, 'approved image link with missing target should fail');
    assert(
      result.output.includes('packaged-link-target-missing'),
      'expected packaged-link-target-missing rule',
    );
  },
);

runFixture(
  'unapproved-absolute-packaged-link',
  (docs) => {
    docs['CHANGELOG.md'] += '\nMore at [example](https://example.com/x).\n';
  },
  (result) => {
    assert(result.status !== 0, 'unapproved absolute packaged link should fail');
    assert(
      result.output.includes('unapproved-packaged-link'),
      'expected unapproved-packaged-link rule',
    );
  },
);

runFixture(
  'packaged-link-target-missing',
  (docs) => {
    docs['CHANGELOG.md'] += '\nSee [Windows setup](docs/setup/windows.md).\n';
  },
  (result) => {
    assert(result.status !== 0, 'approved link with missing target should fail');
    assert(
      result.output.includes('packaged-link-target-missing'),
      'expected packaged-link-target-missing rule',
    );
  },
);

runFixture(
  'media-not-excluded',
  (docs) => {
    docs['.vscodeignore'] = '**\n!media/\n!README.md\n';
  },
  (result) => {
    assert(result.status !== 0, 'media negation in .vscodeignore should fail');
    assert(result.output.includes('media-not-excluded'), 'expected media-not-excluded rule');
  },
);

runFixture(
  'missing-packaging-truth',
  (docs) => {
    docs['README.md'] = docs['README.md'].replace(
      'vsce rewrites relative links to absolute blob/HEAD URLs; releases use merge or tag-pin delivery. ',
      '',
    );
  },
  (result) => {
    assert(result.status !== 0, 'README without the packaging truth should fail');
    assert(
      result.output.includes('missing-packaging-truth'),
      'expected missing-packaging-truth rule',
    );
  },
);

// Test 2f: the stale-removed-secret-command gate (PR #19). README/PRIVACY must not
// point users at the removed install-salt deletion command or the dead "focused
// secret commands" pointer.
runFixture(
  'stale-removed-secret-command',
  (docs) => {
    docs['README.md'] =
      `${docs['README.md']}\nSecrets are never stored in settings. Use the focused secret commands instead.\n`;
  },
  (result) => {
    assert(result.status !== 0, 'README pointing at removed secret commands should fail');
    assert(
      result.output.includes('stale-removed-secret-command'),
      'expected stale-removed-secret-command rule',
    );
  },
);

// The Codex cleanup limits: every required phrase bites in its document, and
// each forbidden cockpit-close claim bites in README and CHANGELOG.
for (const [file, phrase] of [
  ['README.md', 'on Windows TokenGauge asks only that process to end'],
  ['README.md', 'Closing the cockpit view does not cancel a probe'],
  ['README.md', 'After the computer wakes from sleep'],
  ['README.md', 'TokenGauge sends no further termination signal'],
  ['CHANGELOG.md', 'on Windows only that process'],
]) {
  runFixture(
    `missing-codex-cleanup-limits-${file}-${phrase.split(' ').slice(0, 3).join('-').toLowerCase()}`,
    (docs) => {
      assert(docs[file].includes(phrase), `the clean ${file} fixture lacks: ${phrase}`);
      docs[file] = docs[file].replace(phrase, 'something else');
    },
    (result) => {
      assert(result.status !== 0, `${file} without "${phrase}" should fail`);
      assert(
        result.output.includes('missing-codex-cleanup-limits'),
        `expected missing-codex-cleanup-limits for ${file}: ${phrase}`,
      );
      assert(!result.output.includes('something else'), 'gate output must not echo doc content');
    },
  );
}

for (const file of ['README.md', 'CHANGELOG.md']) {
  for (const claim of ['Closing the cockpit cancels', 'closing the cockpit view cancels']) {
    runFixture(
      `codex-cockpit-close-cancels-${file}-${claim.split(' ').length}`,
      (docs) => {
        docs[file] += `\n${claim} a Codex probe in progress.\n`;
      },
      (result) => {
        assert(result.status !== 0, `${file} claiming "${claim}" should fail`);
        assert(
          result.output.includes('codex-cockpit-close-cancels'),
          `expected codex-cockpit-close-cancels for ${file}: ${claim}`,
        );
      },
    );
  }
}

// Test 3: missing the package version in CHANGELOG.md exits nonzero.
runFixture(
  'missing-changelog-version',
  (docs) => {
    docs['CHANGELOG.md'] = '# Changelog\n\n## Unreleased\n';
  },
  (result) => {
    assert(result.status !== 0, 'missing changelog version should fail');
    assert(
      result.output.includes('missing-changelog-version'),
      'expected missing-changelog-version rule',
    );
  },
);

for (const [label, file, from, to, rule] of [
  [
    'open-vsx-qualification',
    'README.md',
    'Availability there is unconfirmed',
    'See the listing',
    'missing-open-vsx-posture',
  ],
  [
    'open-vsx-listing',
    'README.md',
    'Availability there is unconfirmed',
    'Available on Open VSX',
    'unverified-open-vsx-claim',
  ],
  [
    'open-vsx-independence',
    'SECURITY.md',
    'Open VSX is independent',
    'Open VSX is a prerequisite',
    'missing-release-posture',
  ],
  [
    'trusted-job',
    'SECURITY.md',
    'Only the protected Marketplace job',
    'Every job',
    'missing-oidc-policy',
  ],
  [
    'opt-in',
    'SECURITY.md',
    'TOKENGAUGE_ENABLE_MARKETPLACE_PUBLISH',
    'OTHER',
    'missing-release-posture',
  ],
  [
    'approved-hash',
    'SECURITY.md',
    'TOKENGAUGE_APPROVED_VSIX_SHA256',
    'OTHER',
    'missing-release-posture',
  ],
  ['activation', 'SECURITY.md', 'disabled by default', 'enabled', 'inaccurate-release-status'],
  [
    'disclaimer-bypass',
    'SECURITY.md',
    'No OIDC claim.',
    'No OIDC claim. We use OIDC publishing automatically.',
    'dishonest-marketplace-oidc-claim',
  ],
  [
    'stale-codeql',
    'SECURITY.md',
    'CodeQL scans',
    'CodeQL is deferred for',
    'inaccurate-release-status',
  ],
]) {
  runFixture(
    label,
    (docs) => {
      assert(docs[file].includes(from), label + ' mutation missed');
      docs[file] = docs[file].replace(from, to);
    },
    (result) =>
      assert(result.status !== 0 && result.output.includes(rule), label + ' ' + result.output),
  );
}

runFixture(
  'dishonest-oidc-claim',
  (docs) => {
    docs['SECURITY.md'] =
      'Release Workflow Posture. Tag-only trigger. GitHub Environment approval. ' +
      'Publishing credentials remain isolated. Initial Marketplace publication uses one preverified VSIX. Open VSX remains separately authorized. ' +
      'We use OIDC publishing to the Marketplace automatically.\n';
  },
  (result) => {
    assert(result.status !== 0, 'dishonest OIDC claim should fail');
    assert(
      result.output.includes('dishonest-marketplace-oidc-claim'),
      'expected dishonest-marketplace-oidc-claim rule',
    );
  },
);

// A disclaimer may accompany the exact policy but cannot mask other claims.
runFixture('honest-oidc-disclaimer', null, (result) => {
  assert(result.status === 0, `honest OIDC disclaimer should pass, got:\n${result.output}`);
});

// Test 4c: failure output never echoes matched document content.
runFixture(
  'no-content-leak',
  (docs) => {
    docs['PRIVACY.md'] = 'SENTINEL_PRIVATE_DOC_BODY_DO_NOT_PRINT\n';
  },
  (result) => {
    assert(result.status !== 0, 'broken privacy doc should fail');
    assert(
      !result.output.includes('SENTINEL_PRIVATE_DOC_BODY_DO_NOT_PRINT'),
      'gate output must not echo matched document content',
    );
  },
);

// Test 4d: public docs must not carry private local paths, private capture
// names, or unreleased phase-branch fragments. The gate reports only rule names
// and file paths, never matched content.
runFixture(
  'private-fragment',
  (docs) => {
    docs['README.md'] = `${docs['README.md']}\n/home/syntheticuser/projects/private-capture\n`;
    docs['SECURITY.md'] =
      `${docs['SECURITY.md']}\nrelease-p99-private-capture docs/p99-private-capture media/p99-private-capture\n`;
  },
  (result) => {
    assert(result.status !== 0, 'private fragments should fail');
    assert(result.output.includes('private-fragment'), 'expected private-fragment rule');
    assert(!result.output.includes('syntheticuser'), 'gate output must not echo private path');
    assert(!result.output.includes('release-p99'), 'gate output must not echo branch fragment');
    assert(!result.output.includes('media/p99'), 'gate output must not echo capture fragment');
  },
);

// Test 5: package.json exposes check:release-docs and npm run check invokes it
// before tests. This is asserted against the real repo package.json.
{
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert(
    pkg.scripts['check:release-docs'] === 'node tools/check-release-docs.mjs',
    'package.json must expose check:release-docs',
  );
  const checkScript = pkg.scripts.check;
  assert(
    checkScript.includes('npm run check:release-docs'),
    'npm run check must invoke check:release-docs',
  );
  const docsIdx = checkScript.indexOf('npm run check:release-docs');
  const testIdx = checkScript.indexOf('npm test');
  assert(
    docsIdx !== -1 && testIdx !== -1 && docsIdx < testIdx,
    'check:release-docs must run before npm test in npm run check',
  );
  console.log('OK: package.json wiring');
}

console.log('OK: check-release-docs fixture suite passed.');
