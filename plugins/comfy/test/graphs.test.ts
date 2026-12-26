/**
 * Graph snapshot + golden-render regression tests. No GPU needed.
 *
 *   node --experimental-strip-types --test plugins/comfy/test/graphs.test.ts
 *   UPDATE_SNAPSHOTS=1 node --experimental-strip-types --test plugins/comfy/test/graphs.test.ts
 */
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  buildEditGraph,
  buildEnhanceGraph,
  buildGraph,
  buildSegmentGraph,
  buildUpscaleGraph,
  edit,
  generate,
  getQueueSummary,
  pngSize,
  readRenderInfo,
  remove,
  REMOVE_DEFAULT_PROMPT,
  REMOVE_DEFAULT_NEGATIVE,
  subjectTile,
} from "../core.ts"
import type { ComfyConfig } from "../core.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const SNAPSHOT_DIR = join(HERE, "snapshots")
const FIXTURE_DIR = join(HERE, "fixtures")
const GOLDEN_PNG = join(FIXTURE_DIR, "golden-flux2-seed-424242.png")
const GOLDEN_PROMPT = "a red fox sitting in a misty pine forest at dawn"
// SHA-256 of the concatenated PNG IDAT chunks of the golden FLUX2 render.
const GOLDEN_IDAT_SHA256 = "b7b81e61730592d758f93aa881c81869293e086adf95c8b58217aeef8cee2996"

// Keep model selection deterministic even when the developer's shell has
// COMFYUI_* file overrides configured.
for (const key of [
  "COMFYUI_ZIMAGE_UNET",
  "COMFYUI_ZIMAGE_CLIP",
  "COMFYUI_ZIMAGE_VAE",
  "COMFYUI_SDXL_CKPT",
  "COMFYUI_FLUX3_UNET",
  "COMFYUI_FLUX3_CLIP",
  "COMFYUI_FLUX3_VAE",
  "COMFYUI_FLUX2_UNET",
  "COMFYUI_FLUX2_CLIP",
  "COMFYUI_FLUX2_VAE",
  "COMFYUI_PROMPT_UPSAMPLER",
  "COMFYUI_PROMPT_UPSAMPLER_TYPE",
  "COMFYUI_SLUG_MAX_LENGTH",
  "COMFYUI_SUBJECT_TILE_MODE",
]) {
  delete process.env[key]
}

const home = mkdtempSync(join(tmpdir(), "comfy-graph-test-"))
mkdirSync(join(home, "models", "text_encoders"), { recursive: true })
writeFileSync(
  join(home, "models", "text_encoders", "qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors"),
  "",
)
after(() => rmSync(home, { recursive: true, force: true }))

const cfg: ComfyConfig = {
  home,
  python: join(home, "python"),
  baseUrl: "http://127.0.0.1:1",
  logFile: join(home, "comfy.log"),
  startTimeoutMs: 1000,
  generationTimeoutMs: 5000,
  idleTimeoutMs: 0,
  keepOutput: true,
  source: "env",
}

