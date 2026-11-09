#!/bin/bash
# Runs tools/local/dev.py ("dev ARGS") or the engine's mach ("mach ARGS") inside
# the MozillaBuild shell, with the Windows fixes from docs/windows-build.md.
# Started by zen.cmd; every override here is process-scoped.
set -e
root="$(cd "$(dirname "$0")/../../.." && pwd)"
home="$(cygpath -u "$USERPROFILE")"
export PATH="$home/.local/bin:$home/.cargo/bin:$PATH"
unset PYTHON

python="$(uv python find --managed-python "$(cat "$root/.python-version")" | tr -d '\r')"
python="$(cygpath -u "$python")"

# The Git for Windows system config sets core.autocrlf=true. That slows down
# indexing the Firefox tree and rewrites checked-in .patch files to CRLF.
export GIT_CONFIG_COUNT=5
export GIT_CONFIG_KEY_0=core.autocrlf GIT_CONFIG_VALUE_0=false
export GIT_CONFIG_KEY_1=core.fscache GIT_CONFIG_VALUE_1=true
export GIT_CONFIG_KEY_2=core.preloadindex GIT_CONFIG_VALUE_2=true
export GIT_CONFIG_KEY_3=core.safecrlf GIT_CONFIG_VALUE_3=false
export GIT_CONFIG_KEY_4=core.looseCompression GIT_CONFIG_VALUE_4=1
# MozillaBuild's git has its own HOME and no identity; Surfer commits the
# pristine engine tree and fails without one.
export GIT_AUTHOR_NAME="Zen local build" GIT_AUTHOR_EMAIL="zen-build@localhost"
export GIT_COMMITTER_NAME="Zen local build" GIT_COMMITTER_EMAIL="zen-build@localhost"

# Without Visual Studio, rustc resolves link.exe to MSYS2 coreutils `link` when
# Surfer compiles tools/ffprefs. Use mach's bootstrapped lld-link and SDK libs.
# They exist only after the first mach bootstrap (see the doc).
mozbuild="$root/.zen-local/mozbuild"
msvc_lib="$(ls -d "$mozbuild"/vs/VC/Tools/MSVC/*/lib/x64 2>/dev/null | tail -1)"
sdk_lib="$(ls -d "$mozbuild"/vs/Windows\ Kits/10/Lib/*/um 2>/dev/null | tail -1)"
if [ -x "$mozbuild/clang/bin/lld-link.exe" ] && [ -n "$msvc_lib" ] && [ -n "$sdk_lib" ]; then
  sdk_lib="${sdk_lib%/um}"
  export CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER="$(cygpath -w "$mozbuild/clang/bin/lld-link.exe")"
  export LIB="$(cygpath -w "$msvc_lib");$(cygpath -w "$sdk_lib/um/x64");$(cygpath -w "$sdk_lib/ucrt/x64")"
fi

mode="$1"
shift || true
case "$mode" in
  dev)
    cd "$root"
    exec "$python" tools/local/dev.py "$@"
    ;;
  mach)
    # Mirror the state/cache locations dev.py passes to its children.
    export MOZBUILD_STATE_PATH="$(cygpath -w "$mozbuild")" MOZ_CRASHREPORTER_DISABLE=1 MOZ_NOSPAM=1
    export RUSTUP_TOOLCHAIN="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$root/rust-toolchain.toml")"
    export PATH="$root/.zen-local/toolchains/node:$(dirname "$python"):$PATH"
    cd "$root/engine"
    exec "$python" ./mach "$@"
    ;;
  *)
    echo "usage: zen.cmd dev|mach ARGS..." >&2
    exit 2
    ;;
esac
