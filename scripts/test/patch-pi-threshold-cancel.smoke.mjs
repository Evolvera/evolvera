import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { resolvePiSdkRoot } from '../../extensions/test/lib/pi-sdk.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const patcher = path.join(root, 'scripts/patch-pi-threshold-cancel.mjs');
// SDK_140_ROOT selects the pinned compatibility fixture; otherwise resolve the installed SDK.
const sdkRoot = process.env.SDK_140_ROOT
  ? path.resolve(process.env.SDK_140_ROOT)
  : resolvePiSdkRoot(import.meta.url);
const packageJson = path.join(sdkRoot, 'package.json');
const metadata = JSON.parse(fs.readFileSync(packageJson, 'utf8'));
assert.equal(metadata.name, '@earendil-works/pi-coding-agent');
// Version gate: the pinned anchors and SHA-256 values exist only for these SDK versions.
assert.ok(['1.3.0', '1.4.0', '1.5.0', '1.7.0'].includes(metadata.version),
  `SDK at ${sdkRoot} is ${metadata.version}; threshold-cancel anchors are pinned to 1.3.0, 1.4.0, 1.5.0 and 1.7.0 only`);
const patcherApi = await import(pathToFileURL(patcher));
const {
  UNPATCHED_ANCHOR, PATCHED_ANCHOR, UNPATCHED_SHA256, PATCHED_SHA256,
  PACKAGE_VERSION, SUPPORTED_PACKAGE_VERSIONS, npmInvocation, npmGlobalNodeModulesRoot, packageRootFromArgs,
} = patcherApi;
// An installed SDK may already carry this patch from an earlier install, and the patcher
// treats that as a no-op. The oracle below needs the unpatched bytes, so the disposable copy
// reverses the single pinned patched anchor. Any other anchor cardinality fails loudly.
function pristineSdkBytes(raw) {
  const text = raw.toString('utf8');
  const unpatchedCount = text.split(UNPATCHED_ANCHOR).length - 1;
  const patchedCount = text.split(PATCHED_ANCHOR).length - 1;
  if (unpatchedCount === 1 && patchedCount === 0) return raw;
  assert.ok(unpatchedCount === 0 && patchedCount === 1,
    `SDK at ${sdkRoot} has threshold anchor cardinality unpatched=${unpatchedCount} patched=${patchedCount}; expected exactly one of them`);
  return Buffer.from(text.replace(PATCHED_ANCHOR, UNPATCHED_ANCHOR), 'utf8');
}
const source = pristineSdkBytes(fs.readFileSync(path.join(sdkRoot, 'dist/core/agent-session.js')));
const disposableRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evolvera-pi-threshold-'));
const fixtureRoot = path.join(disposableRoot, 'package');
const target = path.join(fixtureRoot, 'dist/core/agent-session.js');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.copyFileSync(path.join(sdkRoot, 'package.json'), path.join(fixtureRoot, 'package.json'));
fs.writeFileSync(target, source);
function runPatcher() {
  return spawnSync(process.execPath, [patcher, '--package-root', fixtureRoot], {
    cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' },
  });
}
function expressionFromAnchor(anchor) {
  const start = anchor.indexOf('            return ');
  const end = anchor.indexOf(';', start);
  assert.ok(start >= 0 && end > start);
  return anchor.slice(start + '            return '.length, end);
}
function evaluateCatch({ cancelledByExtension, reason, aborted, queued }) {
  const expression = expressionFromAnchor(PATCHED_ANCHOR);
  const decision = new Function('cancelledByExtension', 'reason', 'abortController', `return ${expression};`);
  return decision.call(
    { agent: { hasQueuedMessages: () => queued } },
    cancelledByExtension, reason, aborted ? { signal: { aborted: true } } : { signal: { aborted: false } },
  );
}

