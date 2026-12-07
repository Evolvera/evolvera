import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderPiEntrypoints } from "../users/entrypoints.mjs";
import { createAccount } from "../users/account-session.mjs";
import { transformMainSource, transformMigrationsSource } from "../users/sdk-cli-source.mjs";
import { transformModelConfigSource, transformModelRuntimeSource } from "../users/sdk-auth-source.mjs";
import { prepareSdkStage, validateSdkPackage } from "../users/sdk-stage.mjs";

const SDK_ROOT = process.env.SDK_170_ROOT;
const RUN_PARENT = process.env.SDK_170_RUN_PARENT;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCES = ["dist/main.js", "dist/migrations.js", "dist/core/model-runtime.js", "dist/core/model-config.js"];
const SDK_FILES = ["package.json", ...SOURCES];
const NEW_NATIVE_IMPORTS = ["./cli/agent-dir-arg.js", "./cli/auth-login.js", "./cli/auth-logout.js", "./cli/auth-terminal.js", "./modes/diagnostics-stderr.js"];
const transforms = {
  "dist/main.js": transformMainSource,
  "dist/migrations.js": transformMigrationsSource,
  "dist/core/model-runtime.js": transformModelRuntimeSource,
  "dist/core/model-config.js": transformModelConfigSource,
};
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const sdkPath = (relative) => path.join(SDK_ROOT, ...relative.split("/"));
const readSdk = (relative) => readFileSync(sdkPath(relative), "utf8");
const pins = () => Object.fromEntries(SDK_FILES.map((file) => [file, sha(sdkPath(file))]));
const syntaxErrors = (file) => spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
let sourcePins;

before(() => {
  assert.ok(SDK_ROOT && path.isAbsolute(SDK_ROOT), "SDK_170_ROOT must explicitly name the pinned SDK 1.7 package");
  assert.ok(RUN_PARENT && path.isAbsolute(RUN_PARENT), "SDK_170_RUN_PARENT must explicitly name a fresh disposable parent");
  assert.equal(realpathSync.native(RUN_PARENT), path.resolve(RUN_PARENT), "run parent must be canonical");
  assert.ok(lstatSync(RUN_PARENT).isDirectory() && !lstatSync(RUN_PARENT).isSymbolicLink(), "run parent must be a real directory");
  const metadata = JSON.parse(readFileSync(sdkPath("package.json"), "utf8"));
  assert.equal(metadata.name, "@earendil-works/pi-coding-agent");
  assert.equal(metadata.version, "1.7.0", "no SDK fallback is permitted");
  assert.deepEqual(readdirSync(RUN_PARENT), [], "run parent must be fresh and empty");
  sourcePins = pins();
});

after(() => {
  assert.deepEqual(pins(), sourcePins, "installed SDK sources must remain unchanged");
});

