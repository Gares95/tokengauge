# Security Policy

TokenGauge is a local-first VS Code extension. Its security policy starts with
private reporting and supported versions, then documents the verification and
release controls maintainers apply before publishing.

## Report a Vulnerability

Report vulnerabilities through **GitHub Security Advisories**. Do not file a
public issue for an unfixed vulnerability.

When reporting, include the affected version, operating system, VS Code host
type (local, WSL, Remote-SSH, or Dev Container), and a minimal reproduction if
one is available. Do not include secrets, tokens, raw provider payloads, account
identifiers, private paths, prompts, transcripts, or terminal output. Use
placeholders for sensitive values.

## Response Expectations

Security reports are reviewed by the project owner. High-impact issues affecting
runtime security, credential handling, privacy boundaries, packaging, or release
integrity are prioritized over ordinary feature work.

If you need to follow up publicly, open an issue that says a private security
advisory is pending, without technical details.

## Supported Versions

Security fixes target the latest published TokenGauge version and the current
`main` branch. Older pre-release builds and locally modified VSIX files are not
maintained as separate support lines.

## What TokenGauge Protects

TokenGauge's security posture is tied to its privacy model:

- TokenGauge asks for no provider API keys and stores no provider credentials.
- TokenGauge makes no outbound network calls by default.
- The Codex native probe is explicit opt-in and runs the user's local `codex`
  process only when the Codex card is visible.
- Diagnostics and issue templates are designed to avoid raw payloads, prompts,
  transcripts, account data, and raw paths.
- Release and package checks fail closed when private files, generated assets,
  or publish-capable automation appear in the wrong place.

See [PRIVACY.md](PRIVACY.md) for the exact data boundary.

## Dependency Vulnerability Policy

CI runs `npm audit --omit=dev --audit-level=high` against the production
dependency graph. Advisories with severity `high` or `critical` block the build.
Lower severities are reported informationally unless they affect extension
runtime security, secrets handling, packaging, release integrity, or log/privacy
boundaries.

A human reviewer decides whether an advisory below `high` still blocks a pull
request under this policy.

## Code Scanning Posture

CodeQL scans GitHub Actions and JavaScript/TypeScript. CI enforces a runtime
dependency audit. The separate GitHub Dependency Review Action remains
deferred. Dependency graph and Dependabot are expected to be
enabled in repository settings.

## Supply-Chain Posture

Every production dependency is exact-pinned. The `package-lock.json` is
committed, and CI installs with `npm ci`. Third-party GitHub Actions in the
verification workflow are pinned to exact release versions. The release
workflow pins actions to full commit SHAs.

## Packaging Posture

The `package:vsix` script calls `createVSIX` with `allowMissingRepository`
for local packaging in contributor checkouts, forks and detached worktrees.
The canonical repository URL in `package.json` supplies the base for links
in packaged documentation.

## Release Workflow Posture

TokenGauge's release posture is **GitHub Release first**. The default release
output is a VSIX attached to a GitHub Release together with its SHA-256 checksum
and install/verification instructions.

The release workflow listens for new protected `v*` tags. It accepts a
stable version only when the lightweight tag identifies the current protected
`main` commit, the version and identity match, and all required checks pass.
The workflow uses SHA-pinned actions. Verification runs on Linux, macOS and
Windows. Read-only jobs prepare one release VSIX and an isolated publishing
CLI from the lockfile. Neither publishing job checks out or builds the project.

### Release approval

1. Build on a clean checkout of the intended release commit on Ubuntu 24.04
   x64 with Node 24.22.1 and npm 11.19.1. Set `umask 022` **before checkout**
   and export `TZ=UTC` and `SOURCE_DATE_EPOCH=$(git show -s --format=%ct HEAD)`.
   Run `npm ci --ignore-scripts --no-audit --no-fund` and `npm run verify:vsix`.
   Before tagging, run **Verify release candidate** on protected `main` with
   its full commit SHA and the local VSIX SHA-256. Require a successful comparison
   and check the commit, tree and hashes in the job summary. The read-only job
   uses the release packaging script to export tracked files with Git modes,
   install locked dependencies and audit the build. It uploads no files and
   grants no publishing approval. Test those same local bytes on native Windows
   and WSL, including clean installation and upgrade.
2. After approval, record the tested file's SHA-256 in the repository variable
   `TOKENGAUGE_APPROVED_VSIX_SHA256`. Review the tag, commit, tree and
   provenance before approving each job in the protected GitHub Environment
   `tokengauge-release`. Any byte difference stops publication, including
   differences in archive metadata.
3. Only the GitHub Release job can write release assets. It publishes the
   preverified VSIX and its checksum, then downloads and checks both assets.
   Both embedded manifests must identify `gares-extensions.tokengauge-vscode`
   at the release version. The approved digest binds those checks to the file
   downloaded by each publishing job.
4. Marketplace publishing is disabled by default.
   Only the protected Marketplace job can request an OIDC token for Trusted Publishing.
   It requires a verified stable GitHub Release, separate approval and
   `TOKENGAUGE_ENABLE_MARKETPLACE_PUBLISH` set to `true`. The pinned official
   CLI publishes the downloaded VSIX. There is no stored credential fallback.
   Confirm the Marketplace version independently. Configuration alone does
   not establish that a production upload has succeeded.

Keep publishing credentials out of the repository, issues, chats, logs,
shell history, release assets and packages. Never request secret values,
recovery information, session cookies or token examples.

### Channel recovery

Treat an authentication error, timeout, incomplete asset set or delayed listing
as an unresolved outcome. Stop and reconcile the tag, commit, GitHub Release,
both assets, SHA-256 and actual Marketplace version. Preserve any successful
channel and report channel drift. Never overwrite assets, move the tag,
delete the release, unpublish or republish an existing version.

If GitHub succeeded and the Marketplace version is confirmed absent, a
separately approved retry of the failed Marketplace job must use the original
verified asset, fresh approval and fresh authentication. If the CLI artifact
expired, the source moved or the outcome is uncertain, stop for a new recovery
decision. A partial GitHub Release also requires manual review.

Open VSX is independent of Marketplace publication. It requires separate
authorization and the same verified VSIX. Namespace or indexing delays on
Open VSX do not block a Marketplace release.
