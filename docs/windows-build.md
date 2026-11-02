# Windows build and installation, 2026-11-02

This records the first native Windows build of the fork and the fixes it needed. It complements the generic recipe in [DEVELOPMENT.md](../DEVELOPMENT.md#windows); read that first. Everything below was actually run on the host in the table, unless marked otherwise.

## Built and installed candidate

| Item | Value |
|---|---|
| Source | `dev` at `6715410d3c8f8ec184b371df3de5313408630c7c` |
| Zen / Gecko | `1.24b` / Firefox `159.0` |
| Host | Windows 11 Pro 10.0.26200, x86_64, 16 threads, 63 GB RAM |
| Checkout | `E:\src\zen` on an NVMe SSD |
| Repository tools | Node 22.23.4 (official zip, SHA-256 verified), Python 3.11.18 (uv-managed), Rust 1.95.0 (rustup) |
| Shell | MozillaBuild 4.2.1 |
| Engine toolchain from `mach bootstrap` | clang/lld-link, MSVC 14.51.36231 libraries, Windows SDK 10.0.28000.0, sccache, NSIS |
| Installed package | `dist/zen-1.24b.en-US.win64.installer.exe` (103 MB), silent install to `C:\Program Files\Zen Browser` |
| Installed identity | `application.ini`: `SourceRepository=https://github.com/ozio/zen`, `SourceStamp=6715410d3...`, `BuildID=20261102143658` |

Runtime check: the installed `zen.exe` was launched with a fresh temporary profile, opened its window and closed normally. The personal profile, extensions, Enpass, sessions and the compatibility gates from DEVELOPMENT.md were **not** checked. The fork's `install-main` and `dev.py package` artifact flow were not used; the NSIS installer was used instead (see [Install](#install)).

## Prerequisites

Visual Studio is **not** needed. `mach bootstrap` downloads Mozilla's own MSVC library/SDK package and clang into `.zen-local/mozbuild/`. This supersedes the Visual Studio line in DEVELOPMENT.md for current Firefox versions.

1. **Fast disk with room.** Use an NVMe/SSD volume with at least 60 GB free, at a short path without spaces, such as `E:\src\zen`. After one build, the checkout uses about 27 GB: 4.7 GB `.surfer` source archives, 14 GB `.zen-local/mozbuild` toolchains, ~4 GB engine source, 1.1 GB engine `.git`, 6.8 GB object directory. Check the disk type first: `Get-PhysicalDisk` and `Get-Partition -DriveLetter X | Get-Disk`. On a 7200 rpm HDD, indexing the engine ran at about 12 files per second and would have taken many hours.
2. **Defender exclusions**, added by the user from an elevated PowerShell. Build automation must not change security settings itself:
   ```powershell
   Add-MpPreference -ExclusionPath 'E:\src','C:\mozilla-build'
   ```
   `mach bootstrap` also offers its own exclusions through a UAC prompt.
3. **MozillaBuild** from `https://ftp.mozilla.org/pub/mozilla/libraries/win32/MozillaBuildSetup-Latest.exe`. Check that `Get-AuthenticodeSignature` reports Mozilla Corporation, then install silently with `/S` (UAC) to the default `C:\mozilla-build`.
4. **Rust and uv:**
   ```powershell
   winget install --id Rustlang.Rustup -e
   winget install --id astral-sh.uv -e
   rustup toolchain install 1.95.0 --profile minimal --no-self-update
   uv python install 3.11
   ```
   uv lands in `%USERPROFILE%\.local\bin`, which may not be on PATH in already-open shells. The wrapper adds it.
5. **Node 22** in `.zen-local/toolchains/node`. Download `node-v22.*-win-x64.zip` from `https://nodejs.org/dist/latest-v22.x/`, compare it with `SHASUMS256.txt`, and move the inner `node-v22...` directory so that `.zen-local/toolchains/node/node.exe` and `node_modules/npm/bin/npm-cli.js` exist.
6. **Clone with LF line endings.** Git for Windows sets `core.autocrlf=true` in its system config. That turns every checked-in `.patch` into CRLF, and `git apply` then fails with `corrupt patch at line N`. Clone with the override and keep it in the repository config:
   ```sh
   git clone -c core.autocrlf=false -c core.longpaths=true https://github.com/ozio/zen.git E:/src/zen
   ```
   An existing CRLF checkout can be fixed with `git config core.autocrlf false`, then `git rm --cached -r -q .` and `git reset -q --hard`, run only on a tree with no uncommitted work.

## The wrapper

[tools/local/windows/zen.cmd](../tools/local/windows/zen.cmd) starts a non-interactive MozillaBuild shell, the same environment `start-shell.bat` creates, and runs [mozbuild-env.sh](../tools/local/windows/mozbuild-env.sh):

```bat
tools\local\windows\zen.cmd dev doctor --json
tools\local\windows\zen.cmd dev bootstrap
tools\local\windows\zen.cmd dev build --jobs 16
tools\local\windows\zen.cmd mach package
```

`dev ...` runs `tools/local/dev.py` and `mach ...` runs `engine/mach`, both with the uv-managed Python 3.11. Every override is process-scoped, and no global Git, PATH or shell configuration is changed. The script:

- sets `core.autocrlf=false`, `fscache`, `preloadindex`, `safecrlf=false` and `looseCompression=1` through `GIT_CONFIG_*` variables, for speed and correct line endings in the engine repository;
- sets a local Git identity. MozillaBuild's git has its own HOME and no `user.name`, so Surfer's `git commit` of the pristine engine fails with `Author identity unknown`;
- points the host Rust linker at mach's `lld-link.exe` and sets `LIB` to the bootstrapped MSVC/SDK libraries. Without Visual Studio, rustc otherwise finds MSYS2 coreutils `link` when Surfer compiles `tools/ffprefs`, which fails with `link: extra operand ...rcgu.o`. The full Gecko build ran with these variables set and was unaffected;
- in `mach` mode, mirrors the `MOZBUILD_STATE_PATH`, Rust pin and Node path that `dev.py` gives its children.

## First build

```bat
tools\local\windows\zen.cmd dev doctor --json
tools\local\windows\zen.cmd dev bootstrap
```

On a fresh machine, expect the first `bootstrap` to fail at the import step. The lld-link/SDK libraries appear only during its own `mach bootstrap` step, after the wrapper has already chosen its environment. Rerun without repeating the system bootstrap:

```bat
tools\local\windows\zen.cmd dev bootstrap --skip-system-bootstrap
tools\local\windows\zen.cmd dev build --jobs 16
```

If Surfer's download stage is interrupted, it skips unpack/init once `engine/toolkit/moz.build` exists. If it died between `git add` and `git commit`, finish the engine repository by hand instead of re-extracting. Use MozillaBuild's git with the same identity:

```sh
cd engine
git symbolic-ref HEAD refs/heads/159.0      # the Firefox version
git -c commit.gpgsign=false commit -q -m "Firefox 159.0"
git checkout -q -b zen_browser
```

`dev.py` leaves `.zen-local/operation.lock` behind when a run is killed. Remove it only after confirming that the PID inside is no longer running. When reusing a copied `.surfer/engine/`, delete the extracted `firefox-*.source.tar` directory and keep only `.tar.xz`. Otherwise Surfer's `7z x` waits forever on an invisible "overwrite?" prompt.

Measured phase times on the host above, with Defender exclusions and NVMe:

| Phase | Time |
|---|---|
| `npm ci` | 16 s (4 min on the HDD) |
| Unpack `.tar.xz` with 7z, then move into `engine/` | ~2 min |
| Surfer `git add -f .` of the whole Firefox tree | 36 min (zlib-compressed objects; `looseCompression=1` was added afterwards and is untested) |
| `git commit` of the indexed tree | 4 min |
| `mach bootstrap` (toolchain downloads) | ~8 min |
| Zen import (ffprefs, patches, overlays) | ~1 min |
| Full build, `--jobs 16`, sccache | 34 min |
| `mach package` (zip + NSIS installer) | 1.6 min |

The fork's native patches (C++, WebIDL and IDL in `dom/`, `widget/` and `layout/`) make a Mozilla artifact build impossible, so a real libxul compile is needed once. Later rebuilds are incremental. For compatible JS/CSS/XHTML-only changes after a matching full build, `dev build --ui` takes minutes.

## Install

`dev.py package` currently expects a staged `dist/zen` directory that exists only after `mach package`. On Windows, its developer build lives in `dist/bin`, so `dev package` stops with `Expected one built bundle, found 0`. `mach package` builds both the portable zip and the NSIS installer in one step. `mach build installer` is not a valid target.

```bat
tools\local\windows\zen.cmd mach package
```

Outputs are written to `engine\obj-x86_64-pc-windows-msvc\dist\`: `zen-<version>.en-US.win64.zip` and `zen-<version>.en-US.win64.installer.exe`. To install silently from elevated PowerShell:

```powershell
Start-Process E:\src\zen\engine\obj-x86_64-pc-windows-msvc\dist\zen-1.24b.en-US.win64.installer.exe -ArgumentList '/S' -Verb RunAs -Wait
```

This installs to `C:\Program Files\Zen Browser` and registers "Zen Browser (x64 en-US)" under Apps. Verify the commit with `Select-String 'C:\Program Files\Zen Browser\application.ini' -Pattern SourceStamp`. The local mozconfig adds `--disable-updater`, so the official Zen updater cannot replace the fork. Installing a newer local build over an existing one has not been tested yet.

`dev package` additionally seals an immutable artifact in `.zen-local/artifacts/<SHA>/` and requires a clean, committed tree. Run `mach package` first so that `dist/zen` exists, and commit doc/tool edits before packaging.

## Rebuild after pulling

```bat
git -C E:\src\zen pull --ff-only
tools\local\windows\zen.cmd dev bootstrap --skip-system-bootstrap
tools\local\windows\zen.cmd dev build --jobs 16
tools\local\windows\zen.cmd mach package
```

A Firefox version bump in `surfer.json` needs a new engine. Move the old `engine/` aside or delete it, then run a full `dev bootstrap`, which includes the multi-minute `git add`.

## Not yet validated on Windows

- the compatibility gates in DEVELOPMENT.md: personal profile, extensions, Enpass native messaging, session restore, built-in MCP;
- `install-main`/`rollback`, the Playground flow (`run playground`) and the `dev package` artifact;
- Windows ARM64.