function createRun(t) {
  const run = mkdtempSync(path.join(RUN_PARENT, "sdk-170-runtime-"));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const home = path.join(run, "home");
  const bin = path.join(run, "bin");
  const tmp = path.join(run, "tmp");
  const cwd = path.join(run, "workspace");
  const nativeAgentDir = path.join(home, ".pi", "agent");
  for (const dir of [home, bin, tmp, cwd, nativeAgentDir]) mkdirSync(dir, { recursive: true });
  const registryPath = path.join(home, ".pi", "users", "registry.json");
  mkdirSync(path.dirname(registryPath), { recursive: true });
  const account = createAccount({ registryPath, id: "synthetic", label: "Synthetic" });
  const launcherPath = path.join(REPO, "scripts/users/launcher.mjs");
  for (const entry of renderPiEntrypoints({ binDir: bin, launcherPath, sdkRoot: SDK_ROOT, platform: process.platform === "win32" ? "win32" : "posix" })) {
    writeFileSync(entry.path, entry.content, { flag: "wx", mode: entry.mode });
    chmodSync(entry.path, entry.mode);
  }
  const env = {
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: nativeAgentDir,
    PI_USERS_REGISTRY: registryPath,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    PATH: `${bin}${path.delimiter}/usr/bin:/bin`,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_DEBUG: "1",
    JITI_FS_CACHE: "0",
  };
  const launch = (args) => spawnSync(process.execPath, [path.join(bin, "pi-account-entry.mjs"), ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  return { run, tmp, nativeAgentDir, account, launch };
}

test("generated account bootstrap launches SDK 1.7 for the selected synthetic account", (t) => {
  const { run, launch } = createRun(t);
  t.diagnostic(`SDK1.7 generated-bootstrap evidence root: ${run}`);
  const extensionPath = path.join(run, "faux-extension.mjs");
  writeFileSync(extensionPath, `import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(pathToFileURL(sdkPath("node_modules/@earendil-works/pi-ai/dist/providers/faux.js")).href)};\nconst faux = fauxProvider({ models: [{ id: "sdk170-regression", contextWindow: 16000, maxTokens: 128 }] });\nfaux.setResponses([fauxAssistantMessage("ok")]);\nexport default function(pi) { pi.registerProvider(faux.provider); }\n`, { flag: "wx" });
  const result = launch(["-u", "synthetic", "-p", "responda ok", "--model", "faux/sdk170-regression", "--extension", extensionPath, "--no-session", "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-mcp"]);
  assert.equal(result.error, undefined, `generated pi command spawn failed: ${result.error?.code ?? result.error}`);
  assert.equal(result.status, 0, `generated pi command failed (signal ${result.signal}):\n${result.stderr}`);
  assert.equal(result.stdout.trim(), "ok", `expected the faux provider's literal response, got: ${result.stdout}`);
  assert.doesNotMatch(result.stderr, /USER_LAUNCH_FAILED/);
});

test("SDK 1.7 stage relocates every new native import and refuses modified or unknown sources", async (t) => {
  const run = mkdtempSync(path.join(RUN_PARENT, "sdk-170-stage-"));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const stageRoot = path.join(run, "stage");
  const manifest = await prepareSdkStage({ packageRoot: SDK_ROOT, stageRoot, transforms });
  assert.equal(manifest.package.version, "1.7.0");
  for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-tui"]) assert.equal(manifest.dependencyPins[name].version, "1.7.0");
  assert.equal(manifest.dependencyPins.chalk.version, "6.0.0");
  assert.equal(manifest.dependencyPins.typebox.version, "1.3.27");
  assert.deepEqual(Object.keys(manifest.outputs).sort(), [...SOURCES].sort());
  const stagedMain = readFileSync(path.join(stageRoot, "dist/main.js"), "utf8");
  for (const specifier of NEW_NATIVE_IMPORTS) {
    const edge = manifest.imports.find((candidate) => candidate.from === "dist/main.js" && candidate.specifier === specifier);
    assert.ok(edge, `${specifier} is an import edge of the staged main`);
    assert.equal(edge.staged, false, `${specifier} stays in the installed SDK`);
    assert.equal(edge.target, `dist/${specifier.slice(2)}`);
    assert.ok(stagedMain.includes(pathToFileURL(sdkPath(edge.target)).href), `${specifier} resolves to the installed SDK file`);
    assert.ok(existsSync(sdkPath(edge.target)), `${specifier} exists in the installed SDK`);
  }
  assert.ok(manifest.imports.some((edge) => edge.from === "dist/main.js" && edge.staged && edge.target === "dist/core/model-runtime.js"));
  assert.ok(manifest.imports.some((edge) => edge.specifier === "@earendil-works/pi-tui" && edge.from === "dist/main.js"));
  for (const relative of SOURCES) {
    const checked = syntaxErrors(path.join(stageRoot, ...relative.split("/")));
    assert.equal(checked.status, 0, `${relative}\n${checked.stderr}`);
  }
  await assert.rejects(prepareSdkStage({ packageRoot: SDK_ROOT, stageRoot, transforms }), /already exists/);

  const copyPinnedPackage = (name) => {
    const root = path.join(run, name);
    for (const relative of [...SDK_FILES, ...Object.keys(manifest.dependencyPins).map((dependency) => `node_modules/${dependency}/package.json`)]) {
      mkdirSync(path.dirname(path.join(root, ...relative.split("/"))), { recursive: true });
      copyFileSync(sdkPath(relative), path.join(root, ...relative.split("/")));
    }
    return root;
  };
  assert.equal((await validateSdkPackage(copyPinnedPackage("control-sdk"))).version, "1.7.0");
  const modifiedRoot = copyPinnedPackage("modified-sdk");
  writeFileSync(path.join(modifiedRoot, "dist/main.js"), `${readSdk("dist/main.js")}\n`);
  await assert.rejects(validateSdkPackage(modifiedRoot), /source pin mismatch: dist\/main\.js/);
  const refusedStage = path.join(run, "refused-stage");
  await assert.rejects(prepareSdkStage({ packageRoot: modifiedRoot, stageRoot: refusedStage, transforms }), /source pin mismatch: dist\/main\.js/);
  assert.equal(existsSync(refusedStage), false, "a modified SDK is rejected before any stage output");
  assert.throws(() => transformMainSource(readSdk("dist/main.js").replace("async function runAuthLoginCommand(args) {", "async function runAuthLoginCommand(other) {")), /source pin mismatch/);
  assert.throws(() => transformMainSource(`${readSdk("dist/main.js")}\n`), /source pin mismatch/);
});

const prepared = () => transformMainSource(readSdk("dist/main.js"));

function evaluateAuthCommands(deps) {
  const main = prepared();
  const start = main.indexOf("async function runAuthLoginCommand(args, accountRuntimeFactory) {");
  const end = main.indexOf("async function prepareInitialMessage", start);
  assert.ok(start >= 0 && end > start, "prepared auth command source boundaries found");
  return vm.runInNewContext(`(() => {\n${main.slice(start, end)}\nreturn runAuthCommand;\n})()`, deps, { timeout: 1000 });
}

function authCommandContext(overrides = {}) {
  const fakeProcess = { exitCode: undefined, cwd: () => "/synthetic/project", on() {}, off() {} };
  return {
    process: fakeProcess,
    AbortController, AbortSignal,
    console: { log() {}, error() {} },
    getAgentDir: () => "/synthetic/agent",
    SettingsManager: { create: () => ({ getGlobalSettings: () => ({}), getHttpIdleTimeoutMs: () => 1, getOrCreateDeviceId: () => "device" }) },
    applyHttpProxySettings() {}, configureHttpDispatcher() {},
    createProcessLoginTerminal: () => ({ id: "terminal" }),
    isAuthCommandHelp: () => false, printAuthCommandHelp() {},
    ModelRuntime: { create: async () => { throw new Error("default ModelRuntime.create forbidden"); } },
    AuthStorage: { create: () => { throw new Error("default AuthStorage forbidden"); } },
    ...overrides,
  };
}

test("SDK 1.7 auth login and logout use the selected account runtime and never the default store", async () => {
  const runtime = { id: "account-runtime" };
  const calls = [];
  const context = authCommandContext({
    runAuthLogin: async (args, options) => { calls.push({ command: "login", args, options }); return 0; },
    runAuthLogout: async (args, options) => { calls.push({ command: "logout", args, options }); return 3; },
  });
  const requests = [];
  const factory = async (request) => { requests.push(request); return { modelRuntime: runtime }; };
  const runAuthCommand = evaluateAuthCommands(context);

  assert.equal(await runAuthCommand(["auth", "login", "synthetic-provider", "--offline", "--api-key"], factory), true);
  assert.equal(context.process.exitCode, 0);
  assert.equal(await runAuthCommand(["auth", "logout", "synthetic-provider", "--offline"], factory), true);
  assert.equal(context.process.exitCode, 3);
  assert.deepEqual(calls.map(({ command, args }) => ({ command, args })), [
    { command: "login", args: ["synthetic-provider", "--api-key"] },
    { command: "logout", args: ["synthetic-provider"] },
  ]);
  for (const { options } of calls) assert.equal(options.modelRuntime, runtime, "native login and logout receive the account ModelRuntime");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.purpose, "auth-command");
    assert.equal(request.readonly, false);
    assert.equal(request.cwd, "/synthetic/project");
    assert.equal(request.agentDir, "/synthetic/agent");
    assert.ok(request.signal instanceof AbortSignal);
  }

  let factoryCalls = 0;
  context.isAuthCommandHelp = () => true;
  assert.equal(await runAuthCommand(["auth", "--help"], async () => { factoryCalls++; }), true);
  assert.equal(factoryCalls, 0, "auth help stays account-selection free");
  context.isAuthCommandHelp = () => false;

  calls.length = 0;
  await assert.rejects(runAuthCommand(["auth", "login", "synthetic-provider"], async () => ({})), /did not supply a ModelRuntime/);
  await assert.rejects(runAuthCommand(["auth", "logout", "synthetic-provider"], async () => ({})), /did not supply a ModelRuntime/);
  assert.deepEqual(calls, [], "no native command runs without an account runtime");

  const native = { id: "native-runtime" };
  context.ModelRuntime = { create: async (options) => { assert.equal(options.allowModelNetwork, false); return native; } };
  await runAuthCommand(["auth", "login", "synthetic-provider"], undefined);
  await runAuthCommand(["auth", "logout", "synthetic-provider"], undefined);
  assert.deepEqual(calls.map(({ options }) => options.modelRuntime), [native, native], "unmanaged transformed source keeps the native runtime");
});

