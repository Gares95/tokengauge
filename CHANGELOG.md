# Changelog

All notable changes to TokenGauge will be documented here. This project adheres
to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.0.6] - Prepared 2026-12-26

Version 0.0.6 improves snapshot freshness and multi-session selection, preserves
last-known Codex status after a failed check, and supports a 256px cockpit,
optional card footers and separate snapshot paths per machine. Updating TokenGauge
leaves an existing Claude writer in place. Follow the migration notes below for
whole-number percentages.

Version 0.0.3 was released on GitHub only. Marketplace users went from 0.0.2 to
0.0.4. Check each release channel independently for the current version.

### Added

- Added `tokenGauge.display.showProvenanceFooter` (default `true`). Set it to
  `false` to hide the informational "Reported by …" and privacy footer on Claude
  and Codex cockpit cards. Warnings, stale and error notes, risk and status
  badges, and setup messages still show; the status bar hover still names the
  reporting agent; diagnostics and the privacy and accuracy documentation are
  unchanged.
- Added `tokenGauge.claude.statuslineSnapshotPathPerMachine`, the Claude
  snapshot path for this machine only. **TokenGauge: Set Up Claude statusLine**
  now writes this setting, which VS Code keeps separately for the local machine
  and for each WSL, Remote-SSH or Dev Container remote. At each settings level it
  takes precedence over `tokenGauge.claude.statuslineSnapshotPath`; a Workspace
  or Folder value still wins over a User or Remote value.

### Changed

- The cockpit now fits sidebars as narrow as 256px without horizontal scrolling
  (previously 320px). Card layout, text sizes, and wrapping are unchanged; below
  256px the view still scrolls horizontally instead of compressing the cards.

### Fixed

- A live Claude session can now be found among historical files regardless of
  listing order. TokenGauge checks up to 4,096 directory entries and 1,026 matching
  names, with eight metadata checks at a time. It reads up to 32 active snapshots,
  newest first, breaking ties by filename. The active window spans the last
  90 seconds through 5 seconds ahead. TokenGauge never deletes snapshot files.
  An incomplete scan gives no new value. Run Source Doctor to check the cause.
  For too many entries or matches, move inactive files to another directory.
  For too many writers, close unused sessions. For an unreadable directory or
  a metadata scan reaching 500 ms, check permissions and try a smaller local
  directory. For unusable files or snapshots over 64 KiB in either mode, check
  the writer output and regenerate the snapshot.
- Claude limit values now age from the statusLine writer's own timestamp instead of from the moment TokenGauge re-read the snapshot, so an idle Claude Code session reads stale after about 5 minutes instead of looking live indefinitely; a new message can restore fresh status when its snapshot supports the displayed values. A writer timestamp that is missing, invalid, or more than 5 seconds ahead of VS Code's clock now shows the last-known value with unknown freshness, a merged multi-session value is never fresher than its oldest sample, a newer snapshot reporting a lower value in the same usage window no longer refreshes the freshness of a higher value TokenGauge keeps, the status bar marks stale values `(last known)` like the card, and in both snapshot modes the Source Doctor applies the same freshness rule and reports which timestamp problem it found.
- A weekly-only Codex account now keeps its last-known weekly value as a degraded meter after a failed probe, instead of falling back to an unavailable card and dropping the value from the status bar.
- A refresh still in flight when a settings change rebuilt the cockpit no longer overwrites the rebuilt cockpit or the status bar with results from the old configuration.
- Turning the Codex probe off, or changing another setting that rebuilds the cockpit (such as hiding a provider card or changing the poll interval), now cancels a Codex probe in progress and asks the process TokenGauge started for it to end: on Linux and macOS its whole process group while that process is still running, on Windows only that process. Cockpit Diagnostics and the Source Doctor report that cleanup as pending while they wait, as confirmed only once they see it happen, and as unconfirmed if they cannot see it within about 2 seconds; a process left behind by a launcher that already exited, or a helper that detaches into its own session, may continue running, and a request already sent to the provider may still complete.
- A kept Codex value is no longer shown as fresh after a failed check or after a newer probe reports a lower value in the same usage window; it stays last known until a probe confirms it again.
- Cockpit Diagnostics and the Source Doctor now report how the last Codex probe ended (succeeded, failed or cancelled) separately from how far it got, so a cancelled probe no longer reads like one stuck while starting.
- Background Codex probes are now paced by elapsed time, so a change of the system clock neither pauses nor speeds them up. After the computer wakes from sleep, the first background probe may be delayed, depending on the platform, by about the remainder of its 60-second interval.
- The Claude statusLine writer now prints whole percentages in Claude Code's
  status line, for example `28% 5h · 14% wk` instead of
  `28.000000000000004% 5h · 14.000000000000002% wk`. It rounds the same way the
  cockpit card and status bar do, so all three show the same number. The
  snapshot still stores each value exactly as Claude Code reported it.
