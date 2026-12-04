// Builds the updater manifest (latest.json) for a desktop release (#111).
//
//   node scripts/release-latest-json.mjs --tag v0.2.0 --repo owner/name --dir <sigs> [--out latest.json]
//
// <sigs> holds the release's *.sig files, downloaded from the release
// itself after every platform has uploaded. Building the manifest once, in a
// job that runs after the whole build matrix, is deliberate: having each
// matrix job edit a shared latest.json on the release is a read-modify-write
// race in which the last writer silently drops the other platforms.
//
// Each signature is matched to its updater artifact by file name, and the
// manifest points at that artifact's download URL on the same release. The
// release must contain all three platforms or this fails, so a partial
// release never ships a manifest that leaves one platform without updates.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Asset-name suffix (without .sig) -> the platform keys the Tauri v2 updater
// looks up. It tries "{os}-{arch}-{installer}" first, then "{os}-{arch}".
// One universal macOS build serves both architectures.
const ARTIFACTS = [
  { suffix: '_x64-setup.exe', keys: ['windows-x86_64', 'windows-x86_64-nsis'] },
  { suffix: '_universal.app.tar.gz', keys: ['darwin-x86_64', 'darwin-aarch64', 'darwin-universal'] },
  { suffix: '_amd64.AppImage', keys: ['linux-x86_64', 'linux-x86_64-appimage'] },
  // A .deb is only offered when the bundler signed one; it is never a
  // fallback for linux-x86_64, which stays the AppImage.
  { suffix: '_amd64.deb', keys: ['linux-x86_64-deb'], optional: true },
];

export const REQUIRED_PLATFORMS = ['windows-x86_64', 'darwin-x86_64', 'darwin-aarch64', 'linux-x86_64'];

/**
 * @param {{ tag: string, repo: string, signatures: Record<string, string>, notes?: string, pubDate?: string }} input
 *   signatures maps each .sig file name to its contents.
 */
export function buildLatestJson({ tag, repo, signatures, notes, pubDate }) {
  if (!/^v\d+\.\d+\.\d+/.test(tag)) throw new Error(`tag ${tag} is not a v<semver> tag`);
  const version = tag.slice(1);
  const platforms = {};
  for (const [sigName, contents] of Object.entries(signatures)) {
    if (!sigName.endsWith('.sig')) continue;
    const asset = sigName.slice(0, -'.sig'.length);
    const kind = ARTIFACTS.find(a => asset.endsWith(a.suffix));
    if (!kind) continue;
    // Every artifact carries the version in its name; a stale .sig from an
    // earlier upload on a re-run must not be published under this version.
    if (!asset.includes(`_${version}_`)) throw new Error(`${sigName} does not belong to version ${version}`);
    const signature = contents.trim();
    if (!signature) throw new Error(`${sigName} is empty`);
    const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`;
    for (const key of kind.keys) {
      if (platforms[key]) throw new Error(`two artifacts for ${key}: ${platforms[key].url} and ${url}`);
      platforms[key] = { signature, url };
    }
  }
  const missing = REQUIRED_PLATFORMS.filter(p => !platforms[p]);
  if (missing.length) throw new Error(`no signed updater artifact for ${missing.join(', ')}`);
  return {
    version,
    notes: notes ?? `Papyr ${version}`,
    pub_date: pubDate ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    platforms,
  };
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const tag = arg('tag');
  const repo = arg('repo');
  const dir = arg('dir');
  const out = arg('out') ?? 'latest.json';
  if (!tag || !repo || !dir) {
    console.error('usage: release-latest-json.mjs --tag <tag> --repo <owner/name> --dir <sig dir> [--out latest.json]');
    process.exit(2);
  }
  const signatures = Object.fromEntries(
    readdirSync(dir).filter(f => f.endsWith('.sig')).map(f => [f, readFileSync(join(dir, f), 'utf8')]),
  );
  const manifest = buildLatestJson({ tag, repo, signatures });
  writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`wrote ${out}: ${Object.keys(manifest.platforms).join(', ')}`);
}