test("SDK 1.7 help and model-list runtime requests stay metadata-only and keep the native resource options", async () => {
  const main = prepared();
  const start = main.indexOf("const createRuntime = async");
  const end = main.indexOf('\n    time("createRuntime");', start);
  assert.ok(start >= 0 && end > start, "prepared createRuntime source boundaries found");
  const expression = main.slice(main.indexOf("= ", start) + 2, end).trim().replace(/;$/, "");
  const preparedExtensionFactory = { name: "native-prepared-extension" };
  const injectedExtensionFactory = { name: "auth-only-usuario" };
  const onPackageProgress = () => {};
  for (const parsed of [{ help: true }, { listModels: "fake" }]) {
    const runtime = { id: "metadata-runtime" };
    let captured;
    const defaultStoreCalls = [];
    const context = {
      parsed: { unknownFlags: new Map([["--extension-flag", "kept"]]), noMcp: true, ...parsed },
      projectTrustByCwd: new Map(), hasTrustRequiringProjectResources: () => false,
      trustStore: { get: () => false }, SettingsManager: { create: () => ({}) },
      resolvedExtensionPaths: ["/synthetic/extensions"], resolvedSkillPaths: [],
      resolvedPromptTemplatePaths: [], resolvedThemePaths: [],
      packageCommandOutput: "capture", onPackageProgress,
      extensionFactories: [preparedExtensionFactory], AbortSignal,
      ModelRuntime: { create: () => { defaultStoreCalls.push("ModelRuntime.create"); throw new Error("default runtime forbidden"); } },
      AuthStorage: { create: () => { defaultStoreCalls.push("AuthStorage.create"); throw new Error("default store forbidden"); } },
      accountRuntimeFactory: async (request) => {
        assert.equal(request.purpose, "metadata");
        assert.equal(request.readonly, true);
        assert.equal(request.parsed, context.parsed);
        return { modelRuntime: runtime, resourceLoaderOptions: { extensionFactories: [injectedExtensionFactory] } };
      },
      createAgentSessionServices: async (request) => { captured = request; throw new Error("captured services request"); },
    };
    const createRuntime = vm.runInNewContext(`(${expression})`, context, { timeout: 1000 });
    await assert.rejects(createRuntime({ cwd: "/synthetic/project", agentDir: "/synthetic/agent", sessionManager: {} }), /captured services request/);
    assert.equal(captured.modelRuntime, runtime);
    assert.deepEqual(defaultStoreCalls, [], "metadata request bypasses SDK default runtime/store construction");
    assert.equal(captured.extensionFlagValues.get("--extension-flag"), "kept");
    assert.deepEqual(Array.from(captured.resourceLoaderOptions.extensionFactories, (entry) => entry.name), ["native-prepared-extension", "auth-only-usuario"]);
    assert.deepEqual(Array.from(captured.resourceLoaderOptions.additionalExtensionPaths), ["/synthetic/extensions"]);
    assert.equal(captured.resourceLoaderOptions.packageCommandOutput, "capture", "interactive package output capture is preserved");
    assert.equal(captured.resourceLoaderOptions.onPackageProgress, onPackageProgress, "package progress reporting is preserved");
    assert.deepEqual(Array.from(captured.resourceLoaderOptions.disabledBuiltinExtensions), ["mcp"]);
  }
});

