/**
 * OpenAI (ChatGPT / GPT-Image) image generation tool.
 *
 * Registers `generate_image_openai`, the OpenAI-side counterpart of the
 * `generate_image` tool shipped by the Antigravity provider (Gemini).
 *
 * Two backends, resolved per call:
 *
 *   1. ChatGPT subscription (`openai-codex` login, no per-image API charge):
 *      POST https://chatgpt.com/backend-api/codex/images/generations
 *      The same route the Evolvera Work server uses for its Codex image
 *      provider — OAuth token as bearer, plus an `x-codex-image-turn-id` turn
 *      identifier. No `chatgpt-account-id` header is required there.
 *
 *   2. OpenAI platform API key (`OPENAI_API_KEY`): the documented
 *      POST /v1/images/generations with gpt-image-1.
 *
 * Configuration:
 *   OPENAI_API_KEY     optional; when set, the platform API is used
 *   OPENAI_BASE_URL    optional, default https://api.openai.com/v1
 *   OPENAI_IMAGE_MODEL optional, overrides the backend default model
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const CODEX_IMAGES_URL = "https://chatgpt.com/backend-api/codex/images/generations";
const DEFAULT_API_MODEL = "gpt-image-1";
// The Codex image route serves GPT-Image 2 through the subscription.
const DEFAULT_SUBSCRIPTION_MODEL = "gpt-image-2";
const DEFAULT_DIR = join(".pi", "generated-images");
const MAX_PROMPT_CHARS = 8000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const SIZES = ["1024x1024", "1536x1024", "1024x1536", "auto"] as const;
const QUALITIES = ["low", "medium", "high", "auto"] as const;

const PARAMS = Type.Object({
  prompt: Type.String({ description: "Image description." }),
  size: Type.Optional(
    Type.Unsafe<(typeof SIZES)[number]>({
      type: "string",
      enum: [...SIZES],
      description:
        `Image size. Default: ${SIZES[0]}. The ChatGPT subscription route honors 1536x1024 and 1024x1536 ` +
        "and coerces 1024x1024 to 1536x1024.",
    }),
  ),
  quality: Type.Optional(
    Type.Unsafe<(typeof QUALITIES)[number]>({
      type: "string",
      enum: [...QUALITIES],
      description: "Rendering quality. Default: auto.",
    }),
  ),
  model: Type.Optional(Type.String({ description: "Image model id, overriding the backend default." })),
  path: Type.Optional(
    Type.String({ description: "Project-relative file or directory to save the image." }),
  ),
});

type ImageParams = {
  prompt: string;
  size?: (typeof SIZES)[number];
  quality?: (typeof QUALITIES)[number];
  model?: string;
  path?: string;
};

type ImagesResponse = {
  data?: Array<{ b64_json?: unknown; url?: unknown }>;
  error?: { message?: unknown };
};

type Backend =
  | { kind: "subscription"; token: string; url: string; model: string }
  | { kind: "api"; token: string; url: string; model: string };

function apiBaseUrl(): string {
  const configured = process.env.OPENAI_BASE_URL?.trim();
  return (configured && configured.length > 0 ? configured : DEFAULT_BASE_URL).replace(/\/+$/, "");
}

/**
 * A ChatGPT subscription first: it is already paid for and costs nothing per
 * image. An explicit OPENAI_API_KEY wins, since setting one is a deliberate act.
 */
async function resolveBackend(
  requested: string | undefined,
  getApiKeyForProvider: (provider: string) => Promise<string | undefined>,
): Promise<Backend | undefined> {
  const override = requested?.trim() || process.env.OPENAI_IMAGE_MODEL?.trim();
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (apiKey) {
    return {
      kind: "api",
      token: apiKey,
      url: `${apiBaseUrl()}/images/generations`,
      model: override || DEFAULT_API_MODEL,
    };
  }
  const subscription = await getApiKeyForProvider("openai-codex");
  if (subscription) {
    return {
      kind: "subscription",
      token: subscription,
      url: CODEX_IMAGES_URL,
      model: override || DEFAULT_SUBSCRIPTION_MODEL,
    };
  }
  return undefined;
}

function defaultName(extension: string): string {
  return `image-${Date.now()}-${randomUUID().slice(0, 8)}.${extension}`;
}

