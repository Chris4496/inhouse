# Desktop releases

The [release workflow](../.github/workflows/release.yml) builds the Apple Silicon app on macOS and the x64 installer on Windows. A version tag must match `v` followed by the version in [package.json](../package.json). A tag runs both signed builds. Publication starts only after both platforms pass verification. Manual runs produce workflow artifacts and never publish a GitHub release, even when a tag is selected.

## Before a public release

Keep release credentials in repository or organization secrets. Use a Developer ID Application identity in a password-protected PKCS#12 file on macOS and a Windows Authenticode signing certificate on Windows. See the builder guides to [code signing](https://www.electron.build/v26/docs/features/code-signing/) and [notarization](https://www.electron.build/v26/docs/notarization/).

| GitHub Actions secret | Used for |
| --- | --- |
| `MAC_CSC_LINK` | Base64-encoded macOS certificate with private key, exposed to the signing step as `CSC_LINK` |
| `MAC_CSC_KEY_PASSWORD` | Password for the macOS certificate, exposed as `CSC_KEY_PASSWORD` |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Apple notarization |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Base64-encoded Windows certificate with private key and its password |

Use a manual run with **Sign and notarize using release credentials** selected for a rehearsal. The macOS job checks the signature, stapled notarization ticket and Gatekeeper assessment. The Windows job validates Authenticode on both Inhouse.exe and the installer. A missing credential, failed signature or missing update metadata fails the release. Keep the signing identity consistent between versions. A public release cannot overwrite an existing tag's assets through this workflow.

For a new release, verify the version, update both package files together, and tag the intended commit. The publish job includes the DMG, ZIP, NSIS installer, blockmaps, `latest-mac.yml`, `latest.yml` and SHA-256 checksums. The Mac ZIP is required for [electron-updater](https://www.electron.build/v26/docs/features/auto-update/). The workflow publishes all verified files in one release.

## Update behavior

The main process constructs the updater only in packaged release builds compiled with `INHOUSE_SIGNED_BUILD=1`. Only the signing steps need signing secrets. Manually setting the build flag does not sign an app. Development builds, directory builds and unsigned CI builds should keep it unset.

- Checks and downloads contact the GitHub release feed for `Chris4496/inhouse`. They are independent of the assistant's web permission.
- Automatic checks and downloads start disabled. They can be enabled in **Settings → App updates**. With the setting off, checking and downloading are separate user actions.
- A downloaded update is offered only after the updater signals completion. Inhouse never installs on ordinary quit. Restart requires confirmation and is blocked during replies and model operations.
- Unsent text and pending attachments are in memory. Finish or save them before restarting.

## Local verification

After `npm ci` and `npm run bundle`, use `npm run pack` followed by `npm run smoke:packaged -- --dir` for an unpacked build. Installer builds also require updater manifests. On Apple Silicon a local ad-hoc rehearsal can be run without release credentials.

```sh
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist -- --mac --arm64 --publish never -c.mac.identity=- -c.mac.hardenedRuntime=false
codesign --verify --verbose=2 release/mac-arm64/Inhouse.app
npm run smoke:packaged
```

On Windows use `npm run dist -- --win --x64 --publish never` with `CSC_IDENTITY_AUTO_DISCOVERY=false` for an unsigned rehearsal, followed by `npm run smoke:packaged`.

The smoke test checks the artifacts against the manifest's SHA-512 digests and file sizes, loads the bundled document and agent dependencies, starts the engine and file helpers with `--version`, and opens the packaged app in an isolated profile with an empty model cache. It verifies setup and the preload's update state. No model is downloaded. The test exercises the packaged app alongside the installer. A real in-place upgrade still needs two signed versions and a test machine on each platform.