function expectSnapshot(name: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`
  const file = join(SNAPSHOT_DIR, `${name}.json`)
  if (process.env.UPDATE_SNAPSHOTS === "1") {
    mkdirSync(SNAPSHOT_DIR, { recursive: true })
    writeFileSync(file, text)
    return
  }
  const expected = readFileSync(file, "utf8")
  if (text !== expected) {
    assert.fail(
      `Graph snapshot ${name}.json changed.\nReview the diff, then update with:\n` +
        `  UPDATE_SNAPSHOTS=1 node --experimental-strip-types --test plugins/comfy/test/graphs.test.ts`,
    )
  }
}

const generateBase = {
  prompt: "a lighthouse on a rocky coast at dusk",
  negativePrompt: "blurry",
  width: 1024,
  height: 1024,
  seed: 12345,
}

test("generate graph snapshot: z-image-turbo", () => {
  expectSnapshot("generate-z-image-turbo", buildGraph(cfg, "z-image-turbo", { ...generateBase, steps: 8 }))
})

test("generate graph snapshot: sdxl", () => {
  expectSnapshot("generate-sdxl", buildGraph(cfg, "sdxl", { ...generateBase, steps: 25 }))
})

test("generate graph snapshot: sdxl LoRA chain + ControlNet + batch", () => {
  expectSnapshot(
    "generate-sdxl-lora-control",
    buildGraph(
      cfg,
      "sdxl",
      {
        ...generateBase,
        width: 768,
        height: 768,
        steps: 25,
        loras: [
          {
            name: "pixel-art-xl.safetensors",
            strength: 0.9,
            strengthClip: 0.9,
          },
        ],
        control: {
          image: "guide.png",
          model: "controlnet-scribble-sdxl-1.0.safetensors",
          strength: 0.8,
        },
      },
      2,
    ),
  )
})

test("generate graph snapshot: flux3", () => {
  expectSnapshot("generate-flux3", buildGraph(cfg, "flux3", { ...generateBase, steps: 30 }))
})

test("generate graph snapshot: flux3 references", () => {
  expectSnapshot(
    "generate-flux3-references",
    buildGraph(cfg, "flux3", {
      ...generateBase,
      width: 768,
      height: 768,
      steps: 30,
      references: ["ref-a.png", "ref-b.png"],
    }),
  )
})

test("generate graph snapshot: flux2", () => {
  expectSnapshot("generate-flux2", buildGraph(cfg, "flux2", { ...generateBase, steps: 4 }))
})

test("generate graph snapshots: LoRA chain on Z-Image and FLUX families", () => {
  const lora = [
    {
      name: "style-lora.safetensors",
      strength: 0.8,
      strengthClip: 0.6,
    },
  ]
  expectSnapshot(
    "generate-z-image-turbo-lora",
    buildGraph(cfg, "z-image-turbo", { ...generateBase, steps: 8, loras: lora }),
  )
  expectSnapshot(
    "generate-flux2-lora",
    buildGraph(cfg, "flux2", { ...generateBase, steps: 4, loras: lora }),
  )
  expectSnapshot(
    "generate-flux3-lora-references",
    buildGraph(cfg, "flux3", {
      ...generateBase,
      width: 768,
      height: 768,
      steps: 30,
      loras: lora,
      references: ["ref-a.png"],
    }),
  )
})

const editBase = {
  image: "source.png",
  prompt: "make it snow at night",
  negativePrompt: "blurry",
  width: 768,
  height: 768,
  seed: 12345,
  strength: 0.35,
}

test("edit graph snapshots: one per model", () => {
  for (const [model, steps] of [
    ["z-image-turbo", 8],
    ["sdxl", 25],
    ["flux3", 30],
    ["flux2", 4],
  ] as const) {
    expectSnapshot(`edit-${model}`, buildEditGraph(cfg, model, { ...editBase, steps }))
  }
})

test("edit graph snapshot: sdxl box mask + LoRA chain", () => {
  expectSnapshot(
    "edit-sdxl-masked-lora",
    buildEditGraph(cfg, "sdxl", {
      ...editBase,
      steps: 25,
      strength: 0.6,
      mask: { kind: "box", x: 16, y: 24, width: 160, height: 120, invert: false },
      grow: 4,
      feather: 8,
      loras: [
        {
          name: "pixel-art-xl.safetensors",
          strength: 0.9,
          strengthClip: 0.9,
        },
      ],
    }),
  )
})

test("edit graph snapshot: sdxl-inpaint box mask", () => {
  expectSnapshot(
    "edit-sdxl-inpaint",
    buildEditGraph(cfg, "sdxl-inpaint", {
      ...editBase,
      steps: 25,
      strength: 0.75,
      mask: { kind: "box", x: 64, y: 96, width: 320, height: 320, invert: false },
      grow: 4,
      feather: 8,
    }),
  )
})

test("edit graph snapshot: sdxl ControlNet", () => {
  expectSnapshot(
    "edit-sdxl-control",
    buildEditGraph(cfg, "sdxl", {
      ...editBase,
      steps: 25,
      control: {
        image: "uploaded-control.png",
        model: "controlnet-scribble-sdxl-1.0.safetensors",
        strength: 0.9,
      },
    }),
  )
})

test("edit graph snapshot: sdxl box mask + ControlNet", () => {
  expectSnapshot(
    "edit-sdxl-masked-control",
    buildEditGraph(cfg, "sdxl", {
      ...editBase,
      steps: 25,
      strength: 0.6,
      mask: { kind: "box", x: 16, y: 24, width: 160, height: 120, invert: false },
      grow: 4,
      feather: 8,
      control: {
        image: "uploaded-control.png",
        model: "controlnet-scribble-sdxl-1.0.safetensors",
        strength: 0.75,
      },
      loras: [
        {
          name: "pixel-art-xl.safetensors",
          strength: 0.9,
          strengthClip: 0.9,
        },
      ],
    }),
  )
})

test("edit graph snapshot: flux3 LoRA", () => {
  expectSnapshot(
    "edit-flux3-lora",
    buildEditGraph(cfg, "flux3", {
      ...editBase,
      steps: 30,
      loras: [
        {
          name: "style-lora.safetensors",
          strength: 0.8,
          strengthClip: 0.6,
        },
      ],
    }),
  )
})

test("edit graph snapshot: flux3 file mask + invert", () => {
  expectSnapshot(
    "edit-flux3-file-mask",
    buildEditGraph(cfg, "flux3", {
      ...editBase,
      steps: 30,
      mask: { kind: "file", name: "mask.png", invert: true },
      grow: 2,
    }),
  )
})

test("segment graph snapshot: sam3 prompt + bbox + point hints", () => {
  expectSnapshot(
    "segment-sam3",
    buildSegmentGraph(cfg, {
      image: "uploaded.png",
      prompt: "beach ball",
      bboxes: [{ x: 10, y: 20, width: 100, height: 80 }],
      positivePoints: [{ x: 50, y: 60 }],
      negativePoints: [{ x: 5, y: 5 }],
      threshold: 0.55,
      refineIterations: 3,
      individualMasks: true,
      width: 1024,
      height: 512,
    }),
  )
})

test("buildSegmentGraph omits text conditioning when prompt is absent", () => {
  const graph = buildSegmentGraph(cfg, {
    image: "uploaded.png",
    bboxes: [{ x: 10, y: 20, width: 100, height: 80 }],
    width: 1024,
    height: 512,
  })
  const nodes = Object.entries(graph)
  assert.equal(nodes.some(([, node]) => node.class_type === "CLIPTextEncode"), false)
  assert.ok(nodes.some(([, node]) => node.class_type === "CreateBoundingBoxes"))
  const detect = nodes.find(([, node]) => node.class_type === "SAM3_Detect")!
  assert.equal("conditioning" in detect[1].inputs, false)
  assert.deepEqual(detect[1].inputs.bboxes, ["3", 1])
  const maskImage = nodes.find(([, node]) => node.class_type === "MaskToImage")!
  assert.deepEqual(maskImage[1].inputs.mask, [detect[0], 0])
})

test("enhance-prompt graph snapshot", () => {
  expectSnapshot("enhance-prompt", buildEnhanceGraph(cfg, "a fox in a forest"))
})

test("upscale graph snapshot", () => {
  expectSnapshot("upscale-graph", buildUpscaleGraph("uploaded.png", "RealESRGAN_x4plus.pth"))
})

function pngIdatSha256(buf: Buffer): string {
  assert.equal(buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true)
  const idat: Buffer[] = []
  let offset = 8
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString("latin1", offset + 4, offset + 8)
    if (type === "IDAT") idat.push(buf.subarray(offset + 8, offset + 8 + length))
    offset += 12 + length
    if (type === "IEND") break
  }
  return createHash("sha256").update(Buffer.concat(idat)).digest("hex")
}

function sendJson(res: any, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

function attachStubWebSocket(server: any) {
  const sockets = new Map<string, any>()
  server.on("upgrade", (req: any, socket: any) => {
    const key = String(req.headers["sec-websocket-key"] ?? "")
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64")
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    )
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const clientId = url.searchParams.get("clientId") ?? ""
    sockets.set(clientId, socket)
    socket.on("data", () => {})
    socket.on("close", () => {
      if (sockets.get(clientId) === socket) sockets.delete(clientId)
    })
    socket.on("error", () => {})
  })
  return {
    send(clientId: string, message: unknown): boolean {
      const socket = sockets.get(clientId)
      if (!socket || socket.destroyed) return false
      const payload = Buffer.from(JSON.stringify(message))
      let header: Buffer
      if (payload.length < 126) {
        header = Buffer.from([0x81, payload.length])
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4)
        header[0] = 0x81
        header[1] = 126
        header.writeUInt16BE(payload.length, 2)
      } else {
        header = Buffer.alloc(10)
        header[0] = 0x81
        header[1] = 127
        header.writeBigUInt64BE(BigInt(payload.length), 2)
      }
      socket.write(Buffer.concat([header, payload]))
      return true
    },
    destroyAll() {
      for (const socket of sockets.values()) socket.destroy()
      sockets.clear()
    },
  }
}

async function startStubComfy(golden: Buffer) {
  let submittedGraph: any
  let uploadCount = 0
  const promptId = "stub-prompt-1"
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (req.method === "GET" && url.pathname === "/system_stats") {
      sendJson(res, { system: { os: "stub" } })
      return
    }
    if (req.method === "POST" && url.pathname === "/upload/image") {
      for await (const _chunk of req) {
        // Drain multipart body; the stub only needs distinct upload names.
      }
      sendJson(res, { name: `uploaded-${++uploadCount}.png`, subfolder: "" })
      return
    }
    if (req.method === "GET" && url.pathname === `/history/${promptId}`) {
      if (!submittedGraph) {
        sendJson(res, {})
        return
      }
      const save = Object.entries(submittedGraph).find(
        ([, node]: any) => node.class_type === "SaveImage",
      )
      const nodeId = save?.[0] ?? "1"
      const batchNode = Object.values(submittedGraph).find(
        (node: any) => typeof node?.inputs?.batch_size === "number",
      ) as any
      const batch = Math.max(1, Number(batchNode?.inputs?.batch_size) || 1)
      sendJson(res, {
        [promptId]: {
          outputs: {
            [nodeId]: {
              images: Array.from({ length: batch }, (_, index) => ({
                filename: batch > 1 ? `golden-${index + 1}.png` : "golden.png",
                subfolder: "",
                type: "output",
              })),
            },
          },
        },
      })
      return
    }
    if (req.method === "GET" && url.pathname === "/queue") {
      sendJson(res, { queue_running: [], queue_pending: [] })
      return
    }
    if (req.method === "GET" && url.pathname === "/view") {
      res.writeHead(200, { "content-type": "image/png" })
      res.end(golden)
      return
    }
    if (req.method === "POST" && url.pathname === "/prompt") {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      submittedGraph = payload.prompt
      sendJson(res, { prompt_id: promptId })
      ws.send(payload.client_id, {
        type: "execution_start",
        data: { prompt_id: promptId },
      })
      ws.send(payload.client_id, {
        type: "progress",
        data: { value: 1, max: 4, prompt_id: promptId, node: "10" },
      })
      ws.send(payload.client_id, {
        type: "progress",
        data: { value: 2, max: 4, prompt_id: promptId, node: "10" },
      })
      return
    }
    res.writeHead(404)
    res.end("not found")
  })
  const ws = attachStubWebSocket(server)

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = address && typeof address === "object" ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    graph: () => submittedGraph,
    close: async () => {
      ws.destroyAll()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

test("concurrent generate calls serialize and report queue progress", async () => {
  const golden = readFileSync(GOLDEN_PNG)
  const submitted: Array<{ id: string; at: number }> = []
  const finishAt = new Map<string, number>()
  let activeId: string | null = null
  let firstHistoryReturned = false
  let firstHistoryReturnedAt = 0
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (req.method === "GET" && url.pathname === "/system_stats") {
      sendJson(res, { system: { os: "stub" } })
      return
    }
    if (req.method === "GET" && url.pathname === "/queue") {
      sendJson(res, {
        queue_running: activeId ? [[0, activeId]] : [],
        queue_pending: [],
      })
      return
    }
    if (req.method === "GET" && url.pathname.startsWith("/history/")) {
      const id = decodeURIComponent(url.pathname.slice("/history/".length))
      const done = finishAt.has(id) && Date.now() >= (finishAt.get(id) as number)
      if (!done) {
        sendJson(res, {})
        return
      }
      if (id === "job-1" && !firstHistoryReturned) {
        firstHistoryReturned = true
        firstHistoryReturnedAt = Date.now()
      }
      if (activeId === id) activeId = null
      sendJson(res, {
        [id]: {
          outputs: {
            "13": { images: [{ filename: "golden.png", subfolder: "", type: "output" }] },
          },
        },
      })
      return
    }
    if (req.method === "GET" && url.pathname === "/view") {
      res.writeHead(200, { "content-type": "image/png" })
      res.end(golden)
      return
    }
    if (req.method === "POST" && url.pathname === "/prompt") {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const id = `job-${submitted.length + 1}`
      submitted.push({ id, at: Date.now() })
      activeId = id
      // First job stays alive through the first poll (~700 ms), long enough to
      // observe its running state; second finishes on its first poll.
      finishAt.set(id, Date.now() + (submitted.length === 1 ? 900 : 0))
      sendJson(res, { prompt_id: id })
      return
    }
    res.writeHead(404)
    res.end("not found")
  })
  const ws = attachStubWebSocket(server)

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = address && typeof address === "object" ? address.port : 0
  const stubCfg: ComfyConfig = { ...cfg, baseUrl: `http://127.0.0.1:${port}` }
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-queue-session-"))
  try {
    const progress: string[][] = [[], []]
    const run = (index: number, seed: number) =>
      generate(
        stubCfg,
        sessionDir,
        {
          prompt: GOLDEN_PROMPT,
          model: "flux2",
          width: 256,
          height: 256,
          steps: 4,
          seed,
          path: `out/${index}.png`,
          autoStart: false,
        },
        (status) => {
          progress[index].push(status)
        },
      )
    const [first, second] = await Promise.all([run(0, 101), run(1, 102)])
    assert.equal(first.length, 1)
    assert.equal(second.length, 1)
    assert.equal(submitted.length, 2)
    assert.equal(submitted[1].at >= firstHistoryReturnedAt, true, "second job should wait for first")
    assert.match(progress[0].join(" | "), /Rendering \(queue: 1 running, 0 pending\)/)
    assert.match(progress[1].join(" | "), /Waiting for another local ComfyUI request to finish/)
    assert.deepEqual(await getQueueSummary(stubCfg), { running: 0, pending: 0 })
  } finally {
    ws.destroyAll()
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
    rmSync(sessionDir, { recursive: true, force: true })
  }
})

