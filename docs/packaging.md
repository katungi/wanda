# Packaging, signing and the update feed

How a build becomes the app a user downloads, and how an installed app replaces itself with a newer one. This file goes one level under [ARCHITECTURE.md](../ARCHITECTURE.md), section "Build, packaging, release". The code is `port/tools/macos/package-app`, `port/tools/linux/package-linux`, `port/tools/package/app-files.ts` and `app/src/update.rs` with `app/src/update/install.rs`. Upstream is `build/gulpfile.vscode.ts` for the package and `src/vs/platform/update` for the service; the part Electron leaves to Squirrel.Mac is ported too. The feed format, the version rules and the publish steps are in `port/notes.md`, section "Milestone 19: product shell, privacy, accessibility, release", entries "Update feed", "Update service", "Packaging" and "Signing": this file does not repeat them.

## What lives where

| File | Job |
|---|---|
| `port/tools/package/app-files.ts` | The app folder, the same on every OS: `buildProduct`, `copyAppFiles`, `rebuildNativeModule`, `displayVersion`, `writeFeedEntries`. |
| `port/tools/package/shipped-files.ts` | Which built-in extensions and packages ship. `port/tools/privacy/telemetry-source-check` reads the same list, so the check covers what ships. |
| `port/tools/macos/package-app` | macOS: the bundle around the app folder, Info.plist, the icon, signing, notarization, the update zip, the feed entries. |
| `port/tools/linux/package-linux` | Linux: the archive folder, the `.tar.gz`, the AppImage and its `.zsync` (`port/tools/linux/appimage`), the `.deb` (`port/tools/linux/deb`), the `.rpm` (`port/tools/linux/rpm`), the `.pacman` (`port/tools/linux/pacman`), the feed entries. |
| `app/src/update.rs` | The update service: states, schedule, the feed check, the download. |
| `app/src/update/install.rs` | What Squirrel.Mac does upstream: the writable check, verification, the helper that swaps the bundle. |
| `app/src/update/unattended_restart.rs` | The scheduler that restarts to apply an update while the screen is locked (`unattendedRestartScheduler.ts`). |
| `app/src/workbench/update.rs`, `app/src/workbench/update_title_bar.rs`, `app/src/workbench/release_notes.rs` | The commands, menu items, title bar entry and release notes over the service. |

## What a package contains

A package is two layers. The inner one is the app folder, which `port/tools/package/app-files.ts::copyAppFiles` fills the same way for every OS. The outer one is per OS.

