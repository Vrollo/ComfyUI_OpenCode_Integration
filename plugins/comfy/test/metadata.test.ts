/**
 * Metadata tests for core.ts. No GPU, no ComfyUI server needed:
 *
 *   node --experimental-strip-types --test plugins/comfy/test/metadata.test.ts
 */
import test from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import {
  ComfyProgressTracker,
  applyNegativePreset,
  applyStyle,
  candidateHomes,
  classifyImageTurnGuard,
  clearModelCatalog,
  composite,
  compositeGeometry,
  compositeOutputSize,
  compositeSplitLayout,
  compositeToneWarnings,
  COMPOSITE_TONE_THRESHOLDS,
  defaultModelForStyle,
  describeConfig,
  edit,
  ensureOutputDir,
  buildEditGraph,
  buildEnhanceGraph,
  buildGraph,
  clampMaskBox,
  cropGeometry,
  describeStylePacks,
  detectRawComfyApiAttempt,
  explicitInsertRequestText,
  explicitRemovalRequestText,
  explicitSubjectAdditionRequestText,
  explicitSubjectTileRequestText,
  findConventionalMask,
  fitSize,
  formatTimestamp,
  generate,
  idleTimeoutMsFrom,
  listControlnets,
  listLoras,
  loadConfig,
  matchesServerCommand,
  parseLoaderOptions,
  parsePsProcesses,
  parseWindowsProcessList,
  pickControlnet,
  pythonCandidates,
  queueProgressStatus,
  refreshModelCatalog,
  resolveLoras,
  resolveStylePack,
  resolveStyles,
  sanitizeSlug,
  segment,
  slugFromFilenameStem,
  slugifyPrompt,
  styleWarnings,
  imageTurnActionAllowance,
  injectPngText,
  insertSubject,
  isMaskedEditCorrectionText,
  latestUserMessageText,
  listRenders,
  mergeReplayInput,
  maskShapeWarnings,
  normalizeMaskShapes,
  pickUpscaler,
  pngSize,
  readPngText,
  outputPathFor,
  pixelateDimensions,
  pixelateToolParams,
  posterize,
  posterizeLut,
  posterizeToolParams,
  readRenderInfo,
  readRenderMetadata,
  remove,
  resolveImageSource,
  resolveOutputConfig,
  resolveReplaySource,
  resolveSlugConfig,
  resolveSubjectInsertRoute,
  shortApprovalText,
  resolveSubjectTileMode,
  resolveSize,
  resolveUpscaleSource,
  subjectTileDimensions,
  subjectTilePlan,
  upscaleIsTiled,
} from "../core.ts"
import type { ComfyConfig, RenderInfo } from "../core.ts"

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)])
}

function minimalPng(extra?: Buffer): Buffer {
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", Buffer.alloc(13)),
    ...(extra ? [extra] : []),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

function sizedPng(width: number, height: number): Buffer {
  const png = Buffer.from(minimalPng())
  png.writeUInt32BE(width, 16)
  png.writeUInt32BE(height, 20)
  return png
}

function textChunk(keyword: string, text: string): Buffer {
  return chunk("tEXt", Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.alloc(1), Buffer.from(text, "latin1")]))
}

test("PNG iTXt roundtrip keeps UTF-8 text and the original chunks", () => {
  const prompt = "café — señorita with 日本語 hair tips"
  const png = minimalPng()
  const injected = injectPngText(png, "comfy_local", prompt)

  assert.deepEqual(readPngText(injected).comfy_local, prompt)
  assert.equal(readPngText(injected).comfy_local.length > 0, true)

  // Signature + IHDR + iTXt + IEND, with IHDR untouched.
  assert.deepEqual(injected.subarray(0, 8), SIGNATURE)
  assert.equal(injected.readUInt32BE(8), 13)
  assert.equal(injected.toString("latin1", 12, 16), "IHDR")
  assert.equal(injected.toString("latin1", injected.length - 8, injected.length - 4), "IEND")
})

test("readPngText ignores non-PNG input", () => {
  assert.deepEqual(readPngText(Buffer.from("not a png")), {})
  assert.equal(injectPngText(Buffer.from("nope"), "k", "v").toString(), "nope")
})

test("bare render/mask names resolve from output dirs and metadata reader works", () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-resolve-output-"))
  const session2 = mkdtempSync(join(tmpdir(), "comfy-resolve-config-"))
  try {
    const outDir = join(session, "art", "comfy")
    mkdirSync(outDir, { recursive: true })
    const png = join(outDir, "20261216-120000-000-fox.png")
    writeFileSync(png, minimalPng())
    writeFileSync(
      `${png}.json`,
      JSON.stringify({ seed: 42, prompt: "output dir render", model: "sdxl" }),
    )

    assert.equal(resolveImageSource(session, "20261216-120000-000-fox.png"), png)
    assert.equal(resolveImageSource(session, "20261216-120000-000-fox.png.json"), png)
    const replay = resolveReplaySource(session, "20261216-120000-000-fox.png.json")
    assert.equal(replay.seed, 42)
    assert.equal(replay.prompt, "output dir render")

    const byPng = readRenderMetadata(session, "20261216-120000-000-fox.png")
    assert.equal(byPng.path, png)
    assert.equal(byPng.sidecarPath, `${png}.json`)
    assert.equal(byPng.sidecar?.prompt, "output dir render")
    assert.equal(byPng.sidecar?.seed, 42)
    const bySidecar = readRenderMetadata(session, "20261216-120000-000-fox.png.json")
    assert.equal(bySidecar.sidecar?.prompt, "output dir render")
    const latest = readRenderMetadata(session, "last")
    assert.equal(latest.info.seed, 42)

    const nestedDir = join(outDir, "local_ai_test")
    mkdirSync(nestedDir, { recursive: true })
    const nested = join(nestedDir, "nested-beach.png")
    writeFileSync(nested, minimalPng())
    assert.equal(resolveImageSource(session, "nested-beach.png"), nested)
    assert.equal(resolveImageSource(session, "nested-beach"), nested)
    assert.equal(readRenderMetadata(session, "nested-beach.png").path, nested)

    const masksDir = join(session, "art", "masks")
    mkdirSync(masksDir, { recursive: true })
    const mask = join(masksDir, "object-mask.png")
    writeFileSync(mask, minimalPng())
    assert.equal(resolveImageSource(session, "object-mask.png", "mask"), mask)
    assert.throws(
      () => resolveImageSource(session, "missing-render.png"),
      /also checked .*art\/comfy/,
    )

    // Configured project outputDir also participates in bare-name lookup.
    const configuredDir = join(session2, "assets", "hero")
    mkdirSync(configuredDir, { recursive: true })
    mkdirSync(join(session2, ".opencode"), { recursive: true })
    writeFileSync(join(session2, ".opencode", "comfy.json"), JSON.stringify({ outputDir: "assets/hero" }))
    const hero = join(configuredDir, "hero.png")
    writeFileSync(hero, minimalPng())
    writeFileSync(`${hero}.json`, JSON.stringify({ seed: 99, prompt: "hero render", model: "flux2" }))
    assert.equal(resolveImageSource(session2, "hero.png"), hero)
    assert.equal(readRenderMetadata(session2, "last").sidecar?.prompt, "hero render")
  } finally {
    rmSync(session, { recursive: true, force: true })
    rmSync(session2, { recursive: true, force: true })
  }
})

