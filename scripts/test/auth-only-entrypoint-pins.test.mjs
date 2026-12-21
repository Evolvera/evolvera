import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const cli = path.join(repo, "scripts/users/entrypoints.mjs");
const supportedFixtures = [["1.4.0", "SDK_140_ROOT"], ["1.7.0", "SDK_170_ROOT"]].map(([version, variable]) => ({ version, variable, sdkRoot: process.env[variable] }));
for (const { version, variable, sdkRoot } of supportedFixtures) {
  assert.ok(sdkRoot && path.isAbsolute(sdkRoot), `${variable} must explicitly name the pinned SDK ${version} fixture`);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-entrypoint-pins-"));
const fakeSdk = path.join(root, "unsupported-sdk");
fs.mkdirSync(fakeSdk);
fs.writeFileSync(path.join(fakeSdk, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "9.9.9" }) + "\n", { flag: "wx" });
after(() => fs.rmSync(root, { recursive: true, force: true }));

function run(sdkRoot) {
  return spawnSync(process.execPath, [cli, "--bin-dir", path.join(root, "bin"), "--sdk-root", sdkRoot, "--platform", "posix"], {
    encoding: "utf8", timeout: 15000,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, TEMP: root, TMP: root },
  });
}

for (const { version, sdkRoot } of supportedFixtures) {
  test(`entrypoint CLI emits descriptors for the pinned SDK ${version} fixture`, () => {
    assert.equal(fs.existsSync(sdkRoot), true, `the installed pinned SDK ${version} fixture is available`);
    const supported = run(sdkRoot);
    assert.equal(supported.status, 0, supported.stderr);
    assert.equal(JSON.parse(supported.stdout).some(({ path: entry }) => entry.endsWith("pi-account-entry.mjs")), true);
  });
}

test("entrypoint CLI refuses unsupported SDK pins before emitting descriptors", () => {
  const unsupported = run(fakeSdk);
  assert.notEqual(unsupported.status, 0);
  assert.equal(unsupported.stdout, "", "rejected SDK produces no JSON descriptors");
  assert.match(unsupported.stderr, /unsupported version/u);
  assert.deepEqual(fs.readdirSync(root).filter((entry) => entry === "bin"), [], "validation creates no publication directory");
});
