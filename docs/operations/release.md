# Fangde AI Desktop Release

各版本的人工验收清单见 [`releases/`](./releases/)。通用构建、发布和回滚流程以本文为准。

`.github/workflows/fd-desktop-release.yml` builds one immutable internal release bundle for:

- macOS arm64 and Intel x64: a DMG and updater ZIP for each architecture
- Windows x64: NSIS installer and blockmap

The workflow runs on native macOS and Windows runners, preserves `latest-mac.yml` and `latest.yml`,
and writes `SHA256SUMS`. The native runners also install the matching pinned Feishu CLI binary;
the 27 official `lark-*` Skills are bundled from the repository resources. The DingTalk `dws`
binary comes from the pinned `dingtalk-workspace-cli` devDependency: `scripts/stage-dingtalk-cli.ts`
checks the target platform's archive against the package's `checksums.txt`, unpacks it into
`resources/connectors/dingtalk/bin`, and the build runs `dws --version` on it. The package's own
postinstall is disabled in `pnpm-workspace.yaml`. The 16 official `dingtalk-*` Skills are bundled
from the repository resources (see `apps/desktop/resources/connectors/dingtalk/SOURCE.md`).
Employee machines do not need Node.js, npm, or WorkBuddy.

Each Mac runner verifies its DMG and ZIP app identifiers, version, native executable architecture,
and code seal before upload. The bundle combines both Mac architectures in `latest-mac.yml`;
the updater selects the matching ZIP. The Intel build uses `macos-15-intel` and bundles x64 native
dependencies, including the Codex runtime. Keep the per-architecture manifests separate until the
bundle job merges them, so one runner cannot overwrite the other runner's update metadata.

The company-internal channel uses ad-hoc sealing on macOS and remains unsigned on Windows.
Employees may see Gatekeeper or SmartScreen prompts on first install. Subsequent macOS updates use
the existing electron-updater manifest download and SHA-512 verification, then a bundled internal
installer validates bundle ID, version, architecture, and the code seal before replacement. It
keeps the old bundle until the new version starts and rolls back if replacement validation fails.
An administrator prompt is used only when the installed app directory is not writable.

This internal macOS installer is a temporary distribution adapter. Remove it only after Developer
ID signing and notarization have passed two consecutive production upgrades through the native
electron-updater install path. Until then, retain the DMG as a failure/cancellation fallback.

Each artifact bundles the pinned native Codex App Server runtime for its platform. Employee machines
do not need a global Codex installation or a PATH entry. The build verifies the staged runtime and
then executes `codex --version` again from the final unpacked Electron application before accepting
the release artifact.

## Build And Publish

1. Merge verified source to `main`.
2. Read the active version from the public stable manifest and choose a strictly higher stable
   version. Never infer it from README text or a previous release record.
3. Dispatch `FD Desktop Internal Release` from `main` with that version.
4. Download the completed `fd-desktop-release-<version>` workflow artifact.
5. Run the Gateway publisher from the FD Gateway repository:

```bash
latest=https://ai-api.fdsure.com/downloads/desktop/latest/latest.json
curl --proto '=https' --tlsv1.2 -fsS "$latest" | jq -r .latestVersion

repo=hezhaoqian1/t3code
version=<next-stable-version>
previous_run_id=$(gh run list --repo "$repo" --workflow fd-desktop-release.yml --branch main \
  --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId // 0')
gh workflow run fd-desktop-release.yml --repo "$repo" --ref main -f version="$version"

run_id=
for attempt in $(seq 1 30); do
  candidate=$(gh run list --repo "$repo" --workflow fd-desktop-release.yml --branch main \
    --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId // empty')
  if [ -n "$candidate" ] && [ "$candidate" != "$previous_run_id" ]; then
    run_id=$candidate
    break
  fi
  sleep 2
done
test -n "$run_id"
gh run watch "$run_id" --repo "$repo" --exit-status

bundle_dir=$(mktemp -d "${TMPDIR:-/tmp}/fd-desktop-$version.XXXXXX")
gh run download "$run_id" --repo "$repo" --name "fd-desktop-release-$version" \
  --dir "$bundle_dir"
```

Serialize release dispatches so the newly observed run ID cannot belong to another operator. After
the artifact download succeeds, change to the FD Gateway repository and run its publisher:

```bash
FD_DESKTOP_RELEASE_MODE=internal-unsigned scripts/publish-desktop-release.sh verify \
  "$version" "$bundle_dir"
FD_DESKTOP_RELEASE_MODE=internal-unsigned scripts/publish-desktop-release.sh publish \
  "$version" "$bundle_dir"
```

The Gateway publisher verifies manifests, byte sizes, hashes, app identifiers, architectures,
manifest byte sizes and hashes before atomically switching the public
`latest` link. It creates `latest.json` and stable legacy aliases used by the official download page.

