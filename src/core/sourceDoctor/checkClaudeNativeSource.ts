import { readStatsCacheCandidates as defaultReadStatsCacheCandidates } from '../../adapters/claudeCode/ClaudeStatsCacheSource';
import type { DirectoryObservation, SnapshotObservation } from '../cockpit/readSnapshotDirectory';
import type { StatuslineSnapshotStatus } from '../cockpit/readStatuslineSnapshot';
import type { SourceCandidate } from '../cockpit/SourcePriorityResolver';
import { classifyWriterFreshness } from '../cockpit/writerTimestampFreshness';
import type { NativeSourceDoctorFinding, NativeSourceDoctorProviderReport } from './types';

export interface ClaudeNativeSourceDoctorInput {
  readonly visible: boolean;
  readonly configuredLocation?: string;
  readonly statsCacheLocation?: string;
  readonly observation?: SnapshotObservation;
  readonly now: () => Date;
  readonly readStatsCacheCandidates?: typeof defaultReadStatsCacheCandidates;
  // The extension host's platform, for the other-system path hint only.
  readonly platform: NodeJS.Platform;
}

// Only forms that cannot be a local path on this host count: a drive-letter or
// UNC path on Linux/macOS, a single-leading-slash POSIX path on Windows.
// Everything else (`~`, relative, `//server/share`, `/mnt/...`) stays generic.
export function otherSystemPathForm(
  rawPath: string,
  platform: NodeJS.Platform,
): 'windows' | 'posix' | undefined {
  const value = rawPath.trim();
  if (platform === 'win32') {
    return /^\/(?!\/)/.test(value) ? 'posix' : undefined;
  }
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value) ? 'windows' : undefined;
}

const OTHER_SYSTEM_ACTION =
  "The configured snapshot path looks like a path for another operating system (for example a WSL path in a native Windows window). Run Set Up Claude statusLine in this window, or set this window's own path.";

function windowsOf(candidate: SourceCandidate | undefined): string {
  if (candidate === undefined) return 'none';
  const windows: string[] = [];
  if (candidate.session?.usedPct !== undefined) windows.push('short');
  if (candidate.weekly?.usedPct !== undefined) windows.push('weekly');
  return windows.length > 0 ? windows.join(', ') : 'none';
}

function singleFileFinding(
  status: StatuslineSnapshotStatus,
  candidate: SourceCandidate | undefined,
  nowMs: number,
): NativeSourceDoctorFinding {
  const facts = [{ name: 'snapshot mode', value: 'single file' }];
  switch (status) {
    case 'statusline_snapshot_loaded': {
      const freshness = classifyWriterFreshness(candidate?.snapshotCapturedAtMs, nowMs);
      const recognizedWindows = { name: 'recognized windows', value: windowsOf(candidate) };
      if (freshness === 'fresh') {
        return {
          ruleId: 'doctor_claude_snapshot_loaded',
          severity: 'ok',
          title: 'Claude statusLine snapshot is readable and fresh',
          message:
            'The configured snapshot parsed safely, is recent, and exposes recognized limit windows.',
          facts: [...facts, recognizedWindows, { name: 'snapshot freshness', value: 'fresh' }],
        };
      }
      if (freshness === 'stale') {
        return {
          ruleId: 'doctor_claude_snapshot_stale',
          severity: 'warning',
          title: 'Claude statusLine snapshot is stale',
          message:
            'The configured snapshot parsed safely, but its writer timestamp is outside the active freshness window.',
          action:
            'Run or focus Claude Code so the statusLine writer can produce a fresh sanitized snapshot.',
          facts: [...facts, recognizedWindows, { name: 'snapshot freshness', value: 'stale' }],
        };
      }
      return {
        ruleId: 'doctor_claude_snapshot_freshness_unknown',
        severity: 'warning',
        title: 'Claude statusLine snapshot freshness is unknown',
        message:
          'The configured snapshot parsed safely and exposes recognized limit windows, but TokenGauge could not establish whether the writer timestamp is current.',
        action:
          'Confirm the documented statusLine writer is producing snapshots with a valid timestamp before treating the card as live.',
        facts: [
          ...facts,
          recognizedWindows,
          { name: 'snapshot freshness', value: 'unknown' },
          // The two causes need different fixes (a writer that stamps a valid
          // timestamp versus a corrected clock), so the cause is reported as a
          // closed set and the raw value never leaves the snapshot.
          {
            name: 'writer timestamp',
            value:
              candidate?.snapshotCapturedAtMs === undefined
                ? 'missing or invalid'
                : 'ahead of local clock',
          },
        ],
      };
    }
    case 'statusline_snapshot_missing':
      return {
        ruleId: 'doctor_claude_snapshot_missing',
        severity: 'warning',
        title: 'Claude statusLine snapshot is missing or unreadable',
        message: 'TokenGauge could not read the configured snapshot source.',
        action:
          'Confirm Claude Code is running the statusLine writer and that TokenGauge points to the snapshot output.',
        facts,
      };
    case 'statusline_snapshot_parse_failed':
      return {
        ruleId: 'doctor_claude_snapshot_parse_failed',
        severity: 'blocked',
        title: 'Claude statusLine snapshot was rejected',
        message: 'The snapshot could not be parsed as a safe supported native status structure.',
        action:
          'Validate the configured writer with node --check and recreate the snapshot from Claude Code statusLine.',
        facts,
      };
    case 'statusline_snapshot_missing_rate_limits':
      return {
        ruleId: 'doctor_claude_snapshot_missing_rate_limits',
        severity: 'warning',
        title: 'Claude statusLine snapshot has no limit windows yet',
        message:
          'The snapshot is safe, but Claude Code did not report 5h or weekly rate-limit fields.',
        action:
          'Send a Claude Code response in a CLI session and wait for the statusLine writer to refresh.',
        facts: [...facts, { name: 'recognized windows', value: 'none' }],
      };
  }
}

