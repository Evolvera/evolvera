/**
 * Smoke test for extensions/openai-image.ts.
 *
 * Mocked fetch only: no network, no credential, no charge. Proves the tool's
 * request shape, save behavior, returned image block, and error paths.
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
    calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : undefined });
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

  const loadOnce = async () => {
    const loaded = await loadExtensions([path.join(repoRoot, "extensions", "openai-image.ts")], temp);
    assert.deepEqual(loaded.errors, [], "the extension loads without error");
    return loaded.extensions[0];
  };

  // 0. Without a key the extension registers nothing: a ChatGPT login cannot reach the Images API.
  const inert = await loadOnce();
  assert.equal(inert.tools.has("generate_image_openai"), false, "no tool is registered without OPENAI_API_KEY");

  process.env.OPENAI_API_KEY = "sk-synthetic";
  const tool = (await loadOnce()).tools.get("generate_image_openai")?.definition;
  assert.ok(tool, "generate_image_openai is registered once a key is configured");
  assert.match(tool.description, /OpenAI API key/, "the description states the credential requirement");
  assert.deepEqual(tool.parameters.required, ["prompt"], "only the prompt is mandatory");

  const ctxFor = (apiKey) => ({ cwd: temp, modelRegistry: { getApiKeyForProvider: async () => apiKey } });
  const run = (params, ctx) => tool.execute("call-1", params, undefined, undefined, ctx);

  // 1. Falls back to Pi's provider credential and writes the decoded bytes.
  const first = await run({ prompt: "a red fox", size: "1024x1536", quality: "low" }, ctxFor("sk-synthetic"));
  const request = calls.at(-1);
  assert.equal(request.url, "https://api.openai.com/v1/images/generations", "the documented endpoint is called");
  assert.equal(new Headers(request.init.headers).get("authorization"), "Bearer sk-synthetic");
  assert.deepEqual(request.body, {
    model: "gpt-image-1",
    prompt: "a red fox",
    n: 1,
    size: "1024x1536",
    quality: "low",
  });
  const saved = first.details.savedPath;
  assert.ok(fs.existsSync(saved), "the image is written to disk");
  assert.deepEqual(fs.readFileSync(saved), PNG_BYTES, "the saved file holds the returned bytes");
  assert.match(path.relative(temp, saved), /^\.pi\/generated-images\/image-/, "default location is .pi/generated-images");
  assert.equal(first.content[0].type, "text");
  assert.equal(first.content[1].type, "image");
  assert.equal(first.content[1].mimeType, "image/png");
  assert.equal(first.content[1].data, PNG_BASE64, "the tool returns the image for the model to see");

  // 2. Env configuration wins, and a url payload is downloaded.
  process.env.OPENAI_API_KEY = "sk-from-env";
  process.env.OPENAI_BASE_URL = "https://gateway.example.test/v1/";
  process.env.OPENAI_IMAGE_MODEL = "gpt-image-2";
  responseMode = "url";
  const second = await run({ prompt: "a blue heron", path: "art/heron.png" }, ctxFor(undefined));
  const secondRequest = calls.at(-2);
  assert.equal(secondRequest.url, "https://gateway.example.test/v1/images/generations", "trailing slash is normalized");
  assert.equal(new Headers(secondRequest.init.headers).get("authorization"), "Bearer sk-from-env");
  assert.equal(secondRequest.body.model, "gpt-image-2");
  assert.equal(secondRequest.body.size, "1024x1024");
  assert.deepEqual(fs.readFileSync(second.details.savedPath), PNG_BYTES, "the downloaded url payload is saved");
  assert.equal(second.details.savedPath, path.join(temp, "art/heron.png"));

  // 3. A directory target keeps the generated filename.
  const third = await run({ prompt: "a moth", path: "art" }, ctxFor("sk-synthetic"));
  assert.match(third.details.savedPath, /^.*art[\\/]image-/);

  // 4. Paths outside the project are refused.
  await assert.rejects(() => run({ prompt: "escape", path: "../escape.png" }, ctxFor("sk-synthetic")), /outside the project/);
  await assert.rejects(() => run({ prompt: "escape", path: "/etc/escape.png" }, ctxFor("sk-synthetic")), /outside the project/);

  // 5. API errors explain themselves.
  failure = { status: 401, message: "Incorrect API key provided" };
  await assert.rejects(() => run({ prompt: "rejected" }, ctxFor("sk-bad")), /HTTP 401[\s\S]*Incorrect API key/);

  console.log("openai-image smoke: ok");
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