- Running **TokenGauge: Set Up Claude statusLine** in one environment, for
  example native Windows, no longer overwrites the snapshot path another
  environment uses, for example WSL, which inherits your local User settings.
  Existing `tokenGauge.claude.statuslineSnapshotPath` values keep working with no
  migration.
- The setup report now says the writer's syntax was checked with VS Code's
  built-in Node runtime. It no longer claims a `node --check` or PATH check of
  the `node` Claude Code will use.
- When the Claude snapshot is missing and its configured path has another
  operating system's form, the Source Doctor now says so, without showing the
  path. In remote windows it labels a user-level setting "user or remote", since
  VS Code cannot tell which of the two supplied it, and it names which snapshot
  path setting applies.
- An error reply from the Codex app-server, such as a rejected sign-in, is now
  reported as a failed check instead of an app-server format change. No part of
  the error is shown or kept.
- Corrected the Windows and WSL setup guidance: how local User and Remote
  settings apply, quoting Windows paths in `statusLine.command`, and saving only
  the writer body in PowerShell.

### Security

- Updated the bundled `zod` dependency from 4.4.3 to 4.6.7 to resolve GHSA-mrhx-c7xc-m3w5, a high-severity advisory in which validating a large array against an array schema without a length constraint can exhaust memory, because zod keeps every validation issue for each failing element. TokenGauge validates no untrusted input with an array schema, so the vulnerable path is not reachable in this extension.

### Migration notes

- Updating the extension does not update a statusLine writer that is already
  on your machine; Claude Code keeps running your existing copy. To get the
  percentage fix, run **TokenGauge: Set Up Claude statusLine** again, or replace
  your local writer with the current copy from
  [docs/claude-statusline-writer.md](docs/claude-statusline-writer.md).
- If you use directory mode (`--dir`) or keep the writer at a custom path,
  replace the writer file by hand instead. Re-running the setup command points
  `tokenGauge.claude.statuslineSnapshotPathPerMachine` back at the single
  snapshot file.

## [0.0.5] - 2026-09-04

### Added

- Added **TokenGauge: Run Source Doctor**, a readonly, local-only, provider-neutral setup-health report for unavailable, stale, blocked, or incomplete native source cards. It reports sanitized rule IDs, settings scopes, source freshness, closed categories, and next actions without reading logs, writing settings, synthesizing usage, making network calls, or running a Codex probe by itself.

### Changed

- Documented Source Doctor as the primary troubleshooting path and kept Cockpit Diagnostics as the advanced support report.

### Fixed

- Corrected Source Doctor health classification for retained Codex failures, stale snapshots, and effective snapshot-setting scope reporting.

### Security and maintenance

- Current full npm audit: zero vulnerabilities.
- Current production npm audit: zero vulnerabilities.

## [0.0.4] - 2026-08-21

### Added

- Added **TokenGauge: Set Up Claude statusLine**, which writes the canonical
  Node statusLine writer, validates it, configures TokenGauge's snapshot path,
  and shows the exact Claude Code `statusLine.command` JSON to paste. TokenGauge
  still does not edit `~/.claude/settings.json`.
- Added a compact terminal statusLine readout from the canonical writer, so the
  same setup that feeds the cockpit can also show the provider-reported 5h and
  weekly windows in Claude Code's terminal status line.
- Added setup guidance for Windows and WSL workflows while keeping the README as
  the concise setup authority.

### Changed

- Moved the canonical statusLine writer body into
  `docs/claude-statusline-writer.md` and kept it byte-identical to the shipped
  writer asset.
- Clarified native-source freshness, multiple-writer behavior, missing
  `rate_limits` states, and why TokenGauge uses local native surfaces rather
  than provider credentials or conversation logs.
- Reworked README, troubleshooting, SECURITY, and PRIVACY guidance for cleaner
  public onboarding and reader-first privacy/security reporting.

### Fixed

- The status bar now shows Codex's promoted weekly-only window when the local
  app-server reports weekly usage without a short window.
- The setup command now reports writer, validation, and settings-scope failures
  more directly.
- Release-documentation checks now protect the canonical writer location,
  freshness caveats, setup claims, packaged-link posture, and public-clean
  documentation boundaries.

### Migration notes

- Visual Studio Marketplace users upgrade from 0.0.2 straight to 0.0.4, because
  0.0.3 was published as a GitHub release only. The 0.0.3 notes below describe
  changes you also receive in this update.
- If you copied an older TokenGauge statusLine writer, refresh it before using
  v0.0.4. Run **TokenGauge: Set Up Claude statusLine** again, or replace your
  local writer with the current copy from
  [docs/claude-statusline-writer.md](docs/claude-statusline-writer.md).
