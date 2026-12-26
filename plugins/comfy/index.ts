/**
 * OpenCode plugin: local image generation through ComfyUI.
 *
 * Adds these tools:
 *   comfy_generate  - text-to-image on the local GPU
 *   comfy_edit      - img2img edits (and SDXL inpaint/ControlNet guides)
 *   comfy_remove    - prompt-free masked object removal with candidate fills
 *   comfy_mask      - local mask builder (boxes/ellipses/polygons + overlay)
 *   comfy_segment   - native SAM3.1 text/box/point object segmentation
 *   comfy_upscale   - resample an existing render with a local upscale model
 *   comfy_crop      - local crop/scale helper for poster and flyer layouts
 *   comfy_composite - local placed/masked layer compositor (PIL, no model)
 *   comfy_subject_tile - subject-tile fallback stage 1: bounds + 3 tile candidates
 *   comfy_insert_subject - subject-tile fallback stage 2: segment + masked insert
 *   comfy_list      - browse recent renders and their settings
 *   comfy_metadata  - read metadata for a render PNG or .png.json sidecar
 *   comfy_show      - return an existing image inline in chat (no model/server)
 *   comfy_status    - server state, queue, idle timer, installed models
 *   comfy_start_server - boot ComfyUI without generating a test image
 *   comfy_stop_server - free VRAM
 *
 * Configuration: environment variables or ~/.config/opencode/comfy.json
 * (see README.md):
 *   COMFYUI_HOME, COMFYUI_PYTHON, COMFYUI_URL,
 *   COMFYUI_LOG, COMFYUI_START_TIMEOUT_MS, COMFYUI_GENERATION_TIMEOUT_MS
 */
import { Plugin } from "@opencode/plugin"
import { readFileSync, unlinkSync } from "node:fs"
import { basename, extname, resolve } from "node:path"
import {
  ASPECTS,
  NEGATIVE_PRESETS,
  STYLES,
  classifyImageTurnGuard,
  clearModelCatalog,
  composite,
  createGrid,
  createMask,
  crop,
  detectRawComfyApiAttempt,
  describeConfig,
  edit,
  explicitInsertRequestText,
  explicitRemovalRequestText,
  explicitSubjectAdditionRequestText,
  explicitSubjectTileRequestText,
  formatTimestamp,
  generate,
  getQueueSummary,
  imageTurnActionAllowance,
  insertSubject,
  isMaskedEditCorrectionText,
  isRunning,
  latestUserMessageText,
  listRenders,
  loadConfig,
  pixelate,
  pixelateToolParams,
  posterize,
  posterizeToolParams,
  readRenderMetadata,
  refreshModelCatalog,
  remove,
  resolveImageSource,
  resolveSubjectInsertRoute,
  resolveOutputConfig,
  resolveSlugMaxLength,
  sanitizeSlug,
  segment,
  slugifyPrompt,
  startComfyServer,
  stopServer,
  subjectTile,
  upscale,
} from "./core.ts"
import type {
  CompositeBlendCurve,
  CompositeFit,
  CompositeSplit,
  CropAnchor,
  CropBox,
  LoraSpec,
  MaskShape,
  SegmentPoint,
} from "./core.ts"

/** Image-producing tools return text plus PNG file content for TUI/desktop thumbnails. */
function imageResult(text: string, paths: string[]) {
  const content: Array<
    | { type: "text"; text: string }
    | { type: "file"; uri: string; mime: string; name: string }
  > = [{ type: "text", text }]
  for (const path of paths) {
    try {
      const bytes = readFileSync(path)
      content.push({
        type: "file",
        uri: `data:image/png;base64,${bytes.toString("base64")}`,
        mime: "image/png",
        name: basename(path),
      })
    } catch {
      // The text still reports the path if the file moved between render and reply.
    }
  }
  return { content }
}

const IMAGE_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description:
        "What to draw. Be specific about subject, composition, lighting and style. Required unless replay_from supplies the recorded prompt.",
    },
    slug: {
      type: "string",
      description:
        "Optional short filename slug (e.g. \"red-fox-forest\"); defaults to a prompt-derived slug capped at 40 chars by default (config `slugMaxLength` / COMFYUI_SLUG_MAX_LENGTH changes the cap). Default files are <YYYYMMDD-HHMMSS-mmm>-<slug>.png. Ignored for naming when path is set.",
    },
    negative_prompt: {
      type: "string",
      description: "Things to avoid. Only used by SDXL; ignored by Z-Image.",
    },
    model: {
      type: "string",
      enum: ["z-image-turbo", "sdxl", "flux3", "flux2"],
      description:
        "Local model family. z-image-turbo is fastest, sdxl has the strongest LoRA/ControlNet ecosystem, flux3 is the highest quality (~35 s per 1024² at 30 steps), flux2 is the 4-step fast-draft FLUX (~3–5 s). When omitted, uses the style's default model if a style is set (see comfy_status), otherwise z-image-turbo. Pass model explicitly to override.",
    },
    model_file: {
      type: "string",
      description:
        "Exact UNET/checkpoint file from comfy_status.modelDiscovery.loaders (e.g. an extra checkpoint); overrides the selected family's default file. Validated against discovered files when available.",
    },
    width: {
      type: "integer",
      minimum: 256,
      maximum: 4096,
      description:
        "Image width in pixels. Default 1024. The model caps the long side at 2048 and scales both sides proportionally, so a 4096x2048 request renders at 2048x1024.",
    },
    height: {
      type: "integer",
      minimum: 256,
      maximum: 4096,
      description:
        "Image height in pixels. Default 1024. Same proportional cap as width: the long side never exceeds 2048.",
    },
    steps: {
      type: "integer",
      minimum: 1,
      maximum: 60,
      description: "Sampling steps. Defaults to the model's sweet spot (8 for Z-Image Turbo).",
    },
    aspect: {
      type: "string",
      enum: Object.keys(ASPECTS),
      description:
        "Aspect preset for common sizes (square, portrait, landscape, phone, wallpaper, wide 3:1, banner ~4.4:1). Used when width/height are omitted; one explicit side scales the other to match.",
    },
    style: {
      type: "string",
      description:
        "Style preset; project .opencode/comfy.json can override or add style ids (comfy_status lists the active catalog). Built-ins: photoreal, cinematic, illustration, anime, 3d, product, graphic, watercolor, ink, manga, manga-color, pixel, vintage, blueprint. When model is omitted, the style's default model is used (flux2 for photoreal/cinematic/anime/3d/ink/manga/manga-color/pixel, sdxl for illustration/product/graphic/watercolor/vintage/blueprint). Z-Image and FLUX get a natural-language lead-in; SDXL gets a keyword suffix and style negatives merged with yours. Pass model explicitly to override. Skip it when the prompt already names the style.",
    },
    negative_preset: {
      type: "string",
      enum: Object.keys(NEGATIVE_PRESETS),
      description:
        "Optional negative preset, merged with negative_prompt. `clean-textures` suppresses checkerboard/dithering on asphalt, concrete and flat surfaces (SDXL/FLUX3 only).",
    },
    lora: {
      type: "array",
      maxItems: 4,
      items: {
        type: "object",
        properties: {
          name: { type: "string", description: "File name in ComfyUI's models/loras." },
          strength: { type: "number", description: "Model strength, default 1." },
          strength_clip: { type: "number", description: "CLIP strength, defaults to strength." },
        },
        required: ["name"],
        additionalProperties: false,
      },
      description:
        "LoRA chain applied in order (SDXL, FLUX2/FLUX3 and Z-Image via LoraLoader; use LoRAs compatible with the selected model family). A project stylePacks entry can bind a LoRA to a style; explicit loras are applied after it.",
    },
    control_image: {
      type: "string",
      description:
        "ControlNet guide image (SDXL): a line drawing, sketch or edge map. Relative to the session directory. Locks structure; useful for blueprints and layouts.",
    },
    control_strength: {
      type: "number",
      minimum: 0,
      maximum: 2,
      description: "ControlNet strength. Default 1.",
    },
    control_model: {
      type: "string",
      description:
        "Exact ControlNet file in models/controlnet. Defaults to a scribble/lineart/canny model.",
    },
    sampler: {
      type: "string",
      description: "Sampler override, e.g. euler, dpmpp_2m, res_multistep. Defaults to the model's.",
    },
    scheduler: {
      type: "string",
      description: "Scheduler override for Z-Image/SDXL, e.g. simple, karras, normal. FLUX uses Flux2Scheduler.",
    },
    cfg: {
      type: "number",
      minimum: 0,
      maximum: 30,
      description: "CFG override. Defaults to the model's (1 for Z-Image/FLUX2, 5 for FLUX3, 7 for SDXL).",
    },
    shift: {
      type: "number",
      minimum: 0,
      maximum: 10,
      description: "AuraFlow shift override, Z-Image only. Defaults to 3.",
    },
    enhance_prompt: {
      type: "boolean",
      description:
        "Rewrite the prompt with the local qwen3.5_9b prompt upsampler before rendering. Ignored with replay_from. Default false.",
    },
    count: {
      type: "integer",
      minimum: 1,
      maximum: 4,
      description:
        "Render several variations in one pass (different noise per image, same prompt and seed). Default 1.",
    },
    seed: {
      type: "integer",
      description: "Random seed. Omit for a random one; reuse a seed to reproduce a result.",
    },
    seed_from: {
      type: "string",
      description:
        "Reuse the seed of an existing render: a PNG path or its .png.json sidecar (relative to the session directory), or \"last\" for the newest render in the output directory. Ignored when seed is set.",
    },
    replay_from: {
      type: "string",
      description:
        "Re-render a previous image using its recorded prompt, negative prompt, model, size, steps and seed. Accepts a PNG, its .png.json sidecar, or \"last\". Explicit arguments override the recorded values.",
    },
    path: {
      type: "string",
      description:
        "Where to save the PNG. Relative paths resolve against the session directory. Defaults to the resolved output directory (project config, COMFYUI_OUTPUT_DIR, or art/comfy/).",
    },
    auto_start: {
      type: "boolean",
      description: "Start the ComfyUI server if it is not running. Default true.",
    },
  },
  required: [],
  additionalProperties: false,
} as const

function parseLoras(raw: unknown): LoraSpec[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  return raw.map((entry) => {
    const item = entry as Record<string, unknown>
    return {
      name: String(item.name ?? ""),
      strength: typeof item.strength === "number" ? item.strength : undefined,
      strengthClip: typeof item.strength_clip === "number" ? item.strength_clip : undefined,
    }
  })
}

function parseMaskBoxes(raw: unknown): CropBox[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw.map((entry) => {
    const box = entry as Record<string, unknown>
    return {
      x: Number(box.x),
      y: Number(box.y),
      width: Number(box.width),
      height: Number(box.height),
    }
  })
}


interface MaskedEditRecord {
  source: string
  resultPath: string
  maskPath?: string
  /** Latest user message observed when the edit executed (identifies the triggering turn). */
  userText?: string
}
interface ForcedFallback extends MaskedEditRecord {
  /** User correction message that locked this request onto subject-tile fallback. */
  userText: string
}
interface ActionState {
  observedUserText?: string
  lastMutation?: { kind: string; at: number; maskedEdit?: MaskedEditRecord }
  forcedFallback?: ForcedFallback
  /** Set when comfy_edit was refused by direct subject-tile routing this turn. */
  directSubjectTileRedirect?: boolean
  turnKey?: string
  guardMode?: "show-only" | "preview-only" | "read-only" | null
  allowedActions?: number
  turnActions?: Array<{ tool: string; at: number }>
}
/** Shared across plugin setup instances so context hooks and tool executes agree. */
const actionStates = new Map<string, ActionState>()
const stateFor = (sessionID: string | undefined): ActionState | undefined => {
  if (!sessionID) return undefined
  let state = actionStates.get(sessionID)
  if (!state) {
    state = {}
    actionStates.set(sessionID, state)
  }
  return state
}
const recordMutation = (
  context: { sessionID?: string } | undefined,
  kind: string,
): ActionState | undefined => {
  const state = stateFor(context?.sessionID)
  if (state) {
    state.lastMutation = { kind, at: Date.now() }
    state.forcedFallback = undefined
  }
  return state
}
const forcedFallbackText = (forced: ForcedFallback): string => {
  const maskArg = forced.maskPath ? `, mask: ${JSON.stringify(forced.maskPath)}` : ""
  return (
    `MASKED_EDIT_FALLBACK_LOCK: The previous masked comfy_edit result (${forced.resultPath}) was corrected or rejected by the user. ` +
    "This is a failed masked subject edit: DO NOT call comfy_edit again and DO NOT call comfy_remove to clean it up — those calls are blocked for this request. " +
    `Switch immediately to the subject-tile fallback: call await tools.comfy_subject_tile({ from: ${JSON.stringify(forced.source)}${maskArg}, prompt: "<one centered subject + source concrete style/medium words + simple background>", count: 3 }), ` +
    "present the 3 candidate previews, and STOP. Do not recreate tiles again or insert anything unless the user explicitly asks: wait for the user to choose one tile/seed AND explicitly confirm insertion, then call await tools.comfy_insert_subject({ from: base, tile: chosenPath, subject: \"<short label>\" })."
  )
}
const forcedFallbackError = (forced: ForcedFallback): string => {
  const maskArg = forced.maskPath ? `, mask: ${JSON.stringify(forced.maskPath)}` : ""
  return (
    "BLOCKED: The previous masked comfy_edit result was corrected/rejected by the user, so another comfy_edit (or comfy_remove cleanup) is not allowed. " +
    `Do NOT retry comfy_edit or call comfy_remove. Call comfy_subject_tile({ from: ${JSON.stringify(forced.source)}${maskArg}, prompt: "<one centered subject + source style/medium words + simple background>", count: 3 }) now, present the 3 inline candidate previews, and STOP. Wait for the user to choose a tile/seed AND explicitly confirm insertion before comfy_insert_subject; choosing a tile or asking to see it does not authorize insertion.`
  )
}

function guardImageTool(
  context: { sessionID?: string } | undefined,
  tool: string,
  options: { preview?: boolean; subjectTileDirect?: boolean } = {},
): void {
  const state = stateFor(context?.sessionID)
  if (!state) return
  if (state.guardMode === "show-only") {
    throw new Error(
      `BLOCKED: The user asked you to show the exact ${tool} tool call and stop. Present the call in a code block with all arguments and wait for explicit confirmation; do not execute any image tool in this turn.`,
    )
  }
  if (state.guardMode === "preview-only") {
    if (!(tool === "comfy_composite" && options.preview === true)) {
      throw new Error(
        `BLOCKED: This turn is preview-only. Do not execute ${tool}; only comfy_composite({..., preview: true}) is allowed after showing the proposed call. Show the previews and wait for user approval before the final call.`,
      )
    }
  }
  if (state.guardMode === "read-only") {
    throw new Error(
      `BLOCKED: This turn is read-only — the user asked to see an existing image, is stopping/correcting you, or did not request a new image action. Do not call ${tool}. Use only read-only tools (comfy_list/comfy_metadata/comfy_show/comfy_status) if an existing result should be shown, answer/stop, and wait for the user's next explicit instruction.`,
    )
  }
  const userText = state.observedUserText
  const directSubjectRequest =
    options.subjectTileDirect === true && explicitSubjectAdditionRequestText(userText)
  if (
    tool === "comfy_subject_tile" &&
    !state.forcedFallback &&
    !state.directSubjectTileRedirect &&
    !explicitSubjectTileRequestText(userText) &&
    !directSubjectRequest
  ) {
    throw new Error(
      "BLOCKED: comfy_subject_tile generates new candidate tiles and requires an explicit user request (e.g. generate/regenerate subject tiles, another seed, try the subject-tile fallback) or a direct short approval of the proposed call. The current message did not ask for new tiles — showing/choosing an existing tile, masking/segmenting, inserting, stopping, or complaining does not authorize generating more. If the user wants to see the selected tile, locate it with comfy_list and call comfy_show; otherwise ask before generating anything. For a requested masked subject edit, use comfy_edit (or opt-in direct mode) instead of generating tiles unprompted.",
    )
  }
  if (tool === "comfy_insert_subject" && !explicitInsertRequestText(userText)) {
    throw new Error(
      "BLOCKED: comfy_insert_subject requires an explicit user request to insert/apply/place the chosen tile (or a direct short approval of the proposed insert call). Showing a tile, choosing a tile/seed, masking/segmenting it, stopping, or complaining is NOT authorization to insert. Show the proposed comfy_insert_subject call (from base + chosen tile) or ask the user to confirm insertion, then wait.",
    )
  }
  const actions = state.turnActions ?? []
  const allowed = state.allowedActions ?? 1
  if (actions.length >= allowed) {
    const previous = actions.map((entry) => entry.tool).join(", ")
    throw new Error(
      `BLOCKED: One requested image step per user message. This turn already ran ${previous}. Stop now and wait for the user's next instruction; do not auto-chain ${tool}. If the user wants another step, show the proposed ${tool} call and wait for their confirmation.`,
    )
  }
}
function recordImageAction(
  context: { sessionID?: string } | undefined,
  tool: string,
): void {
  const state = stateFor(context?.sessionID)
  if (!state) return
  if (!state.turnActions) state.turnActions = []
  state.turnActions.push({ tool, at: Date.now() })
}

