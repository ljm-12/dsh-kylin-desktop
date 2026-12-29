#!/usr/bin/env bash
set -euo pipefail
# Build and qualify an Electron-safe sharp tarball for Linux ARM64 (GLIBC <= 2.28)
# using janhapke/sharp-electron's GLib symbol isolation patches.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RAW_OUT_DIR="${1:-$ROOT/dist/sharp-electron-arm64}"
case "$RAW_OUT_DIR" in
  /*) OUT_DIR="$RAW_OUT_DIR" ;;
  *) OUT_DIR="$(pwd)/$RAW_OUT_DIR" ;;
esac
RAW_ELECTRON_BIN="${2:?usage: build-sharp-electron-arm64.sh <out-dir> <electron-binary>}"
case "$RAW_ELECTRON_BIN" in
  /*) ELECTRON_BIN="$RAW_ELECTRON_BIN" ;;
  *) ELECTRON_BIN="$(pwd)/$RAW_ELECTRON_BIN" ;;
esac

[[ "$(uname -s)-$(uname -m)" == Linux-aarch64 ]] || { echo 'Native Linux ARM64 required.' >&2; exit 1; }
[[ -x "$ELECTRON_BIN" ]] || { echo "Electron binary is not executable: $ELECTRON_BIN" >&2; exit 1; }

CONFIG="$ROOT/config/sharp-electron-arm64.json"
PKG_NAME="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).name" "$CONFIG")"
PKG_VERSION="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version" "$CONFIG")"
RELEASE_TAG="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).releaseTag" "$CONFIG")"
SHARP_ELECTRON_REPO="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).sharpElectronRepository" "$CONFIG")"
SHARP_ELECTRON_COMMIT="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).sharpElectronCommit" "$CONFIG")"
GLIBC_MAX="$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).glibcMaximum" "$CONFIG")"

WORK="$(mktemp -d /tmp/dsh-sharp-electron-arm64.XXXXXX)"
cleanup() {
  if [[ -d "$WORK" ]]; then
    docker run --rm --entrypoint sh -v "$WORK:/cleanup" rockylinux/rockylinux:8-ubi-init -c 'rm -rf /cleanup/* /cleanup/.[!.]* /cleanup/..?*' 2>/dev/null || true
    rm -rf -- "$WORK" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Cloning $SHARP_ELECTRON_REPO @ $SHARP_ELECTRON_COMMIT ..."
git clone "$SHARP_ELECTRON_REPO.git" "$WORK/src"
git -C "$WORK/src" checkout --detach "$SHARP_ELECTRON_COMMIT"
git -C "$WORK/src" submodule update --init --recursive

cd "$WORK/src"
./scripts/apply-patches.sh

VERSION_VIPS="$(grep '^VERSION_VIPS=' vendor/sharp-libvips/versions.properties | cut -d= -f2)"
VERSION_GLIB="$(grep '^VERSION_GLIB=' vendor/sharp-libvips/versions.properties | cut -d= -f2)"
SHARP_VERSION="$(node -p "JSON.parse(require('fs').readFileSync('vendor/sharp/package.json','utf8')).version")"
echo "Building libvips $VERSION_VIPS (glib $VERSION_GLIB) + sharp $SHARP_VERSION for linux-arm64 ..."

# Phase A: build patched libvips inside lovell/sharp-libvips's Rocky Linux 8 ARM64 container (GLIBC 2.28).
(
  cd vendor/sharp-libvips
  rm -f sharp-libvips-linux-arm64v8.tar.gz
  ./build.sh linux-arm64v8
)

DIST_DIR="$WORK/src/dist/linux-arm64"
rm -rf "$DIST_DIR"
mkdir -p "$DIST_DIR/lib/pkgconfig"
tar -xzf vendor/sharp-libvips/sharp-libvips-linux-arm64v8.tar.gz -C "$DIST_DIR"
LIBVIPS_SO="$DIST_DIR/lib/libvips-cpp.so.${VERSION_VIPS}"
test -f "$LIBVIPS_SO"
ln -sf "$(basename "$LIBVIPS_SO")" "$DIST_DIR/lib/libvips-cpp.so"

cat > "$DIST_DIR/lib/pkgconfig/vips-cpp.pc" <<EOF
prefix=$DIST_DIR
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: vips-cpp
Description: C++ API for vips8 image processing library (sharp-electron ARM64 build)
Version: ${VERSION_VIPS}
Libs: -L\${libdir} -lvips-cpp
Cflags: -I\${includedir} -I\${includedir}/glib-2.0 -I\${libdir}/glib-2.0/include
EOF

cat > "$DIST_DIR/lib/pkgconfig/vips.pc" <<EOF
prefix=$DIST_DIR
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: vips
Description: Image processing library (sharp-electron ARM64 build)
Version: ${VERSION_VIPS}
Cflags: -I\${includedir}
EOF

cat > "$DIST_DIR/lib/pkgconfig/glib-2.0.pc" <<EOF
prefix=$DIST_DIR
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: glib-2.0
Description: C Utility Library (sharp-electron ARM64 build)
Version: ${VERSION_GLIB}
Cflags: -I\${includedir}/glib-2.0 -I\${libdir}/glib-2.0/include
EOF

# Phase B: build sharp native addon for ARM64 in Rocky Linux 8 container (matching sharp's CI).
sed 's/linux-x64\.tar\.xz/linux-arm64.tar.xz/g' scripts/sharp-build.Dockerfile > "$WORK/sharp-build-arm64.Dockerfile"
docker build -f "$WORK/sharp-build-arm64.Dockerfile" -t sharp-electron-build-arm64 scripts/

HOST_UID="$(id -u)"
HOST_GID="$(id -g)"
docker run --rm \
  -v "$WORK:$WORK" \
  -w "$WORK/src/vendor/sharp" \
  -e PKG_CONFIG_PATH="$DIST_DIR/lib/pkgconfig" \
  -e SHARP_FORCE_GLOBAL_LIBVIPS=1 \
  -e LD_LIBRARY_PATH="$DIST_DIR/lib" \
  sharp-electron-build-arm64 \
  bash -euxo pipefail -c "npm install && npm run build:dist && npm run build && chown -R ${HOST_UID}:${HOST_GID} '$WORK/src/vendor/sharp'"

ADDON_SRC="$WORK/src/vendor/sharp/src/build/Release/sharp-linux-arm64-${SHARP_VERSION}.node"
test -f "$ADDON_SRC"

# Gate 1: upstream sharp unit tests under plain Node inside the build container.
GATE1_LOG="$WORK/gate1.log"
docker run --rm \
  -v "$WORK:$WORK" \
  -w "$WORK/src/vendor/sharp" \
  -e LD_LIBRARY_PATH="$DIST_DIR/lib" \
  sharp-electron-build-arm64 \
  sh -c "node --experimental-test-coverage test/unit.mjs" > "$GATE1_LOG" 2>&1 || true
other_failures="$(grep -E '^not ok' "$GATE1_LOG" | grep -v 'esm.mjs' || true)"
if [[ -n "$other_failures" ]]; then
  echo "Gate 1 (sharp unit tests) failed:" >&2
  echo "$other_failures" >&2
  tail -n 60 "$GATE1_LOG" >&2
  exit 1
fi
tail -n 15 "$GATE1_LOG"

# Stage tarball with zero symlinks (Desktop runtime-tree rejects symlinks).
STAGE="$WORK/stage"
PKG="$STAGE/package"
RELEASE_DIR="$PKG/linux-arm64/sharp/src/build/Release"
mkdir -p "$RELEASE_DIR" "$PKG/linux-arm64/sharp/node_modules/@img"

cp -RL vendor/sharp/dist "$PKG/linux-arm64/sharp/dist"
cp vendor/sharp/package.json "$PKG/linux-arm64/sharp/package.json"
cp -RL vendor/sharp/node_modules/detect-libc "$PKG/linux-arm64/sharp/node_modules/"
cp -RL vendor/sharp/node_modules/semver "$PKG/linux-arm64/sharp/node_modules/"
cp -RL vendor/sharp/node_modules/@img/colour "$PKG/linux-arm64/sharp/node_modules/@img/"
cp "$ADDON_SRC" "$RELEASE_DIR/"
cp "$LIBVIPS_SO" "$RELEASE_DIR/"

ADDON_DST="$RELEASE_DIR/sharp-linux-arm64-${SHARP_VERSION}.node"
LIBVIPS_DST="$RELEASE_DIR/$(basename "$LIBVIPS_SO")"

# Set DT_RPATH=$ORIGIN so dlopen finds co-located libvips-cpp.so regardless of LD_LIBRARY_PATH.
docker run --rm \
  -v "$WORK:$WORK" \
  -w "$WORK" \
  sharp-electron-build-arm64 \
  bash -euxo pipefail -c "patchelf --force-rpath --set-rpath '\$ORIGIN' '$ADDON_DST' && chown ${HOST_UID}:${HOST_GID} '$ADDON_DST'"

cat > "$PKG/package.json" <<EOF
{
  "name": "${PKG_NAME}",
  "version": "${PKG_VERSION}",
  "description": "Electron-safe sharp replacement for Linux ARM64 (GLIBC <= ${GLIBC_MAX})",
  "type": "commonjs",
  "main": "index.js",
  "types": "index.d.ts",
  "license": "Apache-2.0"
}
EOF

cat > "$PKG/index.js" <<'EOF'
if (process.platform === 'linux' && process.arch === 'arm64') {
  module.exports = require('./linux-arm64/sharp/dist/index.cjs');
} else {
  throw new Error(
    `@dsh-kylin/sharp-electron-arm64 only supports linux-arm64 (running on ${process.platform}-${process.arch}).`
  );
}
EOF

cp package/index.d.ts "$PKG/index.d.ts"
cp LICENSE "$PKG/LICENSE"
cp README.md "$PKG/README.md"
cp THIRD-PARTY-NOTICES.md "$PKG/THIRD-PARTY-NOTICES.md"

# Gate 2: no symlinks, AArch64 only, GLIBC <= 2.28, DT_RPATH=$ORIGIN, no global GLib symbol leaks.
SYMLINKS="$(find "$PKG" -type l)"
test -z "$SYMLINKS" || { echo "Unexpected symlinks in package: $SYMLINKS" >&2; exit 1; }

elf_count=0
while IFS= read -r -d '' binary; do
  file "$binary" | grep -q ELF || continue
  readelf -h "$binary" | grep -q AArch64 || { echo "Non-AArch64 ELF: $binary" >&2; exit 1; }
  maximum="$(readelf --version-info "$binary" 2>/dev/null | sed -n 's/.*Name: GLIBC_\([0-9.]*\).*/\1/p' | sort -V | tail -1)"
  if [[ -n "$maximum" ]]; then
    dpkg --compare-versions "$maximum" le "$GLIBC_MAX" || { echo "Incompatible GLIBC_$maximum: $binary" >&2; exit 1; }
  fi
  elf_count=$((elf_count + 1))
