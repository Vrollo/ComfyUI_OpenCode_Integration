/**
 * Metadata tests for core.ts. No GPU, no ComfyUI server needed:
 *
 *   node --experimental-strip-types --test plugins/comfy/test/metadata.test.ts
 */
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  injectPngText,
  listRenders,
  readPngText,
  readRenderInfo,
} from "../core.ts"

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

test("listRenders sorts newest first and honours the limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "comfy-list-"))
  try {
    const files = ["old-1.png", "middle-2.png", "new-3.png"]
    files.forEach((name, index) => {
      const path = join(dir, name)
      writeFileSync(path, minimalPng())
      const seconds = 1_700_000_000 + index * 60
      utimesSync(path, seconds, seconds)
    })
    writeFileSync(join(dir, "notes.txt"), "ignored")

    const all = listRenders(dir)
    assert.deepEqual(all.map((render) => render.file), ["new-3.png", "middle-2.png", "old-1.png"])
    assert.deepEqual(all.map((render) => render.seed), [3, 2, 1])

    assert.equal(listRenders(dir, 1)[0]?.file, "new-3.png")
    assert.equal(listRenders(dir, 10, 1)[0]?.file, "middle-2.png")
    assert.deepEqual(listRenders(join(dir, "missing")), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