export default Plugin.define({
  id: "comfy-local",
  async setup(ctx) {
    const cfg = loadConfig()
    const sessionDir = ctx.location.directory
    const guardrailText =
      "ComfyUI plugin rule: use only the comfy_* plugin tools (comfy_generate, comfy_edit, comfy_remove, comfy_reference, comfy_upscale, comfy_pixelate, comfy_posterize, comfy_crop, comfy_composite, comfy_subject_tile, comfy_insert_subject, comfy_mask, comfy_segment, comfy_list, comfy_metadata, comfy_show, comfy_status, comfy_start_server, comfy_stop_server). Never call the built-in hosted generate_image tool (OpenCode API / muse-image-2.0) — it is not a local ComfyUI tool and bills API credits; use comfy_generate/comfy_edit/comfy_reference/comfy_subject_tile for images instead. Never call ComfyUI's HTTP API directly: no curl/Python/requests/fetch to its local port, no hand-built workflow JSON, no manual model-path searches, and no launching ComfyUI yourself. The plugin starts ComfyUI and builds valid graphs. In Code Mode write plain JavaScript only — no Python, import, require or fs; call await tools.comfy_*({...}) directly. Every comfy_* tool takes its source image as `from` (not file/images/source); comfy_mask takes `shapes: [{type:'box', x, y, width, height}]` (not boxes), width/height must be positive, and strength is at most 0.95. Mask coordinates: (0,0) is the top-left corner; x increases right, y increases DOWN. Move a mask down N px by adding N to y; up subtracts N from y; right adds N to x; left subtracts N from x, keeping width/height unchanged. Convert two corners x1,y1 to x2,y2 into x=x1, y=y1, width=x2-x1, height=y2-y1, keep shapes inside the image, and report the resulting x/y pixel bounds. When the user says 'from A, B, C, D' or 'create a mask from 100, 225, 550, 375', those four numbers are ABSOLUTE corner coordinates (left, top, right, bottom): use x=A, y=B, width=C-A, height=D-B — only treat the last two as width/height when the user explicitly says width/height. NEVER call comfy_generate or comfy_reference to add/replace content in a masked area: comfy_generate has no mask and redraws the whole image. When a mask exists or the user asks to add a subject in the masked area, call comfy_edit with from=the source render, mask=<mask path>, a new positive prompt, explicit model flux3 or sdxl-inpaint, strength 0.9, steps 30, and one seed. For masked edits of stylized or illustrated sources, read comfy_metadata and repeat the source's concrete style/medium words in the replacement prompt; FLUX3 drifts photorealistic without them, so add negative_prompt 'photorealistic, photograph, 3D render, realistic' for illustrated sources. Omit path (pass a short slug) so renders/edits/masks save in the project output dir; only use /tmp/opencode paths when the user asks for scratch files, and pass the mask path explicitly if you created it at a custom path. Do only explicitly requested steps and stop: a request to create, move, adjust or show a mask authorizes only comfy_mask — do NOT call comfy_edit/comfy_remove/comfy_generate until the user confirms or explicitly asks; honor holds like 'do not edit yet', and never auto-retry or auto-vary strength/model/seed without being asked. Before running comfy_generate or comfy_composite on a new request, first show the exact complete tool call with all arguments in a code block (prompt, negative_prompt, model, width, height, steps, seed/path; or from, layers, split, split_ratio, width, height, fit, anchor, blend, blend_curve, preview, path) and wait for explicit user confirmation; never auto-chain comfy_composite after a generation. For split/blend/layout tuning, call comfy_composite with preview:true first (writes only *-preview.png plus *-preview-base.png / *-preview-layer-N.png and returns them all inline), wait for approval, then run the final call without preview. blend is in PIXELS (not percent): omitted in split mode auto-selects ~15% of the split axis clamped 16–96px rounded to 8 (1920×432 vertical -> 64px); pass blend:0 for a hard cut. Preview overlay: unchanged=visible, amber=blend band, red=cropped/hidden by fit/anchor; anchor presets or anchor_x/anchor_y (0–1) pick which source region survives cover-crop or where contain content sits (they do not slide a cover-fitted image inside its box). Composite results also print a Tone line (mean luma/saturation/contrast overall, split sections, blend band and adjacent seam strips) and may warn on seam tone mismatch; relay any warning with blend/split_ratio/anchor tuning advice rather than ignoring it. A short reply to your shown call — yes/go/run it/preview it/confirm for preview — is explicit approval: execute that call (preview it -> same call with preview:true) and never reply with only the same code block again. With preview:true keep path as the intended final filename; do not append -preview yourself. When the user asks to show/view an image, locate it (comfy_list query/glob) and call comfy_show({ file: '<path or filename>' }) so it is returned inline in chat — do NOT say you cannot display images, open a browser tab, or only print its path. Read-only turns: if the user only asks to see an existing image/tile/result, says stop/wait/don't/not yet/I did not ask for this, or asks an opinion/question, run NO image-generation/edit/mask/segment/subject-tile/insert tool at all; use only comfy_list/comfy_metadata/comfy_show (read-only) if needed, then stop and wait. Never regenerate tiles or insert anything just because you think it would help. Choosing/showing a tile, masking/segmenting it, or a generic complaint does NOT authorize comfy_insert_subject: require an explicit user request to insert/apply/place the chosen tile (or short approval of a shown comfy_insert_subject call) before inserting. When the user asks for a grid / coordinate grid / composition grid (e.g. 'show me the grid' or 'show me a grid, I want to add masks'), call comfy_mask({ from: '<image path or bare filename>', grid: true, grid_spacing: 100 }) — do NOT call comfy_show, do NOT ask a clarification question, and do NOT say there is no grid tool; the labeled coordinate grid preview is returned inline (use the requested spacing, e.g. 320). When the user asks to start/boot the server, call comfy_start_server — NEVER call comfy_generate with a test prompt just to start it. Never merge/composite images with Python/PIL scripts — use comfy_composite for placed/masked layers. A masked comfy_edit for adding/replacing a subject gets ONE attempt only. If the result lacks a clear recognizable subject (plain water/paper/background, empty texture, thin line, blob/artifact), OR the user corrects/rejects it in ANY way (too large or too small, spills outside the mask, floating in the air, wrong position/placement/style/object, doesn't fit, missing, or any other dissatisfaction), that is a FAILED masked edit: STOP immediately and switch to the subject-tile fallback. It is FORBIDDEN to call comfy_edit a second time on that edit or to call comfy_remove to clean it up/undo it, even with a smaller/medium-sized prompt, different strength/model/seed, or a new mask. Do not try a different approach first. Call comfy_subject_tile({ from: base, mask: verifiedMask, prompt: '<one centered subject + source style/medium words + simple background>', count: 3 }) — it computes the target box from the verified mask bounds and generates 3 standalone candidate tiles at a model-safe size matching the mask aspect (min side 256, multiples of 16) without touching the base; all 3 previews are returned inline, so do NOT call comfy_show for each candidate; present them and STOP; never regenerate tiles unprompted. Wait for the user to choose a tile/seed (or ask for another seed) AND explicitly confirm insertion before any segmentation/compositing. Then call comfy_insert_subject({ from: base, tile: chosenPath, subject: '<short label>' }) which segments the subject on the chosen tile with comfy_segment (SAM3.1; use engine: 'grounding-sam2' if needed), refuses masks covering >85% of the tile (do NOT invert or hand-draw polygons — re-run comfy_segment with a clearer prompt/bbox/positive point or refine only with comfy_mask base subtract), and composites only the masked subject into the verified target box with feather 2 and insert metadata; alternatively do those steps manually with comfy_segment + comfy_composite({ from: base, layers: [{ image: tile, mask: subjectMask, box: targetBox, feather: 2 }] }). Comfy_composite scales tile+mask to the box, so never crop the tile or paste the white background. Use comfy_composite layer flip ('horizontal' to fix facing direction) or rotate instead of regenerating for orientation fixes; moving/resizing is a box change; to tweak an earlier composite read comfy_metadata (composite.from/layers) and re-run from the original base + chosen tile/mask with new box/flip/rotate — never composite over the flattened result. Opt-in direct subject-tile mode (#44): when the user asks to skip the masked comfy_edit attempt, or project config subjectTileMode is \"direct\"/COMFYUI_SUBJECT_TILE_MODE=direct, do not call comfy_edit for subject addition/replacement. If a verified target mask exists, call comfy_subject_tile({ from: base, mask: verifiedMask, prompt: '<one centered subject + source style/medium words + simple background>', count: 3, direct: true }) immediately, present the 3 inline previews, and STOP; wait for the user to choose a tile/seed AND explicitly confirm insertion before calling comfy_insert_subject. A comfy_edit call in direct mode is refused with DIRECT_SUBJECT_TILE and the exact comfy_subject_tile call to make. To force direct for one call pass prefer_subject_tile: true on comfy_edit; for a deliberate non-subject masked edit under direct config pass prefer_subject_tile: false. Never bypass the 3-candidate/user-choice step or the >85% subject-mask refusal. If a comfy_* call errors, call comfy_status or search({ query: 'comfy_*' }) and use the documented tool again instead of pivoting to raw HTTP or Python."
    const ctxHooks = ctx as unknown as {
      shell?: { hook?: (name: string, callback: (event: { command?: string }) => Promise<void> | void) => Promise<unknown> }
      tool?: {
        hook?: (
          name: string,
          callback: (event: { tool?: string; input?: unknown }) => Promise<void> | void,
        ) => Promise<unknown>
      }
      session?: {
        hook?: (
          name: string,
          callback: (event: { system?: Array<{ type?: string; text?: string }> }) => Promise<void> | void,
        ) => Promise<unknown>
      }
    }
    const checkRawApi = (text: string) => detectRawComfyApiAttempt(text, cfg.baseUrl)
    if (ctxHooks.shell?.hook) {
      await ctxHooks.shell.hook("create.before", (event) => {
        const blocked = checkRawApi(String(event.command ?? ""))
        if (blocked) throw new Error(blocked)
      })
    }
    if (ctxHooks.tool?.hook) {
      await ctxHooks.tool.hook("execute.before", (event) => {
        if (event.tool !== "shell" && event.tool !== "execute") return
        const input = event.input as { command?: unknown; code?: unknown } | undefined
        const text =
          typeof input?.command === "string"
            ? input.command
            : typeof input?.code === "string"
              ? input.code
              : ""
        const blocked = checkRawApi(text)
        if (blocked) throw new Error(blocked)
      })
    }
    if (ctxHooks.session?.hook) {
      // Reset per-user-message guard state only on a real prompt submission, not
      // when the context hook re-runs after a tool call or mid-turn compaction.
      await ctxHooks.session.hook("prompt", (event) => {
        const info = event as {
          sessionID?: string
          messageID?: string
          prompt?: { text?: string }
        }
        const state = stateFor(info.sessionID)
        if (!state) return
        const text = typeof info.prompt?.text === "string" ? info.prompt.text : ""
        state.turnKey = info.messageID || `${Date.now()}-${Math.random()}`
        state.observedUserText = text
        state.directSubjectTileRedirect = false
        state.turnActions = []
        state.guardMode = classifyImageTurnGuard(text)
        state.allowedActions = imageTurnActionAllowance(text)
      })
      await ctxHooks.session.hook("context", (event) => {
        const eventInfo = event as typeof event & { sessionID?: string; messages?: unknown }
        const sessionID = typeof eventInfo.sessionID === "string" ? eventInfo.sessionID : undefined
        const userText = latestUserMessageText(eventInfo.messages)
        const rawMessages = Array.isArray(eventInfo.messages) ? eventInfo.messages : []
        let latestUserIndex = -1
        let latestUserId = ""
        for (let index = rawMessages.length - 1; index >= 0; index--) {
          const message = rawMessages[index] as { role?: unknown; id?: unknown }
          if (message?.role === "user") {
            latestUserIndex = index
            latestUserId = typeof message.id === "string" ? message.id : ""
            break
          }
        }
        const fallbackTurnKey =
          userText !== undefined ? `${latestUserIndex}|${latestUserId}|${userText}` : undefined
        const state = stateFor(sessionID)
        if (state) {
          if (userText !== undefined) {
            // Fallback when the prompt hook is unavailable: initialise once per
            // new user message, but never let compaction/message reshaping reset
            // the current turn mid-flight.
            if (!state.turnKey && fallbackTurnKey) {
              state.turnKey = fallbackTurnKey
              state.directSubjectTileRedirect = false
              state.turnActions = []
              state.guardMode = classifyImageTurnGuard(userText)
              state.allowedActions = imageTurnActionAllowance(userText)
            }
            state.observedUserText = userText
            if (state.forcedFallback && state.forcedFallback.userText !== userText) {
              state.forcedFallback = undefined
            }
            const userGuardMode =
              state.guardMode === "read-only" ? "read-only" : classifyImageTurnGuard(userText)
            if (userGuardMode === "read-only") {
              // Stop/show/complaint turns never trigger or continue the
              // correction fallback — they are not authorization to run tools.
              state.forcedFallback = undefined
            } else {
              const last = state.lastMutation
              if (
                last?.kind === "edit" &&
                last.maskedEdit &&
                last.maskedEdit.userText !== undefined &&
                last.maskedEdit.userText !== userText &&
                Date.now() - last.at < 24 * 60 * 60_000 &&
                isMaskedEditCorrectionText(userText)
              ) {
                state.forcedFallback = { ...last.maskedEdit, userText }
              }
            }
          }
        }
        if (!Array.isArray(event.system)) return
        if (!event.system.some((part) => typeof part?.text === "string" && part.text.includes("ComfyUI plugin rule:"))) {
          event.system.push({ type: "text", text: guardrailText })
        }
        if (
          state?.forcedFallback &&
          !event.system.some((part) => typeof part?.text === "string" && part.text.includes("MASKED_EDIT_FALLBACK_LOCK:"))
        ) {
          event.system.push({ type: "text", text: forcedFallbackText(state.forcedFallback) })
        }
        if (state?.guardMode === "show-only" && !event.system.some((part) => typeof part?.text === "string" && part.text.includes("SHOW_ONLY_TURN:"))) {
          event.system.push({
            type: "text",
            text: "SHOW_ONLY_TURN: The user asked to SEE/PROPOSE the comfy_* tool call. Reply with the exact complete tool call (plain code block, not executed) and STOP. Do not call comfy_generate/comfy_composite/comfy_edit/comfy_remove/comfy_reference/comfy_subject_tile/comfy_insert_subject/comfy_mask/comfy_segment/comfy_upscale/comfy_crop/comfy_pixelate/comfy_posterize in this turn; tool execution is blocked. Wait for explicit confirmation.",
          })
        }
        if (state?.guardMode === "preview-only" && !event.system.some((part) => typeof part?.text === "string" && part.text.includes("PREVIEW_ONLY_TURN:"))) {
          event.system.push({
            type: "text",
            text: "PREVIEW_ONLY_TURN: The user allowed only a dry-run preview this turn. Show the proposed comfy_composite call, then you may call comfy_composite with preview: true only; never write the final composite or run any other image tool in this turn. Wait for approval.",
          })
        }
        if (state?.guardMode === "read-only" && !event.system.some((part) => typeof part?.text === "string" && part.text.includes("READ_ONLY_TURN:"))) {
          event.system.push({
            type: "text",
            text: "READ_ONLY_TURN: The user asked to view an existing image, is stopping/correcting you, or is discussing options — NOT requesting a new image action. Do not call comfy_generate/comfy_edit/comfy_remove/comfy_reference/comfy_composite/comfy_subject_tile/comfy_insert_subject/comfy_mask/comfy_segment/comfy_upscale/comfy_crop/comfy_pixelate/comfy_posterize in this turn; all are blocked. Use only comfy_list/comfy_metadata to locate files and comfy_show to display existing images if asked, then answer/stop and wait for the user's next explicit instruction. Do not regenerate tiles, mask, segment, or insert anything.",
          })
        }
      })
    }
    const models = describeConfig(cfg, sessionDir)
      .models.filter((model) => !model.inpaint)
      .map((model) => model.id)
      .join(", ")

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "comfy_generate",
        description: `Generate a NEW whole image on the local GPU through ComfyUI (free, offline, no uploads). Models: ${models}. Slow on the first call because the model must load. Supports style presets, aspect presets (including website banners) and batches of up to four variations. Saves prompt/seed metadata with every render (PNG chunk + .json sidecar). Returns the saved PNG path; use comfy_list to browse earlier renders. NEVER use this for adding/replacing content in a masked area or local edits: it has no mask and redraws the entire image, and it does not accept images or resolution. When a mask exists or the user asks to add a subject in the masked area, call comfy_edit on the source with mask=<mask path>, a styled positive prompt, explicit model flux3 or sdxl-inpaint, strength 0.9, steps 30, and one seed.`,
        input: IMAGE_SCHEMA as unknown as Record<string, unknown>,
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_generate")
          const results = await generate(
            cfg,
            sessionDir,
            {
              prompt: String(input.prompt ?? ""),
              negativePrompt: input.negative_prompt ? String(input.negative_prompt) : undefined,
              slug: input.slug ? String(input.slug) : undefined,
              model: input.model ? String(input.model) : undefined,
              modelFile: input.model_file ? String(input.model_file) : undefined,
              width: typeof input.width === "number" ? input.width : undefined,
              height: typeof input.height === "number" ? input.height : undefined,
              steps: typeof input.steps === "number" ? input.steps : undefined,
              seed: typeof input.seed === "number" ? input.seed : undefined,
              seedFrom: input.seed_from ? String(input.seed_from) : undefined,
              replayFrom: input.replay_from ? String(input.replay_from) : undefined,
              aspect: input.aspect ? String(input.aspect) : undefined,
              style: input.style ? String(input.style) : undefined,
              negativePreset: input.negative_preset ? String(input.negative_preset) : undefined,
              loras: parseLoras(input.lora),
              controlImage: input.control_image ? String(input.control_image) : undefined,
              controlStrength:
                typeof input.control_strength === "number" ? input.control_strength : undefined,
              controlModel: input.control_model ? String(input.control_model) : undefined,
              sampler: input.sampler ? String(input.sampler) : undefined,
              scheduler: input.scheduler ? String(input.scheduler) : undefined,
              cfg: typeof input.cfg === "number" ? input.cfg : undefined,
              shift: typeof input.shift === "number" ? input.shift : undefined,
              enhancePrompt: input.enhance_prompt === true,
              count: typeof input.count === "number" ? input.count : undefined,
              path: input.path ? String(input.path) : undefined,
              autoStart: input.auto_start === false ? false : true,
              signal: context.signal,
            },
            (status) => context.progress({ status }),
          )
          recordMutation(context as { sessionID?: string }, "generate")
          recordImageAction(context as { sessionID?: string }, "comfy_generate")

          const first = results[0]
          const seconds = (first.durationMs / 1000).toFixed(1)
          const seedNote = first.seedFrom ? ` (reused from ${first.seedFrom})` : ""
          const head =
            results.length === 1
              ? `Generated ${first.width}x${first.height} with ${first.model} in ${seconds}s.`
              : `Generated ${results.length} images at ${first.width}x${first.height} with ${first.model} in ${seconds}s.`
          const lines = [
            head,
            `Seed: ${first.seed}${seedNote} | Steps: ${first.steps} | Prompt id: ${first.promptId}`,
          ]
          if (first.references?.length) {
            lines.push(`References: ${first.references.length}`)
          }
          if (first.enhanced) {
            lines.push("Prompt enhanced: local upsampler")
          }
          if (first.loras?.length) {
            lines.push(`LoRAs: ${first.loras.map((lora) => `${lora.name}@${lora.strength}`).join(", ")}`)
          }
          if (first.control) {
            lines.push(`ControlNet: ${first.control.model}@${first.control.strength}`)
          }
          if (first.style || first.aspect || first.negativePreset) {
            lines.push(
              [
                first.style ? `Style: ${first.style}` : "",
                first.negativePreset ? `Negative preset: ${first.negativePreset}` : "",
                first.aspect ? `Aspect: ${first.aspect}` : "",
              ]
                .filter(Boolean)
                .join(" | "),
            )
          }
          if (results.length === 1) {
            lines.push(`Saved to: ${first.path}`)
          } else {
            lines.push("Saved to:")
            for (const result of results) {
              lines.push(`  ${result.path} (${result.batchIndex}/${result.batchCount})`)
            }
          }
          if (first.replayFrom) lines.push(`Replayed from: ${first.replayFrom}`)
          if (first.replayResized) {
            lines.push(
              "Note: the size differs from the recorded render, so this is a new generation, not the same image larger. Use comfy_upscale to keep the composition and gain resolution.",
            )
          }
          for (const warning of first.warnings ?? []) lines.push(`Warning: ${warning}`)
          return imageResult(lines.join("\n"), results.map((result) => result.path))
        },
      })

      editor.add({
        name: "comfy_reference",
        description:
          "Generate a new image guided by one to four reference images on FLUX3 (quality) or FLUX2 (fast drafts), for keeping a character or product consistent across scenes. References guide identity/style, not pixel-perfect copying. Supports style/aspect presets, batches and metadata; reference uploads are cleaned up.",
        input: {
          type: "object",
          properties: {
            reference: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 4,
              description:
                "Reference PNG paths (relative to the session directory) or .png.json sidecars. 1–4 images; all are uploaded and removed after the render.",
            },
            views: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 4,
              description:
                "Optional multi-view concept sheet: one image per label (e.g. \"front view\", \"side view\", \"top view\"), all with the same seed and references. Recorded as a frameSet.",
            },
            prompt: {
              type: "string",
              description:
                "What to draw, including what should stay consistent (\"the same woman, now in a winter coat\").",
            },
            slug: {
              type: "string",
              description:
                "Optional short filename slug; defaults to a prompt-derived slug capped at 40 chars by default (config slugMaxLength / COMFYUI_SLUG_MAX_LENGTH). Ignored for naming when path is set.",
            },
            negative_prompt: {
              type: "string",
              description: "Things to avoid. FLUX models use the negative branch.",
            },
            model: {
              type: "string",
              enum: ["flux3", "flux2"],
              description: "FLUX3 is the quality path; FLUX2 4B is the fast-draft path. Both support references.",
            },
            width: {
              type: "integer",
              minimum: 256,
              maximum: 4096,
              description: "Image width. Default 1024; the model caps the long side at 2048.",
            },
            height: {
              type: "integer",
              minimum: 256,
              maximum: 4096,
              description: "Image height. Default 1024.",
            },
            aspect: {
              type: "string",
              enum: Object.keys(ASPECTS),
              description: "Aspect preset, used when width/height are omitted.",
            },
            style: {
              type: "string",
              description:
                "Optional style preset (built-in or project-defined; comfy_status lists the active catalog).",
            },
            negative_preset: {
              type: "string",
              enum: Object.keys(NEGATIVE_PRESETS),
              description: "Optional negative preset, e.g. clean-textures.",
            },
            count: {
              type: "integer",
              minimum: 1,
              maximum: 4,
              description: "Variations in one pass. Default 1.",
            },
            steps: {
              type: "integer",
              minimum: 1,
              maximum: 60,
              description: "Sampling steps. Defaults to 30.",
            },
            seed: {
              type: "integer",
              description: "Seed. Reuse to reproduce the same reference render.",
            },
            seed_from: {
              type: "string",
              description: "Reuse another render's seed, or \"last\".",
            },
            path: {
              type: "string",
              description:
                "Where to save. Defaults to the resolved output directory as <YYYYMMDD-HHMMSS-mmm>-<slug>.png.",
            },
            auto_start: {
              type: "boolean",
              description: "Start ComfyUI if needed. Default true.",
            },
          },
          required: ["reference", "prompt"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_reference")
          const reference = Array.isArray(input.reference)
            ? input.reference.map((path) => String(path))
            : []
          const views = Array.isArray(input.views)
            ? input.views.map((view) => String(view).trim()).filter(Boolean).slice(0, 4)
            : []
          const basePrompt = String(input.prompt ?? "")
          const common = {
            negativePrompt: input.negative_prompt ? String(input.negative_prompt) : undefined,
            slug: input.slug ? String(input.slug) : undefined,
            model: input.model ? String(input.model) : "flux3",
            width: typeof input.width === "number" ? input.width : undefined,
            height: typeof input.height === "number" ? input.height : undefined,
            steps: typeof input.steps === "number" ? input.steps : undefined,
            seed: typeof input.seed === "number" ? input.seed : undefined,
            seedFrom: input.seed_from ? String(input.seed_from) : undefined,
            aspect: input.aspect ? String(input.aspect) : undefined,
            style: input.style ? String(input.style) : undefined,
            negativePreset: input.negative_preset ? String(input.negative_preset) : undefined,
            references: reference,
            autoStart: input.auto_start === false ? false : true,
            signal: context.signal,
          }

          let results: Awaited<ReturnType<typeof generate>>
          let frameSet: string | undefined
          if (views.length === 0) {
            results = await generate(
              cfg,
              sessionDir,
              {
                ...common,
                prompt: basePrompt,
                count: typeof input.count === "number" ? input.count : undefined,
                path: input.path ? String(input.path) : undefined,
              },
              (status) => context.progress({ status }),
            )
          } else {
            frameSet = `frames-${Date.now().toString(36)}`
            const sharedSeed =
              typeof input.seed === "number"
                ? input.seed
                : input.seed_from
                  ? undefined
                  : Math.floor(Math.random() * 2 ** 32)
            const stamp = Date.now()
            const dir = resolveOutputConfig(sessionDir).dir
            const slugMaxLength = resolveSlugMaxLength(sessionDir)
            const baseSlug = input.slug
              ? sanitizeSlug(String(input.slug), slugMaxLength)
              : slugifyPrompt(basePrompt, slugMaxLength)
            results = []
            for (const view of views) {
              const viewSlug = sanitizeSlug(view, slugMaxLength)
              const path = input.path
                ? (() => {
                    const requested = String(input.path)
                    const ext = extname(requested)
                    return ext
                      ? `${requested.slice(0, -ext.length)}-${viewSlug}${ext}`
                      : `${requested}-${viewSlug}.png`
                  })()
                : resolve(dir, `${formatTimestamp(stamp)}-${baseSlug}-${viewSlug}.png`)
              const prompt = `${basePrompt.replace(/[,\s]+$/, "")}, ${view}`
              results.push(
                ...(await generate(
                  cfg,
                  sessionDir,
                  {
                    ...common,
                    slug: baseSlug,
                    prompt,
                    seed: sharedSeed,
                    frameSet,
                    frameLabel: view,
                    count: 1,
                    path,
                  },
                  (status) => context.progress({ status }),
                )),
              )
            }
          }

          recordMutation(context as { sessionID?: string }, "reference")
          recordImageAction(context as { sessionID?: string }, "comfy_reference")
          const first = results[0]
          const seconds = (first.durationMs / 1000).toFixed(1)
          const head =
            results.length === 1
              ? `Generated ${first.width}x${first.height} with ${first.model} from ${reference.length} reference(s) in ${seconds}s.`
              : `Generated ${results.length} images at ${first.width}x${first.height} with ${first.model} from ${reference.length} reference(s) in ${seconds}s.`
          const lines = [
            head,
            `Seed: ${first.seed} | Steps: ${first.steps} | Prompt id: ${first.promptId}`,
          ]
          if (first.style || first.aspect || first.negativePreset) {
            lines.push(
              [
                first.style ? `Style: ${first.style}` : "",
                first.negativePreset ? `Negative preset: ${first.negativePreset}` : "",
                first.aspect ? `Aspect: ${first.aspect}` : "",
              ]
                .filter(Boolean)
                .join(" | "),
            )
          }
          if (frameSet) lines.push(`Frame set: ${frameSet}`)
          if (results.length === 1) {
            lines.push(`Saved to: ${first.path}`)
          } else {
            lines.push("Saved to:")
            for (const result of results) {
              lines.push(
                `  ${result.path}${result.frameLabel ? ` [${result.frameLabel}]` : result.batchIndex ? ` (${result.batchIndex}/${result.batchCount})` : ""}`,
              )
            }
          }
          for (const warning of first.warnings ?? []) lines.push(`Warning: ${warning}`)
          return imageResult(lines.join("\n"), results.map((result) => result.path))
        },
      })

      editor.add({
        name: "comfy_show",
        description:
          "Show an existing local image inline in the chat (returns the image file content for the interface; no model/server). Use this whenever the user asks to view/show/display an image: pass the PNG path, a bare filename resolved in the session dir/output dir/art/comfy, or \"last\". Never claim you cannot display images, open it in a browser tab, or only print its path — call comfy_show and the image appears in chat. Locate unknown files with comfy_list({ query }) or glob first.",
        input: {
          type: "object",
          properties: {
            file: {
              type: "string",
              description:
                "Image PNG path or .png.json sidecar (absolute or relative to the session dir), bare filename (resolved in the session dir, resolved output dir, and art/comfy), or \"last\".",
            },
          },
          required: ["file"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw) => {
          const input = raw as Record<string, unknown>
          const file = String(input.file ?? "").trim()
          if (!file) throw new Error("Pass the image filename or path to show.")
          const path = resolveImageSource(sessionDir, file, "image")
          return imageResult(`Showing image inline: ${path}`, [path])
        },
      })

      editor.add({
        name: "comfy_status",
        description:
          "Report the local ComfyUI setup: whether the server is running, the live queue depth, idle-shutdown timer, where it lives, which image models, upscalers, LoRAs, ControlNets and prompt upsamplers are installed, configured style packs, the subject-tile route mode, and where images are saved.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: true },
        execute: async () => {
          const running = await isRunning(cfg)
          if (running) await refreshModelCatalog(cfg)
          else clearModelCatalog(cfg)
          const info = describeConfig(cfg, sessionDir)
          const queue = running ? await getQueueSummary(cfg) : null
          return {
            content: JSON.stringify({ ...info, running, queue }, null, 2),
          }
        },
      })

      editor.add({
        name: "comfy_start_server",
        description:
          "Start the local ComfyUI server and wait until it is ready, WITHOUT generating any image or loading a model. Use this whenever the user asks to start/boot/warm up the server (or comfy_status shows it is not running); never call comfy_generate with a throwaway test prompt just to start it. Safe if already running (wasRunning: true); returns baseUrl/home/logFile and confirms /system_stats responds. Model VRAM is only used when the first actual render runs.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: true },
        execute: async (_raw, context) => {
          const result = await startComfyServer(cfg, (status) => context.progress({ status }))
          await refreshModelCatalog(cfg)
          return { content: JSON.stringify(result, null, 2) }
        },
      })

      editor.add({
        name: "comfy_mask",
        description:
          "Create or update a white-on-black mask PNG locally with PIL (no model or server) from boxes, ellipses and polygons, with optional base mask, union mask files, subtract shapes, invert, grow and feather. This tool does NOT detect or look at objects in the image; it only draws coordinates you supply. A mask-only request is a standalone step: after returning, show the overlay/bounds and wait for user confirmation — never chain into comfy_edit/comfy_remove unless the user explicitly asked to apply that edit. Coordinates: origin (0,0) is top-left; x increases right and y increases DOWN. Shapes use top-left x,y plus width,height (convert corners x1,y1 to x2,y2 with width=x2-x1, height=y2-y1; never pass an edge as width/height). Four numbers in 'from A, B, C, D' / 'from 100, 225, 550, 375' are absolute corners left, top, right, bottom: x=A, y=B, width=C-A, height=D-B unless the user explicitly says width/height. Move a mask down N px by adding N to y, up by subtracting N from y; right adds to x, left subtracts from x — keep width/height unchanged. Stay inside the image bounds and report the resulting pixel bounds after each change. Use ONLY for exact known pixel coordinates or refining an existing mask (via base). If you want to mask an object by description (e.g. 'beach ball'), do NOT guess coordinates — use comfy_segment instead (or pass target to comfy_remove). If you are unsure of pixel positions, pass grid: true (and optional grid_spacing, default 100) to write a coordinate grid preview <source-stem>_grid.png with labeled x/y lines — or call with grid: true and no shapes/base/union to create only the grid preview. Use `union` to combine existing mask PNGs (e.g. separate object and shadow masks) into one pure-white union — no Python script needed. Writes the mask and a red translucent overlay preview; defaults to <source-stem>_mask.png.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Source render the mask applies to; sets mask width/height. PNG path (or .png.json sidecar), relative to session dir or resolved output dir, or \"last\" (an actual render, not a mask). Required — do not use file/images/source.",
            },
            base: {
              type: "string",
              description:
                "Optional existing mask PNG (same size as source) to start from; shapes then add/subtract on top.",
            },
            union: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: { type: "string" },
              description:
                "Optional array of existing mask PNG paths (same size as source) to OR/union into the result, e.g. [\"ball_mask.png\", \"shadow_mask.png\"]. Each mask is thresholded to pure white/black before union so grey pixels still fully remove; combine with base/shapes if needed. Use this to combine masks instead of writing Python/PIL scripts.",
            },
            shapes: {
              type: "array",
              description:
                "Shapes drawn in order (plural field name `shapes`; pass an array). White areas are replaced by edit/inpaint. Example: [{\"type\":\"ellipse\", \"x\":384, \"y\":192, \"width\":100, \"height\":70}].",
              items: {
                type: "object",
                properties: {
                  type: {
                    type: "string",
                    enum: ["box", "rectangle", "ellipse", "polygon"],
                    description: "box/rectangle = filled rectangle, ellipse = filled ellipse (x,y,width,height bounds), polygon = filled polygon from points.",
                  },
                  op: {
                    type: "string",
                    enum: ["add", "subtract"],
                    description: "add (default) paints white; subtract paints black to cut holes/regions out.",
                  },
                  x: { type: "number", description: "Left x in source pixels (box/rectangle/ellipse); increase x to move right, decrease to move left." },
                  y: { type: "number", description: "Top y in source pixels (box/rectangle/ellipse); increasing y moves DOWN, decreasing y moves UP." },
                  width: { type: "number", description: "Width in pixels (box/rectangle/ellipse), a span (x2 - x1) — not the right-edge coordinate." },
                  height: { type: "number", description: "Height in pixels (box/rectangle/ellipse), a span (y2 - y1) — not the bottom-edge coordinate." },
                  points: {
                    type: "array",
                    minItems: 3,
                    items: {
                      type: "array",
                      items: { type: "number" },
                      minItems: 2,
                      maxItems: 2,
                    },
                    description: "Polygon vertices as [x, y] pairs (at least 3).",
                  },
                },
                required: ["type"],
                additionalProperties: false,
              },
            },
            shape: {
              type: "array",
              description:
                "Alias for shapes: pass the same array of shape objects here if using singular `shape`; canonical field is `shapes`. Example: [{type:'ellipse', x:384, y:192, width:100, height:70}].",
              items: {
                type: "object",
                properties: {
                  type: {
                    type: "string",
                    enum: ["box", "rectangle", "ellipse", "polygon"],
                    description: "box/rectangle = filled rectangle, ellipse = filled ellipse (x,y,width,height bounds), polygon = filled polygon from points.",
                  },
                  op: {
                    type: "string",
                    enum: ["add", "subtract"],
                    description: "add (default) paints white; subtract paints black to cut holes/regions out.",
                  },
                  x: { type: "number", description: "Left x in source pixels (box/rectangle/ellipse); increase x to move right, decrease to move left." },
                  y: { type: "number", description: "Top y in source pixels (box/rectangle/ellipse); increasing y moves DOWN, decreasing y moves UP." },
                  width: { type: "number", description: "Width in pixels (box/rectangle/ellipse), a span (x2 - x1) — not the right-edge coordinate." },
                  height: { type: "number", description: "Height in pixels (box/rectangle/ellipse), a span (y2 - y1) — not the bottom-edge coordinate." },
                  points: {
                    type: "array",
                    minItems: 3,
                    items: {
                      type: "array",
                      items: { type: "number" },
                      minItems: 2,
                      maxItems: 2,
                    },
                    description: "Polygon vertices as [x, y] pairs (at least 3).",
                  },
                },
                required: ["type"],
                additionalProperties: false,
              },
            },
            invert: {
              type: "boolean",
              description: "Invert the final mask (black editable area instead of white). Default false.",
            },
            grow: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Expand the mask outward by this many pixels (dilation). Default 0.",
            },
            feather: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Gaussian-blur the mask edge by this many pixels for softer blending. Default 0.",
            },
            overlay: {
              type: "boolean",
              description: "Also save a red translucent preview <mask>-overlay.png. Default true.",
            },
            grid: {
              type: "boolean",
              description:
                "Also write a coordinate-grid preview <source-stem>_grid.png with labeled x/y pixel lines (great for choosing box/ellipse coordinates when refining). If grid is true and no shapes/base/union are supplied, only the grid preview is created. Default false.",
            },
            grid_spacing: {
              type: "integer",
              minimum: 10,
              maximum: 1000,
              description: "Grid spacing in source pixels when grid is true. Default 100 (minor lines at half spacing when possible).",
            },
            path: {
              type: "string",
              description:
                "Output mask PNG path, absolute or session-relative. Defaults to <source-dir>/<source-stem>_mask.png (overwrites any existing sibling mask; pass path for alternate masks). Omit to keep the mask beside the project source; only use /tmp/opencode/... for scratch work the user asked for.",
            },
          },
          required: ["from"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_mask")
          const rawShapes = input.shapes ?? input.shape
          const shapes =
            rawShapes === undefined
              ? undefined
              : Array.isArray(rawShapes)
                ? (rawShapes as MaskShape[])
                : [rawShapes as MaskShape]
          const rawUnion = input.union ?? input.unions
          const union =
            rawUnion === undefined
              ? undefined
              : Array.isArray(rawUnion)
                ? rawUnion.map((path) => String(path))
                : [String(rawUnion)]
          const wantsGrid = input.grid === true
          const gridSpacing = typeof input.grid_spacing === "number" ? input.grid_spacing : undefined
          const hasMaskInput = Boolean(shapes?.length || input.base || union?.length)
          if (wantsGrid && !hasMaskInput) {
            const grid = await createGrid(cfg, sessionDir, {
              from: String(input.from ?? ""),
              spacing: gridSpacing,
            })
            recordImageAction(context as { sessionID?: string }, "comfy_mask")
            const seconds = (grid.durationMs / 1000).toFixed(2)
            return imageResult(
              [
                `Created coordinate grid preview ${grid.width}x${grid.height} at ${grid.path} (spacing ${grid.spacing}px, yellow lines = every ${grid.spacing}px, faint = half-spacing) in ${seconds}s.`,
                "Read x labels across the top and y labels down the left, then call comfy_mask with shapes (e.g. shapes: [{type:'box', x:.., y:.., width:.., height:..}] or ellipse).",
                `Source: ${grid.from}`,
              ].join("\n"),
              [grid.path],
            )
          }
          const result = await createMask(cfg, sessionDir, {
            from: String(input.from ?? ""),
            base: input.base ? String(input.base) : undefined,
            union,
            shapes,
            invert: input.invert === true,
            grow: typeof input.grow === "number" ? input.grow : undefined,
            feather: typeof input.feather === "number" ? input.feather : undefined,
            overlay: input.overlay === false ? false : true,
            path: input.path ? String(input.path) : undefined,
          })
          const grid = wantsGrid
            ? await createGrid(cfg, sessionDir, {
                from: String(input.from ?? ""),
                spacing: gridSpacing,
              })
            : undefined
          recordImageAction(context as { sessionID?: string }, "comfy_mask")
          const seconds = (result.durationMs / 1000).toFixed(2)
          const lines = [
            `Created mask ${result.width}x${result.height} at ${result.path} (${result.maskPixels} white px, ${result.shapes} shape(s), invert ${result.invert}, grow ${result.grow}, feather ${result.feather}) in ${seconds}s.`,
          ]
          if (result.bounds) {
            const b = result.bounds
            lines.push(
              `Mask bounds: x=${b.x}..${b.x + b.width - 1}, y=${b.y}..${b.y + b.height - 1} (${b.width}x${b.height} px, clipped to ${result.width}x${result.height}; increasing y moves DOWN).`,
            )
          }
          for (const warning of result.warnings ?? []) {
            lines.push(`Warning: ${warning}`)
          }
          if (result.overlay) {
            lines.push(`Overlay preview: ${result.overlay} (red = masked/replaced area).`)
          }
          if (grid) {
            lines.push(`Coordinate grid preview: ${grid.path} (spacing ${grid.spacing}px; x labels top, y labels left).`)
          }
          lines.push(`Source: ${result.from}`)
          const paths = [
            ...(result.overlay ? [result.overlay] : []),
            result.path,
            ...(grid ? [grid.path] : []),
          ]
          return imageResult(lines.join("\n"), paths)
        },
      })

      editor.add({
        name: "comfy_segment",
        description:
          "PREFERRED way to create a mask for an object described in text or a rough region: segment automatically with ComfyUI's native SAM3.1 using a text prompt (e.g. 'beach ball'), bbox hint, or point prompts. Returns a white-on-black mask PNG + red overlay preview, reports white-pixel count and percentage of image, and warns when a mask covers >85% of the image (likely background/full-canvas — for subject tiles do NOT invert or hand-draw polygons; re-run comfy_segment with a clearer prompt/bbox/positive points, or refine only with comfy_mask base). Ready for comfy_remove/comfy_edit; refine missing bits with comfy_mask base. Pass engine: 'grounding-sam2' as a fallback when SAM3 struggles (e.g. cast shadows or multi-part prompts): GroundingDINO grounds text to boxes and SAM2 turns boxes into masks using Hugging Face transformers in the ComfyUI venv (requires a text prompt; no ComfyUI server needed; first run may download weights). No custom nodes or extra Python libraries; default SAM3 uses sam3.1_multiplex_fp16.safetensors in models/checkpoints.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Source render: PNG path (or .png.json sidecar), relative to session dir or resolved output dir, or \"last\" (an actual render).",
            },
            engine: {
              type: "string",
              enum: ["sam3", "grounding-sam2"],
              description:
                "Segmentation backend. Default 'sam3' = native SAM3.1 (supports text/bbox/point prompts). 'grounding-sam2' = fallback using GroundingDINO (text phrases -> boxes) + SAM2 (boxes -> masks); requires a text prompt, supports periods to separate phrases like 'beach ball. cast shadow.'",
            },
            prompt: {
              type: "string",
              description:
                "Text description of the object/region to segment, e.g. \"beach ball\". Required for engine 'grounding-sam2'; for SAM3 provide at least one of prompt, bbox/bboxes, or positive_points.",
            },
            bbox: {
              type: "object",
              properties: {
                x: { type: "integer", minimum: 0 },
                y: { type: "integer", minimum: 0 },
                width: { type: "integer", minimum: 1 },
                height: { type: "integer", minimum: 1 },
              },
              required: ["x", "y", "width", "height"],
              additionalProperties: false,
              description:
                "Single bounding-box hint in source pixels. With a prompt it restricts detection; without a prompt it segments the object inside the box. Mutually exclusive with bboxes.",
            },
            bboxes: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: {
                type: "object",
                properties: {
                  x: { type: "integer", minimum: 0 },
                  y: { type: "integer", minimum: 0 },
                  width: { type: "integer", minimum: 1 },
                  height: { type: "integer", minimum: 1 },
                },
                required: ["x", "y", "width", "height"],
                additionalProperties: false,
              },
              description:
                "Multiple bounding-box hints in source pixels; without a prompt each box is segmented (union unless individual_masks). Mutually exclusive with bbox.",
            },
            positive_points: {
              type: "array",
              maxItems: 32,
              items: {
                type: "object",
                properties: {
                  x: { type: "number" },
                  y: { type: "number" },
                },
                required: ["x", "y"],
                additionalProperties: false,
              },
              description: "Positive point prompts in source pixels ({x, y}) to include in the mask.",
            },
            negative_points: {
              type: "array",
              maxItems: 32,
              items: {
                type: "object",
                properties: {
                  x: { type: "number" },
                  y: { type: "number" },
                },
                required: ["x", "y"],
                additionalProperties: false,
              },
              description: "Negative point prompts in source pixels ({x, y}) to exclude from the mask.",
            },
            threshold: {
              type: "number",
              minimum: 0,
              maximum: 1,
              description:
                "Detection confidence threshold for text prompts (0–1). Default 0.5 for SAM3, 0.3 for grounding-sam2.",
            },
            refine_iterations: {
              type: "integer",
              minimum: 0,
              maximum: 5,
              description:
                "SAM3 decoder refinement passes; 0 uses raw detector masks. Default 2. Ignored by grounding-sam2.",
            },
            individual_masks: {
              type: "boolean",
              description:
                "Output one mask per detected object/box instead of a single union mask (files get -01, -02… suffixes). Default false.",
            },
            path: {
              type: "string",
              description:
                "Output mask PNG path (absolute or session-relative); defaults to <source-dir>/<source-stem>_mask.png (overwrites existing sibling mask; pass path for alternate masks). Multiple individual masks get -01/-02 suffixes.",
            },
            overlay: {
              type: "boolean",
              description: "Also save a red translucent preview <mask>-overlay.png. Default true.",
            },
            auto_start: {
              type: "boolean",
              description:
                "Start the ComfyUI server if it is not running. Default true. Ignored by grounding-sam2 (runs locally via ComfyUI venv Python).",
            },
          },
          required: ["from"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_segment")
          const bboxRaw = input.bbox as Record<string, unknown> | undefined
          const result = await segment(
            cfg,
            sessionDir,
            {
              from: String(input.from ?? ""),
              engine: input.engine ? String(input.engine) : undefined,
              prompt: input.prompt ? String(input.prompt) : undefined,
              bbox: bboxRaw
                ? {
                    x: Number(bboxRaw.x),
                    y: Number(bboxRaw.y),
                    width: Number(bboxRaw.width),
                    height: Number(bboxRaw.height),
                  }
                : undefined,
              bboxes: Array.isArray(input.bboxes)
                ? (input.bboxes as Array<Record<string, unknown>>).map((box) => ({
                    x: Number(box.x),
                    y: Number(box.y),
                    width: Number(box.width),
                    height: Number(box.height),
                  }))
                : undefined,
              positivePoints: Array.isArray(input.positive_points)
                ? (input.positive_points as SegmentPoint[])
                : undefined,
              negativePoints: Array.isArray(input.negative_points)
                ? (input.negative_points as SegmentPoint[])
                : undefined,
              threshold: typeof input.threshold === "number" ? input.threshold : undefined,
              refineIterations:
                typeof input.refine_iterations === "number" ? input.refine_iterations : undefined,
              individualMasks: input.individual_masks === true,
              path: input.path ? String(input.path) : undefined,
              overlay: input.overlay === false ? false : true,
              autoStart: input.auto_start === false ? false : true,
              signal: context.signal,
            },
            (status) => context.progress({ status }),
          )
          recordImageAction(context as { sessionID?: string }, "comfy_segment")
          const seconds = (result.durationMs / 1000).toFixed(1)
          const first = result.masks[0]
          const grounding = result.engine === "grounding-sam2"
          const lines = grounding
            ? [
                `Segmented ${first.width}x${first.height} with GroundingDINO + SAM2 (${result.modelFile}) in ${seconds}s.`,
                `${result.prompt ? `Prompt: "${result.prompt}" | ` : ""}Threshold: ${result.threshold} | Boxes: ${result.detections?.length ?? 0} | Masks: ${result.masks.length}`,
              ]
            : [
                `Segmented ${first.width}x${first.height} with SAM3.1 (${basename(result.modelFile)}) in ${seconds}s.`,
                `${result.prompt ? `Prompt: "${result.prompt}" | ` : ""}Threshold: ${result.threshold} | Refine: ${result.refineIterations} | Masks: ${result.masks.length} | Prompt id: ${result.promptId}`,
              ]
          if (grounding && result.detections?.length) {
            const dets = result.detections
              .slice(0, 8)
              .map(
                (d) =>
                  `"${d.label}" ${d.score.toFixed(2)} @ ${d.box.width}x${d.box.height}+${d.box.x},${d.box.y}`,
              )
              .join("; ")
            lines.push(`Detections: ${dets}${result.detections.length > 8 ? "; ..." : ""}`)
          }
          const maskPercent = (mask: { width: number; height: number; maskPixels: number }) =>
            (mask.maskPixels / Math.max(1, mask.width * mask.height)) * 100
          if (result.masks.length === 1) {
            const mask = result.masks[0]
            lines.push(
              `Mask: ${mask.path} (${mask.maskPixels} white px, ${maskPercent(mask).toFixed(1)}% of image)${mask.overlay ? ` | Overlay: ${mask.overlay}` : ""}`,
            )
          } else {
            lines.push("Masks:")
            for (const mask of result.masks) {
              lines.push(
                `  ${mask.path} (${mask.maskPixels} white px, ${maskPercent(mask).toFixed(1)}% of image)${mask.overlay ? ` | Overlay: ${mask.overlay}` : ""}`,
              )
            }
          }
          if (result.masks.every((mask) => mask.maskPixels === 0)) {
            lines.push(
              "Warning: the mask is empty. Try a lower threshold, a more specific prompt, or a bbox/point hint.",
            )
          }
          for (const mask of result.masks) {
            const pct = maskPercent(mask)
            if (pct > 85) {
              lines.push(
                `Warning: ${basename(mask.path)} covers ${pct.toFixed(1)}% of the image — likely background or a full-canvas selection rather than the subject. Do NOT invert it or hand-draw polygon masks; re-run comfy_segment with a clearer prompt/bbox/positive_points, or refine only with comfy_mask base.`,
              )
            }
          }
          lines.push(`Source: ${result.from}`)
          const paths = result.masks.flatMap((mask) =>
            mask.overlay ? [mask.overlay, mask.path] : [mask.path],
          )
          return imageResult(lines.join("\n"), paths)
        },
      })

      editor.add({
        name: "comfy_list",
        description:
          "List recent local renders, newest first, with the prompt, seed, model, size and steps recovered from their metadata. Optional query filters case-insensitively by filename, prompt, model, seed or kind across the resolved output directory and <session>/art/comfy — use this to find/check an image by name or prompt before claiming it is missing or moved. Use it also to find an earlier image before reusing its seed with seed_from.",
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
                "Directory to scan. Defaults to the resolved output directory (or both it and <session>/art/comfy when query is set); pass an absolute path to restrict to one directory.",
            },
            query: {
              type: "string",
              description:
                "Optional case-insensitive substring match against filename, full path, prompt, negative prompt, model, seed or kind. Example: query: 'turtle' or query: '193316'. Use this to locate an image when the user refers to it by name or description; returns absolute paths.",
            },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw) => {
          const input = raw as Record<string, unknown>
          const query = input.query ? String(input.query).trim() : undefined
          const outputDir = resolveOutputConfig(sessionDir).dir
          const dirs = input.dir
            ? [resolve(sessionDir, String(input.dir))]
            : query
              ? Array.from(new Set([outputDir, resolve(sessionDir, "art", "comfy")]))
              : [outputDir]
          const requested = typeof input.limit === "number" ? input.limit : 10
          const limit = Math.min(Math.max(Math.round(requested), 1), 50)
          const renders =
            dirs.length === 1
              ? listRenders(dirs[0], limit, 0, query)
              : Array.from(
                  new Map(
                    dirs
                      .flatMap((dir) => listRenders(dir, limit, 0, query))
                      .map((render) => [render.path, render]),
                  ).values(),
                )
                  .sort((a, b) => b.mtimeMs - a.mtimeMs)
                  .slice(0, limit)
          const where = dirs.join(", ")

          if (renders.length === 0) {
            return {
              content: query
                ? `No renders matching "${query}" in ${where}. Try a shorter filename/prompt fragment or pass dir.`
                : `No renders found in ${where}.`,
            }
          }

          const lines = [
            query
              ? `${renders.length} render(s) matching "${query}" in ${where}`
              : `${renders.length} render(s) in ${where}`,
            "",
          ]
          for (const render of renders) {
            const model = render.model ?? "unknown model"
            const size = `${render.width ?? "?"}x${render.height ?? "?"}`
            const steps = `${render.steps ? `${render.steps} steps` : "? steps"}${render.style ? `, ${render.style}` : ""}${render.negativePreset ? `, ${render.negativePreset}` : ""}${render.reference?.length ? `, ${render.reference.length} ref` : ""}${render.lora?.length ? `, +${render.lora.length} lora` : ""}${render.control ? ", ctrl" : ""}${render.frameLabel ? `, [${render.frameLabel}]` : ""}`
            const detail =
              render.kind === "upscale"
                ? `UPSCALE ${render.upscale?.factor ?? "?"}x from ${render.upscale?.from ? basename(render.upscale.from) : "?"}`
                : render.kind === "remove"
                  ? `REMOVE ${render.edit?.strength ?? "?"} from ${render.edit?.from ? basename(render.edit.from) : "?"}${render.edit?.mask ? " (masked)" : ""}`
                  : render.kind === "edit"
                    ? `EDIT ${render.edit?.strength ?? "?"} from ${render.edit?.from ? basename(render.edit.from) : "?"}${render.edit?.mask ? " (masked)" : ""}`
                  : render.kind === "pixelate"
                    ? `PIXELATE ${render.pixelate?.size ?? "?"}px/${render.pixelate?.colors ?? "?"}c`
                    : render.kind === "posterize"
                      ? `POSTERIZE ${(render.posterize?.colors ?? 0) > 0 ? `${render.posterize?.colors}c` : `${render.posterize?.levels ?? "?"}l`}`
                      : render.kind === "crop"
                        ? `CROP ${render.crop?.outputWidth ?? render.width ?? "?"}x${render.crop?.outputHeight ?? render.height ?? "?"} from ${render.crop?.from ? basename(render.crop.from) : "?"}`
                        : render.kind === "composite"
                          ? `COMPOSITE ${render.composite?.layers?.length ?? "?"} layer(s) onto ${render.composite?.from ? basename(render.composite.from) : "?"}`
                          : steps
            lines.push(
              `seed ${render.seed ?? "?"} | ${model} | ${size} | ${detail} | ${new Date(render.mtimeMs).toISOString()}`,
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
            `Reuse a seed with comfy_generate({ prompt: "...", seed_from: "<path>" }) (or seed_from: "last"), replay one exactly with replay_from, or enlarge it with comfy_upscale.`,
          )
          return { content: lines.join("\n") }
        },
      })

      editor.add({
        name: "comfy_metadata",
        description:
          "Read the recorded metadata for a render: prompt, negative prompt, seed, model, size, steps, kind and edit/remove/mask details. Accepts a PNG or its .png.json sidecar, a bare filename (resolved in the session dir, the resolved output directory, and art/comfy), or \"last\" for the newest render. Use this instead of opening .png.json from the working directory.",
        input: {
          type: "object",
          properties: {
            file: {
              type: "string",
              description:
                "Render PNG or .png.json filename/path, relative to the session directory (bare names also resolve in the output directory / art/comfy), or \"last\".",
            },
          },
          required: ["file"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw) => {
          const input = raw as Record<string, unknown>
          const details = readRenderMetadata(sessionDir, String(input.file ?? ""))
          return {
            content: JSON.stringify(
              {
                path: details.path,
                ...(details.sidecarPath ? { sidecar: details.sidecarPath } : {}),
                metadata: details.sidecar ?? details.info,
              },
              null,
              2,
            ),
          }
        },
      })

      editor.add({
        name: "comfy_edit",
        description:
          "Edit an existing render with img2img: re-draw it at a chosen strength, optionally only inside a mask. This is the ONLY tool for 'add/replace a subject in the masked area' requests — never use comfy_generate or comfy_reference for masked additions (comfy_generate has no mask and redraws the whole image). Only call this when the user explicitly asked to edit/apply an edit or confirmed the mask; creating, moving, adjusting or previewing a mask authorizes comfy_mask only, and a hold like 'don't use comfy_edit yet' must be respected until the user releases it. Opt-in direct subject-tile mode (#44): if subjectTileMode is \"direct\" in project config/env or you pass prefer_subject_tile: true, a masked subject edit is refused before any model run with DIRECT_SUBJECT_TILE and the exact comfy_subject_tile call to make (use verified mask bounds, generate 3 standalone candidates, STOP and wait for user choice AND explicit insertion confirmation before comfy_insert_subject); pass prefer_subject_tile: false only for a deliberate non-subject masked edit under direct config. Default project mode is fallback (one masked edit attempt, then subject tiles on failure/correction). Stop after the requested edit and report unless more attempts were explicitly asked for; do not auto-retry or switch strength/model/seed on your own. A masked add/replace edit gets ONE attempt only: if the result lacks a clear recognizable subject OR the user corrects/rejects it in ANY way (too large or too small, spills outside the mask, floating in the air, wrong position/placement/style/object, doesn't fit, missing, blob/artifact, or any dissatisfaction), that is a FAILED masked edit — do NOT call comfy_edit again and do NOT call comfy_remove to clean it up (both are blocked for that correction). Switch immediately to comfy_subject_tile({ from: base, mask: verifiedMask, prompt: '<one centered subject + source style/medium words + simple background>', count: 3 }), present its 3 inline candidate previews, STOP, and wait for user choice AND explicit insertion confirmation before comfy_insert_subject({ from: base, tile: chosenPath, subject: '<short label>' }). Prompt, model and seed default to the source when omitted — e.g. omitting model uses the source's model (not flux3), and omitting prompt reuses the source prompt (which may describe the object you want to remove). Strength defaults to 0.35 for a polish/same-prompt edit, but a masked edit with a new prompt defaults to 0.9 (strong denoise) unless you pass an explicit strength (use 0.85–0.95 for adding/replacing/removing an object in a mask). To ADD or replace an object inside a mask, pass a new positive prompt describing the object + placement/lighting and a mask; pass an explicit model: 'flux3' or 'sdxl-inpaint' rather than relying on the source default. Always pass the mask path explicitly if you created it at a custom path, and verify the result line doesn't say 'Mask: none'. For illustrated/stylized sources, read comfy_metadata and repeat the source's concrete style/medium words in the new prompt; FLUX3 masked edits drift photorealistic when style is omitted, so add negative_prompt e.g. 'photorealistic, photograph, 3D render, realistic'. For object removal without FLUX3, prefer comfy_remove; to remove with FLUX3 you MUST pass model: 'flux3', a new positive prompt describing the clean background, steps 30, and one seed per call (no count/batch). Use a mask (PNG or mask_boxes) to restrict changes. For larger masked changes, model sdxl-inpaint uses the dedicated SDXL inpainting checkpoint and requires a mask. On SDXL, control_image adds a ControlNet guide. Omit path (or use a short slug) to save in the project output directory; pass path only when you intentionally want another location.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Source render: PNG path (or its .png.json), relative to the session directory, or \"last\". This is the source key (not file/images/source).",
            },
            prompt: {
              type: "string",
              description:
                "What the result should look like. IMPORTANT: if omitted, the source's recorded prompt is reused, which may still describe the object you want to remove. Always pass a new positive prompt for removal/restyle or for adding an object (e.g. 'a weathered piece of driftwood lying on the wet sand at the high waterline, natural wood grain, matching lighting and shadows, photorealistic'). For stylized/illustrated sources, include the source's concrete medium/style words (from comfy_metadata) — vague 'matching the existing style' is not enough; FLUX3 drifts photorealistic without them.",
            },
            slug: {
              type: "string",
              description:
                "Optional short filename slug; defaults to the source's slug (capped at slugMaxLength, default 40). Default files use <timestamp>-<slug>-edit.png.",
            },
            negative_prompt: {
              type: "string",
              description: "Defaults to the source's recorded negative prompt.",
            },
            model: {
              type: "string",
              enum: ["z-image-turbo", "sdxl", "sdxl-inpaint", "flux3", "flux2"],
              description:
                "Defaults to the source's model (NOT automatically flux3). Pass model: 'flux3' explicitly to edit with FLUX 3; sdxl-inpaint is the dedicated inpainting checkpoint and requires a mask.",
            },
            model_file: {
              type: "string",
              description:
                "Exact UNET/checkpoint file from comfy_status.modelDiscovery.loaders; overrides the model family's default file.",
            },
            strength: {
              type: "number",
              minimum: 0.05,
              maximum: 0.95,
              description:
                "Denoise strength. 0.15–0.3 = colour/light polish, 0.4–0.6 = meaningful restyle, 0.7+ = near redraw. Default 0.35 for polish/same-prompt edits, but 0.9 automatically when a mask and a new prompt are both supplied; pass 0.85–0.95 explicitly for adding/replacing/removing an object inside a mask, or a lower value for a subtle masked restyle.",
            },
            steps: {
              type: "integer",
              minimum: 1,
              maximum: 60,
              description: "Sampling steps. Defaults to the model's sweet spot.",
            },
            mask: {
              type: "string",
              description:
                "White-on-black PNG mask, same size as the source; white areas are re-drawn. Relative to the session directory. Omit to auto-detect <source>_mask.png next to the source or in art/masks/; pass \"none\" to ignore such a mask, or \"auto\" to require one. If you created a mask with comfy_mask at a custom path, pass that path explicitly and check the result line is not 'Mask: none'.",
            },
            mask_box: {
              type: "object",
              properties: {
                x: { type: "integer", minimum: 0, description: "Left edge; increase to move right." },
                y: { type: "integer", minimum: 0, description: "Top edge; increasing y moves DOWN, decreasing moves UP." },
                width: { type: "integer", minimum: 1, description: "Width span (x2 - x1), not the right edge." },
                height: { type: "integer", minimum: 1, description: "Height span (y2 - y1), not the bottom edge." },
              },
              required: ["x", "y", "width", "height"],
              additionalProperties: false,
              description:
                "Rectangular mask in source pixels, e.g. around one object. Convert corners x1,y1 to x2,y2 into x=x1, y=y1, width=x2-x1, height=y2-y1. Mutually exclusive with mask.",
            },
            mask_boxes: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: {
                type: "object",
                properties: {
                  x: { type: "integer", minimum: 0 },
                  y: { type: "integer", minimum: 0 },
                  width: { type: "integer", minimum: 1 },
                  height: { type: "integer", minimum: 1 },
                },
                required: ["x", "y", "width", "height"],
                additionalProperties: false,
              },
              description:
                "Multiple rectangular mask regions in source pixels (union), e.g. several thin artifacts or objects. Mutually exclusive with mask and mask_box.",
            },
            mask_invert: {
              type: "boolean",
              description: "Treat black as the editable area instead of white.",
            },
            mask_grow: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Expand the mask by this many pixels (useful to cover fringes). Default 0.",
            },
            mask_feather: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description:
                "Soften the mask edge by this many pixels to hide the seam. Defaults to 12 for mask_box, 0 for a mask PNG.",
            },
            prefer_subject_tile: {
              type: "boolean",
              description:
                "Opt-in direct subject-tile route (#44). true = skip this masked comfy_edit and return DIRECT_SUBJECT_TILE guidance to call comfy_subject_tile directly. false = force a deliberate masked edit even when project config subjectTileMode is \"direct\". Omit to use project/env config (default fallback).",
            },
            style: {
              type: "string",
              description:
                "Optional style preset applied to the edit prompt (built-in or project-defined; comfy_status lists the active catalog).",
            },
            negative_preset: {
              type: "string",
              enum: Object.keys(NEGATIVE_PRESETS),
              description:
                "Optional negative preset merged with the edit's negative prompt; `clean-textures` reduces dithering on flat surfaces (SDXL/FLUX3 only).",
            },
            lora: {
              type: "array",
              maxItems: 4,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  strength: { type: "number" },
                  strength_clip: { type: "number" },
                },
                required: ["name"],
                additionalProperties: false,
              },
              description: "LoRA chain for the edit (SDXL, FLUX2/FLUX3, Z-Image; match the LoRA to the model family).",
            },
            control_image: {
              type: "string",
              description:
                "ControlNet guide image (SDXL edits): a line drawing, sketch or edge map, scaled to the source size. Relative to the session directory. Locks structure; combine with a mask to restrict where the edit applies.",
            },
            control_strength: {
              type: "number",
              minimum: 0,
              maximum: 2,
              description: "ControlNet strength. Default 1.",
            },
            control_model: {
              type: "string",
              description:
                "Exact ControlNet file in models/controlnet. Defaults to a scribble/lineart/canny model.",
            },
            sampler: { type: "string", description: "Sampler override." },
            scheduler: { type: "string", description: "Scheduler override (Z-Image/SDXL)." },
            cfg: { type: "number", minimum: 0, maximum: 30, description: "CFG override." },
            shift: { type: "number", minimum: 0, maximum: 10, description: "AuraFlow shift override (Z-Image)." },
            seed: {
              type: "integer",
              description:
                "Defaults to the source's seed, so the same edit is reproducible. comfy_edit produces ONE image per call (no count/batch); call once per seed for variations.",
            },
            seed_from: {
              type: "string",
              description: "Reuse the seed of another render, or \"last\". Ignored when seed is set.",
            },
            path: {
              type: "string",
              description:
                "Where to save the edited PNG. Defaults to the resolved output directory as <YYYYMMDD-HHMMSS-mmm>-<slug>-edit.png.",
            },
            auto_start: {
              type: "boolean",
              description: "Start the ComfyUI server if it is not running. Default true.",
            },
          },
          required: ["from"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          const editState = stateFor((context as { sessionID?: string }).sessionID)
          if (editState?.forcedFallback) throw new Error(forcedFallbackError(editState.forcedFallback))
          guardImageTool(context as { sessionID?: string }, "comfy_edit")
          const box = input.mask_box as Record<string, unknown> | undefined
          const maskBoxes = parseMaskBoxes(input.mask_boxes)
          let result: Awaited<ReturnType<typeof edit>>
          try {
            result = await edit(
              cfg,
              sessionDir,
              {
                from: String(input.from ?? ""),
                prompt: input.prompt ? String(input.prompt) : undefined,
                negativePrompt: input.negative_prompt ? String(input.negative_prompt) : undefined,
                slug: input.slug ? String(input.slug) : undefined,
                model: input.model ? String(input.model) : undefined,
                modelFile: input.model_file ? String(input.model_file) : undefined,
                strength: typeof input.strength === "number" ? input.strength : undefined,
                steps: typeof input.steps === "number" ? input.steps : undefined,
                mask: input.mask ? String(input.mask) : undefined,
                maskBox: box
                  ? {
                      x: Number(box.x),
                      y: Number(box.y),
                      width: Number(box.width),
                      height: Number(box.height),
                    }
                  : undefined,
                maskBoxes,
                maskInvert: input.mask_invert === true,
                maskGrow: typeof input.mask_grow === "number" ? input.mask_grow : undefined,
                maskFeather:
                  typeof input.mask_feather === "number" ? input.mask_feather : undefined,
                preferSubjectTile:
                  typeof input.prefer_subject_tile === "boolean"
                    ? input.prefer_subject_tile
                    : undefined,
                style: input.style ? String(input.style) : undefined,
                negativePreset: input.negative_preset ? String(input.negative_preset) : undefined,
                loras: parseLoras(input.lora),
                controlImage: input.control_image ? String(input.control_image) : undefined,
                controlStrength:
                  typeof input.control_strength === "number" ? input.control_strength : undefined,
                controlModel: input.control_model ? String(input.control_model) : undefined,
                sampler: input.sampler ? String(input.sampler) : undefined,
                scheduler: input.scheduler ? String(input.scheduler) : undefined,
                cfg: typeof input.cfg === "number" ? input.cfg : undefined,
                shift: typeof input.shift === "number" ? input.shift : undefined,
                seed: typeof input.seed === "number" ? input.seed : undefined,
                seedFrom: input.seed_from ? String(input.seed_from) : undefined,
                path: input.path ? String(input.path) : undefined,
                autoStart: input.auto_start === false ? false : true,
                signal: context.signal,
              },
              (status) => context.progress({ status }),
            )
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.startsWith("DIRECT_SUBJECT_TILE:") &&
              editState
            ) {
              editState.directSubjectTileRedirect = true
            }
            throw error
          }

          recordImageAction(context as { sessionID?: string }, "comfy_edit")
          const editMaskPath = result.mask?.kind === "file" ? result.mask.path : undefined
          if (editState) {
            if (result.masked) {
              editState.lastMutation = {
                kind: "edit",
                at: Date.now(),
                maskedEdit: {
                  source: result.from,
                  resultPath: result.path,
                  ...(editMaskPath ? { maskPath: editMaskPath } : {}),
                  userText: editState.observedUserText ?? "",
                },
              }
              editState.forcedFallback = undefined
            } else {
              editState.lastMutation = { kind: "edit", at: Date.now() }
              editState.forcedFallback = undefined
            }
          }
          const seconds = (result.durationMs / 1000).toFixed(1)
          const seedNote = result.seedFrom ? ` (reused from ${result.seedFrom})` : ""
          const lines = [
            `Edited ${result.width}x${result.height} with ${result.model} at strength ${result.strength} in ${seconds}s.`,
            `Seed: ${result.seed}${seedNote} | Steps: ${result.steps} | Prompt id: ${result.promptId}`,
          ]
          if (result.prompt) {
            const shown = result.prompt.length > 180 ? `${result.prompt.slice(0, 177)}...` : result.prompt
            lines.push(`Prompt: "${shown}"`)
          }
          if (result.style) lines.push(`Style: ${result.style}`)
          if (result.negativePreset) {
            lines.push(`Negative preset: ${result.negativePreset}`)
          }
          if (result.loras?.length) {
            lines.push(`LoRAs: ${result.loras.map((lora) => `${lora.name}@${lora.strength}`).join(", ")}`)
          }
          if (result.control) {
            lines.push(`ControlNet: ${result.control.model}@${result.control.strength}`)
          }
          const maskNote =
            result.mask?.kind === "file"
              ? `${result.mask.auto ? "auto " : ""}${result.mask.path}`
              : result.mask?.kind === "box"
                ? `box ${result.mask.width}x${result.mask.height} at ${result.mask.x},${result.mask.y}`
                : result.mask?.kind === "boxes"
                  ? `boxes ${result.mask.boxes.length} (${result.mask.boxes.map((b) => `${b.width}x${b.height}@${b.x},${b.y}`).join("; ")})`
                  : "none"
          lines.push(`Mask: ${maskNote} | From: ${result.from}`)
          lines.push(`Saved to: ${result.path}`)
          if (input.prompt && result.strength <= 0.35) {
            lines.push(
              "Warning: strength 0.35 is polish only. For adding or replacing content (especially inside a mask), call comfy_edit again with strength: 0.9 (0.85–0.95).",
            )
          }
          if (result.masked) {
            const fallbackMaskArg = editMaskPath ? `, mask: ${JSON.stringify(editMaskPath)}` : ""
            lines.push(
              `IMPORTANT: If the user says this masked edit is wrong in ANY way (too large/small, outside the mask, floating/misplaced, wrong style/position, missing, blob, or any correction), do NOT call comfy_edit again and do NOT call comfy_remove to clean it up — both are blocked. Switch immediately to the subject-tile fallback: call comfy_subject_tile({ from: ${JSON.stringify(result.from)}${fallbackMaskArg}, prompt: "<one centered subject + source style/medium words + simple background>", count: 3 }), present the 3 inline previews and STOP. Wait for the user to choose a candidate AND explicitly confirm insertion before comfy_insert_subject.`,
            )
          }
          return imageResult(lines.join("\n"), [result.path])
        },
      })

      editor.add({
        name: "comfy_remove",
        description:
          "Remove an object from an existing image without writing a prompt. Only call this when the user explicitly asked to remove/apply the removal or confirmed the mask; creating, moving, adjusting or previewing a mask authorizes comfy_mask only. Stop after the requested removal and report unless more candidates/attempts were explicitly asked for. Easiest: pass target: 'beach ball' — the tool auto-segments it with SAM3.1, also auto-unions a nearby cast-shadow pass ('<target> shadow'), writes/overwrites the sibling mask + overlay, and then removes it; no comfy_mask or manual coordinates needed. Alternatively pass a verified mask/mask_box/mask_boxes or rely on an existing sibling <stem>_mask.png. Defaults: count 3 candidate fills, model sdxl-inpaint, strength 0.95, mask_grow 12, mask_feather 4, built-in removal prompt/negatives. Pass model: 'flux3' for FLUX 3 masked removal with the same built-in prompt. Always required: a mask or target (target must name the object explicitly, e.g. 'beach ball' — generic 'object' is rejected). NEVER use comfy_remove to clean up/undo a failed or rejected masked comfy_edit result or a wrong subject-tile composite; if a masked edit result is corrected, switch immediately to comfy_subject_tile. Outputs labelled REMOVE.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Source render: PNG path (or its .png.json), relative to the session directory, or \"last\".",
            },
            target: {
              type: "string",
              description:
                "Text description of the object to remove (e.g. 'beach ball'). When set, comfy_remove automatically runs SAM3.1 segmentation to create the mask + overlay (also best-effort unions a nearby '<target> shadow' pass so cast shadows/contact edges don't ghost), then removes it. Mutually exclusive with explicit mask/mask_box/mask_boxes.",
            },
            model: {
              type: "string",
              enum: ["sdxl-inpaint", "flux3", "flux2", "sdxl", "z-image-turbo"],
              description:
                "Removal engine. Default sdxl-inpaint (prompt-free SDXL inpainting checkpoint). Use 'flux3' for FLUX 3 removal with the same built-in prompt/negatives; no extra prompt needed.",
            },
            mask: {
              type: "string",
              description:
                "White-on-black PNG mask, same size as the source; white areas are replaced with background. Relative to the session directory. Omit to auto-detect <source>_mask.png next to the source or in art/masks/; pass \"auto\" to require one.",
            },
            mask_box: {
              type: "object",
              properties: {
                x: { type: "integer", minimum: 0 },
                y: { type: "integer", minimum: 0 },
                width: { type: "integer", minimum: 1 },
                height: { type: "integer", minimum: 1 },
              },
              required: ["x", "y", "width", "height"],
              additionalProperties: false,
              description:
                "Rectangular mask in source pixels, e.g. around one object. Mutually exclusive with mask.",
            },
            mask_boxes: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              items: {
                type: "object",
                properties: {
                  x: { type: "integer", minimum: 0 },
                  y: { type: "integer", minimum: 0 },
                  width: { type: "integer", minimum: 1 },
                  height: { type: "integer", minimum: 1 },
                },
                required: ["x", "y", "width", "height"],
                additionalProperties: false,
              },
              description:
                "Multiple rectangular mask regions in source pixels (union), e.g. several thin artifacts or objects. Mutually exclusive with mask and mask_box.",
            },
            mask_invert: {
              type: "boolean",
              description: "Treat black as the removable area instead of white.",
            },
            mask_grow: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Expand the mask outward by this many pixels before feathering. Default 12 for removal (keeps feathering outside tight object/SAM3 masks, avoiding ghost fringes; pass 0 to disable).",
            },
            mask_feather: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description:
                "Soften the mask edge by this many pixels to hide the seam. Default 4 for removal (use larger values only for generous masks; tight masks + high feather can leave ghost edges).",
            },
            count: {
              type: "integer",
              minimum: 1,
              maximum: 4,
              description:
                "Candidate fills to generate with consecutive seeds (1–4). Default 3 so you can pick the cleanest result.",
            },
            prompt: {
              type: "string",
              description:
                "Optional override for the built-in background-continuation prompt. Usually omit for prompt-free removal.",
            },
            negative_prompt: {
              type: "string",
              description: "Optional override for the built-in removal negatives.",
            },
            slug: {
              type: "string",
              description:
                "Optional short filename slug; defaults to the source's slug (capped at slugMaxLength, default 40). Default files use <timestamp>-<slug>-remove.png (candidates get -01, -02, ...).",
            },
            strength: {
              type: "number",
              minimum: 0.05,
              maximum: 0.95,
              description: "Denoise strength for the masked fill. Default 0.95 for clean background replacement.",
            },
            steps: {
              type: "integer",
              minimum: 1,
              maximum: 60,
              description: "Sampling steps. Defaults to the model's sweet spot.",
            },
            seed: {
              type: "integer",
              description:
                "First candidate seed; additional candidates use seed+1, seed+2, etc. Defaults to the source's seed + 1 (or random).",
            },
            seed_from: {
              type: "string",
              description: "Reuse the seed of another render, or \"last\". Ignored when seed is set.",
            },
            path: {
              type: "string",
              description:
                "Where to save the removed PNG, or base path for candidates (suffixes -01, -02...). Defaults to the resolved output directory as <timestamp>-<slug>-remove.png.",
            },
            auto_start: {
              type: "boolean",
              description: "Start the ComfyUI server if it is not running. Default true.",
            },
          },
          required: ["from"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          const removeState = stateFor((context as { sessionID?: string }).sessionID)
          if (
            removeState?.forcedFallback &&
            !explicitRemovalRequestText(removeState.forcedFallback.userText)
          ) {
            throw new Error(forcedFallbackError(removeState.forcedFallback))
          }
          guardImageTool(context as { sessionID?: string }, "comfy_remove")
          const box = input.mask_box as Record<string, unknown> | undefined
          const maskBoxes = parseMaskBoxes(input.mask_boxes)
          const target = input.target ? String(input.target).trim() : undefined
          if (target && (input.mask || box || maskBoxes?.length)) {
            throw new Error("Pass either target or mask/mask_box/mask_boxes, not both.")
          }
          if (target && /^(?:object|thing|item|subject|something|element|area|region)$/i.test(target)) {
            throw new Error(
              `comfy_remove target "${target}" is too vague to segment. Name the object explicitly (e.g. "beach ball"), pass a verified mask/mask_box, or if you are trying to clean up a failed masked comfy_edit result, do NOT use comfy_remove — call comfy_subject_tile instead.`,
            )
          }
          let autoSegment:
            | {
                prompt: string
                mask: string
                overlay?: string
                maskPixels: number
                shadowIncluded: boolean
              }
            | undefined
          if (target) {
            const seg = await segment(
              cfg,
              sessionDir,
              {
                from: String(input.from ?? ""),
                prompt: target,
                overlay: true,
                autoStart: input.auto_start === false ? false : true,
                signal: context.signal,
              },
              (status) => context.progress({ status }),
            )
            const chosen = seg.masks[0]
            if (!chosen || chosen.maskPixels === 0) {
              throw new Error(
                `SAM3.1 segmentation produced an empty mask for target "${target}". Try a different target prompt or use comfy_segment with a bbox/point hint.`,
              )
            }
            let maskPath = chosen.path
            let overlayPath = chosen.overlay
            let maskPixels = chosen.maskPixels
            let shadowIncluded = false
            // Text prompts often return only the object, not its cast shadow/contact
            // edge; leftover shadows can make the inpaint invent dark artifacts.
            // Best-effort: segment "<target> shadow" and union it when it is small
            // and plausibly part of the same removal, then rewrite the same mask+overlay.
            if (!/\bshadow\b/i.test(target)) {
              const shadowPath = chosen.path.replace(/\.png$/i, "-shadow.tmp.png")
              try {
                const shadowSeg = await segment(cfg, sessionDir, {
                  from: seg.from,
                  prompt: `${target} shadow`,
                  overlay: false,
                  path: shadowPath,
                  autoStart: input.auto_start === false ? false : true,
                  signal: context.signal,
                })
                const shadowMask = shadowSeg.masks[0]
                if (
                  shadowMask &&
                  shadowMask.maskPixels >= 16 &&
                  shadowMask.maskPixels <= Math.max(64, chosen.maskPixels * 0.9)
                ) {
                  const merged = await createMask(cfg, sessionDir, {
                    from: seg.from,
                    base: chosen.path,
                    union: [shadowPath],
                    overlay: true,
                    path: chosen.path,
                  })
                  maskPath = merged.path
                  overlayPath = merged.overlay
                  maskPixels = merged.maskPixels
                  shadowIncluded = true
                }
              } catch (error) {
                if (context.signal?.aborted) throw error
                // Shadow refinement is best-effort; keep the primary object mask.
              } finally {
                try {
                  unlinkSync(shadowPath)
                } catch {
                  // Temp mask already removed.
                }
              }
            }
            autoSegment = {
              prompt: target,
              mask: maskPath,
              ...(overlayPath ? { overlay: overlayPath } : {}),
              maskPixels,
              shadowIncluded,
            }
          }
          const results = await remove(
            cfg,
            sessionDir,
            {
              from: String(input.from ?? ""),
              model: input.model ? String(input.model) : undefined,
              mask: autoSegment ? autoSegment.mask : input.mask ? String(input.mask) : undefined,
              maskBox: box
                ? {
                    x: Number(box.x),
                    y: Number(box.y),
                    width: Number(box.width),
                    height: Number(box.height),
                  }
                : undefined,
              maskBoxes,
              maskInvert: input.mask_invert === true,
              maskGrow: typeof input.mask_grow === "number" ? input.mask_grow : undefined,
              maskFeather:
                typeof input.mask_feather === "number" ? input.mask_feather : undefined,
              count: typeof input.count === "number" ? input.count : undefined,
              prompt: input.prompt ? String(input.prompt) : undefined,
              negativePrompt: input.negative_prompt ? String(input.negative_prompt) : undefined,
              slug: input.slug ? String(input.slug) : undefined,
              strength: typeof input.strength === "number" ? input.strength : undefined,
              steps: typeof input.steps === "number" ? input.steps : undefined,
              seed: typeof input.seed === "number" ? input.seed : undefined,
              seedFrom: input.seed_from ? String(input.seed_from) : undefined,
              path: input.path ? String(input.path) : undefined,
              autoStart: input.auto_start === false ? false : true,
              signal: context.signal,
            },
            (status) => context.progress({ status }),
          )

          recordMutation(context as { sessionID?: string }, "remove")
          recordImageAction(context as { sessionID?: string }, "comfy_remove")
          const first = results[0]
          const seconds = (results.reduce((sum, r) => sum + r.durationMs, 0) / 1000).toFixed(1)
          const head =
            results.length === 1
              ? `Removed object from ${first.width}x${first.height} with ${first.model} in ${seconds}s.`
              : `Removed object from ${first.width}x${first.height} with ${first.model} in ${seconds}s (${results.length} candidates).`
          const lines = [head]
          if (results.length === 1) {
            const seedNote = first.seedFrom ? ` (reused from ${first.seedFrom})` : ""
            lines.push(`Seed: ${first.seed}${seedNote} | Steps: ${first.steps} | Prompt id: ${first.promptId}`)
          } else {
            lines.push(`Steps: ${first.steps} | Seeds: ${results.map((r) => r.seed).join(", ")}`)
          }
          if (autoSegment) {
            lines.push(
              `Auto-segment: "${autoSegment.prompt}"${autoSegment.shadowIncluded ? " (+ shadow)" : ""} -> ${autoSegment.mask} (${autoSegment.maskPixels} white px)${autoSegment.overlay ? ` | Overlay: ${autoSegment.overlay}` : ""}`,
            )
          }
          const maskNote =
            first.mask?.kind === "file"
              ? `${first.mask.auto ? "auto " : ""}${first.mask.path}`
              : first.mask?.kind === "box"
                ? `box ${first.mask.width}x${first.mask.height} at ${first.mask.x},${first.mask.y}`
                : first.mask?.kind === "boxes"
                  ? `boxes ${first.mask.boxes.length} (${first.mask.boxes.map((b) => `${b.width}x${b.height}@${b.x},${b.y}`).join("; ")})`
                  : "none"
          lines.push(`Mask: ${maskNote} | From: ${first.from}`)
          if (results.length === 1) {
            lines.push(`Saved to: ${first.path}`)
          } else {
            lines.push("Saved to:")
            for (const result of results) {
              lines.push(`  ${result.path} (seed ${result.seed})`)
            }
          }
          const paths = results.map((result) => result.path)
          if (autoSegment?.overlay) paths.push(autoSegment.overlay)
          return imageResult(lines.join("\n"), paths)
        },
      })

      editor.add({
        name: "comfy_upscale",
        description:
          "Upscale an existing render with a local ESRGAN-family model. Composition is preserved because the prompt does not run again, so this is the way to turn a fast low-resolution concept into a production-resolution image. ComfyUI tiles inputs >512 px internally (512 px tiles, 32 px overlap, auto-downshift on OOM), so 4K–8K outputs work on a 24 GB card. Saved next to the source as <name>-<factor>x.png by default. Refuses pixelated files; use comfy_pixelate for those.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Source render: a PNG path (or its .png.json sidecar), relative to the session directory, or \"last\" for the newest render in the output directory.",
            },
            scale: {
              type: "integer",
              enum: [2, 4],
              description:
                "Preferred factor. Picks the matching upscale model when several are installed; the model itself sets the real factor. Default 4.",
            },
            model: {
              type: "string",
              description:
                "Exact file name in ComfyUI's models/upscale_models, e.g. RealESRGAN_x4plus.pth. Defaults to a RealESRGAN matching scale.",
            },
            path: {
              type: "string",
              description:
                "Where to save the upscaled PNG. Defaults to <source>-<factor>x.png next to the source.",
            },
            auto_start: {
              type: "boolean",
              description: "Start the ComfyUI server if it is not running. Default true.",
            },
          },
          required: ["from"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_upscale")
          const result = await upscale(
            cfg,
            sessionDir,
            {
              from: String(input.from ?? ""),
              scale: input.scale === 2 ? 2 : 4,
              model: input.model ? String(input.model) : undefined,
              path: input.path ? String(input.path) : undefined,
              autoStart: input.auto_start === false ? false : true,
            },
            (status) => context.progress({ status }),
          )
          recordImageAction(context as { sessionID?: string }, "comfy_upscale")

          const seconds = (result.durationMs / 1000).toFixed(1)
          const lines = [
            `Upscaled ${result.sourceWidth}x${result.sourceHeight} to ${result.width}x${result.height} (${result.factor}x) with ${result.upscaleModel} in ${seconds}s.`,
          ]
          if (result.tiled) {
            lines.push("Tiled: ComfyUI internal tile loop (512 px tiles, 32 px overlap, auto-downshift on OOM).")
          }
          lines.push(`Source: ${result.from}`)
                    lines.push(`Saved to: ${result.path}`)
          return imageResult(lines.join("\n"), [result.path])
        },
      })

      editor.add({
        name: "comfy_pixelate",
        description:
          "Turn a render into true pixel art: box-downscale to a logical grid, optionally quantize the palette, then nearest-neighbour upscale. Runs locally in the ComfyUI Python (PIL), with no model or server load. Use this after a pixel-style/LoRA render; generate pixel-style sources at 384–512 for cleaner pixels than 768+, and do not use comfy_upscale for pixel art. The grid is controlled by `size` (logical long side, 16–512, default 128 — this is NOT the output image width); `grid`, `grid_size` and `width` are accepted aliases for `size`. Valid sizes include 16, 32, 64, 128 and 256 — there is NO 128px minimum (16 gives a very blocky 16×9-style grid; 256 gives finer detail). Output dimensions are the logical grid × `scale` (default 8), not the source resolution: e.g. 1792×1024 with size 16 -> 16×9 logical -> 128×72 output; size 128 -> 128×73 -> 1024×584; size 256 -> 256×146 -> 2048×1168. Palette: `colors` (aliases `palette`/`palette_size`; `quantize: false` sets colors 0); dither: `dither` (alias `dithering`); output: `path` (aliases `output_path`/`outputPath`/`output`).",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Source render: PNG path (or its .png.json), relative to the session directory, or \"last\".",
            },
            size: {
              type: "integer",
              minimum: 16,
              maximum: 512,
              description:
                "Logical grid long side in pixels (the pixelation block size), NOT the output image width. 64/96/128 for sprites, 256 for softer/refined pixels; default 128.",
            },
            width: {
              type: "integer",
              minimum: 16,
              maximum: 512,
              description:
                "Alias for `size` (logical grid long side, not output width); useful when a caller naturally says width=256. Canonical `size` wins if both are set.",
            },
            grid: {
              type: "integer",
              minimum: 16,
              maximum: 512,
              description:
                "Alias for `size` (logical grid long side in pixels, 16–512; 16 is valid and gives a very blocky grid). Canonical `size` wins if both are set.",
            },
            grid_size: {
              type: "integer",
              minimum: 16,
              maximum: 512,
              description: "Alias for `size` (logical grid long side, 16–512). Canonical `size` wins if both are set.",
            },
            colors: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description:
                "Palette size after downscaling: 8, 16, 24, 32, 64, 128 or 256 (indexed-PNG max). 0 disables quantization. Default 24.",
            },
            palette: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Alias for `colors` (palette size, 0 disables quantization).",
            },
            palette_size: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Alias for `colors` (palette size, 0 disables quantization).",
            },
            scale: {
              type: "integer",
              minimum: 1,
              maximum: 16,
              description: "Nearest-neighbour output multiplier. Default 8.",
            },
            dither: {
              type: "boolean",
              description: "Floyd–Steinberg dithering during quantization. Default false.",
            },
            dithering: {
              type: "boolean",
              description: "Alias for `dither`.",
            },
            quantize: {
              type: "boolean",
              description:
                "Optional alias for palette quantization: false sets colors to 0 (no quantization); true leaves colors at its normal default unless colors is set.",
            },
            output_path: {
              type: "string",
              description: "Alias for `path` (output PNG).",
            },
            outputPath: {
              type: "string",
              description: "Alias for `path` (output PNG).",
            },
            output: {
              type: "string",
              description: "Alias for `path` (output PNG).",
            },
            path: {
              type: "string",
              description:
                "Output PNG. Defaults to <source>-pixel-<size>.png next to the source.",
            },
          },
          required: ["from"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_pixelate")
          const params = pixelateToolParams(input)
          const result = await pixelate(cfg, sessionDir, {
            from: String(input.from ?? ""),
            ...params,
          })
          recordImageAction(context as { sessionID?: string }, "comfy_pixelate")
          const seconds = (result.durationMs / 1000).toFixed(1)
          return imageResult(
            [
              `Pixelated ${result.width}x${result.height} from a ${result.logicalWidth}x${result.logicalHeight} grid (${result.size}px long side, ${result.colors || "no"} colours, ${result.scale}x nearest) in ${seconds}s.`,
              `Source: ${result.from}`,
              `Saved to: ${result.path}`,
            ].join("\n"),
            [result.path],
          )
        },
      })

      editor.add({
        name: "comfy_posterize",
        description:
          "Posterize a full-resolution render into flat colour bands: levels per channel or a palette, optional dithering and edge overlay. Keeps the frame and size; runs locally in PIL with no model/server. Use it for print/poster looks, flat comic colour or cleaned manga plates. Canonical options are `levels` (alias `levels_per_channel`), `colors` (aliases `palette`/`palette_size`), `dither` (alias `dithering`; palette mode only, ignored with per-channel levels) and `preserve_edges` (alias `edge_overlay`). Report the returned mode/flags plus any dithering warning so the user knows the actual levels/dither/edge state.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Source render: PNG path (or its .png.json), relative to the session directory, or \"last\".",
            },
            levels: {
              type: "integer",
              minimum: 2,
              maximum: 16,
              description: "Levels per RGB channel. Default 4; 3–6 is the poster range.",
            },
            levels_per_channel: {
              type: "integer",
              minimum: 2,
              maximum: 16,
              description: "Alias for `levels` (levels per RGB channel). Canonical `levels` wins if both are set.",
            },
            colors: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description:
                "Palette size; when > 0 it takes precedence over levels. Default 0 (use levels).",
            },
            palette: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Alias for `colors` (palette size; 0 uses levels).",
            },
            palette_size: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Alias for `colors` (palette size; 0 uses levels).",
            },
            dither: {
              type: "boolean",
              description:
                "Floyd–Steinberg dithering in palette mode only (requires colors > 0; ignored with per-channel levels). Default false.",
            },
            dithering: {
              type: "boolean",
              description: "Alias for `dither` (palette mode only).",
            },
            preserve_edges: {
              type: "boolean",
              description: "Overlay detected edges as black lines. Default false.",
            },
            edge_overlay: {
              type: "boolean",
              description: "Alias for `preserve_edges` (overlay detected edges as black lines).",
            },
            path: {
              type: "string",
              description:
                "Output PNG. Defaults to <source>-poster-<levels>l.png (or <colors>c.png).",
            },
          },
          required: ["from"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_posterize")
          const params = posterizeToolParams(input)
          const result = await posterize(cfg, sessionDir, {
            from: String(input.from ?? ""),
            ...params,
            path: input.path ? String(input.path) : undefined,
          })
          recordImageAction(context as { sessionID?: string }, "comfy_posterize")
          const seconds = (result.durationMs / 1000).toFixed(1)
          const mode = result.colors > 0 ? `${result.colors} colours` : `${result.levels} levels/channel`
          const posterLines = [
            `Posterized ${result.width}x${result.height} at ${mode}${result.dither ? ", dither" : ""}${result.preserveEdges ? ", edges" : ""} in ${seconds}s.`,
            `Source: ${result.from}`,
            `Saved to: ${result.path}`,
          ]
          for (const warning of result.warnings ?? []) posterLines.push(`Warning: ${warning}`)
          return imageResult(posterLines.join("\n"), [result.path])
        },
      })

      editor.add({
        name: "comfy_crop",
        description:
          "Local crop/scale helper for poster, flyer and print layouts: crop to an exact box or an aspect ratio anchored top/bottom/left/right, then optionally scale to an output width/height. Runs locally in PIL with no model or server load. Pair with a typography/spelling checklist: place copy in a real design tool where exact type matters; diffusion models do not produce editable vector logos.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Source render: PNG path (or its .png.json), relative to the session directory, or \"last\".",
            },
            box: {
              type: "object",
              properties: {
                x: { type: "integer", minimum: 0 },
                y: { type: "integer", minimum: 0 },
                width: { type: "integer", minimum: 1 },
                height: { type: "integer", minimum: 1 },
              },
              required: ["x", "y", "width", "height"],
              additionalProperties: false,
              description: "Exact crop rectangle in source pixels; mutually exclusive with aspect.",
            },
            aspect: {
              type: "string",
              description:
                "Crop ratio: an aspect preset (square, portrait, landscape, phone, wallpaper, wide, banner) or W:H such as 4:5 or 16:9.",
            },
            anchor: {
              type: "string",
              enum: [
                "center",
                "top",
                "bottom",
                "left",
                "right",
                "top-left",
                "top-right",
                "bottom-left",
                "bottom-right",
              ],
              description: "Which part of the source survives an aspect crop. Default center.",
            },
            width: {
              type: "integer",
              minimum: 1,
              maximum: 8192,
              description:
                "Optional output width. With no height, height preserves the crop aspect; with both, resize exactly.",
            },
            height: {
              type: "integer",
              minimum: 1,
              maximum: 8192,
              description: "Optional output height; same scaling rules as width.",
            },
            path: {
              type: "string",
              description:
                "Output PNG. Defaults to <source>-crop-<width>x<height>.png next to the source.",
            },
          },
          required: ["from"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_crop")
          const box = input.box && typeof input.box === "object" ? (input.box as Record<string, unknown>) : undefined
          const result = await crop(cfg, sessionDir, {
            from: String(input.from ?? ""),
            box: box
              ? {
                  x: Number(box.x),
                  y: Number(box.y),
                  width: Number(box.width),
                  height: Number(box.height),
                }
              : undefined,
            aspect: input.aspect ? String(input.aspect) : undefined,
            anchor: input.anchor ? (String(input.anchor) as CropAnchor) : undefined,
            width: typeof input.width === "number" ? input.width : undefined,
            height: typeof input.height === "number" ? input.height : undefined,
            path: input.path ? String(input.path) : undefined,
          })
          recordImageAction(context as { sessionID?: string }, "comfy_crop")
          const seconds = (result.durationMs / 1000).toFixed(1)
          return imageResult(
            [
              `Cropped ${result.sourceWidth}x${result.sourceHeight} to ${result.crop.width}x${result.crop.height} at ${result.crop.x},${result.crop.y}; saved ${result.width}x${result.height} in ${seconds}s.`,
              `Source: ${result.from}`,
              `Saved to: ${result.path}`,
            ].join("\n"),
            [result.path],
          )
        },
      })

      editor.add({
        name: "comfy_composite",
        description:
          "Composite one or more placed layer images onto a base image locally with PIL (no model or server). Each layer is placed into a destination box {x,y,width,height} in output-canvas pixels, optionally mirrored (flip: horizontal/vertical/both), rotated clockwise (`rotate` degrees), and fit with `fit`: stretch (default), cover (crop to fill) or contain (letterbox) plus `anchor` (center/top/bottom/left/right/combinations before scaling; then alpha-composited using its optional same-source-size white-on-black subject `mask` and/or canvas-sized destination `clip_mask` (white allows, black hides) with optional Gaussian `feather`. Optional top-level `width`/`height` set the final output canvas (one side preserves base aspect) and fit/anchor the base to it; otherwise base dimensions are preserved. `split: 'vertical'` (top/bottom) or `'horizontal'` (left/right) is a two-image split helper: `from` is the first image, `layers` must contain exactly one image for the second section, boxes are auto-computed, `split_ratio` sets the first section share (default 0.5), and split defaults to cover-fit. Optional `blend` is in PIXELS (not percent): e.g. `blend: 64` creates a 64px-tall crossfade band across a vertical split seam. If omitted in split mode it now defaults to auto (~15% of the split-perpendicular axis, clamped 16–96px and rounded to 8; a 1920×432 vertical split auto-blends 64px); pass `blend: 0` for a hard cut. Choose `blend_curve`: 'smooth' (default) or 'linear'. Anchor presets plus optional custom `anchor_x` / `anchor_y` (0–1 continuous positions), top-level or per layer, control which part survives cover-crop cropping or where contain content sits; they do not translate inside the box. Use flip: 'horizontal' to fix a subject facing the wrong way instead of regenerating; moving/resizing is a box change. To tweak an earlier composite, read its metadata (composite.from/layers/split) and re-run from the ORIGINAL base + layer images with new settings — do not composite over the flattened result. Never merge images with Python/PIL scripts. Derive box from verified mask bounds (x=100..549, y=235..414 -> x=100, y=235, width=450, height=180); clip_mask must match the output canvas size. Warns if a layer mask covers >90% of the layer image. Computes and reports tone statistics (mean luma/saturation/contrast) for the canvas and, in split mode, first/second sections, blend band and adjacent seam strips; warns when seam-strip luma/saturation/contrast differences exceed advisory thresholds so split_ratio/blend/anchor can be tuned. Writes kind 'composite' metadata (base, layers, boxes, masks, clip masks, fits/anchors, flips, rotations, feather, output size, split layout and tone diagnostics), labels it COMPOSITE in comfy_list, and refuses replay_from. Set preview: true for a dry run before committing: it writes a -preview.png composite preview plus per-input section previews (-preview-base.png, -preview-layer-N.png) showing exactly how each source is fitted/cropped into its box for the chosen split_ratio/fit/anchor/blend, returns them all inline, and does NOT write the final requested path. Returns the saved PNG path/content.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Base image: PNG path (or its .png.json), relative to the session directory, or \"last\". In split mode this is the first (top/left) image. With width/height it is fit onto the output canvas using fit/anchor.",
            },
            width: {
              type: "integer",
              minimum: 1,
              maximum: 8192,
              description:
                "Optional final output width in pixels. Omit width and height to keep the base size. With only one side set, the other preserves the base aspect ratio. Boxes and clip_mask use output-canvas pixels.",
            },
            height: {
              type: "integer",
              minimum: 1,
              maximum: 8192,
              description:
                "Optional final output height in pixels (same rules as width).",
            },
            fit: {
              type: "string",
              enum: ["stretch", "cover", "contain"],
              description:
                "Default fit for the base and layers when their aspect ratio differs from the target box/canvas: stretch (default for normal composites), cover (crop to fill with anchor) or contain (letterbox with anchor). Split mode defaults to cover. A layer can override with its own fit.",
            },
            anchor: {
              type: "string",
              enum: [
                "center",
                "top",
                "bottom",
                "left",
                "right",
                "top-left",
                "top-right",
                "bottom-left",
                "bottom-right",
              ],
              description:
                "Default preset anchor for cover/contain crop or letterbox placement: center (default), top, bottom, left, right or combinations such as top-left. With fit cover it chooses which part of the source survives the crop (top keeps top, bottom keeps bottom, etc); with contain it places the letterboxed image. Does not slide a cover-fitted image inside its box. A layer can override.",
            },
            anchor_x: {
              type: "number",
              minimum: 0,
              maximum: 1,
              description:
                "Optional continuous horizontal anchor 0–1 (0 = left edge, 0.5 = center, 1 = right edge) overriding anchor's X for the base and layers (per-layer override available).",
            },
            anchor_y: {
              type: "number",
              minimum: 0,
              maximum: 1,
              description:
                "Optional continuous vertical anchor 0–1 (0 = top edge, 0.5 = center, 1 = bottom edge) overriding anchor's Y; useful for finely tuning which rows survive a cover crop or where a contained image sits.",
            },
            split: {
              type: "string",
              enum: ["vertical", "horizontal"],
              description:
                "Two-image split helper: 'vertical' stacks top/bottom, 'horizontal' places left/right. from is the first image and layers must contain exactly one image (second section); omit layer boxes because sections are auto-computed. Useful for split diptychs or top/bottom banners: e.g. from=top-half.png, layers=[{image: 'bottom-half.png'}], split='vertical', width=1920, height=768.",
            },
            split_ratio: {
              type: "number",
              minimum: 0.05,
              maximum: 0.95,
              description:
                "Share of the split canvas allocated to the base/first section (top for vertical, left for horizontal). Default 0.5; e.g. 0.6 gives the top/left image 60%.",
            },
            blend: {
              type: "integer",
              minimum: 0,
              maximum: 1024,
              description:
                "Soft crossfade band width in PIXELS (not a percentage) across the split seam; requires split. Omit for automatic soft blend (~15% of the split axis, clamped 16–96px rounded to 8; 1920×432 vertical -> 64px); pass 0 for a hard split. The first image extends past the seam and the second fades in over it with a gradient alpha across this many pixels. For reference on a 432px-high canvas: 48px ≈ 11%, 64px ≈ 15%, 96px ≈ 22%.",
            },
            blend_curve: {
              type: "string",
              enum: ["smooth", "linear"],
              description:
                "Crossfade curve for blend: 'smooth' (default, S-curve) or 'linear'.",
            },
            clip_mask: {
              type: "string",
              description:
                "Optional white-on-black destination clip mask, same size as the output canvas (white allows, black hides), applied to all layers unless a layer supplies its own clip_mask. Relative to the session directory.",
            },
            layers: {
              type: "array",
              minItems: 1,
              maxItems: 8,
              description:
                "Layers in paint order (bottom to top). Each layer is placed in its box (or the second split section) and composited. Example: [{ image: \"manta-ray-450x180.png\", mask: \"manta-ray-450x180_mask.png\", box: { x: 100, y: 235, width: 450, height: 180 }, feather: 2 }]. In split mode pass exactly one layer with no box.",
              items: {
                type: "object",
                properties: {
                  image: {
                    type: "string",
                    description:
                      "Layer image: PNG path (or its .png.json), relative to the session directory, or \"last\".",
                  },
                  mask: {
                    type: "string",
                    description:
                      "Optional white-on-black subject mask, same source size as the layer image; white shows the layer, black hides it. It is scaled with the layer to the box, and feather blurs its alpha. Relative to the session directory. Omit to use the layer's own alpha (or full opacity for RGB).",
                  },
                  box: {
                    type: "object",
                    properties: {
                      x: { type: "integer", minimum: 0, description: "Left edge in output-canvas pixels." },
                      y: { type: "integer", minimum: 0, description: "Top edge in output-canvas pixels; y increases downward." },
                      width: { type: "integer", minimum: 1, description: "Destination width span; the layer and mask are fit into this box." },
                      height: { type: "integer", minimum: 1, description: "Destination height span; the layer and mask are fit into this box." },
                    },
                    required: ["x", "y", "width", "height"],
                    additionalProperties: false,
                    description:
                      "Destination rectangle in output-canvas pixels; must fit inside the canvas. Required unless split is set (split auto-places the layer in the second section). Derive from verified mask bounds (e.g. x=100..549, y=235..414 -> x=100, y=235, width=450, height=180).",
                  },
                  clip_mask: {
                    type: "string",
                    description:
                      "Optional white-on-black destination clip mask for this layer, same size as the output canvas (white allows, black hides). Overrides top-level clip_mask. Relative to the session directory.",
                  },
                  fit: {
                    type: "string",
                    enum: ["stretch", "cover", "contain"],
                    description: "Optional fit override for this layer (default top-level fit).",
                  },
                  anchor: {
                    type: "string",
                    enum: [
                      "center",
                      "top",
                      "bottom",
                      "left",
                      "right",
                      "top-left",
                      "top-right",
                      "bottom-left",
                      "bottom-right",
                    ],
                    description:
                      "Optional preset anchor override for this layer. With fit cover it selects which source region survives cropping; it does not slide the layer within its box.",
                  },
                  anchor_x: {
                    type: "number",
                    minimum: 0,
                    maximum: 1,
                    description: "Optional continuous horizontal anchor override 0–1 for this layer.",
                  },
                  anchor_y: {
                    type: "number",
                    minimum: 0,
                    maximum: 1,
                    description: "Optional continuous vertical anchor override 0–1 for this layer.",
                  },
                  flip: {
                    type: "string",
                    enum: ["none", "horizontal", "vertical", "both"],
                    description:
                      "Optional mirror applied to the layer image and its mask before scaling/rotation. horizontal flips left-right (e.g. make a subject face the other way); vertical flips top-bottom; both does both. Default none.",
                  },
                  rotate: {
                    type: "number",
                    description:
                      "Optional clockwise rotation in degrees applied to the layer image and mask before scaling (e.g. 90, 180, 270 for orientation, or a small tilt like 10). Default 0.",
                  },
                  feather: {
                    type: "integer",
                    minimum: 0,
                    maximum: 256,
                    description:
                      "Gaussian blur radius in destination pixels applied to the layer mask edge. Default 0.",
                  },
                },
                required: ["image"],
                additionalProperties: false,
              },
            },
            path: {
              type: "string",
              description:
                "Output PNG path. Defaults to <base-dir>/<base-stem>-composite.png next to the base.",
            },
            preview: {
              type: "boolean",
              description:
                "Dry-run preview mode. If true, does not write the final path; writes <path-stem>-preview.png (composite preview) plus per-input visibility overlays <path-stem>-preview-base.png and <path-stem>-preview-layer-N.png drawn on each source image (unchanged pixels = fully visible, amber = blend/fade zone, red = cropped or hidden) for the chosen split/ratio/fit/anchor/blend, and returns all preview images inline. Use before committing a split/blend layout so the user can inspect and tune it.",
            },
          },
          required: ["from", "layers"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_composite", {
            preview: input.preview === true,
          })
          const splitMode = input.split ? (String(input.split) as CompositeSplit) : undefined
          const rawLayers = Array.isArray(input.layers)
            ? (input.layers as Array<Record<string, unknown>>)
            : []
          const layers = rawLayers.map((layer, index) => {
            const box =
              layer.box && typeof layer.box === "object"
                ? (layer.box as Record<string, unknown>)
                : undefined
            if (!box && !splitMode) {
              throw new Error(
                `layer ${index + 1} needs a box {x, y, width, height} unless split is set.`,
              )
            }
            return {
              image: String(layer.image ?? ""),
              ...(layer.mask ? { mask: String(layer.mask) } : {}),
              ...(layer.clip_mask ? { clipMask: String(layer.clip_mask) } : {}),
              ...(layer.fit ? { fit: String(layer.fit) as CompositeFit } : {}),
              ...(layer.anchor ? { anchor: String(layer.anchor) as CropAnchor } : {}),
              ...(typeof layer.anchor_x === "number" ? { anchorX: layer.anchor_x } : {}),
              ...(typeof layer.anchor_y === "number" ? { anchorY: layer.anchor_y } : {}),
              ...(box && !splitMode
                ? {
                    box: {
                      x: Number(box.x),
                      y: Number(box.y),
                      width: Number(box.width),
                      height: Number(box.height),
                    },
                  }
                : {}),
              ...(layer.flip ? { flip: String(layer.flip) as "horizontal" | "vertical" | "both" } : {}),
              ...(typeof layer.rotate === "number" ? { rotate: layer.rotate } : {}),
              feather: typeof layer.feather === "number" ? layer.feather : undefined,
            }
          })
          const result = await composite(cfg, sessionDir, {
            from: String(input.from ?? ""),
            layers,
            width: typeof input.width === "number" ? input.width : undefined,
            height: typeof input.height === "number" ? input.height : undefined,
            fit: input.fit ? (String(input.fit) as CompositeFit) : undefined,
            anchor: input.anchor ? (String(input.anchor) as CropAnchor) : undefined,
            anchorX: typeof input.anchor_x === "number" ? input.anchor_x : undefined,
            anchorY: typeof input.anchor_y === "number" ? input.anchor_y : undefined,
            split: splitMode,
            splitRatio: typeof input.split_ratio === "number" ? input.split_ratio : undefined,
            blend: typeof input.blend === "number" ? input.blend : undefined,
            blendCurve: input.blend_curve
              ? (String(input.blend_curve) as CompositeBlendCurve)
              : undefined,
            clipMask: input.clip_mask ? String(input.clip_mask) : undefined,
            preview: input.preview === true,
            path: input.path ? String(input.path) : undefined,
          })
          recordImageAction(context as { sessionID?: string }, "comfy_composite")
          if (!result.preview) recordMutation(context as { sessionID?: string }, "composite")
          const seconds = (result.durationMs / 1000).toFixed(1)
          const header = result.preview
            ? `Preview only — final output was NOT written. Planned output: ${result.plannedPath}. Composite preview is ${result.width}x${result.height}${result.sourceWidth !== undefined && (result.sourceWidth !== result.width || result.sourceHeight !== result.height) ? ` (from ${result.sourceWidth}x${result.sourceHeight})` : ""} in ${seconds}s.`
            : result.sourceWidth !== undefined &&
                (result.sourceWidth !== result.width || result.sourceHeight !== result.height)
              ? `Composited ${result.layers.length} layer(s) onto ${result.width}x${result.height} (from ${result.sourceWidth}x${result.sourceHeight}) in ${seconds}s.`
              : `Composited ${result.layers.length} layer(s) onto ${result.width}x${result.height} in ${seconds}s.`
          const lines = [header, `Base: ${result.from}`]
          if (result.split) {
            const s = result.split
            const blendNote = s.blend
              ? ` | blend ${s.blend}px${s.blendAuto ? " auto" : ""} ${s.blendCurve ?? "smooth"}${s.blendBand ? ` (band x=${s.blendBand.x}, y=${s.blendBand.y}, ${s.blendBand.width}x${s.blendBand.height})` : ""}`
              : ""
            lines.push(
              `Split: ${s.direction} | ratio ${s.ratio}${blendNote} | first x=${s.firstBox.x}, y=${s.firstBox.y}, ${s.firstBox.width}x${s.firstBox.height} | second x=${s.secondBox.x}, y=${s.secondBox.y}, ${s.secondBox.width}x${s.secondBox.height}`,
            )
          }
          if (result.fit && result.fit !== "stretch") {
            const anchorCoords =
              result.anchorX !== undefined || result.anchorY !== undefined
                ? ` (x=${result.anchorX ?? "default"}, y=${result.anchorY ?? "default"})`
                : ""
            lines.push(`Fit: ${result.fit} | anchor ${result.anchor ?? "center"}${anchorCoords}`)
          }
          result.layers.forEach((layer, index) => {
            const layerFit = layer.fit ?? result.fit ?? "stretch"
            const layerAnchor = layer.anchor ?? result.anchor ?? "center"
            const bits = [
              layer.mask
                ? `mask ${basename(layer.mask)} (white shows, black hides)`
                : "full opacity",
              layer.clipMask ? `clip ${basename(layer.clipMask)}` : "",
              layerFit !== "stretch"
                ? `fit ${layerFit}/${layerAnchor}${layer.anchorX !== undefined || layer.anchorY !== undefined ? ` (x=${layer.anchorX ?? "default"}, y=${layer.anchorY ?? "default"})` : ""}`
                : "",
              layer.feather ? `feather ${layer.feather}px` : "",
            ].filter(Boolean)
            const transform = [
              layer.flip ? `flip ${layer.flip}` : "",
              layer.rotate ? `rotate ${layer.rotate}° CW` : "",
            ]
              .filter(Boolean)
              .join(", ")
            lines.push(
              `Layer ${index + 1}: ${basename(layer.image)} (${layer.imageWidth}x${layer.imageHeight}) at x=${layer.box.x}, y=${layer.box.y} -> ${layer.box.width}x${layer.box.height}${transform ? ` | ${transform}` : ""} | ${bits.join(" | ")}`,
            )
          })
          if (result.tone) {
            const t = result.tone
            const fmtTone = (sample: { luma: number; saturation: number; contrast: number }) =>
              `luma ${sample.luma}/255, sat ${sample.saturation}/255, contrast ${sample.contrast}`
            if (t.split) {
              const st = t.split
              const bandNote = st.band ? ` | blend band ${fmtTone(st.band)}` : ""
              lines.push(
                `Tone: first ${fmtTone(st.first)} | second ${fmtTone(st.second)} | seam strips (${st.stripWidth}px each): Δluma ${st.seamDeltaLuma}, Δsat ${st.seamDeltaSaturation}, Δcontrast ${st.seamDeltaContrast}${bandNote} | overall ${fmtTone(t.overall)}`,
              )
            } else {
              lines.push(`Tone: overall ${fmtTone(t.overall)}`)
            }
          }
          for (const warning of result.warnings ?? []) lines.push(`Warning: ${warning}`)
          if (result.preview) {
            lines.push(`Composite preview: ${result.path}`)
            for (const p of result.previews ?? []) {
              lines.push(
                `${p.role === "base" ? "Base/first source visibility overlay" : `Layer ${p.index} source visibility overlay`}: ${p.path} (source ${p.width}x${p.height}; placed box x=${p.box.x}, y=${p.box.y}, ${p.box.width}x${p.box.height})`,
              )
            }
            lines.push("Overlay legend on the source images: unchanged pixels = fully visible; amber = blend/fade band (pixel width set by blend); red = cropped/hidden by fit/anchor. Changing anchor_x/anchor_y moves the red crop region; changing blend moves the amber band. The composite preview shows the final blend result. The Tone line reports first/second section and adjacent seam-strip brightness/saturation/contrast; a Warning flags a noticeable seam mismatch with tuning suggestions. The planned final path was NOT written — wait for user approval before running comfy_composite again without preview.")
            return imageResult(lines.join("\n"), [result.path, ...(result.previews ?? []).map((p) => p.path)])
          }
          lines.push(`Saved to: ${result.path}`)
          return imageResult(lines.join("\n"), [result.path])
        },
      })

      editor.add({
        name: "comfy_subject_tile",
        description:
          "Stage 1 of the subject-tile fallback (#43) and opt-in direct subject-tile flow (#44). Given the original base image and a verified target mask (defaults to the conventional sibling mask), compute the mask bounds (target box) and a model-safe standalone tile size matching the mask aspect (multiples of 16, min side 256, max long side 2048), then generate standalone subject candidate tiles on the local GPU WITHOUT compositing or modifying the base. Use this after a masked comfy_edit for adding/replacing a subject fails or is corrected in ANY way (empty water/paper, blob, thin line, too large/small, spills outside the mask, floating, wrong position/style, missing, or any user dissatisfaction) — do NOT retry comfy_edit and do NOT call comfy_remove. Also call this DIRECTLY (no masked edit attempted) when the user asks to skip comfy_edit or project config subjectTileMode is \"direct\" (pass direct: true when invoked intentionally via the direct flow); route provenance is reported in output and tile metadata subjectTile. If direct mode is active and you call comfy_edit for a subject edit, it is refused with DIRECT_SUBJECT_TILE and the exact call to make here. Pass prompt describing ONE centered subject, the source's concrete style/medium words from comfy_metadata, and a simple background context; model defaults to the source render's model. Default count is 3 candidates. Returns target box, tile size, mask coverage, candidate paths/seeds, and all candidate previews inline. All 3 previews are already attached inline — do NOT call comfy_show for each candidate; summarize them and STOP waiting for the user to choose a tile/seed (or ask for another seed). Never recreate tiles unless the user explicitly asks. Only after the user chooses a tile/seed AND explicitly confirms insertion (e.g. \"insert it\" / \"now you can insert\"), call comfy_insert_subject({ from: base, tile: chosenPath, subject: '<short label>' }); choosing/showing/masking a tile is not authorization to insert. Tiles save under <base-dir>/subject-tiles/ by default (pass path to override).",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Original base image PNG path (or sidecar), relative to the session directory, or \"last\". Its sibling <stem>_mask.png is the default target mask.",
            },
            mask: {
              type: "string",
              description:
                "Verified target mask PNG (same size as from; white region defines target box). Defaults to the conventional sibling mask or art/masks/<stem>_mask.png. Create/verify with comfy_mask or comfy_segment first if missing.",
            },
            direct: {
              type: "boolean",
              description:
                "Set true when invoking this directly as the opt-in subject-tile flow (#44) — records mode direct / source option in the result and tile metadata, indicating no masked comfy_edit was attempted. Omit for the normal fallback-after-edit flow (or to use configured subjectTileMode).",
            },
            prompt: {
              type: "string",
              description:
                "Standalone subject prompt for the tile: describe ONE centered subject in the source's concrete style/medium and background context, with the whole subject clearly visible (e.g. \"a single black-ink manta ray in traditional Japanese Ukiyo-e ink wash style, flat limited color washes, textured paper, on plain blue textured water, centered, full body visible, no text\"). Read the source with comfy_metadata and repeat its style words.",
            },
            negative_prompt: {
              type: "string",
              description:
                "Optional things to avoid on the tile (effective on SDXL/FLUX3 only; ignored by Z-Image/FLUX2).",
            },
            model: {
              type: "string",
              enum: ["z-image-turbo", "sdxl", "flux3", "flux2"],
              description:
                "Local model family for standalone tile generation. Defaults to the source render's model when it is a generation model (e.g. z-image-turbo), otherwise z-image-turbo / style default.",
            },
            style: {
              type: "string",
              description:
                "Optional style preset id (same catalog as comfy_generate); usually skip when the prompt already names the style.",
            },
            steps: {
              type: "integer",
              minimum: 1,
              maximum: 60,
              description: "Sampling steps; defaults to the chosen model's sweet spot.",
            },
            seed: {
              type: "integer",
              description:
                "Optional base seed for the candidates. Omit for a random one; pass a seed from an earlier tile to vary/refine.",
            },
            count: {
              type: "integer",
              minimum: 1,
              maximum: 4,
              description:
                "Number of standalone candidate tiles. Default 3 (the fallback workflow shows three previews and waits for the user to choose).",
            },
            path: {
              type: "string",
              description:
                "Optional output base path for tiles (multi-candidate files get -01, -02, -03 suffixes). Defaults to <base-dir>/subject-tiles/<timestamp>-<base-slug>-subject.png. Relative paths resolve against the session directory.",
            },
          },
          required: ["from", "prompt"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          const subjectRoute = resolveSubjectInsertRoute(sessionDir)
          guardImageTool(context as { sessionID?: string }, "comfy_subject_tile", {
            subjectTileDirect: subjectRoute.mode === "direct",
          })
          const result = await subjectTile(
            cfg,
            sessionDir,
            {
              from: String(input.from ?? ""),
              ...(input.mask ? { mask: String(input.mask) } : {}),
              ...(typeof input.direct === "boolean" ? { direct: input.direct } : {}),
              prompt: String(input.prompt ?? ""),
              ...(input.negative_prompt ? { negativePrompt: String(input.negative_prompt) } : {}),
              ...(input.model ? { model: String(input.model) } : {}),
              ...(typeof input.steps === "number" ? { steps: input.steps } : {}),
              ...(typeof input.seed === "number" ? { seed: input.seed } : {}),
              ...(typeof input.count === "number" ? { count: input.count } : {}),
              ...(input.style ? { style: String(input.style) } : {}),
              ...(input.path ? { path: String(input.path) } : {}),
              ...(input.auto_start === false ? { autoStart: false } : {}),
              signal: context.signal,
            },
            (status) => context.progress({ status }),
          )
          recordMutation(context as { sessionID?: string }, "subject_tile")
          recordImageAction(context as { sessionID?: string }, "comfy_subject_tile")
          const seconds = (result.durationMs / 1000).toFixed(1)
          const bounds = result.bounds
          const lines = [
            `Subject tile plan for ${basename(result.from)}: target box x=${bounds.x}, y=${bounds.y}, width=${bounds.width}, height=${bounds.height} (x=${bounds.x}..${bounds.x + bounds.width - 1}, y=${bounds.y}..${bounds.y + bounds.height - 1}).`,
            `Target mask: ${result.mask} (${(result.coverage * 100).toFixed(1)}% of source) | standalone tile size ${result.tileWidth}x${result.tileHeight} | model ${result.resolvedModel} | ${seconds}s.`,
            `Route: ${result.mode} subject-tile mode (${result.modeSource}${result.modeFile ? ` ${result.modeFile}` : ""}) — ${result.mode === "direct" ? "opt-in direct flow; no masked comfy_edit was attempted." : "fallback flow after/for masked edit failure or correction."}`,
            `Prompt: ${result.prompt}`,
            `Generated ${result.tiles.length} standalone candidate(s) (the base image was NOT modified or composited):`,
            ...result.tiles.map(
              (tile, index) =>
                `  ${index + 1}. ${tile.path} | seed ${tile.seed} | ${tile.model} | ${tile.width}x${tile.height} | ${tile.steps} steps`,
            ),
            "All candidate previews are already returned inline above — do NOT call comfy_show for each candidate; summarize them and wait.",
            `Next: STOP and wait for the user to choose a tile/seed (or ask for another seed). Do not regenerate tiles, composite, or retry comfy_edit now. After the user chooses AND explicitly confirms insertion, call comfy_insert_subject({ from: ${JSON.stringify(result.from)}, tile: "<chosen path>", subject: "<short label>" }).`,
          ]
          for (const warning of result.warnings ?? []) lines.push(`Warning: ${warning}`)
          return imageResult(lines.join("\n"), result.tiles.map((tile) => tile.path))
        },
      })

      editor.add({
        name: "comfy_insert_subject",
        description:
          "Stage 2 of the subject-tile fallback (#43). Insert a standalone subject tile (chosen from comfy_subject_tile) into the original base image at the verified target mask bounds: segment the subject on the tile automatically (SAM3.1 by default; or pass engine: 'grounding-sam2', or supply an already-verified subject_mask to skip segmentation), verify the subject mask is non-empty and covers <=85% of the tile (refuses background/full-canvas masks >85% — never invert/hand-trace), then locally alpha-composite only the masked subject into the target box with feather 2 by default, leaving the rest of the base untouched. Call ONLY after the user chose a tile (or supplied one) AND explicitly asked/confirmed insertion (e.g. \"now you can insert\" or short approval of the proposed call); showing/choosing/masking a tile alone does NOT authorize insertion and is blocked. from must be the ORIGINAL base image, not an existing composite. Writes kind 'composite' metadata with composite.insert recording tile source/prompt/model/seed, subject label, subject mask/coverage, target mask and destination box; comfy_list labels it COMPOSITE. Use flip ('horizontal') / rotate to fix orientation instead of regenerating; to adjust, call again from the original base + same tile with new flip/rotate (or use comfy_composite directly) — never composite on the flattened result. Returns the saved PNG path/content. Never merge images with Python/PIL scripts.",
        input: {
          type: "object",
          properties: {
            from: {
              type: "string",
              description:
                "Original base image PNG path (or sidecar), relative to the session directory, or \"last\". Must not be an existing composite.",
            },
            tile: {
              type: "string",
              description:
                "Chosen standalone subject tile PNG (e.g. from comfy_subject_tile), relative to the session directory or absolute.",
            },
            subject: {
              type: "string",
              description:
                "Short subject label used as the SAM3 segmentation prompt on the tile, e.g. \"manta ray\" (single clear object phrase; avoid compound descriptions).",
            },
            mask: {
              type: "string",
              description:
                "Target base mask whose white-pixel bounds become the destination box. Defaults to the conventional sibling mask for from.",
            },
            subject_mask: {
              type: "string",
              description:
                "Optional already-verified white-on-black subject mask, same size as the tile; skips segmentation and validates coverage. Default: auto-segment the tile with comfy_segment using subject as the prompt and write <tile-stem>_subject-mask.png next to the tile.",
            },
            engine: {
              type: "string",
              enum: ["sam3", "grounding-sam2"],
              description:
                "Segmentation engine when auto-segmenting the tile: sam3 (default native SAM3.1) or grounding-sam2 fallback (no server; useful if SAM3 struggles). Ignored when subject_mask is supplied.",
            },
            threshold: {
              type: "number",
              minimum: 0,
              maximum: 1,
              description: "Segmentation detection threshold when auto-segmenting (default 0.5 for SAM3, 0.3 for grounding-sam2).",
            },
            refine_iterations: {
              type: "integer",
              minimum: 0,
              maximum: 5,
              description: "SAM3 decoder refinement passes when auto-segmenting (default 2).",
            },
            flip: {
              type: "string",
              enum: ["none", "horizontal", "vertical", "both"],
              description:
                "Optional mirror applied to the subject tile + mask before scaling: horizontal fixes left-right facing direction. Default none. Use this instead of regenerating the tile.",
            },
            rotate: {
              type: "number",
              description:
                "Optional clockwise rotation in degrees applied to the tile + mask before scaling (90/180/270 exact, or small tilt). Default 0.",
            },
            feather: {
              type: "integer",
              minimum: 0,
              maximum: 256,
              description: "Gaussian blur radius in destination pixels on the subject mask edge. Default 2.",
            },
            path: {
              type: "string",
              description:
                "Output PNG path. Defaults to <base-dir>/<base-stem>-insert-<subject-slug>.png next to the base (a numeric suffix is added if that file already exists).",
            },
            auto_start: {
              type: "boolean",
              description:
                "Start ComfyUI if unreachable while auto-segmenting. Default true; ignored when subject_mask is supplied or engine is grounding-sam2.",
            },
          },
          required: ["from", "tile", "subject"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (raw, context) => {
          const input = raw as Record<string, unknown>
          guardImageTool(context as { sessionID?: string }, "comfy_insert_subject")
          const result = await insertSubject(
            cfg,
            sessionDir,
            {
              from: String(input.from ?? ""),
              tile: String(input.tile ?? ""),
              subject: String(input.subject ?? ""),
              ...(input.mask ? { mask: String(input.mask) } : {}),
              ...(input.subject_mask ? { subjectMask: String(input.subject_mask) } : {}),
              ...(input.engine ? { engine: String(input.engine) } : {}),
              ...(typeof input.threshold === "number" ? { threshold: input.threshold } : {}),
              ...(typeof input.refine_iterations === "number"
                ? { refineIterations: input.refine_iterations }
                : {}),
              ...(input.flip ? { flip: String(input.flip) as "none" | "horizontal" | "vertical" | "both" } : {}),
              ...(typeof input.rotate === "number" ? { rotate: input.rotate } : {}),
              ...(typeof input.feather === "number" ? { feather: input.feather } : {}),
              ...(input.path ? { path: String(input.path) } : {}),
              ...(input.auto_start === false ? { autoStart: false } : {}),
              signal: context.signal,
            },
            (status) => context.progress({ status }),
          )
          recordMutation(context as { sessionID?: string }, "insert")
          recordImageAction(context as { sessionID?: string }, "comfy_insert_subject")
          const seconds = (result.durationMs / 1000).toFixed(1)
          const bounds = result.targetBox
          const layer = result.layers[0]
          const maskNote = result.subjectMaskOverlay
            ? `${result.subjectMask} (${result.subjectPixels} px, ${result.subjectMaskPercent}% of tile) | overlay ${result.subjectMaskOverlay}`
            : `${result.subjectMask} (${result.subjectPixels} px, ${result.subjectMaskPercent}% of tile)`
          const tileNote = [
            result.tileSeed !== undefined ? `seed ${result.tileSeed}` : "seed ?",
            result.tileModel ? result.tileModel : "",
          ]
            .filter(Boolean)
            .join(" | ")
          const transform = [
            layer?.flip ? `flip ${layer.flip}` : "",
            layer?.rotate ? `rotate ${layer.rotate}° CW` : "",
          ]
            .filter(Boolean)
            .join(", ")
          const lines = [
            `Inserted subject "${result.subject}" into ${basename(result.from)} at x=${bounds.x}, y=${bounds.y}, width=${bounds.width}, height=${bounds.height} (x=${bounds.x}..${bounds.x + bounds.width - 1}, y=${bounds.y}..${bounds.y + bounds.height - 1}) in ${seconds}s.`,
            `Target mask: ${result.baseMask}`,
            `Tile: ${result.tile}${tileNote ? ` | ${tileNote}` : ""}${result.tilePrompt ? ` | prompt: ${result.tilePrompt}` : ""}`,
            `Subject mask: ${maskNote}`,
            `Layer: x=${bounds.x}, y=${bounds.y} -> ${bounds.width}x${bounds.height}${transform ? ` | ${transform}` : ""} | feather ${layer?.feather ?? 0}px | ${layer?.mask ? "masked subject only" : "full tile"}`,
            ...(result.directSubjectTile
              ? ["Route: direct subject-tile insertion (#44) — no masked comfy_edit was attempted."]
              : []),
            `Saved to: ${result.path}`,
          ]
          for (const warning of result.warnings ?? []) lines.push(`Warning: ${warning}`)
          return imageResult(lines.join("\n"), [result.path])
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