Do not replace the publisher with `scp`. The publisher already uploads the four large artifacts in
16 MiB chunks, retries each chunk up to four times, transfers at most four files concurrently, and
reuses verified chunks after an interruption. Small manifests and checksums are uploaded in a
separate batch. The server assembles each file to a temporary path, verifies its complete SHA-256,
freezes `releases/<version>`, verifies immutable public URLs, and only then atomically switches
`latest`; a failed stable smoke check restores `previous`.

Use the dedicated `fddeploy` account and SSH key or agent in normal operation. If an emergency
credential helper is required, pass it through `FD_DESKTOP_RELEASE_SSH_COMMAND` without writing a
password into Git, a script, a command argument, or this document. Re-running the same publish
command resumes the deterministic incoming bundle; an `another publisher` error means a release
session already owns that bundle and must be allowed to finish.

## Upstream API Verification

Before changing the connector lifecycle, verify the implementation against the upstream contracts
instead of inferring API behavior from existing code:

- React context providers and Effect cleanup:
  [`createContext`](https://react.dev/reference/react/createContext) and
  [`useEffect`](https://react.dev/reference/react/useEffect)
- Electron renderer IPC listener wrapping and removal:
  [`ipcRenderer`](https://www.electronjs.org/docs/latest/api/ipc-renderer)
- Feishu CLI commands and flags: the pinned `@larksuite/cli` README plus the exact binary help

Run the bundled CLI help from the repository version used by the release:

```bash
apps/desktop/node_modules/@larksuite/cli/bin/lark-cli --version
apps/desktop/node_modules/@larksuite/cli/bin/lark-cli config show --help
apps/desktop/node_modules/@larksuite/cli/bin/lark-cli auth status --help
apps/desktop/node_modules/@larksuite/cli/bin/lark-cli auth login --help
apps/desktop/node_modules/@larksuite/cli/bin/lark-cli auth logout --help
```

For `0.2.11`, the pinned binary is `1.0.86`. Its official help confirms `config show`,
`auth status --json --verify`, `auth login --recommend --no-wait --json`,
`auth login --device-code`, and `auth logout --json`.

DingTalk CLI commands and flags: the pinned `dingtalk-workspace-cli` README plus the staged binary
(`node scripts/stage-dingtalk-cli.ts` puts it in `apps/desktop/.connectors/dingtalk/bin`):

```bash
apps/desktop/.connectors/dingtalk/bin/dws version --format json
apps/desktop/.connectors/dingtalk/bin/dws auth status --help
apps/desktop/.connectors/dingtalk/bin/dws auth login --help
apps/desktop/.connectors/dingtalk/bin/dws auth logout --help
```

The connector runs `version --format json`, `auth status --format json`, `auth login --no-browser`
(it opens the printed URL itself) and `auth logout`, with `DWS_CONFIG_DIR` pointing at FD's private
connector folder. The desktop and the Agent also set `DWS_KEYCHAIN_DIR=<config>/keychain` and
`DWS_NO_UPDATE_CHECK=1`. dws keeps logins in a machine-wide keychain (DPAPI values under
`HKCU\Software\DwsCli\keychain\dws-cli`, the macOS Keychain) and every config dir falls back to its
default account; `DWS_KEYCHAIN_DIR` is dws's credential-root switch (`StorageDirEnv` in
`internal/keychain`), which moves FD's login to its own namespace (`...\dws-cli\dir-<digest>` on
Windows). Without it, 断开 would sign out every dws login on the machine. The first `dws` run unpacks
a runtime library (`.dws-runtime-manifest.json`, `skt.bin`, a .dll/.dylib) next to the binary, or in
the user cache when that folder is not writable. So the build prunes its own copy after
`dws --version` (the installer ships only the binary), and the desktop never runs the bundled
binary in place: it copies it to `<state>/connectors/dingtalk/bin` (re-copied when its SHA-256
changes after an update; the copy drops extended attributes such as macOS quarantine) and runs it,
and puts it on the Agent's PATH, from there. Nothing writes into the signed app bundle.

`dws` 1.0.72 marks `oa approval approve`, `reject` and `redirect-task` as needing no confirmation, so FD adds its own confirmation rule to the agent while DingTalk is enabled
(`apps/server/src/fd-codex/FdConnectorInstructions.ts`). Re-check `dws schema` when bumping.

## Acceptance

After activation, verify `latest.json`, `latest-mac.yml`, `latest.yml`, both download buttons,
an in-app update from the previous macOS version on a real Apple Silicon Mac, rollback against an
invalid candidate, and application update check, download, visible installation, and restart on a
Windows x64 machine. Also verify that the bundled Codex App Server
answers a real task without a system-wide Codex install, and that Windows retains both desktop and
Start menu shortcuts. Keep the prior release until this check is complete; then remove the retired
release and confirm no old alias or backup remains.