test("SDK 1.7 transformed main constructs no default credential store while an account factory is present", () => {
  const main = prepared();
  assert.match(main, /runMigrations\(cwd, accountRuntimeFactory \? \{ skipAuthMigration: true \} : undefined\)/);
  assert.match(main, /predecessorSessionManager: sessionStartEvent === undefined \? undefined : predecessorSessionManager/);
  assert.match(main, /if \(!accountRuntimeFactory\) cleanupWindowsSelfUpdateQuarantine\(getPackageDir\(\)\);/);
  assert.match(main, /\.\.\.\(account \? \{ modelRuntime: account\.modelRuntime \} : \{\}\)/);
  assert.match(main, /runAuthCommand\(args, accountRuntimeFactory\)/);
  const storeConstructions = main.split("\n").filter((line) => /ModelRuntime\.create\(|AuthStorage\.create\(|createAuthCheckModelRuntime\(credentials\)/.test(line));
  assert.equal(storeConstructions.length, 5, "login, logout, print and check are the only native store construction sites");
  for (const line of storeConstructions) assert.match(line, /accountRuntimeFactory \?/, `native store construction is conditional on the absence of an account factory: ${line.trim()}`);
});

test("SDK 1.7 native routes stay stock and account auth routes touch only the selected account store", (t) => {
  const { tmp, nativeAgentDir, account, launch } = createRun(t);
  const nativeAuthPath = path.join(nativeAgentDir, "auth.json");
  const accountAuthPath = path.join(account.agentDir, "auth.json");
  const nativeAuth = `${JSON.stringify({ openrouter: { type: "api_key", key: "synthetic-native-key" } }, null, 2)}\n`;
  writeFileSync(nativeAuthPath, nativeAuth, { flag: "wx", mode: 0o600 });
  writeFileSync(accountAuthPath, `${JSON.stringify({ openrouter: { type: "api_key", key: "synthetic-account-key" }, "synthetic-other": { type: "api_key", key: "synthetic-other-key" } }, null, 2)}\n`, { flag: "wx", mode: 0o600 });

  const version = launch(["--version"]);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), "1.7.0");
  assert.deepEqual(readdirSync(tmp), [], "native early commands prepare no SDK stage");

  const help = launch(["-u", "synthetic", "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage:/);

  const authHelp = launch(["-u", "synthetic", "auth", "--help"]);
  assert.equal(authHelp.status, 0, authHelp.stderr);
  assert.match(authHelp.stdout, /pi auth login <provider>/);

  const unknownLogin = launch(["-u", "synthetic", "auth", "login", "synthetic-unknown-provider"]);
  assert.equal(unknownLogin.status, 1);
  assert.match(unknownLogin.stderr, /Unknown provider "synthetic-unknown-provider"/);
  assert.doesNotMatch(unknownLogin.stderr, /USER_LAUNCH_FAILED/);

  const logout = launch(["-u", "synthetic", "auth", "logout", "openrouter"]);
  assert.equal(logout.status, 0, `${logout.stdout}\n${logout.stderr}`);
  assert.match(logout.stdout, /Removed stored API key for/);
  assert.deepEqual(JSON.parse(readFileSync(accountAuthPath, "utf8")), { "synthetic-other": { type: "api_key", key: "synthetic-other-key" } }, "only the selected provider is removed from the account store");
  assert.equal(readFileSync(nativeAuthPath, "utf8"), nativeAuth, "the shared native credential file is never read for removal or written");

  const missing = launch(["-u", "synthetic", "auth", "logout", "openrouter"]);
  assert.equal(missing.status, 0, `${missing.stdout}\n${missing.stderr}`);
  assert.match(missing.stdout, /No stored credentials for/);
  assert.equal(readFileSync(nativeAuthPath, "utf8"), nativeAuth);
});