- Review and merge the displayed `statusLine.command` into
  `~/.claude/settings.json` yourself. TokenGauge does not edit that file.
- The TokenGauge snapshot setting should point to the JSON snapshot file or
  per-session snapshot directory, not to the writer script.

### Security and maintenance

- Current full npm audit: zero vulnerabilities.
- Current production npm audit: zero vulnerabilities.

## [0.0.3] - 2026-08-08

### Fixed

- Manual Refresh now clears retained Codex probe state before forcing a fresh
  Codex native-status probe, matching the settings toggle behavior without
  requiring the user to disable and re-enable the probe.
- Codex app-server responses that expose recognized usage windows through
  `rateLimitsByLimitId` are accepted when direct rate-limit slots contain no
  recognized window, while duplicate recognized fallback windows still fail
  closed.

### Changed

- README installation and project-status wording now reflects the existing
  GitHub Releases and Visual Studio Marketplace publication.

### Security and maintenance

- Development and test tooling maintenance updated `@vscode/test-electron` to
  3.1.0 and refreshed affected dev-only transitive packages, including
  `linkify-it`, `brace-expansion`, `fast-uri`, `js-yaml`, `nanoid`, `postcss`,
  and `undici`.
- Current full npm audit: zero vulnerabilities.
- Current production npm audit: zero vulnerabilities.

## [0.0.2] - 2026-07-16

### Added

- Support for Codex weekly-only status.
- Support for Codex short-window-only status.
- Promotion of the Weekly meter to the primary position when the short window is absent.
- Preservation of the existing two-window layout when both Codex windows exist.

### Changed

- Permanent Marketplace publisher identity changed before first publication to `gares-extensions`.
- Final extension ID is `gares-extensions.tokengauge-vscode`.
- Vite updated to 6.4.3.
- Vite's nested esbuild updated to 0.25.12.
- Deterministic webview JavaScript and CSS rebuilt.

### Security and maintenance

- Low-risk development-dependency patches.
- Temporary secure Mocha-scoped overrides for `serialize-javascript` 7.0.5 and `diff` 8.0.3.
- Current full npm audit: zero vulnerabilities.
- Current production npm audit: zero vulnerabilities.
- Current open Dependabot alerts: zero.
- Current dismissed Dependabot alerts: zero.

## [0.0.1] - 2026-07-15

First release line: a **native-only, privacy-first** multi-agent gauge cockpit.

- **Native multi-agent cockpit.** Claude Code and Codex appear as first-class
  per-agent gauge cards with plain-language provenance and freshness badges.
  Raw source, freshness, and accuracy metadata is available in Diagnostics.
- **Claude native snapshots.** Reads a passive local statusLine snapshot your
  own statusLine writer produces (opt-in bridge) plus per-model cost and model
  information from the local `stats-cache.json` cache.
- **Codex native app-server probe.** On explicit opt-in (off by default), asks
  the local `codex app-server` for account rate-limit information. The initial
  implementation recognized the account-window pair available during v0.0.1
  validation; different bucket shapes showed unavailable/unsupported instead of
  guessed values. Nothing is spawned while it is off or while the Codex card is
  hidden.
- **Honest states.** Missing native data reads unknown/unavailable; missing cost
  reads `cost unknown`. TokenGauge never reconstructs, estimates, or synthesizes
  values it cannot read natively.
- **Secret handling, diagnostics, and Command Palette workflows.** TokenGauge
  stores no API keys or provider credentials; the local install salt lives only
  in VS Code SecretStorage via `SecretManager`; redacted cockpit diagnostics and
  a privacy report; release-docs and release-workflow safety gates (release
  automation itself is added at release time).

Posture for this release:

- No developer-controlled telemetry; no outbound network by default.
- GitHub Release distribution was the first release channel; Marketplace and Open VSX publication were deferred.
- Every metric is accuracy-labeled; native-reported values are never presented as provider billing data.
- TokenGauge stores no API keys or provider credentials; the local install salt lives only in VS Code SecretStorage via `SecretManager`.

Internal cleanup (native-only reset):

- Removed the log-derived ingestion subsystem, the JSONL `UsageStore` and its
  `PrivacyGuard` write chokepoint, the cost engine and tokenizers, the synthetic
  observed-limit estimator and the `estimated`/`log_derived` taxonomy, and the
  inert threshold-notification settings. Each removal is protected by a negative
  CI guard. None of these were ever shipped as product features. See
  [ADR-004](docs/adr/ADR-004-native-only-privacy-model.md).

[Unreleased]: https://github.com/Gares95/tokengauge/compare/v0.0.6...HEAD
[0.0.6]: https://github.com/Gares95/tokengauge/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/Gares95/tokengauge/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/Gares95/tokengauge/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/Gares95/tokengauge/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/Gares95/tokengauge/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/Gares95/tokengauge/releases/tag/v0.0.1
