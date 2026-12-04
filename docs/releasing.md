# Releasing Papyr

For maintainers. Users want the "Desktop releases" section of the README.

A tag `v<version>` runs `.github/workflows/release.yml`, which:

1. **release** – checks the tag equals `version` in `src-tauri/tauri.conf.json` and creates the GitHub release as a **draft** (a pre-release if the tag has a `-` suffix). A re-run reuses the draft.
2. **desktop** – builds three platforms in parallel and uploads their files to the draft:
   - `windows-latest`: NSIS installer `Papyr_<v>_x64-setup.exe` + `.sig`. No MSI: WiX rejects versions such as `0.2.0-beta.1`.
   - `macos-latest`: universal (`--target universal-apple-darwin`) `Papyr_<v>_universal.dmg`, and the updater archive renamed to `Papyr_<v>_universal.app.tar.gz` + `.sig`.
   - `ubuntu-22.04`: `Papyr_<v>_amd64.AppImage` + `.sig`, and `Papyr_<v>_amd64.deb`. 22.04 is deliberate: an AppImage only runs on a glibc at least as new as the one it was built with.
3. **publish** – downloads every `.sig` from the draft, writes `latest.json` with `scripts/release-latest-json.mjs` (fails if Windows, macOS or Linux is missing), uploads it and publishes the release.
4. **image** – the Docker image, independent of the above.

The updater endpoint is `/releases/latest/download/latest.json`, which only resolves to a published, non-pre-release release, so installed copies never see a half-uploaded one.

## Secrets

Set under **Settings → Secrets and variables → Actions**. Every secret is read only in the step that needs it, never at job or workflow level.

| Secret | Required | What it is |
|---|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | **Yes** | The updater private key (the contents of the file `tauri signer generate` wrote). Its public half is `plugins.updater.pubkey` in `tauri.conf.json`. Without it the build fails on purpose: installed copies would reject the release's updates. |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Yes, if the key has one | The key's password. |
| `WINDOWS_CERTIFICATE` | No | Authenticode code-signing certificate: the `.pfx` file, base64-encoded (`base64 -w0 cert.pfx`). |
| `WINDOWS_CERTIFICATE_PASSWORD` | With the above | The `.pfx` password. |
| `APPLE_CERTIFICATE` | No | "Developer ID Application" certificate exported from Keychain as `.p12`, base64-encoded. |
| `APPLE_CERTIFICATE_PASSWORD` | With the above | The `.p12` export password. |
| `APPLE_SIGNING_IDENTITY` | With the above | The identity name, e.g. `Developer ID Application: Jan Dexter (TEAMID)` (`security find-identity -v -p codesigning`). |
| `APPLE_ID` | For notarization | The Apple ID email of the developer account. |
| `APPLE_PASSWORD` | For notarization | An [app-specific password](https://support.apple.com/102654) for that Apple ID, not the account password. |
| `APPLE_TEAM_ID` | For notarization | The 10-character team ID. |

Code signing is optional. When a platform's secrets are missing, its step logs `unsigned build: <reason>` and the release continues unsigned. macOS signs without notarizing if only the three `APPLE_*` notarization secrets are missing; Gatekeeper still warns in that case.

Windows signing follows Tauri's documented certificate flow: the workflow imports the PFX into the runner's user certificate store and passes its thumbprint, `sha256` and a DigiCert timestamp server to the bundler with `--config`. If the project moves to Azure Trusted Signing instead, replace that step with Tauri's `bundle.windows.signCommand` setup; nothing else changes.

### Setting the updater secrets

The key pair lives outside the repository. From a machine that has it:

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY --repo JanDexter/papyr < /path/to/tauri-updater.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --repo JanDexter/papyr < /path/to/tauri-updater.key.password
```

Keep a backup of the private key and its password somewhere safe (a password manager). **If the key is lost, no installed copy can ever be updated again**: they only accept updates signed by the key whose public half they shipped with. A new key means a new `pubkey`, and every user has to install that release by hand.

To rotate: `npx tauri signer generate -w tauri-updater.key`, put the new `.pub` contents in `plugins.updater.pubkey`, update both secrets, and release. Copies older than that release need a manual install.

## Cutting a release

1. Bump the version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json` (all three must agree; the tag must be `v` + that version). Run `cargo check --workspace` so the root `Cargo.lock` follows.
2. Merge to `master` with CI green, including the `desktop` job (Windows, macOS and Linux builds).
3. Tag and push: `git tag v0.2.0 && git push origin v0.2.0`.
4. Watch the **Release** run. Check the `desktop` logs for `unsigned build:` lines, and the `publish` log for the `latest.json` it wrote.
5. Edit the release notes if needed. To withdraw a release, delete it rather than leave a broken one as "latest".

A failed platform leaves the draft unpublished. Fix the cause, then re-run the failed jobs: uploads use `--clobber`, and `publish` rebuilds `latest.json` from what is on the draft.

## Auto-update and the private repository

GitHub only serves release assets of a private repository to authenticated clients with access. The updater sends no credentials, so for every user the check for `latest.json` gets a 404, and the app shows nothing (`UpdateChecker` logs it once at info level). This is expected until one of:

- the repository, or at least its releases, becomes public; or
- `plugins.updater.endpoints` in `tauri.conf.json` points at a public location (for example a static bucket or the Papyr server) that serves the same `latest.json`, with its `url` fields pointing at publicly downloadable copies of the artifacts. The `.sig` files are what make that safe: the app verifies every download against the built-in public key, wherever it comes from.

The endpoint also only sees non-pre-release releases, so beta tags are not offered as updates even when public. To ship updates to beta users, publish betas as regular releases or add a second endpoint for a pre-release channel.

## Verifying locally

Windows, from `src-tauri/..`:

```bash
export TAURI_SIGNING_PRIVATE_KEY="$(cat /path/to/tauri-updater.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$(cat /path/to/tauri-updater.key.password)"
npm run tauri build -- --bundles nsis
ls target/release/bundle/nsis/   # Papyr_<v>_x64-setup.exe and .exe.sig
```

macOS and Linux builds, and code signing, can only be checked on those systems or in the release run.
