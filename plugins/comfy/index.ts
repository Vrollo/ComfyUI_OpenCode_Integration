/**
 * OpenCode plugin: local image generation through ComfyUI.
 *
 * Adds two tools:
 *   comfy_generate  - text-to-image on the local GPU
 *   comfy_status    - server state, installed models, output location
 *
 * Configuration: environment variables or ~/.config/opencode/comfy.json
 * (see README.md):
 *   COMFYUI_HOME, COMFYUI_PYTHON, COMFYUI_URL,
 *   COMFYUI_LOG, COMFYUI_START_TIMEOUT_MS, COMFYUI_GENERATION_TIMEOUT_MS
 */
import { Plugin } from "@opencode/plugin"
import { resolve } from "node:path"
import { describeConfig, generate, isRunning, listRenders, loadConfig, stopServer } from "./core.ts"

const IMAGE_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description:
        "What to draw. Be specific about subject, composition, lighting and style. Required unless replay_from supplies the recorded prompt.",
    },
    negative_prompt: {
      type: "string",
      description: "Things to avoid. Only used by SDXL; ignored by Z-Image.",
    },
    model: {
      type: "string",
      enum: ["z-image-turbo", "sdxl"],
      description: "Local model family. Defaults to z-image-turbo (fast, 8 steps).",
    },
    width: {
      type: "integer",
      minimum: 256,
      maximum: 2048,
      description: "Image width in pixels. Default 1024, snapped to a multiple of 16.",
    },
    height: {
      type: "integer",
      minimum: 256,
      maximum: 2048,
      description: "Image height in pixels. Default 1024, snapped to a multiple of 16.",
    },
    steps: {
      type: "integer",
      minimum: 1,
      maximum: 60,
      description: "Sampling steps. Defaults to the model's sweet spot (8 for Z-Image Turbo).",
    },
    seed: {
      type: "integer",
      description: "Random seed. Omit for a random one; reuse a seed to reproduce a result.",
    },
    seed_from: {
      type: "string",
      description:
        "Reuse the seed of an existing render: a PNG path or its .png.json sidecar (relative to the session directory), or \"last\" for the newest render in art/comfy. Ignored when seed is set.",
    },
    replay_from: {
      type: "string",
      description:
        "Re-render a previous image using its recorded prompt, negative prompt, model, size, steps and seed. Accepts a PNG, its .png.json sidecar, or \"last\". Explicit arguments override the recorded values.",
    },
    path: {
      type: "string",
      description:
        "Where to save the PNG. Relative paths resolve against the session directory. Defaults to art/comfy/ inside the session directory.",
    },
    auto_start: {
      type: "boolean",
      description: "Start the ComfyUI server if it is not running. Default true.",
    },
  },
  required: [],
  additionalProperties: false,
} as const

export default Plugin.define({
  id: "comfy-local",
  async setup(ctx) {
    const cfg = loadConfig()
    const sessionDir = ctx.location.directory
    const models = describeConfig(cfg, sessionDir)
      .models.map((model) => model.id)
      .join(", ")

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "comfy_generate",
        description: `Generate an image on the local GPU through ComfyUI (free, offline, no uploads). Models: ${models}. Slow on the first call because the model must load. Saves prompt/seed metadata with every render (PNG chunk + .json sidecar). Returns the saved PNG path; use comfy_list to browse earlier renders.`,
        input: IMAGE_SCHEMA as unknown as Record<string, unknown>,
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          const result = await generate(
            cfg,
            sessionDir,
            {
              prompt: String(input.prompt ?? ""),
              negativePrompt: input.negative_prompt ? String(input.negative_prompt) : undefined,
              model: input.model ? String(input.model) : undefined,
              width: typeof input.width === "number" ? input.width : undefined,
              height: typeof input.height === "number" ? input.height : undefined,
              steps: typeof input.steps === "number" ? input.steps : undefined,
              seed: typeof input.seed === "number" ? input.seed : undefined,
              seedFrom: input.seed_from ? String(input.seed_from) : undefined,
              replayFrom: input.replay_from ? String(input.replay_from) : undefined,
              path: input.path ? String(input.path) : undefined,
              autoStart: input.auto_start === false ? false : true,
            },
            (status) => context.progress({ status }),
          )

          const seconds = (result.durationMs / 1000).toFixed(1)
          const seedNote = result.seedFrom ? ` (reused from ${result.seedFrom})` : ""
          const lines = [
            `Generated ${result.width}x${result.height} with ${result.model} in ${seconds}s.`,
            `Seed: ${result.seed}${seedNote} | Steps: ${result.steps} | Prompt id: ${result.promptId}`,
            `Saved to: ${result.path}`,
          ]
          if (result.replayFrom) lines.push(`Replayed from: ${result.replayFrom}`)
          return { content: lines.join("\n") }
        },
      })

      editor.add({
        name: "comfy_status",
        description:
          "Report the local ComfyUI setup: whether the server is running, where it lives, which image models are installed, and where images are saved.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: true },
        execute: async () => {
          const info = describeConfig(cfg, sessionDir)
          const running = await isRunning(cfg)
          return {
            content: JSON.stringify({ ...info, running }, null, 2),
          }
        },
      })

      editor.add({
        name: "comfy_list",
        description:
          "List recent local renders, newest first, with the prompt, seed, model, size and steps recovered from their metadata. Use it to find an earlier image before reusing its seed with seed_from.",
        input: {
          type: "object",
          properties: {
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 50,
              description: "How many renders to return. Default 10.",
            },
            dir: {
              type: "string",
              description:
                "Directory to scan. Defaults to art/comfy inside the session directory, or pass an absolute path.",
            },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw) => {
          const input = raw as Record<string, unknown>
          const dir = input.dir
            ? resolve(sessionDir, String(input.dir))
            : resolve(sessionDir, "art", "comfy")
          const requested = typeof input.limit === "number" ? input.limit : 10
          const limit = Math.min(Math.max(Math.round(requested), 1), 50)
          const renders = listRenders(dir, limit)

          if (renders.length === 0) {
            return { content: `No renders found in ${dir}.` }
          }

          const lines = [`${renders.length} render(s) in ${dir}`, ""]
          for (const render of renders) {
            const model = render.model ?? "unknown model"
            const size = `${render.width ?? "?"}x${render.height ?? "?"}`
            const steps = render.steps ? `${render.steps} steps` : "? steps"
            lines.push(
              `seed ${render.seed ?? "?"} | ${model} | ${size} | ${steps} | ${new Date(render.mtimeMs).toISOString()}`,
            )
            lines.push(render.path)
            if (render.prompt) {
              const prompt =
                render.prompt.length > 160 ? `${render.prompt.slice(0, 157)}...` : render.prompt
              lines.push(`  "${prompt}"`)
            }
            lines.push("")
          }
          lines.push(
            `Reuse a seed with comfy_generate({ prompt: "...", seed_from: "<path>" }), or seed_from: "last".`,
          )
          return { content: lines.join("\n") }
        },
      })

      editor.add({
        name: "comfy_stop_server",
        description:
          "Stop the local ComfyUI server to free its VRAM. Only terminates the ComfyUI process for the configured checkout/port; it does not touch other Python processes. comfy_generate starts the server again automatically when needed.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: true },
        execute: async () => {
          const result = await stopServer(cfg)
          return {
            content: JSON.stringify(result, null, 2),
          }
        },
      })
    })
  },
})
