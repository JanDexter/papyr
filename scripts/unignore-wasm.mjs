/**
 * Removes the .gitignore files wasm-pack writes into its output directories.
 *
 * wasm-pack assumes its output is a build artifact nobody checks in, and
 * writes a `.gitignore` containing `*` to enforce that. Here the artifacts
 * are committed on purpose: Cloudflare Pages builds the site without a Rust
 * toolchain, so it needs them in the tree.
 *
 * Checked-in build output goes stale silently, so CI rebuilds it and fails
 * on any diff. That check is what makes committing it safe, and this script
 * is what stops wasm-pack from quietly re-ignoring it on every build.
 */
import { rmSync } from 'node:fs';

for (const dir of ['src/wasm', 'src/wasm-node']) {
  rmSync(new URL(`../${dir}/.gitignore`, import.meta.url), { force: true });
}
