#!/bin/sh
# Build the native core and place the addon where the TS bridge loads it.
# Ruling (IMPLEMENTATION_LOG): built with plain cargo instead of
# @napi-rs/cli so no package.json/lockfile changes are needed; the cdylib
# produced by the napi crate is a valid Node addon once named *.node.
set -e
cd "$(dirname "$0")"
. "$HOME/.cargo/env"
# R-5 ruling (Phase 6 log): build for the CPU that runs the addon.
# With the generic x86-64 target the aes/sha2 crates fall back to
# software backends; target-cpu=native enables AES-NI/SHA-NI, which is
# what the design's §10.5 hardware-crypto gate assumes. This script is
# the LOCAL build path (developer machines and the postinstall cargo
# fallback), where non-portability costs nothing: target-cpu=native is
# safe here precisely because the binary is built on the machine that
# runs it. The shipped prebuilds under native/prebuilds/ are a separate
# build and must NEVER copy this: they use the plain x86-64-v2 baseline
# with NO static target features. Static +aes/+sha disables the
# crates' runtime CPU detection (it compiles to constant-true) and the
# binary then SIGILLs on CPUs without SHA-NI/AES-NI (Phase 13 defect,
# see IMPLEMENTATION_LOG.md); the prebuild instead lets the crates
# detect hardware support at runtime.
RUSTFLAGS="-C target-cpu=native" cargo build --release
case "$(uname -s)" in
  Darwin) cp target/release/libbaileys_native.dylib index.node ;;
  MINGW*|MSYS*) cp target/release/baileys_native.dll index.node ;;
  *) cp target/release/libbaileys_native.so index.node ;;
esac
echo "built native/index.node"