| Part | Comes from |
|---|---|
| The `rscode` binary | `cargo gc build --release -p app`, from `native/target/release` or the target triple's folder for another arch. The release profile (`native/Cargo.toml`) uses fat LTO in one codegen unit, for size: 70.3 MB on macOS arm64, 90.0 MB without it (`port/notes.md`, "Build speed"). |
| `bun` in `Contents/Resources` | The host's own bun, or for another arch the pinned release that `port/tools/macos/package-app` downloads and checks against a SHA-256 in the script. On macOS it is not put in `Contents/MacOS`: LaunchServices registers every Mach-O there as the bundle's executable, so the extension host gets a second app registration and a second, bouncing Dock icon. `exthost/src/lib.rs::Runtime::executable` finds it there, and still accepts older bundles that keep it beside `rscode`. |
| `product.json` | `port/tools/package/app-files.ts::buildProduct`: upstream's `product.json`, then `port/product.json`, then `version`, `quality`, `commit` and `date`. |
| `out-exthost/bootstrap-exthost.js` | `port/tools/build/build-exthost`. |
| `extensions/` | The built extensions folder that `VSCODE_GPUI_EXTENSIONS` names, filtered by `port/tools/package/shipped-files.ts::shippedBuiltins`, with `port/patches/extensions-*.patch` applied to the copy. |
| `node_modules/` | The pnpm entries the host bundle and the shipped extension code load, copied whole with their relative links; each built-in, and each of its direct subfolders with a package.json of its own (`port/tools/package/shipped-files.ts::packageDirs`, the language servers' `server/`), links the ones its code loads from its own `node_modules`. Of `@vscode/tree-sitter-wasm` only the grammars the app loads, `wasm/tree-sitter-<language>.wasm` for each of `port/tools/package/shipped-files.ts::treeSitterLanguages`. |
| Media under `src/vs/` | The upstream files the workbench reads at run time, listed in `copyAppFiles`, the tree-sitter highlights queries under `src/vs/editor/common/languages/highlights` among them. |
| `ThirdPartyNotices.txt`, `LICENSE.txt`, `NOTICE.txt` | Upstream's notices plus the licenses of what the port adds, among them the registry crates the `treesitter` crate links, read from `cargo metadata` (`port/tools/package/app-files.ts::crateNotices`). |
| `bin/code` (macOS), `bin/<applicationName>` (Linux) | Upstream's `code.sh` with the port's names. |
| Info.plist, icons | The reference build's Info.plist for the document types, upstream's `resources/darwin` for their icons, `port/AppIcon.icon` compiled by `actool` for the app's. |

The binary finds the app folder by its position: `app/src/product.rs::BUNDLED_APP` is the path from the bundle, and `app/src/product.rs::is_bundled` tells a package from a checkout run. `exthost/src/lib.rs::Runtime` takes the `bun` beside the executable before one on `PATH`.

The packaged TypeScript extension starts tsrs over stdio. `port/tools/tsrs/package.ts::copyTsrs` checks the platform archive against its pinned SHA-512 even on a cache hit. Keep the executable beside its standard library declarations and ship its license. Its editor features are Microsoft's TypeScript 7 VS Code client: `port/tools/tsrs/package.ts::bundleClient` fetches `packages/vscode-typescript/src` of microsoft/TypeScript at `typescriptCommit` into `native/target/tsrs/typescript` (Git checks the content by the commit hash; a clean checkout of that commit is reused), bundles it with `port/tools/tsrs/client.ts` into `out/tsrs-client.js`, and fails when the bundle imports a package that is not shipped. Packaging therefore needs Git and, the first time, the network. Update together: the tsrs version, all six npm integrity values, `typescriptCommit` (the TypeScript commit that tsrs release is ported from) and `typescriptVersion` in `port/tools/tsrs/tsrs.js`. The original TypeScript SDK remains available for plugins and commands using the tsserver protocol. Set `js/ts.experimental.useTsrs` to false and reload the window to use it throughout. The extension also gets a `dist/extension.js` that loads `out/extension.js`: vue.volar finds the extension by resolving that path (`port/tools/package/app-files.ts::writeDistEntry`, rscode#422).

**Invariant:** a new file the app reads at run time is added to `copyAppFiles`. A checkout normally reads it from `upstream/`. On Windows, `app/src/webview.rs::pre_dir` reads the webview host page from `out-exthost/build`, where `port/tools/build/build-exthost` applies the keyboard paste patch. `port/tools/package/app-files.ts::copyAppFiles` must package that same page on Windows. `port/tools/checks/app-smoke` starts the package from outside the checkout to catch missing files.

**Invariant:** every native binary in a package has the package's arch. `port/tools/macos/package-app` rebuilds a `.node` of another arch with `node-gyp` and then fails on any Mach-O that `lipo -archs` reports as another arch; `port/tools/linux/package-linux` does the same for ELF files. There are no universal builds.

**Trap:** `port/tools/macos/package-app` fails when `out-exthost` is older than `port/tools/build/build-exthost`, `port/product.json` or a `port/patches/src-*.patch`. It compares with the port's inputs only, so after a change in `upstream/` run `port/tools/build/build-exthost` yourself.

## Signing and notarization

All of it is in `port/tools/macos/package-app`, in this order. The order is the contract: each step seals what the earlier ones wrote.

1. Sign every Mach-O in the app folder (native modules, ripgrep), with the hardened runtime and no entitlements.
2. Sign `bun` with the entitlements `allow-jit`, `allow-unsigned-executable-memory` and `disable-library-validation`: JavaScriptCore needs the first two, and bun loads native modules signed by others.
3. Sign the bundle, with the same entitlements.
4. With `NOTARIZE=1`: zip, `notarytool submit --wait`, `stapler staple`.
5. `codesign --verify --deep --strict`. Only when it passes: make the update zip and write the feed entries. The zip is made with `ditto --norsrc --noextattr`: without them it holds `._` files, other unzippers write them into the bundle, and the seal breaks ("RSCode is damaged"). The script fails when the zip holds one.
6. `spctl -a`, as the exit code. Where Gatekeeper assessments are disabled it accepts any bundle, so the script reports "not assessed" and exits 3 instead of a pass. An ad-hoc build ends before this step: Gatekeeper refuses every ad-hoc signature.

What it needs, by name. No private key and no password is in the repository; `port/notes.md`, "Signing", names the identity and its Team ID:

| Name | What it is |
|---|---|
| `IDENTITY` | Environment variable: the name of a Developer ID Application identity. Its private key is in the login keychain of the build machine. Unset means ad-hoc signing. |
| `vsrustium-notary` | A `notarytool` keychain profile on the build machine, stored once with `xcrun notarytool store-credentials`. It holds the Apple ID, the team and an app-specific password. |
| `FOREIGN_IDENTITY` | Environment variable of `port/tools/release/update-check` only: a second signing identity, for the update that must be refused. |

`.github/workflows/release.yml` calls `.github/workflows/macos.yml` for each release, and a manual run publishes nothing (select `prerelease` for Insiders). The repository variable `SIGN_MACOS` decides what it makes:

- Unset, the state today: each `build` job makes an ad-hoc signed app and uploads its ZIP and DMG as `darwin-arm64` and `darwin-x64`. macOS blocks the first start of a downloaded copy until the user allows it in System Settings, Privacy & Security. The package has an empty `updateUrl` and no feed, because an ad-hoc signed app cannot apply an update. Whoever installs one installs the first signed release by hand.
- `true`: the workflow runs on `main` only. Review the commit before approving `macos-signing`. The two builds stage the apps without credentials. A fresh runner uses `port/tools/macos/macos-sign` to import one Developer ID Application identity into a temporary keychain, sign both bundles and submit them to Apple. The `darwin-arm64` and `darwin-x64` artifacts contain the signed update ZIPs and their feeds. The disk image jobs package the signed apps for manual installation and upload `darwin-arm64-dmg` and `darwin-x64-dmg`. The release workflow publishes all of it. Set the variable after the environment and its secrets exist.

A Developer ID Application certificate needs a paid Apple Developer Program membership; an individual one is enough. The free account's Apple Development certificate can be neither notarized nor used here. Create the `macos-signing` environment in the repository settings with at least one required reviewer and only `main` allowed to deploy before you add the secrets.

To provision or rotate the environment, export the Developer ID Application certificate with its private key from Keychain Access as a password-protected PKCS#12 file outside the checkout. Run `port/tools/macos/macos-signing-secrets /path/to/DeveloperID.p12` from an interactive terminal with GitHub CLI access to the repository. It prompts for the export password, Apple Account email and an app-specific password, reads the team from the certificate and replaces the environment secrets `MACOS_CERTIFICATE_P12_BASE64`, `MACOS_CERTIFICATE_PASSWORD`, `APPLE_TEAM_ID`, `APPLE_ID` and `APPLE_APP_SPECIFIC_PASSWORD`. Use the same team as the installed app so existing releases can update.

### Microsoft Store

Reserve RSCode as an MSIX app in Partner Center. From Product identity copy `Package/Identity/Name`, `Package/Identity/Publisher` and `Package/Properties/PublisherDisplayName` into GitHub Actions repository variables `STORE_IDENTITY_NAME`, `STORE_PUBLISHER` and `STORE_PUBLISHER_DISPLAY_NAME`. These fields go into the public manifest. Set the name last to enable packaging on stable releases.

Run Microsoft Store on `main` to package the latest stable release. The workflow verifies the portable archives against the release digests and creates `store-x64` and `store-arm64`. Extract the two MSIX files from the combined `RSCode-Microsoft-Store` artifact and submit both in one Partner Center submission. Microsoft signs them. The editor runs desktop processes for terminals, language servers and extensions, which is why the manifest requests `runFullTrust`. Check the packaged app, terminal, extension host and opening a folder from the command line on Windows before publishing. Manual runs only package the release.

After the first Store publication, optionally enable submission on stable releases. Associate an Entra application with Partner Center and grant it permission to manage submissions for this product. Configure a GitHub Actions federated credential with the repository's `microsoft-store` environment as its subject and audience `api://AzureADTokenExchange`. Restrict this environment to release tags and require a release reviewer. Set its variables `STORE_PRODUCT_ID` (Store ID), `STORE_CLIENT_ID` and `STORE_TENANT_ID`. No client secret is needed.

Set the repository variable `STORE_AUTO_SUBMIT=true` last. Before approving the job, check the tag, workflow and both packages. Approval authorizes immediate publication after certification. The workflow rechecks the latest release, refuses a pending submission and updates both architectures together. If submission fails after creating a draft, inspect its state before retrying. Manage API-created drafts through the [Store submission API](https://learn.microsoft.com/windows/uwp/monetize/manage-app-submissions). Remove the variable to return to manual upload.

### Windows releases

`.github/workflows/release.yml` calls `.github/workflows/windows.yml` for each release, and a manual run publishes nothing (select `prerelease` for Insiders). It builds x64 only. The repository variable `SIGN_WINDOWS` decides whether the packages are signed. Unset, the state today, they are not, and SmartScreen warns whoever starts a downloaded setup. The user setup still updates itself: `app/src/update/install.rs` checks the download's SHA-256 against the feed and no signature.

With `SIGN_WINDOWS` set to `true` the workflow runs on `main` only and the `sign` job signs with a Certum certificate. The certificate fingerprint in `port/tools/windows/sign.ps1` is still RSCode's: replace it with Wanda's before setting the variable.

Review the commit before approving the `windows-signing` environment. Only the two signing steps read its `CERTUM_EMAIL` and `CERTUM_OTP` secrets. Rotate any exposed TOTP seed with Certum before approving. The `sign` job uses the pinned ssign archive, checks the timestamp and Authenticode trust, and matches the SHA-256 certificate fingerprint in `port/tools/windows/sign.ps1`. Update the fingerprint when renewing the certificate. Publish only the final `win32-x64` artifact from a successful signing job. The one-day `unsigned-win32-x64` artifact is an intermediate input.

The x64 artifact contains both the current-user and all-users installers, signed as one batch. Verify both signatures before uploading them and omit the SystemSetup row if the signed asset is not published. To update a system installation, download the newer SystemSetup and run it as an administrator; the in-place user updater is unchanged. ARM64 SystemSetup has no signing lane.

The Microsoft Store workflow requires archives for both architectures and RSCode's four-part version, so it does not work for Wanda yet.

**Trap:** the login keychain stays locked in an ssh session, so codesign with a Developer ID fails there with `errSecInternalComponent`. `inGuiSession` in `port/tools/macos/package-app` writes the commands to a `.command` file that Terminal opens in the GUI session and waits for its exit code. A build machine with no user logged in at the screen cannot sign with a Developer ID.

**Trap:** an ad-hoc signed app can be packaged and started, but it can never update: `app/src/update/install.rs::verify_signature` refuses when the installed bundle has no Team ID. A test of the update path needs a Developer ID.

## Update check and apply

There is one `app/src/update.rs::UpdateService` per app, created with the first window by `app/src/update.rs::service`; upstream's lives in the main process. Windows subscribe to its `State` events. The decisions are upstream's (`abstractUpdateService.ts`, `updateService.darwin.ts`); the release channel is a port addition.

The service is `Disabled` unless the app runs from a package and its `product.json` has `updateUrl`, `commit` and `date`. Only the packaging scripts write `commit` and `date`, so a checkout run never checks.

What must pass before the installed app is replaced, in order:

1. The bundle and its parent folder are writable and the app is not translocated (`app/src/update/install.rs::check_writable`), before the feed is read.
2. The feed entry is newer than the running build and has a SHA-256 hash, and its URL is https, or http on a loopback host (`app/src/update.rs::parse_feed`).
3. The downloaded zip has that hash, and holds exactly one `.app` (`app/src/update/install.rs::verify_download`).
4. The bundle's signature is valid and satisfies the installed bundle's designated requirement, with the same identifier and Team ID (`verify_signature`).
5. After the app quit, the helper checks 4 again on the staged bundle, then swaps (`app/src/update/install.rs::apply_update`).

**Invariant:** trust comes from the installed app's own signature, not from the feed. The feed and the hash in it are served from the same place as the zip, so the hash proves only that the download is whole. Step 4 is what stops a foreign build, and it must stay a check against the installed bundle.

**Invariant:** the helper verifies again because the staged bundle waits in a cache folder the user can write, for as long as the app keeps running. Do not pass the result of step 4 to the helper instead.

**Invariant:** a failed update leaves the installed app as it was. `app/src/update/install.rs::replace` moves the installed bundle aside first, and on any failure after that moves it back. A helper started with `--relaunch` asks LaunchServices to open a new instance of the installed bundle after either a successful swap or a rollback. It waits for the launch request to succeed before logging the restart.

The helper is the app's own executable: `app/src/main.rs` hands `app/src/update/install.rs::APPLY_UPDATE` to `apply_update` before it starts anything else. `spawn_helper` puts it in its own process group so it outlives the app. It starts on app quit, from `Ready` (a plain Quit, no relaunch) and from `Restarting` (Restart to Update). Its log is `ShipIt_stderr.log` in `app/src/update/install.rs::shipit_dir`.

**Trap:** the staging folder is removed at startup and when a check or a download fails. A `Ready` update that was not installed on quit is downloaded again.

**Trap:** the feed's platform is `exthost/src/stores/mod.rs::CURRENT_TARGET_PLATFORM`, fixed at compile time: an x64 build under Rosetta stays on the x64 feed. Linux and Windows have no apply path. A found update waits in `AvailableForDownload`, and Download opens `downloadUrl` (the latest release's page) in the browser, else the archive's link (`updateService.linux.ts`). `spawn_helper` on Windows only fails. No feed names the AppImage, the `.deb` or the `.rpm`.

## Flatpak and Snap previews

After `port/tools/linux/package-linux`, run `port/tools/linux/store-packages native/target/Wanda-linux-x64` on x64 or replace `x64` with `arm64` on arm64. Install `snapd` and `flatpak` on the builder. The script stages one private copy, removes `updateUrl` from its product metadata and writes `.snap` and `.flatpak` beside the archive. Insiders uses the Flatpak beta branch and Snap grade devel. The archive keeps its feed.

Only install local files from a trusted build. Neither package has a store listing or automatic updates yet. To upgrade, install the newer file. The Snap has classic access, and the Flatpak can read and write host projects and request host commands.

- Flatpak uses GNOME SDK 50 for WebKitGTK 4.1 and development tools. Install with `flatpak install --user ./Wanda-<version>-linux-x64.flatpak`, then run `flatpak run io.github.katungi.wanda`. Run `flatpak-spawn --host bash` in the integrated terminal for the host shell.
- Snap uses the same host libraries as the Linux archive. Install with `sudo snap install --classic --dangerous ./Wanda-<version>-linux-x64.snap`, then run `snap run wanda`. The local file lacks a store signature, which is why snapd requires `--dangerous`.

For store distribution, register the Snap name and obtain classic approval before uploading. Flathub needs its own reviewed manifest with pinned release sources for both architectures and AppStream metadata. The Linux workflow publishes neither package to a store.

## What a release needs

`port/product.json` `version` is Wanda's version, a semantic version of its own; `port/notes.md`, "Wanda versions and releases", has the reasons. [release-please](https://github.com/googleapis/release-please) writes it, so nobody edits it by hand.

1. Commits on `main` follow [Conventional Commits](https://www.conventionalcommits.org). `fix:` raises the patch number and `feat:` the minor one. A breaking change (`feat!:`) raises the minor one before 1.0.0 and the major one after. `chore:`, `ci:`, `docs:` and commits without a prefix release nothing.
2. `.github/workflows/release.yml` keeps one release pull request open with the next version in `port/product.json` and the entries in `CHANGELOG.md`. Its rules are in `release-please-config.json`, and the last released version is in `.release-please-manifest.json`.
3. Merging that pull request tags the commit and creates a draft release. The same run builds the macOS, Linux and Windows packages. With `SIGN_MACOS` or `SIGN_WINDOWS` set it waits for the approval of `macos-signing` or `windows-signing`.
4. Once every platform is built, the run checks that each package is there, uploads them and their feed entries to the draft and publishes it as the latest release: macOS ZIP and DMG, Linux `.tar.gz`, AppImage with its `.zsync`, `.deb`, `.rpm` and `.pacman`, and the Windows ZIP and both setups. One failed platform publishes nothing. Then it replaces the entries on the `pre-release` release, which the pre-release channel reads.

When a job fails, re-run the failed jobs of that run: the draft stays unpublished and installed apps see nothing. A new push does not resume it, because the release already exists.

The repository setting "Allow GitHub Actions to create and approve pull requests" must be on, or step 2 fails. GitHub starts no workflow for a pull request that `GITHUB_TOKEN` opened, so CI does not run on the release pull request by itself.

What must be true of a package built by hand:

- One run of `port/tools/macos/package-app` per arch, with `IDENTITY` and `NOTARIZE=1`, on a machine with a GUI session. `PRERELEASE=1` makes an Insiders build; `TAG` must be the tag the files are uploaded to, because the feed entry's URL names it.
- A stable release writes both feed entries, a pre-release only the pre-release one (`port/tools/package/app-files.ts::writeFeedEntries`). Both channels read fixed URLs, so an entry uploaded to the wrong release is an update nobody sees.
- `.github/workflows/linux.yml` also builds the Snap and Flatpak previews, as the artifacts `preview-x64` and `preview-arm64`. No release publishes them.

### Release notes

A Wanda release takes its notes from `CHANGELOG.md`. The rest of this section is RSCode's process for notes written by hand.

Use [1.151.0.3](https://github.com/rokartur/rscode/releases/tag/v1.151.0.3) as the example. Copy [the release template](../.github/RELEASE_TEMPLATE.md) to a local draft.

1. Choose the previous published release for the channel. Skip unpublished candidates. For example, 1.151.0.3 follows 1.151.0.1 even though the 1.151.0.2 tag exists.
2. Lead with the biggest change for someone upgrading. Put changes to signing, security or required upgrade steps above the highlights. Confirm signing and notarization against the actual builds. For Windows distinguish the installer and the executable inside the ZIP, explain how to verify them and link to the verification guide.
3. Group the full changelog by platform and topic. Explain what changed for users. Account for every PR and direct commit in `git log --reverse --oneline <previous>..<current>`, including packaging, documentation and tooling. Group related commits under their PR and link standalone commits directly. Include the comparison link as well as the full text.
4. Match the download table to the uploaded assets, including portable builds. Remove missing packages and empty sections. Copy each download's filename and SHA-256 digest from the release assets into the expandable table. Check the rendered links, hashes and changelog coverage before publishing.

Fill in the prose, the versions of Zed, Winc and Wu, and the test conditions. Enter the ten rows of medians from `port/tools/perf/bench` for the packaged build using the default 90-second measurement window. Keep raw samples in `port/results/project/benchmark.md`. Leave `{{channel}}`, `{{version}}`, `{{upstream}}`, `{{previous}}`, `{{compare}}`, `{{assets}}`, `{{release}}` and `{{chart}}` for `port/tools/release/release-notes.ts` (`render`).

Run the generator from the repository root with the new and previous tags in that order. Use the actual tags, including any `-insider` suffix. Write the output to a different file from the draft.

```sh
bun port/tools/release/release-notes.ts draft.md v1.151.0.3 v1.151.0.1 > notes.md
```

Review the generated Markdown and [versioned SVG](../port/results/releases/v1.151.0.1.svg). Merge `port/results/releases/<tag>.svg` into `main` before publishing so the absolute image URL works on GitHub and in the editor. Keep earlier charts intact. Paste `notes.md` into the release draft or supply it with `--notes-file` when creating the release. GitHub does not apply the template automatically.

## Check a change

- `port/tools/linux/test-appimage <image>` checks the first window without arguments after resizing it on an 800×600 X11 desktop, then runs the editor and webview messaging tests in an offline Ubuntu 22.04 container without WebKitGTK. Run it on the target architecture.
- `port/tools/build/linux-build 'bun test port/tools/linux/appimage.test.ts'` builds small stable and Insiders images with the pinned runtime from GitHub. It reads the embedded update information, extracts the desktop entry without FUSE and checks the zsync filename, URL and checksum.
- `port/tools/checks/cargo-test -p app update::` runs the feed, state and install tests; `a_failed_move_in_puts_the_installed_app_back` is the one for the swap.
- `port/tools/infra/studio 'port/tools/macos/package-app'` makes an ad-hoc signed package. Its exit code is `codesign --verify`'s.
- `port/tools/infra/studio --lane 'port/tools/checks/app-smoke'` starts that package from outside the checkout.
- `port/tools/release/update-check` is the end to end check: it packages an old build, a new one, a pre-release and a foreign-signed one, serves them with `port/tools/release/update-feed`, and runs each update and each refusal. Its header has the two commands; it needs `IDENTITY` and `FOREIGN_IDENTITY`.
- `bun test port/tools/linux/store-packages.test.ts` checks both channels on Linux with snapd, squashfs-tools, flatpak and ostree. In containers without user namespaces, `FLATPAK_UNSANDBOXED_ICON_CHECK=1` runs the icon validator directly for the repository icon.
- `bun test port/tools/linux/pacman.test.ts` after a change to `port/tools/linux/pacman` or `port/tools/linux/system-files.ts` (it checks `.PKGINFO`, layout, permissions and, when `pacman` is installed, `pacman -Qpi` and `pacman -Qpl`).
- `bun test port/tools/linux/rpm.test.ts` after a change to `port/tools/linux/rpm`, `port/tools/linux/system-files.ts` or `port/tools/linux/code.spec.template` (it skips where `rpmbuild` is missing, macOS); then install the package with `dnf install` on a clean Fedora (`port/notes.md` milestone 23, "RPM package").
- `bun test port/tools/linux/deb.test.ts` after a change to `port/tools/linux/deb` or its templates (it skips where `dpkg-deb` is missing, macOS); then install the package on a clean Ubuntu 24.04 and Debian 13 and run `port/tools/linux/smoke` with `APP=/usr/share/wanda/wanda` (`port/notes.md` milestone 23, "Debian package").
- `bun test port/tools/package/app-files.test.ts` after a change to the version format, and a manual run of the platform's workflow after a change to its jobs.
- `port/tools/ci/check-licenses` after a new crate, `port/tools/privacy/telemetry-source-check` after a change to what ships.

## Installer artwork and repository preview

- On the Studio with uv installed, run `port/tools/infra/studio 'DMG=1 port/tools/macos/package-app'` with the usual signing options to add a disk image next to the update zip. The app inside retains its signature and any stapled ticket. The disk image itself is unsigned. The feed continues to point to the zip.
- For a layout check with an existing bundle, run `port/tools/infra/studio 'uvx --from dmgbuild==1.6.7 dmgbuild -s port/tools/macos/dmg.py -D app=native/target/RSCode.app RSCode native/target/RSCode.dmg'`. Keep the 817 × 522 background and its 1634 × 1044 Retina counterpart aligned with `port/tools/macos/dmg.py` `icon_locations`.
- Windows setup reads `port/assets/wizard.bmp` and `port/assets/wizard-small.bmp` through `port/tools/windows/code.iss` `WizardImageFile` and `WizardSmallImageFile`. Check the welcome, license and finish pages in an interactive install.
- Upload `port/assets/social-preview.png` in the repository's Settings → General → Social preview. GitHub stores this separately from the README.