function bucket(value: number): string {
  if (value === 0) return '0';
  if (value === 1) return '1';
  if (value <= 32) return '2–32';
  if (value <= 256) return '33–256';
  if (value <= 1024) return '257–1024';
  return '>1024';
}

function oversizeFinding(facts: { name: string; value: string }[]): NativeSourceDoctorFinding {
  return {
    ruleId: 'doctor_claude_snapshot_too_large',
    severity: 'blocked',
    title: 'Claude snapshot exceeds 64 KiB',
    message: 'The reader rejected an oversized snapshot. No new usage value was computed.',
    action: 'Check the configured output and regenerate it using the documented statusLine writer.',
    facts,
  };
}

function directoryFinding(result: DirectoryObservation): NativeSourceDoctorFinding {
  const facts = [{ name: 'snapshot mode', value: 'directory' }];
  if (result.presence !== undefined)
    facts.push({ name: 'active writers', value: bucket(result.presence) });
  if (result.historical !== undefined)
    facts.push({ name: 'historical files', value: bucket(result.historical) });
  if (result.futureDated !== undefined)
    facts.push({ name: 'future-dated files', value: bucket(result.futureDated) });
  if ('freshness' in result && result.freshness)
    facts.push({ name: 'snapshot freshness', value: result.freshness });
  if ('timestampCause' in result && result.timestampCause)
    facts.push({ name: 'writer timestamp', value: result.timestampCause });
  switch (result.status) {
    case 'snapshot_too_large':
      return oversizeFinding(facts);
    case 'snapshot_dir_too_many_entries':
    case 'snapshot_dir_too_many_files':
    case 'snapshot_dir_too_many_active':
    case 'snapshot_dir_scan_incomplete':
    case 'snapshot_dir_unusable': {
      const [ruleId, title, action] = (
        {
          snapshot_dir_too_many_entries: [
            'doctor_claude_snapshot_directory_too_many_entries',
            'Too many directory entries',
            'Choose a dedicated snapshot directory with at most 4,096 entries.',
          ],
          snapshot_dir_too_many_files: [
            'doctor_claude_snapshot_directory_too_many_files',
            'Too many matching snapshots',
            'Move inactive snapshots elsewhere until at most 1,026 matching files remain.',
          ],
          snapshot_dir_too_many_active: [
            'doctor_claude_snapshot_directory_too_many_active',
            'Too many active writers',
            'Close unused sessions and wait 90 seconds for at most 32 writers to remain.',
          ],
          snapshot_dir_scan_incomplete: [
            'doctor_claude_snapshot_directory_scan_incomplete',
            'Snapshot metadata scan incomplete',
            'Check permissions and try a smaller directory on the local filesystem within the 500 ms scan budget.',
          ],
          snapshot_dir_unusable: [
            'doctor_claude_snapshot_directory_unusable',
            'Active snapshots are unusable',
            'Check file permissions and refresh Claude Code with the documented writer.',
          ],
        } as const
      )[result.status];
      return {
        ruleId,
        title,
        action,
        severity: 'blocked',
        message: 'No new limit value could be determined safely.',
        facts,
      };
    }
    case 'snapshot_dir_loaded':
    case 'snapshot_dir_multi_writer': {
      const multiple = result.status === 'snapshot_dir_multi_writer';
      const action =
        result.freshness === 'unknown'
          ? 'Check writer timestamps and clock synchronization on this host.'
          : result.freshness === 'stale'
            ? 'Refresh each contributing Claude Code session to update the writer timestamps.'
            : multiple
              ? 'Close idle Claude Code sessions if only one writer should be active.'
              : undefined;
      return {
        ruleId: multiple
          ? 'doctor_claude_snapshot_directory_multi_writer'
          : 'doctor_claude_snapshot_directory_loaded',
        severity: multiple || result.freshness !== 'fresh' ? 'warning' : 'ok',
        title: multiple
          ? 'Multiple active Claude statusLine writers are visible'
          : 'Claude snapshot directory has one active writer',
        message: multiple
          ? 'Session-specific fields are muted. Freshness reflects every contributing writer.'
          : 'The snapshot parsed safely. Its writer timestamp determines freshness.',
        action,
        facts: [...facts, { name: 'recognized windows', value: windowsOf(result.candidate) }],
      };
    }
    case 'snapshot_dir_missing_rate_limits':
      return {
        ruleId: 'doctor_claude_snapshot_directory_missing_rate_limits',
        severity: 'warning',
        title: 'Claude snapshot directory has no limit windows yet',
        message:
          'A recent per-session snapshot parsed safely, but it did not report rate-limit fields.',
        action:
          'Send a Claude Code response in the active CLI session and wait for the statusLine writer to refresh.',
        facts,
      };
    case 'snapshot_dir_no_active_writer':
      return {
        ruleId: 'doctor_claude_snapshot_directory_no_active_writer',
        severity: 'warning',
        title: 'No active Claude statusLine writer is visible',
        message:
          'No recently refreshed per-session snapshot matched the supported snapshot naming contract.',
        action: 'Start or focus a Claude Code CLI session using the documented statusLine writer.',
        facts,
      };
    case 'snapshot_dir_unreadable':
      return {
        ruleId: 'doctor_claude_snapshot_directory_unreadable',
        severity: 'blocked',
        title: 'Claude snapshot directory is unreadable',
        message: 'TokenGauge could not list the configured snapshot directory.',
        action:
          'Confirm TokenGauge is configured from the same local, WSL, SSH, or container side as Claude Code.',
        facts,
      };
  }
}

