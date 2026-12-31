#!/usr/bin/env bash
set -euo pipefail
VERSION="${1:?version required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEB="$ROOT/dist/DeepSeek-Harness-Kylin-ARM64-$VERSION.deb"
VERIFY="$(mktemp -d /tmp/dsh-kylin-verify.XXXXXX)"
trap 'rm -rf -- "$VERIFY"' EXIT
test "$(dpkg-deb -f "$DEB" Package)" = deepseek-harness-kylin
test "$(dpkg-deb -f "$DEB" Architecture)" = arm64
ACTUAL_VERSION="$(dpkg-deb -f "$DEB" Version)"
[[ "$ACTUAL_VERSION" == "$VERSION-$DSH_BUILD_REVISION" || "$ACTUAL_VERSION" == "${VERSION//-/\~}-$DSH_BUILD_REVISION" ]]
dpkg --compare-versions "$ACTUAL_VERSION" gt "${ACTUAL_VERSION%-$DSH_BUILD_REVISION}"
echo "Verified installable Debian revision: $ACTUAL_VERSION"
dpkg-deb -x "$DEB" "$VERIFY"
APP="$VERIFY/opt/DeepSeek Harness Kylin"
test -f "$APP/resources/app.asar"
test -f "$APP/resources/runtime/primary-runtime/runtime.json"
test -f "$APP/resources/runtime/cli/bin/dsh"
test -f "$APP/resources/kylin-launcher.sh"
test -f "$APP/resources/qaxbrowser-mcp/qaxbrowser-mcp.mjs"
test -f "$APP/resources/qaxbrowser-mcp/seed-qaxbrowser-mcp.mjs"
test -x "$APP/resources/qaxbrowser-mcp/integrate-qaxbrowser-launcher.mjs"
test -x "$APP/resources/qaxbrowser-mcp/dsh-qaxbrowser-mcp.sh"
test -x "$APP/resources/qaxbrowser-mcp/launch-qaxbrowser-debug.sh"
test -x "$APP/deepseek-harness-kylin.bin"
PACKAGING_COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
ELECTRON_RUN_AS_NODE=1 "$APP/deepseek-harness-kylin.bin" -e '
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const [app, root, commit, revision, version] = process.argv.slice(1);
const {createRequire} = require("node:module");
const upstreamRequire = createRequire(path.join(process.env.DSH_SOURCE_DIR,"apps/desktop/package.json"));
assert.equal(process.versions.electron,upstreamRequire("electron/package.json").version,"official Electron was not packaged");
const manifest = JSON.parse(fs.readFileSync(path.join(app,"resources/app.asar/package.json"),"utf8"));
assert.equal(manifest.kylinBuild.packagingCommit, commit);
assert.equal(manifest.kylinBuild.revision, revision);
assert.equal(manifest.version,version);
assert.equal(manifest.main,"lib/main.js");
// Verify native Linux ARM64 LibreOfficeKit, Landlock launcher, and sharp-electron are unpacked.
const nativeOffice = path.join(app,"resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit-linux-arm64-glibc/prebuilds.json");
assert.equal(fs.existsSync(nativeOffice),true,"expected unpacked native ARM64 LibreOfficeKit engine");
const landlock = path.join(app,"resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/node-addon-system-linux-arm64/bin/landlock-run");
assert.equal(fs.existsSync(landlock),true,"expected unpacked ARM64 Landlock launcher");
const sharpConfig = JSON.parse(fs.readFileSync(path.join(root,"config/sharp-electron-arm64.json"),"utf8"));
const sharpManifest = JSON.parse(fs.readFileSync(path.join(app,"resources/app.asar/dsh/node_modules/sharp/package.json"),"utf8"));
assert.equal(sharpManifest.name, sharpConfig.name, "expected Electron-safe ARM64 sharp package");
assert.equal(sharpManifest.version, sharpConfig.version, "unexpected ARM64 sharp package version");
const sharpReleaseDir = path.join(app,"resources/app.asar.unpacked/dsh/node_modules/sharp/linux-arm64/sharp/src/build/Release");
const sharpFiles = fs.readdirSync(sharpReleaseDir);
assert.ok(sharpFiles.some(name => /^sharp-linux-arm64-.*\.node$/.test(name)), "missing unpacked ARM64 sharp addon");
assert.ok(sharpFiles.some(name => /^libvips-cpp\.so\./.test(name)), "missing unpacked ARM64 libvips shared library");
assert.equal(fs.existsSync(path.join(app,"resources/transport-diagnostics.cjs")),false,"temporary transport observer was packaged");
assert.equal(fs.existsSync(path.join(app,"resources/app.asar/lib/kylin-main.mjs")),false,"temporary desktop entrypoint was packaged");
assert.deepEqual(fs.readFileSync(path.join(app,"resources/app.asar/lib/main.js")),
  fs.readFileSync(path.join(process.env.DSH_SOURCE_DIR,"apps/desktop/lib/main.js")),"official desktop main changed");
assert.deepEqual(fs.readFileSync(path.join(app,"resources/app.asar/lib/preload-app.cjs")),
  fs.readFileSync(path.join(process.env.DSH_SOURCE_DIR,"apps/desktop/lib/preload-app.cjs")),"official caption preload changed");