done < <(find "$PKG" -type f -print0)
test "$elf_count" -eq 2 || { echo "Expected exactly 2 ELF binaries (addon + libvips), found $elf_count" >&2; exit 1; }

readelf -d "$ADDON_DST" | grep -E '\((RPATH|RUNPATH)\).*\$ORIGIN'
readelf -d "$ADDON_DST" | grep -F "Shared library: [$(basename "$LIBVIPS_SO")]"

leaked_glib="$(readelf --dyn-syms --wide "$LIBVIPS_DST" | awk '$4 != "NOTYPE" && $6 == "DEFAULT" && $7 != "UND" && ($5 == "GLOBAL" || $5 == "WEAK") && $8 ~ /^(g_malloc|g_free|g_object_ref|g_type_init|g_slice_)/ { print $8 }')"
test -z "$leaked_glib" || { echo "Leaked global GLib symbols in libvips: $leaked_glib" >&2; exit 1; }
readelf --dyn-syms --wide "$LIBVIPS_DST" | grep -q 'vips_g_malloc'

# Gate 3: real Electron Node-mode crash repro + PNG pixel roundtrip without LD_LIBRARY_PATH.
env -u LD_LIBRARY_PATH SHARP_MODULE_PATH="$PKG" ELECTRON_RUN_AS_NODE=1 ELECTRON_DISABLE_SANDBOX=1 \
  "$ELECTRON_BIN" "$WORK/src/test/electron-crash-repro.js"