function statsCacheFinding(input: ClaudeNativeSourceDoctorInput): NativeSourceDoctorFinding {
  if (input.statsCacheLocation === undefined) {
    return {
      ruleId: 'doctor_claude_stats_cache_unavailable',
      severity: 'info',
      title: 'Claude stats-cache check was skipped',
      message: 'No stats-cache location was supplied to the Doctor.',
    };
  }
  const reader = input.readStatsCacheCandidates ?? defaultReadStatsCacheCandidates;
  const candidates = reader(input.statsCacheLocation, { now: input.now });
  if (candidates.length === 0) {
    return {
      ruleId: 'doctor_claude_stats_cache_unavailable',
      severity: 'info',
      title: 'Claude stats-cache cost/model data is unavailable',
      message:
        'This does not block limit gauges; it only means optional cost/model detail is not available from stats-cache.',
      facts: [{ name: 'candidate count', value: 0 }],
    };
  }
  return {
    ruleId: 'doctor_claude_stats_cache_loaded',
    severity: 'ok',
    title: 'Claude stats-cache cost/model data is readable',
    message:
      'Stats-cache produced sanitized cost/model candidates without exposing session details.',
    facts: [{ name: 'candidate count', value: candidates.length }],
  };
}

export function checkClaudeNativeSource(
  input: ClaudeNativeSourceDoctorInput,
): NativeSourceDoctorProviderReport {
  const findings: NativeSourceDoctorFinding[] = [];
  if (!input.visible) {
    return {
      provider: 'claude',
      displayName: 'Claude Code',
      visible: false,
      findings: [
        {
          ruleId: 'doctor_claude_card_hidden',
          severity: 'info',
          title: 'Claude card is hidden',
          message:
            'TokenGauge does not read Claude statusLine or stats-cache surfaces while the Claude card is hidden.',
          action: 'Use Configure Cockpit to show the Claude card before diagnosing Claude setup.',
        },
      ],
    };
  }

  const configured = input.configuredLocation?.trim() ?? '';
  if (configured.length === 0) {
    findings.push({
      ruleId: 'doctor_claude_snapshot_not_configured',
      severity: 'warning',
      title: 'Claude statusLine snapshot is not configured',
      message: 'TokenGauge has no Claude statusLine snapshot source to read.',
      action:
        'Run TokenGauge: Configure Cockpit and set the Claude statusLine snapshot output location.',
    });
  } else if (input.observation?.mode === 'directory') {
    findings.push(directoryFinding(input.observation));
  } else if (input.observation?.status === 'snapshot_too_large') {
    findings.push(oversizeFinding([{ name: 'snapshot mode', value: 'single file' }]));
  } else {
    const result = input.observation;
    const finding = singleFileFinding(
      result?.status ?? 'statusline_snapshot_missing',
      result?.candidate,
      input.now().getTime(),
    );
    const otherSystem =
      finding.ruleId === 'doctor_claude_snapshot_missing' &&
      otherSystemPathForm(configured, input.platform) !== undefined;
    findings.push(
      otherSystem
        ? {
            ...finding,
            action: OTHER_SYSTEM_ACTION,
            facts: [
              ...(finding.facts ?? []),
              { name: 'configured path form', value: 'another operating system' },
            ],
          }
        : finding,
    );
  }

  findings.push(statsCacheFinding(input));
  return { provider: 'claude', displayName: 'Claude Code', visible: true, findings };
}