/** Keeps a requested save path inside the project; Pi tools run against the workspace. */
function savePath(target: string | undefined, cwd: string, extension: string): string {
  const requested = target?.trim();
  if (!requested) return resolve(cwd, DEFAULT_DIR, defaultName(extension));
  const resolved = resolve(cwd, requested);
  const inside = relative(cwd, resolved);
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error(`Refusing to save outside the project: ${requested}`);
  }
  // A path without a file extension names a directory.
  return /\.[a-z0-9]+$/i.test(resolved) ? resolved : join(resolved, defaultName(extension));
}

function extensionFor(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  return "png";
}

function mimeTypeFor(bytes: Buffer): string {
  if (bytes.length > 12 && bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.length > 12 && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "image/png";
}

async function readPayload(entry: { b64_json?: unknown; url?: unknown }): Promise<Buffer> {
  if (typeof entry.b64_json === "string" && entry.b64_json.length > 0) {
    return Buffer.from(entry.b64_json, "base64");
  }
  if (typeof entry.url === "string" && entry.url.length > 0) {
    const response = await fetch(entry.url);
    if (!response.ok) throw new Error(`Could not download the generated image (HTTP ${response.status}).`);
    return Buffer.from(await response.arrayBuffer());
  }
  return Buffer.alloc(0);
}

export default function openaiImage(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "generate_image_openai",
    label: "Generate image (ChatGPT)",
    description:
      "Generate an image with OpenAI GPT-Image. Uses the signed-in ChatGPT subscription " +
      "(openai-codex login, no per-image API charge) or an OpenAI API key when one is set. " +
      "Saves under .pi/generated-images/ unless path is set. " +
      "Prefer this over generate_image when the user asks for ChatGPT/GPT-Image output.",
    promptSnippet: "Generate images with ChatGPT (GPT-Image)",
    promptGuidelines: [
      "Use generate_image_openai when the user asks for an image from ChatGPT, GPT-Image, or OpenAI.",
      "Use generate_image only when the user explicitly asks for Gemini output.",
    ],
    parameters: PARAMS,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const options = params as ImageParams;
      const prompt = options.prompt?.trim() ?? "";
      if (prompt.length === 0) throw new Error("A non-empty prompt is required.");
      if (prompt.length > MAX_PROMPT_CHARS) {
        throw new Error(`Prompt too long (${prompt.length} > ${MAX_PROMPT_CHARS} characters).`);
      }

      const backend = await resolveBackend(options.model, (provider) =>
        ctx.modelRegistry.getApiKeyForProvider(provider),
      );
      if (!backend) {
        throw new Error(
          "No OpenAI credentials. Log in with a ChatGPT subscription (openai-codex) or set OPENAI_API_KEY, then restart Pi.",
        );
      }

      onUpdate?.({
        content: [{ type: "text", text: `Generating image with ${backend.model}…` }],
        details: {},
      });

      const headers: Record<string, string> = {
        authorization: `Bearer ${backend.token}`,
        "content-type": "application/json",
      };
      // The Codex image route tracks a generation turn; the platform API has no such header.
      if (backend.kind === "subscription") headers["x-codex-image-turn-id"] = randomUUID();

      const response = await fetch(backend.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: backend.model,
          prompt,
          n: 1,
          size: options.size ?? SIZES[0],
          quality: options.quality ?? (backend.kind === "subscription" ? "auto" : undefined),
        }),
        ...(signal ? { signal } : {}),
      });

      const text = await response.text();
      let payload: ImagesResponse = {};
      try {
        payload = text ? (JSON.parse(text) as ImagesResponse) : {};
      } catch {
        payload = {};
      }
      if (!response.ok) {
        const detail = typeof payload.error?.message === "string" ? payload.error.message : text;
        throw new Error(`OpenAI image request failed (HTTP ${response.status}): ${detail.slice(0, 500)}`);
      }

      const entry = payload.data?.[0];
      if (!entry) throw new Error("OpenAI returned no image data.");
      const bytes = await readPayload(entry);
      if (bytes.length === 0) throw new Error("OpenAI returned an empty image.");
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`Generated image is too large (${bytes.length} bytes).`);

      const mimeType = mimeTypeFor(bytes);
      const destination = savePath(options.path, ctx.cwd, extensionFor(mimeType));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes);

      return {
        content: [
          { type: "text" as const, text: `Saved image to ${relative(ctx.cwd, destination) || destination}` },
          { type: "image" as const, data: bytes.toString("base64"), mimeType },
        ],
        details: { backend: backend.kind, model: backend.model, savedPath: destination, bytes: bytes.length },
      };
    },
  });
}