test("remove generates prompt-free candidates with remove metadata and cleanup", async () => {
  const golden = readFileSync(GOLDEN_PNG)
  const stub = await startStubComfy(golden)
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-remove-stub-session-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-remove-stub-home-"))
  try {
    writeFileSync(join(sessionDir, "source.png"), golden)
    writeFileSync(join(sessionDir, "source.png.json"), JSON.stringify({ seed: 700, prompt: "source prompt" }))
    mkdirSync(join(home, "input"), { recursive: true })
    for (const name of ["uploaded-1.png", "uploaded-2.png"]) {
      writeFileSync(join(home, "input", name), "")
    }
    const stubCfg: ComfyConfig = { ...cfg, home, baseUrl: stub.baseUrl }

    const results = await remove(stubCfg, sessionDir, {
      from: "source.png",
      maskBoxes: [
        { x: 16, y: 24, width: 100, height: 80 },
        { x: 150, y: 50, width: 40, height: 30 },
      ],
      slug: "beach-clean",
      count: 2,
      steps: 4,
      autoStart: false,
    })

    assert.equal(results.length, 2)
    assert.equal(results[0].kind, "remove")
    assert.equal(results[0].batchIndex, 1)
    assert.equal(results[0].batchCount, 2)
    assert.equal(results[0].seed, 701)
    assert.equal(results[1].seed, 702)
    assert.match(basename(results[0].path), /^\d{8}-\d{6}-\d{3}-beach-clean-remove-01\.png$/)
    assert.match(basename(results[1].path), /^\d{8}-\d{6}-\d{3}-beach-clean-remove-02\.png$/)

    const sidecar = JSON.parse(readFileSync(`${results[0].path}.json`, "utf8"))
    assert.equal(sidecar.kind, "remove")
    assert.equal(sidecar.model, "sdxl-inpaint")
    assert.equal(sidecar.prompt, REMOVE_DEFAULT_PROMPT)
    assert.equal(sidecar.negativePrompt, REMOVE_DEFAULT_NEGATIVE)
    assert.equal(sidecar.edit.strength, 0.95)
    assert.equal(sidecar.edit.grow, 12)
    assert.equal(sidecar.edit.feather, 4)
    assert.equal(sidecar.edit.mask.kind, "boxes")
    assert.equal(sidecar.edit.mask.boxes.length, 2)
    assert.equal(sidecar.batchIndex, 1)
    assert.equal(sidecar.batchCount, 2)
    const info = readRenderInfo(results[0].path)
    assert.equal(info?.kind, "remove")
    assert.equal(info?.model, "sdxl-inpaint")

    const graph = stub.graph()
    assert.ok(Object.values(graph).some((node: any) => node.class_type === "InpaintModelConditioning"))
    assert.equal(
      Object.values(graph).filter((node: any) => node.class_type === "MaskComposite").length,
      2,
    )
    const encode = Object.values(graph).find((node: any) => node.class_type === "CLIPTextEncode") as any
    assert.equal(encode.inputs.text, REMOVE_DEFAULT_PROMPT)
    assert.equal(existsSync(join(home, "input", "uploaded-1.png")), false)
    assert.equal(existsSync(join(home, "input", "uploaded-2.png")), false)
  } finally {
    await stub.close()
    rmSync(sessionDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("edit with sdxl-inpaint uses InpaintModelConditioning and records model/mask", async () => {
  const golden = readFileSync(GOLDEN_PNG)
  const stub = await startStubComfy(golden)
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-inpaint-stub-session-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-inpaint-stub-home-"))
  try {
    writeFileSync(join(sessionDir, "source.png"), golden)
    mkdirSync(join(home, "input"), { recursive: true })
    writeFileSync(join(home, "input", "uploaded-1.png"), "")
    const stubCfg: ComfyConfig = { ...cfg, home, baseUrl: stub.baseUrl }

    const result = await edit(stubCfg, sessionDir, {
      from: "source.png",
      prompt: "replace the object with a ceramic vase, studio photo",
      model: "sdxl-inpaint",
      steps: 4,
      seed: 12,
      strength: 0.8,
      maskBox: { x: 16, y: 24, width: 100, height: 80 },
      path: "out/inpaint.png",
      autoStart: false,
    })

    assert.equal(result.model, "SDXL Inpaint / checkpoint")
    assert.equal(result.masked, true)
    const info = readRenderInfo(result.path)
    assert.equal(info?.kind, "edit")
    assert.equal(info?.model, "sdxl-inpaint")
    assert.equal(info?.edit?.mask?.kind, "box")
    assert.equal(info?.edit?.strength, 0.8)

    const graph = stub.graph()
    const ckpt = Object.values(graph).find(
      (node: any) => node.class_type === "CheckpointLoaderSimple",
    ) as any
    assert.equal(ckpt.inputs.ckpt_name, "sd_xl_base_1.0_inpainting_0.1.safetensors")
    const [conditionedId, conditioned] = Object.entries(graph).find(
      ([, node]: any) => node.class_type === "InpaintModelConditioning",
    ) as any
    assert.equal(conditioned.inputs.noise_mask, true)
    const types = Object.values(graph).map((node: any) => node.class_type)
    assert.equal(types.includes("VAEEncode"), false)
    assert.equal(types.includes("VAEEncodeForInpaint"), false)
    assert.equal(types.includes("SetLatentNoiseMask"), false)
    const sampler = Object.values(graph).find((node: any) => node.class_type === "KSampler") as any
    assert.deepEqual(sampler.inputs.positive, [conditionedId, 0])
    assert.deepEqual(sampler.inputs.negative, [conditionedId, 1])
    assert.deepEqual(sampler.inputs.latent_image, [conditionedId, 2])
    assert.equal(existsSync(join(home, "input", "uploaded-1.png")), false)
  } finally {
    await stub.close()
    rmSync(sessionDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("edit defaults masked new-prompt edits to strength 0.9", async () => {
  const golden = readFileSync(GOLDEN_PNG)
  const stub = await startStubComfy(golden)
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-edit-default-strength-session-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-edit-default-strength-home-"))
  try {
    writeFileSync(join(sessionDir, "source.png"), golden)
    writeFileSync(
      join(sessionDir, "source.png.json"),
      JSON.stringify({ seed: 5, prompt: "source prompt", model: "sdxl" }),
    )
    mkdirSync(join(home, "input"), { recursive: true })
    writeFileSync(join(home, "input", "uploaded-1.png"), "")
    const stubCfg: ComfyConfig = { ...cfg, home, baseUrl: stub.baseUrl }

    const result = await edit(stubCfg, sessionDir, {
      from: "source.png",
      prompt: "a weathered piece of driftwood on the sand",
      maskBox: { x: 16, y: 24, width: 100, height: 80 },
      steps: 4,
      seed: 12,
      path: "out/driftwood.png",
      autoStart: false,
    })
    const info = readRenderInfo(result.path)
    assert.equal(info?.edit?.strength, 0.9)
    assert.equal(result.strength, 0.9)
    const sampler = Object.values(stub.graph()).find(
      (node: any) => node.class_type === "KSampler",
    ) as any
    assert.equal(sampler.inputs.denoise, 0.9)

    // Polish edits that inherit the source prompt still default to 0.35.
    const polish = await edit(stubCfg, sessionDir, {
      from: "source.png",
      steps: 4,
      seed: 12,
      path: "out/polish.png",
      autoStart: false,
    })
    const polishInfo = readRenderInfo(polish.path)
    assert.equal(polishInfo?.edit?.strength, 0.35)
  } finally {
    await stub.close()
    rmSync(sessionDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("edit with ControlNet and mask uploads, cleans up and records metadata", async () => {
  const golden = readFileSync(GOLDEN_PNG)
  const stub = await startStubComfy(golden)
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-edit-stub-session-"))
  const home = mkdtempSync(join(tmpdir(), "comfy-edit-stub-home-"))
  try {
    writeFileSync(join(sessionDir, "source.png"), golden)
    writeFileSync(join(sessionDir, "guide.png"), golden)
    mkdirSync(join(home, "models", "controlnet"), { recursive: true })
    mkdirSync(join(home, "input"), { recursive: true })
    writeFileSync(join(home, "models", "controlnet", "scribble-sdxl.safetensors"), "")
    for (const name of ["uploaded-1.png", "uploaded-2.png"]) {
      writeFileSync(join(home, "input", name), "")
    }
    const stubCfg: ComfyConfig = { ...cfg, home, baseUrl: stub.baseUrl }

    const result = await edit(stubCfg, sessionDir, {
      from: "source.png",
      prompt: "a compact mechanical camera, blueprint",
      model: "sdxl",
      width: 256,
      height: 256,
      steps: 4,
      seed: 11,
      strength: 0.6,
      maskBox: { x: 16, y: 24, width: 100, height: 80 },
      maskFeather: 0,
      controlImage: "guide.png",
      path: "out/control-edit.png",
      autoStart: false,
    })

    assert.equal(result.control?.model, "scribble-sdxl.safetensors")
    assert.equal(result.control?.strength, 1)
    assert.equal(result.control?.image, join(sessionDir, "guide.png"))
    assert.equal(result.masked, true)

    const info = readRenderInfo(result.path)
    assert.equal(info?.kind, "edit")
    assert.equal(info?.control?.model, "scribble-sdxl.safetensors")
    assert.equal(info?.control?.strength, 1)
    assert.equal(info?.control?.image, join(sessionDir, "guide.png"))
    assert.equal(info?.edit?.strength, 0.6)
    assert.equal(info?.edit?.mask?.kind, "box")

    const graph = stub.graph()
    assert.equal(graph["4"].inputs.image, "uploaded-1.png")
    const [applyId, apply] = Object.entries(graph).find(
      ([, node]: any) => node.class_type === "ControlNetApplyAdvanced",
    ) as any
    assert.equal(apply.inputs.strength, 1)
    const scale = Object.values(graph).find(
      (node: any) => node.class_type === "ImageScale",
    ) as any
    assert.equal(scale.inputs.width, 256)
    assert.equal(scale.inputs.height, 256)
    const controlImage = Object.values(graph).find(
      (node: any) => node.class_type === "LoadImage" && node.inputs.image === "uploaded-2.png",
    )
    assert.ok(controlImage, "guide image is uploaded and loaded by the graph")
    assert.ok(Object.values(graph).some((node: any) => node.class_type === "SetLatentNoiseMask"))
    const sampler = Object.values(graph).find(
      (node: any) => node.class_type === "KSampler",
    ) as any
    assert.deepEqual(sampler.inputs.positive, [applyId, 0])
    assert.deepEqual(sampler.inputs.negative, [applyId, 1])

    // Uploaded source and guide copies are deleted after the edit.
    assert.equal(existsSync(join(home, "input", "uploaded-1.png")), false)
    assert.equal(existsSync(join(home, "input", "uploaded-2.png")), false)
  } finally {
    await stub.close()
    rmSync(sessionDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test("golden render at fixed seed through a stub ComfyUI server", async () => {
  const golden = readFileSync(GOLDEN_PNG)
  assert.equal(pngIdatSha256(golden), GOLDEN_IDAT_SHA256, "golden fixture changed unexpectedly")

  const stub = await startStubComfy(golden)
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-stub-session-"))
  try {
    const stubCfg: ComfyConfig = { ...cfg, baseUrl: stub.baseUrl }
    const progress: string[] = []
    const results = await generate(
      stubCfg,
      sessionDir,
      {
        prompt: GOLDEN_PROMPT,
        model: "flux2",
        width: 256,
        height: 256,
        steps: 4,
        seed: 424242,
        path: "out/golden.png",
        autoStart: false,
      },
      (status) => {
        progress.push(status)
      },
    )

    assert.equal(results.length, 1)
    assert.equal(results[0].model, "FLUX 2 Klein 4B")
    assert.equal(results[0].seed, 424242)
    assert.equal(progress.includes("Rendering 1/4"), true)
    assert.equal(progress.includes("Rendering 2/4"), true)

    // The submitted workflow is wired to the fixed seed and FLUX2 loaders.
    const graph = stub.graph()
    assert.equal(graph["1"].inputs.unet_name, "flux-2-klein-4b-fp8.safetensors")
    assert.equal(graph["4"].inputs.text, GOLDEN_PROMPT)
    assert.equal(graph["6"].inputs.width, 256)
    assert.equal(graph["6"].inputs.height, 256)
    assert.equal(graph["10"].inputs.noise_seed, 424242)

    // The saved PNG contains the same image data as the golden render (only
    // the iTXt metadata chunk is added), and the sidecar records the run.
    const output = readFileSync(results[0].path)
    assert.deepEqual(pngSize(output), { width: 256, height: 256 })
    assert.equal(pngIdatSha256(output), GOLDEN_IDAT_SHA256)
    const info = readRenderInfo(results[0].path)
    assert.equal(info?.seed, 424242)
    assert.equal(info?.prompt, GOLDEN_PROMPT)
    assert.equal(info?.model, "flux2")

    // Default path: timestamp-first + prompt-derived slug, no seed in filename.
    const slugged = await generate(stubCfg, sessionDir, {
      prompt: GOLDEN_PROMPT,
      model: "flux2",
      width: 256,
      height: 256,
      steps: 4,
      seed: 424243,
      autoStart: false,
    })
    assert.match(
      basename(slugged[0].path),
      /^\d{8}-\d{6}-\d{3}-red-fox-misty-pine-forest-dawn\.png$/,
    )
    assert.equal(readRenderInfo(slugged[0].path)?.slug, "red-fox-misty-pine-forest-dawn")
  } finally {
    await stub.close()
    rmSync(sessionDir, { recursive: true, force: true })
  }
})

function placeholderPng(width: number, height: number): Buffer {
  const png = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
  png.writeUInt32BE(13, 8)
  png.write("IHDR", 12, "latin1")
  png.writeUInt32BE(width, 16)
  png.writeUInt32BE(height, 20)
  return png
}

test("subjectTile generates three model-safe candidate tiles without compositing", async () => {
  const golden = readFileSync(GOLDEN_PNG)
  const stub = await startStubComfy(golden)
  const sessionDir = mkdtempSync(join(tmpdir(), "comfy-subject-tile-session-"))
  try {
    const fakePython = join(sessionDir, "fake-python")
    writeFileSync(
      fakePython,
      [
        "#!/usr/bin/env node",
        "console.log(JSON.stringify({ width: 1920, height: 432, maskPixels: 81000, bounds: [100, 235, 550, 415] }));",
      ].join("\n"),
    )
    chmodSync(fakePython, 0o755)
    const basePath = join(sessionDir, "banner.png")
    writeFileSync(basePath, placeholderPng(1920, 432))
    writeFileSync(
      `${basePath}.json`,
      JSON.stringify({
        seed: 2159598016,
        prompt: "wide Ukiyo-e banner with empty water",
        model: "flux2",
        width: 1920,
        height: 432,
      }),
    )
    writeFileSync(join(sessionDir, "banner_mask.png"), placeholderPng(1920, 432))
    const stubCfg: ComfyConfig = { ...cfg, baseUrl: stub.baseUrl, python: fakePython }
    const result = await subjectTile(stubCfg, sessionDir, {
      from: "banner.png",
      prompt: "a single black-ink manta ray, Ukiyo-e ink wash, centered, full body visible",
    })
    assert.deepEqual(result.bounds, { x: 100, y: 235, width: 450, height: 180 })
    assert.deepEqual([result.tileWidth, result.tileHeight], [640, 256])
    assert.equal(result.resolvedModel, "flux2")
    assert.equal(result.tiles.length, 3)
    assert.equal(result.mode, "fallback")
    assert.equal(result.modeSource, "default")
    assert.deepEqual(result.tiles.map((tile) => tile.seed), [result.tiles[0].seed, result.tiles[0].seed, result.tiles[0].seed])
    for (const [index, tile] of result.tiles.entries()) {
      assert.equal(tile.width, 640)
      assert.equal(tile.height, 256)
      assert.match(tile.path, /subject-tiles[\\/]/)
      assert.match(basename(tile.path), new RegExp(`-subject-0${index + 1}\\.png$`))
      const info = readRenderInfo(tile.path)
      assert.equal(info?.prompt, "a single black-ink manta ray, Ukiyo-e ink wash, centered, full body visible")
      assert.equal(info?.model, "flux2")
      assert.equal(info?.width, 640)
      assert.equal(info?.height, 256)
      assert.deepEqual(info?.subjectTile, { mode: "fallback", modeSource: "default" })
    }
    // The generated graph requested the mask-aspect tile size and a 3-image batch.
    const nodes = Object.values(stub.graph()) as any[]
    assert.ok(nodes.some((node) => node?.inputs?.width === 640 && node?.inputs?.height === 256))
    assert.ok(nodes.some((node) => node?.inputs?.batch_size === 3))
    // Direct opt-in mode is recorded in the result and tile metadata without an edit attempt.
    const direct = await subjectTile(stubCfg, sessionDir, {
      from: "banner.png",
      prompt: "a single black-ink manta ray, Ukiyo-e ink wash, centered, full body visible",
      count: 1,
      direct: true,
    })
    assert.equal(direct.mode, "direct")
    assert.equal(direct.modeSource, "option")
    assert.equal(direct.tiles.length, 1)
    assert.deepEqual(readRenderInfo(direct.tiles[0].path)?.subjectTile, {
      mode: "direct",
      modeSource: "option",
    })
    // No composite was written next to the base image.
    assert.equal(existsSync(join(sessionDir, "banner-insert.png")), false)
  } finally {
    await stub.close()
    rmSync(sessionDir, { recursive: true, force: true })
  }
})