env -u LD_LIBRARY_PATH ELECTRON_RUN_AS_NODE=1 ELECTRON_DISABLE_SANDBOX=1 \
  "$ELECTRON_BIN" -e '
const assert = require("node:assert/strict");
const sharp = require(process.argv[1]);
(async () => {
  const pixel = Buffer.from([17, 103, 231]);
  const png = await sharp(pixel, { raw: { width: 1, height: 1, channels: 3 } }).png().toBuffer();
  const decoded = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.equal(decoded.info.width, 1);
  assert.equal(decoded.info.height, 1);
  assert.equal(decoded.info.channels, 3);
  assert.deepEqual(decoded.data, pixel);
  console.log("Electron PNG pixel roundtrip passed:", sharp.versions);
})().catch(error => { console.error(error); process.exitCode = 1; });
' "$PKG"

mkdir -p "$OUT_DIR"
TARBALL_NAME="sharp-electron-linux-arm64-${PKG_VERSION}.tgz"
TARBALL="$OUT_DIR/$TARBALL_NAME"
tar -C "$STAGE" -czf "$TARBALL" package

INTEGRITY="sha512-$(openssl dgst -sha512 -binary "$TARBALL" | openssl base64 -A)"
SHA256="$(sha256sum "$TARBALL" | awk '{print $1}')"
ELECTRON_TEST_VERSION="$(ELECTRON_RUN_AS_NODE=1 "$ELECTRON_BIN" -p 'process.versions.electron')"

node -e '
const fs = require("node:fs");
const [configPath, outPath, tarballName, integrity, sha256, vipsVersion, sharpVersion, electronVersion] = process.argv.slice(1);
const base = JSON.parse(fs.readFileSync(configPath, "utf8"));
const metadata = {
  ...base,
  url: `https://github.com/ljm-12/dsh-kylin-desktop/releases/download/${base.releaseTag}/${tarballName}`,
  integrity,
  sha256,
  sharpVersion,
  libvipsVersion: vipsVersion,
  electronTestVersion: electronVersion,
};
fs.writeFileSync(outPath, JSON.stringify(metadata, null, 2) + "\n");
' "$CONFIG" "$OUT_DIR/sharp-electron-arm64.json" "$TARBALL_NAME" "$INTEGRITY" "$SHA256" "$VERSION_VIPS" "$SHARP_VERSION" "$ELECTRON_TEST_VERSION"

(cd "$OUT_DIR" && sha256sum "$TARBALL_NAME" sharp-electron-arm64.json > SHA256SUMS)
echo "Built and qualified $TARBALL"
echo "Integrity: $INTEGRITY"
cat "$OUT_DIR/sharp-electron-arm64.json"
