import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { buffer } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { parseStringPromise } from 'xml2js';
import yauzl from 'yauzl';
import { packageInputs } from './release-package.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const name = 'tokengauge-vscode';
const publisher = 'gares-extensions';
const writer = 'extension/dist/claude-statusline-writer.mjs';

export async function verifyIdentity(tag, pkg, lock, entries, canonicalWriter) {
  assert.match(tag, /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  const version = tag.slice(1);
  for (const manifest of [pkg, JSON.parse(entries.get('extension/package.json'))]) {
    assert.equal(manifest.name, name);
    assert.equal(manifest.publisher, publisher);
    assert.equal(manifest.version, version);
    assert.equal(manifest.engines.vscode, '^1.95.0');
    assert.equal(manifest.icon, 'resources/tokengauge-icon.png');
    assert.equal(manifest.devDependencies['@vscode/vsce'], '4.1.1');
  }
  for (const root of [lock, lock.packages['']]) {
    assert.equal(root.name, name);
    assert.equal(root.version, version);
  }
  assert.equal(lock.packages['node_modules/@vscode/vsce'].version, '4.1.1');
  const xml = await parseStringPromise(entries.get('extension.vsixmanifest'));
  const metadata = xml.PackageManifest.Metadata;
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].Identity.length, 1);
  const identity = metadata[0].Identity[0].$;
  assert.equal(identity.Id, name);
  assert.equal(identity.Publisher, publisher);
  assert.equal(identity.Version, version);
  assert.equal(identity.TargetPlatform, undefined);
  for (const group of metadata[0].Properties ?? []) {
    assert.ok(group.Property.every((p) => p.$.Id !== 'Microsoft.VisualStudio.Code.PreRelease'));
  }
  assert.ok(canonicalWriter.equals(entries.get(writer)));
}

async function unpack(file) {
  const zip = await promisify(yauzl.open)(file, { lazyEntries: true });
  const entries = new Map();
  return new Promise((resolve, reject) => {
    zip.on('error', reject);
    zip.on('end', () => resolve(entries));
    zip.on('entry', async (entry) => {
      try {
        assert.ok(!entries.has(entry.fileName));
        const stream = await promisify(zip.openReadStream.bind(zip))(entry);
        entries.set(entry.fileName, await buffer(stream));
        zip.readEntry();
      } catch (error) {
        zip.close();
        reject(error);
      }
    });
    zip.readEntry();
  });
}

if (import.meta.main) {
  const { candidate, expected } = packageInputs(process.env);
  const commit = process.env.GITHUB_SHA;
  const pkg = JSON.parse(readFileSync('package.json'));
  const tag = candidate ? `v${pkg.version}` : process.env.GITHUB_REF_NAME;
  const lock = JSON.parse(readFileSync('package-lock.json'));
  const file = `${name}-${pkg.version}.vsix`;
  const bytes = readFileSync(file);
  const hash = sha(bytes);
  const entries = await unpack(file);
  await verifyIdentity(
    tag,
    pkg,
    lock,
    entries,
    readFileSync('src/bridge/claude-statusline-writer.example.mjs'),
  );
  assert.ok(entries.get('extension/resources/tokengauge-icon.png').equals(readFileSync(pkg.icon)));
  assert.equal(
    hash,
    expected,
    candidate ? 'VSIX differs from the local candidate' : 'VSIX differs from the approved artifact',
  );
  const git = (ref) => execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim();
  assert.equal(commit, git('HEAD'));
  const sidecar = `${hash}  ${file}\n`;
  const notes = [
    `[Changes and migration](https://github.com/Gares95/tokengauge/blob/${commit}/CHANGELOG.md)`,
    'Download both assets and verify the VSIX SHA-256 before using Extensions → Install from VSIX.',
    'Upgrading the extension leaves an existing Claude writer in place. Review the writer setup guide.',
    '',
    '### Provenance',
    '',
    candidate ? `- Candidate ${tag} (unpublished)` : `- Tag ${tag}`,
    `- Commit ${commit}`,
    `- Tree ${git('HEAD^{tree}')}`,
    `- Node ${process.version}, npm 11.19.1, vsce 4.1.1, UTC, SOURCE_DATE_EPOCH ${process.env.SOURCE_DATE_EPOCH}`,
    '',
    'SHA-256',
    '',
    '~~~text',
    sidecar.trimEnd(),
    `${sha(sidecar)}  ${file}.sha256`,
    ...['package.json', 'package-lock.json'].map((path) => `${sha(readFileSync(path))}  ${path}`),
    ...[...entries.keys()].sort().map((path) => `${sha(entries.get(path))}  ${path}`),
    '~~~',
    '',
  ].join('\n');
  if (!candidate) {
    mkdirSync('release');
    writeFileSync(`release/${file}`, bytes);
    writeFileSync(`release/${file}.sha256`, sidecar);
    writeFileSync('release/notes.md', notes);
  }
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, notes);
  appendFileSync(process.env.GITHUB_OUTPUT, `vsix=${hash}\nnotes=${sha(notes)}\n`);
}