const client = fs.readFileSync(path.join(app,"resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-connection/lib/client.browser.js"),"utf8");
assert.doesNotMatch(client,/generation source failed:|stableGenerationMs/);
for (const [name, sourcePath] of [["dsh-client-connection","packages/client/connection"], ["dsh-api-gateway","packages/api/gateway"]]) {
  for (const entry of ["client.browser.js", "client.node.js"]) {
    const packaged=fs.readFileSync(path.join(app,"resources/app.asar/dsh/node_modules/@deepseek-ai",name,"lib",entry));
    const official=fs.readFileSync(path.join(process.env.DSH_SOURCE_DIR,sourcePath,"lib",entry));
    assert.deepEqual(packaged,official,"packaged runtime differs from official compilation: "+name+"/"+entry);
  }
}
console.log("Verified packaged build identity, ARM64 native engines, and official Connection/Gateway bytes:",commit,revision);
' "$APP" "$ROOT" "$PACKAGING_COMMIT" "$DSH_BUILD_REVISION" "$VERSION"
cmp "$ROOT/build/kylin-launcher.sh" "$APP/deepseek-harness-kylin"
node -e '
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const input = [
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verify", version: "1.0" } } }),
  JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
].join("\n") + "\n";
const stdout = execFileSync(process.argv[1], [], { input, encoding: "utf8", timeout: 15000 });
const replies = stdout.trim().split("\n").map(line => JSON.parse(line));
assert.equal(replies.length, 2);
assert.equal(replies[0].result.serverInfo.name, "dsh-qaxbrowser-mcp");
assert.ok(replies[1].result.tools.some(t => t.name === "browser_snapshot"));
assert.ok(replies[1].result.tools.some(t => t.name === "browser_screenshot"));
console.log("Verified bundled offline QiAnXin CDP MCP server:", replies[1].result.tools.length, "tools");
' "$APP/resources/qaxbrowser-mcp/dsh-qaxbrowser-mcp.sh"
node -e '
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const [appDir] = process.argv.slice(1);
const tempHome = mkdtempSync(join(tmpdir(), "dsh-qax-launcher-verify-"));
try {
  const env = {
    ...process.env,
    HOME: tempHome,
    XDG_DATA_HOME: join(tempHome, "data"),
    XDG_CONFIG_HOME: join(tempHome, "config"),
  };
  const helperStatus = JSON.parse(execFileSync(
    process.execPath,
    [join(appDir, "resources/qaxbrowser-mcp/integrate-qaxbrowser-launcher.mjs"), "--status"],
    { env, encoding: "utf8", timeout: 10000 },
  ));
  assert.equal(helperStatus.disabled, false);
  assert.ok(Array.isArray(helperStatus.managedShadowFiles));
  assert.ok(Array.isArray(helperStatus.updatedDesktopShortcuts));
  assert.ok(Array.isArray(helperStatus.ukuiPanelWarnings));
  const wrapperStatus = JSON.parse(execFileSync(
    join(appDir, "resources/qaxbrowser-mcp/launch-qaxbrowser-debug.sh"),
    ["--integration-status"],
    { env, encoding: "utf8", timeout: 10000 },
  ));
  assert.equal(wrapperStatus.disabled, false);
  assert.deepEqual(wrapperStatus.managedShadowFiles, []);
  console.log("Verified bundled QiAnXin launcher integration helper and wrapper --integration-status.");
} finally {
  rmSync(tempHome, { recursive: true, force: true });
}
' "$APP"
ELECTRON_RUN_AS_NODE=1 "$APP/deepseek-harness-kylin.bin" \
  "$ROOT/scripts/websocket-compatibility-smoke.cjs" "$APP/resources/app.asar/dsh/node_modules/ws"
cmp "$ROOT/config/proxy-root-ca.crt" "$APP/resources/config/proxy-root-ca.crt"
node --input-type=module - "$ROOT" "$APP/resources/config/proxy-root-ca.crt" <<'JS'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const { validateProxyCaBundle } = await import(pathToFileURL(`${process.argv[2]}/scripts/prepare-proxy-ca.mjs`))
console.log('Verified all packaged public CAs:', validateProxyCaBundle(readFileSync(process.argv[3], 'utf8')).length)
JS
count=0
while IFS= read -r -d '' executable; do
  file "$executable" | grep -q ELF || continue
  readelf -h "$executable" | grep -q AArch64
  maximum="$(readelf --version-info "$executable" 2>/dev/null | sed -n 's/.*Name: GLIBC_\([0-9.]*\).*/\1/p' | sort -V | tail -1)"
  if [[ -n "$maximum" ]]; then
    dpkg --compare-versions "$maximum" le 2.28 || { echo "Incompatible GLIBC_$maximum: $executable" >&2; exit 1; }
  fi
  count=$((count + 1))
done < <(find "$APP" -type f -print0)
test "$count" -gt 4
# Verify real Electron Node-mode TLS trust rather than merely inspecting env names.
DSH_TEST_NODE="$APP/deepseek-harness-kylin.bin" ELECTRON_RUN_AS_NODE=1 \
  node --test "$ROOT/tests/certificate-trust.test.mjs"
(cd "$DSH_SOURCE_DIR" && corepack pnpm exec tsx "$ROOT/scripts/verify-prepared-runtime.ts" "$APP")
bash "$ROOT/scripts/verify-desktop-connection.sh" "$DSH_SOURCE_DIR" \
  "$DSH_SOURCE_DIR/apps/desktop/.desktop-build/targets/linux-arm64/electron/electron" "$APP"
timeout 180s dbus-run-session -- xvfb-run -a --server-args='-screen 0 1600x1000x24' node "$ROOT/scripts/packaged-launcher-smoke.mjs" "$APP"
dpkg-deb -e "$DEB" "$VERIFY/control"
bash -n "$VERIFY/control/postinst"
bash -n "$VERIFY/control/postrm"
(cd "$ROOT/dist" && sha256sum "$(basename "$DEB")" BUILD-INFO.json UPSTREAM-PATCH.diff RUNTIME-PATCH.diff > SHA256SUMS)
echo "Verified official Desktop ARM64 deb, $count ELF payloads, GLIBC <= 2.28, and proxy TLS trust."
