/**
 * Smoke test for extensions/openai-image.ts.
 *
 * Mocked fetch only: no network, no credential, no generation. Proves backend
 * selection, request shape for both routes, save behavior, and error paths.
 *
 * Live behavior of the subscription route (verified manually against a real
 * account): 1536x1024 and 1024x1536 are honored, 1024x1024 is coerced to
 * 1536x1024. Nothing here asserts remote semantics; the stub does.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePiSdkRoot } from "./lib/pi-sdk.mjs";

const sdkRoot = resolvePiSdkRoot(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const sdkUrl = (relative) => pathToFileURL(path.join(sdkRoot, relative)).href;
const { loadExtensions } = await import(sdkUrl("dist/core/extensions/loader.js"));

// 1x1 transparent PNG.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");

const CODEX_URL = "https://chatgpt.com/backend-api/codex/images/generations";
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "openai-image-smoke-"));
const originalFetch = globalThis.fetch;
const calls = [];
const savedEnv = {
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
  OPENAI_IMAGE_MODEL: process.env.OPENAI_IMAGE_MODEL,
};

/** Scripted OpenAI Images API: `b64` payload or a URL the tool must download. */
let responseMode = "b64";
let failure;

try {
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({
      url,
      init,
      headers: new Headers(init.headers),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.startsWith("https://images.example.test/")) {
      return new Response(PNG_BYTES, { headers: { "content-type": "image/png" } });
    }
    if (failure) return Response.json({ error: { message: failure.message } }, { status: failure.status });
    return Response.json(
      responseMode === "url" ? { data: [{ url: "https://images.example.test/one.png" }] } : { data: [{ b64_json: PNG_BASE64 }] },
    );
  };

  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_IMAGE_MODEL;

  const { extensions, errors } = await loadExtensions([path.join(repoRoot, "extensions", "openai-image.ts")], temp);
  assert.deepEqual(errors, [], "the extension loads without error");
  const tool = extensions[0]?.tools.get("generate_image_openai")?.definition;
  assert.ok(tool, "generate_image_openai is registered");
  assert.match(tool.description, /ChatGPT subscription/, "the description states the free subscription path");
  assert.deepEqual(tool.parameters.required, ["prompt"], "only the prompt is mandatory");

  const ctxFor = (subscriptionToken) => ({
    cwd: temp,
    modelRegistry: {
      getApiKeyForProvider: async (provider) => (provider === "openai-codex" ? subscriptionToken : undefined),
    },
  });
  const run = (params, ctx) => tool.execute("call-1", params, undefined, undefined, ctx);

  // 1. ChatGPT subscription: the Codex image route, no API key and no charge.
  const first = await run({ prompt: "a red fox", size: "1536x1024", quality: "low" }, ctxFor("oauth-token"));
  const codexRequest = calls.at(-1);
  assert.equal(codexRequest.url, CODEX_URL, "the subscription route is used when no API key is set");
  assert.equal(codexRequest.headers.get("authorization"), "Bearer oauth-token");
  assert.match(codexRequest.headers.get("x-codex-image-turn-id") ?? "", /^[0-9a-f-]{36}$/, "a turn id is sent");
  assert.deepEqual(codexRequest.body, {
    model: "gpt-image-2",
    prompt: "a red fox",
    n: 1,
    size: "1536x1024",
    quality: "low",
  });
  const saved = first.details.savedPath;
  assert.deepEqual(fs.readFileSync(saved), PNG_BYTES, "the saved file holds the returned bytes");
  assert.match(path.relative(temp, saved), /^\.pi\/generated-images\/image-/, "default location is .pi/generated-images");
  assert.equal(first.details.backend, "subscription");
  assert.equal(first.content[0].type, "text");
  assert.equal(first.content[1].type, "image");
  assert.equal(first.content[1].mimeType, "image/png");
  assert.equal(first.content[1].data, PNG_BASE64, "the tool returns the image for the model to see");

  // 2. quality defaults to auto on the subscription route, which has no low/medium/high contract of its own.
  await run({ prompt: "a heron" }, ctxFor("oauth-token"));
  assert.equal(calls.at(-1).body.quality, "auto");
  assert.equal(calls.at(-1).body.size, "1024x1024", "the tool's documented default size is sent as-is");

  // 3. An OpenAI API key wins: platform route, platform default model, no turn id.
  process.env.OPENAI_API_KEY = "sk-from-env";
  process.env.OPENAI_BASE_URL = "https://gateway.example.test/v1/";
  process.env.OPENAI_IMAGE_MODEL = "gpt-image-2";
  responseMode = "url";
  const second = await run({ prompt: "a blue heron", path: "art/heron.png" }, ctxFor("oauth-token"));
  const apiRequest = calls.at(-2);
  assert.equal(apiRequest.url, "https://gateway.example.test/v1/images/generations", "trailing slash is normalized");
  assert.equal(apiRequest.headers.get("authorization"), "Bearer sk-from-env");
  assert.equal(apiRequest.headers.get("x-codex-image-turn-id"), null, "the platform route sends no turn id");
  assert.equal(apiRequest.body.model, "gpt-image-2");
  assert.equal(apiRequest.body.quality, undefined, "no quality is forced on the platform route");
  assert.deepEqual(fs.readFileSync(second.details.savedPath), PNG_BYTES, "the downloaded url payload is saved");
  assert.equal(second.details.savedPath, path.join(temp, "art/heron.png"));
  assert.equal(second.details.backend, "api");

  // 4. A directory target keeps the generated filename.
  const third = await run({ prompt: "a moth", path: "art" }, ctxFor("oauth-token"));
  assert.match(third.details.savedPath, /^.*art[\\/]image-/);

  // 5. Paths outside the project are refused.
  await assert.rejects(() => run({ prompt: "escape", path: "../escape.png" }, ctxFor("oauth-token")), /outside the project/);
  await assert.rejects(() => run({ prompt: "escape", path: "/etc/escape.png" }, ctxFor("oauth-token")), /outside the project/);

  // 6. Credential absence and API errors explain themselves.
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_IMAGE_MODEL;
  await assert.rejects(() => run({ prompt: "no key" }, ctxFor(undefined)), /No OpenAI credentials[\s\S]*openai-codex/);
  failure = { status: 401, message: "Incorrect API key provided" };
  await assert.rejects(() => run({ prompt: "rejected" }, ctxFor("oauth-token")), /HTTP 401[\s\S]*Incorrect API key/);

  console.log("openai-image smoke: ok");
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