test("readRenderInfo prefers the sidecar, then the PNG chunk, then the filename", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-meta-"))
  try {
    const pngPath = join(dir, "1000-111.png")
    writeFileSync(
      pngPath,
      injectPngText(minimalPng(), "comfy_local", JSON.stringify({ seed: 111, prompt: "from chunk" })),
    )

    // No sidecar yet: the PNG chunk wins.
    let info = readRenderInfo(pngPath)
    assert.equal(info?.seed, 111)
    assert.equal(info?.prompt, "from chunk")
    assert.equal(info?.source, "metadata")

    // Sidecar beats the chunk.
    writeFileSync(`${pngPath}.json`, JSON.stringify({ seed: 222, prompt: "from sidecar", model: "sdxl" }))
    info = readRenderInfo(pngPath)
    assert.equal(info?.seed, 222)
    assert.equal(info?.prompt, "from sidecar")
    assert.equal(info?.model, "sdxl")

    // No sidecar, no chunk: the filename suffix supplies the seed.
    const bare = join(dir, "2000-333.png")
    writeFileSync(bare, minimalPng())
    info = readRenderInfo(bare)
    assert.equal(info?.seed, 333)
    assert.equal(info?.source, "filename")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readRenderInfo recovers seed and prompt from ComfyUI's own workflow chunk", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-graph-"))
  try {
    const graph = {
      "1": { class_type: "UNETLoader", inputs: { unet_name: "z_image_turbo_bf16.safetensors" } },
      "4": { class_type: "CLIPTextEncode", inputs: { text: "a brass diving helmet" } },
      "5": { class_type: "ConditioningZeroOut", inputs: {} },
      "8": {
        class_type: "KSampler",
        inputs: { seed: 424242, steps: 8, width: 768, height: 768 },
      },
    }
    const pngPath = join(dir, "3000-999.png")
    writeFileSync(pngPath, minimalPng(textChunk("prompt", JSON.stringify(graph))))

    const info = readRenderInfo(pngPath)
    assert.equal(info?.seed, 424242)
    assert.equal(info?.prompt, "a brass diving helmet")
    assert.equal(info?.model, "z-image-turbo")
    assert.equal(info?.steps, 8)
    assert.equal(info?.source, "comfyui")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readRenderInfo accepts a sidecar JSON passed directly", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-sidecar-"))
  try {
    const sidecarPath = join(dir, "4000-555.png.json")
    writeFileSync(sidecarPath, JSON.stringify({ seed: 555, prompt: "sidecar only", model: "sdxl" }))
    const info = readRenderInfo(sidecarPath)
    assert.equal(info?.seed, 555)
    assert.equal(info?.prompt, "sidecar only")
    assert.equal(info?.model, "sdxl")
    assert.equal(info?.source, "metadata")
    assert.equal(info?.file, "4000-555.png")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("mergeReplayInput keeps explicit fields and fills the rest from metadata", () => {
  const replay: RenderInfo = {
    path: "/tmp/a.png",
    file: "a.png",
    mtimeMs: 0,
    source: "metadata",
    prompt: "recorded prompt",
    negativePrompt: "blurry",
    model: "sdxl",
    width: 768,
    height: 768,
    steps: 25,
    seed: 7,
  }

  const filled = mergeReplayInput({ prompt: "" }, replay)
  assert.equal(filled.prompt, "recorded prompt")
  assert.equal(filled.negativePrompt, "blurry")
  assert.equal(filled.model, "sdxl")
  assert.equal(filled.width, 768)
  assert.equal(filled.height, 768)
  assert.equal(filled.steps, 25)

  const explicit = mergeReplayInput(
    { prompt: "mine", width: 512, model: "z-image-turbo" },
    replay,
  )
  assert.equal(explicit.prompt, "mine")
  assert.equal(explicit.width, 512)
  assert.equal(explicit.model, "z-image-turbo")
  assert.equal(explicit.height, 768, "unset fields still come from the replay")
  assert.equal(explicit.negativePrompt, "blurry")

  assert.deepEqual(mergeReplayInput({ prompt: "x" }), { prompt: "x" })
})

test("resolveReplaySource accepts a sidecar, resolves \"last\", and rejects bad input", () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-replay-"))
  try {
    const outDir = join(sessionDir, "art", "comfy")
    mkdirSync(outDir, { recursive: true })
    const pngPath = join(outDir, "5000-77.png")
    const sidecarPath = `${pngPath}.json`
    writeFileSync(pngPath, minimalPng())
    writeFileSync(
      sidecarPath,
      JSON.stringify({ seed: 77, prompt: "recorded", model: "sdxl", width: 640, height: 640, steps: 20 }),
    )

    const latest = resolveReplaySource(sessionDir, "last")
    assert.equal(latest.seed, 77)
    assert.equal(latest.prompt, "recorded")
    assert.equal(latest.width, 640)

    const viaSidecar = resolveReplaySource(sessionDir, "art/comfy/5000-77.png.json")
    assert.equal(viaSidecar.seed, 77)

    assert.throws(() => resolveReplaySource(sessionDir, "art/comfy/missing.png"), /not found/)
    const bareName = resolveReplaySource(sessionDir, "5000-77.png")
    assert.equal(bareName.seed, 77)

    const emptySidecar = join(outDir, "6000-88.png.json")
    writeFileSync(emptySidecar, JSON.stringify({ seed: 88 }))
    assert.throws(() => resolveReplaySource(sessionDir, emptySidecar), /No prompt recorded/)
  } finally {
    rmSync(sessionDir, { recursive: true, force: true })
  }
})

test("listRenders sorts newest first and honours the limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-list-"))
  try {
    const files = ["1000-1.png", "2000-2.png", "3000-3.png"]
    files.forEach((name, index) => {
      const path = join(dir, name)
      writeFileSync(path, minimalPng())
      const seconds = 1_700_000_000 + index * 60
      utimesSync(path, seconds, seconds)
    })
    writeFileSync(join(dir, "notes.txt"), "ignored")

    const all = listRenders(dir)
    assert.deepEqual(all.map((render) => render.file), ["3000-3.png", "2000-2.png", "1000-1.png"])
    assert.deepEqual(all.map((render) => render.seed), [3, 2, 1])

    assert.equal(listRenders(dir, 1)[0]?.file, "3000-3.png")
    assert.equal(listRenders(dir, 10, 1)[0]?.file, "2000-2.png")
    assert.deepEqual(listRenders(join(dir, "missing")), [])

    // Optional query matches filename, prompt, model, seed, kind and path.
    writeFileSync(
      join(dir, "2000-2.png.json"),
      JSON.stringify({ seed: 2, prompt: "red fox in a misty forest", model: "flux3" }),
    )
    assert.deepEqual(listRenders(dir, 10, 0, "2000").map((render) => render.file), ["2000-2.png"])
    assert.deepEqual(listRenders(dir, 10, 0, "red fox").map((render) => render.file), ["2000-2.png"])
    assert.deepEqual(listRenders(dir, 10, 0, "FLUX3").map((render) => render.file), ["2000-2.png"])
    assert.deepEqual(listRenders(dir, 10, 0, "no-such-thing"), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function pngWithSize(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24)
  SIGNATURE.copy(buf, 0)
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

test("pngSize reads the IHDR dimensions and rejects non-PNG data", () => {
  assert.deepEqual(pngSize(pngWithSize(256, 512)), { width: 256, height: 512 })
  assert.equal(pngSize(Buffer.from("not a png at all")), undefined)
  assert.equal(pngSize(Buffer.alloc(0)), undefined)
})

test("resolveUpscaleSource accepts a PNG, its sidecar, and \"last\"", () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-upscale-"))
  try {
    const outDir = join(sessionDir, "art", "comfy")
    mkdirSync(outDir, { recursive: true })
    const pngPath = join(outDir, "7000-11.png")
    writeFileSync(pngPath, pngWithSize(256, 256))
    writeFileSync(`${pngPath}.json`, JSON.stringify({ seed: 11, prompt: "x" }))

    assert.equal(resolveUpscaleSource(sessionDir, "art/comfy/7000-11.png"), pngPath)
    assert.equal(resolveUpscaleSource(sessionDir, "art/comfy/7000-11.png.json"), pngPath)
    assert.equal(resolveUpscaleSource(sessionDir, "last"), pngPath)

    assert.throws(() => resolveUpscaleSource(sessionDir, "art/comfy/missing.png"), /not found/)
    const notPng = join(outDir, "8000-12.png")
    writeFileSync(notPng, "not really a png")
    assert.throws(() => resolveUpscaleSource(sessionDir, notPng), /Not a PNG/)
  } finally {
    rmSync(sessionDir, { recursive: true, force: true })
  }
})

test("pickUpscaler prefers the RealESRGAN matching the factor", () => {
  const home = mkdtempSync(join(tmpdir(), "comfy-models-"))
  try {
    const dir = join(home, "models", "upscale_models")
    mkdirSync(dir, { recursive: true })
    const cfg = { home } as ComfyConfig

    assert.throws(() => pickUpscaler(cfg, undefined, 4), /No upscale models/)

    writeFileSync(join(dir, "RealESRGAN_x4plus.pth"), "")
    writeFileSync(join(dir, "RealESRGAN_x2plus.pth"), "")
    writeFileSync(join(dir, "put_esrgan_and_other_upscale_models_here"), "")

    assert.equal(pickUpscaler(cfg, undefined, 4), "RealESRGAN_x4plus.pth")
    assert.equal(pickUpscaler(cfg, undefined, 2), "RealESRGAN_x2plus.pth")
    assert.equal(pickUpscaler(cfg, "realesrgan_x2plus.pth", 4), "RealESRGAN_x2plus.pth")
    assert.throws(() => pickUpscaler(cfg, "nope.pth", 4), /Unknown upscale model/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("upscaled renders are identifiable and refused by replay_from", () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-upscale-meta-"))
  try {
    const outDir = join(sessionDir, "art", "comfy")
    mkdirSync(outDir, { recursive: true })
    const source = join(outDir, "9000-21.png")
    writeFileSync(source, pngWithSize(256, 256))

    const upscaled = join(outDir, "9000-21-4x.png")
    writeFileSync(upscaled, pngWithSize(1024, 1024))
    writeFileSync(
      `${upscaled}.json`,
      JSON.stringify({
        seed: 21,
        prompt: "recorded",
        model: "z-image-turbo",
        width: 1024,
        height: 1024,
        steps: 0,
        kind: "upscale",
        upscale: { model: "RealESRGAN_x4plus.pth", from: source, factor: 4, tiled: true },
      }),
    )

    const info = readRenderInfo(upscaled)
    assert.equal(info?.kind, "upscale")
    assert.equal(info?.upscale?.factor, 4)
    assert.equal(info?.upscale?.model, "RealESRGAN_x4plus.pth")
    assert.equal(info?.upscale?.tiled, true)

    assert.throws(() => resolveReplaySource(sessionDir, upscaled), /is an upscaled render/)
  } finally {
    rmSync(sessionDir, { recursive: true, force: true })
  }
})

test("upscaleIsTiled flags sources over 512 px for ComfyUI's internal tile loop", () => {
  assert.equal(upscaleIsTiled(512, 512), false)
  assert.equal(upscaleIsTiled(513, 512), true)
  assert.equal(upscaleIsTiled(512, 2048), true)
  assert.equal(upscaleIsTiled(2048, 2048), true)
})

test("fitSize keeps the aspect ratio when a request exceeds the model cap", () => {
  assert.deepEqual(fitSize(1024, 512, 8, 2048), { width: 1024, height: 512 })
  assert.deepEqual(fitSize(2048, 2048, 16, 2048), { width: 2048, height: 2048 })

  // 4x of 1024x512 is a 2:1 request of 4096x2048; the 2048 cap halves it.
  assert.deepEqual(fitSize(4096, 2048, 8, 2048), { width: 2048, height: 1024 })
  assert.deepEqual(fitSize(4096, 2048, 16, 2048), { width: 2048, height: 1024 })

  // Portraits behave the same way.
  assert.deepEqual(fitSize(2048, 4096, 8, 2048), { width: 1024, height: 2048 })

  // Odd sizes snap to the model's multiple.
  assert.deepEqual(fitSize(1000, 513, 8, 2048), { width: 1000, height: 512 })
  assert.deepEqual(fitSize(1000, 513, 16, 2048), { width: 1008, height: 512 })

  // Never below the 256 floor.
  assert.deepEqual(fitSize(64, 64, 8, 2048), { width: 256, height: 256 })
})

test("applyStyle prepends for Z-Image and appends for SDXL", () => {
  const z = applyStyle("anime", "z-image-turbo", "a motorcycle at night", "blurry")
  assert.equal(z.prompt, "An anime-style illustration of a motorcycle at night")
  assert.equal(z.negativePrompt, "blurry")
  assert.equal(z.style, "anime")

  const x = applyStyle("anime", "sdxl", "a motorcycle at night, ", "blurry, watermark")
  assert.match(x.prompt, /^a motorcycle at night, anime, cel shading/)
  assert.match(x.negativePrompt, /^blurry, watermark, photo, photorealistic, 3d render$/)
  assert.equal(x.style, "anime")

  assert.throws(() => applyStyle("nope", "sdxl", "x", ""), /Unknown style/)
})

test("applyStyle merges negatives without dropping or duplicating the user's", () => {
  const result = applyStyle("photoreal", "sdxl", "a cabin", "cartoon, blurry")
  assert.equal(result.negativePrompt, "cartoon, blurry, illustration, painting, 3d render, cgi")
})

test("resolveSize uses aspect presets, scales one side, and prefers explicit sizes", () => {
  assert.deepEqual(resolveSize({ aspect: "banner" }, 16, 2048), { width: 1920, height: 432 })
  assert.deepEqual(resolveSize({ aspect: "wide" }, 16, 2048), { width: 1536, height: 512 })

  const scaled = resolveSize({ aspect: "portrait", width: 1024 }, 16, 2048)
  assert.equal(scaled.width, 1024)
  assert.ok(scaled.height > 1024)

  assert.deepEqual(resolveSize({ aspect: "banner", width: 800, height: 600 }, 8, 2048), {
    width: 800,
    height: 600,
  })
  assert.throws(() => resolveSize({ aspect: "nope" }, 8, 2048), /Unknown aspect/)
})

test("slugMaxLength caps prompt-derived slugs via project config or env", () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-slug-config-"))
  try {
    const configDir = join(session, ".opencode")
    mkdirSync(configDir, { recursive: true })
    const shared = join(configDir, "comfy.json")
    const local = join(configDir, "comfy.local.json")

    assert.equal(resolveSlugConfig(session, {}).maxLength, 40)
    assert.equal(resolveSlugConfig(session, { COMFYUI_SLUG_MAX_LENGTH: "28" }).maxLength, 28)
    assert.equal(resolveSlugConfig(session, { COMFYUI_SLUG_MAX_LENGTH: "28" }).source, "env")

    writeFileSync(shared, JSON.stringify({ slugMaxLength: 32 }))
    assert.equal(resolveSlugConfig(session, { COMFYUI_SLUG_MAX_LENGTH: "28" }).maxLength, 32)
    assert.equal(resolveSlugConfig(session, {}).source, "project")

    writeFileSync(local, JSON.stringify({ slugMaxLength: 24 }))
    const localConfig = resolveSlugConfig(session, { COMFYUI_SLUG_MAX_LENGTH: "28" })
    assert.equal(localConfig.maxLength, 24)
    assert.equal(localConfig.source, "project-local")

    writeFileSync(local, JSON.stringify({ slugMaxLength: 2 }))
    const fallback = resolveSlugConfig(session, {})
    assert.equal(fallback.maxLength, 32)
    assert.match(fallback.error ?? "", /slugMaxLength must be a number between 16 and 120/)

    const longPrompt = "wide-panoramic-split-photorealism-top-half-illustrated-sunset"
    assert.equal(slugifyPrompt(longPrompt), "wide-panoramic-split-photorealism-top")
    assert.equal(slugifyPrompt(longPrompt, 24), "wide-panoramic-split")
    assert.ok(sanitizeSlug(longPrompt, 24).length <= 24)
  } finally {
    rmSync(session, { recursive: true, force: true })
  }
})

test("subjectTileMode precedence supports fallback default, env/project direct and per-call overrides", () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-subject-mode-"))
  try {
    const configDir = join(session, ".opencode")
    mkdirSync(configDir, { recursive: true })
    const shared = join(configDir, "comfy.json")
    const local = join(configDir, "comfy.local.json")

    assert.deepEqual(resolveSubjectTileMode(session, {}), {
      mode: "fallback",
      source: "default",
    })
    assert.deepEqual(resolveSubjectTileMode(session, { COMFYUI_SUBJECT_TILE_MODE: "direct" }), {
      mode: "direct",
      source: "env",
    })
    assert.equal(resolveSubjectInsertRoute(session, { env: {} }).mode, "fallback")
    assert.deepEqual(
      resolveSubjectInsertRoute(session, { preferSubjectTile: true, env: {} }),
      { mode: "direct", source: "option" },
    )
    assert.deepEqual(
      resolveSubjectInsertRoute(session, {
        preferSubjectTile: false,
        env: { COMFYUI_SUBJECT_TILE_MODE: "direct" },
      }),
      { mode: "fallback", source: "option" },
    )

    writeFileSync(shared, JSON.stringify({ subjectTileMode: "direct" }))
    const project = resolveSubjectTileMode(session, { COMFYUI_SUBJECT_TILE_MODE: "fallback" })
    assert.equal(project.mode, "direct")
    assert.equal(project.source, "project")
    assert.equal(project.file, shared)
    assert.equal(resolveSubjectInsertRoute(session, { preferSubjectTile: false, env: {} }).mode, "fallback")
    const status = describeConfig(
      {
        home: "/nonexistent",
        python: "/nonexistent/python",
        baseUrl: "http://127.0.0.1:1",
        logFile: join(session, "comfy.log"),
        startTimeoutMs: 1000,
        generationTimeoutMs: 5000,
        idleTimeoutMs: 0,
        keepOutput: true,
        source: "env",
      } as ComfyConfig,
      session,
    )
    assert.equal(status.subjectTileMode, "direct")
    assert.equal(status.subjectTileModeSource, "project")
    assert.equal(status.subjectTileModeFile, shared)

    writeFileSync(local, JSON.stringify({ subjectTileMode: "fallback" }))
    const localMode = resolveSubjectTileMode(session, { COMFYUI_SUBJECT_TILE_MODE: "direct" })
    assert.equal(localMode.mode, "fallback")
    assert.equal(localMode.source, "project-local")
    assert.equal(localMode.file, local)

    // Invalid config reports an error and falls back to the next valid level/default.
    writeFileSync(local, JSON.stringify({ subjectTileMode: "sometimes" }))
    const fallback = resolveSubjectTileMode(session, {})
    assert.equal(fallback.mode, "direct")
    assert.equal(fallback.source, "project")
    assert.match(fallback.error ?? "", /subjectTileMode must be "fallback" or "direct"/)

    writeFileSync(shared, JSON.stringify({ subjectTileMode: "nope" }))
    const invalidAll = resolveSubjectTileMode(session, { COMFYUI_SUBJECT_TILE_MODE: "weird" })
    assert.equal(invalidAll.mode, "fallback")
    assert.equal(invalidAll.source, "default")
    assert.match(invalidAll.error ?? "", /subjectTileMode must be/)
    assert.match(invalidAll.error ?? "", /COMFYUI_SUBJECT_TILE_MODE must be/)
  } finally {
    rmSync(session, { recursive: true, force: true })
  }
})

test("edit direct subject-tile mode redirects before any render and honors per-call overrides", async () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-edit-direct-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-edit-direct-home-"))
  const prevEnv = process.env.COMFYUI_SUBJECT_TILE_MODE
  delete process.env.COMFYUI_SUBJECT_TILE_MODE
  try {
    const fakePython = join(home, "fake-python")
    writeFileSync(
      fakePython,
      [
        "#!/usr/bin/env node",
        "console.log(JSON.stringify({ width: 1920, height: 432, maskPixels: 81000, bounds: [100, 235, 550, 415] }));",
      ].join("\n"),
    )
    chmodSync(fakePython, 0o755)
    const cfg = {
      home,
      python: fakePython,
      baseUrl: "http://127.0.0.1:1",
      logFile: join(home, "comfy.log"),
      startTimeoutMs: 1000,
      generationTimeoutMs: 5000,
      idleTimeoutMs: 0,
      keepOutput: true,
      source: "env",
    } as ComfyConfig
    writeFileSync(join(session, "banner.png"), sizedPng(1920, 432))
    writeFileSync(join(session, "banner_mask.png"), sizedPng(1920, 432))

    // Default fallback mode is unchanged: without a prompt it reaches the normal edit validation, not the redirect.
    await assert.rejects(
      () => edit(cfg, session, { from: "banner.png", mask: "banner_mask.png" }),
      /A prompt is required/,
    )

    // Per-call opt-in redirects to comfy_subject_tile with the verified target bounds and tile size.
    await assert.rejects(
      () =>
        edit(cfg, session, {
          from: "banner.png",
          mask: "banner_mask.png",
          prompt: "add a manta ray",
          preferSubjectTile: true,
        }),
      (error: Error) => {
        assert.match(error.message, /DIRECT_SUBJECT_TILE/)
        assert.match(error.message, /source \(option\)|source: option|\(option\)/)
        assert.match(error.message, /comfy_subject_tile\(\{ from:/)
        assert.match(error.message, /x=100, y=235, width=450, height=180/)
        assert.match(error.message, /640x256/)
        assert.match(error.message, /prefer_subject_tile: false/)
        return true
      },
    )

    // Project config direct redirects masked comfy_edit without a per-call flag.
    mkdirSync(join(session, ".opencode"), { recursive: true })
    writeFileSync(
      join(session, ".opencode", "comfy.json"),
      JSON.stringify({ subjectTileMode: "direct" }),
    )
    await assert.rejects(
      () => edit(cfg, session, { from: "banner.png", mask: "banner_mask.png", prompt: "add a manta ray" }),
      (error: Error) => {
        assert.match(error.message, /DIRECT_SUBJECT_TILE/)
        assert.match(error.message, /project/)
        return true
      },
    )

    // mask_box without a verified mask PNG returns the box-union -> comfy_mask guidance.
    writeFileSync(join(session, "boxbase.png"), sizedPng(1920, 432))
    await assert.rejects(
      () =>
        edit(cfg, session, {
          from: "boxbase.png",
          maskBox: { x: 100, y: 235, width: 450, height: 180 },
          prompt: "add a manta ray",
        }),
      (error: Error) => {
        assert.match(error.message, /DIRECT_SUBJECT_TILE/)
        assert.match(error.message, /needs a verified target mask PNG/)
        assert.match(error.message, /x=100\.\.549, y=235\.\.414/)
        assert.match(error.message, /comfy_subject_tile/)
        return true
      },
    )
    // Direct config also blocks a no-mask edit (prevents accidental unmasked redraw).
    await assert.rejects(
      () =>
        edit(cfg, session, {
          from: "boxbase.png",
          prompt: "add a manta ray",
        }),
      (error: Error) => {
        assert.match(error.message, /DIRECT_SUBJECT_TILE/)
        assert.match(error.message, /requires a verified target mask PNG/)
        return true
      },
    )

    // Explicit prefer_subject_tile:false overrides direct config for a deliberate masked edit.
    await assert.rejects(
      () =>
        edit(cfg, session, {
          from: "banner.png",
          mask: "banner_mask.png",
          preferSubjectTile: false,
        }),
      /A prompt is required/,
    )

    // Unmasked edits (explicit mask:none) and comfy_remove mode still pass through direct config.
    await assert.rejects(
      () => edit(cfg, session, { from: "banner.png", mask: "none", prompt: "polish the sky" }),
      // Reaching server upload/validation (not the direct redirect) proves routing did not block it.
      (error: Error) => {
        assert.doesNotMatch(error.message, /DIRECT_SUBJECT_TILE/)
        return true
      },
    )
    await assert.rejects(
      () => edit(cfg, session, { from: "banner.png", mask: "banner_mask.png", mode: "remove" }),
      (error: Error) => {
        assert.doesNotMatch(error.message, /DIRECT_SUBJECT_TILE/)
        return true
      },
    )
  } finally {
    if (prevEnv === undefined) delete process.env.COMFYUI_SUBJECT_TILE_MODE
    else process.env.COMFYUI_SUBJECT_TILE_MODE = prevEnv
    rmSync(session, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("outputPathFor uses timestamp-slug defaults and batch suffixes", () => {
  const stamp = new Date(2026, 11, 15, 19, 30, 12, 347).getTime()
  assert.equal(
    outputPathFor(undefined, "/art", "red-fox-forest", ".png", 0, 1, stamp),
    "/art/20261215-193012-347-red-fox-forest.png",
  )
  assert.equal(
    outputPathFor(undefined, "/art", "red-fox-forest", ".png", 0, 3, stamp),
    "/art/20261215-193012-347-red-fox-forest-01.png",
  )
  assert.equal(
    outputPathFor(undefined, "/art", "red-fox-forest", ".png", 2, 3, stamp),
    "/art/20261215-193012-347-red-fox-forest-03.png",
  )

  assert.equal(outputPathFor("out/foo.png", "/art", "red-fox", ".png", 0, 1), "out/foo.png")
  assert.equal(outputPathFor("out/foo.png", "/art", "red-fox", ".png", 1, 2), "out/foo-02.png")
  assert.equal(outputPathFor("out/foo", "/art", "red-fox", ".png", 0, 2), "out/foo-01.png")
})

test("prompt and timestamp helpers build safe meaningful slugs", () => {
  const stamp = new Date(2026, 11, 15, 19, 30, 12, 347).getTime()
  assert.equal(formatTimestamp(stamp), "20261215-193012-347")
  assert.equal(
    slugifyPrompt("a red fox sitting in a misty pine forest at dawn"),
    "red-fox-misty-pine-forest-dawn",
  )
  assert.equal(slugifyPrompt("A red fox sitting in a misty pine forest, detailed, 8k"), "red-fox-misty-pine-forest")
  assert.match(slugifyPrompt("日本語の猫"), /^image-[0-9a-f]{6}$/)
  assert.equal(sanitizeSlug("Red Fox / Sunset"), "red-fox-sunset")
  assert.equal(slugFromFilenameStem("20261215-193012-347-red-fox-forest"), "red-fox-forest")
  assert.equal(slugFromFilenameStem("20261215-193012-347-red-fox-forest-edit"), "red-fox-forest")
  assert.equal(slugFromFilenameStem("5000-42"), undefined)

  const dir = mkdtempSync(join(tmpdir(), "comfy-legacy-seed-"))
  try {
    const old = join(dir, "2000-333.png")
    writeFileSync(old, minimalPng())
    assert.equal(readRenderInfo(old)?.seed, 333)
    const newStyle = join(dir, "20261215-193012-347-red-fox-forest.png")
    writeFileSync(newStyle, minimalPng())
    assert.equal(readRenderInfo(newStyle)?.seed, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("clampMaskBox keeps coordinates inside the image", () => {
  assert.deepEqual(clampMaskBox({ x: 10, y: 20, width: 100, height: 50 }, 1024, 512), {
    x: 10,
    y: 20,
    width: 100,
    height: 50,
  })
  assert.deepEqual(clampMaskBox({ x: -10, y: -5, width: 100, height: 50 }, 1024, 512), {
    x: 0,
    y: 0,
    width: 90,
    height: 45,
  })
  assert.deepEqual(clampMaskBox({ x: 1000, y: 500, width: 100, height: 50 }, 1024, 512), {
    x: 1000,
    y: 500,
    width: 24,
    height: 12,
  })
  assert.throws(() => clampMaskBox({ x: 2000, y: 0, width: 10, height: 10 }, 1024, 512), /outside/)
  assert.throws(() => clampMaskBox({ x: 0, y: 0, width: 0, height: 10 }, 1024, 512), /positive/)
})

test("normalizeMaskShapes validates boxes, ellipses and polygons", () => {
  assert.deepEqual(
    normalizeMaskShapes([
      { type: "box", x: 10, y: 20, width: 30, height: 40 },
      { type: "rectangle", op: "subtract", x: 0, y: 0, width: 5, height: 6 },
      { type: "ellipse", x: 1.5, y: 2.5, width: 10, height: 12 },
      { type: "polygon", points: [[0, 0], [10, 0], [5, 5]] },
      { type: "polygon", op: "subtract", points: [{ x: 1, y: 1 }, { x: 3, y: 1 }, { x: 2, y: 3 }] },
    ]),
    [
      { type: "box", op: "add", x: 10, y: 20, width: 30, height: 40 },
      { type: "box", op: "subtract", x: 0, y: 0, width: 5, height: 6 },
      { type: "ellipse", op: "add", x: 1.5, y: 2.5, width: 10, height: 12 },
      { type: "polygon", op: "add", points: [[0, 0], [10, 0], [5, 5]] },
      { type: "polygon", op: "subtract", points: [[1, 1], [3, 1], [2, 3]] },
    ],
  )
  assert.deepEqual(normalizeMaskShapes(undefined), [])
  assert.throws(() => normalizeMaskShapes("box"), /must be an array/)
  assert.throws(() => normalizeMaskShapes([{ type: "star" }]), /box, rectangle, ellipse or polygon/)
  assert.throws(
    () => normalizeMaskShapes([{ type: "box", x: 0, y: 0, width: 0, height: 4 }]),
    /width and height must be positive/,
  )
  assert.throws(
    () => normalizeMaskShapes([{ type: "ellipse", x: 0, y: 0, width: 4, height: 4, op: "xor" }]),
    /op must be add or subtract/,
  )
  assert.throws(
    () => normalizeMaskShapes([{ type: "polygon", points: [[0, 0], [1, 1]] }]),
    /at least 3/,
  )
  assert.throws(
    () => normalizeMaskShapes([{ type: "polygon", points: [[0, 0], [1, "x"], [2, 2]] }]),
    /finite numbers/,
  )
})

test("maskShapeWarnings flags corner/width-height mix-ups that extend past the image", () => {
  const cornerMixUp = normalizeMaskShapes([
    { type: "box", x: 100, y: 225, width: 550, height: 375 },
  ])
  const warnings = maskShapeWarnings(cornerMixUp, 1920, 432)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /extends outside the 1920x432 image/)
  assert.match(warnings[0], /from 100, 225, 550, 375/)
  assert.match(warnings[0], /width=x2-x1, height=y2-y1/)

  const corners = normalizeMaskShapes([
    { type: "box", x: 100, y: 225, width: 450, height: 150 },
  ])
  assert.deepEqual(maskShapeWarnings(corners, 1920, 432), [])
})

test("buildEditGraph chains multiple mask boxes as a union", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const graph = buildEditGraph(cfg, "sdxl", {
    image: "uploaded.png",
    prompt: "clean sky",
    negativePrompt: "",
    width: 1920,
    height: 384,
    steps: 20,
    seed: 1,
    strength: 0.8,
    mask: {
      kind: "boxes",
      boxes: [
        { x: 100, y: 20, width: 50, height: 30 },
        { x: 400, y: 40, width: 80, height: 60 },
      ],
      invert: false,
    },
  })
  const nodes = Object.entries(graph)
  const composites = nodes.filter(([, node]) => node.class_type === "MaskComposite")
  assert.equal(composites.length, 2)
  assert.equal(composites[0][1].inputs.x, 100)
  assert.equal(composites[0][1].inputs.y, 20)
  assert.equal(composites[1][1].inputs.x, 400)
  assert.equal(composites[1][1].inputs.y, 40)
  assert.deepEqual(composites[1][1].inputs.destination, [composites[0][0], 0])
  const types = nodes.map(([, node]) => node.class_type)
  assert.equal(types.filter((type) => type === "SolidMask").length, 3)
  const noiseMask = nodes.find(([, node]) => node.class_type === "SetLatentNoiseMask")!
  assert.deepEqual(noiseMask[1].inputs.mask, [composites[1][0], 0])
})

test("detectRawComfyApiAttempt blocks raw ComfyUI HTTP attempts but not normal commands", () => {
  assert.match(
    detectRawComfyApiAttempt('curl -X POST http://127.0.0.1:8188/prompt -d "{}"') ?? "",
    /Blocked raw ComfyUI API usage/,
  )
  assert.match(
    detectRawComfyApiAttempt(
      "python3 - <<'PY'\nimport requests\nrequests.post('http://127.0.0.1:8188/prompt', json={})\nPY",
    ) ?? "",
    /Blocked raw ComfyUI API usage/,
  )
  assert.match(
    detectRawComfyApiAttempt('await fetch("http://localhost:8188/system_stats")') ?? "",
    /Blocked raw ComfyUI API usage/,
  )
  assert.equal(detectRawComfyApiAttempt("git status"), undefined)
  assert.equal(detectRawComfyApiAttempt("npm test"), undefined)
  assert.equal(detectRawComfyApiAttempt("echo http://127.0.0.1:8188"), undefined)
  assert.match(
    detectRawComfyApiAttempt("curl http://127.0.0.1:9000/prompt", "http://127.0.0.1:9000") ?? "",
    /Blocked raw ComfyUI API usage/,
  )
})

test("masked-edit correction detection catches subject complaints and ignores new requests", () => {
  for (const message of [
    "No, the cruiseship is too large and falls outside of the mask. It should fit in on the mask and sit on the horizon. It is now floating in the air",
    "the ship is wrong, it's outside the masked area",
    "too small and missing the hull",
    "That doesn't fit — it's a blob/artifact on the water",
    "it should sit on the horizon instead",
    "still floating in the air",
  ]) {
    assert.equal(isMaskedEditCorrectionText(message), true, message)
  }
  for (const message of [
    "add a cruise ship on the horizon in the masked area using the same style of the image",
    "move the mask down with 160 px",
    "show me the grid",
    "pixelate the image",
    "upscale it 2x",
  ]) {
    assert.equal(isMaskedEditCorrectionText(message), false, message)
  }
  assert.equal(explicitRemovalRequestText("No, remove the cruise ship instead"), true)
  assert.equal(
    explicitRemovalRequestText("No, the cruiseship is too large and floating in the air"),
    false,
  )
})

test("proposal turn guard defaults to show-only and limits auto-chaining", () => {
  assert.equal(
    classifyImageTurnGuard(
      "show me the exact comfy_generate tool call for prompt: TOP HALF of a banner",
    ),
    "show-only",
  )
  assert.equal(
    classifyImageTurnGuard(
      "Generate ONLY the top half now and stop; use local comfy_generate with exactly these arguments",
    ),
    null,
  )
  assert.equal(
    classifyImageTurnGuard(
      "Show me the exact comfy_composite({...}) call first and do not run the final composite yet. Then call comfy_composite with preview: true using exactly: comfy_composite({ preview: true })",
    ),
    "preview-only",
  )
  assert.equal(classifyImageTurnGuard("yes"), null)
  assert.equal(classifyImageTurnGuard("composite the 2 halves"), null)

  // Read-only turns: showing existing output, stopping, complaints, and opinions
  // must not authorize any image action (including regenerating tiles/inserting).
  assert.equal(classifyImageTurnGuard("show me the option we initially choose for the kayakker"), "read-only")
  assert.equal(
    classifyImageTurnGuard(
      "the model is still going ahead with steps I am not asking for\nyou should have a masking fall back option",
    ),
    "read-only",
  )
  assert.equal(classifyImageTurnGuard("stop recreating the tiles I did not ask for"), "read-only")
  assert.equal(classifyImageTurnGuard("stop inserting, I did not ask for that"), "read-only")
  assert.equal(classifyImageTurnGuard("wait"), "read-only")
  assert.equal(classifyImageTurnGuard("what do you think?"), "read-only")
  assert.equal(classifyImageTurnGuard("which tile looks best?"), "read-only")
  assert.equal(classifyImageTurnGuard("looks good"), "read-only")
  assert.equal(
    classifyImageTurnGuard("The proportions are not correct, which I aware off"),
    "read-only",
  )
  assert.equal(classifyImageTurnGuard("The proportions are not correct, fix it"), null)
  // Explicit action requests still pass through, including scoped refusals.
  assert.equal(classifyImageTurnGuard("mask the kayak and the person"), null)
  assert.equal(classifyImageTurnGuard("now you can insert"), null)
  assert.equal(classifyImageTurnGuard("generate subject tiles"), null)
  assert.equal(classifyImageTurnGuard("show me a grid"), null)

  assert.equal(
    classifyImageTurnGuard(
      "Show me the exact comfy_composite({...}) call first and do not run the final composite yet. Then call comfy_composite with preview: true using exactly: comfy_composite({ preview: true })",
    ),
    "preview-only",
  )

  // Insertion requires explicit permission, not showing/choosing/masking.
  assert.equal(shortApprovalText("yes"), true)
  assert.equal(shortApprovalText("go ahead"), true)
  assert.equal(shortApprovalText("show me the option"), false)
  for (const allowed of [
    "now you can insert",
    "insert it",
    "please insert the chosen tile into the landscape",
    "place the kayaker at x=700, y=400",
    "add the kayaker to the scene",
    "apply it",
    "yes",
    "go ahead",
    "confirm for final result",
    "run it",
  ]) {
    assert.equal(explicitInsertRequestText(allowed), true, allowed)
  }
  for (const denied of [
    "show me the option we initially choose for the kayakker",
    "stop inserting, I did not ask for that",
    "mask the kayak and the person",
    "tile 2",
    "looks good",
    "what do you think?",
    "should we insert it?",
    "The proportions are not correct, which I aware off",
  ]) {
    assert.equal(explicitInsertRequestText(denied), false, denied)
  }

  // Subject-tile generation requires explicit request/approval; showing or masking does not.
  for (const allowed of [
    "generate 3 new subject tiles",
    "regenerate the candidates with the full kayak visible",
    "try another seed",
    "use the subject-tile fallback",
    "try the masking fallback",
    "try again",
    "yes",
    "go ahead",
  ]) {
    assert.equal(explicitSubjectTileRequestText(allowed), true, allowed)
  }
  for (const denied of [
    "show me the option we initially choose for the kayakker",
    "stop recreating the tiles I did not ask for",
    "mask the kayak and the person",
    "now you can insert",
    "tile 2",
    "should we regenerate new tiles?",
    "The proportions are not correct, which I aware off",
  ]) {
    assert.equal(explicitSubjectTileRequestText(denied), false, denied)
  }

  // Direct subject-tile mode may start from a plain add/replace subject request,
  // but not from showing/masking/stopping or headless insertion.
  for (const allowed of ["add a kayaker in the masked area", "replace the swimmer", "generate a kayaker"]) {
    assert.equal(explicitSubjectAdditionRequestText(allowed), true, allowed)
  }
  for (const denied of [
    "mask the kayak and the person",
    "show me the option we initially choose for the kayakker",
    "now you can insert",
    "stop recreating the tiles I did not ask for",
    "The proportions are not correct, which I aware off",
    "should we add a kayaker?",
  ]) {
    assert.equal(explicitSubjectAdditionRequestText(denied), false, denied)
  }

  assert.equal(imageTurnActionAllowance("yes"), 1)
  assert.equal(
    imageTurnActionAllowance(
      "Generate ONLY the top half now and stop; do not generate bottom or composite.",
    ),
    1,
  )
  assert.equal(
    imageTurnActionAllowance(
      "Generate top with comfy_generate and then composite with comfy_composite",
    ),
    2,
  )
  assert.equal(
    imageTurnActionAllowance("Generate both halves and then composite them"),
    2,
  )
})

test("latestUserMessageText reads string content and typed text parts", () => {
  assert.equal(
    latestUserMessageText([
      { role: "assistant", content: "previous" },
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "No, the ship is too large" },
          { type: "media", data: "..." },
        ],
      },
    ]),
    "No, the ship is too large",
  )
  assert.equal(latestUserMessageText([{ role: "assistant", content: "only" }]), undefined)
  assert.equal(latestUserMessageText("not an array"), undefined)
})

test("segment rejects missing hints and conflicting boxes before starting a server", async () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-segment-errors-"))
  try {
    writeFileSync(join(session, "source.png"), minimalPng())
    const localCfg = { home: "/nonexistent", baseUrl: "http://127.0.0.1:1" } as ComfyConfig
    await assert.rejects(
      () => segment(localCfg, session, { from: "source.png", autoStart: false }),
      /Provide a text prompt, a bbox\/bboxes hint, or positive_points/,
    )
    await assert.rejects(
      () =>
        segment(localCfg, session, {
          from: "source.png",
          bbox: { x: 0, y: 0, width: 1, height: 1 },
          bboxes: [{ x: 0, y: 0, width: 1, height: 1 }],
          autoStart: false,
        }),
      /either bbox or bboxes/,
    )
    await assert.rejects(
      () =>
        segment(localCfg, session, {
          from: "source.png",
          engine: "not-an-engine",
          prompt: "beach ball",
        }),
      /Unknown segmentation engine/,
    )
    await assert.rejects(
      () =>
        segment(localCfg, session, {
          from: "source.png",
          engine: "grounding-sam2",
          autoStart: false,
        }),
      /requires a text prompt/,
    )
    await assert.rejects(
      () =>
        segment(localCfg, session, {
          from: "source.png",
          engine: "grounding-sam2",
          prompt: "beach ball",
          bbox: { x: 0, y: 0, width: 1, height: 1 },
          autoStart: false,
        }),
      /supports a text prompt only/,
    )
  } finally {
    rmSync(session, { recursive: true, force: true })
  }
})

test("segment grounding-sam2 fallback runs in venv Python without a ComfyUI server", async () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-grounded-sam2-session-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-grounded-sam2-home-"))
  try {
    writeFileSync(join(session, "source.png"), minimalPng())
    const fakePython = join(home, "fake-python")
    writeFileSync(
      fakePython,
      [
        "#!/usr/bin/env node",
        "const fs = require('fs');",
        "const path = require('path');",
        "const args = JSON.parse(process.argv[process.argv.length - 1]);",
        "const overlay = args.overlay ? args.outputBase.replace(/\.png$/i, '-overlay.png') : undefined;",
        "fs.mkdirSync(path.dirname(args.outputBase), { recursive: true });",
        "fs.writeFileSync(args.outputBase, '');",
        "if (overlay) fs.writeFileSync(overlay, '');",
        "const result = {",
        "  engine: 'grounding-sam2', device: 'cpu', groundingModel: args.groundingModel, sam2Model: args.sam2Model,",
        "  detections: [{ label: 'beach ball', score: 0.87, box: { x: 10, y: 20, width: 30, height: 40 } }],",
        "  masks: [{ path: args.outputBase, width: 64, height: 64, maskPixels: 1234, ...(overlay ? { overlay } : {}) }],",
        "};",
        "console.log('__GROUNDED_SAM2_RESULT__' + JSON.stringify(result));",
      ].join("\n"),
    )
    chmodSync(fakePython, 0o755)
    const localCfg = {
      home,
      python: fakePython,
      baseUrl: "http://127.0.0.1:1",
    } as ComfyConfig
    const result = await segment(localCfg, session, {
      from: "source.png",
      engine: "grounding-sam2",
      prompt: "beach ball. cast shadow.",
      autoStart: false,
    })
    assert.equal(result.engine, "grounding-sam2")
    assert.equal(result.threshold, 0.3)
    assert.equal(result.detections?.length, 1)
    assert.equal(result.detections?.[0].label, "beach ball")
    assert.match(result.modelFile, /grounding-dino-tiny/)
    assert.match(result.modelFile, /sam2\.1-hiera-base-plus/)
    assert.equal(result.masks.length, 1)
    assert.equal(result.masks[0].maskPixels, 1234)
    assert.ok(result.masks[0].overlay)
  } finally {
    rmSync(session, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("buildEditGraph wires img2img and the mask branch", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const base = {
    image: "uploaded.png",
    prompt: "a red fox",
    negativePrompt: "blurry",
    width: 1024,
    height: 512,
    steps: 25,
    seed: 7,
    strength: 0.4,
  }

  const plain = buildEditGraph(cfg, "sdxl", base)
  const plainTypes = Object.values(plain).map((node) => node.class_type)
  assert.ok(plainTypes.includes("VAEEncode"))
  assert.ok(!plainTypes.includes("SetLatentNoiseMask"))
  const plainSampler = Object.values(plain).find((node) => node.class_type === "KSampler")!
  assert.equal(plainSampler.inputs.denoise, 0.4)

  const boxed = buildEditGraph(cfg, "sdxl", {
    ...base,
    mask: { kind: "box", x: 100, y: 50, width: 300, height: 200, invert: false },
    grow: 8,
    feather: 12,
  })
  const nodes = Object.entries(boxed)
  const composite = nodes.find(([, node]) => node.class_type === "MaskComposite")!
  assert.equal(composite[1].inputs.x, 100)
  assert.equal(composite[1].inputs.y, 50)
  assert.equal(composite[1].inputs.operation, "add")
  assert.ok(nodes.some(([, node]) => node.class_type === "FeatherMask"))
  assert.ok(nodes.some(([, node]) => node.class_type === "GrowMask"))
  const noiseMask = nodes.find(([, node]) => node.class_type === "SetLatentNoiseMask")
  assert.ok(noiseMask, "box mask sets a latent noise mask")

  const fileMask = buildEditGraph(cfg, "sdxl", {
    ...base,
    mask: { kind: "file", name: "mask.png", invert: true },
  })
  const loader = Object.values(fileMask).find((node) => node.class_type === "LoadImageMask")
  assert.equal(loader?.inputs.channel, "red")
  assert.ok(Object.values(fileMask).some((node) => node.class_type === "InvertMask"))
})

test("buildEditGraph wires SDXL ControlNet into edit conditioning", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const base = {
    image: "uploaded.png",
    prompt: "a red fox",
    negativePrompt: "blurry",
    width: 1024,
    height: 512,
    steps: 25,
    seed: 7,
    strength: 0.4,
  }
  const graph = buildEditGraph(cfg, "sdxl", {
    ...base,
    control: {
      image: "control.png",
      model: "scribble-sdxl.safetensors",
      strength: 0.8,
    },
  })
  const nodes = Object.entries(graph)
  const scale = nodes.find(([, n]) => n.class_type === "ImageScale")!
  assert.equal(scale[1].inputs.width, 1024)
  assert.equal(scale[1].inputs.height, 512)
  const loader = nodes.find(([, n]) => n.class_type === "ControlNetLoader")!
  assert.equal(loader[1].inputs.control_net_name, "scribble-sdxl.safetensors")
  const apply = nodes.find(([, n]) => n.class_type === "ControlNetApplyAdvanced")!
  assert.equal(apply[1].inputs.strength, 0.8)
  const sampler = nodes.find(([, n]) => n.class_type === "KSampler")!
  assert.deepEqual(sampler[1].inputs.positive, [apply[0], 0])
  assert.deepEqual(sampler[1].inputs.negative, [apply[0], 1])

  assert.throws(
    () =>
      buildEditGraph(cfg, "flux2", {
        ...base,
        control: { image: "control.png", model: "scribble.safetensors", strength: 0.8 },
      }),
    /sdxl only/,
  )
})

test("buildEditGraph wires sdxl-inpaint through InpaintModelConditioning", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const base = {
    image: "uploaded.png",
    prompt: "replace the object with a vase",
    negativePrompt: "blurry",
    width: 1024,
    height: 512,
    steps: 25,
    seed: 7,
    strength: 0.8,
  }
  const boxed = buildEditGraph(cfg, "sdxl-inpaint", {
    ...base,
    mask: { kind: "box", x: 100, y: 50, width: 300, height: 200, invert: false },
    grow: 8,
    feather: 12,
  })
  const nodes = Object.entries(boxed)
  const ckpt = nodes.find(([, node]) => node.class_type === "CheckpointLoaderSimple")!
  assert.equal(ckpt[1].inputs.ckpt_name, "sd_xl_base_1.0_inpainting_0.1.safetensors")
  const conditionedEntry = nodes.find(
    ([, node]) => node.class_type === "InpaintModelConditioning",
  )!
  const [conditionedId, conditioned] = conditionedEntry
  assert.equal(conditioned.inputs.noise_mask, true)
  const feather = nodes.find(([, node]) => node.class_type === "FeatherMask")!
  assert.deepEqual(conditioned.inputs.mask, [feather[0], 0])
  assert.deepEqual(conditioned.inputs.vae, [ckpt[0], 2])
  const sampler = nodes.find(([, node]) => node.class_type === "KSampler")!
  assert.deepEqual(sampler[1].inputs.positive, [conditionedId, 0])
  assert.deepEqual(sampler[1].inputs.negative, [conditionedId, 1])
  assert.deepEqual(sampler[1].inputs.latent_image, [conditionedId, 2])
  const types = nodes.map(([, node]) => node.class_type)
  assert.equal(types.includes("VAEEncode"), false)
  assert.equal(types.includes("VAEEncodeForInpaint"), false)
  assert.equal(types.includes("SetLatentNoiseMask"), false)
  assert.ok(types.includes("GrowMask"))

  const fileMask = buildEditGraph(cfg, "sdxl-inpaint", {
    ...base,
    mask: { kind: "file", name: "mask.png", invert: true },
  })
  const fileNodes = Object.values(fileMask)
  const maskLoader = fileNodes.find((node) => node.class_type === "LoadImageMask")!
  assert.equal(maskLoader.inputs.image, "mask.png")
  assert.ok(fileNodes.some((node) => node.class_type === "InvertMask"))
  assert.ok(fileNodes.some((node) => node.class_type === "InpaintModelConditioning"))

  assert.throws(
    () => buildEditGraph(cfg, "sdxl-inpaint", base),
    /requires a mask/,
  )
  assert.throws(
    () =>
      buildGraph(
        cfg,
        "sdxl-inpaint",
        {
          prompt: "a fox",
          negativePrompt: "",
          width: 512,
          height: 512,
          steps: 25,
          seed: 1,
        },
        1,
      ),
    /masked comfy_edit/,
  )
})

test("edit rejects missing, unknown and non-SDXL ControlNet requests", async () => {
  const home = mkdtempSync(join(tmpdir(), "comfy-edit-cn-home-"))
  const session = mkdtempSync(join(tmpdir(), "comfy-edit-cn-session-"))
  try {
    mkdirSync(join(home, "models", "controlnet"), { recursive: true })
    writeFileSync(join(home, "models", "controlnet", "scribble-sdxl.safetensors"), "")
    writeFileSync(join(session, "source.png"), minimalPng())
    const localCfg = { home } as ComfyConfig
    const base = { from: "source.png", prompt: "a red fox", autoStart: false }

    await assert.rejects(
      () =>
        edit(localCfg, session, {
          ...base,
          model: "sdxl",
          controlImage: "missing.png",
        }),
      /control image source not found/,
    )
    await assert.rejects(
      () =>
        edit(localCfg, session, {
          ...base,
          model: "sdxl",
          controlImage: "source.png",
          controlModel: "missing.safetensors",
        }),
      /Unknown ControlNet/,
    )
    await assert.rejects(
      () =>
        edit(localCfg, session, {
          ...base,
          model: "flux2",
          controlImage: "source.png",
        }),
      /SDXL-only/,
    )
    await assert.rejects(
      () =>
        edit(localCfg, session, {
          ...base,
          model: "sdxl-inpaint",
          prompt: "a red fox",
        }),
      /requires a mask/,
    )
    await assert.rejects(
      () =>
        generate(localCfg, session, {
          prompt: "a red fox",
          model: "sdxl-inpaint",
          autoStart: false,
        }),
      /masked comfy_edit/,
    )
    await assert.rejects(
      () =>
        remove(localCfg, session, {
          from: "source.png",
          autoStart: false,
        }),
      /requires a mask/,
    )
    await assert.rejects(
      () =>
        remove(localCfg, session, {
          from: "source.png",
          model: "not-a-model",
          maskBox: { x: 0, y: 0, width: 4, height: 4 },
          autoStart: false,
        }),
      /Unknown model/,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(session, { recursive: true, force: true })
  }
})

test("buildEditGraph uses the Z-Image loaders and VAE", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const graph = buildEditGraph(cfg, "z-image-turbo", {
    image: "uploaded.png",
    prompt: "a red fox",
    negativePrompt: "",
    width: 1024,
    height: 512,
    steps: 8,
    seed: 7,
    strength: 0.3,
  })
  const types = Object.values(graph).map((node) => node.class_type)
  assert.ok(types.includes("UNETLoader"))
  assert.ok(types.includes("VAELoader"))
  assert.ok(types.includes("ModelSamplingAuraFlow"))
  const encode = Object.values(graph).find((node) => node.class_type === "VAEEncode")!
  assert.deepEqual(encode.inputs.vae, ["3", 0])
})

test("resolveReplaySource refuses remove results", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-remove-replay-"))
  try {
    const png = join(dir, "20261216-120000-000-beach-remove-01.png")
    writeFileSync(png, minimalPng())
    writeFileSync(
      `${png}.json`,
      JSON.stringify({
        seed: 42,
        prompt: "clean background",
        kind: "remove",
        edit: { from: "/src.png", strength: 0.95 },
      }),
    )
    assert.throws(() => resolveReplaySource(dir, png), /remove result, not a generation/)
    const info = readRenderInfo(png)
    assert.equal(info?.kind, "remove")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readRenderInfo exposes edit metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-edit-meta-"))
  try {
    const png = join(dir, "5000-42-edit.png")
    writeFileSync(png, minimalPng())
    writeFileSync(
      `${png}.json`,
      JSON.stringify({
        seed: 42,
        prompt: "edited",
        kind: "edit",
        edit: { from: "/src.png", strength: 0.4, mask: { kind: "box", x: 1, y: 2, width: 3, height: 4 } },
      }),
    )
    const info = readRenderInfo(png)
    assert.equal(info?.kind, "edit")
    assert.equal(info?.edit?.strength, 0.4)
    assert.equal(info?.edit?.mask?.kind, "box")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("listRenders ignores masks and other PNGs that are not renders", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-list-masks-"))
  try {
    writeFileSync(join(dir, "mask.png"), minimalPng())
    writeFileSync(join(dir, "reference.png"), minimalPng())
    writeFileSync(join(dir, "7000-99.png"), minimalPng())

    const renders = listRenders(dir)
    assert.deepEqual(renders.map((render) => render.file), ["7000-99.png"])
    assert.equal(renders[0]?.seed, 99)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("findConventionalMask prefers a sibling, then art/masks", () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-mask-name-"))
  try {
    const sourceDir = join(session, "art", "comfy")
    mkdirSync(sourceDir, { recursive: true })
    const source = join(sourceDir, "base-b.png")
    writeFileSync(source, minimalPng())
    assert.equal(findConventionalMask(session, source), undefined)

    const sharedDir = join(session, "art", "masks")
    mkdirSync(sharedDir, { recursive: true })
    const shared = join(sharedDir, "base-b_mask.png")
    writeFileSync(shared, minimalPng())
    assert.equal(findConventionalMask(session, source), shared)

    const sibling = join(sourceDir, "base-b_mask.png")
    writeFileSync(sibling, minimalPng())
    assert.equal(findConventionalMask(session, source), sibling)
  } finally {
    rmSync(session, { recursive: true, force: true })
  }
})

test("buildGraph emits the FLUX 3 custom-sampler graph", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const graph = buildGraph(
    cfg,
    "flux3",
    {
      prompt: "a red fox",
      negativePrompt: "",
      width: 1024,
      height: 512,
      steps: 20,
      seed: 5,
    },
    2,
  )

  const nodes = Object.entries(graph)
  const loader = nodes.find(([, node]) => node.class_type === "CLIPLoader")!
  assert.equal(loader[1].inputs.type, "flux3")

  const latent = nodes.find(([, node]) => node.class_type === "EmptyFlux2LatentImage")!
  assert.equal(latent[1].inputs.batch_size, 2)

  const scheduler = nodes.find(([, node]) => node.class_type === "Flux2Scheduler")!
  assert.deepEqual(scheduler[1].inputs, { steps: 20, width: 1024, height: 512 })

  const guider = nodes.find(([, node]) => node.class_type === "CFGGuider")!
  assert.equal(guider[1].inputs.cfg, 5)

  const types = nodes.map(([, node]) => node.class_type)
  assert.ok(types.includes("KSamplerSelect"))
  assert.ok(types.includes("RandomNoise"))
  assert.ok(types.includes("SamplerCustomAdvanced"))

  const z = applyStyle("anime", "flux3", "a fox", "blurry")
  assert.equal(z.prompt, "An anime-style illustration of a fox")
  assert.equal(z.negativePrompt, "blurry")

  const editGraph = buildEditGraph(cfg, "flux3", {
    image: "uploaded.png",
    prompt: "a fox",
    negativePrompt: "",
    width: 1024,
    height: 512,
    steps: 20,
    seed: 5,
    strength: 0.4,
  })
  const editNodes = Object.values(editGraph)
  assert.ok(editNodes.some((node) => node.class_type === "UNETLoader"))
  const editClip = editNodes.find((node) => node.class_type === "CLIPLoader")!
  assert.equal(editClip.inputs.type, "flux3")
  const editSampler = editNodes.find((node) => node.class_type === "KSampler")!
  assert.equal(editSampler.inputs.scheduler, "simple")
  assert.equal(editSampler.inputs.cfg, 5)
  assert.equal(editSampler.inputs.denoise, 0.4)
})

test("applyNegativePreset merges, dedupes and refuses Z-Image", () => {
  const merged = applyNegativePreset("clean-textures", "flux3", "blurry, low detail")
  assert.match(merged, /^blurry, low detail, checkerboard, dithering/)
  assert.match(merged, /halftone$/)

  assert.equal(
    applyNegativePreset("clean-textures", "sdxl", "checkerboard, halftone"),
    "checkerboard, halftone, dithering, pixel grid, pixelated noise",
  )

  assert.throws(() => applyNegativePreset("nope", "flux3", ""), /Unknown negative_preset/)
  assert.throws(
    () => applyNegativePreset("clean-textures", "z-image-turbo", ""),
    /needs a model with an effective negative branch/,
  )
  assert.throws(
    () => applyNegativePreset("clean-textures", "flux2", ""),
    /CFG 1/,
  )
})

test("resolveOutputConfig follows project-local > project > env > default", () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-outdir-"))
  try {
    const configDir = join(session, ".opencode")
    mkdirSync(configDir, { recursive: true })
    const env = { COMFYUI_OUTPUT_DIR: "env-out" } as NodeJS.ProcessEnv

    assert.deepEqual(resolveOutputConfig(session, {}), {
      dir: join(session, "art", "comfy"),
      source: "default",
    })
    assert.deepEqual(resolveOutputConfig(session, env), {
      dir: join(session, "env-out"),
      source: "env",
    })

    writeFileSync(join(configDir, "comfy.json"), JSON.stringify({ outputDir: "assets/hero" }))
    assert.equal(resolveOutputConfig(session, env).source, "project")
    assert.equal(resolveOutputConfig(session, env).dir, join(session, "assets", "hero"))

    writeFileSync(
      join(configDir, "comfy.local.json"),
      JSON.stringify({ outputDir: "/tmp/comfy-local-out" }),
    )
    const local = resolveOutputConfig(session, env)
    assert.equal(local.source, "project-local")
    assert.equal(local.dir, "/tmp/comfy-local-out")
    assert.equal(local.file, join(configDir, "comfy.local.json"))

    rmSync(join(configDir, "comfy.local.json"))
    rmSync(join(configDir, "comfy.json"))
    writeFileSync(join(configDir, "comfy.json"), "{ not json")
    const broken = resolveOutputConfig(session, env)
    assert.equal(broken.source, "env")
    assert.match(broken.error ?? "", /comfy\.json/)

    writeFileSync(join(configDir, "comfy.json"), JSON.stringify({ outputDir: 42 }))
    const invalid = resolveOutputConfig(session, {})
    assert.equal(invalid.source, "default")
    assert.match(invalid.error ?? "", /outputDir must be a non-empty string/)
  } finally {
    rmSync(session, { recursive: true, force: true })
  }
})

test("ensureOutputDir creates nested directories", () => {
  const root = mkdtempSync(join(tmpdir(), "comfy-mkdir-"))
  try {
    const dir = join(root, "a", "b", "c")
    assert.equal(ensureOutputDir(dir), dir)
    assert.ok(existsSync(dir))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("buildGraph wires FLUX3 reference latents onto positive and negative", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const graph = buildGraph(
    cfg,
    "flux3",
    {
      prompt: "the same fisherman on a pier",
      negativePrompt: "",
      width: 1024,
      height: 768,
      steps: 30,
      seed: 9,
      references: ["ref-a.png", "ref-b.png"],
    },
    1,
  )

  const nodes = Object.entries(graph)
  assert.equal(nodes.filter(([, n]) => n.class_type === "LoadImage").length, 2)
  assert.equal(nodes.filter(([, n]) => n.class_type === "VAEEncode").length, 2)
  assert.equal(nodes.filter(([, n]) => n.class_type === "ReferenceLatent").length, 4)

  const guider = nodes.find(([, n]) => n.class_type === "CFGGuider")!
  const positive = graph[guider[1].inputs.positive[0]]
  const negative = graph[guider[1].inputs.negative[0]]
  assert.equal(positive.class_type, "ReferenceLatent")
  assert.equal(negative.class_type, "ReferenceLatent")
})

test("reference conditioning is rejected outside FLUX3", async () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  await assert.rejects(
    generate(cfg, "/tmp", {
      prompt: "x",
      model: "sdxl",
      references: ["ref.png"],
    }),
    /flux3 only/,
  )
})

test("buildGraph emits the FLUX 2 fast-draft graph", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const graph = buildGraph(
    cfg,
    "flux2",
    {
      prompt: "a red fox",
      negativePrompt: "",
      width: 1024,
      height: 1024,
      steps: 4,
      seed: 11,
      references: ["ref.png"],
    },
    1,
  )
  const nodes = Object.entries(graph)
  const clip = nodes.find(([, n]) => n.class_type === "CLIPLoader")!
  assert.equal(clip[1].inputs.type, "flux2")
  const scheduler = nodes.find(([, n]) => n.class_type === "Flux2Scheduler")!
  assert.equal(scheduler[1].inputs.steps, 4)
  const guider = nodes.find(([, n]) => n.class_type === "CFGGuider")!
  assert.equal(guider[1].inputs.cfg, 1)
  assert.equal(
    nodes.filter(([, n]) => n.class_type === "ReferenceLatent").length,
    2,
    "one reference applies to positive and negative",
  )
})

test("resolveStylePack reads project packs with local precedence", () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-stylepack-"))
  try {
    const dir = join(session, ".opencode")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "comfy.json"),
      JSON.stringify({
        stylePacks: { pixel: { lora: "pixel-art-xl.safetensors", strength: 0.9 } },
      }),
    )
    const pack = resolveStylePack(session, "pixel")
    assert.equal(pack?.lora, "pixel-art-xl.safetensors")
    assert.equal(pack?.strength, 0.9)
    assert.equal(pack?.strengthClip, 0.9)
    assert.equal(pack?.source, "project")

    writeFileSync(
      join(dir, "comfy.local.json"),
      JSON.stringify({ stylePacks: { pixel: { lora: "local.safetensors", strength: 0.5 } } }),
    )
    const local = resolveStylePack(session, "pixel")
    assert.equal(local?.lora, "local.safetensors")
    assert.equal(local?.source, "project-local")
    assert.equal(describeStylePacks(session)[0]?.source, "project-local")

    rmSync(join(dir, "comfy.local.json"))
    writeFileSync(join(dir, "comfy.json"), JSON.stringify({ stylePacks: { pixel: {} } }))
    assert.throws(() => resolveStylePack(session, "pixel"), /lora must be a file name/)
    assert.match(describeStylePacks(session)[0]?.error ?? "", /lora must be a file name/)
  } finally {
    rmSync(session, { recursive: true, force: true })
  }
})

test("resolveLoras validates installed files and keeps the last strength", () => {
  const home = mkdtempSync(join(tmpdir(), "comfy-loras-"))
  try {
    const dir = join(home, "models", "loras")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "pixel-art-xl.safetensors"), "")
    writeFileSync(join(dir, "notes.txt"), "")
    const cfg = { home } as ComfyConfig

    assert.deepEqual(listLoras(cfg), ["pixel-art-xl.safetensors"])
    assert.deepEqual(resolveLoras(cfg, [{ name: "PIXEL-ART-XL.safetensors" }]), [
      { name: "pixel-art-xl.safetensors", strength: 1, strengthClip: 1 },
    ])
    assert.deepEqual(
      resolveLoras(cfg, [
        { name: "pixel-art-xl.safetensors", strength: 0.6 },
        { name: "pixel-art-xl.safetensors", strength: 0.9, strengthClip: 0.7 },
      ]),
      [{ name: "pixel-art-xl.safetensors", strength: 0.9, strengthClip: 0.7 }],
    )
    assert.throws(() => resolveLoras(cfg, [{ name: "missing.safetensors" }]), /Unknown LoRA/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("buildGraph inserts an SDXL LoRA chain and rewires consumers", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const graph = buildGraph(
    cfg,
    "sdxl",
    {
      prompt: "a fox",
      negativePrompt: "blurry",
      width: 1024,
      height: 1024,
      steps: 25,
      seed: 3,
      loras: [
        { name: "pixel-art-xl.safetensors", strength: 0.9, strengthClip: 0.8 },
      ],
    },
    1,
  )
  const nodes = Object.entries(graph)
  const loader = nodes.find(([, n]) => n.class_type === "LoraLoader")!
  assert.equal(loader[1].inputs.lora_name, "pixel-art-xl.safetensors")
  assert.equal(loader[1].inputs.strength_model, 0.9)
  assert.equal(loader[1].inputs.strength_clip, 0.8)
  assert.deepEqual(graph["2"].inputs.clip, [loader[0], 1])
  assert.deepEqual(graph["5"].inputs.model, [loader[0], 0])
})

test("extended style presets produce prompt tokens", () => {
  const pixel = applyStyle("pixel", "sdxl", "a fox", "blurry")
  assert.match(pixel.prompt, /^a fox, pixel art, 16-bit/)
  assert.match(pixel.negativePrompt, /blurry, photo, 3d render/)
  assert.equal(applyStyle("watercolor", "flux3", "a fox", "").prompt, "A watercolor painting of a fox")
})

test("pixelateDimensions preserves aspect on a logical grid", () => {
  assert.deepEqual(pixelateDimensions(768, 768, 128, 8), {
    logicalWidth: 128,
    logicalHeight: 128,
    width: 1024,
    height: 1024,
  })
  assert.deepEqual(pixelateDimensions(1024, 512, 128, 8), {
    logicalWidth: 128,
    logicalHeight: 64,
    width: 1024,
    height: 512,
  })
  assert.deepEqual(pixelateDimensions(1000, 500, 96, 10), {
    logicalWidth: 96,
    logicalHeight: 48,
    width: 960,
    height: 480,
  })
})

test("pixelateToolParams and posterizeToolParams accept common aliases without silent defaults", () => {
  assert.deepEqual(pixelateToolParams({ width: 256 }), { size: 256 })
  assert.deepEqual(pixelateToolParams({ grid: 256 }), { size: 256 })
  assert.deepEqual(pixelateToolParams({ grid: 16 }), { size: 16 })
  assert.deepEqual(pixelateToolParams({ grid_size: 96 }), { size: 96 })
  assert.deepEqual(pixelateToolParams({ size: 64, width: 256 }), { size: 64 })
  assert.deepEqual(pixelateToolParams({ palette_size: 16, dithering: true }), {
    colors: 16,
    dither: true,
  })
  assert.deepEqual(pixelateToolParams({ colors: 0, palette: 64 }), { colors: 0 })
  assert.deepEqual(pixelateToolParams({ quantize: false }), { colors: 0 })
  assert.deepEqual(pixelateToolParams({ quantize: true }), {})
  assert.deepEqual(pixelateToolParams({ outputPath: "art/pixel.png" }), {
    path: "art/pixel.png",
  })
  assert.deepEqual(pixelateToolParams({ grid: 16, output_path: "art/retro.png" }), {
    size: 16,
    path: "art/retro.png",
  })
  assert.deepEqual(pixelateDimensions(1792, 1024, 16, 8), {
    logicalWidth: 16,
    logicalHeight: 9,
    width: 128,
    height: 72,
  })
  assert.deepEqual(pixelateDimensions(1792, 1024, 256, 8), {
    logicalWidth: 256,
    logicalHeight: 146,
    width: 2048,
    height: 1168,
  })

  assert.deepEqual(posterizeToolParams({ levels_per_channel: 6 }), { levels: 6 })
  assert.deepEqual(
    posterizeToolParams({ levels_per_channel: 4, dithering: true, edge_overlay: false }),
    { levels: 4, dither: true, preserveEdges: false },
  )
  assert.deepEqual(posterizeToolParams({ levels: 3, levels_per_channel: 6 }), { levels: 3 })
  assert.deepEqual(posterizeToolParams({ palette: 24, dithering: true }), {
    colors: 24,
    dither: true,
  })
  assert.deepEqual(posterizeToolParams({ edge_overlay: true, preserve_edges: false }), {
    preserveEdges: false,
  })
  // Ignored invalid types never masquerade as a selected option.
  assert.deepEqual(posterizeToolParams({ levels_per_channel: "4", dithering: "true" }), {})
})

test("ControlNet listing prefers scribble/lineart", () => {
  const home = mkdtempSync(join(tmpdir(), "comfy-cn-"))
  try {
    const dir = join(home, "models", "controlnet")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "canny.pth"), "")
    writeFileSync(join(dir, "scribble-sdxl.safetensors"), "")
    const cfg = { home } as ComfyConfig
    assert.deepEqual(listControlnets(cfg), ["canny.pth", "scribble-sdxl.safetensors"])
    assert.equal(pickControlnet(cfg), "scribble-sdxl.safetensors")
    assert.equal(pickControlnet(cfg, "canny.pth"), "canny.pth")
    assert.throws(() => pickControlnet(cfg, "missing.safetensors"), /Unknown ControlNet/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("buildGraph wires ControlNet into SDXL conditioning", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const graph = buildGraph(
    cfg,
    "sdxl",
    {
      prompt: "a technical drawing",
      negativePrompt: "photo",
      width: 1024,
      height: 1024,
      steps: 25,
      seed: 4,
      control: {
        image: "control.png",
        model: "scribble-sdxl.safetensors",
        strength: 0.8,
      },
    },
    1,
  )
  const nodes = Object.entries(graph)
  const loader = nodes.find(([, n]) => n.class_type === "ControlNetLoader")!
  assert.equal(loader[1].inputs.control_net_name, "scribble-sdxl.safetensors")
  const apply = nodes.find(([, n]) => n.class_type === "ControlNetApplyAdvanced")!
  assert.equal(apply[1].inputs.strength, 0.8)
  assert.deepEqual(graph["5"].inputs.positive, [apply[0], 0])
  assert.deepEqual(graph["5"].inputs.negative, [apply[0], 1])
})

test("readRenderInfo exposes frame-set and ControlNet metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-frame-meta-"))
  try {
    const png = join(dir, "9000-42-front.png")
    writeFileSync(png, minimalPng())
    writeFileSync(
      `${png}.json`,
      JSON.stringify({
        seed: 42,
        prompt: "same man",
        frameSet: "frames-abc",
        frameLabel: "front view",
        control: { image: "/sketch.png", model: "scribble.safetensors", strength: 0.9 },
      }),
    )
    const info = readRenderInfo(png)
    assert.equal(info?.frameSet, "frames-abc")
    assert.equal(info?.frameLabel, "front view")
    assert.equal(info?.control?.strength, 0.9)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("posterizeLut quantizes channels to the requested levels", () => {
  const lut = posterizeLut(4)
  assert.equal(lut.length, 256)
  assert.equal(lut[0], 0)
  assert.equal(lut[85], 85)
  assert.equal(lut[128], 170)
  assert.equal(lut[255], 255)

  const three = posterizeLut(3)
  assert.equal(three[0], 0)
  assert.equal(three[128], 128)
  assert.equal(three[255], 255)
})

test("posterize reports effective dither only in palette mode and warns on ignored dither", async () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-posterize-run-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-posterize-home-"))
  try {
    const fakePython = join(home, "fake-python")
    writeFileSync(
      fakePython,
      [
        "#!/usr/bin/env node",
        "const fs = require('fs');",
        "const args = process.argv.slice(2);",
        "fs.copyFileSync(args[2], args[3]);",
        "console.log(JSON.stringify({ width: 64, height: 64 }));",
      ].join("\n"),
    )
    chmodSync(fakePython, 0o755)
    const cfg = {
      home,
      python: fakePython,
      baseUrl: "http://127.0.0.1:1",
      logFile: join(home, "comfy.log"),
      startTimeoutMs: 1000,
      generationTimeoutMs: 5000,
      idleTimeoutMs: 0,
      keepOutput: true,
      source: "env",
    } as ComfyConfig
    writeFileSync(join(session, "source.png"), sizedPng(64, 64))

    const levelsOnly = await posterize(cfg, session, {
      from: "source.png",
      levels: 4,
      dither: true,
    })
    assert.equal(levelsOnly.levels, 4)
    assert.equal(levelsOnly.colors, 0)
    assert.equal(levelsOnly.dither, false)
    assert.match(levelsOnly.warnings?.[0] ?? "", /palette mode/)
    const levelsInfo = readRenderInfo(levelsOnly.path)
    assert.equal(levelsInfo?.posterize?.dither, false)
    assert.match(levelsInfo?.warnings?.[0] ?? "", /palette mode/)

    const palette = await posterize(cfg, session, {
      from: "source.png",
      colors: 16,
      dither: true,
    })
    assert.equal(palette.colors, 16)
    assert.equal(palette.dither, true)
    assert.equal(palette.warnings, undefined)
  } finally {
    rmSync(session, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("readRenderInfo exposes posterize metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-poster-meta-"))
  try {
    const png = join(dir, "5000-42-poster-4l.png")
    writeFileSync(png, minimalPng())
    writeFileSync(
      `${png}.json`,
      JSON.stringify({
        seed: 42,
        prompt: "poster",
        kind: "posterize",
        posterize: { from: "/src.png", levels: 4, colors: 0, dither: false, preserveEdges: true },
      }),
    )
    const info = readRenderInfo(png)
    assert.equal(info?.kind, "posterize")
    assert.equal(info?.posterize?.levels, 4)
    assert.equal(info?.posterize?.preserveEdges, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("buildGraph honours sampler/scheduler/CFG/shift overrides", () => {
  const cfg = { home: "/nonexistent" } as ComfyConfig
  const z = buildGraph(
    cfg,
    "z-image-turbo",
    {
      prompt: "x",
      negativePrompt: "",
      width: 512,
      height: 512,
      steps: 8,
      seed: 1,
      sampler: "euler",
      scheduler: "normal",
      cfg: 2.5,
      shift: 4,
    },
    1,
  )
  const zSampler = Object.values(z).find((n) => n.class_type === "KSampler")!
  assert.equal(zSampler.inputs.sampler_name, "euler")
  assert.equal(zSampler.inputs.scheduler, "normal")
  assert.equal(zSampler.inputs.cfg, 2.5)
  const zShift = Object.values(z).find((n) => n.class_type === "ModelSamplingAuraFlow")!
  assert.equal(zShift.inputs.shift, 4)

  const flux = buildGraph(
    cfg,
    "flux3",
    {
      prompt: "x",
      negativePrompt: "",
      width: 512,
      height: 512,
      steps: 30,
      seed: 1,
      sampler: "dpmpp_2m",
      cfg: 3.5,
    },
    1,
  )
  const select = Object.values(flux).find((n) => n.class_type === "KSamplerSelect")!
  assert.equal(select.inputs.sampler_name, "dpmpp_2m")
  const guider = Object.values(flux).find((n) => n.class_type === "CFGGuider")!
  assert.equal(guider.inputs.cfg, 3.5)
})

test("buildEnhanceGraph uses the local prompt upsampler", () => {
  const home = mkdtempSync(join(tmpdir(), "comfy-enhance-"))
  mkdirSync(join(home, "models", "text_encoders"), { recursive: true })
  writeFileSync(
    join(home, "models", "text_encoders", "qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors"),
    "",
  )
  const cfg = { home } as ComfyConfig
  const graph = buildEnhanceGraph(cfg, "a fox in a forest")
  const nodes = Object.entries(graph)
  const clip = nodes.find(([, n]) => n.class_type === "CLIPLoader")!
  assert.equal(clip[1].inputs.type, "flux3")
  const gen = nodes.find(([, n]) => n.class_type === "TextGenerate")!
  assert.equal(gen[1].inputs.prompt, "a fox in a forest")
  assert.equal(gen[1].inputs.sampling_mode, "off")
  const save = nodes.find(([, n]) => n.class_type === "SaveText")!
  assert.deepEqual(save[1].inputs.text, [gen[0], 0])
  rmSync(home, { recursive: true, force: true })
})

test("manga-color tokens and FLUX3 illustrated-style warning", () => {
  const flux = applyStyle("manga-color", "flux2", "a fox", "")
  assert.equal(flux.prompt, "A full-colour manga page of a fox")

  const sdxl = applyStyle("manga-color", "sdxl", "a fox", "")
  assert.match(sdxl.prompt, /^a fox, colour manga, full colour manga page/)
  assert.match(sdxl.negativePrompt, /black and white, monochrome/)

  assert.deepEqual(styleWarnings("manga", "flux3", false), [])
  assert.match(styleWarnings("manga", "flux3", true)[0] ?? "", /flux2/)
  assert.match(styleWarnings("manga-color", "flux3", true)[0] ?? "", /posterised/)
  assert.deepEqual(styleWarnings("manga", "flux2", true), [])
  assert.deepEqual(styleWarnings("watercolor", "flux3", true), [])
})

test("style default model routing resolves with explicit override", () => {
  assert.equal(defaultModelForStyle("photoreal"), "flux2")
  assert.equal(defaultModelForStyle("illumination"), "z-image-turbo")
  assert.equal(defaultModelForStyle("illustration"), "sdxl")
  assert.equal(defaultModelForStyle("anime"), "flux2")
  assert.equal(defaultModelForStyle("graphic"), "sdxl")
  assert.equal(defaultModelForStyle("watercolor"), "sdxl")
  assert.equal(defaultModelForStyle("manga"), "flux2")
  assert.equal(defaultModelForStyle("manga-color"), "flux2")
  assert.equal(defaultModelForStyle("pixel"), "flux2")
  assert.equal(defaultModelForStyle("vintage"), "sdxl")
  assert.equal(defaultModelForStyle("blueprint"), "sdxl")
  assert.equal(defaultModelForStyle("ink"), "flux2")
  assert.equal(defaultModelForStyle(), "z-image-turbo")
})

test("FLUX2 manga warning fires only when the prompt names colours", () => {
  const prompt = "a young woman with vivid green eyes and long red braided hair"
  assert.match(styleWarnings("manga", "flux2", false, prompt)[0] ?? "", /colour-free/)
  assert.deepEqual(styleWarnings("manga", "flux2", false, "a woman with braided hair"), [])
  assert.deepEqual(styleWarnings("manga", "sdxl", false, prompt), [])
  assert.deepEqual(styleWarnings("manga", "flux3", false, prompt), [])
  assert.deepEqual(styleWarnings("manga-color", "flux2", false, prompt), [])
})

test("cropGeometry handles aspect anchors, boxes and output scaling", () => {
  assert.deepEqual(cropGeometry(1024, 768, { aspect: "4:5" }), {
    box: { x: 205, y: 0, width: 614, height: 768 },
    outputWidth: 614,
    outputHeight: 768,
  })
  assert.deepEqual(cropGeometry(1024, 768, { aspect: "1:1", anchor: "left" }).box, {
    x: 0,
    y: 0,
    width: 768,
    height: 768,
  })
  assert.deepEqual(cropGeometry(1024, 768, { aspect: "1:1", anchor: "right" }).box, {
    x: 256,
    y: 0,
    width: 768,
    height: 768,
  })
  assert.deepEqual(cropGeometry(600, 1000, { aspect: "1:1", anchor: "top" }).box, {
    x: 0,
    y: 0,
    width: 600,
    height: 600,
  })
  assert.deepEqual(cropGeometry(600, 1000, { aspect: "1:1", anchor: "bottom" }).box, {
    x: 0,
    y: 400,
    width: 600,
    height: 600,
  })

  const boxed = cropGeometry(1000, 500, {
    box: { x: 10, y: 20, width: 100, height: 50 },
    width: 200,
  })
  assert.deepEqual(boxed, {
    box: { x: 10, y: 20, width: 100, height: 50 },
    outputWidth: 200,
    outputHeight: 100,
  })

  const scaled = cropGeometry(1000, 500, { aspect: "16:9", width: 1600 })
  assert.deepEqual(scaled.box, { x: 56, y: 0, width: 889, height: 500 })
  assert.deepEqual([scaled.outputWidth, scaled.outputHeight], [1600, 900])

  assert.throws(() => cropGeometry(100, 100, { box: { x: 0, y: 0, width: 10, height: 10 }, aspect: "1:1" }), /either box or aspect/)
  assert.throws(() => cropGeometry(100, 100, { box: { x: 90, y: 0, width: 20, height: 10 } }), /fit inside/)
  assert.throws(() => cropGeometry(100, 100, { aspect: "nope" }), /Unknown aspect/)
  assert.throws(() => cropGeometry(100, 100, { anchor: "middle" as any }), /Unknown anchor/)
})

test("compositeToneWarnings flags split seam luma/saturation/contrast mismatches", () => {
  const sample = (luma: number, saturation: number, contrast: number) => ({
    luma,
    saturation,
    contrast,
  })
  const overall = sample(120, 60, 40)
  const split = {
    direction: "vertical" as const,
    stripWidth: 22,
    first: sample(140, 75, 45),
    second: sample(100, 45, 30),
    seamFirst: sample(136, 70, 42),
    seamSecond: sample(104, 50, 34),
    seamDeltaLuma: 32,
    seamDeltaSaturation: 20,
    seamDeltaContrast: 8,
    sectionDeltaLuma: 40,
    sectionDeltaSaturation: 30,
    band: sample(120, 60, 38),
  }
  assert.equal(COMPOSITE_TONE_THRESHOLDS.luma, 35)
  assert.equal(COMPOSITE_TONE_THRESHOLDS.saturation, 40)
  assert.equal(COMPOSITE_TONE_THRESHOLDS.contrast, 45)
  assert.deepEqual(compositeToneWarnings(undefined), [])
  assert.deepEqual(compositeToneWarnings({ overall }), [])
  assert.deepEqual(compositeToneWarnings({ overall, split }), [])
  assert.deepEqual(compositeToneWarnings({ overall, split }), [])

  const mismatched = {
    ...split,
    direction: "horizontal" as const,
    seamDeltaLuma: 35,
    seamDeltaSaturation: 40,
    seamDeltaContrast: 45,
  }
  const warnings = compositeToneWarnings({ overall, split: mismatched }, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /left\/right boundary/)
  assert.match(warnings[0], /hard split, blend 0/)
  assert.match(warnings[0], /luma Δ35\.0\/255/)
  assert.match(warnings[0], /saturation Δ40\.0\/255/)
  assert.match(warnings[0], /contrast Δ45\.0/)
  assert.match(warnings[0], /split_ratio/)

  const auto = compositeToneWarnings(
    { overall, split: { ...split, seamDeltaLuma: 44, seamDeltaSaturation: 10, seamDeltaContrast: 10 } },
    64,
    true,
  )
  assert.match(auto[0] ?? "", /top\/bottom boundary \(auto blend 64px; 22px strips each side\)/)
  assert.match(auto[0] ?? "", /luma Δ44\.0\/255/)
  assert.doesNotMatch(auto[0] ?? "", /saturation Δ/)
})

test("composite surfaces script tone diagnostics and seam warnings in metadata", async () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-composite-tone-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-composite-tone-home-"))
  try {
    const fakePython = join(home, "fake-python")
    writeFileSync(
      fakePython,
      [
        "#!/usr/bin/env node",
        "const fs = require('fs');",
        "const args = process.argv.slice(2);",
        "fs.copyFileSync(args[2], args[3]);",
        "const buf = fs.readFileSync(args[3]);",
        "buf.writeUInt32BE(320, 16);",
        "buf.writeUInt32BE(160, 20);",
        "fs.writeFileSync(args[3], buf);",
        "const tone = {",
        "  overall: { luma: 120, saturation: 60, contrast: 40 },",
        "  split: {",
        "    direction: 'vertical', stripWidth: 8,",
        "    first: { luma: 150, saturation: 80, contrast: 50 },",
        "    second: { luma: 90, saturation: 30, contrast: 20 },",
        "    seamFirst: { luma: 148, saturation: 75, contrast: 48 },",
        "    seamSecond: { luma: 92, saturation: 35, contrast: 22 },",
        "    seamDeltaLuma: 56, seamDeltaSaturation: 40, seamDeltaContrast: 26,",
        "    sectionDeltaLuma: 60, sectionDeltaSaturation: 50,",
        "    band: { luma: 120, saturation: 55, contrast: 35 },",
        "  },",
        "};",
        "console.log(JSON.stringify({ width: 320, height: 160, warnings: ['layer 1: mask coverage note'], tone }));",
      ].join("\n"),
    )
    chmodSync(fakePython, 0o755)
    const cfg = { home, python: fakePython, baseUrl: "http://127.0.0.1:1" } as ComfyConfig
    writeFileSync(join(session, "top.png"), sizedPng(320, 160))
    writeFileSync(join(session, "bottom.png"), sizedPng(320, 160))
    const result = await composite(cfg, session, {
      from: "top.png",
      layers: [{ image: "bottom.png" }],
      split: "vertical",
      width: 320,
      height: 160,
      blend: 32,
      path: "toned.png",
    })
    assert.equal(result.tone?.overall.luma, 120)
    assert.equal(result.tone?.split?.stripWidth, 8)
    assert.equal(result.tone?.split?.seamDeltaLuma, 56)
    assert.equal(result.tone?.split?.band?.saturation, 55)
    assert.equal(result.warnings?.length, 2)
    assert.match(result.warnings?.[0] ?? "", /mask coverage note/)
    assert.match(result.warnings?.[1] ?? "", /Seam tone mismatch across the top\/bottom boundary/)
    assert.match(result.warnings?.[1] ?? "", /blend 32px/)
    assert.match(result.warnings?.[1] ?? "", /luma Δ56\.0\/255/)
    const meta = readRenderInfo(result.path)?.composite
    assert.equal(meta?.tone?.split?.seamDeltaLuma, 56)
    assert.equal(meta?.tone?.split?.seamDeltaSaturation, 40)
    assert.equal(meta?.tone?.split?.band?.luma, 120)
    assert.equal(meta?.tone?.overall.contrast, 40)
  } finally {
    rmSync(session, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("compositeGeometry validates boxes, masks, feather and scaling plan", () => {
  const plan = compositeGeometry(1920, 432, [
    {
      image: "manta.png",
      mask: "manta_mask.png",
      box: { x: 100.2, y: 235.4, width: 450, height: 180 },
      feather: 2.6,
      imageWidth: 450,
      imageHeight: 180,
      maskWidth: 450,
      maskHeight: 180,
    },
  ])
  assert.deepEqual(plan, [
    {
      image: "manta.png",
      box: { x: 100, y: 235, width: 450, height: 180 },
      mask: "manta_mask.png",
      feather: 3,
      imageWidth: 450,
      imageHeight: 180,
      maskWidth: 450,
      maskHeight: 180,
    },
  ])

  // Layer/mask are allowed to be larger or smaller than the box (scaled in PIL),
  // but mask must match its layer's source dimensions.
  const scaled = compositeGeometry(1920, 432, [
    {
      image: "tile.png",
      box: { x: 100, y: 235, width: 450, height: 180 },
      imageWidth: 640,
      imageHeight: 256,
    },
  ])
  assert.equal(scaled[0].box.width, 450)
  assert.equal(scaled[0].feather, 0)

  const transformed = compositeGeometry(1920, 432, [
    {
      image: "tile.png",
      box: { x: 100, y: 235, width: 450, height: 180 },
      flip: "horizontal",
      rotate: -90,
      imageWidth: 640,
      imageHeight: 256,
    },
  ])
  assert.equal(transformed[0].flip, "horizontal")
  assert.equal(transformed[0].rotate, 270)
  assert.equal(compositeGeometry(1920, 432, [
    { image: "tile.png", box: { x: 0, y: 0, width: 10, height: 10 }, rotate: 360, imageWidth: 10, imageHeight: 10 },
  ])[0].rotate, undefined)
  assert.throws(
    () =>
      compositeGeometry(1920, 432, [
        {
          image: "tile.png",
          box: { x: 0, y: 0, width: 10, height: 10 },
          flip: "diagonal" as any,
          imageWidth: 10,
          imageHeight: 10,
        },
      ]),
    /flip must be none, horizontal, vertical or both/,
  )

  assert.throws(() => compositeGeometry(1920, 432, []), /at least one layer/)
  assert.throws(
    () =>
      compositeGeometry(1920, 432, [
        { image: "a.png", box: { x: -1, y: 0, width: 10, height: 10 }, imageWidth: 10, imageHeight: 10 },
      ]),
    /must fit inside/,
  )
  assert.throws(
    () =>
      compositeGeometry(1920, 432, [
        { image: "a.png", box: { x: 1900, y: 0, width: 50, height: 10 }, imageWidth: 50, imageHeight: 10 },
      ]),
    /must fit inside/,
  )
  assert.throws(
    () =>
      compositeGeometry(1920, 432, [
        { image: "a.png", box: { x: 100, y: 400, width: 50, height: 50 }, imageWidth: 50, imageHeight: 50 },
      ]),
    /must fit inside/,
  )
  assert.throws(
    () =>
      compositeGeometry(1920, 432, [
        { image: "a.png", box: { x: 0, y: 0, width: 0, height: 10 }, imageWidth: 10, imageHeight: 10 },
      ]),
    /positive/,
  )
  assert.throws(
    () =>
      compositeGeometry(1920, 432, [
        {
          image: "a.png",
          mask: "mask.png",
          box: { x: 0, y: 0, width: 10, height: 10 },
          imageWidth: 450,
          imageHeight: 180,
          maskWidth: 318,
          maskHeight: 147,
        },
      ]),
    /mask is 318x147 but the layer image is 450x180/,
  )
  assert.throws(
    () =>
      compositeGeometry(1920, 432, [
        {
          image: "a.png",
          box: { x: 0, y: 0, width: 10, height: 10 },
          feather: 300,
          imageWidth: 10,
          imageHeight: 10,
        },
      ]),
    /feather must be between 0 and 256/,
  )
})

test("compositeOutputSize and compositeSplitLayout resolve final canvas geometry", () => {
  assert.deepEqual(compositeOutputSize(1920, 384), { width: 1920, height: 384 })
  assert.deepEqual(compositeOutputSize(1920, 384, 960), { width: 960, height: 192 })
  assert.deepEqual(compositeOutputSize(1920, 384, undefined, 768), { width: 3840, height: 768 })
  assert.deepEqual(compositeOutputSize(1920, 384, 1920, 768), { width: 1920, height: 768 })
  assert.throws(() => compositeOutputSize(0, 10), /Invalid base size/)
  assert.throws(() => compositeOutputSize(10, 10, 0), /between 1 and 8192/)
  assert.throws(() => compositeOutputSize(10, 10, 9000), /between 1 and 8192/)
  assert.throws(() => compositeOutputSize(8000, 1000, undefined, 4000), /exceeds 8192/)

  // Omitting blend now selects an automatic soft blend (~15% of the split axis).
  assert.deepEqual(compositeSplitLayout(1920, 432, "vertical"), {
    direction: "vertical",
    ratio: 0.5,
    firstBox: { x: 0, y: 0, width: 1920, height: 248 },
    secondBox: { x: 0, y: 184, width: 1920, height: 248 },
    blend: 64,
    blendAuto: true,
    blendCurve: "smooth",
    blendBand: { x: 0, y: 184, width: 1920, height: 64 },
  })
  // Explicit blend: 0 requests the hard split.
  assert.deepEqual(compositeSplitLayout(1920, 768, "vertical", 0.5, 0), {
    direction: "vertical",
    ratio: 0.5,
    firstBox: { x: 0, y: 0, width: 1920, height: 384 },
    secondBox: { x: 0, y: 384, width: 1920, height: 384 },
  })
  assert.deepEqual(compositeSplitLayout(1920, 768, "vertical", 0.6, 0)?.firstBox, {
    x: 0,
    y: 0,
    width: 1920,
    height: 461,
  })
  assert.deepEqual(compositeSplitLayout(1920, 768, "vertical", 0.6, 0)?.secondBox, {
    x: 0,
    y: 461,
    width: 1920,
    height: 307,
  })
  assert.deepEqual(compositeSplitLayout(1000, 500, "horizontal", 0.35, 0), {
    direction: "horizontal",
    ratio: 0.35,
    firstBox: { x: 0, y: 0, width: 350, height: 500 },
    secondBox: { x: 350, y: 0, width: 650, height: 500 },
  })
  assert.deepEqual(compositeSplitLayout(1920, 432, "vertical", 0.5, 64), {
    direction: "vertical",
    ratio: 0.5,
    firstBox: { x: 0, y: 0, width: 1920, height: 248 },
    secondBox: { x: 0, y: 184, width: 1920, height: 248 },
    blend: 64,
    blendCurve: "smooth",
    blendBand: { x: 0, y: 184, width: 1920, height: 64 },
  })
  assert.deepEqual(compositeSplitLayout(1920, 432, "horizontal", 0.5, 40, "linear"), {
    direction: "horizontal",
    ratio: 0.5,
    firstBox: { x: 0, y: 0, width: 980, height: 432 },
    secondBox: { x: 940, y: 0, width: 980, height: 432 },
    blend: 40,
    blendCurve: "linear",
    blendBand: { x: 940, y: 0, width: 40, height: 432 },
  })
  assert.equal(compositeSplitLayout(1000, 500, "none"), undefined)
  assert.throws(() => compositeSplitLayout(100, 100, "diagonal" as any), /vertical.*horizontal/)
  assert.throws(() => compositeSplitLayout(100, 100, "vertical", 0.01), /split_ratio/)
  assert.throws(() => compositeSplitLayout(100, 100, "vertical", 0.99), /split_ratio/)
  assert.throws(() => compositeSplitLayout(100, 100, "vertical", 0.5, 100), /blend 100px must be smaller/)
  assert.throws(() => compositeSplitLayout(100, 100, "vertical", 0.5, 10, "zigzag" as any), /blend_curve/)
})

test("compositeGeometry supports split boxes, fit/anchor and destination clip masks", () => {
  const split = compositeGeometry(
    1920,
    768,
    [
      {
        image: "bottom.png",
        imageWidth: 1920,
        imageHeight: 384,
        fit: "contain",
        anchor: "bottom-right",
      },
    ],
    { split: "vertical", splitRatio: 0.5, blend: 0 },
  )
  assert.deepEqual(split[0].box, { x: 0, y: 384, width: 1920, height: 384 })
  assert.equal(split[0].fit, "contain")
  assert.equal(split[0].anchor, "bottom-right")

  const blended = compositeGeometry(
    1920,
    432,
    [{ image: "bottom.png", imageWidth: 1920, imageHeight: 256 }],
    { split: "vertical", splitRatio: 0.5, blend: 64 },
  )
  assert.deepEqual(blended[0].box, { x: 0, y: 184, width: 1920, height: 248 })

  const covered = compositeGeometry(1920, 768, [
    {
      image: "a.png",
      box: { x: 0, y: 0, width: 1920, height: 768 },
      imageWidth: 640,
      imageHeight: 480,
      clipMask: "clip.png",
      clipMaskWidth: 1920,
      clipMaskHeight: 768,
      fit: "cover",
      anchor: "top-left",
      anchorX: 0.25,
      anchorY: 0.75,
    },
  ])
  assert.equal(covered[0].fit, "cover")
  assert.equal(covered[0].anchor, "top-left")
  assert.equal(covered[0].anchorX, 0.25)
  assert.equal(covered[0].anchorY, 0.75)
  assert.equal(covered[0].clipMask, "clip.png")
  assert.equal(covered[0].clipMaskWidth, 1920)
  assert.equal(covered[0].clipMaskHeight, 768)

  // Default fit/anchor stay omitted for backward-compatible plan shape.
  const plain = compositeGeometry(100, 100, [
    { image: "a.png", box: { x: 0, y: 0, width: 10, height: 10 }, imageWidth: 10, imageHeight: 10 },
  ])
  assert.equal("fit" in plain[0], false)
  assert.equal("anchor" in plain[0], false)
  assert.equal("clipMask" in plain[0], false)

  assert.throws(
    () =>
      compositeGeometry(
        1920,
        768,
        [
          { image: "a.png", imageWidth: 10, imageHeight: 10 },
          { image: "b.png", imageWidth: 10, imageHeight: 10 },
        ],
        { split: "vertical" },
      ),
    /two-image helper.*exactly one/,
  )
  assert.throws(
    () => compositeGeometry(1920, 768, [{ image: "a.png", imageWidth: 10, imageHeight: 10 }]),
    /needs a box.*split/,
  )
  assert.throws(
    () =>
      compositeGeometry(100, 100, [
        {
          image: "a.png",
          box: { x: 0, y: 0, width: 10, height: 10 },
          imageWidth: 10,
          imageHeight: 10,
          fit: "tile" as any,
        },
      ]),
    /fit must be stretch, cover, contain or none/,
  )
  assert.throws(
    () =>
      compositeGeometry(100, 100, [
        {
          image: "a.png",
          box: { x: 0, y: 0, width: 10, height: 10 },
          imageWidth: 10,
          imageHeight: 10,
          anchor: "middle" as any,
        },
      ]),
    /anchor "middle" is not supported/,
  )
  assert.throws(
    () =>
      compositeGeometry(100, 100, [
        {
          image: "a.png",
          box: { x: 0, y: 0, width: 10, height: 10 },
          imageWidth: 10,
          imageHeight: 10,
          anchorX: 1.5,
        },
      ]),
    /anchor_x must be between 0 and 1/,
  )
  assert.throws(
    () =>
      compositeGeometry(100, 100, [
        {
          image: "a.png",
          box: { x: 0, y: 0, width: 10, height: 10 },
          imageWidth: 10,
          imageHeight: 10,
          clipMask: "clip.png",
          clipMaskWidth: 50,
          clipMaskHeight: 50,
        },
      ]),
    /clip mask is 50x50 but the output canvas is 100x100/,
  )
})

test("composite passes canvas/split/base config and records metadata", async () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-composite-v2-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-composite-v2-home-"))
  try {
    const callsFile = join(session, "calls.json")
    const fakePython = join(home, "fake-python")
    writeFileSync(
      fakePython,
      [
        "#!/usr/bin/env node",
        "const fs = require('fs');",
        "const args = process.argv.slice(2);",
        "const payload = { layers: JSON.parse(args[4]), config: JSON.parse(args[5]) };",
        "const calls = fs.existsSync(" + JSON.stringify(callsFile) + ") ? JSON.parse(fs.readFileSync(" + JSON.stringify(callsFile) + ", 'utf8')) : [];",
        "calls.push(payload);",
        "fs.writeFileSync(" + JSON.stringify(callsFile) + ", JSON.stringify(calls));",
        "if (payload.config.previews) {",
        "  if (payload.config.previews.base) fs.copyFileSync(args[2], payload.config.previews.base);",
        "  (payload.config.previews.layers || []).forEach((p, i) => { if (p && payload.layers[i]) fs.copyFileSync(payload.layers[i].image, p); });",
        "}",
        "fs.copyFileSync(args[2], args[3]);",
        "const buf = fs.readFileSync(args[3]);",
        "buf.writeUInt32BE(payload.config.canvas.width, 16);",
        "buf.writeUInt32BE(payload.config.canvas.height, 20);",
        "fs.writeFileSync(args[3], buf);",
        "console.log(JSON.stringify({ width: payload.config.canvas.width, height: payload.config.canvas.height, warnings: [] }));",
      ].join("\n"),
    )
    chmodSync(fakePython, 0o755)
    const cfg = { home, python: fakePython, baseUrl: "http://127.0.0.1:1" } as ComfyConfig
    writeFileSync(join(session, "top.png"), sizedPng(1920, 384))
    writeFileSync(join(session, "top.png.json"), JSON.stringify({ seed: 7, prompt: "split", model: "flux2" }))
    writeFileSync(join(session, "bottom.png"), sizedPng(1920, 384))
    writeFileSync(join(session, "split-clip.png"), sizedPng(1920, 768))

    const split = await composite(cfg, session, {
      from: "top.png",
      layers: [{ image: "bottom.png" }],
      split: "vertical",
      width: 1920,
      height: 768,
      blend: 0,
      clipMask: "split-clip.png",
      path: "vertical-split.png",
    })
    assert.equal(split.width, 1920)
    assert.equal(split.height, 768)
    assert.equal(split.sourceWidth, 1920)
    assert.equal(split.sourceHeight, 384)
    assert.equal(split.fit, "cover")
    assert.deepEqual(split.split, {
      direction: "vertical",
      ratio: 0.5,
      firstBox: { x: 0, y: 0, width: 1920, height: 384 },
      secondBox: { x: 0, y: 384, width: 1920, height: 384 },
    })
    assert.deepEqual(split.layers[0].box, { x: 0, y: 384, width: 1920, height: 384 })
    assert.equal(split.layers[0].fit, "cover")
    assert.equal(split.layers[0].clipMask, join(session, "split-clip.png"))
    const splitMeta = readRenderInfo(split.path)?.composite
    assert.equal(splitMeta?.width, 1920)
    assert.equal(splitMeta?.height, 768)
    assert.equal(splitMeta?.fit, "cover")
    assert.deepEqual(splitMeta?.split?.secondBox, split.split?.secondBox)
    assert.equal(splitMeta?.layers[0].clipMask, join(session, "split-clip.png"))
    let calls = JSON.parse(readFileSync(callsFile, "utf8"))
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].config.canvas, { width: 1920, height: 768 })
    assert.deepEqual(calls[0].config.base, {
      box: { x: 0, y: 0, width: 1920, height: 384 },
      fit: "cover",
      anchor: "center",
    })
    assert.equal(calls[0].layers[0].fit, "cover")
    assert.equal(calls[0].layers[0].clipMask, join(session, "split-clip.png"))

    // Non-split resized composite with per-layer contain/anchor and override clip mask.
    writeFileSync(join(session, "small-clip.png"), sizedPng(960, 384))
    const resized = await composite(cfg, session, {
      from: "top.png",
      width: 960,
      height: 384,
      anchor: "bottom-right",
      anchorX: 0.2,
      anchorY: 0.8,
      layers: [
        {
          image: "bottom.png",
          box: { x: 0, y: 0, width: 960, height: 384 },
          fit: "contain",
          anchor: "bottom-right",
          anchorX: 0.75,
          clipMask: "small-clip.png",
        },
      ],
      path: "resized.png",
    })
    assert.equal(resized.fit, "stretch")
    assert.deepEqual(resized.layers[0].box, { x: 0, y: 0, width: 960, height: 384 })
    assert.equal(resized.layers[0].fit, "contain")
    assert.equal(resized.layers[0].anchor, "bottom-right")
    assert.equal(resized.layers[0].anchorX, 0.75)
    assert.equal(resized.layers[0].anchorY, 0.8)
    const resizedMeta = readRenderInfo(resized.path)?.composite
    assert.equal(resizedMeta?.width, 960)
    assert.equal(resizedMeta?.height, 384)
    assert.equal(resizedMeta?.layers[0].fit, "contain")
    assert.equal(resizedMeta?.layers[0].anchor, "bottom-right")
    assert.equal(resizedMeta?.layers[0].anchorX, 0.75)
    assert.equal(resizedMeta?.layers[0].anchorY, 0.8)
    assert.equal(resizedMeta?.anchorX, 0.2)
    assert.equal(resizedMeta?.anchorY, 0.8)
    assert.equal(resizedMeta?.layers[0].clipMask, join(session, "small-clip.png"))
    calls = JSON.parse(readFileSync(callsFile, "utf8"))
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].config.base, {
      box: { x: 0, y: 0, width: 960, height: 384 },
      fit: "stretch",
      anchor: "bottom-right",
      anchorX: 0.2,
      anchorY: 0.8,
    })
    assert.equal(calls[1].layers[0].anchor, "bottom-right")
    assert.equal(calls[1].layers[0].anchorX, 0.75)
    assert.equal(calls[1].layers[0].anchorY, 0.8)
    assert.equal(calls[1].layers[0].clipMask, join(session, "small-clip.png"))

    const blended = await composite(cfg, session, {
      from: "top.png",
      layers: [{ image: "bottom.png" }],
      split: "vertical",
      width: 1920,
      height: 432,
      blend: 64,
      path: "blended.png",
    })
    assert.deepEqual(blended.split, {
      direction: "vertical",
      ratio: 0.5,
      firstBox: { x: 0, y: 0, width: 1920, height: 248 },
      secondBox: { x: 0, y: 184, width: 1920, height: 248 },
      blend: 64,
      blendCurve: "smooth",
      blendBand: { x: 0, y: 184, width: 1920, height: 64 },
    })
    assert.deepEqual(blended.layers[0].box, { x: 0, y: 184, width: 1920, height: 248 })
    const blendedMeta = readRenderInfo(blended.path)?.composite
    assert.equal(blendedMeta?.split?.blend, 64)
    assert.deepEqual(blendedMeta?.split?.blendBand, { x: 0, y: 184, width: 1920, height: 64 })
    calls = JSON.parse(readFileSync(callsFile, "utf8"))
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2].layers[0].fadeIn, { axis: "y", length: 64, curve: "smooth" })
    assert.deepEqual(calls[2].config.base.box, { x: 0, y: 0, width: 1920, height: 248 })

    const preview = await composite(cfg, session, {
      from: "top.png",
      layers: [{ image: "bottom.png" }],
      split: "vertical",
      width: 1920,
      height: 432,
      blend: 96,
      path: "planned-final.png",
      preview: true,
    })
    assert.equal(preview.preview, true)
    assert.equal(preview.path, join(session, "planned-final-preview.png"))
    assert.equal(preview.plannedPath, join(session, "planned-final.png"))
    assert.equal(existsSync(preview.path), true)
    assert.equal(existsSync(preview.plannedPath as string), false)
    assert.equal(existsSync(`${preview.path}.json`), false)
    assert.equal(preview.previews?.length, 2)
    assert.equal(preview.previews?.[0].role, "base")
    assert.equal(preview.previews?.[0].path, join(session, "planned-final-preview-base.png"))
    assert.deepEqual(preview.previews?.[0].box, { x: 0, y: 0, width: 1920, height: 264 })
    assert.equal(preview.previews?.[1].role, "layer")
    assert.equal(preview.previews?.[1].path, join(session, "planned-final-preview-layer-1.png"))
    assert.deepEqual(preview.previews?.[1].box, { x: 0, y: 168, width: 1920, height: 264 })
    assert.equal(existsSync(preview.previews![0].path), true)
    assert.equal(existsSync(preview.previews![1].path), true)
    calls = JSON.parse(readFileSync(callsFile, "utf8"))
    assert.equal(calls.length, 4)
    assert.deepEqual(calls[3].config.previews, {
      base: join(session, "planned-final-preview-base.png"),
      layers: [join(session, "planned-final-preview-layer-1.png")],
    })

    // Omitting blend in split mode auto-selects 64px for a 432px-tall canvas.
    const autoBlend = await composite(cfg, session, {
      from: "top.png",
      layers: [{ image: "bottom.png" }],
      split: "vertical",
      width: 1920,
      height: 432,
      path: "auto-blend.png",
    })
    assert.equal(autoBlend.split?.blend, 64)
    assert.equal(autoBlend.split?.blendAuto, true)
    assert.deepEqual(autoBlend.split?.firstBox, { x: 0, y: 0, width: 1920, height: 248 })
    calls = JSON.parse(readFileSync(callsFile, "utf8"))
    assert.equal(calls.length, 5)
    assert.deepEqual(calls[4].layers[0].fadeIn, { axis: "y", length: 64, curve: "smooth" })

    await assert.rejects(
      () =>
        composite(cfg, session, {
          from: "top.png",
          layers: [{ image: "bottom.png", box: { x: 0, y: 0, width: 10, height: 10 } }],
          clipMask: "small-clip.png",
        }),
      /Top-level clip mask is 960x384 but the output canvas is 1920x384/,
    )
    await assert.rejects(
      () =>
        composite(cfg, session, {
          from: "top.png",
          layers: [{ image: "bottom.png" }, { image: "bottom.png" }],
          split: "vertical",
          width: 1920,
          height: 768,
        }),
      /two-image helper.*exactly one/,
    )
  } finally {
    rmSync(session, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("subjectTileDimensions picks model-safe min-side/aspect tiles", () => {
  assert.deepEqual(subjectTileDimensions(450, 180), { width: 640, height: 256 })
  assert.deepEqual(subjectTileDimensions(180, 450), { width: 256, height: 640 })
  assert.deepEqual(subjectTileDimensions(100, 100), { width: 256, height: 256 })
  assert.deepEqual(subjectTileDimensions(1920, 100), { width: 2048, height: 256 })
  const odd = subjectTileDimensions(319, 147)
  assert.deepEqual(odd, { width: 560, height: 256 })
  for (const value of [odd.width, odd.height, subjectTileDimensions(1000, 400).width]) {
    assert.equal(value % 16, 0)
    assert.ok(value >= 256 && value <= 2048)
  }
})

test("subjectTilePlan resolves mask bounds, coverage and tile size", () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-subject-plan-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-subject-plan-home-"))
  try {
    const fakePython = join(home, "fake-python")
    writeFileSync(
      fakePython,
      [
        "#!/usr/bin/env node",
        "const path = require('path');",
        "const name = path.basename(process.argv[process.argv.length - 1]);",
        "let out;",
        "if (name.includes('banner_mask')) out = { width: 1920, height: 432, maskPixels: 81000, bounds: [100, 235, 550, 415] };",
        "else if (name.includes('full_mask')) out = { width: 1920, height: 432, maskPixels: 800000, bounds: [0, 0, 1920, 432] };",
        "else if (name.includes('empty_mask')) out = { width: 1920, height: 432, maskPixels: 0, bounds: null };",
        "else out = { width: 1920, height: 432, maskPixels: 100, bounds: [0, 0, 5, 5] };",
        "console.log(JSON.stringify(out));",
      ].join("\n"),
    )
    chmodSync(fakePython, 0o755)
    const cfg = { home, python: fakePython, baseUrl: "http://127.0.0.1:1" } as ComfyConfig
    writeFileSync(join(session, "banner.png"), sizedPng(1920, 432))
    writeFileSync(join(session, "banner_mask.png"), sizedPng(1920, 432))
    const plan = subjectTilePlan(cfg, session, { from: "banner.png" })
    assert.equal(plan.from, join(session, "banner.png"))
    assert.equal(plan.mask, join(session, "banner_mask.png"))
    assert.deepEqual(plan.bounds, { x: 100, y: 235, width: 450, height: 180 })
    assert.deepEqual([plan.tileWidth, plan.tileHeight], [640, 256])
    assert.ok(Math.abs(plan.coverage - 81000 / (1920 * 432)) < 1e-9)
    assert.equal(plan.warnings, undefined)

    // Empty mask and missing/size-mismatched masks fail before generation.
    writeFileSync(join(session, "empty.png"), sizedPng(1920, 432))
    writeFileSync(join(session, "empty_mask.png"), sizedPng(1920, 432))
    assert.throws(
      () => subjectTilePlan(cfg, session, { from: "empty.png" }),
      /Target mask is empty/,
    )
    writeFileSync(join(session, "nomask.png"), sizedPng(1920, 432))
    assert.throws(() => subjectTilePlan(cfg, session, { from: "nomask.png" }), /No target mask/)
    writeFileSync(join(session, "small.png"), sizedPng(1920, 432))
    writeFileSync(join(session, "small_mask.png"), sizedPng(100, 100))
    assert.throws(
      () => subjectTilePlan(cfg, session, { from: "small.png" }),
      /Mask is 100x100 but the source is 1920x432/,
    )

    // Background-sized masks still plan but warn.
    writeFileSync(join(session, "full.png"), sizedPng(1920, 432))
    writeFileSync(join(session, "full_mask.png"), sizedPng(1920, 432))
    const full = subjectTilePlan(cfg, session, { from: "full.png" })
    assert.match(full.warnings?.[0] ?? "", /covers 96\.5% of the source image/)
  } finally {
    rmSync(session, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("insertSubject validates masks, composites with insert metadata and avoids overwrites", async () => {
  const session = mkdtempSync(join(tmpdir(), "comfy-insert-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-insert-home-"))
  try {
    const fakePython = join(home, "fake-python")
    writeFileSync(
      fakePython,
      [
        "#!/usr/bin/env node",
        "const fs = require('fs');",
        "const path = require('path');",
        "const args = process.argv.slice(2);",
        "if (args.length >= 5) {",
        "  fs.copyFileSync(args[2], args[3]);",
        "  console.log(JSON.stringify({ width: 1920, height: 432, warnings: [] }));",
        "  process.exit(0);",
        "}",
        "const name = path.basename(args[args.length - 1]);",
        "let out;",
        "if (name.includes('banner_mask')) out = { width: 1920, height: 432, maskPixels: 81000, bounds: [100, 235, 550, 415] };",
        "else if (name.includes('full_subject')) out = { width: 640, height: 256, maskPixels: 150000, bounds: [0, 0, 640, 256] };",
        "else if (name.includes('empty_subject')) out = { width: 640, height: 256, maskPixels: 0, bounds: null };",
        "else if (name.includes('wrong_subject')) out = { width: 300, height: 300, maskPixels: 100, bounds: [0, 0, 10, 10] };",
        "else out = { width: 640, height: 256, maskPixels: 20480, bounds: [10, 20, 210, 120] };",
        "console.log(JSON.stringify(out));",
      ].join("\n"),
    )
    chmodSync(fakePython, 0o755)
    const cfg = {
      home,
      python: fakePython,
      baseUrl: "http://127.0.0.1:1",
      logFile: join(home, "comfy.log"),
      startTimeoutMs: 1000,
      generationTimeoutMs: 5000,
      idleTimeoutMs: 0,
      keepOutput: true,
      source: "env",
    } as ComfyConfig
    const basePath = join(session, "banner.png")
    writeFileSync(basePath, sizedPng(1920, 432))
    writeFileSync(`${basePath}.json`, JSON.stringify({ seed: 1, prompt: "banner prompt", model: "z-image-turbo" }))
    writeFileSync(join(session, "banner_mask.png"), sizedPng(1920, 432))
    const tilePath = join(session, "manta.png")
    writeFileSync(tilePath, sizedPng(640, 256))
    writeFileSync(
      `${tilePath}.json`,
      JSON.stringify({
        seed: 77002,
        model: "z-image-turbo",
        prompt: "a single black-ink manta ray on blue textured water",
        subjectTile: { mode: "direct", modeSource: "option" },
      }),
    )
    const subjectMask = join(session, "manta_subject-mask.png")
    writeFileSync(subjectMask, sizedPng(640, 256))

    const result = await insertSubject(cfg, session, {
      from: "banner.png",
      tile: "manta.png",
      subject: "manta ray",
      subjectMask,
      flip: "horizontal",
    })
    assert.deepEqual(result.targetBox, { x: 100, y: 235, width: 450, height: 180 })
    assert.equal(result.subjectMask, subjectMask)
    assert.equal(result.subjectPixels, 20480)
    assert.equal(result.subjectMaskPercent, 12.5)
    assert.equal(result.layers[0].flip, "horizontal")
    assert.equal(result.layers[0].feather, 2)
    assert.equal(result.path, join(session, "banner-insert-manta-ray.png"))
    assert.equal(result.directSubjectTile, true)

    const info = readRenderInfo(result.path)
    assert.equal(info?.kind, "composite")
    assert.equal(info?.composite?.from, basePath)
    assert.deepEqual(info?.composite?.layers[0].box, { x: 100, y: 235, width: 450, height: 180 })
    assert.equal(info?.composite?.layers[0].flip, "horizontal")
    assert.equal(info?.composite?.insert?.subject, "manta ray")
    assert.equal(info?.composite?.insert?.baseMask, join(session, "banner_mask.png"))
    assert.equal(info?.composite?.insert?.subjectMask, subjectMask)
    assert.equal(info?.composite?.insert?.subjectPixels, 20480)
    assert.equal(info?.composite?.insert?.tileSeed, 77002)
    assert.equal(info?.composite?.insert?.tileModel, "z-image-turbo")
    assert.equal(info?.composite?.insert?.directSubjectTile, true)
    assert.match(info?.composite?.insert?.tilePrompt ?? "", /manta ray/)

    // Re-running from the original base must not overwrite the earlier insert.
    const second = await insertSubject(cfg, session, {
      from: "banner.png",
      tile: "manta.png",
      subject: "manta ray",
      subjectMask,
    })
    assert.equal(second.path, join(session, "banner-insert-manta-ray-2.png"))
    assert.equal(existsSync(result.path), true)

    // Refusals: composite base, missing subject, wrong mask size, full/empty masks.
    await assert.rejects(
      () => insertSubject(cfg, session, { from: result.path, tile: "manta.png", subject: "manta ray", subjectMask }),
      /already a composite/,
    )
    await assert.rejects(
      () => insertSubject(cfg, session, { from: "banner.png", tile: "manta.png", subject: "", subjectMask }),
      /subject is required/,
    )
    const wrongMask = join(session, "wrong_subject.png")
    writeFileSync(wrongMask, sizedPng(300, 300))
    await assert.rejects(
      () => insertSubject(cfg, session, { from: "banner.png", tile: "manta.png", subject: "manta ray", subjectMask: wrongMask }),
      /Subject mask is 300x300 but the tile is 640x256/,
    )
    const fullMask = join(session, "full_subject-mask.png")
    writeFileSync(fullMask, sizedPng(640, 256))
    await assert.rejects(
      () => insertSubject(cfg, session, { from: "banner.png", tile: "manta.png", subject: "manta ray", subjectMask: fullMask }),
      /covers 91\.6% of the tile .* refusing to composite/,
    )
    const emptyMask = join(session, "empty_subject-mask.png")
    writeFileSync(emptyMask, sizedPng(640, 256))
    await assert.rejects(
      () => insertSubject(cfg, session, { from: "banner.png", tile: "manta.png", subject: "manta ray", subjectMask: emptyMask }),
      /Subject mask is empty/,
    )
  } finally {
    rmSync(session, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("composite renders expose metadata and are refused by replay_from", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-composite-"))
  try {
    const pngPath = join(dir, "8100-1.png")
    writeFileSync(pngPath, minimalPng())
    writeFileSync(
      `${pngPath}.json`,
      JSON.stringify({
        version: 1,
        kind: "composite",
        seed: 1,
        prompt: "base prompt",
        model: "flux2",
        width: 1920,
        height: 432,
        composite: {
          from: "banner.png",
          layers: [
            {
              image: "manta.png",
              mask: "manta_mask.png",
              box: { x: 100, y: 235, width: 450, height: 180 },
              feather: 2,
            },
          ],
        },
      }),
    )
    const info = readRenderInfo(pngPath)
    assert.equal(info?.kind, "composite")
    assert.equal(info?.composite?.from, "banner.png")
    assert.deepEqual(info?.composite?.layers[0].box, { x: 100, y: 235, width: 450, height: 180 })
    assert.equal(info?.composite?.layers[0].mask, "manta_mask.png")
    assert.equal(info?.composite?.layers[0].feather, 2)
    assert.throws(() => resolveReplaySource(dir, pngPath), /composite image/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("crop renders expose metadata and are refused by replay_from", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-crop-"))
  try {
    const pngPath = join(dir, "8000-1.png")
    writeFileSync(pngPath, minimalPng())
    writeFileSync(
      `${pngPath}.json`,
      JSON.stringify({
        version: 1,
        kind: "crop",
        seed: 1,
        prompt: "test",
        model: "flux2",
        width: 800,
        height: 800,
        crop: {
          from: "source.png",
          box: { x: 10, y: 20, width: 400, height: 400 },
          outputWidth: 800,
          outputHeight: 800,
          aspect: "1:1",
        },
      }),
    )
    const info = readRenderInfo(pngPath)
    assert.equal(info?.kind, "crop")
    assert.deepEqual(info?.crop?.box, { x: 10, y: 20, width: 400, height: 400 })
    assert.throws(() => resolveReplaySource(dir, pngPath), /cropped\/scaled/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("idle timeout parsing and env override", () => {
  assert.equal(idleTimeoutMsFrom(15), 900_000)
  assert.equal(idleTimeoutMsFrom("2.5"), 150_000)
  assert.equal(idleTimeoutMsFrom(0), 0)
  assert.equal(idleTimeoutMsFrom(-1), 0)
  assert.equal(idleTimeoutMsFrom("nope"), 0)

  const saved = process.env.COMFYUI_IDLE_TIMEOUT_MINUTES
  try {
    process.env.COMFYUI_IDLE_TIMEOUT_MINUTES = "2"
    assert.equal(loadConfig().idleTimeoutMs, 120_000)
    process.env.COMFYUI_IDLE_TIMEOUT_MINUTES = "0"
    assert.equal(loadConfig().idleTimeoutMs, 0)
  } finally {
    if (saved === undefined) delete process.env.COMFYUI_IDLE_TIMEOUT_MINUTES
    else process.env.COMFYUI_IDLE_TIMEOUT_MINUTES = saved
  }
})

test("model catalog reads loader options from /object_info", async () => {
  const payloads: Record<string, unknown> = {
    UNETLoader: {
      UNETLoader: {
        input: { required: { unet_name: [["flux3-new.safetensors", "flux-2-klein-new.safetensors"]] } },
      },
    },
    CheckpointLoaderSimple: {
      CheckpointLoaderSimple: {
        input: { required: { ckpt_name: [["my-custom.safetensors", "sd_xl_base_1.0.safetensors"]] } },
      },
    },
    CLIPLoader: {
      CLIPLoader: { input: { required: { clip_name: [["qwen3vl-new.safetensors", "qwen_3_4b.safetensors"]] } } },
    },
    VAELoader: {
      VAELoader: { input: { required: { vae_name: [["ae.safetensors", "flux2-vae.safetensors"]] } } },
    },
  }
  assert.deepEqual(
    parseLoaderOptions(payloads.UNETLoader, "UNETLoader", "unet_name"),
    ["flux3-new.safetensors", "flux-2-klein-new.safetensors"],
  )
  assert.equal(parseLoaderOptions({}, "UNETLoader", "unet_name"), undefined)

  const server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "").replace(/^\/object_info\//, ""))
    if (req.url?.startsWith("/object_info/") && payloads[name]) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(payloads[name]))
      return
    }
    res.writeHead(404)
    res.end("not found")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = address && typeof address === "object" ? address.port : 0
  const cfg = {
    home: "/nonexistent-comfy-home",
    baseUrl: `http://127.0.0.1:${port}`,
    idleTimeoutMs: 0,
  } as ComfyConfig
  try {
    const catalog = await refreshModelCatalog(cfg)
    assert.equal(catalog?.source, "object_info")
    const info = describeConfig(cfg, "/tmp")
    assert.equal(info.modelDiscovery.source, "object_info")
    assert.deepEqual(info.modelDiscovery.loaders.checkpoints, [
      "my-custom.safetensors",
      "sd_xl_base_1.0.safetensors",
    ])
    assert.deepEqual(info.modelDiscovery.loaders.diffusion_models, [
      "flux-2-klein-new.safetensors",
      "flux3-new.safetensors",
    ])
    assert.deepEqual(
      info.models.find((model) => model.id === "sdxl")?.files,
      ["my-custom.safetensors", "sd_xl_base_1.0.safetensors"],
    )

    const graph = buildGraph(cfg, "flux3", {
      prompt: "x",
      negativePrompt: "",
      width: 512,
      height: 512,
      steps: 30,
      seed: 1,
    })
    assert.equal(graph["1"].inputs.unet_name, "flux3-new.safetensors")

    const custom = buildGraph(cfg, "sdxl", {
      prompt: "x",
      negativePrompt: "",
      width: 512,
      height: 512,
      steps: 25,
      seed: 1,
      modelFile: "my-custom.safetensors",
    })
    assert.equal(custom["1"].inputs.ckpt_name, "my-custom.safetensors")
    assert.throws(
      () =>
        buildGraph(cfg, "sdxl", {
          prompt: "x",
          negativePrompt: "",
          width: 512,
          height: 512,
          steps: 25,
          seed: 1,
          modelFile: "missing.safetensors",
        }),
      /Unknown model file "missing.safetensors"/,
    )
  } finally {
    clearModelCatalog(cfg)
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
  }
})

test("project style overrides extend and override built-ins with local precedence", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-styles-"))
  try {
    mkdirSync(join(dir, ".opencode"), { recursive: true })
    writeFileSync(
      join(dir, ".opencode", "comfy.json"),
      JSON.stringify({
        styles: {
          poster: {
            label: "Poster",
            description: "Bold poster look",
            leadIn: "A bold poster of",
            keywords: "poster, bold shapes",
            negatives: "photo",
            defaultModel: "flux2",
          },
          anime: { leadIn: "A custom anime scene of" },
        },
      }),
    )
    writeFileSync(
      join(dir, ".opencode", "comfy.local.json"),
      JSON.stringify({
        styles: {
          poster: { leadIn: "A local poster of", defaultModel: "sdxl" },
        },
      }),
    )

    const catalog = resolveStyles(dir)
    assert.deepEqual(catalog.errors, [])
    assert.equal(catalog.styles.poster.label, "Poster")
    assert.equal(catalog.styles.poster.description, "Bold poster look")
    assert.equal(catalog.styles.poster.leadIn, "A local poster of")
    assert.equal(catalog.styles.poster.keywords, "poster, bold shapes")
    assert.equal(catalog.sources.poster, "project-local")
    assert.equal(catalog.sources.anime, "project")
    assert.equal(catalog.styles.anime.leadIn, "A custom anime scene of")
    assert.equal(catalog.defaultModels.poster, "sdxl")
    assert.equal(defaultModelForStyle("poster", dir), "sdxl")
    assert.equal(defaultModelForStyle("anime", dir), "flux2")

    const flux = applyStyle("poster", "flux2", "a fox", "", catalog.styles)
    assert.equal(flux.prompt, "A local poster of a fox")
    const sdxl = applyStyle("poster", "sdxl", "a fox, ", "blurry", catalog.styles)
    assert.equal(sdxl.prompt, "a fox, poster, bold shapes")
    assert.match(sdxl.negativePrompt, /blurry, photo/)

    const config = describeConfig({ home: "/nonexistent", idleTimeoutMs: 0 } as ComfyConfig, dir)
    const poster = config.styles.find((style) => style.id === "poster")
    assert.equal(poster?.label, "Poster")
    assert.equal(poster?.defaultModel, "sdxl")
    assert.equal(poster?.source, "project-local")
    assert.deepEqual(config.styleConfigErrors, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("invalid project style config is reported while valid presets still work", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-styles-bad-"))
  try {
    mkdirSync(join(dir, ".opencode"), { recursive: true })
    writeFileSync(
      join(dir, ".opencode", "comfy.json"),
      JSON.stringify({
        styles: {
          good: { leadIn: "Good style of", defaultModel: "flux2" },
          bad: "not-an-object",
          wrongField: { leadIn: 42 },
          wrongModel: { defaultModel: "missing-model" },
        },
      }),
    )
    const catalog = resolveStyles(dir)
    assert.equal(catalog.styles.good.leadIn, "Good style of")
    assert.match(catalog.errors.join("\n"), /styles\.bad must be an object/)
    assert.match(catalog.errors.join("\n"), /styles\.wrongField\.leadIn must be a string/)
    assert.match(catalog.errors.join("\n"), /styles\.wrongModel\.defaultModel must be one of/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("platform portability helpers for Windows and POSIX", () => {
  assert.equal(
    candidateHomes("win32", "C:\\Users\\me").includes(win32.join("C:\\Users\\me", "source", "repos", "ComfyUI")),
    true,
  )
  assert.equal(pythonCandidates("C:\\ComfyUI", "win32")[0].endsWith("Scripts\\python.exe"), true)
  assert.equal(pythonCandidates("/opt/ComfyUI", "linux")[0].endsWith("bin/python"), true)

  assert.deepEqual(parsePsProcesses("123 python main.py --port 8188\nbad line\n456 node foo"), [
    { pid: 123, command: "python main.py --port 8188" },
    { pid: 456, command: "node foo" },
  ])
  const winJson = JSON.stringify([
    { ProcessId: 123, CommandLine: "python.exe C:\\ComfyUI\\main.py --port 8188" },
    { ProcessId: 456, CommandLine: null },
  ])
  assert.deepEqual(parseWindowsProcessList(`\uFEFF${winJson}`), [
    { pid: 123, command: "python.exe C:\\ComfyUI\\main.py --port 8188" },
  ])

  assert.equal(
    matchesServerCommand(
      "PYTHON.EXE c:/comfyui/main.py --port 8188",
      "C:\\ComfyUI\\main.py",
      "8188",
      "win32",
    ),
    true,
  )
  assert.equal(
    matchesServerCommand(
      "python /opt/other/main.py --port 8188",
      "/home/me/ComfyUI/main.py",
      "8188",
      "linux",
    ),
    true,
  )
  assert.equal(
    matchesServerCommand(
      "python /opt/other/main.py --port 9999",
      "/home/me/ComfyUI/main.py",
      "8188",
      "linux",
    ),
    false,
  )
})

test("queueProgressStatus reports running, queue position and other jobs", () => {
  const queue = {
    queue_running: [[1, "other"]],
    queue_pending: [
      [2, "p1"],
      [3, "p2"],
    ],
  }
  assert.equal(queueProgressStatus(queue, "other"), "Rendering (queue: 1 running, 2 pending)")
  assert.equal(queueProgressStatus(queue, "p1"), "Queued: position 1 of 2 (1 running)")
  assert.equal(queueProgressStatus(queue, "p2"), "Queued: position 2 of 2 (1 running)")
  assert.equal(
    queueProgressStatus(queue, "missing"),
    "Waiting (ComfyUI queue: 1 running, 2 pending)",
  )
  assert.equal(queueProgressStatus({ queue_running: [], queue_pending: [] }, "x"), "Waiting for a free slot")
})

test("ComfyProgressTracker parses step events, progress_state and filters prompts", () => {
  const tracker = new ComfyProgressTracker()
  assert.equal(tracker.handleRaw("not json"), undefined)
  assert.equal(tracker.hasStepProgress(), false)
  assert.equal(
    tracker.handleRaw(
      JSON.stringify({ type: "progress", data: { value: 3, max: 10, prompt_id: "p1", node: "8" } }),
    ),
    "Rendering 3/10",
  )
  assert.equal(tracker.hasStepProgress(), true)
  // Duplicate value is ignored.
  assert.equal(
    tracker.handleRaw(
      JSON.stringify({ type: "progress", data: { value: 3, max: 10, prompt_id: "p1", node: "8" } }),
    ),
    undefined,
  )
  // progress_state picks the running sampler (max > 1), not a 0/1 utility node.
  assert.equal(
    tracker.handleRaw(
      JSON.stringify({
        type: "progress_state",
        data: {
          prompt_id: "p1",
          nodes: {
            a: { state: "running", value: 0, max: 1, node_id: "a" },
            b: { state: "running", value: 4, max: 10, node_id: "b" },
            c: { state: "finished", value: 10, max: 10, node_id: "c" },
          },
        },
      }),
    ),
    "Rendering 4/10",
  )
  tracker.setPromptId("p1")
  assert.equal(
    tracker.handleRaw(
      JSON.stringify({ type: "progress", data: { value: 9, max: 10, prompt_id: "other" } }),
    ),
    undefined,
  )
  assert.equal(tracker.handle("status", { status: { exec_info: { queue_remaining: 0 } } }), undefined)
  assert.equal(
    tracker.handle("progress_state", {
      prompt_id: "p1",
      nodes: { util: { state: "running", value: 0, max: 1 } },
    }),
    undefined,
  )
})
