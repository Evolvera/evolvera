/**
 * OpenAI (ChatGPT / GPT-Image) image generation tool.
 *
 * Registers `generate_image_openai` — the OpenAI-side counterpart of the
 * `generate_image` tool that ships with the Antigravity provider (Gemini).
 * The two coexist on purpose: this tool needs its own credential, so it is
 * additive instead of replacing a working tool (see README note below).
 *
 * Credential resolution, first hit wins:
 *   1. OPENAI_API_KEY environment variable
 *   2. Pi's own "openai" provider credential (ctx.modelRegistry)
 *
 * Configuration:
 *   OPENAI_API_KEY     required to generate
 *   OPENAI_BASE_URL    optional, default https://api.openai.com/v1
 *   OPENAI_IMAGE_MODEL optional, default gpt-image-1
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-image-1";
const DEFAULT_DIR = join(".pi", "generated-images");
const MAX_PROMPT_CHARS = 8000;

const SIZES = ["1024x1024", "1536x1024", "1024x1536", "auto"] as const;
const QUALITIES = ["low", "medium", "high", "auto"] as const;

const PARAMS = Type.Object({
  prompt: Type.String({ description: "Image description." }),
  size: Type.Optional(
    Type.Unsafe<(typeof SIZES)[number]>({
      type: "string",
      enum: [...SIZES],
      description: `Image size. Default: ${SIZES[0]}.`,
    }),
  ),
  quality: Type.Optional(
    Type.Unsafe<(typeof QUALITIES)[number]>({
      type: "string",
      enum: [...QUALITIES],
      description: "Rendering quality. Default: auto.",
    }),
  ),
  model: Type.Optional(
    Type.String({ description: `Image model id. Default: ${DEFAULT_MODEL}.` }),
  ),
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

function baseUrl(): string {
  const configured = process.env.OPENAI_BASE_URL?.trim();
  return (configured && configured.length > 0 ? configured : DEFAULT_BASE_URL).replace(/\/+$/, "");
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
    label: "Generate image (OpenAI)",
    description:
      "Generate an image with OpenAI GPT-Image using an OpenAI API key. " +
      "Saves under .pi/generated-images/ unless path is set. " +
      "Prefer this over generate_image when the user asks for ChatGPT/GPT-Image output.",
    promptSnippet: "Generate images via the OpenAI Images API (GPT-Image)",
    promptGuidelines: [
      "Use generate_image_openai when the user asks for an image from ChatGPT, GPT-Image, or OpenAI.",
      "Use generate_image (Gemini via Antigravity) when the user asks for Gemini output or when no OpenAI key is configured.",
    ],
    parameters: PARAMS,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const options = params as ImageParams;
      const prompt = options.prompt?.trim() ?? "";
      if (prompt.length === 0) throw new Error("A non-empty prompt is required.");
      if (prompt.length > MAX_PROMPT_CHARS) {
        throw new Error(`Prompt too long (${prompt.length} > ${MAX_PROMPT_CHARS} characters).`);
      }

      let apiKey = process.env.OPENAI_API_KEY?.trim();
      if (!apiKey) apiKey = await ctx.modelRegistry.getApiKeyForProvider("openai");
      if (!apiKey) {
        throw new Error(
          "No OpenAI credentials. Set OPENAI_API_KEY (an OpenAI API key, not a ChatGPT subscription login) and restart Pi.",
        );
      }

      const model = options.model?.trim() || process.env.OPENAI_IMAGE_MODEL?.trim() || DEFAULT_MODEL;
      onUpdate?.({ content: [{ type: "text", text: `Generating image with ${model}…` }], details: {} });

      const response = await fetch(`${baseUrl()}/images/generations`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          prompt,
          n: 1,
          size: options.size ?? SIZES[0],
          ...(options.quality ? { quality: options.quality } : {}),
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

      const mimeType = mimeTypeFor(bytes);
      const destination = savePath(options.path, ctx.cwd, extensionFor(mimeType));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes);

      return {
        content: [
          { type: "text" as const, text: `Saved image to ${relative(ctx.cwd, destination) || destination}` },
          { type: "image" as const, data: bytes.toString("base64"), mimeType },
        ],
        details: { model, savedPath: destination, bytes: bytes.length },
      };
    },
  });
}