try {
  assert.equal(PACKAGE_VERSION, '1.3.0');
  assert.deepEqual(SUPPORTED_PACKAGE_VERSIONS, ['1.3.0', '1.4.0', '1.5.0', '1.7.0']);
  assert.equal(createHash('sha256').update(UNPATCHED_ANCHOR).digest('hex'), UNPATCHED_SHA256);
  assert.equal(createHash('sha256').update(PATCHED_ANCHOR).digest('hex'), PATCHED_SHA256);
  assert.equal(packageRootFromArgs(['--package-root', fixtureRoot]), fixtureRoot);
  const globalRoot = path.join(disposableRoot, 'global-node-modules');
  assert.equal(packageRootFromArgs([], () => globalRoot), path.join(globalRoot, '@earendil-works', 'pi-coding-agent'));
  assert.deepEqual(npmInvocation('win32'), { command: 'npm.cmd', shell: true });
  assert.deepEqual(npmInvocation('linux'), { command: 'npm', shell: false });
  assert.ok(path.isAbsolute(npmGlobalNodeModulesRoot()));

  const first = runPatcher();
  assert.equal(first.status, 0, first.stderr);
  const patched = fs.readFileSync(target);
  assert.equal(patched.toString().split(UNPATCHED_ANCHOR).length, 1);
  assert.equal(patched.toString().split(PATCHED_ANCHOR).length, 2);
  assert.equal(patched.toString().replace(PATCHED_ANCHOR, UNPATCHED_ANCHOR), source.toString(), 'bytes outside anchor changed');
  const second = runPatcher();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(fs.readFileSync(target), patched, 'second patch changed bytes');

  function versionFixture(version) {
    const versionRoot = path.join(disposableRoot, `version-${version}`);
    const versionTarget = path.join(versionRoot, 'dist/core/agent-session.js');
    fs.mkdirSync(path.dirname(versionTarget), { recursive: true });
    fs.writeFileSync(path.join(versionRoot, 'package.json'), `${JSON.stringify({ name: '@earendil-works/pi-coding-agent', version })}\n`);
    fs.writeFileSync(versionTarget, source);
    return { versionRoot, versionTarget };
  }
  for (const version of SUPPORTED_PACKAGE_VERSIONS) {
    const { versionRoot, versionTarget } = versionFixture(version);
    const run = spawnSync(process.execPath, [patcher, '--package-root', versionRoot], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    assert.equal(run.status, 0, `${version}: ${run.stderr}`);
    assert.deepEqual(fs.readFileSync(versionTarget), patched, `${version}: patched bytes differ`);
  }
  for (const version of ['1.6.0', '1.7.1']) {
    const { versionRoot, versionTarget } = versionFixture(version);
    const refused = spawnSync(process.execPath, [patcher, '--package-root', versionRoot], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    assert.notEqual(refused.status, 0, `${version}: unsupported version was patched`);
    assert.match(refused.stderr, /package identity mismatch/);
    assert.deepEqual(fs.readFileSync(versionTarget), source, `${version}: refused fixture changed`);
  }

  assert.equal(evaluateCatch({ cancelledByExtension: true, reason: 'threshold', aborted: false, queued: true }), true);
  assert.equal(evaluateCatch({ cancelledByExtension: true, reason: 'threshold', aborted: false, queued: false }), false);
  assert.equal(evaluateCatch({ cancelledByExtension: true, reason: 'overflow', aborted: false, queued: true }), false);
  assert.equal(evaluateCatch({ cancelledByExtension: false, reason: 'threshold', aborted: false, queued: true }), false);
  assert.equal(evaluateCatch({ cancelledByExtension: true, reason: 'threshold', aborted: true, queued: true }), false);
  assert.equal(new Function('agent', 'return agent.hasQueuedMessages();')({ hasQueuedMessages: () => true }), true, 'native success queue continuation changed');
  assert.match(PATCHED_ANCHOR, /_emitSessionCompactFailed/);
  assert.match(PATCHED_ANCHOR, /finally \{/);

  const unknownRoot = path.join(disposableRoot, 'unknown');
  fs.mkdirSync(path.dirname(path.join(unknownRoot, 'dist/core/agent-session.js')), { recursive: true });
  fs.copyFileSync(path.join(fixtureRoot, 'package.json'), path.join(unknownRoot, 'package.json'));
  const unknownTarget = path.join(unknownRoot, 'dist/core/agent-session.js');
  fs.writeFileSync(unknownTarget, 'unknown source');
  const beforeUnknown = fs.readFileSync(unknownTarget);
  const unknown = spawnSync(process.execPath, [patcher, '--package-root', unknownRoot], { encoding: 'utf8' });
  assert.notEqual(unknown.status, 0, 'unknown source unexpectedly patched');
  assert.deepEqual(fs.readFileSync(unknownTarget), beforeUnknown, 'unknown source changed');
  assert.match(unknown.stderr, /anchor cardinality mismatch/);

  console.log('patch-pi-threshold-cancel smoke: PASS (DISPOSABLE_VERIFIED)');
} finally {
  fs.rmSync(disposableRoot, { recursive: true, force: true });
}
