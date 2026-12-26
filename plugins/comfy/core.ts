/**
 * ComfyUI bridge used by the comfy_generate OpenCode tool.
 *
 * Talks to a locally running ComfyUI over its HTTP API, builds a workflow graph
 * for the selected model family, waits for the prompt to finish, then downloads
 * the result to disk. Can optionally start ComfyUI on demand.
 *
 * Deliberately free of any @opencode/plugin import so it can be tested with
 * plain Node: node --experimental-strip-types test.ts
 */
import { execFileSync, spawn } from "node:child_process"
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs"
import { mkdir, unlink, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, posix, resolve, win32 } from "node:path"

/** Where the ComfyUI checkout path came from. */
export type ConfigSource = "env" | "config" | "auto"

export interface ComfyConfig {
  /** ComfyUI checkout (contains main.py). */
  home: string
  /** Python interpreter that can import torch (usually the venv). */
  python: string
  /** Base URL of the ComfyUI server. */
  baseUrl: string
  /** Where the launcher log is written when auto-starting. */
  logFile: string
  /** How long to wait for the server to come up. */
  startTimeoutMs: number
  /** How long to wait for one generation. */
  generationTimeoutMs: number
  /** Auto-stop ComfyUI after this many idle milliseconds; 0 disables it. */
  idleTimeoutMs: number
  /** Keep ComfyUI's own duplicate of each render in its output/ folder. */
  keepOutput: boolean
  /** Where `home` came from. */
  source: ConfigSource
  /** Set when the optional comfy.json exists but could not be read. */
  configError?: string
}

export interface GenerateInput {
  /** Required unless `replayFrom` supplies the recorded prompt. */
  prompt: string
  negativePrompt?: string
  /** Optional short filename slug; defaults to one derived from the prompt. */
  slug?: string
  model?: string
  /** Exact UNET/checkpoint file from comfy_status; overrides the family default. */
  modelFile?: string
  width?: number
  height?: number
  steps?: number
  seed?: number
  /** Reuse the seed of an existing render: a PNG/JSON path, or "last". */
  seedFrom?: string
  /** Re-render a previous image from its recorded settings; explicit fields win. */
  replayFrom?: string
  /** Aspect preset (square, portrait, landscape, phone, wallpaper, wide, banner). */
  aspect?: string
  /** Style preset applied to the prompt (see STYLES). */
  style?: string
  /** Negative-prompt preset (see NEGATIVE_PRESETS). */
  negativePreset?: string
  /** LoRA chain, applied in order (SDXL). */
  loras?: LoraSpec[]
  /** ControlNet input image (SDXL); locks structure/line art. */
  controlImage?: string
  /** ControlNet strength, 0–2. Default 1. */
  controlStrength?: number
  /** Exact ControlNet file in models/controlnet; auto-picks lineart/scribble. */
  controlModel?: string
  /** Per-call sampler override (e.g. euler, dpmpp_2m). */
  sampler?: string
  /** Per-call scheduler override (Z-Image/SDXL). */
  scheduler?: string
  /** Per-call CFG override. */
  cfg?: number
  /** AuraFlow shift override (Z-Image only). */
  shift?: number
  /** Cancellation signal; aborts the job via /interrupt. */
  signal?: AbortSignal
  /** Rewrite the prompt with the local prompt upsampler before rendering. */
  enhancePrompt?: boolean
  /** Group id for multi-view concept sheets. */
  frameSet?: string
  /** Label for this view within a frame set (front, side, top…). */
  frameLabel?: string
  /** Number of images to render in one pass (1–4). */
  count?: number
  /** Reference images for identity/product consistency (FLUX3 only). */
  references?: string[]
  /** Output path; absolute, or relative to `sessionDir`. */
  path?: string
  autoStart?: boolean
  /** Internal route provenance for standalone subject tiles (#44). */
  subjectTile?: {
    mode: SubjectTileMode
    modeSource: SubjectInsertRoute["source"]
    modeFile?: string
  }
}

export interface GenerateResult {
  path: string
  model: string
  promptId: string
  seed: number
  width: number
  height: number
  steps: number
  durationMs: number
  /** True when the prompt was rewritten by the local upsampler. */
  enhanced?: boolean
  /** Non-fatal warnings about the chosen model/style combination. */
  warnings?: string[]
  /** File whose seed was reused, when `seedFrom` was used. */
  seedFrom?: string
  /** File whose settings were replayed, when `replayFrom` was used. */
  replayFrom?: string
  /** True when a replay asked for a different size than the recorded render. */
  replayResized?: boolean
  /** Style preset applied to this render. */
  style?: string
  /** Negative-prompt preset applied to this render. */
  negativePreset?: string
  /** LoRA chain applied to this render. */
  loras?: ResolvedLora[]
  /** ControlNet applied to this render. */
  control?: { image: string; model: string; strength: number }
  /** Multi-view frame set and label. */
  frameSet?: string
  frameLabel?: string
  /** Aspect preset used to choose the size. */
  aspect?: string
  /** 1-based index and total when `count` produced several images. */
  batchIndex?: number
  batchCount?: number
  /** Reference images used for this render. */
  references?: string[]
}

export interface UpscaleInput {
  /** Source render: PNG path (relative to `sessionDir`) or "last". */
  from: string
  /** Preferred factor (2 or 4). Defaults to 4; the installed model decides. */
  scale?: number
  /** Exact file name in ComfyUI's models/upscale_models. */
  model?: string
  /** Output path; defaults to <source>-<factor>x.png next to the source. */
  path?: string
  autoStart?: boolean
}

export interface UpscaleResult {
  path: string
  from: string
  upscaleModel: string
  sourceWidth: number
  sourceHeight: number
  width: number
  height: number
  factor: number
  /** True when ComfyUI's internal tiled pass handled a source > 512 px. */
  tiled: boolean
  durationMs: number
}

export interface PixelateInput {
  /** Source render: PNG path (or its .png.json), relative to `sessionDir`, or "last". */
  from: string
  /** Logical long side in pixels (16–512). Default 128. */
  size?: number
  /** Palette size, 0 to skip quantization. Default 24. */
  colors?: number
  /** Nearest-neighbour output scale (1–16). Default 8. */
  scale?: number
  /** Floyd–Steinberg dithering when quantizing. Default false. */
  dither?: boolean
  /** Output path; defaults to <source>-pixel-<size>.png next to the source. */
  path?: string
}

export interface PixelateResult {
  path: string
  from: string
  width: number
  height: number
  logicalWidth: number
  logicalHeight: number
  size: number
  colors: number
  scale: number
  durationMs: number
}

export interface PosterizeInput {
  /** Source render: PNG path (or its .png.json), relative to `sessionDir`, or "last". */
  from: string
  /** Levels per RGB channel (2–16), used when `colors` is 0. Default 4. */
  levels?: number
  /** Palette size; when > 0 it takes precedence over levels. Default 0. */
  colors?: number
  /** Floyd–Steinberg dithering for palette mode. Default false. */
  dither?: boolean
  /** Overlay detected edges as black lines. Default false. */
  preserveEdges?: boolean
  /** Output path; defaults to <source>-poster-<n>l.png next to the source. */
  path?: string
}

export interface PosterizeResult {
  path: string
  from: string
  width: number
  height: number
  levels: number
  colors: number
  /** Effective dithering (palette mode only; false with per-channel levels). */
  dither: boolean
  preserveEdges: boolean
  warnings?: string[]
  durationMs: number
}

export interface CropBox {
  x: number
  y: number
  width: number
  height: number
}

export type CropAnchor =
  | "center"
  | "top"
  | "bottom"
  | "left"
  | "right"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"

export interface CropInput {
  /** Source render: PNG path (or its .png.json), relative to `sessionDir`, or "last". */
  from: string
  /** Exact crop rectangle in source pixels. Mutually exclusive with `aspect`. */
  box?: CropBox
  /** Crop ratio: an ASPECTS id or W:H (e.g. "4:5", "16:9"). */
  aspect?: string
  /** Which part of the source survives the aspect crop. Default "center". */
  anchor?: CropAnchor
  /** Optional output width; with no height, height follows the crop aspect. */
  width?: number
  /** Optional output height; with no width, width follows the crop aspect. */
  height?: number
  /** Output path; defaults to <source>-crop-<w>x<h>.png next to the source. */
  path?: string
}

export interface CropResult {
  path: string
  from: string
  sourceWidth: number
  sourceHeight: number
  crop: CropBox
  width: number
  height: number
  durationMs: number
}

export type CompositeFlip = "horizontal" | "vertical" | "both"
export type CompositeFit = "stretch" | "cover" | "contain"
export type CompositeSplit = "vertical" | "horizontal"
export type CompositeBlendCurve = "linear" | "smooth"

export interface CompositeSplitLayout {
  /** vertical = top/bottom halves; horizontal = left/right halves. */
  direction: CompositeSplit
  /** Share of the canvas given to the base image (first section); default 0.5. */
  ratio: number
  /** Placement boxes after any seam-blend overlap expansion. */
  firstBox: CropBox
  secondBox: CropBox
  /** Crossfade band width in pixels across the split seam (default auto). */
  blend?: number
  /** True when blend was chosen automatically instead of explicitly supplied. */
  blendAuto?: boolean
  blendCurve?: CompositeBlendCurve
  /** Actual overlap band where the second image fades in over the first. */
  blendBand?: CropBox
}

export interface CompositeLayerInput {
  /** Layer image: PNG path (or its .png.json), relative to `sessionDir`, or "last". */
  image: string
  /** Destination rectangle in output-canvas pixels. Required unless split mode auto-assigns the second section. */
  box?: CropBox
  /** Optional white-on-black subject mask, same size as the layer image. */
  mask?: string
  /** Optional white-on-black destination clip mask, same size as the output canvas. */
  clipMask?: string
  /** How the layer fills its box: stretch (default), cover (crop) or contain. */
  fit?: CompositeFit | "none"
  /** Anchor for cover/contain fit: center, top, bottom, left, right or combinations. Default center. */
  anchor?: CropAnchor
  /** Optional continuous anchor X (0 = left edge, 0.5 = center, 1 = right edge); overrides anchor's X. */
  anchorX?: number
  /** Optional continuous anchor Y (0 = top edge, 0.5 = center, 1 = bottom edge); overrides anchor's Y. */
  anchorY?: number
  /** Mirror the layer (+ mask) before scaling: horizontal, vertical or both. */
  flip?: CompositeFlip | "none"
  /** Rotate the layer (+ mask) clockwise by degrees before scaling (e.g. 90, 180, 270 or a small tilt). */
  rotate?: number
  /** Gaussian feather radius in destination pixels (0–256). Default 0. */
  feather?: number
}

export interface CompositeInsertInfo {
  /** Subject label used for the tile's SAM3 segmentation prompt. */
  subject: string
  /** Direct opt-in subject-tile route (no masked comfy_edit attempted). */
  directSubjectTile?: boolean
  /** Destination box in base pixels (from the target mask bounds). */
  bounds: CropBox
  /** Base-image target mask path. */
  baseMask: string
  /** Subject-only mask on the generated tile (same size as the tile). */
  subjectMask: string
  subjectMaskOverlay?: string
  subjectPixels: number
  /** Metadata recovered from the generated subject tile. */
  tilePrompt?: string
  tileModel?: string
  tileSeed?: number
}

export interface CompositeInput {
  /** Base image: PNG path (or its .png.json), relative to `sessionDir`, or "last". */
  from: string
  /** Layers in paint order (bottom to top). At least one required. */
  layers: CompositeLayerInput[]
  /** Optional final output width; omit both width/height to keep the base dimensions. */
  width?: number
  /** Optional final output height; one side scales the other to preserve the base aspect. */
  height?: number
  /** Default fit for base/layers: stretch (backward-compatible), cover or contain. Split defaults to cover. */
  fit?: CompositeFit | "none"
  /** Default anchor for cover/contain fit. Default center. */
  anchor?: CropAnchor
  /** Optional continuous base anchor X (0–1); overrides `anchor` X. */
  anchorX?: number
  /** Optional continuous base anchor Y (0–1); overrides `anchor` Y. */
  anchorY?: number
  /** Two-image split helper: vertical = top/bottom, horizontal = left/right. Base is first image; layers must be one image (second). */
  split?: CompositeSplit | "none"
  /** Share of the split canvas given to the base/first image (0.05–0.95; default 0.5). */
  splitRatio?: number
  /** Crossfade band width in pixels across the split seam (1–1024). Omit for auto soft blend (~15% of split axis, 16–96px rounded to 8); pass 0 for a hard split. */
  blend?: number | "auto"
  /** Crossfade curve for `blend`: "smooth" (default) or "linear". */
  blendCurve?: CompositeBlendCurve | "none"
  /** Optional destination clip mask applied to all layers unless a layer overrides it (canvas-sized). */
  clipMask?: string
  /** Internal metadata for comfy_insert_subject; not exposed on comfy_composite. */
  insert?: CompositeInsertInfo
  /** Dry run: write a composite preview plus per-input box previews; do not write final path. */
  preview?: boolean
  /** Output path; defaults to <base-dir>/<base-stem>-composite.png. */
  path?: string
}

export interface CompositeLayerPlan {
  image: string
  box: CropBox
  mask?: string
  clipMask?: string
  fit?: CompositeFit
  anchor?: CropAnchor
  anchorX?: number
  anchorY?: number
  flip?: CompositeFlip
  rotate?: number
  feather: number
  imageWidth: number
  imageHeight: number
  maskWidth?: number
  maskHeight?: number
  clipMaskWidth?: number
  clipMaskHeight?: number
}

export interface CompositePreview {
  role: "base" | "layer"
  index?: number
  path: string
  box: CropBox
  width: number
  height: number
}

/** Tone/contrast sample (0–255 scale) for composite diagnostics. */
export interface CompositeToneSample {
  /** Mean perceptual luma (0.2126 R + 0.7152 G + 0.0722 B). */
  luma: number
  /** Mean HSV saturation. */
  saturation: number
  /** Standard deviation of luma (contrast). */
  contrast: number
}

export interface CompositeSplitTone {
  direction: CompositeSplit
  /** Pixel thickness of the adjacent seam strips sampled on each side. */
  stripWidth: number
  /** Whole non-overlapping first/second sections (excluding blend band). */
  first: CompositeToneSample
  second: CompositeToneSample
  /** Strips immediately outside the blend band (or hard seam) on each side. */
  seamFirst: CompositeToneSample
  seamSecond: CompositeToneSample
  seamDeltaLuma: number
  seamDeltaSaturation: number
  seamDeltaContrast: number
  /** Whole-section mean differences. */
  sectionDeltaLuma: number
  sectionDeltaSaturation: number
  /** Blend band mean tone, when split has a blend band. */
  band?: CompositeToneSample
}

export interface CompositeToneReport {
  overall: CompositeToneSample
  split?: CompositeSplitTone
}

export interface CompositeResult {
  path: string
  from: string
  width: number
  height: number
  sourceWidth?: number
  sourceHeight?: number
  fit?: CompositeFit
  anchor?: CropAnchor
  anchorX?: number
  anchorY?: number
  split?: CompositeSplitLayout
  baseBox?: CropBox
  layers: CompositeLayerPlan[]
  /** Mean luma/saturation/contrast for final output and split sections/seam. */
  tone?: CompositeToneReport
  warnings?: string[]
  /** True when this was a dry-run preview; path is the composite preview file. */
  preview?: boolean
  /** Requested final output path that a non-preview run will write. */
  plannedPath?: string
  previews?: CompositePreview[]
  durationMs: number
}

export interface SubjectTilePlan {
  from: string
  mask: string
  maskWidth: number
  maskHeight: number
  /** Bounds of the white target-mask region in source pixels. */
  bounds: CropBox
  /** Share of the source pixels covered by the target mask (0–1). */
  coverage: number
  tileWidth: number
  tileHeight: number
  warnings?: string[]
}

export interface SubjectTilePlanInput {
  /** Original base image: PNG path (or sidecar), relative to `sessionDir`, or "last". */
  from: string
  /** Target mask PNG; defaults to the conventional sibling mask for `from`. */
  mask?: string
}

export interface SubjectTileInput extends SubjectTilePlanInput {
  /** Standalone subject prompt (one centered subject, source style/medium words). */
  prompt: string
  /** Set true for opt-in direct mode (skips masked comfy_edit entirely); omit/false for fallback after failed edit. */
  direct?: boolean
  negativePrompt?: string
  /** Model family; defaults to the source render's model when available. */
  model?: string
  steps?: number
  seed?: number
  /** Number of standalone candidate tiles; defaults to 3. */
  count?: number
  style?: string
  /** Optional output base path passed to comfy_generate (default: <base-dir>/subject-tiles/...). */
  path?: string
  autoStart?: boolean
  signal?: AbortSignal
}

export interface SubjectTileCandidate {
  path: string
  seed: number
  model: string
  width: number
  height: number
  steps: number
}

export interface SubjectTileResult extends SubjectTilePlan {
  prompt: string
  resolvedModel: string
  /** Resolved route: direct opt-in or fallback after a failed masked edit. */
  mode: SubjectTileMode
  modeSource: SubjectInsertRoute["source"]
  modeFile?: string
  tiles: SubjectTileCandidate[]
  durationMs: number
}

export interface InsertSubjectInput {
  /** Original base image (must not already be a composite). */
  from: string
  /** Target base mask (defaults to the conventional sibling mask for `from`). */
  mask?: string
  /** Chosen standalone subject tile generated by comfy_subject_tile. */
  tile: string
  /** Short subject name for the SAM3 prompt on the tile, e.g. "manta ray". */
  subject: string
  /** Optional route marker: true when using the opt-in direct subject-tile path (#44). */
  direct?: boolean
  /** Optional precomputed white-on-black subject mask on the tile (skips segmentation). */
  subjectMask?: string
  /** Segmentation engine when auto-segmenting the tile; default "sam3". */
  engine?: string
  threshold?: number
  refineIterations?: number
  flip?: CompositeFlip | "none"
  rotate?: number
  feather?: number
  path?: string
  autoStart?: boolean
  signal?: AbortSignal
}

export interface InsertSubjectResult extends CompositeResult {
  subject: string
  subjectMask: string
  subjectMaskOverlay?: string
  subjectPixels: number
  subjectMaskPercent: number
  targetBox: CropBox
  baseMask: string
  tile: string
  tilePrompt?: string
  tileModel?: string
  tileSeed?: number
  directSubjectTile?: boolean
}

export interface MaskShape {
  /** box and rectangle are aliases; polygon uses points. */
  type: "box" | "rectangle" | "ellipse" | "polygon"
  /** add paints white (default); subtract paints black. */
  op?: "add" | "subtract"
  x?: number
  y?: number
  width?: number
  height?: number
  /** Polygon vertices as [x, y] pairs or {x, y} objects (at least 3). */
  points?: Array<[number, number] | { x: number; y: number }> | number[][]
}

export interface NormalizedMaskShape {
  type: "box" | "ellipse" | "polygon"
  op: "add" | "subtract"
  x?: number
  y?: number
  width?: number
  height?: number
  points?: Array<[number, number]>
}

export interface MaskInput {
  /** Source render the mask will apply to; defines mask width/height. */
  from: string
  /** Optional existing mask PNG to start from (same size as source). */
  base?: string
  /** Additional mask PNGs OR'd into the result (same size as source; thresholded to pure white). */
  union?: string[]
  /** Shapes drawn in order; default empty allowed when `base`/`union` is given. */
  shapes?: MaskShape[]
  invert?: boolean
  grow?: number
  feather?: number
  /** Save a red translucent preview `<mask>-overlay.png`. Default true. */
  overlay?: boolean
  /** Output mask path; defaults to `<source-dir>/<source-stem>_mask.png`. */
  path?: string
}

export interface MaskResult {
  path: string
  from: string
  overlay?: string
  width: number
  height: number
  maskPixels: number
  /** Pixel bounds of the final white area (width/height spans; when non-empty). */
  bounds?: { x: number; y: number; width: number; height: number }
  warnings?: string[]
  shapes: number
  invert: boolean
  grow: number
  feather: number
  durationMs: number
}

/** Flag shapes that extend past the image (often mistaking corner/right-bottom coordinates for width/height). */
export function maskShapeWarnings(
  shapes: NormalizedMaskShape[],
  imageWidth: number,
  imageHeight: number,
): string[] {
  const warnings: string[] = []
  shapes.forEach((shape, index) => {
    if (shape.type === "polygon") {
      const points = shape.points ?? []
      if (points.some(([x, y]) => x < 0 || y < 0 || x > imageWidth || y > imageHeight)) {
        warnings.push(
          `shape ${index + 1} (polygon) has points outside the ${imageWidth}x${imageHeight} image; check that absolute corners/points are inside 0..${imageWidth - 1} x 0..${imageHeight - 1}`,
        )
      }
      return
    }
    const x = Math.round(Number(shape.x ?? 0))
    const y = Math.round(Number(shape.y ?? 0))
    const w = Math.round(Number(shape.width ?? 0))
    const h = Math.round(Number(shape.height ?? 0))
    if (x < 0 || y < 0 || x + w > imageWidth || y + h > imageHeight) {
      warnings.push(
        `shape ${index + 1} (${shape.type}) extends outside the ${imageWidth}x${imageHeight} image (requested x=${x}..${x + w}, y=${y}..${y + h}). If the user gave absolute corners x1,y1,x2,y2 like "from 100, 225, 550, 375", convert to x=x1, y=y1, width=x2-x1, height=y2-y1 — do NOT pass x2/y2 as width/height.`,
      )
    }
  })
  return warnings
}

export interface SegmentPoint {
  x: number
  y: number
}

export interface SegmentInput {
  /** Source render to segment. */
  from: string
  /** Segmentation backend: "sam3" (default native SAM3.1) or "grounding-sam2" (fallback GroundingDINO text→boxes + SAM2). */
  engine?: string
  /** Text description of the object/region (e.g. "beach ball"). Required for grounding-sam2. */
  prompt?: string
  /** Optional single bounding-box hint in source pixels. */
  bbox?: CropBox
  /** Optional multiple bounding-box hints (union / per-box segmentation). */
  bboxes?: CropBox[]
  positivePoints?: SegmentPoint[]
  negativePoints?: SegmentPoint[]
  threshold?: number
  refineIterations?: number
  individualMasks?: boolean
  /** Output mask path; defaults to <source-dir>/<source-stem>_mask.png (with -01.. for multiple masks). */
  path?: string
  /** Save a red translucent preview <mask>-overlay.png. Default true. */
  overlay?: boolean
  autoStart?: boolean
  signal?: AbortSignal
}

export interface SegmentMaskResult {
  path: string
  overlay?: string
  width: number
  height: number
  maskPixels: number
}

export interface SegmentDetection {
  label: string
  score: number
  box: CropBox
}

export interface SegmentResult {
  from: string
  promptId: string
  modelFile: string
  /** Backend used: "sam3" (default) or "grounding-sam2" fallback. */
  engine?: "sam3" | "grounding-sam2"
  prompt?: string
  threshold: number
  refineIterations: number
  individualMasks: boolean
  masks: SegmentMaskResult[]
  /** GroundingDINO detections used by the grounding-sam2 fallback. */
  detections?: SegmentDetection[]
  durationMs: number
}

export interface SegmentGraphOptions {
  /** Uploaded image name inside ComfyUI's input directory. */
  image: string
  prompt?: string
  bboxes?: CropBox[]
  positivePoints?: SegmentPoint[]
  negativePoints?: SegmentPoint[]
  threshold?: number
  refineIterations?: number
  individualMasks?: boolean
  width: number
  height: number
  modelFile?: string
}

export interface EditInput {
  /** Source render: PNG path (or its .png.json), relative to `sessionDir`, or "last". */
  from: string
  /** Optional: the source's recorded prompt is used when omitted. */
  prompt?: string
  negativePrompt?: string
  /** Optional filename slug; defaults to the source slug or derived prompt slug. */
  slug?: string
  model?: string
  modelFile?: string
  /** Denoise strength, 0.05–0.95. Low keeps the image, high redraws more. */
  strength?: number
  steps?: number
  /** White-on-black mask PNG; white areas are re-drawn. */
  mask?: string
  /** Rectangular mask in source pixels, as an alternative to a mask PNG. */
  maskBox?: { x: number; y: number; width: number; height: number }
  /** Multiple rectangular mask regions (union), alternative to mask/mask_box. */
  maskBoxes?: CropBox[]
  maskInvert?: boolean
  maskGrow?: number
  maskFeather?: number
  style?: string
  negativePreset?: string
  loras?: LoraSpec[]
  /** ControlNet guide image (SDXL); locks structure/line art during the edit. */
  controlImage?: string
  /** ControlNet strength, 0–2. Default 1. */
  controlStrength?: number
  /** Exact ControlNet file in models/controlnet; auto-picks scribble/lineart. */
  controlModel?: string
  sampler?: string
  scheduler?: string
  cfg?: number
  shift?: number
  signal?: AbortSignal
  seed?: number
  seedFrom?: string
  path?: string
  autoStart?: boolean
  /** Opt-in per-call subject-tile route (#44): true skips masked edit, false overrides direct config for a deliberate masked edit. */
  preferSubjectTile?: boolean
  /** Internal output mode: regular edit or prompt-free remove candidate. */
  mode?: "edit" | "remove"
  /** Internal batch position for multi-candidate remove/edit output naming. */
  batchIndex?: number
  batchCount?: number
  batchStamp?: number
}

export interface RemoveInput {
  from: string
  /** Model family id; default sdxl-inpaint, pass flux3 for FLUX 3 masked removal. */
  model?: string
  /** Optional override for the built-in background-continuation fill prompt. */
  prompt?: string
  /** Optional override for the built-in removal negatives. */
  negativePrompt?: string
  slug?: string
  mask?: string
  maskBox?: { x: number; y: number; width: number; height: number }
  maskBoxes?: CropBox[]
  maskInvert?: boolean
  maskGrow?: number
  maskFeather?: number
  strength?: number
  steps?: number
  seed?: number
  seedFrom?: string
  count?: number
  modelFile?: string
  sampler?: string
  scheduler?: string
  cfg?: number
  signal?: AbortSignal
  path?: string
  autoStart?: boolean
}

export interface EditResult {
  path: string
  from: string
  model: string
  /** Effective prompt used (explicit or inherited from the source). */
  prompt: string
  promptId: string
  seed: number
  width: number
  height: number
  steps: number
  strength: number
  masked: boolean
  durationMs: number
  style?: string
  negativePreset?: string
  loras?: ResolvedLora[]
  /** ControlNet applied to this edit. */
  control?: { image: string; model: string; strength: number }
  /** Output mode: regular edit or prompt-free remove. */
  kind?: "edit" | "remove"
  /** 1-based position and total for multi-candidate remove calls. */
  batchIndex?: number
  batchCount?: number
  seedFrom?: string
  /** Which mask was used, if any. `auto` means found by filename convention. */
  mask?:
    | { kind: "box"; x: number; y: number; width: number; height: number }
    | { kind: "boxes"; boxes: CropBox[] }
    | { kind: "file"; path: string; auto: boolean }
}

/** Metadata written next to (and inside) every render. */
export interface RenderMetadata {
  version: 1
  createdAt: number
  file: string
  prompt: string
  negativePrompt: string
  model: string
  modelLabel: string
  /** Exact UNET/checkpoint file requested for this run, if overridden. */
  modelFile?: string
  /** Filename slug (prompt-derived or explicit). */
  slug?: string
  /** User prompt before style tokens were applied. */
  basePrompt?: string
  /** True when the prompt was rewritten by the local upsampler. */
  enhanced?: boolean
  /** Non-fatal warnings about the chosen model/style combination. */
  warnings?: string[]
  /** Aspect and style presets used for this render. */
  aspect?: string
  style?: string
  negativePreset?: string
  /** LoRA chain used for this render. */
  lora?: ResolvedLora[]
  /** ControlNet used for this render. */
  control?: { image: string; model: string; strength: number }
  /** Multi-view frame set and label. */
  frameSet?: string
  frameLabel?: string
  /** 1-based index and total when one call produced several images. */
  batchIndex?: number
  batchCount?: number
  /** Reference images used to guide identity/product consistency. */
  reference?: string[]
  /** Present on standalone subject tiles from comfy_subject_tile (#44). */
  subjectTile?: {
    mode: SubjectTileMode
    modeSource: SubjectInsertRoute["source"]
    modeFile?: string
  }
  seed: number
  width: number
  height: number
  steps: number
  sampler: string
  scheduler: string
  cfg?: number
  shift?: number
  promptId: string
  durationMs: number
  /** "generate" (default), "upscale", "edit", "remove", "pixelate", "posterize", "crop" or "composite". */
  kind?: "generate" | "upscale" | "edit" | "remove" | "pixelate" | "posterize" | "crop" | "composite"
  /** Present on upscaled files. */
  upscale?: { model: string; from: string; factor: number; tiled?: boolean }
  /** Present on pixelated files. */
  pixelate?: { from: string; size: number; colors: number; scale: number; dither: boolean }
  /** Present on posterized files. */
  posterize?: { from: string; levels: number; colors: number; dither: boolean; preserveEdges: boolean }
  /** Present on cropped/scaled files. */
  crop?: {
    from: string
    box: { x: number; y: number; width: number; height: number }
    outputWidth: number
    outputHeight: number
    aspect?: string
    anchor?: string
  }
  /** Present on composited files: base + placed layer images with optional masks/feather. */
  composite?: {
    from: string
    /** Final output dimensions when resized/split from the base source size. */
    width?: number
    height?: number
    fit?: CompositeFit
    anchor?: CropAnchor
    anchorX?: number
    anchorY?: number
    split?: CompositeSplitLayout
    baseBox?: { x: number; y: number; width: number; height: number }
    layers: Array<{
      image: string
      box: { x: number; y: number; width: number; height: number }
      mask?: string
      clipMask?: string
      fit?: CompositeFit
      anchor?: CropAnchor
      anchorX?: number
      anchorY?: number
      flip?: CompositeFlip
      rotate?: number
      feather: number
    }>
    /** Tone statistics for the final canvas and split seam diagnostics. */
    tone?: CompositeToneReport
    /** Present when created by comfy_insert_subject (#43). */
    insert?: CompositeInsertInfo
  }
  /** Present on edited files: what changed and how much. */
  edit?: {
    from: string
    strength: number
    mask?:
      | { kind: "box"; x: number; y: number; width: number; height: number }
      | { kind: "boxes"; boxes: CropBox[] }
      | { kind: "file"; path: string; auto?: boolean }
    invert?: boolean
    grow?: number
    feather?: number
  }
}

/** What can be recovered about a render, and from where. */
export interface RenderInfo {
  path: string
  file: string
  mtimeMs: number
  seed?: number
  prompt?: string
  negativePrompt?: string
  model?: string
  modelFile?: string
  slug?: string
  width?: number
  height?: number
  steps?: number
  /** Style/aspect presets recorded with the render. */
  style?: string
  aspect?: string
  negativePreset?: string
  /** LoRA chain recorded with the render. */
  lora?: ResolvedLora[]
  /** ControlNet recorded with the render. */
  control?: { image: string; model: string; strength: number }
  /** Multi-view frame set and label. */
  frameSet?: string
  frameLabel?: string
  /** Reference images recorded with the render. */
  reference?: string[]
  /** Non-fatal warnings recorded with the render. */
  warnings?: string[]
  /** Route used when generated by comfy_subject_tile (#44). */
  subjectTile?: RenderMetadata["subjectTile"]
  /** Present on upscaled files; absent means a generated render. */
  kind?: "generate" | "upscale" | "edit" | "remove" | "pixelate" | "posterize" | "crop" | "composite"
  /** Present on upscaled files: what produced them. */
  upscale?: { model: string; from: string; factor: number; tiled?: boolean }
  /** Present on pixelated files. */
  pixelate?: RenderMetadata["pixelate"]
  /** Present on posterized files. */
  posterize?: RenderMetadata["posterize"]
  /** Present on cropped/scaled files. */
  crop?: RenderMetadata["crop"]
  /** Present on composited files. */
  composite?: RenderMetadata["composite"]
  /** Present on edited files. */
  edit?: RenderMetadata["edit"]
  /** Which source supplied the fields: sidecar/PNG metadata, ComfyUI's graph, or the filename. */
  source: "metadata" | "comfyui" | "filename"
}

export type Progress = (status: string) => Promise<void> | void

const DEFAULTS = {
  baseUrl: "http://127.0.0.1:8188",
  logFile: join(tmpdir(), "opencode-comfyui.log"),
}

/** Default auto-stop delay after the last ComfyUI activity. */
export const DEFAULT_IDLE_TIMEOUT_MINUTES = 15

/** Convert a minutes value (env/config) into milliseconds; 0 or invalid disables. */
export function idleTimeoutMsFrom(minutes: unknown): number {
  const value = Number(minutes)
  return Number.isFinite(value) && value > 0 ? Math.round(value * 60_000) : 0
}

/** Common checkout locations, used when neither the environment nor comfy.json says. */
export function candidateHomes(platform = process.platform, home = homedir()): string[] {
  const p = platform === "win32" ? win32 : posix
  const list = [
    p.join(home, "AI_Workspace", "ComfyUI_project", "ComfyUI"),
    p.join(home, "ComfyUI"),
    p.join(home, "comfyui"),
    p.join(home, "Projects", "ComfyUI"),
    p.join(home, "src", "ComfyUI"),
  ]
  if (platform === "win32") {
    list.push(
      p.join(home, "source", "repos", "ComfyUI"),
      p.join(home, "Documents", "ComfyUI"),
      "C:\\ComfyUI",
    )
  } else if (platform === "darwin") {
    list.push(p.join(home, "Documents", "ComfyUI"))
  } else {
    list.push("/opt/ComfyUI")
  }
  return list
}

/** Python interpreter candidates for a checkout, per platform. */
export function pythonCandidates(home: string, platform = process.platform): string[] {
  if (platform === "win32") {
    const p = win32
    return [
      p.join(home, "..", "venv", "Scripts", "python.exe"),
      p.join(home, "venv", "Scripts", "python.exe"),
      p.join(home, ".venv", "Scripts", "python.exe"),
    ]
  }
  const p = posix
  return [
    p.join(home, "..", "venv", "bin", "python"),
    p.join(home, "venv", "bin", "python"),
    p.join(home, ".venv", "bin", "python"),
  ]
}

function pathApi(platform: string) {
  return platform === "win32" ? win32 : posix
}

function normalizeCommandPath(command: string, platform: string): string {
  const normalized = command.replace(/\\/g, "/")
  return platform === "win32" ? normalized.toLowerCase() : normalized
}

/** Whether a process command line points at this checkout or port. */
export function matchesServerCommand(
  command: string,
  main: string,
  port: string,
  platform = process.platform,
): boolean {
  const cmd = normalizeCommandPath(command, platform)
  const target = normalizeCommandPath(main, platform)
  if (cmd.includes(target)) return true
  return /main\.py/.test(cmd) && (cmd.includes(`--port ${port}`) || cmd.includes(`--port=${port}`))
}

export function parsePsProcesses(output: string): Array<{ pid: number; command: string }> {
  const rows: Array<{ pid: number; command: string }> = []
  for (const line of output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/)
    if (match) rows.push({ pid: Number(match[1]), command: match[2] })
  }
  return rows
}

export function parseWindowsProcessList(output: string): Array<{ pid: number; command: string }> {
  const text = output.replace(/^\uFEFF/, "").trim()
  if (!text) return []
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows
    .filter((row) => row && Number.isFinite(Number(row.ProcessId)))
    .map((row) => ({
      pid: Number(row.ProcessId),
      command: typeof row.CommandLine === "string" ? row.CommandLine : "",
    }))
    .filter((row) => row.command)
}

/** Optional ~/.config/opencode/comfy.json. Environment variables still win. */
interface UserConfig {
  home?: string
  python?: string
  url?: string
  baseUrl?: string
  log?: string
  startTimeoutMs?: number
  generationTimeoutMs?: number
  idleTimeoutMinutes?: number
  keepComfyOutput?: boolean
}

export function opencodeConfigDir(): string {
  const explicit = process.env.OPENCODE_CONFIG_DIR
  if (explicit) return expandHome(explicit)
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
}

export function configFilePath(): string {
  return join(opencodeConfigDir(), "comfy.json")
}

function expandHome(value: string): string {
  if (value === "~") return homedir()
  if (value.startsWith("~/")) return join(homedir(), value.slice(2))
  return value
}

function readUserConfig(): { config: UserConfig; error?: string } {
  const path = configFilePath()
  if (!existsSync(path)) return { config: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as UserConfig | null
    return { config: parsed ?? {} }
  } catch (error) {
    return { config: {}, error: `${path}: ${(error as Error).message}` }
  }
}

function detectHome(): string {
  const candidates = candidateHomes()
  const found = candidates.find((candidate) => existsSync(join(candidate, "main.py")))
  return found ?? candidates[0]
}

function detectPython(home: string): string {
  const candidates = pythonCandidates(home)
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

/**
 * Resolve configuration. Precedence: environment > comfy.json > auto-detection.
 * Never throws: a missing checkout is reported by comfy_status / comfy_generate.
 */
export function loadConfig(): ComfyConfig {
  const env = process.env
  const { config, error } = readUserConfig()

  let home: string
  let source: ConfigSource
  if (env.COMFYUI_HOME) {
    home = expandHome(env.COMFYUI_HOME)
    source = "env"
  } else if (config.home) {
    home = expandHome(config.home)
    source = "config"
  } else {
    home = detectHome()
    source = "auto"
  }

  const python = env.COMFYUI_PYTHON
    ? expandHome(env.COMFYUI_PYTHON)
    : config.python
      ? expandHome(config.python)
      : detectPython(home)

  const keepEnv = env.COMFYUI_KEEP_OUTPUT
  const keepOutput = keepEnv
    ? /^(1|true|yes|on)$/i.test(keepEnv)
    : (config.keepComfyOutput ?? false)

  return {
    home,
    python,
    baseUrl: (env.COMFYUI_URL || config.url || config.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, ""),
    logFile: env.COMFYUI_LOG || config.log || DEFAULTS.logFile,
    startTimeoutMs: Number(env.COMFYUI_START_TIMEOUT_MS || config.startTimeoutMs || 180_000),
    generationTimeoutMs: Number(
      env.COMFYUI_GENERATION_TIMEOUT_MS || config.generationTimeoutMs || 900_000,
    ),
    idleTimeoutMs: idleTimeoutMsFrom(
      env.COMFYUI_IDLE_TIMEOUT_MINUTES ?? config.idleTimeoutMinutes ?? DEFAULT_IDLE_TIMEOUT_MINUTES,
    ),
    keepOutput,
    source,
    configError: error,
  }
}

/**
 * Detect attempts to call ComfyUI's raw HTTP API directly from shell commands or
 * Code Mode snippets. Used by plugin hooks to redirect local models back to the
 * comfy_* tools instead of hand-built workflow JSON / curl / Python requests.
 */
export function detectRawComfyApiAttempt(
  text: string,
  baseUrl = "http://127.0.0.1:8188",
): string | undefined {
  if (!text) return undefined
  let port = "8188"
  let hostname = "127.0.0.1"
  try {
    const url = new URL(baseUrl)
    if (url.port) port = url.port
    if (url.hostname) hostname = url.hostname.toLowerCase()
  } catch {
    // keep defaults
  }
  const escapedHost = hostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const targetHosts = [escapedHost, "localhost", "0\\.0\\.0\\.0", "\\[::1\\]"]
    .filter((value, index, list) => value && list.indexOf(value) === index)
    .join("|")
  const targetRe = new RegExp(`(?:${targetHosts}):${port}(?![0-9])`, "i")
  const hasTarget = targetRe.test(text) || new RegExp(`:${port}/`, "i").test(text)
  if (!hasTarget) return undefined
  const shellClient = /(?:^|[\s;&|(])(?:curl|wget|httpie|http)\s/i.test(text)
  const codeClient =
    /\b(?:requests|httpx|urllib\.request|urllib3|http\.client|aiohttp|axios|got|node-fetch)\b[\s\S]{0,240}(?:\b(?:get|post|put|patch|delete|request|urlopen|ClientSession|Session)\b)/i.test(
      text,
    ) ||
    /\bfetch\s*\(/i.test(text) ||
    /\bInvoke-(?:WebRequest|RestMethod)\b/i.test(text)
  const apiPath =
    /\/(?:prompt|history|queue|interrupt|object_info|system_stats|view|upload\/image|image|embeddings|extensions|userdata)\b/i.test(
      text,
    )
  if (!shellClient && !codeClient && !apiPath) return undefined
  return (
    "Blocked raw ComfyUI API usage. Do not use curl, Python requests, fetch, raw /prompt workflow JSON, manual model paths, or launch ComfyUI yourself. " +
    "Use the comfy_* plugin tools in Code Mode instead, e.g. await tools.comfy_generate({ prompt, model, width, height }); " +
    "call search({ query: 'comfy_generate' }) or comfy_status if unsure, and retry the documented tool after an error rather than pivoting to raw HTTP/Python."
  )
}

/** Where the default output directory came from. */
export type OutputSource = "project-local" | "project" | "env" | "default"

/**
 * Extract the newest user message text from an OpenCode session context
 * message list. Supports string content or typed text parts; returns undefined
 * when the list has no usable user text.
 */
export function latestUserMessageText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as {
      role?: unknown
      content?: unknown
    }
    if (!message || message.role !== "user") continue
    if (typeof message.content === "string" && message.content.trim()) return message.content.trim()
    if (Array.isArray(message.content)) {
      const text = message.content
        .map((part) => {
          const entry = part as { type?: unknown; text?: unknown }
          return entry?.type === "text" && typeof entry.text === "string" ? entry.text : ""
        })
        .filter(Boolean)
        .join("\n")
        .trim()
      if (text) return text
    }
  }
  return undefined
}

/**
 * True when a user follow-up to a masked comfy_edit looks like a correction or
 * rejection of the result (too big/small, outside mask, floating, missing,
 * wrong style/position, blob, etc.). Used to lock the request onto the
 * subject-tile fallback instead of another masked edit.
 */
export function isMaskedEditCorrectionText(text: string | undefined): boolean {
  if (!text) return false
  const t = text.trim().toLowerCase()
  if (!t) return false
  if (/\b(?:no|nope|wrong|incorrect|unhappy|disappointed)\b/.test(t)) return true
  if (
    /\b(?:not\s+(?:right|correct|good|what|as\s+asked|fitting|on\s+the|on\s+horizon)|doesn'?t\s+(?:fit|look|work)|does\s+not\s+(?:fit|look|work)|didn'?t\s+work|did\s+not\s+work)\b/.test(
      t,
    )
  ) {
    return true
  }
  if (/\btoo\s+(?:big|large|small|tiny|tall|short|wide|narrow|high|low|far|close|much|many)\b/.test(t)) {
    return true
  }
  return /\b(?:outside|beyond|overflows?|spill(?:s|ing)?|floating|floats?|in\s+the\s+air|missing|empty|blank|blob|artifact|thin\s+line|misfit|misplaced|looks?\s+off|keeps?\s+\w+|still\s+\w+|should\s+(?:fit|sit|be)|try\s+again|retry|instead|smaller|larger|bigger|fix\s+(?:it|the)|undo|start\s+over)\b/.test(
    t,
  )
}

export type ImageTurnGuardMode = "show-only" | "preview-only" | "read-only" | null

/** Image-producing/mutating plugin tools that must not auto-chain in one turn. */
export const IMAGE_ACTION_TOOLS = [
  "comfy_generate",
  "comfy_composite",
  "comfy_edit",
  "comfy_remove",
  "comfy_reference",
  "comfy_upscale",
  "comfy_pixelate",
  "comfy_posterize",
  "comfy_crop",
  "comfy_mask",
  "comfy_segment",
  "comfy_subject_tile",
  "comfy_insert_subject",
] as const

/** True when the user explicitly tells the model to stop, wait, or not act. */
function stopOrRefusalText(t: string): boolean {
  if (
    /\b(?:please\s+)?stop\s+(?:it|that|now|please|inserting|recreating|generating|editing|masking|everything|doing|making|changing|again)\b/.test(
      t,
    ) ||
    /(?:^|[.!?\n])\s*(?:please\s+|ok(?:ay)?\s+|hey\s+|you\s+)?stop\s*(?:[.!?]|$)/m.test(t)
  ) {
    return true
  }
  if (
    /\b(?:don['’]?t|do\s+not)\s+(?:insert|generate|create|make|edit|remove|mask|segment|composite|upscale|crop|pixelate|posterize|run|call|touch|do\s+(?:it|that|anything))\b/.test(
      t,
    )
  ) {
    return true
  }
  if (
    /\b(?:no\s+(?:more\s+)?(?:inserting|generating|recreating|making|changes|actions)|(?:i\s+)?(?:did\s+not|didn['’]t|never)\s+ask(?:ed)?|not\s+asking\s+for|not\s+what\s+i\s+asked|hold\s+on|not\s+yet|leave\s+it(?:\s+as\s+is)?|don['’]?t\s+do\s+anything|do\s+nothing|no\s+action|cancel|never\s*mind|enough)\b/.test(
      t,
    )
  ) {
    return true
  }
  if (/^\s*(?:wait(?:\s+(?:for\s+me|a\s+(?:second|minute)|please))?|no(?:,?\s*thanks?)?|nope)[\s.!?]*$/.test(t)) {
    return true
  }
  return false
}

/** True when the user is asking to see an existing output rather than run a new action. */
function showExistingImageText(t: string): boolean {
  // Coordinate-grid requests intentionally use comfy_mask({ grid: true }).
  if (/\b(?:grid|coordinate\s+grid)\b/.test(t)) return false
  if (/\b(?:show|display|view)\b/.test(t)) return true
  if (/\blet\s+me\s+(?:see|look\s+at)\b/.test(t)) return true
  if (/\bwhat\s+(?:does|do)\b[\s\S]{0,60}\blook\s+like\b/.test(t)) return true
  return /\blook\s+at\s+(?:the\s+)?(?:image|result|tile|mask|preview|option)\b/.test(t)
}

function explicitImageActionVerb(t: string): boolean {
  return /\b(?:generate|create|make|edit|remove|delete|erase|mask|segment|insert|composite|combine|split|upscale|crop|pixelate|posterize|place|paste|put|render|draw|paint|regenerate|recreate|retry|apply|fix|redo|adjust|change|go\s+ahead|do\s+it|run\s+it|proceed|confirm(?:ed)?)\b/.test(
    t,
  )
}

/** True when an imperative action request appears outside a refusal clause. */
function positiveActionRequestText(t: string): boolean {
  return /(?:^|[.!?;:\n]\s*|\b(?:please|now|then|and|also|just|only|can\s+you|could\s+you|go\s+ahead\s+and)\s+)(?:generate|create|make|edit|remove|delete|erase|mask|segment|insert|composite|combine|split|upscale|crop|pixelate|posterize|place|paste|put|render|draw|paint|regenerate|recreate|retry|apply)\b/.test(
    t,
  )
}

function discussionOnlyText(t: string): boolean {
  if (explicitImageActionVerb(t)) return false
  return /\b(?:what\s+do\s+you\s+think|your\s+thoughts|your\s+opinion|which\s+(?:one|tile|option|image)|what\s+(?:are\s+the\s+)?(?:options|next\s+steps)|what(?:'s|\s+is)\s+next|what\s+would\s+you\s+(?:do|suggest|recommend)|tell\s+me\s+(?:about\s+)?(?:the\s+options|your\s+thoughts|what\s+you\s+think)|does\s+(?:this|it|that)\s+look\s+(?:good|right|ok)|looks\s+(?:good|fine|ok)|(?:i(?:'m|\s+am)?|which\s+i|i'm)\s+aware|just\s+(?:noting|saying|mentioning)|for\s+your\s+information|fyi)\b/.test(
    t,
  )
}

/**
 * Classify a user turn that asks to see/propose a comfy_* tool call. By default
 * such a turn is show-only; an explicit "Then call ... preview: true" allows
 * only a preview dry run. Turns that ask to view an existing image, stop, or
 * complain/refuse without requesting an action are read-only: no image tools
 * may run (comfy_show/comfy_list/comfy_metadata remain available).
 */
export function classifyImageTurnGuard(text: string | undefined): ImageTurnGuardMode {
  if (!text) return null
  const t = text.toLowerCase()

  // Explicit proposal requests for a comfy_* tool call take precedence.
  if (/\bcomfy_[a-z_]+\b/.test(t)) {
    const showVerb = /\b(?:show|display|print|write|draft|give|propose)\b/.test(t)
    const within = /\b(?:show|display|print|write|draft|give|propose)\b[\s\S]{0,120}\bcomfy_[a-z_]+\b/.test(t)
    const callWord = /\b(?:tool\s+call|call|command|arguments|args|invocation)\b/.test(t)
    if (showVerb && (within || callWord)) {
      const hasPreview = /\bpreview\s*[:=]\s*true\b/.test(t)
      const thenCall = /\bthen\s+(?:call|run|execute|use)\b|\b(?:run|execute)\s+the\s+preview\b/.test(t)
      if (hasPreview && thenCall) return "preview-only"
      const forbidden =
        /\b(?:do\s+not\s+(?:run|execute|generate|composite|call)|don['’]t\s+(?:run|execute|generate|composite|call)|wait\s+for\s+(?:my|the\s+user)|stop|only\s+show|just\s+show|show\s+only)\b/.test(t) ||
        /\bdo\s+not\s+run\b|\bdon['’]t\s+run\b/.test(t)
      const explicitRun = /\b(?:go\s+ahead|run\s+it|execute\s+it|please\s+(?:run|execute)|approved[, :]|do\s+it|proceed)\b/.test(t)
      if (forbidden || !explicitRun) return "show-only"
      return null
    }
  }

  if (stopOrRefusalText(t) && !positiveActionRequestText(t)) return "read-only"
  if (showExistingImageText(t)) return "read-only"
  if (discussionOnlyText(t)) return "read-only"
  return null
}

/** Short replies that approve a concrete tool call the assistant just showed/offered. */
export function shortApprovalText(text: string | undefined): boolean {
  if (!text) return false
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[.!?,]+$/g, "")
  return /^(?:yes|yep|yeah|ok|okay|sure|go|go\s+ahead|go\s+for\s+it|do\s+it|run\s+it|execute\s+it|confirm(?:ed)?(?:\s+for\s+(?:the\s+)?final(?:\s+result)?)?|approve(?:d)?|proceed|please\s+do|please\s+proceed|sounds\s+good|apply\s+it|insert\s+it|do\s+that|make\s+it\s+so)$/.test(
    t,
  )
}

/** True when the current user message explicitly authorizes inserting the chosen tile. */
export function explicitInsertRequestText(text: string | undefined): boolean {
  if (!text) return false
  if (classifyImageTurnGuard(text) === "read-only") return false
  if (shortApprovalText(text)) return true
  const t = text.toLowerCase().trim()
  if (
    /\b(?:should\s+(?:we|i)|do\s+you\s+think|could\s+we|would\s+it\s+be|what\s+if\s+we|is\s+it\s+(?:ok|okay|safe|better)|ready\s+to\s+insert)\b/.test(
      t,
    ) &&
    /\?\s*$/.test(t)
  ) {
    return false
  }
  if (/\b(?:insert|inserting|paste|composite|compositing)\b/.test(t)) return true
  if (/\b(?:place|put|drop)\b[\s\S]{0,40}\b(?:it|tile|subject|kayak(?:er)?|person|character|object|image|into|onto)\b/.test(t)) {
    return true
  }
  if (/\badd\s+(?:it|this|that|the\s+(?:tile|subject|kayak(?:er)?|person|character|object))\b/.test(t)) return true
  if (/\b(?:apply|use)\s+(?:it|this|that|the\s+(?:tile|subject))\b/.test(t)) return true
  return false
}

/** True when the current user message explicitly asks for (new) subject-tile candidates. */
export function explicitSubjectTileRequestText(text: string | undefined): boolean {
  if (!text) return false
  if (classifyImageTurnGuard(text) === "read-only") return false
  if (shortApprovalText(text)) return true
  const t = text.toLowerCase().trim()
  if (
    /\b(?:should\s+(?:we|i)|do\s+you\s+think|could\s+we|would\s+it\s+be|what\s+if\s+we)\b/.test(
      t,
    ) &&
    /\?\s*$/.test(t)
  ) {
    return false
  }
  if (/\b(?:regenerate|recreate)\b[\s\S]{0,60}\b(?:tiles?|candidates?|variations?)\b/.test(t)) return true
  if (/\b(?:generate|create|make|render|produce)\b[\s\S]{0,60}\b(?:tiles?|candidates?|variations?)\b/.test(t)) return true
  if (/\b(?:another|new|different|fresh|more)\s+(?:seed|tiles?|candidates?)\b/.test(t)) return true
  if (
    /\b(?:subject[- ]?tiles?|masking\s+fallback|subject[- ]?tile\s+fallback|fallback)\b/.test(t) &&
    /\b(?:run|use|try|start|switch|generate|create|make|go)\b/.test(t)
  ) {
    return true
  }
  if (/\btry\s+again\b/.test(t)) return true
  return false
}

/** True when the current user message asks to add/replace a subject in the scene. */
export function explicitSubjectAdditionRequestText(text: string | undefined): boolean {
  if (!text) return false
  if (classifyImageTurnGuard(text) === "read-only") return false
  const t = text.toLowerCase().trim()
  if (
    /\b(?:should\s+(?:we|i)|do\s+you\s+think|could\s+we|would\s+it\s+be|what\s+if\s+we)\b/.test(
      t,
    ) &&
    /\?\s*$/.test(t)
  ) {
    return false
  }
  if (
    /\b(?:add|replace|put|place|insert|drop|bring|create|generate|make)\b[\s\S]{0,80}\b(?:subject|kayak(?:er)?|person|character|object|animal|figure|face|logo|item|turtle|bird|tree|boat|vehicle|creature|it)\b/.test(
      t,
    )
  ) {
    return true
  }
  if (
    /\b(?:add|replace|put|place|drop|bring|create|generate|make)\b[\s\S]{0,40}\b(?:a|an|the|this|that|my)\s+(?!new\b|another\b|mask\b|image\b|background\b|scene\b|picture\b|tile\b|candidate\b|photo\b)[a-z][a-z-]{2,}\b/.test(
      t,
    )
  ) {
    return true
  }
  return /\b(?:add|replace|put|place)\b[\s\S]{0,60}\b(?:in|into|onto|on|inside)\s+(?:the\s+)?(?:mask|masked\s+area|scene|image|landscape|river|photo|picture)\b/.test(
    t,
  )
}

/** How many image actions a single user message explicitly asks for (default 1). */
export function imageTurnActionAllowance(text: string | undefined): number {
  if (!text) return 1
  const t = text.toLowerCase()
  const mentioned = new Set<string>()
  for (const tool of IMAGE_ACTION_TOOLS) {
    if (new RegExp(`\\b${tool}\\b`, "g").test(t)) mentioned.add(tool)
  }
  let allowance = Math.max(1, mentioned.size)
  if (
    /\b(?:generate|create|make)\b[\s\S]{0,80}\b(?:both|two\s+(?:halves|images|banners|views)|top.{0,24}bottom|all\s+(?:halves|steps|images))\b/.test(
      t,
    ) ||
    /\b(?:then|and)\s+(?:composite|split|merge|combine|insert)\b/.test(t)
  ) {
    allowance = Math.max(allowance, 2)
  }
  return Math.min(allowance, 6)
}

/** True when the user explicitly asked to remove/delete/erase something. */
export function explicitRemovalRequestText(text: string | undefined): boolean {
  return Boolean(text && /\b(?:remove|delete|erase|clear|get\s+rid\s+of)\b/i.test(text))
}

export interface OutputConfig {
  dir: string
  source: OutputSource
  /** Project file that supplied outputDir, if any. */
  file?: string
  /** Parse/validation problems; the next precedence level was used. */
  error?: string
}

export interface StylePackConfig {
  /** LoRA file name inside ComfyUI's models/loras. */
  lora?: string
  strength?: number
  strengthClip?: number
}

export interface ResolvedStylePack {
  style: string
  lora: string
  strength: number
  strengthClip: number
  file: string
  source: "project-local" | "project"
}

export interface LoraSpec {
  name: string
  strength?: number
  strengthClip?: number
}

export interface ResolvedLora {
  name: string
  strength: number
  strengthClip: number
}

interface ProjectConfig {
  outputDir?: string
  slugMaxLength?: number
  subjectTileMode?: string
  stylePacks?: Record<string, StylePackConfig>
  styles?: Record<string, unknown>
}

function readProjectConfig(path: string): { config?: ProjectConfig; error?: string } {
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ProjectConfig | null
    if (!parsed || typeof parsed !== "object") {
      return { error: `${path}: expected a JSON object` }
    }
    return { config: parsed }
  } catch (error) {
    return { error: `${path}: ${(error as Error).message}` }
  }
}

function outputDirFrom(
  file: string,
  parsed: ProjectConfig | undefined,
): { dir?: string; error?: string } {
  if (!parsed || parsed.outputDir === undefined) return {}
  if (typeof parsed.outputDir !== "string" || !parsed.outputDir.trim()) {
    return { error: `${file}: outputDir must be a non-empty string` }
  }
  return { dir: parsed.outputDir.trim() }
}

/**
 * Resolve the default output directory. Precedence: project-local file >
 * project file > COMFYUI_OUTPUT_DIR > <session>/art/comfy. Reads the files per
 * call so edits apply without reloading the plugin. Never throws.
 */
export function resolveOutputConfig(
  sessionDir: string,
  env: NodeJS.ProcessEnv = process.env,
): OutputConfig {
  const sharedPath = join(sessionDir, ".opencode", "comfy.json")
  const localPath = join(sessionDir, ".opencode", "comfy.local.json")
  const shared = readProjectConfig(sharedPath)
  const local = readProjectConfig(localPath)
  const sharedDir = outputDirFrom(sharedPath, shared.config)
  const localDir = outputDirFrom(localPath, local.config)
  const errors = [shared.error, sharedDir.error, local.error, localDir.error].filter(
    (entry): entry is string => Boolean(entry),
  )

  const finish = (value: string, source: OutputSource, file?: string): OutputConfig => {
    const expanded = expandHome(value)
    return {
      dir: isAbsolute(expanded) ? expanded : resolve(sessionDir, expanded),
      source,
      ...(file ? { file } : {}),
      ...(errors.length ? { error: errors.join("; ") } : {}),
    }
  }

  if (localDir.dir) return finish(localDir.dir, "project-local", localPath)
  if (sharedDir.dir) return finish(sharedDir.dir, "project", sharedPath)
  if (env.COMFYUI_OUTPUT_DIR?.trim()) {
    return finish(env.COMFYUI_OUTPUT_DIR.trim(), "env")
  }

  return {
    dir: join(sessionDir, "art", "comfy"),
    source: "default",
    ...(errors.length ? { error: errors.join("; ") } : {}),
  }
}

export const DEFAULT_SLUG_MAX_LENGTH = 40
export const MIN_SLUG_MAX_LENGTH = 16
export const MAX_SLUG_MAX_LENGTH = 120
export type SlugLengthSource = "project-local" | "project" | "env" | "default"

export interface SlugConfig {
  maxLength: number
  source: SlugLengthSource
  file?: string
  error?: string
}

function slugLengthFrom(
  file: string,
  parsed: ProjectConfig | undefined,
): { maxLength?: number; error?: string } {
  if (!parsed || parsed.slugMaxLength === undefined) return {}
  const value = Number(parsed.slugMaxLength)
  if (!Number.isFinite(value) || value < MIN_SLUG_MAX_LENGTH || value > MAX_SLUG_MAX_LENGTH) {
    return {
      error: `${file}: slugMaxLength must be a number between ${MIN_SLUG_MAX_LENGTH} and ${MAX_SLUG_MAX_LENGTH}`,
    }
  }
  return { maxLength: Math.round(value) }
}

/**
 * Resolve prompt-derived filename slug length. Precedence: project-local >
 * project > COMFYUI_SLUG_MAX_LENGTH > default (40). Reads config per call so
 * edits apply without reloading the plugin. Never throws.
 */
export function resolveSlugConfig(
  sessionDir: string,
  env: NodeJS.ProcessEnv = process.env,
): SlugConfig {
  const sharedPath = join(sessionDir, ".opencode", "comfy.json")
  const localPath = join(sessionDir, ".opencode", "comfy.local.json")
  const shared = readProjectConfig(sharedPath)
  const local = readProjectConfig(localPath)
  const sharedLen = slugLengthFrom(sharedPath, shared.config)
  const localLen = slugLengthFrom(localPath, local.config)
  const errors = [localLen.error, sharedLen.error].filter((entry): entry is string => Boolean(entry))

  if (localLen.maxLength !== undefined) {
    return {
      maxLength: localLen.maxLength,
      source: "project-local",
      file: localPath,
      ...(errors.length ? { error: errors.join("; ") } : {}),
    }
  }
  if (sharedLen.maxLength !== undefined) {
    return {
      maxLength: sharedLen.maxLength,
      source: "project",
      file: sharedPath,
      ...(errors.length ? { error: errors.join("; ") } : {}),
    }
  }
  const envRaw = env.COMFYUI_SLUG_MAX_LENGTH?.trim()
  if (envRaw) {
    const value = Number(envRaw)
    if (Number.isFinite(value) && value >= MIN_SLUG_MAX_LENGTH && value <= MAX_SLUG_MAX_LENGTH) {
      return { maxLength: Math.round(value), source: "env" }
    }
    errors.push(
      `COMFYUI_SLUG_MAX_LENGTH must be a number between ${MIN_SLUG_MAX_LENGTH} and ${MAX_SLUG_MAX_LENGTH}`,
    )
  }
  return {
    maxLength: DEFAULT_SLUG_MAX_LENGTH,
    source: "default",
    ...(errors.length ? { error: errors.join("; ") } : {}),
  }
}

export function resolveSlugMaxLength(sessionDir: string, env: NodeJS.ProcessEnv = process.env): number {
  return resolveSlugConfig(sessionDir, env).maxLength
}

export type SubjectTileMode = "fallback" | "direct"
export type SubjectTileModeSource = "project-local" | "project" | "env" | "default"

export interface SubjectTileModeConfig {
  mode: SubjectTileMode
  source: SubjectTileModeSource
  file?: string
  error?: string
}

export interface SubjectInsertRoute extends SubjectTileModeConfig {
  /** "option" when a per-call prefer_subject_tile/direct flag supplied this route. */
  source: SubjectTileModeSource | "option"
}

function subjectTileModeFrom(
  file: string,
  parsed: ProjectConfig | undefined,
): { mode?: SubjectTileMode; error?: string } {
  if (!parsed || parsed.subjectTileMode === undefined) return {}
  const raw = String(parsed.subjectTileMode).trim().toLowerCase()
  if (raw === "fallback" || raw === "direct") return { mode: raw }
  return {
    error: `${file}: subjectTileMode must be "fallback" or "direct"`,
  }
}

/**
 * Resolve the subject-tile insertion mode. Precedence: project-local config >
 * project config > COMFYUI_SUBJECT_TILE_MODE > "fallback". Reads config per
 * call; never throws.
 */
export function resolveSubjectTileMode(
  sessionDir: string,
  env: NodeJS.ProcessEnv = process.env,
): SubjectTileModeConfig {
  const sharedPath = join(sessionDir, ".opencode", "comfy.json")
  const localPath = join(sessionDir, ".opencode", "comfy.local.json")
  const shared = readProjectConfig(sharedPath)
  const local = readProjectConfig(localPath)
  const sharedMode = subjectTileModeFrom(sharedPath, shared.config)
  const localMode = subjectTileModeFrom(localPath, local.config)
  const errors = [local.error, shared.error, localMode.error, sharedMode.error].filter(
    (entry): entry is string => Boolean(entry),
  )
  if (localMode.mode) {
    return {
      mode: localMode.mode,
      source: "project-local",
      file: localPath,
      ...(errors.length ? { error: errors.join("; ") } : {}),
    }
  }
  if (sharedMode.mode) {
    return {
      mode: sharedMode.mode,
      source: "project",
      file: sharedPath,
      ...(errors.length ? { error: errors.join("; ") } : {}),
    }
  }
  const envRaw = env.COMFYUI_SUBJECT_TILE_MODE?.trim().toLowerCase()
  if (envRaw) {
    if (envRaw === "fallback" || envRaw === "direct") {
      return {
        mode: envRaw,
        source: "env",
        ...(errors.length ? { error: errors.join("; ") } : {}),
      }
    }
    errors.push('COMFYUI_SUBJECT_TILE_MODE must be "fallback" or "direct"')
  }
  return {
    mode: "fallback",
    source: "default",
    ...(errors.length ? { error: errors.join("; ") } : {}),
  }
}

/** Resolve a per-call route override over the configured subject-tile mode. */
export function resolveSubjectInsertRoute(
  sessionDir: string,
  options: { preferSubjectTile?: boolean; env?: NodeJS.ProcessEnv } = {},
): SubjectInsertRoute {
  if (options.preferSubjectTile === true) {
    return { mode: "direct", source: "option" }
  }
  if (options.preferSubjectTile === false) {
    return { mode: "fallback", source: "option" }
  }
  return resolveSubjectTileMode(sessionDir, options.env)
}

/**
 * Build the redirect message used by comfy_edit when direct subject-tile mode
 * is active: no masked edit is run; the caller is told exactly which
 * comfy_subject_tile call to make instead (with target mask bounds/tile size).
 */
export function directSubjectTileRedirect(
  cfg: ComfyConfig,
  sessionDir: string,
  options: {
    from: string
    mask?: string
    maskBoxes?: CropBox[]
    prompt?: string
    route: SubjectInsertRoute
  },
): string {
  const sourceLabel = options.route.source + (options.route.file ? ` (${options.route.file})` : "")
  const head =
    `DIRECT_SUBJECT_TILE: direct subject-tile route is active (${sourceLabel}), so no masked comfy_edit attempt was made. ` +
    "Do not call comfy_edit for this subject addition/replacement. "
  let maskPath = options.mask && options.mask.trim() !== "none" ? options.mask.trim() : undefined
  let hasVerifiedMask = Boolean(maskPath)
  try {
    if (!maskPath && options.mask?.trim() !== "none") {
      const sourcePath = resolveImageSource(sessionDir, options.from, "edit")
      maskPath = findConventionalMask(sessionDir, sourcePath)
      hasVerifiedMask = Boolean(maskPath)
    }
  } catch {
    // Let the redirect still explain the required next step if source/mask is missing.
  }
  if (hasVerifiedMask) {
    try {
      const plan = subjectTilePlan(cfg, sessionDir, {
        from: options.from,
        ...(maskPath ? { mask: maskPath } : {}),
      })
      const pct = (plan.coverage * 100).toFixed(1)
      return (
        head +
        `Call comfy_subject_tile({ from: ${JSON.stringify(plan.from)}, mask: ${JSON.stringify(plan.mask)}, prompt: "<ONE centered subject + source style/medium words + simple background>", count: 3, direct: true }). ` +
        `Target box: x=${plan.bounds.x}, y=${plan.bounds.y}, width=${plan.bounds.width}, height=${plan.bounds.height} (x=${plan.bounds.x}..${plan.bounds.x + plan.bounds.width - 1}, y=${plan.bounds.y}..${plan.bounds.y + plan.bounds.height - 1}); mask coverage ${pct}%; model-safe tile ${plan.tileWidth}x${plan.tileHeight}. ` +
        "Show the 3 inline candidate previews, STOP, and wait for the user to choose a tile/seed AND explicitly confirm insertion before comfy_insert_subject (choosing/showing/masking a tile is not insert permission). For a deliberate non-subject masked edit, re-call comfy_edit with prefer_subject_tile: false or set subjectTileMode: \"fallback\"."
      )
    } catch (error) {
      return (
        head +
        `Target mask ${maskPath ?? "(conventional)"} could not be inspected for the subject-tile plan: ${(error as Error).message}. ` +
        "Fix/verify the target mask, then call comfy_subject_tile({ from: ..., mask: ..., prompt: ..., count: 3, direct: true })."
      )
    }
  }
  const boxes = options.maskBoxes?.length ? options.maskBoxes : []
  if (boxes.length > 0) {
    const x0 = Math.min(...boxes.map((b) => Math.round(b.x)))
    const y0 = Math.min(...boxes.map((b) => Math.round(b.y)))
    const x1 = Math.max(...boxes.map((b) => Math.round(b.x + b.width)))
    const y1 = Math.max(...boxes.map((b) => Math.round(b.y + b.height)))
    return (
      head +
      "Direct subject-tile insertion needs a verified target mask PNG (not only mask_box/mask_boxes). " +
      `Create one with comfy_mask (from the source, box union x=${x0}..${x1 - 1}, y=${y0}..${y1 - 1} -> target box x=${x0}, y=${y0}, width=${x1 - x0}, height=${y1 - y0}), then call comfy_subject_tile({ from: ..., mask: <created mask>, prompt: ..., count: 3, direct: true }). ` +
      "Show the 3 candidates and wait for user choice AND explicit insertion confirmation before comfy_insert_subject."
    )
  }
  return (
    head +
    "Direct subject-tile insertion requires a verified target mask PNG. Create/verify one with comfy_mask or comfy_segment, then call comfy_subject_tile({ from: ..., mask: <mask.png>, prompt: ..., count: 3, direct: true }). " +
    "For a deliberate non-subject masked edit, re-call comfy_edit with prefer_subject_tile: false or set subjectTileMode: \"fallback\"."
  )
}


export function listControlnets(cfg: ComfyConfig): string[] {
  try {
    return readdirSync(join(cfg.home, "models", "controlnet"))
      .filter((name) => /\.(safetensors|pth|ckpt)$/i.test(name))
      .sort()
  } catch {
    return []
  }
}

/** Pick a ControlNet, preferring line-art/scribble/canny for technical input. */
export function pickControlnet(cfg: ComfyConfig, requested?: string): string {
  const available = listControlnets(cfg)
  if (!available.length) {
    throw new Error(
      `No ControlNet models in ${join(cfg.home, "models", "controlnet")}. Download e.g. controlnet-scribble-sdxl-1.0.safetensors.`,
    )
  }
  if (requested) {
    const match =
      available.find((name) => name === requested) ??
      available.find((name) => name.toLowerCase() === requested.toLowerCase())
    if (!match) {
      throw new Error(`Unknown ControlNet "${requested}". Installed: ${available.join(", ")}`)
    }
    return match
  }
  return (
    available.find((name) => /scribble|lineart|line-art/i.test(name)) ??
    available.find((name) => /canny/i.test(name)) ??
    available[0]
  )
}

/** Create the output directory if needed and fail with a readable message. */
export function ensureOutputDir(dir: string): string {
  try {
    mkdirSync(dir, { recursive: true })
    accessSync(dir, constants.W_OK)
  } catch (error) {
    throw new Error(`Output directory ${dir} is not usable: ${(error as Error).message}`)
  }
  return dir
}

/** LoRA files installed in ComfyUI's models/loras. */
export function listLoras(cfg: ComfyConfig): string[] {
  try {
    return readdirSync(join(cfg.home, "models", "loras"))
      .filter((name) => /\.(safetensors|pt|ckpt)$/i.test(name))
      .sort()
  } catch {
    return []
  }
}

function normalizeStylePack(
  style: string,
  raw: unknown,
  file: string,
  source: "project-local" | "project",
): { pack?: ResolvedStylePack; error?: string } {
  if (!raw || typeof raw !== "object") {
    return { error: `${file}: stylePacks.${style} must be an object` }
  }
  const entry = raw as StylePackConfig
  if (typeof entry.lora !== "string" || !entry.lora.trim()) {
    return { error: `${file}: stylePacks.${style}.lora must be a file name` }
  }
  const strength = Number(entry.strength ?? 1)
  const strengthClip = Number(entry.strengthClip ?? strength)
  if (!Number.isFinite(strength) || !Number.isFinite(strengthClip)) {
    return { error: `${file}: stylePacks.${style} strengths must be numbers` }
  }
  return {
    pack: {
      style,
      lora: entry.lora.trim(),
      strength: Math.min(2, Math.max(-2, strength)),
      strengthClip: Math.min(2, Math.max(-2, strengthClip)),
      file,
      source,
    },
  }
}

function readStylePacks(sessionDir: string): {
  shared?: ProjectConfig["stylePacks"]
  local?: ProjectConfig["stylePacks"]
  sharedFile: string
  localFile: string
  errors: string[]
} {
  const sharedFile = join(sessionDir, ".opencode", "comfy.json")
  const localFile = join(sessionDir, ".opencode", "comfy.local.json")
  const shared = readProjectConfig(sharedFile)
  const local = readProjectConfig(localFile)
  const errors = [shared.error, local.error].filter((entry): entry is string => Boolean(entry))
  return {
    shared: shared.config?.stylePacks,
    local: local.config?.stylePacks,
    sharedFile,
    localFile,
    errors,
  }
}

/** Project-local style pack for a style id, if configured. */
export function resolveStylePack(sessionDir: string, style: string): ResolvedStylePack | undefined {
  const { shared, local, sharedFile, localFile, errors } = readStylePacks(sessionDir)
  const localRaw = local?.[style]
  if (localRaw !== undefined) {
    const { pack, error } = normalizeStylePack(style, localRaw, localFile, "project-local")
    if (error) throw new Error(error)
    return pack
  }
  const sharedRaw = shared?.[style]
  if (sharedRaw !== undefined) {
    const { pack, error } = normalizeStylePack(style, sharedRaw, sharedFile, "project")
    if (error) throw new Error(error)
    return pack
  }
  if (errors.length) {
    // A broken file should not silently disable a pack; surface it when the
    // style is requested, while status reports it separately.
    throw new Error(errors.join("; "))
  }
  return undefined
}

export interface StylePackInfo {
  style: string
  lora?: string
  strength?: number
  strengthClip?: number
  source: string
  file: string
  error?: string
}

/** Style packs for comfy_status, with validation errors instead of throwing. */
export function describeStylePacks(sessionDir: string): StylePackInfo[] {
  const { shared, local, sharedFile, localFile, errors } = readStylePacks(sessionDir)
  const out: StylePackInfo[] = []
  const seen = new Set<string>()
  for (const [style, raw] of Object.entries(local ?? {})) {
    seen.add(style)
    const { pack, error } = normalizeStylePack(style, raw, localFile, "project-local")
    out.push(
      pack
        ? { style, lora: pack.lora, strength: pack.strength, strengthClip: pack.strengthClip, source: pack.source, file: localFile }
        : { style, source: "project-local", file: localFile, error },
    )
  }
  for (const [style, raw] of Object.entries(shared ?? {})) {
    if (seen.has(style)) continue
    const { pack, error } = normalizeStylePack(style, raw, sharedFile, "project")
    out.push(
      pack
        ? { style, lora: pack.lora, strength: pack.strength, strengthClip: pack.strengthClip, source: pack.source, file: sharedFile }
        : { style, source: "project", file: sharedFile, error },
    )
  }
  for (const error of errors) {
    out.push({ style: "?", source: "config", file: "?", error })
  }
  return out
}

/** Resolve requested LoRAs against installed files; duplicates keep the last strength. */
export function resolveLoras(cfg: ComfyConfig, specs: LoraSpec[]): ResolvedLora[] {
  if (specs.length === 0) return []
  const available = listLoras(cfg)
  const resolved = new Map<string, ResolvedLora>()
  for (const spec of specs) {
    const name =
      available.find((candidate) => candidate === spec.name) ??
      available.find((candidate) => candidate.toLowerCase() === spec.name.toLowerCase())
    if (!name) {
      throw new Error(
        `Unknown LoRA "${spec.name}". Installed: ${available.length ? available.join(", ") : "none (put files in models/loras)"}`,
      )
    }
    const strength = Number(spec.strength ?? 1)
    const strengthClip = Number(spec.strengthClip ?? strength)
    if (!Number.isFinite(strength) || !Number.isFinite(strengthClip)) {
      throw new Error(`LoRA "${name}" strengths must be numbers.`)
    }
    resolved.set(name, {
      name,
      strength: Math.min(2, Math.max(-2, strength)),
      strengthClip: Math.min(2, Math.max(-2, strengthClip)),
    })
  }
  return [...resolved.values()]
}

/** Image models this bridge knows how to build graphs for. */
interface ModelSpec {
  label: string
  unet: string
  unetDir: string
  unetPattern: RegExp
  clip: string
  clipDir: string
  clipPattern: RegExp
  clipType: string
  vae: string
  vaeDir: string
  vaePattern: RegExp
  steps: number
  cfg: number
  sampler: string
  scheduler: string
  shift?: number
  snap: number
  maxSide: number
  /** True for dedicated inpainting checkpoints (masked edits only). */
  inpaint?: boolean
}

const MODELS: Record<string, ModelSpec> = {
  "z-image-turbo": {
    label: "Z-Image Turbo",
    unet: "z_image_turbo_bf16.safetensors",
    unetDir: "diffusion_models",
    unetPattern: /^z[_ -]?image.*\.safetensors$/i,
    clip: "qwen_3_4b.safetensors",
    clipDir: "text_encoders",
    clipPattern: /^qwen_?3[_ -]?4b.*\.safetensors$/i,
    clipType: "lumina2",
    vae: "ae.safetensors",
    vaeDir: "vae",
    vaePattern: /^(ae|flux.*vae)\.safetensors$/i,
    steps: 8,
    cfg: 1,
    sampler: "res_multistep",
    scheduler: "simple",
    shift: 3,
    snap: 16,
    maxSide: 2048,
  },
  sdxl: {
    label: "SDXL / checkpoint",
    unet: "sd_xl_base_1.0.safetensors",
    unetDir: "checkpoints",
    unetPattern: /\.(safetensors|ckpt)$/i,
    clip: "",
    clipDir: "",
    clipPattern: /$^/,
    clipType: "",
    vae: "",
    vaeDir: "",
    vaePattern: /$^/,
    steps: 25,
    cfg: 7,
    sampler: "dpmpp_2m",
    scheduler: "karras",
    snap: 8,
    maxSide: 2048,
  },
  "sdxl-inpaint": {
    label: "SDXL Inpaint / checkpoint",
    unet: "sd_xl_base_1.0_inpainting_0.1.safetensors",
    unetDir: "checkpoints",
    unetPattern: /inpaint/i,
    clip: "",
    clipDir: "",
    clipPattern: /$^/,
    clipType: "",
    vae: "",
    vaeDir: "",
    vaePattern: /$^/,
    steps: 25,
    cfg: 7,
    sampler: "dpmpp_2m",
    scheduler: "karras",
    snap: 8,
    maxSide: 2048,
    inpaint: true,
  },
  flux3: {
    label: "FLUX 3 Klein",
    unet: "flux3-image-klein-base-int8-convrot.safetensors",
    unetDir: "diffusion_models",
    unetPattern: /^flux3.*\.safetensors$/i,
    clip: "qwen3vl_4b_int8_convrot.safetensors",
    clipDir: "text_encoders",
    clipPattern: /^qwen3vl.*\.safetensors$/i,
    clipType: "flux3",
    vae: "flux2-vae.safetensors",
    vaeDir: "vae",
    vaePattern: /^flux2-vae.*\.safetensors$/i,
    steps: 30,
    cfg: 5,
    sampler: "euler",
    scheduler: "flux2",
    snap: 16,
    maxSide: 2048,
  },
  flux2: {
    label: "FLUX 2 Klein 4B",
    unet: "flux-2-klein-4b-fp8.safetensors",
    unetDir: "diffusion_models",
    unetPattern: /^flux-2-klein.*\.safetensors$/i,
    clip: "qwen_3_4b.safetensors",
    clipDir: "text_encoders",
    clipPattern: /^qwen_3_4b.*\.safetensors$/i,
    clipType: "flux2",
    vae: "flux2-vae.safetensors",
    vaeDir: "vae",
    vaePattern: /^flux2-vae.*\.safetensors$/i,
    steps: 4,
    cfg: 1,
    sampler: "euler",
    scheduler: "flux2",
    snap: 16,
    maxSide: 2048,
  },
}

/** Aspect presets: a name instead of remembering the right multiple of 16. */
export const ASPECTS = {
  square: { width: 1024, height: 1024, label: "Square 1:1" },
  portrait: { width: 832, height: 1216, label: "Portrait 2:3" },
  landscape: { width: 1216, height: 832, label: "Landscape 3:2" },
  phone: { width: 768, height: 1344, label: "Phone 9:16" },
  wallpaper: { width: 1344, height: 768, label: "Wallpaper 16:9" },
  wide: { width: 1536, height: 512, label: "Wide 3:1" },
  banner: { width: 1920, height: 432, label: "Website banner ~4.4:1" },
} as const

export type AspectId = keyof typeof ASPECTS

export function aspectIds(): AspectId[] {
  return Object.keys(ASPECTS) as AspectId[]
}

/** Style presets. Tokens are placed differently per model (see applyStyle). */
export interface StylePreset {
  label: string
  description: string
  /** Natural-language lead-in for Z-Image (it follows sentences). */
  leadIn?: string
  /** Keyword suffix for SDXL. */
  keywords?: string
  /** Extra negatives for SDXL, merged with the caller's. */
  negatives?: string
}

export const STYLES: Record<string, StylePreset> = {
  photoreal: {
    label: "Photoreal",
    description: "Photographic realism: natural light, sharp focus, real materials.",
    leadIn: "A photorealistic photograph of",
    keywords: "photorealistic, natural lighting, sharp focus, realistic materials, 35mm photo",
    negatives: "illustration, painting, cartoon, 3d render, cgi",
  },
  cinematic: {
    label: "Cinematic",
    description: "Film-still lighting and framing: contrast, atmosphere, lens character.",
    leadIn: "A cinematic film still of",
    keywords: "cinematic lighting, dramatic composition, film grain, anamorphic lens, movie still",
    negatives: "flat lighting, cartoon, illustration",
  },
  illustration: {
    label: "Illustration",
    description: "Drawn artwork: bold linework, flat colour, graphic shapes.",
    leadIn: "A detailed illustration of",
    keywords: "illustration, thick ink outlines, flat colour, detailed linework, graphic shapes",
    negatives: "photo, photorealistic, 3d render",
  },
  anime: {
    label: "Anime",
    description: "Anime cel shading with clean line art and vivid colour.",
    leadIn: "An anime-style illustration of",
    keywords: "anime, cel shading, clean line art, vibrant colours, detailed background art",
    negatives: "photo, photorealistic, 3d render",
  },
  "3d": {
    label: "3D render",
    description: "CGI look: soft studio light, clean surfaces, render-engine finish.",
    leadIn: "A 3D render of",
    keywords: "3d render, octane render, soft studio lighting, subsurface scattering, clean geometry",
    negatives: "photo, illustration, 2d, flat",
  },
  product: {
    label: "Product",
    description: "Studio product photography: seamless background, controlled light.",
    leadIn: "A product photograph of",
    keywords: "product photography, studio lighting, seamless background, sharp focus, commercial",
    negatives: "cluttered background, illustration, cartoon",
  },
  graphic: {
    label: "Graphic",
    description: "Flat vector-style design: bold shapes, limited palette, poster feel.",
    leadIn: "A flat graphic design of",
    keywords: "graphic design, vector art, bold shapes, flat colour, poster, minimal",
    negatives: "photo, 3d render, texture noise",
  },
  watercolor: {
    label: "Watercolor",
    description: "Traditional watercolor: translucent washes, paper texture, soft edges.",
    leadIn: "A watercolor painting of",
    keywords: "watercolor, wet-on-wet, paper texture, soft edges, translucent washes",
    negatives: "photo, 3d render, digital painting, crisp vector",
  },
  ink: {
    label: "Ink",
    description: "Ink drawing or wash: brush strokes, high contrast, paper.",
    leadIn: "An ink drawing of",
    keywords: "ink wash, brush strokes, high contrast, sumi-e, paper texture",
    negatives: "photo, colour, 3d render",
  },
  manga: {
    label: "Manga",
    description: "Black-and-white manga panel: line art, screentone, hatching.",
    leadIn: "A black-and-white manga panel of",
    keywords: "manga, screentone, ink line art, high contrast, hatching",
    negatives: "colour, photo, 3d render",
  },
  "manga-color": {
    label: "Colour manga",
    description: "Full-colour manga page: cel shading, ink line art, flat fills, page border.",
    leadIn: "A full-colour manga page of",
    keywords:
      "colour manga, full colour manga page, clean ink line art, cel shading, flat cel fills, vivid colours, dynamic composition, white page border, detailed background",
    negatives: "black and white, monochrome, screentone dots, grayscale, photo, 3d render, realistic shading",
  },
  pixel: {
    label: "Pixel art",
    description: "Pixel-art sprite look: limited palette, crisp pixels, no smoothing.",
    leadIn: "A pixel art sprite of",
    keywords: "pixel art, 16-bit, limited palette, crisp pixels, no anti-aliasing",
    negatives: "photo, 3d render, blur, smooth gradients",
  },
  vintage: {
    label: "Vintage film",
    description: "Vintage/editorial film look: grain, faded colour, soft contrast.",
    leadIn: "A vintage film photograph of",
    keywords: "35mm film, expired film, grain, faded colours, 1970s, soft contrast",
    negatives: "digital, modern, oversharpened, hdr",
  },
  blueprint: {
    label: "Blueprint",
    description: "Technical drawing: orthographic views, dimensions, hatching, title block.",
    leadIn: "A technical blueprint drawing of",
    keywords:
      "technical drawing, orthographic front view, side view, top view, section cut, exploded view, dimension lines, hatching, centre lines, title block, scale bar, construction grid, white line art on blue paper, precise line weights",
    negatives:
      "perspective, photorealistic, photograph, shading, gradients, organic subject, fur, 3d render, colour, soft focus",
  },
}

/**
 * Default model per style when `comfy_generate` is called without `model`.
 * Measured on the 2026-12-14 woman/lake style comparison; explicit `model`
 * always overrides.
 */
export const STYLE_DEFAULT_MODELS: Record<string, string> = {
  photoreal: "flux2",
  cinematic: "flux2",
  illustration: "sdxl",
  anime: "flux2",
  "3d": "flux2",
  product: "sdxl",
  graphic: "sdxl",
  watercolor: "sdxl",
  ink: "flux2",
  manga: "flux2",
  "manga-color": "flux2",
  pixel: "flux2",
  vintage: "sdxl",
  blueprint: "sdxl",
}

export type StyleSource = "builtin" | "project" | "project-local"

export interface StyleCatalog {
  styles: Record<string, StylePreset>
  defaultModels: Record<string, string>
  sources: Record<string, StyleSource>
  errors: string[]
}

const STYLE_STRING_FIELDS = ["label", "description", "leadIn", "keywords", "negatives"] as const

function applyStyleOverrides(
  file: string,
  source: Exclude<StyleSource, "builtin">,
  rawStyles: unknown,
  styles: Record<string, StylePreset>,
  defaultModels: Record<string, string>,
  sources: Record<string, StyleSource>,
  errors: string[],
): void {
  if (rawStyles === undefined) return
  if (!rawStyles || typeof rawStyles !== "object" || Array.isArray(rawStyles)) {
    errors.push(`${file}: styles must be an object`)
    return
  }
  for (const [rawId, rawEntry] of Object.entries(rawStyles as Record<string, unknown>)) {
    const id = rawId.trim()
    if (!id) {
      errors.push(`${file}: styles keys must be non-empty`)
      continue
    }
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      errors.push(`${file}: styles.${id} must be an object`)
      continue
    }
    const entry = rawEntry as Record<string, unknown>
    const base = styles[id] ?? { label: id, description: "" }
    const next: StylePreset = { ...base }
    let touched = false
    for (const field of STYLE_STRING_FIELDS) {
      if (entry[field] === undefined) continue
      if (typeof entry[field] !== "string") {
        errors.push(`${file}: styles.${id}.${field} must be a string`)
        continue
      }
      ;(next as unknown as Record<string, unknown>)[field] = entry[field]
      touched = true
    }
    if (entry.defaultModel !== undefined) {
      if (typeof entry.defaultModel !== "string" || !MODELS[entry.defaultModel]) {
        errors.push(
          `${file}: styles.${id}.defaultModel must be one of ${Object.keys(MODELS).join(", ")}`,
        )
      } else {
        defaultModels[id] = entry.defaultModel
        touched = true
      }
    }
    if (touched) {
      styles[id] = next
      sources[id] = source
    }
  }
}

/**
 * Merge built-in style presets with project `.opencode/comfy.json` and
 * local `.opencode/comfy.local.json` overrides (local wins). Entry fields
 * merge over built-ins; new ids extend the catalog. Read per call.
 */
export function resolveStyles(sessionDir: string): StyleCatalog {
  const styles: Record<string, StylePreset> = {}
  for (const [id, preset] of Object.entries(STYLES)) styles[id] = { ...preset }
  const defaultModels: Record<string, string> = { ...STYLE_DEFAULT_MODELS }
  const sources: Record<string, StyleSource> = {}
  for (const id of Object.keys(STYLES)) sources[id] = "builtin"
  const errors: string[] = []

  const sharedFile = join(sessionDir, ".opencode", "comfy.json")
  const localFile = join(sessionDir, ".opencode", "comfy.local.json")
  const shared = readProjectConfig(sharedFile)
  const local = readProjectConfig(localFile)
  if (shared.error) errors.push(shared.error)
  if (local.error) errors.push(local.error)
  applyStyleOverrides(
    sharedFile,
    "project",
    shared.config?.styles,
    styles,
    defaultModels,
    sources,
    errors,
  )
  applyStyleOverrides(
    localFile,
    "project-local",
    local.config?.styles,
    styles,
    defaultModels,
    sources,
    errors,
  )
  return { styles, defaultModels, sources, errors }
}

/** Model used when the caller leaves `model` unset: style default, else Z-Image. */
export function defaultModelForStyle(style?: string, sessionDir?: string): string {
  if (style && sessionDir) {
    const catalog = resolveStyles(sessionDir)
    if (catalog.defaultModels[style]) return catalog.defaultModels[style]
  }
  return (style && STYLE_DEFAULT_MODELS[style]) || "z-image-turbo"
}

/** Negative-prompt presets. Only models with a negative branch use these. */
export interface NegativePreset {
  label: string
  description: string
  negatives: string
}

export const NEGATIVE_PRESETS: Record<string, NegativePreset> = {
  "clean-textures": {
    label: "Clean textures",
    description:
      "Suppress checkerboard/dithering artifacts on asphalt, concrete, skies and flat surfaces.",
    negatives: "checkerboard, dithering, pixel grid, pixelated noise, halftone",
  },
}

function mergeNegatives(base: string, extra: string): string {
  const parts = `${base},${extra}`
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  return [...new Set(parts)].join(", ")
}

/** Merge a named negative preset into the caller's negative prompt. */
export function applyNegativePreset(
  preset: string,
  model: string,
  negativePrompt: string,
): string {
  const entry = NEGATIVE_PRESETS[preset]
  if (!entry) {
    throw new Error(
      `Unknown negative_preset "${preset}". Available: ${Object.keys(NEGATIVE_PRESETS).join(", ")}`,
    )
  }
  if (model === "z-image-turbo" || model === "flux2") {
    throw new Error(
      `negative_preset "${preset}" needs a model with an effective negative branch (sdxl or flux3); ${model} runs at CFG 1, so negatives have no effect.`,
    )
  }
  return mergeNegatives(negativePrompt, entry.negatives)
}

/**
 * Decorate the user's prompt with a style preset. The caller's negative prompt
 * is preserved and extended on SDXL; Z-Image has no negative branch (CFG 1).
 */
export function applyStyle(
  style: string,
  model: string,
  prompt: string,
  negativePrompt: string,
  styles: Record<string, StylePreset> = STYLES,
): { prompt: string; negativePrompt: string; style: string } {
  const preset = styles[style]
  if (!preset) {
    throw new Error(`Unknown style "${style}". Available: ${Object.keys(styles).join(", ")}`)
  }

  if (model !== "sdxl" && model !== "sdxl-inpaint") {
    // Z-Image and FLUX follow sentences better than keyword piles.
    return {
      prompt: preset.leadIn ? `${preset.leadIn} ${prompt}` : prompt,
      negativePrompt,
      style,
    }
  }

  const trimmed = prompt.replace(/[,\s]+$/, "")
  return {
    prompt: preset.keywords ? `${trimmed}, ${preset.keywords}` : trimmed,
    negativePrompt: mergeNegatives(negativePrompt, preset.negatives ?? ""),
    style,
  }
}

const ILLUSTRATED_STYLES = new Set(["manga", "manga-color", "anime", "illustration"])

const COLOUR_WORDS = /\b(?:red|orange|yellow|green|blue|indigo|violet|purple|pink|brown|gold|golden|amber|crimson|scarlet|emerald|teal|cyan|magenta|sepia|vivid|warm|blonde|brunette)\b/i

/**
 * Warn about known bad combinations: FLUX3 treats an attached reference as a
 * photo and posterises illustrated styles, while FLUX2 keeps the colour manga
 * look but retains colour accents when the prompt names colours.
 */
export function styleWarnings(
  style: string,
  model: string,
  hasReferences: boolean,
  prompt?: string,
): string[] {
  const warnings: string[] = []
  if (hasReferences && model === "flux3" && ILLUSTRATED_STYLES.has(style)) {
    warnings.push(
      `FLUX3 drifts to a posterised photo for illustrated styles when a reference image is attached. Use model "flux2" with style "manga-color" (or "anime") for colour manga, "manga" without a reference for black-and-white, or SDXL for clean line art.`,
    )
  }
  if (style === "manga" && model === "flux2" && prompt && COLOUR_WORDS.test(prompt)) {
    warnings.push(
      `FLUX2 keeps colour accents (hair, eyes, lighting) in manga style when the prompt mentions colours; it runs at CFG 1, so use a colour-free prompt for pure black-and-white, or use model "sdxl" for clean B/W line art.`,
    )
  }
  return warnings
}

/** Aspect preset + optional explicit width/height -> a model-safe size. */export function resolveSize(
  request: { aspect?: string; width?: number; height?: number },
  multiple: number,
  maxSide: number,
): { width: number; height: number } {
  let width = Number.isFinite(request.width) ? Number(request.width) : undefined
  let height = Number.isFinite(request.height) ? Number(request.height) : undefined

  if ((width === undefined || height === undefined) && request.aspect) {
    const preset = ASPECTS[request.aspect as AspectId]
    if (!preset) {
      throw new Error(`Unknown aspect "${request.aspect}". Available: ${aspectIds().join(", ")}`)
    }
    if (width === undefined && height === undefined) {
      width = preset.width
      height = preset.height
    } else if (width !== undefined) {
      height = Math.round((width * preset.height) / preset.width)
    } else {
      width = Math.round((height! * preset.width) / preset.height)
    }
  }

  return fitSize(width ?? 1024, height ?? 1024, multiple, maxSide)
}

const SLUG_STOP_WORDS = new Set([
  "a", "an", "the", "of", "in", "on", "at", "with", "and", "or", "to", "for",
  "from", "by", "into", "over", "under", "beside", "besides", "around", "through",
  "that", "this", "is", "are", "was", "were", "as", "it", "its", "their", "his",
  "her", "he", "she", "they", "we", "you", "i", "my", "our", "your", "some", "any",
  "very", "then", "while", "near", "next", "onto", "across", "along", "behind",
  "above", "below", "between", "against", "sitting", "standing", "lying", "walking",
  "running", "wearing", "holding", "looking", "facing", "posing",
])

const SLUG_FILLER_WORDS = new Set([
  "detailed", "photorealistic", "photoreal", "realistic", "realism", "cinematic",
  "photograph", "photo", "image", "picture", "illustration", "drawing", "painting",
  "sketch", "artwork", "art", "style", "masterpiece", "high", "quality", "ultra",
  "8k", "4k", "2k", "hd", "uhd", "png", "jpg", "jpeg", "webp",
])

function baseSlug(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

function slugHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6)
}

function truncateSlug(slug: string, max = DEFAULT_SLUG_MAX_LENGTH): string {
  if (slug.length <= max) return slug
  const cut = slug.slice(0, max)
  const lastHyphen = cut.lastIndexOf("-")
  return (lastHyphen > 0 ? cut.slice(0, lastHyphen) : cut).replace(/-+$/g, "")
}

/** Prompt-derived filename slug: lowercase, ASCII, up to 8 meaningful words / maxLength chars (default 40). */
export function slugifyPrompt(prompt: string, maxLength = DEFAULT_SLUG_MAX_LENGTH): string {
  const words = baseSlug(prompt).split("-").filter(Boolean)
  const meaningful = words.filter(
    (word) => !SLUG_STOP_WORDS.has(word) && !SLUG_FILLER_WORDS.has(word),
  )
  const picked = (meaningful.length ? meaningful : words).slice(0, 8)
  const slug = truncateSlug(picked.join("-"), maxLength)
  return slug || `image-${slugHash(prompt || "image")}`
}

/** Sanitize an explicit slug or view label without removing meaningful words. */
export function sanitizeSlug(value: string, maxLength = DEFAULT_SLUG_MAX_LENGTH): string {
  const slug = truncateSlug(baseSlug(value), maxLength)
  return slug || `image-${slugHash(value || "image")}`
}

/** Local-time filename stamp: YYYYMMDD-HHMMSS-mmm. */
export function formatTimestamp(stamp = Date.now()): string {
  const date = new Date(stamp)
  const pad = (value: number, width = 2) => String(value).padStart(width, "0")
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
}

/** Recover a slug from the new timestamp-prefixed filename scheme. */
export function slugFromFilenameStem(stem: string, maxLength = DEFAULT_SLUG_MAX_LENGTH): string | undefined {
  const match = stem.match(/^\d{8}-\d{6}-\d{3}-(.+)$/)
  if (!match) return undefined
  return sanitizeSlug(match[1].replace(/-edit$/i, ""), maxLength)
}

function uniqueDefaultPath(path: string): string {
  if (!existsSync(path)) return path
  const extension = extname(path)
  const stem = path.slice(0, -extension.length)
  for (let index = 2; index < 10_000; index++) {
    const candidate = `${stem}-${index}${extension}`
    if (!existsSync(candidate)) return candidate
  }
  return path
}

/** Default file name: `<YYYYMMDD-HHMMSS-mmm>-<slug>[-NN].png`. */
export function outputPathFor(
  requestedPath: string | undefined,
  defaultDir: string,
  slug: string,
  ext: string,
  index: number,
  total: number,
  stamp = Date.now(),
): string {
  const suffix = total > 1 ? `-${String(index + 1).padStart(2, "0")}` : ""
  if (!requestedPath) {
    return uniqueDefaultPath(join(defaultDir, `${formatTimestamp(stamp)}-${slug}${suffix}${ext}`))
  }

  const target = extname(requestedPath) ? requestedPath : `${requestedPath}${ext}`
  if (!suffix) return target
  const extension = extname(target)
  return `${target.slice(0, -extension.length)}${suffix}${extension}`
}

export type ModelDir = "diffusion_models" | "checkpoints" | "text_encoders" | "vae"

interface ModelCatalog {
  source: "object_info"
  fetchedAt: number
  options: Partial<Record<ModelDir, string[]>>
}

const modelCatalogs = new Map<string, ModelCatalog>()

const LOADER_FIELDS: Array<[string, string, ModelDir]> = [
  ["UNETLoader", "unet_name", "diffusion_models"],
  ["CheckpointLoaderSimple", "ckpt_name", "checkpoints"],
  ["CLIPLoader", "clip_name", "text_encoders"],
  ["VAELoader", "vae_name", "vae"],
]

/** Extract a dropdown's file list from a `/object_info/{node}` payload. */
export function parseLoaderOptions(
  payload: any,
  nodeClass: string,
  field: string,
): string[] | undefined {
  const spec = payload?.[nodeClass]?.input?.required?.[field] ?? payload?.[nodeClass]?.input?.optional?.[field]
  if (!Array.isArray(spec) || !Array.isArray(spec[0])) return undefined
  return spec[0].filter((value: unknown): value is string => typeof value === "string")
}

/**
 * Ask a running ComfyUI which loader files it actually exposes (including
 * subfolders and extra_model_paths), and cache them for graph building and
 * status. Falls back to filesystem scans when the server is unavailable.
 */
export async function refreshModelCatalog(cfg: ComfyConfig): Promise<ModelCatalog | undefined> {
  const fetched = await Promise.all(
    LOADER_FIELDS.map(async ([node, field, dir]) => {
      try {
        const payload = await getJson(`${cfg.baseUrl}/object_info/${node}`, 4000)
        const files = parseLoaderOptions(payload, node, field)
        return files ? ([dir, files] as const) : undefined
      } catch {
        return undefined
      }
    }),
  )
  const previous = modelCatalogs.get(cfg.baseUrl)?.options ?? {}
  const options: Partial<Record<ModelDir, string[]>> = { ...previous }
  for (const entry of fetched) {
    if (entry) options[entry[0]] = entry[1]
  }
  if (Object.keys(options).length === 0) return modelCatalogs.get(cfg.baseUrl)
  const catalog: ModelCatalog = { source: "object_info", fetchedAt: Date.now(), options }
  modelCatalogs.set(cfg.baseUrl, catalog)
  return catalog
}

/** Use the filesystem fallback again (e.g. when the server is stopped). */
export function clearModelCatalog(cfg: ComfyConfig): void {
  modelCatalogs.delete(cfg.baseUrl)
}

export function getModelCatalog(cfg: ComfyConfig): ModelCatalog | undefined {
  return modelCatalogs.get(cfg.baseUrl)
}

function listAllModelFiles(cfg: ComfyConfig, dir: string): string[] {
  if (!dir) return []
  const catalog = modelCatalogs.get(cfg.baseUrl)
  if (catalog && Object.prototype.hasOwnProperty.call(catalog.options, dir)) {
    return [...(catalog.options[dir as ModelDir] ?? [])].sort()
  }
  try {
    return readdirSync(join(cfg.home, "models", dir)).sort()
  } catch {
    return []
  }
}

function listModelFiles(cfg: ComfyConfig, dir: string, pattern: RegExp): string[] {
  if (!dir) return []
  return listAllModelFiles(cfg, dir).filter((file) => pattern.test(file))
}

/** Prefer an explicit file/env override, then the spec default, then first match. */
function pickFile(
  cfg: ComfyConfig,
  dir: string,
  preferred: string,
  pattern: RegExp,
  explicit?: string,
): string {
  if (explicit) {
    const available = listAllModelFiles(cfg, dir)
    if (available.length > 0 && !available.includes(explicit)) {
      throw new Error(
        `Unknown model file "${explicit}" in models/${dir}. Available: ${available.join(", ")}`,
      )
    }
    return explicit
  }
  const matches = listModelFiles(cfg, dir, pattern)
  if (preferred && matches.includes(preferred)) return preferred
  if (matches.length > 0) return matches[0]
  return preferred
}

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>

/** Append a chain of LoraLoader nodes and return the patched model/clip refs. */
function appendLoraChain(
  graph: Graph,
  startId: number,
  initialModel: [string, number],
  initialClip: [string, number],
  loras: ResolvedLora[] | undefined,
): { modelRef: [string, number]; clipRef: [string, number]; nextId: number } {
  let modelRef = initialModel
  let clipRef = initialClip
  let nextId = startId
  for (const lora of loras ?? []) {
    const id = String(nextId++)
    graph[id] = {
      class_type: "LoraLoader",
      inputs: {
        model: modelRef,
        clip: clipRef,
        lora_name: lora.name,
        strength_model: lora.strength,
        strength_clip: lora.strengthClip,
      },
    }
    modelRef = [id, 0]
    clipRef = [id, 1]
  }
  return { modelRef, clipRef, nextId }
}

export function buildGraph(
  cfg: ComfyConfig,
  model: string,
  input: Required<
    Pick<GenerateInput, "prompt" | "negativePrompt" | "width" | "height" | "steps" | "seed">
  > & {
    references?: string[]
    loras?: ResolvedLora[]
    control?: { image: string; model: string; strength: number }
    modelFile?: string
    sampler?: string
    scheduler?: string
    cfg?: number
    shift?: number
  },
  batchSize = 1,
): Graph {
  const spec = MODELS[model]
  if (!spec) throw new Error(`Unknown model "${model}". Available: ${Object.keys(MODELS).join(", ")}`)
  if (spec.inpaint) {
    throw new Error(
      `Model "${model}" is an inpainting checkpoint for masked comfy_edit calls; use model "sdxl" for comfy_generate or comfy_reference.`,
    )
  }

  if (model === "z-image-turbo") {
    const unet = pickFile(
      cfg,
      spec.unetDir,
      process.env.COMFYUI_ZIMAGE_UNET || spec.unet,
      spec.unetPattern,
      input.modelFile,
    )
    const clip = pickFile(cfg, spec.clipDir, process.env.COMFYUI_ZIMAGE_CLIP || spec.clip, spec.clipPattern)
    const vae = pickFile(cfg, spec.vaeDir, process.env.COMFYUI_ZIMAGE_VAE || spec.vae, spec.vaePattern)
    const graph: Graph = {
      "1": { class_type: "UNETLoader", inputs: { unet_name: unet, weight_dtype: "default" } },
      "2": {
        class_type: "CLIPLoader",
        inputs: { clip_name: clip, type: spec.clipType, device: "default" },
      },
      "3": { class_type: "VAELoader", inputs: { vae_name: vae } },
      "4": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: input.prompt } },
      "5": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["4", 0] } },
      "6": {
        class_type: "EmptySD3LatentImage",
        inputs: { width: input.width, height: input.height, batch_size: batchSize },
      },
      "7": { class_type: "ModelSamplingAuraFlow", inputs: { model: ["1", 0], shift: input.shift ?? spec.shift ?? 3 } },
      "8": {
        class_type: "KSampler",
        inputs: {
          model: ["7", 0],
          positive: ["4", 0],
          negative: ["5", 0],
          latent_image: ["6", 0],
          seed: input.seed,
          steps: input.steps,
          cfg: input.cfg ?? spec.cfg,
          sampler_name: input.sampler ?? spec.sampler,
          scheduler: input.scheduler ?? spec.scheduler,
          denoise: 1,
        },
      },
      "9": { class_type: "VAEDecode", inputs: { samples: ["8", 0], vae: ["3", 0] } },
      "10": { class_type: "SaveImage", inputs: { images: ["9", 0], filename_prefix: "opencode" } },
    }
    if (input.loras?.length) {
      const chain = appendLoraChain(graph, 11, ["1", 0], ["2", 0], input.loras)
      graph["4"].inputs.clip = chain.clipRef
      graph["7"].inputs.model = chain.modelRef
    }
    return graph
  }

  if (model === "flux3" || model === "flux2") {
    const envPrefix = model === "flux3" ? "FLUX3" : "FLUX2"
    const unet = pickFile(
      cfg,
      spec.unetDir,
      process.env[`COMFYUI_${envPrefix}_UNET`] || spec.unet,
      spec.unetPattern,
      input.modelFile,
    )
    const clip = pickFile(
      cfg,
      spec.clipDir,
      process.env[`COMFYUI_${envPrefix}_CLIP`] || spec.clip,
      spec.clipPattern,
    )
    const vae = pickFile(
      cfg,
      spec.vaeDir,
      process.env[`COMFYUI_${envPrefix}_VAE`] || spec.vae,
      spec.vaePattern,
    )
    const graph: Graph = {
      "1": { class_type: "UNETLoader", inputs: { unet_name: unet, weight_dtype: "default" } },
      "2": {
        class_type: "CLIPLoader",
        inputs: { clip_name: clip, type: spec.clipType, device: "default" },
      },
      "3": { class_type: "VAELoader", inputs: { vae_name: vae } },
      "4": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: input.prompt } },
      "5": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: input.negativePrompt } },
      "6": {
        class_type: "EmptyFlux2LatentImage",
        inputs: { width: input.width, height: input.height, batch_size: batchSize },
      },
      "7": {
        class_type: "Flux2Scheduler",
        inputs: { steps: input.steps, width: input.width, height: input.height },
      },
      "8": { class_type: "KSamplerSelect", inputs: { sampler_name: input.sampler ?? "euler" } },
      "9": {
        class_type: "CFGGuider",
        inputs: {
          model: ["1", 0],
          positive: ["4", 0],
          negative: ["5", 0],
          cfg: input.cfg ?? spec.cfg,
        },
      },
      "10": { class_type: "RandomNoise", inputs: { noise_seed: input.seed } },
      "11": {
        class_type: "SamplerCustomAdvanced",
        inputs: {
          noise: ["10", 0],
          guider: ["9", 0],
          sampler: ["8", 0],
          sigmas: ["7", 0],
          latent_image: ["6", 0],
        },
      },
      "12": { class_type: "VAEDecode", inputs: { samples: ["11", 0], vae: ["3", 0] } },
      "13": { class_type: "SaveImage", inputs: { images: ["12", 0], filename_prefix: "opencode" } },
    }

    let nextId = 14
    if (input.loras?.length) {
      const chain = appendLoraChain(graph, nextId, ["1", 0], ["2", 0], input.loras)
      graph["4"].inputs.clip = chain.clipRef
      graph["5"].inputs.clip = chain.clipRef
      graph["9"].inputs.model = chain.modelRef
      nextId = chain.nextId
    }

    if (input.references?.length) {
      let positive: [string, number] = ["4", 0]
      let negative: [string, number] = ["5", 0]
      for (const name of input.references) {
        const imageId = String(nextId++)
        const latentId = String(nextId++)
        graph[imageId] = { class_type: "LoadImage", inputs: { image: name } }
        graph[latentId] = {
          class_type: "VAEEncode",
          inputs: { pixels: [imageId, 0], vae: ["3", 0] },
        }
        const positiveRef = String(nextId++)
        graph[positiveRef] = {
          class_type: "ReferenceLatent",
          inputs: { conditioning: positive, latent: [latentId, 0] },
        }
        positive = [positiveRef, 0]
        const negativeRef = String(nextId++)
        graph[negativeRef] = {
          class_type: "ReferenceLatent",
          inputs: { conditioning: negative, latent: [latentId, 0] },
        }
        negative = [negativeRef, 0]
      }
      graph["9"].inputs.positive = positive
      graph["9"].inputs.negative = negative
    }

    return graph
  }

  const ckpt = pickFile(
    cfg,
    spec.unetDir,
    process.env.COMFYUI_SDXL_CKPT || spec.unet,
    spec.unetPattern,
    input.modelFile,
  )
  const graph: Graph = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } },
    "2": { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: input.prompt } },
    "3": { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: input.negativePrompt } },
    "4": {
      class_type: "EmptyLatentImage",
      inputs: { width: input.width, height: input.height, batch_size: batchSize },
    },
    "5": {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0],
        positive: ["2", 0],
        negative: ["3", 0],
        latent_image: ["4", 0],
        seed: input.seed,
        steps: input.steps,
        cfg: input.cfg ?? spec.cfg,
        sampler_name: input.sampler ?? spec.sampler,
        scheduler: input.scheduler ?? spec.scheduler,
        denoise: 1,
      },
    },
    "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    "7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "opencode" } },
  }

  let modelRef: [string, number] = ["1", 0]
  let clipRef: [string, number] = ["1", 1]
  let nextId = 8
  for (const lora of input.loras ?? []) {
    const id = String(nextId++)
    graph[id] = {
      class_type: "LoraLoader",
      inputs: {
        model: modelRef,
        clip: clipRef,
        lora_name: lora.name,
        strength_model: lora.strength,
        strength_clip: lora.strengthClip,
      },
    }
    modelRef = [id, 0]
    clipRef = [id, 1]
  }
  graph["2"].inputs.clip = clipRef
  graph["3"].inputs.clip = clipRef
  graph["5"].inputs.model = modelRef

  if (input.control) {
    const controlImage = String(nextId++)
    const controlScaled = String(nextId++)
    const controlLoader = String(nextId++)
    const controlApply = String(nextId++)
    graph[controlImage] = {
      class_type: "LoadImage",
      inputs: { image: input.control.image },
    }
    graph[controlScaled] = {
      class_type: "ImageScale",
      inputs: {
        image: [controlImage, 0],
        upscale_method: "lanczos",
        width: input.width,
        height: input.height,
        crop: "disabled",
      },
    }
    graph[controlLoader] = {
      class_type: "ControlNetLoader",
      inputs: { control_net_name: input.control.model },
    }
    graph[controlApply] = {
      class_type: "ControlNetApplyAdvanced",
      inputs: {
        positive: ["2", 0],
        negative: ["3", 0],
        control_net: [controlLoader, 0],
        image: [controlScaled, 0],
        strength: input.control.strength,
        start_percent: 0,
        end_percent: 1,
      },
    }
    graph["5"].inputs.positive = [controlApply, 0]
    graph["5"].inputs.negative = [controlApply, 1]
  }

  return graph
}

/**
 * Fit a requested size into the model's limits without changing its aspect
 * ratio: an oversized request is scaled down proportionally (a 4096x2048
 * request from a model capped at 2048 becomes 2048x1024, not 2048x2048), then
 * each side is snapped to the model's multiple.
 */
export function fitSize(
  width: number,
  height: number,
  multiple: number,
  maxSide: number,
): { width: number; height: number } {
  let w = Math.max(256, Math.round(Number.isFinite(width) ? width : 1024))
  let h = Math.max(256, Math.round(Number.isFinite(height) ? height : 1024))

  const longest = Math.max(w, h)
  if (longest > maxSide) {
    const factor = maxSide / longest
    w = Math.max(256, Math.round(w * factor))
    h = Math.max(256, Math.round(h * factor))
  }

  const cap = Math.max(multiple, Math.floor(maxSide / multiple) * multiple)
  const snap = (value: number) =>
    Math.min(cap, Math.max(multiple, Math.round(value / multiple) * multiple))
  return { width: snap(w), height: snap(h) }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function getJson(url: string, ms = 5000): Promise<any> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

interface ComfyRuntime {
  busy: boolean
  waiters: Array<{ resolve: () => void }>
  lastActivity: number
  idleTimer?: ReturnType<typeof setTimeout>
  lastIdleStopAt?: number
}

const comfyRuntimes = new Map<string, ComfyRuntime>()

function runtimeFor(cfg: ComfyConfig): ComfyRuntime {
  let runtime = comfyRuntimes.get(cfg.baseUrl)
  if (!runtime) {
    runtime = { busy: false, waiters: [], lastActivity: 0 }
    comfyRuntimes.set(cfg.baseUrl, runtime)
  }
  return runtime
}

/** Reset the idle-shutdown timer after ComfyUI activity. */
export function noteComfyActivity(cfg: ComfyConfig): void {
  const runtime = runtimeFor(cfg)
  runtime.lastActivity = Date.now()
  if (runtime.idleTimer) {
    clearTimeout(runtime.idleTimer)
    runtime.idleTimer = undefined
  }
  const ms = cfg.idleTimeoutMs ?? 0
  if (ms <= 0) return
  runtime.idleTimer = setTimeout(() => {
    void maybeIdleShutdown(cfg)
  }, ms)
  runtime.idleTimer.unref?.()
}

async function maybeIdleShutdown(cfg: ComfyConfig): Promise<void> {
  const runtime = runtimeFor(cfg)
  runtime.idleTimer = undefined
  const ms = cfg.idleTimeoutMs ?? 0
  if (ms <= 0) return
  if (runtime.busy || runtime.waiters.length > 0) {
    noteComfyActivity(cfg)
    return
  }
  const elapsed = Date.now() - runtime.lastActivity
  if (elapsed < ms) {
    runtime.idleTimer = setTimeout(() => {
      void maybeIdleShutdown(cfg)
    }, ms - elapsed)
    runtime.idleTimer.unref?.()
    return
  }
  if (!(await isRunning(cfg))) return
  try {
    const queue = await getJson(`${cfg.baseUrl}/queue`, 2500)
    const running = Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0
    const pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0
    if (running + pending > 0) {
      noteComfyActivity(cfg)
      return
    }
  } catch {
    // If the queue cannot be read, fall through to the stop attempt.
  }
  const result = await stopServer(cfg)
  if (result.stopped) runtime.lastIdleStopAt = Date.now()
}

/** Serialize local requests against one ComfyUI server, FIFO across sessions. */
async function acquireComfySlot(
  cfg: ComfyConfig,
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<() => void> {
  const runtime = runtimeFor(cfg)
  const release = () => {
    runtime.busy = false
    noteComfyActivity(cfg)
    const next = runtime.waiters.shift()
    if (next) {
      runtime.busy = true
      next.resolve()
    }
  }

  if (!runtime.busy) {
    runtime.busy = true
    noteComfyActivity(cfg)
    return release
  }

  await onProgress?.("Waiting for another local ComfyUI request to finish")
  if (signal?.aborted) throw new Error("Cancelled.")
  await new Promise<void>((resolve, reject) => {
    let onAbort: () => void
    const waiter = {
      resolve: () => {
        signal?.removeEventListener("abort", onAbort)
        resolve()
      },
    }
    onAbort = () => {
      const index = runtime.waiters.indexOf(waiter)
      if (index >= 0) runtime.waiters.splice(index, 1)
      reject(new Error("Cancelled."))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    runtime.waiters.push(waiter)
  })
  noteComfyActivity(cfg)

  let released = false
  return () => {
    if (released) return
    released = true
    release()
  }
}

export interface IdleState {
  timeoutMinutes: number
  busy: boolean
  queued: number
  lastActivityAt: number | null
  lastIdleStopAt: number | null
}

export function describeIdleState(cfg: ComfyConfig): IdleState {
  const runtime = runtimeFor(cfg)
  return {
    timeoutMinutes: (cfg.idleTimeoutMs ?? 0) / 60_000,
    busy: runtime.busy,
    queued: runtime.waiters.length,
    lastActivityAt: runtime.lastActivity || null,
    lastIdleStopAt: runtime.lastIdleStopAt ?? null,
  }
}

export interface QueueSummary {
  running: number
  pending: number
}

/** Current ComfyUI queue depth, or null when the server is unreachable. */
export async function getQueueSummary(cfg: ComfyConfig): Promise<QueueSummary | null> {
  try {
    const queue = await getJson(`${cfg.baseUrl}/queue`, 2500)
    return {
      running: Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0,
      pending: Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0,
    }
  } catch {
    return null
  }
}

/** Human-readable progress line for our prompt's place in the ComfyUI queue. */
export function queueProgressStatus(queue: any, promptId: string): string {
  const running: any[] = Array.isArray(queue?.queue_running) ? queue.queue_running : []
  const pending: any[] = Array.isArray(queue?.queue_pending) ? queue.queue_pending : []
  if (running.some((job) => Array.isArray(job) && job[1] === promptId)) {
    return `Rendering (queue: ${running.length} running, ${pending.length} pending)`
  }
  const pendingIndex = pending.findIndex((job) => Array.isArray(job) && job[1] === promptId)
  if (pendingIndex >= 0) {
    return `Queued: position ${pendingIndex + 1} of ${pending.length} (${running.length} running)`
  }
  if (running.length + pending.length > 0) {
    return `Waiting (ComfyUI queue: ${running.length} running, ${pending.length} pending)`
  }
  return "Waiting for a free slot"
}

/**
 * Tracks ComfyUI WebSocket execution events for one prompt and turns them into
 * concise status text. Pure (no socket code) so it is easy to test.
 */
export class ComfyProgressTracker {
  private promptId?: string
  private lastStatus = ""
  private stepProgressSeen = false

  constructor(promptId?: string) {
    this.promptId = promptId
  }

  setPromptId(promptId: string): void {
    this.promptId = promptId
  }

  hasStepProgress(): boolean {
    return this.stepProgressSeen
  }

  handleRaw(raw: string): string | undefined {
    try {
      const message = JSON.parse(raw)
      return this.handle(message?.type, message?.data)
    } catch {
      return undefined
    }
  }

  handle(type: unknown, data: any): string | undefined {
    if (typeof type !== "string" || !data || typeof data !== "object") return undefined
    const eventPrompt = typeof data.prompt_id === "string" ? data.prompt_id : undefined
    if (this.promptId && eventPrompt && eventPrompt !== this.promptId) return undefined

    if (type === "progress") {
      return this.emitProgress(Number(data.value), Number(data.max))
    }
    if (type === "progress_state") {
      const nodes =
        data.nodes && typeof data.nodes === "object" ? (Object.values(data.nodes) as any[]) : []
      // Ignore 0/1 utility-node transitions (encode/decode); keep real step
      // progress from sampler nodes. The dedicated `progress` event still
      // covers single-step samplers.
      const running = nodes.filter(
        (node) =>
          node &&
          node.state === "running" &&
          Number.isFinite(Number(node.value)) &&
          Number.isFinite(Number(node.max)) &&
          Number(node.max) > 1,
      )
      const active = running[0]
      if (!active) return undefined
      return this.emitProgress(Number(active.value), Number(active.max))
    }
    return undefined
  }

  private emitProgress(value: number, max: number): string | undefined {
    if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return undefined
    const clean = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10))
    const status = `Rendering ${clean(Math.max(0, value))}/${clean(max)}`
    this.stepProgressSeen = true
    if (status === this.lastStatus) return undefined
    this.lastStatus = status
    return status
  }
}

interface ComfySocketHandle {
  ready: Promise<void>
  close: () => void
}

function openComfySocket(
  cfg: ComfyConfig,
  clientId: string,
  onMessage: (raw: string) => void,
): ComfySocketHandle | undefined {
  if (typeof WebSocket !== "function") return undefined
  let url: string
  try {
    const base = new URL(cfg.baseUrl)
    base.protocol = base.protocol === "https:" ? "wss:" : "ws:"
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/ws`
    base.search = `clientId=${encodeURIComponent(clientId)}`
    url = base.toString()
  } catch {
    return undefined
  }
  let socket: WebSocket
  try {
    socket = new WebSocket(url)
  } catch {
    return undefined
  }

  let settled = false
  const ready = new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve()
    }, 1000)
    timer.unref?.()
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    socket.addEventListener("open", finish, { once: true })
    socket.addEventListener("error", finish, { once: true })
    socket.addEventListener("close", finish, { once: true })
  })
  socket.addEventListener("message", (event: MessageEvent) => {
    if (typeof event.data === "string") onMessage(event.data)
  })
  socket.addEventListener("error", () => {})

  return {
    ready,
    close: () => {
      try {
        socket.close()
      } catch {
        // Already closed.
      }
    },
  }
}

export async function isRunning(cfg: ComfyConfig, ms = 2500): Promise<boolean> {
  try {
    const stats = await getJson(`${cfg.baseUrl}/system_stats`, ms)
    return Boolean(stats?.system)
  } catch {
    return false
  }
}

async function startServer(cfg: ComfyConfig): Promise<void> {
  if (!existsSync(join(cfg.home, "main.py"))) {
    throw new Error(
      `ComfyUI not found at ${cfg.home}. Set COMFYUI_HOME or add {"home": "/path/to/ComfyUI"} to ${configFilePath()}.`,
    )
  }
  if (!existsSync(cfg.python)) {
    throw new Error(
      `Python interpreter not found at ${cfg.python}. Set COMFYUI_PYTHON or add {"python": "..."} to ${configFilePath()}.`,
    )
  }

  const url = new URL(cfg.baseUrl)
  const port = url.port || "8188"
  const host = url.hostname

  const fd = openSync(cfg.logFile, "a")
  const child = spawn(
    cfg.python,
    [
      join(cfg.home, "main.py"),
      "--base-directory",
      cfg.home,
      "--listen",
      host,
      "--port",
      port,
      "--disable-auto-launch",
    ],
    {
      cwd: cfg.home,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, PYTHONUNBUFFERED: "1", HF_HUB_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" },
    },
  )
  child.on("error", () => {})
  closeSync(fd)
  child.unref()

  const deadline = Date.now() + cfg.startTimeoutMs
  while (Date.now() < deadline) {
    await sleep(1000)
    if (await isRunning(cfg, 2000)) return
  }
  throw new Error(
    `ComfyUI did not start within ${Math.round(cfg.startTimeoutMs / 1000)}s. See ${cfg.logFile}.`,
  )
}

function listWindowsProcesses(): Array<{ pid: number; command: string }> {
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"
  try {
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", timeout: 15_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
    )
    return parseWindowsProcessList(output)
  } catch {
    return []
  }
}

function listUnixPsProcesses(platform: string): Array<{ pid: number; command: string }> {
  const variants =
    platform === "darwin"
      ? [
          ["-axo", "pid=,command="],
          ["-eo", "pid=,args="],
        ]
      : [
          ["-eo", "pid=,args="],
          ["-axo", "pid=,command="],
        ]
  for (const args of variants) {
    try {
      return parsePsProcesses(execFileSync("ps", args, { encoding: "utf8", timeout: 10_000 }))
    } catch {
      // Try the next ps flavour.
    }
  }
  return []
}

/** Find ComfyUI processes belonging to this checkout, or serving this port. */
export function findServerPids(cfg: ComfyConfig, platform = process.platform): number[] {
  const main = pathApi(platform).join(cfg.home, "main.py")
  const port = new URL(cfg.baseUrl).port || "8188"
  let rows: Array<{ pid: number; command: string }> = []

  if (platform === "win32") {
    rows = listWindowsProcesses()
  } else if (platform === "linux") {
    try {
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue
        try {
          const command = readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ").trim()
          if (command) rows.push({ pid: Number(entry), command })
        } catch {
          // Process exited or is not readable; ignore it.
        }
      }
    } catch {
      rows = listUnixPsProcesses(platform)
    }
  } else {
    rows = listUnixPsProcesses(platform)
  }

  return [
    ...new Set(
      rows
        .filter(
          (row) =>
            row.pid !== process.pid && matchesServerCommand(row.command, main, port, platform),
        )
        .map((row) => row.pid),
    ),
  ]
}

function killServerPid(pid: number, force: boolean): void {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])], {
        stdio: "ignore",
        timeout: 10_000,
        windowsHide: true,
      })
      return
    } catch {
      // Fall back to Node's process.kill below.
    }
  }
  try {
    process.kill(pid, force ? "SIGKILL" : "SIGTERM")
  } catch {
    // Already gone.
  }
}

export interface StopResult {
  wasRunning: boolean
  stopped: boolean
  pids: number[]
  message: string
}

/** Prompt-upsampler text encoders installed in models/text_encoders. */
export function listPromptUpsamplers(cfg: ComfyConfig): string[] {
  try {
    return readdirSync(join(cfg.home, "models", "text_encoders"))
      .filter((name) => /prompt.*upsampl|qwen3\.5_9b/i.test(name))
      .sort()
  } catch {
    return []
  }
}

export function pickPromptUpsampler(cfg: ComfyConfig, requested?: string): string {
  const available = listPromptUpsamplers(cfg)
  if (!available.length) {
    throw new Error(
      `No prompt upsampler in ${join(cfg.home, "models", "text_encoders")}. Expected a qwen3.5_9b prompt-upsampler file.`,
    )
  }
  if (requested) {
    const match =
      available.find((name) => name === requested) ??
      available.find((name) => name.toLowerCase() === requested.toLowerCase())
    if (!match) throw new Error(`Unknown prompt upsampler "${requested}". Installed: ${available.join(", ")}`)
    return match
  }
  return available[0]
}

/** Graph that rewrites a prompt with the local TextGenerate upsampler. */
export function buildEnhanceGraph(cfg: ComfyConfig, prompt: string): Graph {
  const file =
    process.env.COMFYUI_PROMPT_UPSAMPLER || pickPromptUpsampler(cfg)
  const type = process.env.COMFYUI_PROMPT_UPSAMPLER_TYPE || "flux3"
  return {
    "1": { class_type: "CLIPLoader", inputs: { clip_name: file, type, device: "default" } },
    "2": {
      class_type: "TextGenerate",
      inputs: {
        clip: ["1", 0],
        prompt,
        max_length: 512,
        sampling_mode: "off",
        use_default_template: true,
      },
    },
    "3": {
      class_type: "SaveText",
      inputs: { text: ["2", 0], filename_prefix: "opencode_enhance", format: "txt" },
    },
  }
}

/** Run the local prompt upsampler and return the rewritten prompt. */
export async function enhancePrompt(
  cfg: ComfyConfig,
  prompt: string,
  signal?: AbortSignal,
): Promise<string> {
  const started = Date.now()
  const { entry } = await submitAndWait(cfg, buildEnhanceGraph(cfg, prompt), started, undefined, signal)
  const text = entry?.outputs?.["3"]?.text?.[0]
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("Prompt enhancement returned no text.")
  }
  const files = entry?.outputs?.["3"]?.files
  if (Array.isArray(files)) {
    for (const file of files) {
      await unlink(join(cfg.home, "output", file.subfolder ?? "", file.filename)).catch(() => {})
    }
  }
  return text.trim()
}

/** Ask ComfyUI to stop the current job (POST /interrupt). */
export async function interrupt(cfg: ComfyConfig): Promise<{ interrupted: boolean }> {
  try {
    const res = await fetch(`${cfg.baseUrl}/interrupt`, { method: "POST" })
    return { interrupted: res.ok }
  } catch {
    return { interrupted: false }
  }
}

/** Wire an AbortSignal to /interrupt; returns a cleanup function. */
function watchInterrupt(cfg: ComfyConfig, signal?: AbortSignal): () => void {
  if (!signal) return () => {}
  if (signal.aborted) {
    void interrupt(cfg)
    return () => {}
  }
  const onAbort = () => {
    void interrupt(cfg)
  }
  signal.addEventListener("abort", onAbort, { once: true })
  return () => signal.removeEventListener("abort", onAbort)
}

export interface StartResult {
  wasRunning: boolean
  running: boolean
  baseUrl: string
  home: string
  logFile: string
  durationMs: number
  message: string
}

/**
 * Start the local ComfyUI server if needed and wait until /system_stats
 * responds. Does not queue a workflow or load a model, so local models can boot
 * the server explicitly instead of generating a throwaway test image.
 */
export async function startComfyServer(
  cfg: ComfyConfig,
  onProgress?: Progress,
): Promise<StartResult> {
  const started = Date.now()
  const wasRunning = await isRunning(cfg)
  if (!wasRunning) {
    await onProgress?.("Starting ComfyUI (first load can take a minute)")
    await startServer(cfg)
  }
  const running = await isRunning(cfg)
  if (!running) {
    throw new Error(`ComfyUI is not responding at ${cfg.baseUrl}. Check ${cfg.logFile}.`)
  }
  return {
    wasRunning,
    running: true,
    baseUrl: cfg.baseUrl,
    home: cfg.home,
    logFile: cfg.logFile,
    durationMs: Date.now() - started,
    message: wasRunning ? "ComfyUI is already running." : "ComfyUI started and is ready.",
  }
}

export async function stopServer(cfg: ComfyConfig, timeoutMs = 10_000): Promise<StopResult> {
  const wasRunning = await isRunning(cfg)
  const pids = findServerPids(cfg)

  if (pids.length === 0) {
    return {
      wasRunning,
      stopped: !wasRunning,
      pids,
      message: wasRunning
        ? "ComfyUI responds but no matching process was found, so nothing was killed."
        : "ComfyUI is not running.",
    }
  }

  for (const pid of pids) killServerPid(pid, false)

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(300)
    if (!(await isRunning(cfg, 1000))) {
      return { wasRunning, stopped: true, pids, message: "ComfyUI stopped." }
    }
  }

  for (const pid of pids) killServerPid(pid, true)
  await sleep(500)
  const stillRunning = await isRunning(cfg, 1500)
  return {
    wasRunning,
    stopped: !stillRunning,
    pids,
    message: stillRunning
      ? "ComfyUI is still responding after a forced stop."
      : "ComfyUI ignored the stop signal and was stopped forcefully.",
  }
}

function executionError(entry: any): string | undefined {
  const status = entry?.status
  if (!status || status.status_str !== "error") return undefined
  for (const message of status.messages ?? []) {
    const [type, data] = message
    if (type === "execution_error") {
      const parts = [data?.exception_type, data?.exception_message].filter(Boolean)
      if (parts.length) return parts.join(": ")
    }
  }
  return "ComfyUI reported an execution error."
}

interface SavedImage {
  filename: string
  subfolder: string
  type: string
}

function allImages(entry: any): SavedImage[] {
  const images: SavedImage[] = []
  for (const output of Object.values(entry?.outputs ?? {}) as any[]) {
    if (Array.isArray(output?.images)) images.push(...output.images)
  }
  return images
}

function firstImage(entry: any): SavedImage | undefined {
  return allImages(entry)[0]
}

/* ------------------------------------------------------------------ */
/* Render metadata: PNG iTXt chunks, JSON sidecars, recent-render list */
/* ------------------------------------------------------------------ */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const METADATA_KEYWORD = "comfy_local"

let crcTable: Uint32Array | undefined

function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of buf) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, "latin1")
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

/** iTXt payload: keyword \0 flag method language \0 translated \0 text (UTF-8). */
function encodeITxt(keyword: string, text: string): Buffer {
  return Buffer.concat([
    Buffer.from(keyword, "latin1"),
    Buffer.alloc(5), // separator + compression flag/method + empty language + translated keyword
    Buffer.from(text, "utf8"),
  ])
}

/** Read tEXt and uncompressed iTXt chunks from a PNG buffer. */
export function readPngText(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return out

  let offset = 8
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString("latin1", offset + 4, offset + 8)
    const start = offset + 8
    const end = start + length
    if (end + 4 > buf.length) break

    if (type === "tEXt" || type === "iTXt") {
      const data = buf.subarray(start, end)
      const nul = data.indexOf(0)
      if (nul > 0) {
        const keyword = data.toString("latin1", 0, nul)
        if (type === "tEXt") {
          out[keyword] = data.toString("latin1", nul + 1)
        } else if (data[nul + 1] === 0) {
          let p = nul + 3 // skip compression flag + method
          const languageEnd = data.indexOf(0, p)
          if (languageEnd >= 0) {
            p = languageEnd + 1
            const translatedEnd = data.indexOf(0, p)
            if (translatedEnd >= 0) out[keyword] = data.toString("utf8", translatedEnd + 1)
          }
        }
      }
    }

    if (type === "IEND") break
    offset = end + 4
  }
  return out
}

/** Insert (or add) an iTXt chunk right after IHDR. Returns the input on failure. */
export function injectPngText(buf: Buffer, keyword: string, text: string): Buffer {
  if (buf.length < 16 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return buf
  const ihdrLength = buf.readUInt32BE(8)
  const insertAt = 8 + 12 + ihdrLength
  if (insertAt > buf.length) return buf
  const chunk = pngChunk("iTXt", encodeITxt(keyword, text))
  return Buffer.concat([buf.subarray(0, insertAt), chunk, buf.subarray(insertAt)])
}

function metadataFromGraph(graph: unknown): Partial<RenderInfo> | undefined {
  if (!graph || typeof graph !== "object") return undefined
  const nodes = Object.values(graph as Record<string, any>)
  let seed: number | undefined
  let width: number | undefined
  let height: number | undefined
  let steps: number | undefined
  let model: string | undefined
  const texts: string[] = []

  for (const node of nodes) {
    const inputs = node?.inputs ?? {}
    if (seed === undefined && typeof inputs.seed === "number") seed = inputs.seed
    if (width === undefined && typeof inputs.width === "number") width = inputs.width
    if (height === undefined && typeof inputs.height === "number") height = inputs.height
    if (steps === undefined && typeof inputs.steps === "number") steps = inputs.steps
    if (typeof inputs.text === "string" && inputs.text.trim()) texts.push(inputs.text)
    if (!model && node?.class_type === "UNETLoader") model = "z-image-turbo"
    if (!model && node?.class_type === "CheckpointLoaderSimple") model = "sdxl"
  }

  if (seed === undefined && !texts.length) return undefined
  return { seed, width, height, steps, model, prompt: texts[0], negativePrompt: texts[1] }
}

function pickMetadata(meta: Partial<RenderMetadata>): Partial<RenderInfo> {
  const out: Partial<RenderInfo> = {}
  for (const key of [
    "seed",
    "prompt",
    "negativePrompt",
    "model",
    "modelFile",
    "slug",
    "width",
    "height",
    "steps",
    "style",
    "aspect",
    "negativePreset",
    "reference",
    "warnings",
    "lora",
    "control",
    "frameSet",
    "frameLabel",
    "kind",
    "upscale",
    "pixelate",
    "posterize",
    "crop",
    "composite",
    "edit",
    "subjectTile",
  ] as const) {
    if (meta[key] !== undefined) out[key] = meta[key] as never
  }
  return out
}

/**
 * Recover what is known about a render: JSON sidecar first, then the PNG's own
 * text chunks (our metadata, then ComfyUI's workflow graph), then the filename.
 */
export function readRenderInfo(pngPath: string): RenderInfo | undefined {
  if (!existsSync(pngPath)) return undefined
  const stat = statSync(pngPath)

  // A sidecar passed directly (…png.json) is valid input too.
  if (pngPath.toLowerCase().endsWith(".json")) {
    try {
      const meta = JSON.parse(readFileSync(pngPath, "utf8")) as RenderMetadata
      return {
        path: pngPath,
        file: meta.file || basename(pngPath).replace(/\.json$/i, ""),
        mtimeMs: stat.mtimeMs,
        ...pickMetadata(meta),
        source: "metadata",
      }
    } catch {
      return undefined
    }
  }

  const info: RenderInfo = {
    path: pngPath,
    file: basename(pngPath),
    mtimeMs: stat.mtimeMs,
    source: "filename",
  }

  try {
    const sidecar = JSON.parse(readFileSync(`${pngPath}.json`, "utf8")) as RenderMetadata
    Object.assign(info, pickMetadata(sidecar))
    info.source = "metadata"
    return info
  } catch {
    // No sidecar (or unreadable); fall through to the PNG.
  }

  try {
    const text = readPngText(readFileSync(pngPath))
    const own = text[METADATA_KEYWORD]
    if (own) {
      Object.assign(info, pickMetadata(JSON.parse(own)))
      info.source = "metadata"
      return info
    }
    if (text.prompt) {
      const fromGraph = metadataFromGraph(JSON.parse(text.prompt))
      if (fromGraph) {
        Object.assign(info, fromGraph)
        info.source = "comfyui"
        return info
      }
    }
  } catch {
    // Not a PNG we can parse; the filename may still carry the seed.
  }

  // Legacy `<epoch-ms>-<seed>[-NN|-edit].png` fallback only; new
  // `<timestamp>-<slug>.png` names must never be parsed as a seed.
  const legacy = info.file.match(/^(\d+)-(\d+)(?:-\d+)?(?:-edit)?\.png$/i)
  if (legacy) info.seed = Number(legacy[2])
  return info
}

/** Recent PNG renders in `dir`, newest first. Missing directories yield []. */
export function listRenders(dir: string, limit = 10, offset = 0, query?: string): RenderInfo[] {
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => /\.png$/i.test(name))
  } catch {
    return []
  }

  const rows = names
    .map((name) => {
      const path = join(dir, name)
      try {
        return { path, mtimeMs: statSync(path).mtimeMs }
      } catch {
        return undefined
      }
    })
    .filter((row): row is { path: string; mtimeMs: number } => Boolean(row))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)

  const needle = query?.trim().toLowerCase()
  // Masks and reference images are PNGs too; without a seed or metadata they
  // are not renders, so keep them out of "recent renders" and "last".
  return rows
    .map(
      (row) =>
        readRenderInfo(row.path) ?? {
          path: row.path,
          file: basename(row.path),
          mtimeMs: row.mtimeMs,
          source: "filename",
        },
    )
    .filter((info) => info.seed !== undefined || info.prompt !== undefined)
    .filter((info) => {
      if (!needle) return true
      const haystack = [
        info.file,
        info.path,
        info.prompt ?? "",
        info.negativePrompt ?? "",
        info.model ?? "",
        info.kind ?? "",
        info.seed !== undefined ? String(info.seed) : "",
      ]
        .join(" ")
        .toLowerCase()
      return haystack.includes(needle)
    })
    .slice(offset, offset + limit)
}

async function writeRenderFiles(target: string, bytes: Buffer, meta: RenderMetadata): Promise<void> {
  let payload = bytes
  if (extname(target).toLowerCase() === ".png") {
    payload = injectPngText(bytes, METADATA_KEYWORD, JSON.stringify(meta))
  }
  await writeFile(target, payload)
  try {
    await writeFile(`${target}.json`, `${JSON.stringify(meta, null, 2)}\n`)
  } catch {
    // The PNG chunk already carries the metadata; a sidecar is a convenience.
  }
}

/**
 * Resolve a user-supplied file path. Absolute paths must exist. Relative paths
 * are checked against the session dir, the resolved output directory and
 * `<session>/art/comfy` (plus any extra dirs), accepting either `foo.png` or its
 * `foo.png.json` sidecar name. This lets bare render/mask names work no matter
 * whether the agent's working directory is the project root or a subfolder.
 */
function findFileInTree(root: string, names: Set<string>, maxDepth = 4): string | undefined {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: resolve(root), depth: 0 }]
  const visited = new Set<string>()
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!
    if (visited.has(dir)) continue
    visited.add(dir)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() && names.has(entry.name)) return join(dir, entry.name)
    }
    if (depth >= maxDepth) continue
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  return undefined
}

function resolveExistingUserPath(
  sessionDir: string,
  spec: string,
  extraDirs: string[] = [],
): string | undefined {
  const bare = !isAbsolute(spec) && !spec.includes("/") && !spec.includes("\\")
  const variants = [spec]
  if (/\.json$/i.test(spec)) variants.push(spec.replace(/\.json$/i, ""))
  if (bare && !/\.[A-Za-z0-9]{1,6}$/.test(spec)) {
    variants.push(`${spec}.png`, `${spec}.png.json`)
  }
  if (isAbsolute(spec)) {
    for (const variant of variants) if (existsSync(variant)) return variant
    return undefined
  }
  const outputDir = resolveOutputConfig(sessionDir).dir
  const bases = [sessionDir, outputDir, join(sessionDir, "art", "comfy"), ...extraDirs]
  const seen = new Set<string>()
  for (const base of bases) {
    const resolvedBase = resolve(base)
    if (seen.has(resolvedBase)) continue
    seen.add(resolvedBase)
    for (const variant of variants) {
      const candidate = resolve(resolvedBase, variant)
      if (existsSync(candidate)) return candidate
    }
  }
  // Bare filenames (e.g. from a model that only knows the PNG basename) also
  // search subfolders of the resolved output dirs, such as art/comfy/local_ai_test.
  if (bare) {
    const names = new Set(variants)
    const roots = [outputDir, join(sessionDir, "art", "comfy"), ...extraDirs]
    const searched = new Set<string>()
    for (const root of roots) {
      const resolvedRoot = resolve(root)
      if (searched.has(resolvedRoot)) continue
      searched.add(resolvedRoot)
      const found = findFileInTree(resolvedRoot, names)
      if (found) return found
    }
  }
  return undefined
}

function missingPathMessage(sessionDir: string, spec: string, prefix: string): string {
  const fallback = isAbsolute(spec) ? spec : resolve(sessionDir, spec)
  const hint = ' If this is a render, locate it with comfy_list({ query: "<filename or prompt fragment>" }) before assuming it moved or was deleted.'
  if (isAbsolute(spec)) return `${prefix}: ${fallback}.${hint}`
  return `${prefix}: ${fallback} (also checked ${resolveOutputConfig(sessionDir).dir}).${hint}`
}

function resolveSeedFrom(sessionDir: string, spec: string): { seed: number; file: string } {
  if (spec === "last") {
    const dir = resolveOutputConfig(sessionDir).dir
    const [latest] = listRenders(dir, 1)
    if (!latest || latest.seed === undefined) {
      throw new Error(`No render with a recoverable seed in ${dir}. Pass seed explicitly.`)
    }
    return { seed: latest.seed, file: latest.path }
  }

  const path = resolveExistingUserPath(sessionDir, spec)
  if (!path) throw new Error(missingPathMessage(sessionDir, spec, "seed_from file not found"))
  const info = readRenderInfo(path)
  if (!info || info.seed === undefined) {
    throw new Error(`Could not recover a seed from ${path}. Pass seed explicitly.`)
  }
  return { seed: info.seed, file: path }
}

/** Resolve the render to replay: a PNG/sidecar path, or "last". */
export function resolveReplaySource(sessionDir: string, spec: string): RenderInfo {
  let source: string | undefined
  if (spec === "last") {
    const dir = resolveOutputConfig(sessionDir).dir
    const [latest] = listRenders(dir, 1)
    if (!latest) throw new Error(`No renders in ${dir} to replay.`)
    source = latest.path
  } else {
    source = resolveExistingUserPath(sessionDir, spec)
  }

  if (!source) throw new Error(missingPathMessage(sessionDir, spec, "replay_from file not found"))
  const info = readRenderInfo(source)
  if (!info) throw new Error(`Could not read render metadata from ${source}.`)
  if (info.kind === "upscale") {
    const factor = info.upscale?.factor ? `${info.upscale.factor}x ` : ""
    throw new Error(
      `${source} is an upscaled render (${factor}${info.width}x${info.height}), not a generation. ` +
        `Upscale its source with comfy_upscale, or replay_from the original render.`,
    )
  }
  if (info.kind === "edit") {
    throw new Error(
      `${source} is an edit, not a generation. Edit its source again (comfy_edit), or replay_from the source render.`,
    )
  }
  if (info.kind === "remove") {
    throw new Error(
      `${source} is a remove result, not a generation. Start from its source render, or remove again with comfy_remove.`,
    )
  }
  if (info.kind === "pixelate") {
    throw new Error(
      `${source} is a pixelated post-process, not a generation. Replay its source render, or run comfy_pixelate again.`,
    )
  }
  if (info.kind === "posterize") {
    throw new Error(
      `${source} is a posterized post-process, not a generation. Replay its source render, or run comfy_posterize again.`,
    )
  }
  if (info.kind === "crop") {
    throw new Error(
      `${source} is a cropped/scaled copy, not a generation. Replay its source render, or crop again with comfy_crop.`,
    )
  }
  if (info.kind === "composite") {
    throw new Error(
      `${source} is a composite image, not a generation. Replay its base or layer source render, or composite again with comfy_composite.`,
    )
  }
  if (!info.prompt?.trim()) {
    throw new Error(`No prompt recorded in ${source}. Pass prompt explicitly.`)
  }
  if (info.seed === undefined) {
    throw new Error(`No seed recorded in ${source}. Pass seed explicitly.`)
  }
  return info
}

export interface RenderMetadataDetails {
  /** Resolved PNG or sidecar path that matched the request. */
  path: string
  /** Sidecar path when present and readable. */
  sidecarPath?: string
  /** Normalized metadata recovered from sidecar, PNG chunk or filename. */
  info: RenderInfo
  /** Raw sidecar JSON when present (includes fields not in RenderInfo). */
  sidecar?: RenderMetadata
}

/**
 * Read a render's metadata from a PNG/sidecar name or `"last"`. Bare filenames
 * are resolved against the session dir, resolved output dir and art/comfy.
 */
export function readRenderMetadata(sessionDir: string, spec: string): RenderMetadataDetails {
  let resolved: string | undefined
  if (spec === "last") {
    const dir = resolveOutputConfig(sessionDir).dir
    const [latest] = listRenders(dir, 1)
    if (!latest) throw new Error(`No renders in ${dir}.`)
    resolved = latest.path
  } else {
    resolved = resolveExistingUserPath(sessionDir, spec)
  }
  if (!resolved) throw new Error(missingPathMessage(sessionDir, spec, "Render not found"))
  const info = readRenderInfo(resolved)
  if (!info) throw new Error(`Could not read render metadata from ${resolved}.`)
  const sidecarCandidate = /\.json$/i.test(resolved) ? resolved : `${resolved}.json`
  let sidecar: RenderMetadata | undefined
  if (existsSync(sidecarCandidate)) {
    try {
      sidecar = JSON.parse(readFileSync(sidecarCandidate, "utf8")) as RenderMetadata
    } catch {
      // Fall back to the PNG metadata embedded in the file.
    }
  }
  return {
    path: resolved,
    ...(sidecar ? { sidecarPath: sidecarCandidate } : {}),
    info,
    ...(sidecar ? { sidecar } : {}),
  }
}

/**
 * Recorded settings fill only the fields the caller left unset. Seed follows a
 * separate precedence (explicit seed > seed_from > recorded seed).
 */
export function mergeReplayInput(input: GenerateInput, replay?: RenderInfo): GenerateInput {
  if (!replay) return input
  return {
    ...input,
    prompt: input.prompt?.trim() ? input.prompt : (replay.prompt ?? input.prompt),
    negativePrompt: input.negativePrompt ?? replay.negativePrompt,
    model: input.model ?? replay.model,
    modelFile: input.modelFile ?? replay.modelFile,
    width: input.width ?? replay.width,
    height: input.height ?? replay.height,
    steps: input.steps ?? replay.steps,
  }
}

async function ensureServer(cfg: ComfyConfig, autoStart: boolean | undefined, onProgress?: Progress) {
  if (await isRunning(cfg)) return
  if (autoStart === false) {
    throw new Error(
      `ComfyUI is not running at ${cfg.baseUrl} and auto_start is disabled. Start it with: ${cfg.python} ${join(cfg.home, "main.py")}`,
    )
  }
  await onProgress?.("Starting ComfyUI (first load can take a minute)")
  await startServer(cfg)
}

/** Queue a graph, wait for it to leave the queue, and return the history entry. */
async function submitAndWait(
  cfg: ComfyConfig,
  graph: Graph,
  started: number,
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<{ promptId: string; entry: any }> {
  if (signal?.aborted) throw new Error("Cancelled.")
  const release = await acquireComfySlot(cfg, onProgress, signal)
  let promptId = ""
  let socket: ComfySocketHandle | undefined
  let socketDone = false
  let lastStatus = ""
  let progressChain: Promise<void> = Promise.resolve()
  const tracker = new ComfyProgressTracker()
  const emitStatus = (status: string): Promise<void> => {
    if (!status || status === lastStatus) return progressChain
    lastStatus = status
    progressChain = progressChain
      .then(async () => {
        await onProgress?.(status)
      })
      .catch(() => {})
    return progressChain
  }

  try {
    const clientId = `opencode-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    if (onProgress) {
      socket = openComfySocket(cfg, clientId, (raw) => {
        if (socketDone) return
        const status = tracker.handleRaw(raw)
        if (status) void emitStatus(status)
      })
      if (socket) await socket.ready
    }
    if (signal?.aborted) throw new Error("Cancelled.")
    const submit = await fetch(`${cfg.baseUrl}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
      signal,
    })
    const submitted = await submit.json().catch(() => ({}))
    if (!submit.ok || !submitted?.prompt_id) {
      const detail = submitted?.error?.message || submitted?.node_errors || submitted
      throw new Error(`ComfyUI rejected the workflow: ${JSON.stringify(detail).slice(0, 800)}`)
    }
    promptId = submitted.prompt_id
    tracker.setPromptId(promptId)

    const deadline = started + cfg.generationTimeoutMs
    let entry: any
    let failures = 0
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("Cancelled.")
      await sleep(700)
      try {
        const history = await getJson(`${cfg.baseUrl}/history/${promptId}`, 5000)
        entry = history?.[promptId]
        if (entry) break
        const queue = await getJson(`${cfg.baseUrl}/queue`, 5000)
        failures = 0
        const status = queueProgressStatus(queue, promptId)
        // Once the socket has delivered real step counts, don't overwrite them
        // with the coarser queue-only "Rendering" status.
        if (!(tracker.hasStepProgress() && status.startsWith("Rendering (queue:"))) {
          await emitStatus(status)
        }
      } catch {
        // A few missed polls are normal while the server swaps models; a long
        // run of them means it died, and waiting for the 15-minute deadline
        // would just look like a hang.
        if (++failures >= 5) {
          throw new Error(
            `ComfyUI stopped responding during the render (it may have crashed). Check ${cfg.logFile}, then retry.`,
          )
        }
      }
    }

    if (!entry) {
      throw new Error(
        `Timed out after ${Math.round((Date.now() - started) / 1000)}s waiting for ComfyUI.`,
      )
    }
    await progressChain
    const failure = executionError(entry)
    if (failure) throw new Error(`ComfyUI failed: ${failure}`)
    return { promptId, entry }
  } finally {
    socketDone = true
    socket?.close()
    release()
  }
}

async function downloadImage(cfg: ComfyConfig, image: SavedImage): Promise<Buffer> {
  const query = new URLSearchParams({
    filename: image.filename,
    subfolder: image.subfolder ?? "",
    type: image.type ?? "output",
  })
  const fileRes = await fetch(`${cfg.baseUrl}/view?${query.toString()}`)
  if (!fileRes.ok) throw new Error(`Could not download image: HTTP ${fileRes.status}`)
  return Buffer.from(await fileRes.arrayBuffer())
}

/** Width/height straight from the PNG IHDR. */
export function pngSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

/** Upscale model files installed in ComfyUI's models/upscale_models. */
export function listUpscalers(cfg: ComfyConfig): string[] {
  try {
    return readdirSync(join(cfg.home, "models", "upscale_models"))
      .filter((name) => /\.(pth|safetensors)$/i.test(name))
      .sort()
  } catch {
    return []
  }
}

/**
 * ComfyUI's ImageUpscaleWithModel tiles inputs larger than 512 px internally
 * (512 px tiles, 32 px overlap, auto-halving on OOM), so large outputs are
 * already seam-blended; expose that in metadata/results.
 */
export function upscaleIsTiled(sourceWidth: number, sourceHeight: number): boolean {
  return sourceWidth > 512 || sourceHeight > 512
}

/** Pick an installed upscaler, preferring the RealESRGAN for the asked factor. */
export function pickUpscaler(cfg: ComfyConfig, requested: string | undefined, factor: number): string {
  const available = listUpscalers(cfg)
  if (!available.length) {
    throw new Error(
      `No upscale models in ${join(cfg.home, "models", "upscale_models")}. Download e.g. RealESRGAN_x4plus.pth and try again.`,
    )
  }
  if (requested) {
    const match =
      available.find((name) => name === requested) ??
      available.find((name) => name.toLowerCase() === requested.toLowerCase())
    if (!match) throw new Error(`Unknown upscale model "${requested}". Available: ${available.join(", ")}`)
    return match
  }
  const preferred = factor === 2 ? /real[-_]?esrgan.*x2/i : /real[-_]?esrgan.*x4/i
  return available.find((name) => preferred.test(name)) ?? available[0]
}

export function resolveImageSource(sessionDir: string, spec: string, what = "image"): string {
  let path: string | undefined
  if (spec === "last") {
    const dir = resolveOutputConfig(sessionDir).dir
    const [latest] = listRenders(dir, 1)
    if (!latest) throw new Error(`No renders in ${dir} to ${what}.`)
    path = latest.path
  } else {
    const extraDirs = what === "mask" ? [join(sessionDir, "art", "masks")] : []
    path = resolveExistingUserPath(sessionDir, spec, extraDirs)
  }

  // Accepting the sidecar is friendly; the pixels live next door.
  if (path && /\.json$/i.test(path)) path = path.replace(/\.json$/i, "")
  if (!path) throw new Error(missingPathMessage(sessionDir, spec, `${what} source not found`))
  if (!existsSync(path)) throw new Error(`${what} source not found: ${path}`)
  if (!pngSize(readFileSync(path))) throw new Error(`Not a PNG: ${path}`)
  return path
}

export function resolveUpscaleSource(sessionDir: string, spec: string): string {
  return resolveImageSource(sessionDir, spec, "upscale")
}

/**
 * Conventional mask for a source: `<stem>_mask.png` next to it, or in
 * `<session>/art/masks/`. The sibling wins when both exist. Masks are optional.
 */
export function findConventionalMask(sessionDir: string, sourcePath: string): string | undefined {
  const stem = basename(sourcePath).replace(/\.png$/i, "")
  const candidates = [
    join(dirname(sourcePath), `${stem}_mask.png`),
    join(sessionDir, "art", "masks", `${stem}_mask.png`),
  ]
  return candidates.find((candidate) => existsSync(candidate))
}

/** Clamp a mask box to the image, preserving its intent rather than skewing it. */export function clampMaskBox(
  box: { x: number; y: number; width: number; height: number },
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } {
  if (![box.x, box.y, box.width, box.height].every((value) => Number.isFinite(value))) {
    throw new Error("mask_box needs numeric x, y, width and height")
  }
  if (box.width <= 0 || box.height <= 0) throw new Error("mask_box width/height must be positive")

  const x = Math.max(0, Math.round(box.x))
  const y = Math.max(0, Math.round(box.y))
  const right = Math.min(width, Math.round(box.x + box.width))
  const bottom = Math.min(height, Math.round(box.y + box.height))
  if (right <= x || bottom <= y) throw new Error(`mask_box is outside the ${width}x${height} image`)
  return { x, y, width: right - x, height: bottom - y }
}

async function uploadImage(
  cfg: ComfyConfig,
  filePath: string,
): Promise<{ name: string; subfolder: string; inputPath: string }> {
  const bytes = readFileSync(filePath)
  const ext = extname(filePath) || ".png"
  const name = `opencode-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`
  const form = new FormData()
  form.append("image", new Blob([new Uint8Array(bytes)]), name)
  form.append("overwrite", "true")

  const res = await fetch(`${cfg.baseUrl}/upload/image`, { method: "POST", body: form })
  if (!res.ok) throw new Error(`Could not upload ${filePath}: HTTP ${res.status}`)
  const uploaded = (await res.json().catch(() => ({}))) as { name?: string; subfolder?: string }
  const filename = uploaded.name ?? name
  const subfolder = uploaded.subfolder ?? ""
  return { name: filename, subfolder, inputPath: join(cfg.home, "input", subfolder, filename) }
}

export function buildUpscaleGraph(loadedName: string, modelName: string): Graph {
  return {
    "1": { class_type: "LoadImage", inputs: { image: loadedName } },
    "2": { class_type: "UpscaleModelLoader", inputs: { model_name: modelName } },
    "3": {
      class_type: "ImageUpscaleWithModel",
      inputs: { upscale_model: ["2", 0], image: ["1", 0] },
    },
    "4": { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "opencode_upscale" } },
  }
}

interface EditGraphOptions {
  /** Uploaded image name inside ComfyUI's input directory. */
  image: string
  mask?:
    | { kind: "file"; name: string; invert: boolean }
    | { kind: "box"; x: number; y: number; width: number; height: number; invert: boolean }
    | { kind: "boxes"; boxes: CropBox[]; invert: boolean }
  prompt: string
  negativePrompt: string
  width: number
  height: number
  steps: number
  seed: number
  strength: number
  grow?: number
  feather?: number
  loras?: ResolvedLora[]
  /** ControlNet conditioning applied to positive/negative before sampling (SDXL). */
  control?: { image: string; model: string; strength: number }
  modelFile?: string
  sampler?: string
  scheduler?: string
  cfg?: number
  shift?: number
}

/**
 * img2img graph, with an optional per-pixel mask. The image is encoded to a
 * latent, re-noised, and sampled at `strength`; with a mask only the white
 * part of the latent is noised, so the rest survives untouched.
 */
export function buildEditGraph(cfg: ComfyConfig, model: string, opts: EditGraphOptions): Graph {
  const spec = MODELS[model]
  if (!spec) throw new Error(`Unknown model "${model}". Available: ${Object.keys(MODELS).join(", ")}`)

  const nodes: Graph = {}
  let counter = 0
  const add = (class_type: string, inputs: Record<string, unknown>): string => {
    const id = String(++counter)
    nodes[id] = { class_type, inputs }
    return id
  }
  const addLoraChain = (
    initialModel: [string, number],
    initialClip: [string, number],
  ): { modelRef: [string, number]; clipRef: [string, number] } => {
    let modelRef: [string, number] = initialModel
    let clipRef: [string, number] = initialClip
    for (const lora of opts.loras ?? []) {
      const id = add("LoraLoader", {
        model: modelRef,
        clip: clipRef,
        lora_name: lora.name,
        strength_model: lora.strength,
        strength_clip: lora.strengthClip,
      })
      modelRef = [id, 0]
      clipRef = [id, 1]
    }
    return { modelRef, clipRef }
  }

  let modelRef: [string, number]
  let vaeRef: [string, number]
  let positive: string
  let negative: string

  if (model === "z-image-turbo") {
    const unet = add("UNETLoader", {
      unet_name: pickFile(
        cfg,
        spec.unetDir,
        process.env.COMFYUI_ZIMAGE_UNET || spec.unet,
        spec.unetPattern,
        opts.modelFile,
      ),
      weight_dtype: "default",
    })
    const clip = add("CLIPLoader", {
      clip_name: pickFile(cfg, spec.clipDir, process.env.COMFYUI_ZIMAGE_CLIP || spec.clip, spec.clipPattern),
      type: spec.clipType,
      device: "default",
    })
    const vae = add("VAELoader", {
      vae_name: pickFile(cfg, spec.vaeDir, process.env.COMFYUI_ZIMAGE_VAE || spec.vae, spec.vaePattern),
    })
    const chain = addLoraChain([unet, 0], [clip, 0])
    positive = add("CLIPTextEncode", { clip: chain.clipRef, text: opts.prompt })
    negative = add("ConditioningZeroOut", { conditioning: [positive, 0] })
    modelRef = [
      add("ModelSamplingAuraFlow", {
        model: chain.modelRef,
        shift: opts.shift ?? spec.shift ?? 3,
      }),
      0,
    ]
    vaeRef = [vae, 0]
  } else if (model === "flux3" || model === "flux2") {
    const envPrefix = model === "flux3" ? "FLUX3" : "FLUX2"
    const unet = add("UNETLoader", {
      unet_name: pickFile(
        cfg,
        spec.unetDir,
        process.env[`COMFYUI_${envPrefix}_UNET`] || spec.unet,
        spec.unetPattern,
        opts.modelFile,
      ),
      weight_dtype: "default",
    })
    const clip = add("CLIPLoader", {
      clip_name: pickFile(
        cfg,
        spec.clipDir,
        process.env[`COMFYUI_${envPrefix}_CLIP`] || spec.clip,
        spec.clipPattern,
      ),
      type: spec.clipType,
      device: "default",
    })
    const vae = add("VAELoader", {
      vae_name: pickFile(
        cfg,
        spec.vaeDir,
        process.env[`COMFYUI_${envPrefix}_VAE`] || spec.vae,
        spec.vaePattern,
      ),
    })
    const chain = addLoraChain([unet, 0], [clip, 0])
    positive = add("CLIPTextEncode", { clip: chain.clipRef, text: opts.prompt })
    negative = add("CLIPTextEncode", { clip: chain.clipRef, text: opts.negativePrompt })
    modelRef = chain.modelRef
    vaeRef = [vae, 0]
  } else {
    const ckptEnv =
      model === "sdxl-inpaint" ? process.env.COMFYUI_SDXL_INPAINT_CKPT : process.env.COMFYUI_SDXL_CKPT
    const ckpt = add("CheckpointLoaderSimple", {
      ckpt_name: pickFile(
        cfg,
        spec.unetDir,
        ckptEnv || spec.unet,
        spec.unetPattern,
        opts.modelFile,
      ),
    })
    const chain = addLoraChain([ckpt, 0], [ckpt, 1])
    modelRef = chain.modelRef
    positive = add("CLIPTextEncode", { clip: chain.clipRef, text: opts.prompt })
    negative = add("CLIPTextEncode", { clip: chain.clipRef, text: opts.negativePrompt })
    vaeRef = [ckpt, 2]
  }

  const addMaskChain = (mask: NonNullable<EditGraphOptions["mask"]>): string => {
    let maskId: string
    if (mask.kind === "file") {
      maskId = add("LoadImageMask", { image: mask.name, channel: "red" })
    } else {
      const boxes = mask.kind === "boxes" ? mask.boxes : [mask]
      let destination = add("SolidMask", { value: 0, width: opts.width, height: opts.height })
      for (const box of boxes) {
        const source = add("SolidMask", {
          value: 1,
          width: box.width,
          height: box.height,
        })
        destination = add("MaskComposite", {
          destination: [destination, 0],
          source: [source, 0],
          x: box.x,
          y: box.y,
          operation: "add",
        })
      }
      maskId = destination
    }
    if (mask.invert) maskId = add("InvertMask", { mask: [maskId, 0] })
    if ((opts.grow ?? 0) > 0) {
      maskId = add("GrowMask", { mask: [maskId, 0], expand: opts.grow, tapered_corners: true })
    }
    if ((opts.feather ?? 0) > 0) {
      maskId = add("FeatherMask", {
        mask: [maskId, 0],
        left: opts.feather,
        top: opts.feather,
        right: opts.feather,
        bottom: opts.feather,
      })
    }
    return maskId
  }

  const image = add("LoadImage", { image: opts.image })
  let latent: [string, number]
  let negativeOutput = 0
  if (spec.inpaint) {
    if (!opts.mask) {
      throw new Error(
        `${model} requires a mask for inpainting. Pass mask or mask_box (or place <stem>_mask.png next to the source).`,
      )
    }
    const maskId = addMaskChain(opts.mask)
    const conditioned = add("InpaintModelConditioning", {
      positive: [positive, 0],
      negative: [negative, 0],
      vae: vaeRef,
      pixels: [image, 0],
      mask: [maskId, 0],
      noise_mask: true,
    })
    positive = conditioned
    negative = conditioned
    negativeOutput = 1
    latent = [conditioned, 2]
  } else {
    const encoded = add("VAEEncode", { pixels: [image, 0], vae: vaeRef })
    latent = [encoded, 0]
    if (opts.mask) {
      const maskId = addMaskChain(opts.mask)
      latent = [add("SetLatentNoiseMask", { samples: [encoded, 0], mask: [maskId, 0] }), 0]
    }
  }

  if (opts.control) {
    if (model !== "sdxl") {
      throw new Error("ControlNet is wired for sdxl only in this build.")
    }
    const controlImage = add("LoadImage", { image: opts.control.image })
    const controlScaled = add("ImageScale", {
      image: [controlImage, 0],
      upscale_method: "lanczos",
      width: opts.width,
      height: opts.height,
      crop: "disabled",
    })
    const controlLoader = add("ControlNetLoader", {
      control_net_name: opts.control.model,
    })
    const controlApply = add("ControlNetApplyAdvanced", {
      positive: [positive, 0],
      negative: [negative, negativeOutput],
      control_net: [controlLoader, 0],
      image: [controlScaled, 0],
      strength: opts.control.strength,
      start_percent: 0,
      end_percent: 1,
    })
    positive = controlApply
    negative = controlApply
    negativeOutput = 1
  }

  const sampler = add("KSampler", {
    model: modelRef,
    positive: [positive, 0],
    negative: [negative, negativeOutput],
    latent_image: latent,
    seed: opts.seed,
    steps: opts.steps,
    cfg: opts.cfg ?? spec.cfg,
    sampler_name: opts.sampler ?? spec.sampler,
    scheduler: opts.scheduler ?? (spec.scheduler === "flux2" ? "simple" : spec.scheduler),
    denoise: opts.strength,
  })
  const decoded = add("VAEDecode", { samples: [sampler, 0], vae: vaeRef })
  add("SaveImage", { images: [decoded, 0], filename_prefix: "opencode_edit" })

  return nodes
}

/**
 * Edit an existing render: img2img, optionally restricted to a mask. The
 * prompt defaults to the recorded one, so "polish this" needs no repetition.
 */
export async function edit(
  cfg: ComfyConfig,
  sessionDir: string,
  input: EditInput,
  onProgress?: Progress,
): Promise<EditResult> {
  const started = Date.now()
  const mode = input.mode === "remove" ? "remove" : "edit"
  const sourcePath = resolveImageSource(sessionDir, input.from, "edit")
  const size = pngSize(readFileSync(sourcePath))
  if (!size) throw new Error(`Not a PNG: ${sourcePath}`)
  const recorded = readRenderInfo(sourcePath)

  if (input.maskBoxes !== undefined && input.maskBoxes.length === 0) {
    throw new Error("mask_boxes needs at least one box.")
  }
  if (input.mask && input.maskBox) throw new Error("Pass either mask or mask_box, not both.")
  if (input.mask && input.maskBoxes?.length) throw new Error("Pass either mask or mask_boxes, not both.")
  if (input.maskBox && input.maskBoxes?.length) throw new Error("Pass either mask_box or mask_boxes, not both.")

  // #44: opt-in direct subject-tile mode skips the masked edit attempt. A
  // per-call prefer_subject_tile or project config can select it; a deliberate
  // non-subject masked edit can override config direct with prefer_subject_tile:false.
  const subjectRoute = resolveSubjectInsertRoute(sessionDir, {
    ...(input.preferSubjectTile !== undefined
      ? { preferSubjectTile: input.preferSubjectTile }
      : {}),
  })
  if (
    input.mode !== "remove" &&
    subjectRoute.mode === "direct" &&
    !(input.mask === "none" && input.preferSubjectTile !== true)
  ) {
    const redirectBoxes = input.maskBoxes?.length
      ? input.maskBoxes
      : input.maskBox
        ? [input.maskBox]
        : undefined
    throw new Error(
      directSubjectTileRedirect(cfg, sessionDir, {
        from: input.from,
        ...(input.mask ? { mask: input.mask } : {}),
        ...(redirectBoxes ? { maskBoxes: redirectBoxes } : {}),
        ...(input.prompt ? { prompt: input.prompt } : {}),
        route: subjectRoute,
      }),
    )
  }

  const model =
    input.model && MODELS[input.model]
      ? input.model
      : recorded?.model && MODELS[recorded.model]
        ? recorded.model
        : "z-image-turbo"
  const spec = MODELS[model]

  const basePrompt = input.prompt?.trim() ? input.prompt : recorded?.prompt
  if (!basePrompt?.trim()) {
    throw new Error("A prompt is required (the source has no prompt recorded).")
  }
  let prompt = basePrompt
  let negativePrompt = input.negativePrompt ?? recorded?.negativePrompt ?? ""
  let style: string | undefined
  if (input.style) {
    const styled = applyStyle(
      input.style,
      model,
      prompt,
      negativePrompt,
      resolveStyles(sessionDir).styles,
    )
    prompt = styled.prompt
    negativePrompt = styled.negativePrompt
    style = styled.style
  }
  let negativePreset: string | undefined
  if (input.negativePreset) {
    negativePrompt = applyNegativePreset(input.negativePreset, model, negativePrompt)
    negativePreset = input.negativePreset
  }

  const stylePack = input.style ? resolveStylePack(sessionDir, input.style) : undefined
  const resolvedLoras = resolveLoras(cfg, [
    ...(stylePack
      ? [
          {
            name: stylePack.lora,
            strength: stylePack.strength,
            strengthClip: stylePack.strengthClip,
          },
        ]
      : []),
    ...(input.loras ?? []),
  ])
  const steps = Math.min(Math.max(Math.round(input.steps ?? spec.steps), 1), 60)

  let seed: number
  let seedFrom: string | undefined
  if (Number.isFinite(input.seed)) {
    seed = Math.trunc(input.seed as number)
  } else if (input.seedFrom) {
    const reused = resolveSeedFrom(sessionDir, input.seedFrom)
    seed = reused.seed
    seedFrom = reused.file
  } else if (recorded?.seed !== undefined) {
    seed = recorded.seed
  } else {
    seed = Math.floor(Math.random() * 2 ** 32)
  }

  let maskSpec: EditGraphOptions["mask"]
  let maskPath: string | undefined
  let maskAuto = false

  if (input.mask === "none") {
    // Explicit opt-out even when a conventional mask exists.
  } else if (input.mask && input.mask !== "auto") {
    maskPath = resolveImageSource(sessionDir, input.mask, "mask")
  } else {
    maskPath = findConventionalMask(sessionDir, sourcePath)
    maskAuto = Boolean(maskPath)
    if (input.mask === "auto" && !maskPath) {
      const stem = basename(sourcePath).replace(/\.png$/i, "")
      throw new Error(
        `No conventional mask for ${sourcePath}. Expected ${stem}_mask.png next to it or in art/masks/.`,
      )
    }
  }

  if (maskPath) {
    const maskSize = pngSize(readFileSync(maskPath))
    if (maskSize?.width !== size.width || maskSize?.height !== size.height) {
      throw new Error(
        `Mask is ${maskSize?.width ?? "?"}x${maskSize?.height ?? "?"} but the source is ${size.width}x${size.height}.`,
      )
    }
    maskSpec = { kind: "file", name: "", invert: input.maskInvert === true }
  } else if (input.maskBox || input.maskBoxes?.length) {
    const boxes = (input.maskBox ? [input.maskBox] : input.maskBoxes!).map((box) =>
      clampMaskBox(box, size.width, size.height),
    )
    maskSpec =
      boxes.length === 1
        ? { kind: "box", ...boxes[0], invert: input.maskInvert === true }
        : { kind: "boxes", boxes, invert: input.maskInvert === true }
  }
  const grow = Math.max(0, Math.round(input.maskGrow ?? 0))
  const feather = Math.max(
    0,
    Math.round(input.maskFeather ?? (input.maskBox || input.maskBoxes?.length ? 12 : 0)),
  )

  if (spec.inpaint && !maskSpec) {
    throw new Error(
      `${model} requires a mask. Pass mask or mask_box (or provide a conventional <stem>_mask.png), or use model "sdxl" for an unmasked edit.`,
    )
  }

  // Omitting strength on a masked edit with a new prompt almost always means
  // "put this content here", not "gently polish"; default to strong denoise so
  // weak/local callers cannot accidentally leave the masked area unchanged.
  const explicitPrompt = input.prompt?.trim()
  const promptChanged = Boolean(explicitPrompt && explicitPrompt !== (recorded?.prompt ?? "").trim())
  const defaultStrength = promptChanged && maskSpec ? 0.9 : 0.35
  const strength = Math.min(Math.max(Number(input.strength ?? defaultStrength), 0.05), 0.95)

  let controlSpec: { path: string; model: string; strength: number } | undefined
  if (input.controlImage) {
    if (model !== "sdxl") {
      throw new Error("ControlNet on comfy_edit is SDXL-only in this build (sdxl, not sdxl-inpaint).")
    }
    const path = resolveImageSource(sessionDir, input.controlImage, "control image")
    const controlModel = pickControlnet(cfg, input.controlModel)
    const strength = Math.min(2, Math.max(0, Number(input.controlStrength ?? 1)))
    controlSpec = { path, model: controlModel, strength }
  }

  const outputConfig = resolveOutputConfig(sessionDir)
  if (!input.path) ensureOutputDir(outputConfig.dir)
  const stopWatching = watchInterrupt(cfg, input.signal)

  await ensureServer(cfg, input.autoStart, onProgress)
  await refreshModelCatalog(cfg)
  const sourceUpload = await uploadImage(cfg, sourcePath)
  const maskUpload = maskPath ? await uploadImage(cfg, maskPath) : undefined
  const controlUpload = controlSpec ? await uploadImage(cfg, controlSpec.path) : undefined
  const uploads = [sourceUpload, maskUpload, controlUpload].filter(
    (upload): upload is NonNullable<typeof maskUpload> => Boolean(upload),
  )
  const uploadedName = (upload: { name: string; subfolder: string }) =>
    upload.subfolder ? `${upload.subfolder}/${upload.name}` : upload.name
  if (maskSpec?.kind === "file" && maskUpload) {
    maskSpec = { ...maskSpec, name: uploadedName(maskUpload) }
  }

  try {
    const graph = buildEditGraph(cfg, model, {
      image: uploadedName(sourceUpload),
      mask: maskSpec,
      prompt,
      negativePrompt,
      width: size.width,
      height: size.height,
      steps,
      seed,
      strength,
      grow,
      feather,
      ...(resolvedLoras.length ? { loras: resolvedLoras } : {}),
      ...(controlUpload && controlSpec
        ? {
            control: {
              image: uploadedName(controlUpload),
              model: controlSpec.model,
              strength: controlSpec.strength,
            },
          }
        : {}),
      modelFile: input.modelFile,
      sampler: input.sampler,
      scheduler: input.scheduler,
      cfg: input.cfg,
      shift: input.shift,
    })

    await onProgress?.(
      `${mode === "remove" ? "Removing object from" : "Editing"} ${size.width}x${size.height} with ${spec.label} at strength ${strength}`,
    )
    const { promptId, entry } = await submitAndWait(cfg, graph, started, onProgress, input.signal)

    const image = firstImage(entry)
    if (!image) throw new Error("ComfyUI finished but returned no image.")
    const bytes = await downloadImage(cfg, image)

    const ext = extname(image.filename) || ".png"
    const sourceStem = basename(sourcePath).replace(/\.png$/i, "")
    const slugMaxLength = resolveSlugMaxLength(sessionDir)
    const baseSlug = input.slug?.trim()
      ? sanitizeSlug(input.slug, slugMaxLength)
      : recorded?.slug
        ? sanitizeSlug(recorded.slug, slugMaxLength)
        : slugFromFilenameStem(sourceStem, slugMaxLength) ??
          slugifyPrompt(recorded?.prompt ?? basePrompt, slugMaxLength)
    const requestedPath = input.path
      ? isAbsolute(input.path)
        ? input.path
        : resolve(sessionDir, input.path)
      : undefined
    const total = Math.max(1, Math.round(Number(input.batchCount) || 1))
    const index = Math.min(Math.max(0, Math.round(Number(input.batchIndex) || 0)), total - 1)
    const finalPath = outputPathFor(
      requestedPath,
      outputConfig.dir,
      `${baseSlug}-${mode === "remove" ? "remove" : "edit"}`,
      ext,
      index,
      total,
      input.batchStamp,
    )
    await mkdir(join(finalPath, ".."), { recursive: true })

    const metadata: RenderMetadata = {
      version: 1,
      createdAt: Date.now(),
      file: basename(finalPath),
      prompt,
      negativePrompt,
      model,
      modelLabel: spec.label,
      ...(input.modelFile ? { modelFile: input.modelFile } : {}),
      slug: baseSlug,
      basePrompt: basePrompt !== prompt ? basePrompt : undefined,
      style,
      negativePreset,
      lora: resolvedLoras.length ? resolvedLoras : undefined,
      control: controlSpec
        ? { image: controlSpec.path, model: controlSpec.model, strength: controlSpec.strength }
        : undefined,
      seed,
      width: size.width,
      height: size.height,
      steps,
      sampler: input.sampler ?? spec.sampler,
      scheduler: input.scheduler ?? spec.scheduler,
      cfg: input.cfg ?? spec.cfg,
      shift: input.shift ?? spec.shift,
      promptId,
      durationMs: Date.now() - started,
      ...(total > 1 ? { batchIndex: index + 1, batchCount: total } : {}),
      kind: mode,
      edit: {
        from: sourcePath,
        strength,
        ...(maskSpec?.kind === "file"
          ? {
              mask: {
                kind: "file" as const,
                path: maskPath!,
                ...(maskAuto ? { auto: true } : {}),
              },
            }
          : maskSpec?.kind === "box"
            ? { mask: { kind: "box" as const, x: maskSpec.x, y: maskSpec.y, width: maskSpec.width, height: maskSpec.height } }
            : maskSpec?.kind === "boxes"
              ? { mask: { kind: "boxes" as const, boxes: maskSpec.boxes } }
              : {}),
        ...(input.maskInvert ? { invert: true } : {}),
        ...(grow ? { grow } : {}),
        ...(feather ? { feather } : {}),
      },
    }
    await writeRenderFiles(finalPath, bytes, metadata)
    await removeComfyDuplicate(cfg, image)

    return {
      path: finalPath,
      from: sourcePath,
      model: spec.label,
      prompt,
      promptId,
      seed,
      width: size.width,
      height: size.height,
      steps,
      strength,
      masked: Boolean(maskSpec),
      durationMs: Date.now() - started,
      kind: mode,
      ...(total > 1 ? { batchIndex: index + 1, batchCount: total } : {}),
      ...(style ? { style } : {}),
      ...(negativePreset ? { negativePreset } : {}),
      ...(resolvedLoras.length ? { loras: resolvedLoras } : {}),
      ...(controlSpec
        ? {
            control: {
              image: controlSpec.path,
              model: controlSpec.model,
              strength: controlSpec.strength,
            },
          }
        : {}),
      ...(seedFrom ? { seedFrom } : {}),
      ...(maskSpec?.kind === "file"
        ? { mask: { kind: "file" as const, path: maskPath!, auto: maskAuto } }
        : maskSpec?.kind === "box"
          ? {
              mask: {
                kind: "box" as const,
                x: maskSpec.x,
                y: maskSpec.y,
                width: maskSpec.width,
                height: maskSpec.height,
              },
            }
          : maskSpec?.kind === "boxes"
            ? { mask: { kind: "boxes" as const, boxes: maskSpec.boxes } }
            : {}),
    }
  } finally {
    stopWatching()
    for (const upload of uploads) {
      await unlink(upload.inputPath).catch(() => {})
    }
  }
}

function pickSam3Checkpoint(cfg: ComfyConfig, explicit?: string): string {
  const preferred =
    explicit || process.env.COMFYUI_SAM3_CKPT || "sam3.1_multiplex_fp16.safetensors"
  const available = listAllModelFiles(cfg, "checkpoints")
  if (available.includes(preferred)) return preferred
  const match = available.find((name) => /^sam3.*\.(safetensors|ckpt)$/i.test(name))
  if (match) return match
  if (available.length > 0) {
    throw new Error(
      `No SAM3 checkpoint found in models/checkpoints (expected ${preferred}). ` +
        `Download: https://huggingface.co/Comfy-Org/sam3.1/resolve/main/checkpoints/sam3.1_multiplex_fp16.safetensors`,
    )
  }
  return preferred
}

function normalizeSegmentPoints(
  raw: unknown,
  label: string,
  width: number,
  height: number,
): SegmentPoint[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array of {x, y} points.`)
  return raw.map((entry, index) => {
    let x: number
    let y: number
    if (Array.isArray(entry) && entry.length >= 2) {
      x = Number(entry[0])
      y = Number(entry[1])
    } else if (entry && typeof entry === "object") {
      const p = entry as Record<string, unknown>
      x = Number(p.x)
      y = Number(p.y)
    } else {
      throw new Error(`${label}[${index}] must be {x, y} or [x, y].`)
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`${label}[${index}] must contain finite numbers.`)
    }
    return {
      x: Math.min(width - 1, Math.max(0, Math.round(x))),
      y: Math.min(height - 1, Math.max(0, Math.round(y))),
    }
  })
}

/**
 * Build the native SAM3.1 segmentation graph. Text conditioning drives
 * open-vocabulary detection; boxes/points refine or replace detection prompts.
 */
export function buildSegmentGraph(cfg: ComfyConfig, opts: SegmentGraphOptions): Graph {
  const ckpt = pickSam3Checkpoint(cfg, opts.modelFile)
  const graph: Graph = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: ckpt } },
    "2": { class_type: "LoadImage", inputs: { image: opts.image } },
  }
  let nextId = 3
  const prompt = opts.prompt?.trim() ?? ""
  let conditioningRef: [string, number] | undefined
  if (prompt) {
    const id = String(nextId++)
    graph[id] = {
      class_type: "CLIPTextEncode",
      inputs: { clip: ["1", 1], text: prompt },
    }
    conditioningRef = [id, 0]
  }
  let bboxRef: [string, number] | undefined
  if (opts.bboxes?.length) {
    const id = String(nextId++)
    graph[id] = {
      class_type: "CreateBoundingBoxes",
      inputs: {
        width: opts.width,
        height: opts.height,
        editor_state: {},
        bboxes: JSON.stringify(opts.bboxes),
      },
    }
    bboxRef = [id, 1]
  }
  const detectId = String(nextId++)
  const detectInputs: Record<string, unknown> = {
    model: ["1", 0],
    image: ["2", 0],
    threshold: Math.min(1, Math.max(0, Number(opts.threshold ?? 0.5))),
    refine_iterations: Math.min(5, Math.max(0, Math.round(Number(opts.refineIterations ?? 2)))),
    individual_masks: opts.individualMasks === true,
  }
  if (conditioningRef) detectInputs.conditioning = conditioningRef
  if (bboxRef) detectInputs.bboxes = bboxRef
  if (opts.positivePoints?.length) detectInputs.positive_coords = JSON.stringify(opts.positivePoints)
  if (opts.negativePoints?.length) detectInputs.negative_coords = JSON.stringify(opts.negativePoints)
  graph[detectId] = { class_type: "SAM3_Detect", inputs: detectInputs }
  const maskImageId = String(nextId++)
  graph[maskImageId] = {
    class_type: "MaskToImage",
    inputs: { mask: [detectId, 0] },
  }
  const saveId = String(nextId++)
  graph[saveId] = {
    class_type: "SaveImage",
    inputs: { images: [maskImageId, 0], filename_prefix: "opencode_mask" },
  }
  return graph
}

const SEGMENT_MASK_SCRIPT = `
import sys, json
from PIL import Image
src_path, raw_path, dst_path, overlay_path = sys.argv[1:]
Resampling = getattr(Image, "Resampling", Image)
src = Image.open(src_path).convert("RGB")
mask = Image.open(raw_path).convert("L")
if mask.size != src.size:
    mask = mask.resize(src.size, Resampling.NEAREST)
mask.save(dst_path)
if overlay_path:
    alpha = mask.point(lambda p: int(p * 0.45))
    red = Image.new("RGBA", src.size, (255, 0, 0, 255))
    red.putalpha(alpha)
    Image.alpha_composite(src.convert("RGBA"), red).convert("RGB").save(overlay_path)
hist = mask.histogram()
print(json.dumps({"maskPixels": int(sum(hist[128:]))}))
`

const GROUNDED_SAM2_SCRIPT = `
import sys, json, os
import numpy as np
import torch
from PIL import Image
from transformers import AutoModelForZeroShotObjectDetection, AutoProcessor, Sam2Model, Sam2Processor

args = json.loads(sys.argv[1])
source = args["source"]
prompt = args["prompt"].strip()
threshold = float(args.get("threshold", 0.3))
text_threshold = float(args.get("textThreshold", min(0.25, threshold)))
individual = bool(args.get("individualMasks", False))
output_base = args["outputBase"]
write_overlay = bool(args.get("overlay", True))
grounding_id = args["groundingModel"]
sam2_id = args["sam2Model"]
device_arg = str(args.get("device") or "").strip()
if device_arg:
    device = torch.device(device_arg)
else:
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

torch.set_grad_enabled(False)
image = Image.open(source).convert("RGB")
W, H = image.size

# Grounding DINO: text phrases -> boxes (phrases may be separated with periods).
phrases = [p.strip() for p in prompt.replace("\\n", " ").split(".") if p.strip()]
if not phrases:
    phrases = [prompt]
grounding_processor = AutoProcessor.from_pretrained(grounding_id)
grounding_model = AutoModelForZeroShotObjectDetection.from_pretrained(grounding_id)
grounding_model.to(device).eval()
inputs = grounding_processor(images=image, text=[phrases], return_tensors="pt").to(device)
outputs = grounding_model(**inputs)
results = grounding_processor.post_process_grounded_object_detection(
    outputs,
    inputs.input_ids,
    threshold=threshold,
    text_threshold=text_threshold,
    target_sizes=[(H, W)],
)[0]
boxes_obj = results.get("boxes", [])
scores_obj = results.get("scores", [])
labels_obj = results.get("text_labels") or results.get("labels") or []
boxes_np = boxes_obj.detach().cpu().numpy() if hasattr(boxes_obj, "detach") else np.asarray(boxes_obj)
scores_np = scores_obj.detach().cpu().numpy() if hasattr(scores_obj, "detach") else np.asarray(scores_obj)
if len(boxes_np) == 0:
    raise SystemExit(
        f"GroundingDINO found no boxes for prompt \\"{prompt}\\" at threshold {threshold}. "
        "Try a lower threshold or a simpler phrase (separate phrases with periods)."
    )

def box_iou(a, b):
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    ix0, iy0 = max(ax0, bx0), max(ay0, by0)
    ix1, iy1 = min(ax1, bx1), min(ay1, by1)
    iw, ih = max(0.0, ix1 - ix0), max(0.0, iy1 - iy0)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    area_a = max(0.0, ax1 - ax0) * max(0.0, ay1 - ay0)
    area_b = max(0.0, bx1 - bx0) * max(0.0, by1 - by0)
    return inter / max(1e-6, area_a + area_b - inter)

raw_dets = []
for i in range(len(boxes_np)):
    x0, y0, x1, y1 = [float(v) for v in boxes_np[i][:4]]
    x0 = max(0.0, min(float(W), x0))
    y0 = max(0.0, min(float(H), y0))
    x1 = max(0.0, min(float(W), x1))
    y1 = max(0.0, min(float(H), y1))
    if x1 - x0 < 1.0 or y1 - y0 < 1.0:
        continue
    label = labels_obj[i] if i < len(labels_obj) else phrases[0]
    if isinstance(label, (list, tuple)):
        label = " ".join(str(v) for v in label)
    raw_dets.append({
        "label": str(label).strip() or phrases[0],
        "score": float(scores_np[i]) if i < len(scores_np) else 0.0,
        "xyxy": [x0, y0, x1, y1],
    })
if not raw_dets:
    raise SystemExit(f"GroundingDINO returned only degenerate boxes for \\"{prompt}\\".")
raw_dets.sort(key=lambda d: d["score"], reverse=True)
kept = []
for det in raw_dets:
    if any(box_iou(det["xyxy"], prev["xyxy"]) > 0.65 for prev in kept):
        continue
    kept.append(det)
    if len(kept) >= 12:
        break

del grounding_model
if device.type == "cuda":
    torch.cuda.empty_cache()

# SAM2: one box at a time -> mask. Union all boxes unless individual_masks is set.
sam_processor = Sam2Processor.from_pretrained(sam2_id)
sam_model = Sam2Model.from_pretrained(sam2_id)
sam_model.to(device).eval()
union_mask = np.zeros((H, W), dtype=bool)
mask_items = []
for det in kept:
    box = [[list(det["xyxy"])]]
    sam_inputs = sam_processor(images=image, input_boxes=box, return_tensors="pt").to(device)
    sam_outputs = sam_model(**sam_inputs, multimask_output=False)
    processed = sam_processor.post_process_masks(
        sam_outputs.pred_masks.cpu(), sam_inputs["original_sizes"]
    )[0]
    arr = processed
    if hasattr(arr, "detach"):
        arr = arr.detach().cpu().numpy()
    arr = np.asarray(arr)
    while arr.ndim > 2:
        arr = arr[0]
    mask_bool = arr > 0
    if mask_bool.shape != (H, W):
        resized = Image.fromarray((mask_bool.astype(np.uint8) * 255)).resize((W, H), Image.Resampling.NEAREST)
        mask_bool = np.asarray(resized) > 0
    union_mask |= mask_bool
    if individual:
        mask_items.append((mask_bool, det))

if not individual:
    mask_items = [(union_mask, None)]

ext = os.path.splitext(output_base)[1] or ".png"
if len(mask_items) > 1:
    paths = [f"{output_base[:-len(ext)]}-{i + 1:02d}{ext}" for i in range(len(mask_items))]
else:
    paths = [output_base]
masks_out = []
for (mask_bool, det), final_path in zip(mask_items, paths):
    abs_final = os.path.abspath(final_path)
    if abs_final == os.path.abspath(source):
        raise SystemExit("Mask output would overwrite the source; pass a different path.")
    os.makedirs(os.path.dirname(abs_final), exist_ok=True)
    mask_img = Image.fromarray((mask_bool.astype(np.uint8) * 255))
    mask_img.save(final_path)
    overlay_path = ""
    if write_overlay:
        overlay_path = os.path.splitext(final_path)[0] + "-overlay.png"
        alpha = mask_img.point(lambda p: int(p * 0.45))
        red = Image.new("RGBA", (W, H), (255, 0, 0, 255))
        red.putalpha(alpha)
        Image.alpha_composite(image.convert("RGBA"), red).convert("RGB").save(overlay_path)
    entry = {
        "path": final_path,
        "width": W,
        "height": H,
        "maskPixels": int(mask_bool.sum()),
    }
    if overlay_path:
        entry["overlay"] = overlay_path
    masks_out.append(entry)

printed_dets = []
for det in kept:
    x0, y0, x1, y1 = det["xyxy"]
    printed_dets.append({
        "label": det["label"],
        "score": det["score"],
        "box": {
            "x": int(round(x0)),
            "y": int(round(y0)),
            "width": max(1, int(round(x1 - x0))),
            "height": max(1, int(round(y1 - y0))),
        },
    })
print("__GROUNDED_SAM2_RESULT__" + json.dumps({
    "engine": "grounding-sam2",
    "device": str(device),
    "groundingModel": grounding_id,
    "sam2Model": sam2_id,
    "detections": printed_dets,
    "masks": masks_out,
}))
`

/**
 * Segment object(s) in a source image with ComfyUI's native SAM3.1. Returns
 * white-on-black mask PNG(s) plus red overlay preview(s), ready for
 * comfy_edit/comfy_remove or comfy_mask post-processing.
 */
export async function segment(
  cfg: ComfyConfig,
  sessionDir: string,
  input: SegmentInput,
  onProgress?: Progress,
): Promise<SegmentResult> {
  const started = Date.now()
  const engine = String(input.engine ?? "sam3").trim().toLowerCase()
  if (engine !== "sam3" && engine !== "grounding-sam2") {
    throw new Error(`Unknown segmentation engine "${engine}". Available: sam3, grounding-sam2`)
  }
  const sourcePath = resolveImageSource(sessionDir, input.from, "segment")
  const size = pngSize(readFileSync(sourcePath))
  if (!size) throw new Error(`Not a PNG: ${sourcePath}`)
  const prompt = input.prompt?.trim() || undefined
  if (input.bbox && input.bboxes?.length) throw new Error("Pass either bbox or bboxes, not both.")
  const rawBoxes = input.bbox ? [input.bbox] : (input.bboxes ?? [])
  const writeOverlay = input.overlay !== false
  if (engine === "grounding-sam2") {
    if (!prompt) {
      throw new Error(
        "grounding-sam2 segmentation requires a text prompt (GroundingDINO grounds text to boxes, then SAM2 makes masks). Use engine sam3 for bbox/point-only prompts.",
      )
    }
    const hasPointHints =
      (input.positivePoints?.length ?? 0) + (input.negativePoints?.length ?? 0) > 0
    if (rawBoxes.length > 0 || hasPointHints) {
      throw new Error(
        "grounding-sam2 segmentation supports a text prompt only (no bbox/bboxes/points); remove those hints or use engine sam3.",
      )
    }
    const threshold = Math.min(1, Math.max(0, Number(input.threshold ?? 0.3)))
    const stem = basename(sourcePath).replace(/\.png$/i, "")
    const requestedPath = input.path
      ? isAbsolute(input.path)
        ? input.path
        : resolve(sessionDir, input.path)
      : undefined
    let basePath = requestedPath ?? join(dirname(sourcePath), `${stem}_mask.png`)
    if (extname(basePath).toLowerCase() !== ".png") {
      basePath = extname(basePath) ? basePath : `${basePath}.png`
    }
    if (resolve(basePath) === resolve(sourcePath)) {
      throw new Error("Mask output would overwrite the source; pass a different path.")
    }
    const resolveLocalModel = (envName: string, dirs: string[], fallbackId: string) => {
      const explicit = process.env[envName]?.trim()
      if (explicit) return explicit
      for (const dir of dirs) {
        if (existsSync(join(dir, "config.json"))) return dir
      }
      return fallbackId
    }
    const groundingModel = resolveLocalModel(
      "COMFYUI_GROUNDING_MODEL",
      [
        join(cfg.home, "models", "detection", "grounding-dino-tiny"),
        join(cfg.home, "models", "grounding-dino-tiny"),
      ],
      "IDEA-Research/grounding-dino-tiny",
    )
    const sam2Model = resolveLocalModel(
      "COMFYUI_SAM2_MODEL",
      [
        join(cfg.home, "models", "segmentation", "sam2.1-hiera-base-plus"),
        join(cfg.home, "models", "detection", "sam2.1-hiera-base-plus"),
        join(cfg.home, "models", "sam2.1-hiera-base-plus"),
      ],
      "facebook/sam2.1-hiera-base-plus",
    )
    const timeout = Number(process.env.COMFYUI_GROUNDED_SAM2_TIMEOUT_MS || 30 * 60_000)
    const scriptArgs = {
      source: sourcePath,
      prompt,
      threshold,
      textThreshold: Math.min(0.25, threshold),
      individualMasks: input.individualMasks === true,
      overlay: writeOverlay,
      outputBase: basePath,
      groundingModel,
      sam2Model,
      device: process.env.COMFYUI_GROUNDING_DEVICE || "",
    }
    await onProgress?.(
      `Segmenting ${size.width}x${size.height} with GroundingDINO + SAM2${prompt ? ` for "${prompt}"` : ""} (first run may download weights)`,
    )
    let stdout = ""
    try {
      stdout = execFileSync(
        cfg.python,
        ["-c", GROUNDED_SAM2_SCRIPT, JSON.stringify(scriptArgs)],
        {
          encoding: "utf8",
          timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : 30 * 60_000,
          maxBuffer: 64 * 1024 * 1024,
        },
      )
    } catch (error) {
      const err = error as { stderr?: string; stdout?: string; message?: string; signal?: string }
      const detail = (err.stderr || err.stdout || err.message || "").trim().split(/\r?\n/).slice(-8).join("\n")
      throw new Error(`GroundingDINO + SAM2 segmentation failed: ${detail || err.signal || "unknown error"}`)
    }
    const marker = "__GROUNDED_SAM2_RESULT__"
    const line = stdout
      .split(/\r?\n/)
      .reverse()
      .find((entry) => entry.startsWith(marker))
    if (!line) {
      throw new Error("GroundingDINO + SAM2 helper returned no result; check the ComfyUI venv Python output.")
    }
    const parsed = JSON.parse(line.slice(marker.length)) as {
      engine?: string
      detections?: SegmentDetection[]
      masks?: SegmentMaskResult[]
    }
    if (!parsed.masks?.length) {
      throw new Error("GroundingDINO + SAM2 produced no masks. Try a lower threshold or a different prompt.")
    }
    return {
      from: sourcePath,
      promptId: "",
      modelFile: `${groundingModel} + ${sam2Model}`,
      engine: "grounding-sam2",
      prompt,
      threshold,
      refineIterations: 0,
      individualMasks: input.individualMasks === true,
      masks: parsed.masks,
      detections: parsed.detections ?? [],
      durationMs: Date.now() - started,
    }
  }
  const bboxes = rawBoxes.map((box) => clampMaskBox(box, size.width, size.height))
  const positivePoints = normalizeSegmentPoints(
    input.positivePoints,
    "positive_points",
    size.width,
    size.height,
  )
  const negativePoints = normalizeSegmentPoints(
    input.negativePoints,
    "negative_points",
    size.width,
    size.height,
  )
  if (!prompt && bboxes.length === 0 && positivePoints.length === 0) {
    throw new Error(
      "Provide a text prompt, a bbox/bboxes hint, or positive_points for SAM3 segmentation.",
    )
  }
  const threshold = Math.min(1, Math.max(0, Number(input.threshold ?? 0.5)))
  const refineIterations = Math.min(5, Math.max(0, Math.round(Number(input.refineIterations ?? 2))))
  const individualMasks = input.individualMasks === true

  const outputConfig = resolveOutputConfig(sessionDir)
  const stopWatching = watchInterrupt(cfg, input.signal)
  await ensureServer(cfg, input.autoStart, onProgress)
  await refreshModelCatalog(cfg)
  const modelFile = pickSam3Checkpoint(cfg)
  const sourceUpload = await uploadImage(cfg, sourcePath)
  const uploadedName = sourceUpload.subfolder
    ? `${sourceUpload.subfolder}/${sourceUpload.name}`
    : sourceUpload.name
  try {
    const graph = buildSegmentGraph(cfg, {
      image: uploadedName,
      prompt,
      bboxes: bboxes.length ? bboxes : undefined,
      positivePoints: positivePoints.length ? positivePoints : undefined,
      negativePoints: negativePoints.length ? negativePoints : undefined,
      threshold,
      refineIterations,
      individualMasks,
      width: size.width,
      height: size.height,
      modelFile,
    })
    const saveId = Object.entries(graph).find(([, node]) => node.class_type === "SaveImage")?.[0]
    await onProgress?.(
      `Segmenting ${size.width}x${size.height} with SAM3.1${prompt ? ` for "${prompt}"` : ""}`,
    )
    const { promptId, entry } = await submitAndWait(cfg, graph, started, onProgress, input.signal)
    const rawImages: SavedImage[] =
      saveId && Array.isArray(entry?.outputs?.[saveId]?.images)
        ? entry.outputs[saveId].images
        : allImages(entry)
    if (rawImages.length === 0) {
      throw new Error("ComfyUI returned no mask images. Try a lower threshold or a different prompt/points.")
    }
    const stem = basename(sourcePath).replace(/\.png$/i, "")
    const requestedPath = input.path
      ? isAbsolute(input.path)
        ? input.path
        : resolve(sessionDir, input.path)
      : undefined
    let basePath = requestedPath ?? join(dirname(sourcePath), `${stem}_mask.png`)
    if (extname(basePath).toLowerCase() !== ".png") {
      basePath = extname(basePath) ? basePath : `${basePath}.png`
    }
    const indexedPath = (index: number): string => {
      if (rawImages.length <= 1) return basePath
      const extension = extname(basePath)
      return `${basePath.slice(0, -extension.length)}-${String(index + 1).padStart(2, "0")}${extension}`
    }
    const masks: SegmentMaskResult[] = []
    for (let index = 0; index < rawImages.length; index++) {
      const raw = rawImages[index]
      if (resolve(indexedPath(index)) === resolve(sourcePath)) {
        throw new Error("Mask output would overwrite the source; pass a different path.")
      }
      const rawBytes = await downloadImage(cfg, raw)
      const finalPath = indexedPath(index)
      await mkdir(dirname(finalPath), { recursive: true })
      const rawPath = `${finalPath}.raw.png`
      const overlayPath = writeOverlay ? finalPath.replace(/\.png$/i, "-overlay.png") : ""
      await writeFile(rawPath, rawBytes)
      try {
        const stdout = execFileSync(
          cfg.python,
          ["-c", SEGMENT_MASK_SCRIPT, sourcePath, rawPath, finalPath, overlayPath],
          { encoding: "utf8", timeout: 120_000 },
        )
        let maskPixels = 0
        try {
          maskPixels = Number(JSON.parse(stdout.trim()).maskPixels) || 0
        } catch {
          // Mask is still saved; only the pixel-count hint is unavailable.
        }
        masks.push({
          path: finalPath,
          ...(writeOverlay ? { overlay: overlayPath } : {}),
          width: size.width,
          height: size.height,
          maskPixels,
        })
      } finally {
        await unlink(rawPath).catch(() => {})
      }
      await removeComfyDuplicate(cfg, raw)
    }
    return {
      from: sourcePath,
      promptId,
      modelFile,
      engine: "sam3",
      ...(prompt ? { prompt } : {}),
      threshold,
      refineIterations,
      individualMasks,
      masks,
      durationMs: Date.now() - started,
    }
  } finally {
    stopWatching()
    await unlink(sourceUpload.inputPath).catch(() => {})
  }
}

/** Built-in prompt for prompt-free object removal (background continuation). */
export const REMOVE_DEFAULT_PROMPT =
  "clean empty background seamlessly continuing the surrounding scene, matching the existing lighting, perspective, texture, color and grain, photorealistic, sharp focus, no objects"
/** Built-in negatives for prompt-free object removal. */
export const REMOVE_DEFAULT_NEGATIVE =
  "objects, subject, person, animal, text, watermark, logo, seam, border, blurry, distorted, duplicate, artifacts"

/**
 * Remove an object from a source image: mask the object and let sdxl-inpaint
 * fill the region with matching background. No prompt is required; multiple
 * candidates (default 3) use consecutive seeds so the caller can choose the
 * cleanest fill.
 */
export async function remove(
  cfg: ComfyConfig,
  sessionDir: string,
  input: RemoveInput,
  onProgress?: Progress,
): Promise<EditResult[]> {
  const count = Math.min(Math.max(Math.round(Number(input.count ?? 3) || 3), 1), 4)
  const model = input.model ?? "sdxl-inpaint"
  if (!MODELS[model]) {
    throw new Error(`Unknown model "${model}". Available: ${Object.keys(MODELS).join(", ")}`)
  }
  const sourcePath = resolveImageSource(sessionDir, input.from, "edit")
  const recorded = readRenderInfo(sourcePath)
  const hasMaskArg =
    (Boolean(input.mask) && input.mask !== "none" && input.mask !== "auto") ||
    Boolean(input.maskBox) ||
    Boolean(input.maskBoxes?.length)
  if (!hasMaskArg && !(input.mask !== "none" && findConventionalMask(sessionDir, sourcePath))) {
    throw new Error(
      "comfy_remove requires a mask (mask, mask_box, mask_boxes, or a conventional <stem>_mask.png). Pass target: \"object description\" to auto-segment with SAM3.1, or use comfy_segment first (comfy_mask only draws exact known coordinates).",
    )
  }
  const stamp = Date.now()
  let baseSeed: number
  if (Number.isFinite(input.seed)) {
    baseSeed = Math.trunc(input.seed as number)
  } else if (input.seedFrom) {
    baseSeed = resolveSeedFrom(sessionDir, input.seedFrom).seed
  } else if (recorded?.seed !== undefined) {
    // Avoid candidate 1 reusing the source seed/noise, which can bias toward
    // recreating an object-shaped remnant; offset deterministic candidates.
    baseSeed = recorded.seed + 1
  } else {
    baseSeed = Math.floor(Math.random() * 2 ** 32)
  }
  const prompt = input.prompt?.trim() ? input.prompt.trim() : REMOVE_DEFAULT_PROMPT
  const negativePrompt = input.negativePrompt ?? REMOVE_DEFAULT_NEGATIVE
  const results: EditResult[] = []
  for (let index = 0; index < count; index++) {
    const result = await edit(
      cfg,
      sessionDir,
      {
        from: input.from,
        prompt,
        negativePrompt,
        slug: input.slug,
        model,
        modelFile: input.modelFile,
        strength: input.strength ?? 0.95,
        steps: input.steps,
        mask: input.mask,
        maskBox: input.maskBox,
        maskBoxes: input.maskBoxes,
        maskInvert: input.maskInvert,
        maskGrow: input.maskGrow ?? 12,
        maskFeather: input.maskFeather ?? 4,
        seed: baseSeed + index,
        path: input.path,
        autoStart: input.autoStart,
        signal: input.signal,
        mode: "remove",
        batchIndex: index,
        batchCount: count,
        batchStamp: stamp,
        sampler: input.sampler,
        scheduler: input.scheduler,
        cfg: input.cfg,
      },
      index === 0
        ? async (status) => {
            await onProgress?.(count > 1 ? `${status} (candidate 1/${count})` : status)
          }
        : onProgress
          ? async (status) => {
              await onProgress(status.replace(/^Removing object from/, `Removing candidate ${index + 1}/${count} from`))
            }
          : undefined,
    )
    results.push(result)
  }
  return results
}

export function normalizeMaskShapes(raw: unknown): NormalizedMaskShape[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error("shapes must be an array of shape objects.")
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`shapes[${index}] must be an object.`)
    }
    const shape = entry as Record<string, unknown>
    const rawType = String(shape.type ?? "").toLowerCase()
    const type =
      rawType === "rectangle" ? "box" : rawType === "box" || rawType === "ellipse" || rawType === "polygon" ? rawType : undefined
    if (!type) {
      throw new Error(`shapes[${index}].type must be box, rectangle, ellipse or polygon.`)
    }
    const opRaw = shape.op === undefined ? "add" : String(shape.op).toLowerCase()
    if (opRaw !== "add" && opRaw !== "subtract") {
      throw new Error(`shapes[${index}].op must be add or subtract.`)
    }
    const op = opRaw as "add" | "subtract"
    if (type === "polygon") {
      if (!Array.isArray(shape.points) || shape.points.length < 3) {
        throw new Error(`shapes[${index}].points must contain at least 3 [x, y] points.`)
      }
      const points: Array<[number, number]> = shape.points.map((point, pointIndex) => {
        let x: number
        let y: number
        if (Array.isArray(point) && point.length >= 2) {
          x = Number(point[0])
          y = Number(point[1])
        } else if (point && typeof point === "object") {
          const p = point as Record<string, unknown>
          x = Number(p.x)
          y = Number(p.y)
        } else {
          throw new Error(`shapes[${index}].points[${pointIndex}] must be [x, y] or {x, y}.`)
        }
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          throw new Error(`shapes[${index}].points[${pointIndex}] must contain finite numbers.`)
        }
        return [x, y]
      })
      return { type, op, points }
    }
    const x = Number(shape.x)
    const y = Number(shape.y)
    const width = Number(shape.width)
    const height = Number(shape.height)
    if (![x, y, width, height].every((value) => Number.isFinite(value))) {
      throw new Error(`shapes[${index}] (${type}) needs numeric x, y, width and height.`)
    }
    if (width <= 0 || height <= 0) {
      throw new Error(`shapes[${index}] (${type}) width and height must be positive.`)
    }
    return { type, op, x, y, width, height }
  })
}

const MASK_CREATE_SCRIPT = `
import sys, json
from PIL import Image, ImageChops, ImageDraw, ImageFilter
src_path, base_path, dst_path, overlay_path, shapes_json, invert, grow, feather = sys.argv[1:9]
union_json = sys.argv[9] if len(sys.argv) > 9 else "[]"
invert = invert == "1"
grow, feather = int(grow), int(feather)
shapes = json.loads(shapes_json)
union_paths = json.loads(union_json)
src = Image.open(src_path).convert("RGB")
W, H = src.size
if base_path:
    mask = Image.open(base_path).convert("L")
    if mask.size != (W, H):
        raise SystemExit(f"base mask size {mask.size} does not match source {(W, H)}")
else:
    mask = Image.new("L", (W, H), 0)
draw = ImageDraw.Draw(mask)
for shape in shapes:
    fill = 0 if shape.get("op") == "subtract" else 255
    t = shape["type"]
    if t in ("box", "ellipse"):
        x, y, w, h = (int(round(float(shape[k]))) for k in ("x", "y", "width", "height"))
        box = [x, y, x + w - 1, y + h - 1]
        if t == "box":
            draw.rectangle(box, fill=fill)
        else:
            draw.ellipse(box, fill=fill)
    elif t == "polygon":
        pts = [(int(round(float(p[0]))), int(round(float(p[1])))) for p in shape["points"]]
        draw.polygon(pts, fill=fill)
for extra_path in union_paths:
    extra = Image.open(extra_path).convert("L")
    if extra.size != (W, H):
        raise SystemExit(f"union mask size {extra.size} does not match source {(W, H)}")
    extra = extra.point(lambda p: 255 if p > 127 else 0)
    mask = ImageChops.lighter(mask, extra)
if invert:
    mask = Image.eval(mask, lambda p: 255 - p)
if grow > 0:
    for _ in range(grow):
        mask = mask.filter(ImageFilter.MaxFilter(3))
if feather > 0:
    mask = mask.filter(ImageFilter.GaussianBlur(float(feather)))
mask.save(dst_path)
if overlay_path:
    alpha = mask.point(lambda p: int(p * 0.45))
    red = Image.new("RGBA", (W, H), (255, 0, 0, 255))
    red.putalpha(alpha)
    Image.alpha_composite(src.convert("RGBA"), red).convert("RGB").save(overlay_path)
hist = mask.histogram()
bbox = mask.point(lambda p: 255 if p >= 128 else 0).getbbox()
print(json.dumps({"width": W, "height": H, "maskPixels": int(sum(hist[128:])), "bounds": list(bbox) if bbox else None}))
`

/**
 * Create/update a white-on-black mask PNG locally in PIL from boxes, ellipses
 * and polygons, with optional base mask, subtract shapes, invert, grow and
 * feather. No model/server; also writes a translucent red overlay preview.
 */
export async function createMask(
  cfg: ComfyConfig,
  sessionDir: string,
  input: MaskInput,
): Promise<MaskResult> {
  const started = Date.now()
  const sourcePath = resolveImageSource(sessionDir, input.from, "source")
  const sourceSize = pngSize(readFileSync(sourcePath))
  if (!sourceSize) throw new Error(`Not a PNG: ${sourcePath}`)
  const basePath = input.base ? resolveImageSource(sessionDir, input.base, "mask") : undefined
  if (basePath) {
    const baseSize = pngSize(readFileSync(basePath))
    if (baseSize?.width !== sourceSize.width || baseSize?.height !== sourceSize.height) {
      throw new Error(
        `Base mask is ${baseSize?.width ?? "?"}x${baseSize?.height ?? "?"} but the source is ${sourceSize.width}x${sourceSize.height}.`,
      )
    }
  }
  const unionPaths = (input.union ?? []).map((path) => {
    const resolved = resolveImageSource(sessionDir, path, "mask")
    const size = pngSize(readFileSync(resolved))
    if (size?.width !== sourceSize.width || size?.height !== sourceSize.height) {
      throw new Error(
        `Union mask is ${size?.width ?? "?"}x${size?.height ?? "?"} but the source is ${sourceSize.width}x${sourceSize.height}.`,
      )
    }
    return resolved
  })
  const shapes = normalizeMaskShapes(input.shapes)
  const warnings = maskShapeWarnings(shapes, sourceSize.width, sourceSize.height)
  if (!basePath && shapes.length === 0 && unionPaths.length === 0) {
    throw new Error(
      'No mask shapes were provided. Pass shapes: [{type:"ellipse", x:384, y:192, width:100, height:70}] (plural "shapes" array) or base: "<mask.png>".',
    )
  }
  const invert = input.invert === true
  const grow = Math.min(256, Math.max(0, Math.round(Number(input.grow ?? 0))))
  const feather = Math.min(256, Math.max(0, Math.round(Number(input.feather ?? 0))))
  const stem = basename(sourcePath).replace(/\.png$/i, "")
  const target = input.path
    ? isAbsolute(input.path)
      ? input.path
      : resolve(sessionDir, input.path)
    : join(dirname(sourcePath), `${stem}_mask.png`)
  const finalPath = extname(target) ? target : `${target}.png`
  if (resolve(finalPath) === resolve(sourcePath)) {
    throw new Error("Mask output would overwrite the source; pass a different path.")
  }
  const writeOverlay = input.overlay !== false
  const overlayPath = writeOverlay ? finalPath.replace(/\.png$/i, "-overlay.png") : ""
  await mkdir(dirname(finalPath), { recursive: true })
  let maskPixels = 0
  let bounds: MaskResult["bounds"]
  try {
    const stdout = execFileSync(
      cfg.python,
      [
        "-c",
        MASK_CREATE_SCRIPT,
        sourcePath,
        basePath ?? "",
        finalPath,
        overlayPath,
        JSON.stringify(shapes),
        invert ? "1" : "0",
        String(grow),
        String(feather),
        JSON.stringify(unionPaths),
      ],
      { encoding: "utf8", timeout: 120_000 },
    )
    try {
      const parsed = JSON.parse(stdout.trim()) as { maskPixels?: unknown; bounds?: unknown }
      maskPixels = Number(parsed.maskPixels) || 0
      if (Array.isArray(parsed.bounds) && parsed.bounds.length === 4) {
        const [x0, y0, x1, y1] = parsed.bounds.map(Number)
        if ([x0, y0, x1, y1].every(Number.isFinite) && x1 > x0 && y1 > y0) {
          bounds = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
        }
      }
    } catch {
      // Mask is saved; only the pixel-count/bounds hint is unavailable.
    }
  } catch (error) {
    throw new Error(`Mask creation failed (${cfg.python} + PIL): ${(error as Error).message}`)
  }
  const outSize = pngSize(readFileSync(finalPath)) ?? sourceSize
  return {
    path: finalPath,
    from: sourcePath,
    ...(writeOverlay ? { overlay: overlayPath } : {}),
    width: outSize.width,
    height: outSize.height,
    maskPixels,
    ...(bounds ? { bounds } : {}),
    ...(warnings.length ? { warnings } : {}),
    shapes: shapes.length,
    invert,
    grow,
    feather,
    durationMs: Date.now() - started,
  }
}

const GRID_SCRIPT = `
import sys, os
from PIL import Image, ImageDraw, ImageFont
src_path, dst_path, spacing = sys.argv[1:]
spacing = max(10, min(1000, int(spacing)))
base = Image.open(src_path).convert("RGB")
W, H = base.size
layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
draw = ImageDraw.Draw(layer)

minor = spacing // 2 if spacing >= 40 and spacing % 2 == 0 else 0
if minor:
    for x in range(minor, W, minor):
        if x % spacing != 0:
            draw.line([(x, 0), (x, H)], fill=(255, 255, 255, 60), width=1)
    for y in range(minor, H, minor):
        if y % spacing != 0:
            draw.line([(0, y), (W, y)], fill=(255, 255, 255, 60), width=1)
for x in range(spacing, W, spacing):
    draw.line([(x, 0), (x, H)], fill=(255, 235, 80, 165), width=2)
for y in range(spacing, H, spacing):
    draw.line([(0, y), (W, y)], fill=(255, 235, 80, 165), width=2)

font_size = max(11, min(18, spacing // 6))
font = None
for candidate in (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
):
    if os.path.exists(candidate):
        try:
            font = ImageFont.truetype(candidate, font_size)
            break
        except Exception:
            pass
if font is None:
    try:
        font = ImageFont.load_default(size=font_size)
    except Exception:
        font = ImageFont.load_default()

def label(x, y, text):
    box = draw.textbbox((x, y), text, font=font)
    tw, th = box[2] - box[0], box[3] - box[1]
    lx = min(max(2, x), max(2, W - tw - 6))
    ly = min(max(2, y), max(2, H - th - 6))
    draw.rectangle([lx - 2, ly - 1, lx + tw + 3, ly + th + 3], fill=(0, 0, 0, 190))
    draw.text((lx, ly), text, fill=(255, 240, 110, 255), font=font)
    return lx, ly

prev_right = -10
row = 0
for x in range(spacing, W, spacing):
    text = f"x={x}"
    tw = draw.textlength(text, font=font)
    tx = x + 3
    if tx + tw > W - 4:
        tx = max(2, W - tw - 6)
    if tx < prev_right + 4:
        row = 1 - row
    else:
        row = 0
    lx, _ = label(tx, 4 + row * (font_size + 8), text)
    prev_right = lx + tw
for y in range(spacing, H, spacing):
    label(4, y + 2, f"y={y}")

out = Image.alpha_composite(base.convert("RGBA"), layer).convert("RGB")
os.makedirs(os.path.dirname(os.path.abspath(dst_path)), exist_ok=True)
if os.path.abspath(dst_path) == os.path.abspath(src_path):
    raise SystemExit("Grid output would overwrite the source; pass a different path.")
out.save(dst_path)
print(f"{W} {H} {spacing}")
`

export interface GridInput {
  /** Source render; defines grid size. */
  from: string
  /** Grid line spacing in source pixels (10–1000; default 100). */
  spacing?: number
  /** Output path; defaults to <source-dir>/<source-stem>_grid.png. */
  path?: string
}

export interface GridResult {
  path: string
  from: string
  width: number
  height: number
  spacing: number
  durationMs: number
}

/** Write a coordinate-labeled grid preview over a source image (local PIL only). */
export async function createGrid(
  cfg: ComfyConfig,
  sessionDir: string,
  input: GridInput,
): Promise<GridResult> {
  const started = Date.now()
  const sourcePath = resolveImageSource(sessionDir, input.from, "source")
  const size = pngSize(readFileSync(sourcePath))
  if (!size) throw new Error(`Not a PNG: ${sourcePath}`)
  const spacing = Math.min(1000, Math.max(10, Math.round(Number(input.spacing ?? 100) || 100)))
  const stem = basename(sourcePath).replace(/\.png$/i, "")
  const target = input.path
    ? isAbsolute(input.path)
      ? input.path
      : resolve(sessionDir, input.path)
    : join(dirname(sourcePath), `${stem}_grid.png`)
  const finalPath = extname(target) ? target : `${target}.png`
  if (resolve(finalPath) === resolve(sourcePath)) {
    throw new Error("Grid output would overwrite the source; pass a different path.")
  }
  await mkdir(dirname(finalPath), { recursive: true })
  try {
    execFileSync(
      cfg.python,
      ["-c", GRID_SCRIPT, sourcePath, finalPath, String(spacing)],
      { encoding: "utf8", timeout: 120_000 },
    )
  } catch (error) {
    throw new Error(`Grid preview failed (${cfg.python} + PIL): ${(error as Error).message}`)
  }
  const outSize = pngSize(readFileSync(finalPath)) ?? size
  return {
    path: finalPath,
    from: sourcePath,
    width: outSize.width,
    height: outSize.height,
    spacing,
    durationMs: Date.now() - started,
  }
}

const PIXELATE_SCRIPT = `
import sys, json
from PIL import Image
src, dst, lw, lh, colors, scale, dither = sys.argv[1:]
lw, lh, scale, colors = int(lw), int(lh), int(scale), int(colors)
Resampling = getattr(Image, "Resampling", Image)
Quantize = getattr(Image, "Quantize", Image)
Dither = getattr(Image, "Dither", Image)
im = Image.open(src).convert("RGB").resize((lw, lh), Resampling.BOX)
if colors > 0:
    mode = Dither.FLOYDSTEINBERG if dither == "1" else Dither.NONE
    im = im.quantize(colors=colors, method=Quantize.MEDIANCUT, dither=mode).convert("RGB")
im = im.resize((lw * scale, lh * scale), Resampling.NEAREST)
im.save(dst)
print(json.dumps({"width": lw * scale, "height": lh * scale}))
`

function firstNumericAlias(input: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

function firstBooleanAlias(input: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === "boolean") return value
  }
  return undefined
}

function firstStringAlias(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value
  }
  return undefined
}

/**
 * Normalize comfy_pixelate tool arguments. Canonical names are `size`,
 * `colors`, `scale`, `dither`; common aliases (`width`/`grid_size` for the
 * logical grid, `palette`/`palette_size`, `dithering`) are accepted so a
 * misnamed argument cannot silently fall back to the 128px default.
 */
export function pixelateToolParams(input: Record<string, unknown>): {
  size?: number
  colors?: number
  scale?: number
  dither?: boolean
  path?: string
} {
  const size = firstNumericAlias(input, ["size", "width", "grid", "grid_size"])
  const paletteColors = firstNumericAlias(input, ["colors", "palette", "palette_size"])
  const quantize = firstBooleanAlias(input, ["quantize"])
  const colors =
    paletteColors !== undefined
      ? paletteColors
      : quantize === false
        ? 0
        : undefined
  const scale = firstNumericAlias(input, ["scale"])
  const dither = firstBooleanAlias(input, ["dither", "dithering"])
  const path = firstStringAlias(input, ["path", "output_path", "outputPath", "output"])
  return {
    ...(size !== undefined ? { size } : {}),
    ...(colors !== undefined ? { colors } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(dither !== undefined ? { dither } : {}),
    ...(path !== undefined ? { path } : {}),
  }
}

/**
 * Normalize comfy_posterize tool arguments. Canonical names are `levels`,
 * `colors`, `dither`, `preserve_edges`; common aliases (`levels_per_channel`,
 * `palette`/`palette_size`, `dithering`, `edge_overlay`) are accepted so a
 * misnamed argument cannot silently fall back to defaults.
 */
export function posterizeToolParams(input: Record<string, unknown>): {
  levels?: number
  colors?: number
  dither?: boolean
  preserveEdges?: boolean
} {
  const levels = firstNumericAlias(input, ["levels", "levels_per_channel"])
  const colors = firstNumericAlias(input, ["colors", "palette", "palette_size"])
  const dither = firstBooleanAlias(input, ["dither", "dithering"])
  const preserveEdges = firstBooleanAlias(input, ["preserve_edges", "edge_overlay", "edges"])
  return {
    ...(levels !== undefined ? { levels } : {}),
    ...(colors !== undefined ? { colors } : {}),
    ...(dither !== undefined ? { dither } : {}),
    ...(preserveEdges !== undefined ? { preserveEdges } : {}),
  }
}

/** Logical grid and output size for pixelation, preserving aspect ratio. */
export function pixelateDimensions(
  width: number,
  height: number,
  size: number,
  scale: number,
): { logicalWidth: number; logicalHeight: number; width: number; height: number } {
  const longest = Math.max(width, height)
  const logicalWidth = Math.max(1, Math.round((width * size) / longest))
  const logicalHeight = Math.max(1, Math.round((height * size) / longest))
  return {
    logicalWidth,
    logicalHeight,
    width: logicalWidth * scale,
    height: logicalHeight * scale,
  }
}

/**
 * Turn a render into true pixel art: box-downscale to a logical grid, optional
 * palette quantization, then nearest-neighbour upscale. Runs in the ComfyUI
 * Python (PIL); no model or server is involved.
 */
export async function pixelate(
  cfg: ComfyConfig,
  sessionDir: string,
  input: PixelateInput,
): Promise<PixelateResult> {
  const started = Date.now()
  const sourcePath = resolveImageSource(sessionDir, input.from, "pixelate")
  const sourceSize = pngSize(readFileSync(sourcePath))
  if (!sourceSize) throw new Error(`Not a PNG: ${sourcePath}`)

  const size = Math.min(512, Math.max(16, Math.round(Number(input.size ?? 128))))
  const colors = Math.min(256, Math.max(0, Math.round(Number(input.colors ?? 24))))
  const scale = Math.min(16, Math.max(1, Math.round(Number(input.scale ?? 8))))
  const dither = input.dither === true
  const dims = pixelateDimensions(sourceSize.width, sourceSize.height, size, scale)

  const stem = basename(sourcePath).replace(/\.png$/i, "")
  const target = input.path
    ? isAbsolute(input.path)
      ? input.path
      : resolve(sessionDir, input.path)
    : join(dirname(sourcePath), `${stem}-pixel-${size}.png`)
  const finalPath = extname(target) ? target : `${target}.png`
  if (resolve(finalPath) === resolve(sourcePath)) {
    throw new Error("Pixelation output would overwrite the source; pass a different path.")
  }
  await mkdir(dirname(finalPath), { recursive: true })

  try {
    execFileSync(
      cfg.python,
      [
        "-c",
        PIXELATE_SCRIPT,
        sourcePath,
        finalPath,
        String(dims.logicalWidth),
        String(dims.logicalHeight),
        String(colors),
        String(scale),
        dither ? "1" : "0",
      ],
      { encoding: "utf8", timeout: 120_000 },
    )
  } catch (error) {
    throw new Error(`Pixelation failed (${cfg.python} + PIL): ${(error as Error).message}`)
  }

  const outSize = pngSize(readFileSync(finalPath)) ?? { width: dims.width, height: dims.height }
  const sourceMeta = readRenderInfo(sourcePath)
  const metadata: RenderMetadata = {
    version: 1,
    createdAt: Date.now(),
    file: basename(finalPath),
    prompt: sourceMeta?.prompt ?? "",
    negativePrompt: sourceMeta?.negativePrompt ?? "",
    model: sourceMeta?.model ?? "unknown",
    modelLabel: sourceMeta?.model ?? "Pixelated",
    seed: sourceMeta?.seed ?? 0,
    width: outSize.width,
    height: outSize.height,
    steps: 0,
    sampler: "pixelate",
    scheduler: "nearest",
    promptId: "pixelate",
    durationMs: Date.now() - started,
    kind: "pixelate",
    pixelate: {
      from: sourcePath,
      size,
      colors,
      scale,
      dither,
    },
  }
  await writeRenderFiles(finalPath, readFileSync(finalPath), metadata)

  return {
    path: finalPath,
    from: sourcePath,
    width: outSize.width,
    height: outSize.height,
    logicalWidth: dims.logicalWidth,
    logicalHeight: dims.logicalHeight,
    size,
    colors,
    scale,
    durationMs: Date.now() - started,
  }
}

const POSTERIZE_SCRIPT = `
import sys, json
from PIL import Image, ImageFilter
src, dst, levels, colors, dither, edges = sys.argv[1:]
levels, colors = int(levels), int(colors)
Resampling = getattr(Image, "Resampling", Image)
Quantize = getattr(Image, "Quantize", Image)
Dither = getattr(Image, "Dither", Image)
im = Image.open(src).convert("RGB")
if colors > 0:
    mode = Dither.FLOYDSTEINBERG if dither == "1" else Dither.NONE
    im = im.quantize(colors=colors, method=Quantize.MEDIANCUT, dither=mode).convert("RGB")
else:
    levels = max(2, min(16, levels))
    step = 255.0 / (levels - 1)
    lut = [int(round(round(i / step) * step)) for i in range(256)]
    im = im.point(lut * 3)
if edges == "1":
    gray = Image.open(src).convert("L")
    mask = gray.filter(ImageFilter.FIND_EDGES).point(lambda p: 255 if p > 40 else 0)
    im = Image.composite(Image.new("RGB", im.size, (0, 0, 0)), im, mask)
im.save(dst)
print(json.dumps({"width": im.width, "height": im.height}))
`

/** 256-entry per-channel lookup for `levels` posterization (2–16). */
export function posterizeLut(levels: number): number[] {
  const n = Math.min(16, Math.max(2, Math.round(levels)))
  const step = 255 / (n - 1)
  return Array.from({ length: 256 }, (_, i) => Math.round(Math.round(i / step) * step))
}

/**
 * Posterize a full-resolution render: per-channel levels or a palette, with
 * optional dithering and edge overlay. Local PIL, no model/server.
 */
export async function posterize(
  cfg: ComfyConfig,
  sessionDir: string,
  input: PosterizeInput,
): Promise<PosterizeResult> {
  const started = Date.now()
  const sourcePath = resolveImageSource(sessionDir, input.from, "posterize")
  const sourceSize = pngSize(readFileSync(sourcePath))
  if (!sourceSize) throw new Error(`Not a PNG: ${sourcePath}`)

  const levels = Math.min(16, Math.max(2, Math.round(Number(input.levels ?? 4))))
  const colors = Math.min(256, Math.max(0, Math.round(Number(input.colors ?? 0))))
  const ditherRequested = input.dither === true
  const dither = ditherRequested && colors > 0
  const warnings =
    ditherRequested && colors === 0
      ? ["dither applies only in palette mode (colors > 0); ignored for per-channel levels."]
      : []
  const preserveEdges = input.preserveEdges === true
  const stem = basename(sourcePath).replace(/\.png$/i, "")
  const suffix = colors > 0 ? `${colors}c` : `${levels}l`
  const target = input.path
    ? isAbsolute(input.path)
      ? input.path
      : resolve(sessionDir, input.path)
    : join(dirname(sourcePath), `${stem}-poster-${suffix}.png`)
  const finalPath = extname(target) ? target : `${target}.png`
  if (resolve(finalPath) === resolve(sourcePath)) {
    throw new Error("Posterize output would overwrite the source; pass a different path.")
  }
  await mkdir(dirname(finalPath), { recursive: true })

  try {
    execFileSync(
      cfg.python,
      [
        "-c",
        POSTERIZE_SCRIPT,
        sourcePath,
        finalPath,
        String(levels),
        String(colors),
        dither ? "1" : "0",
        preserveEdges ? "1" : "0",
      ],
      { encoding: "utf8", timeout: 120_000 },
    )
  } catch (error) {
    throw new Error(`Posterize failed (${cfg.python} + PIL): ${(error as Error).message}`)
  }

  const outSize = pngSize(readFileSync(finalPath)) ?? sourceSize
  const sourceMeta = readRenderInfo(sourcePath)
  const metadata: RenderMetadata = {
    version: 1,
    createdAt: Date.now(),
    file: basename(finalPath),
    prompt: sourceMeta?.prompt ?? "",
    negativePrompt: sourceMeta?.negativePrompt ?? "",
    model: sourceMeta?.model ?? "unknown",
    modelLabel: sourceMeta?.model ?? "Posterized",
    seed: sourceMeta?.seed ?? 0,
    width: outSize.width,
    height: outSize.height,
    steps: 0,
    sampler: "posterize",
    scheduler: "levels",
    promptId: "posterize",
    durationMs: Date.now() - started,
    kind: "posterize",
    ...(warnings.length ? { warnings } : {}),
    posterize: { from: sourcePath, levels, colors, dither, preserveEdges },
  }
  await writeRenderFiles(finalPath, readFileSync(finalPath), metadata)

  return {
    path: finalPath,
    from: sourcePath,
    width: outSize.width,
    height: outSize.height,
    levels,
    colors,
    dither,
    preserveEdges,
    ...(warnings.length ? { warnings } : {}),
    durationMs: Date.now() - started,
  }
}

const CROP_ANCHORS = new Set<CropAnchor>([
  "center",
  "top",
  "bottom",
  "left",
  "right",
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
])

function cropAspectRatio(aspect: string): number {
  const preset = ASPECTS[aspect as AspectId]
  if (preset) return preset.width / preset.height
  const match = aspect.trim().match(/^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/i)
  if (!match) {
    throw new Error(
      `Unknown aspect "${aspect}". Use an aspect preset (${aspectIds().join(", ")}) or W:H such as 4:5 or 16:9.`,
    )
  }
  const width = Number(match[1])
  const height = Number(match[2])
  if (!(width > 0 && height > 0)) throw new Error(`Invalid aspect "${aspect}".`)
  return width / height
}

function cropBoxFromAnchor(
  sourceWidth: number,
  sourceHeight: number,
  ratio: number,
  anchor: CropAnchor,
): CropBox {
  let cropWidth: number
  let cropHeight: number
  if (sourceWidth / sourceHeight > ratio) {
    cropHeight = sourceHeight
    cropWidth = Math.max(1, Math.round(cropHeight * ratio))
  } else {
    cropWidth = sourceWidth
    cropHeight = Math.max(1, Math.round(cropWidth / ratio))
  }
  const alignLeft = anchor.includes("left")
  const alignRight = anchor.includes("right")
  const alignTop = anchor.includes("top")
  const alignBottom = anchor.includes("bottom")
  return {
    x: alignLeft ? 0 : alignRight ? sourceWidth - cropWidth : Math.round((sourceWidth - cropWidth) / 2),
    y: alignTop ? 0 : alignBottom ? sourceHeight - cropHeight : Math.round((sourceHeight - cropHeight) / 2),
    width: cropWidth,
    height: cropHeight,
  }
}

/**
 * Resolve a crop/scaling request against a source size. Crop first (box or
 * aspect/anchor), then compute output size (exact, or one side preserving the
 * crop's aspect ratio).
 */
export function cropGeometry(
  sourceWidth: number,
  sourceHeight: number,
  opts: Pick<CropInput, "box" | "aspect" | "anchor" | "width" | "height">,
): { box: CropBox; outputWidth: number; outputHeight: number } {
  if (!(sourceWidth > 0 && sourceHeight > 0)) {
    throw new Error(`Invalid source size ${sourceWidth}x${sourceHeight}.`)
  }
  if (opts.box && opts.aspect) throw new Error("Pass either box or aspect, not both.")
  if (opts.anchor !== undefined && !CROP_ANCHORS.has(opts.anchor)) {
    throw new Error(`Unknown anchor "${opts.anchor}".`)
  }

  let box: CropBox
  if (opts.box) {
    const raw = opts.box
    if (![raw.x, raw.y, raw.width, raw.height].every((value) => Number.isFinite(value))) {
      throw new Error("box needs numeric x, y, width and height.")
    }
    const x = Math.round(raw.x)
    const y = Math.round(raw.y)
    const width = Math.round(raw.width)
    const height = Math.round(raw.height)
    if (width <= 0 || height <= 0) throw new Error("box width and height must be positive.")
    if (x < 0 || y < 0 || x + width > sourceWidth || y + height > sourceHeight) {
      throw new Error(`box must fit inside the ${sourceWidth}x${sourceHeight} source.`)
    }
    box = { x, y, width, height }
  } else {
    let ratio: number | undefined
    if (opts.aspect) {
      ratio = cropAspectRatio(opts.aspect)
    } else if (opts.width !== undefined && opts.height !== undefined) {
      ratio = opts.width / opts.height
    }
    const anchor = opts.anchor ?? "center"
    box = cropBoxFromAnchor(sourceWidth, sourceHeight, ratio ?? sourceWidth / sourceHeight, anchor)
  }

  const checkSide = (label: string, value: number | undefined): number | undefined => {
    if (value === undefined) return undefined
    const rounded = Math.round(value)
    if (!Number.isFinite(rounded) || rounded < 1 || rounded > 8192) {
      throw new Error(`${label} must be between 1 and 8192 pixels.`)
    }
    return rounded
  }
  const requestedWidth = checkSide("width", opts.width)
  const requestedHeight = checkSide("height", opts.height)
  let outputWidth = box.width
  let outputHeight = box.height
  if (requestedWidth !== undefined && requestedHeight !== undefined) {
    outputWidth = requestedWidth
    outputHeight = requestedHeight
  } else if (requestedWidth !== undefined) {
    outputWidth = requestedWidth
    outputHeight = Math.max(1, Math.round((requestedWidth * box.height) / box.width))
  } else if (requestedHeight !== undefined) {
    outputHeight = requestedHeight
    outputWidth = Math.max(1, Math.round((requestedHeight * box.width) / box.height))
  }
  if (outputWidth > 8192 || outputHeight > 8192) {
    throw new Error(`Output size ${outputWidth}x${outputHeight} exceeds 8192 pixels.`)
  }
  return { box, outputWidth, outputHeight }
}

const CROP_SCRIPT = `
import sys
from PIL import Image
src, dst, x, y, w, h, ow, oh = sys.argv[1:]
x, y, w, h, ow, oh = map(int, (x, y, w, h, ow, oh))
im = Image.open(src)
if im.mode not in ("RGB", "RGBA"):
    im = im.convert("RGB")
crop = im.crop((x, y, x + w, y + h))
if (w, h) != (ow, oh):
    crop = crop.resize((ow, oh), getattr(Image, "Resampling", Image).LANCZOS)
crop.save(dst)
`

/** Crop to a box or aspect ratio, then optionally resize. Local PIL, no GPU. */
export async function crop(
  cfg: ComfyConfig,
  sessionDir: string,
  input: CropInput,
): Promise<CropResult> {
  const started = Date.now()
  const sourcePath = resolveImageSource(sessionDir, input.from, "crop")
  const sourceSize = pngSize(readFileSync(sourcePath))
  if (!sourceSize) throw new Error(`Not a PNG: ${sourcePath}`)
  const geometry = cropGeometry(sourceSize.width, sourceSize.height, input)

  const stem = basename(sourcePath).replace(/\.png$/i, "")
  const target = input.path
    ? isAbsolute(input.path)
      ? input.path
      : resolve(sessionDir, input.path)
    : join(dirname(sourcePath), `${stem}-crop-${geometry.outputWidth}x${geometry.outputHeight}.png`)
  const finalPath = extname(target) ? target : `${target}.png`
  if (resolve(finalPath) === resolve(sourcePath)) {
    throw new Error("Crop output would overwrite the source; pass a different path.")
  }
  await mkdir(dirname(finalPath), { recursive: true })

  try {
    execFileSync(
      cfg.python,
      [
        "-c",
        CROP_SCRIPT,
        sourcePath,
        finalPath,
        String(geometry.box.x),
        String(geometry.box.y),
        String(geometry.box.width),
        String(geometry.box.height),
        String(geometry.outputWidth),
        String(geometry.outputHeight),
      ],
      { encoding: "utf8", timeout: 120_000 },
    )
  } catch (error) {
    throw new Error(`Crop failed (${cfg.python} + PIL): ${(error as Error).message}`)
  }

  const outSize =
    pngSize(readFileSync(finalPath)) ?? {
      width: geometry.outputWidth,
      height: geometry.outputHeight,
    }
  const sourceMeta = readRenderInfo(sourcePath)
  const metadata: RenderMetadata = {
    version: 1,
    createdAt: Date.now(),
    file: basename(finalPath),
    prompt: sourceMeta?.prompt ?? "",
    negativePrompt: sourceMeta?.negativePrompt ?? "",
    model: sourceMeta?.model ?? "unknown",
    modelLabel: sourceMeta?.model ?? "Cropped",
    seed: sourceMeta?.seed ?? 0,
    width: outSize.width,
    height: outSize.height,
    steps: 0,
    sampler: "crop",
    scheduler: "lanczos",
    promptId: "crop",
    durationMs: Date.now() - started,
    kind: "crop",
    crop: {
      from: sourcePath,
      box: geometry.box,
      outputWidth: outSize.width,
      outputHeight: outSize.height,
      ...(input.aspect ? { aspect: input.aspect } : {}),
      ...(input.anchor ? { anchor: input.anchor } : {}),
    },
  }
  await writeRenderFiles(finalPath, readFileSync(finalPath), metadata)

  return {
    path: finalPath,
    from: sourcePath,
    sourceWidth: sourceSize.width,
    sourceHeight: sourceSize.height,
    crop: geometry.box,
    width: outSize.width,
    height: outSize.height,
    durationMs: Date.now() - started,
  }
}

export interface CompositePlanLayerInput {
  image: string
  box?: CropBox
  mask?: string
  clipMask?: string
  fit?: CompositeFit | "none"
  anchor?: CropAnchor
  anchorX?: number
  anchorY?: number
  flip?: CompositeFlip | "none"
  rotate?: number
  feather?: number
  imageWidth: number
  imageHeight: number
  maskWidth?: number
  maskHeight?: number
  clipMaskWidth?: number
  clipMaskHeight?: number
}

/** Resolve final composite output dimensions from base size + optional width/height. */
export function compositeOutputSize(
  baseWidth: number,
  baseHeight: number,
  width?: number,
  height?: number,
): { width: number; height: number } {
  if (!(baseWidth > 0 && baseHeight > 0)) {
    throw new Error(`Invalid base size ${baseWidth}x${baseHeight}.`)
  }
  const check = (label: string, value: number | undefined): number | undefined => {
    if (value === undefined) return undefined
    const rounded = Math.round(Number(value))
    if (!Number.isFinite(rounded) || rounded < 1 || rounded > 8192) {
      throw new Error(`${label} must be between 1 and 8192 pixels.`)
    }
    return rounded
  }
  const requestedWidth = check("width", width)
  const requestedHeight = check("height", height)
  let outWidth = baseWidth
  let outHeight = baseHeight
  if (requestedWidth !== undefined && requestedHeight !== undefined) {
    outWidth = requestedWidth
    outHeight = requestedHeight
  } else if (requestedWidth !== undefined) {
    outWidth = requestedWidth
    outHeight = Math.max(1, Math.round((requestedWidth * baseHeight) / baseWidth))
  } else if (requestedHeight !== undefined) {
    outHeight = requestedHeight
    outWidth = Math.max(1, Math.round((requestedHeight * baseWidth) / baseHeight))
  }
  if (outWidth > 8192 || outHeight > 8192) {
    throw new Error(`Output size ${outWidth}x${outHeight} exceeds 8192 pixels.`)
  }
  return { width: outWidth, height: outHeight }
}

/** Automatic soft-blend width for a split canvas: ~15% of the seam-perpendicular axis, 16–96px rounded to 8. */
export function compositeAutoBlend(
  canvasWidth: number,
  canvasHeight: number,
  direction: CompositeSplit,
): number {
  const axis = direction === "vertical" ? canvasHeight : canvasWidth
  const snapped = Math.max(16, Math.min(96, Math.round((axis * 0.15) / 8) * 8))
  return Math.max(1, Math.min(snapped, axis - 1))
}

/** Compute first/second section boxes for the two-image split helper. */
export function compositeSplitLayout(
  canvasWidth: number,
  canvasHeight: number,
  direction?: CompositeSplit | "none",
  ratio?: number,
  blend?: number | "auto",
  blendCurve?: CompositeBlendCurve | "none",
): CompositeSplitLayout | undefined {
  if (direction === undefined || direction === "none") return undefined
  if (direction !== "vertical" && direction !== "horizontal") {
    throw new Error('split must be "vertical" (top/bottom) or "horizontal" (left/right).')
  }
  if (!(canvasWidth > 0 && canvasHeight > 0)) {
    throw new Error(`Invalid canvas size ${canvasWidth}x${canvasHeight}.`)
  }
  const raw = ratio === undefined ? 0.5 : Number(ratio)
  if (!Number.isFinite(raw) || raw < 0.05 || raw > 0.95) {
    throw new Error("split_ratio must be between 0.05 and 0.95.")
  }
  const roundedRatio = Math.round(raw * 1000) / 1000
  const autoBlend = blend === undefined || blend === "auto"
  let blendPx: number
  if (autoBlend) {
    blendPx = compositeAutoBlend(canvasWidth, canvasHeight, direction)
  } else {
    const rawBlend = Number(blend)
    if (!Number.isFinite(rawBlend) || rawBlend < 0 || rawBlend > 1024) {
      throw new Error("blend must be between 0 and 1024 pixels (or omitted for auto).")
    }
    blendPx = Math.round(rawBlend)
  }
  const curve: CompositeBlendCurve =
    blendCurve === undefined || blendCurve === "none"
      ? "smooth"
      : blendCurve === "linear" || blendCurve === "smooth"
        ? blendCurve
        : (() => {
            throw new Error('blend_curve must be "smooth" or "linear".')
          })()
  if (direction === "vertical") {
    const seam = Math.max(1, Math.min(canvasHeight - 1, Math.round(canvasHeight * roundedRatio)))
    if (blendPx >= canvasHeight) {
      throw new Error(`blend ${blendPx}px must be smaller than the ${canvasHeight}px canvas height.`)
    }
    if (blendPx <= 0) {
      return {
        direction,
        ratio: roundedRatio,
        firstBox: { x: 0, y: 0, width: canvasWidth, height: seam },
        secondBox: { x: 0, y: seam, width: canvasWidth, height: canvasHeight - seam },
      }
    }
    const bandStart = Math.max(0, seam - Math.floor(blendPx / 2))
    const bandEnd = Math.min(canvasHeight, bandStart + blendPx)
    const band = { x: 0, y: bandStart, width: canvasWidth, height: bandEnd - bandStart }
    return {
      direction,
      ratio: roundedRatio,
      firstBox: { x: 0, y: 0, width: canvasWidth, height: bandEnd },
      secondBox: { x: 0, y: bandStart, width: canvasWidth, height: canvasHeight - bandStart },
      blend: blendPx,
      ...(autoBlend ? { blendAuto: true } : {}),
      blendCurve: curve,
      blendBand: band,
    }
  }
  const seamX = Math.max(1, Math.min(canvasWidth - 1, Math.round(canvasWidth * roundedRatio)))
  if (blendPx >= canvasWidth) {
    throw new Error(`blend ${blendPx}px must be smaller than the ${canvasWidth}px canvas width.`)
  }
  if (blendPx <= 0) {
    return {
      direction,
      ratio: roundedRatio,
      firstBox: { x: 0, y: 0, width: seamX, height: canvasHeight },
      secondBox: { x: seamX, y: 0, width: canvasWidth - seamX, height: canvasHeight },
    }
  }
  const bandStart = Math.max(0, seamX - Math.floor(blendPx / 2))
  const bandEnd = Math.min(canvasWidth, bandStart + blendPx)
  const band = { x: bandStart, y: 0, width: bandEnd - bandStart, height: canvasHeight }
  return {
    direction,
    ratio: roundedRatio,
    firstBox: { x: 0, y: 0, width: bandEnd, height: canvasHeight },
    secondBox: { x: bandStart, y: 0, width: canvasWidth - bandStart, height: canvasHeight },
    blend: blendPx,
    ...(autoBlend ? { blendAuto: true } : {}),
    blendCurve: curve,
    blendBand: band,
  }
}

/** Thresholds (0–255 luma/sat, contrast stddev) used for split-seam tone warnings. */
export const COMPOSITE_TONE_THRESHOLDS = {
  luma: 35,
  saturation: 40,
  contrast: 45,
} as const

/** Build advisory warnings from split seam tone statistics (pure; used in tests). */
export function compositeToneWarnings(
  tone: CompositeToneReport | undefined,
  blend?: number,
  blendAuto = false,
): string[] {
  const split = tone?.split
  if (!split) return []
  const mismatches: string[] = []
  if (split.seamDeltaLuma >= COMPOSITE_TONE_THRESHOLDS.luma) {
    mismatches.push(`luma Δ${split.seamDeltaLuma.toFixed(1)}/255`)
  }
  if (split.seamDeltaSaturation >= COMPOSITE_TONE_THRESHOLDS.saturation) {
    mismatches.push(`saturation Δ${split.seamDeltaSaturation.toFixed(1)}/255`)
  }
  if (split.seamDeltaContrast >= COMPOSITE_TONE_THRESHOLDS.contrast) {
    mismatches.push(`contrast Δ${split.seamDeltaContrast.toFixed(1)}`)
  }
  if (!mismatches.length) return []
  const boundary = split.direction === "vertical" ? "top/bottom" : "left/right"
  const blendLabel =
    blend !== undefined && blend > 0
      ? `${blendAuto ? "auto " : ""}blend ${blend}px`
      : "hard split, blend 0"
  return [
    `Seam tone mismatch across the ${boundary} boundary (${blendLabel}; ${split.stripWidth}px strips each side): ${mismatches.join(", ")}. Consider increasing/changing blend, shifting split_ratio to meet at more similar rows/edges, or adjusting fit/anchor to align the seam tones.`,
  ]
}

/**
 * Validate placed-layer composite geometry against the output canvas: boxes
 * must be positive and fit inside the canvas, feather must be 0–256, masks must
 * match the layer source size and clip masks must match the canvas size.
 * When split is set, a single layer fills the second half automatically.
 */
export function compositeGeometry(
  baseWidth: number,
  baseHeight: number,
  layers: CompositePlanLayerInput[],
  options?: {
    split?: CompositeSplit | "none"
    splitRatio?: number
    blend?: number | "auto"
    blendCurve?: CompositeBlendCurve | "none"
  },
): CompositeLayerPlan[] {
  if (!(baseWidth > 0 && baseHeight > 0)) {
    throw new Error(`Invalid base size ${baseWidth}x${baseHeight}.`)
  }
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new Error("composite needs at least one layer.")
  }
  const split = compositeSplitLayout(
    baseWidth,
    baseHeight,
    options?.split,
    options?.splitRatio,
    options?.blend,
    options?.blendCurve,
  )
  if (split && layers.length !== 1) {
    throw new Error(
      "split is a two-image helper: from is the first image and layers must contain exactly one second image.",
    )
  }
  return layers.map((layer, index) => {
    const label = `layer ${index + 1}`
    if (!layer || typeof layer !== "object") {
      throw new Error(`${label} must be an object.`)
    }
    const layerBox = split ? split.secondBox : layer.box
    if (!layerBox || typeof layerBox !== "object") {
      throw new Error(`${label} needs a box {x, y, width, height} (or use split).`)
    }
    const raw = layerBox
    if (![raw.x, raw.y, raw.width, raw.height].every((value) => Number.isFinite(value))) {
      throw new Error(`${label} box needs numeric x, y, width and height.`)
    }
    const x = Math.round(raw.x)
    const y = Math.round(raw.y)
    const width = Math.round(raw.width)
    const height = Math.round(raw.height)
    if (width <= 0 || height <= 0) {
      throw new Error(`${label} box width/height must be positive.`)
    }
    if (x < 0 || y < 0 || x + width > baseWidth || y + height > baseHeight) {
      throw new Error(
        `${label} box x=${x}, y=${y}, width=${width}, height=${height} must fit inside the ${baseWidth}x${baseHeight} canvas.`,
      )
    }
    const rawFit = layer.fit === undefined || layer.fit === "none" ? undefined : String(layer.fit).toLowerCase()
    if (rawFit !== undefined && !["stretch", "cover", "contain"].includes(rawFit)) {
      throw new Error(`${label} fit must be stretch, cover, contain or none.`)
    }
    const fit = rawFit === "stretch" ? undefined : (rawFit as CompositeFit | undefined)
    if (layer.anchor !== undefined && !CROP_ANCHORS.has(layer.anchor)) {
      throw new Error(`${label} anchor "${String(layer.anchor)}" is not supported.`)
    }
    const anchor = layer.anchor && layer.anchor !== "center" ? layer.anchor : undefined
    const checkCoord = (value: number | undefined, name: string): number | undefined => {
      if (value === undefined) return undefined
      const numeric = Number(value)
      if (!Number.isFinite(numeric) || numeric < 0 || numeric > 1) {
        throw new Error(`${label} ${name} must be between 0 and 1.`)
      }
      return Math.round(numeric * 1000) / 1000
    }
    const anchorX = checkCoord(layer.anchorX, "anchor_x")
    const anchorY = checkCoord(layer.anchorY, "anchor_y")
    const rawFlip = layer.flip === undefined ? "none" : String(layer.flip).toLowerCase()
    if (!["none", "horizontal", "vertical", "both"].includes(rawFlip)) {
      throw new Error(`${label} flip must be none, horizontal, vertical or both.`)
    }
    const flip = rawFlip === "none" ? undefined : (rawFlip as CompositeFlip)
    const rawRotate = layer.rotate === undefined ? 0 : Number(layer.rotate)
    if (!Number.isFinite(rawRotate)) {
      throw new Error(`${label} rotate must be a finite number of degrees.`)
    }
    const rotated = ((rawRotate % 360) + 360) % 360
    const rotate = rotated === 0 ? undefined : Math.round(rotated * 100) / 100
    const rawFeather = layer.feather ?? 0
    if (!Number.isFinite(rawFeather) || rawFeather < 0 || rawFeather > 256) {
      throw new Error(`${label} feather must be between 0 and 256.`)
    }
    if (!(layer.imageWidth > 0 && layer.imageHeight > 0)) {
      throw new Error(`${label} image is not a valid PNG.`)
    }
    if (layer.mask) {
      if (!(layer.maskWidth && layer.maskHeight && layer.maskWidth > 0 && layer.maskHeight > 0)) {
        throw new Error(`${label} mask is not a valid PNG.`)
      }
      if (layer.maskWidth !== layer.imageWidth || layer.maskHeight !== layer.imageHeight) {
        throw new Error(
          `${label} mask is ${layer.maskWidth}x${layer.maskHeight} but the layer image is ${layer.imageWidth}x${layer.imageHeight}; mask must match the layer image size.`,
        )
      }
    }
    if (layer.clipMask) {
      if (
        !(layer.clipMaskWidth && layer.clipMaskHeight && layer.clipMaskWidth > 0 && layer.clipMaskHeight > 0)
      ) {
        throw new Error(`${label} clip mask is not a valid PNG.`)
      }
      if (layer.clipMaskWidth !== baseWidth || layer.clipMaskHeight !== baseHeight) {
        throw new Error(
          `${label} clip mask is ${layer.clipMaskWidth}x${layer.clipMaskHeight} but the output canvas is ${baseWidth}x${baseHeight}; clip_mask must match the output canvas size.`,
        )
      }
    }
    return {
      image: layer.image,
      box: { x, y, width, height },
      ...(layer.mask ? { mask: layer.mask } : {}),
      ...(layer.clipMask ? { clipMask: layer.clipMask } : {}),
      ...(fit ? { fit } : {}),
      ...(anchor ? { anchor } : {}),
      ...(anchorX !== undefined ? { anchorX } : {}),
      ...(anchorY !== undefined ? { anchorY } : {}),
      ...(flip ? { flip } : {}),
      ...(rotate ? { rotate } : {}),
      feather: Math.round(rawFeather),
      imageWidth: layer.imageWidth,
      imageHeight: layer.imageHeight,
      ...(layer.mask ? { maskWidth: layer.maskWidth, maskHeight: layer.maskHeight } : {}),
      ...(layer.clipMask
        ? { clipMaskWidth: layer.clipMaskWidth, clipMaskHeight: layer.clipMaskHeight }
        : {}),
    }
  })
}

const MASK_STATS_SCRIPT = `
import sys, json
from PIL import Image
mask = Image.open(sys.argv[1]).convert("L")
hist = mask.histogram()
bbox = mask.point(lambda p: 255 if p >= 128 else 0).getbbox()
print(json.dumps({"width": mask.size[0], "height": mask.size[1], "maskPixels": int(sum(hist[128:])), "bounds": list(bbox) if bbox else None}))
`

export interface MaskStats {
  width: number
  height: number
  maskPixels: number
  /** [left, top, right, bottom] exclusive bounds, or undefined when empty. */
  bounds?: [number, number, number, number]
}

function maskStats(cfg: ComfyConfig, maskPath: string): MaskStats {
  let parsed: { width?: unknown; height?: unknown; maskPixels?: unknown; bounds?: unknown }
  try {
    const stdout = execFileSync(cfg.python, ["-c", MASK_STATS_SCRIPT, maskPath], {
      encoding: "utf8",
      timeout: 120_000,
    })
    parsed = JSON.parse(stdout.trim()) as typeof parsed
  } catch (error) {
    throw new Error(`Could not inspect mask ${maskPath}: ${(error as Error).message}`)
  }
  const width = Number(parsed.width)
  const height = Number(parsed.height)
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) {
    throw new Error(`Could not read mask dimensions from ${maskPath}.`)
  }
  const bounds =
    Array.isArray(parsed.bounds) && parsed.bounds.length === 4
      ? (parsed.bounds.map(Number) as [number, number, number, number])
      : undefined
  return {
    width,
    height,
    maskPixels: Math.max(0, Number(parsed.maskPixels) || 0),
    ...(bounds && bounds.every(Number.isFinite) ? { bounds } : {}),
  }
}

/** Smallest model-safe standalone tile matching a mask's aspect (min side 256, multiples of 16, max long side 2048). */
export function subjectTileDimensions(
  width: number,
  height: number,
): { width: number; height: number } {
  const w = Math.max(1, Number(width) || 1)
  const h = Math.max(1, Number(height) || 1)
  const ratio = w / h
  const minSide = 256
  const step = 16
  const maxLongSide = 2048
  const longSide = Math.min(
    maxLongSide,
    Math.max(minSide, Math.round((minSide * Math.max(ratio, 1 / ratio)) / step) * step),
  )
  return w >= h
    ? { width: longSide, height: minSide }
    : { width: minSide, height: longSide }
}

/**
 * Resolve a verified target base mask, inspect its white-pixel bounds and derive
 * the model-safe standalone subject tile dimensions for the #43 fallback.
 */
export function subjectTilePlan(
  cfg: ComfyConfig,
  sessionDir: string,
  input: SubjectTilePlanInput,
): SubjectTilePlan {
  if (!input.from?.trim()) throw new Error("subject tile needs a source image in from.")
  const sourcePath = resolveImageSource(sessionDir, input.from, "subject tile source")
  const sourceSize = pngSize(readFileSync(sourcePath))
  if (!sourceSize) throw new Error(`Not a PNG: ${sourcePath}`)
  const maskPath = input.mask?.trim()
    ? resolveImageSource(sessionDir, input.mask, "mask")
    : findConventionalMask(sessionDir, sourcePath)
  if (!maskPath) {
    throw new Error(
      `No target mask for ${sourcePath}. Create and verify one with comfy_mask or comfy_segment first, or pass mask explicitly.`,
    )
  }
  const maskSize = pngSize(readFileSync(maskPath))
  if (!maskSize) throw new Error(`Not a PNG: ${maskPath}`)
  if (maskSize.width !== sourceSize.width || maskSize.height !== sourceSize.height) {
    throw new Error(
      `Mask is ${maskSize.width}x${maskSize.height} but the source is ${sourceSize.width}x${sourceSize.height}.`,
    )
  }
  const stats = maskStats(cfg, maskPath)
  if (stats.width !== sourceSize.width || stats.height !== sourceSize.height) {
    throw new Error(
      `Mask is ${stats.width}x${stats.height} but the source is ${sourceSize.width}x${sourceSize.height}.`,
    )
  }
  if (!stats.bounds || stats.maskPixels === 0) {
    throw new Error(
      `Target mask is empty: ${maskPath}. Create/verify a non-empty mask with comfy_mask or comfy_segment first.`,
    )
  }
  const [x0, y0, x1, y1] = stats.bounds
  if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) {
    throw new Error(`Target mask has invalid bounds: ${maskPath}.`)
  }
  const bounds = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
  const tile = subjectTileDimensions(bounds.width, bounds.height)
  const coverage = stats.maskPixels / Math.max(1, sourceSize.width * sourceSize.height)
  const warnings: string[] = []
  if (coverage > 0.85) {
    warnings.push(
      `Target mask covers ${(coverage * 100).toFixed(1)}% of the source image — likely background or a full-canvas selection; verify the mask bounds before using the subject-tile workflow.`,
    )
  }
  const boundsAspect = bounds.width / bounds.height
  const tileAspect = tile.width / tile.height
  if (boundsAspect > 8.01 || boundsAspect < 1 / 8.01) {
    warnings.push(
      `Mask bounds are ${bounds.width}x${bounds.height} (aspect ${boundsAspect.toFixed(2)}:1), wider than the 8:1 model-safe tile limit; the tile is ${tile.width}x${tile.height} (~${tileAspect.toFixed(2)}:1) and will be stretched when composited.`,
    )
  }
  return {
    from: sourcePath,
    mask: maskPath,
    maskWidth: stats.width,
    maskHeight: stats.height,
    bounds,
    coverage,
    tileWidth: tile.width,
    tileHeight: tile.height,
    ...(warnings.length ? { warnings } : {}),
  }
}

const COMPOSITE_SCRIPT = `
import sys, json
from PIL import Image, ImageFilter, ImageChops, ImageDraw, ImageStat
base_path, dst_path, layers_json = sys.argv[1:4]
layers = json.loads(layers_json)
config = json.loads(sys.argv[4]) if len(sys.argv) > 4 else {}
base = Image.open(base_path)
has_alpha = base.mode in ("RGBA", "LA") or (base.mode == "P" and "transparency" in base.info)
Resampling = getattr(Image, "Resampling", Image)
Transpose = getattr(Image, "Transpose", Image)

def anchor_offsets(extra_w, extra_h, anchor, anchor_x=None, anchor_y=None):
    anchor = anchor or "center"
    preset_x = 0.0 if "left" in anchor else 1.0 if "right" in anchor else 0.5
    preset_y = 0.0 if "top" in anchor else 1.0 if "bottom" in anchor else 0.5
    x = preset_x if anchor_x is None else float(anchor_x)
    y = preset_y if anchor_y is None else float(anchor_y)
    x = max(0.0, min(1.0, x))
    y = max(0.0, min(1.0, y))
    return int(round(extra_w * x)), int(round(extra_h * y))

def transform_pair(im, mask, flip, rotate):
    if flip in ("horizontal", "both"):
        im = im.transpose(Transpose.FLIP_LEFT_RIGHT)
        if mask is not None:
            mask = mask.transpose(Transpose.FLIP_LEFT_RIGHT)
    if flip in ("vertical", "both"):
        im = im.transpose(Transpose.FLIP_TOP_BOTTOM)
        if mask is not None:
            mask = mask.transpose(Transpose.FLIP_TOP_BOTTOM)
    if rotate:
        deg = float(rotate)
        if deg in (90, 180, 270):
            op = {90: Transpose.ROTATE_270, 180: Transpose.ROTATE_180, 270: Transpose.ROTATE_90}[deg]
            im = im.transpose(op)
            if mask is not None:
                mask = mask.transpose(op)
        else:
            im = im.rotate(-deg, expand=True, resample=Resampling.BICUBIC, fillcolor=(0, 0, 0, 0))
            if mask is not None:
                mask = mask.rotate(-deg, expand=True, resample=Resampling.BICUBIC, fillcolor=0)
    return im, mask

def fit_pair(im, mask, w, h, fit, anchor, anchor_x=None, anchor_y=None):
    """Return (image, mask, offset_x, offset_y) so image fits inside a w x h box."""
    fit = fit or "stretch"
    anchor = anchor or "center"
    sw, sh = im.size
    if fit == "stretch":
        if im.size != (w, h):
            im = im.resize((w, h), Resampling.LANCZOS)
            if mask is not None:
                mask = mask.resize((w, h), Resampling.LANCZOS)
        return im, mask, 0, 0
    if fit == "cover":
        scale = max(w / max(1, sw), h / max(1, sh))
        nw = max(w, int(round(sw * scale)))
        nh = max(h, int(round(sh * scale)))
        if (nw, nh) != im.size:
            im = im.resize((nw, nh), Resampling.LANCZOS)
            if mask is not None:
                mask = mask.resize((nw, nh), Resampling.LANCZOS)
        ox, oy = anchor_offsets(nw - w, nh - h, anchor, anchor_x, anchor_y)
        if ox != 0 or oy != 0 or (nw, nh) != (w, h):
            im = im.crop((ox, oy, ox + w, oy + h))
            if mask is not None:
                mask = mask.crop((ox, oy, ox + w, oy + h))
        return im, mask, 0, 0
    # contain
    scale = min(w / max(1, sw), h / max(1, sh))
    nw = max(1, min(w, int(round(sw * scale))))
    nh = max(1, min(h, int(round(sh * scale))))
    if (nw, nh) != im.size:
        im = im.resize((nw, nh), Resampling.LANCZOS)
        if mask is not None:
            mask = mask.resize((nw, nh), Resampling.LANCZOS)
    ox, oy = anchor_offsets(w - nw, h - nh, anchor, anchor_x, anchor_y)
    return im, mask, ox, oy

def make_fade_mask(w, h, fade):
    axis = fade.get("axis", "y")
    length = int(fade.get("length") or 0)
    curve = fade.get("curve") or "smooth"
    if length <= 0:
        return None
    mask = Image.new("L", (w, h), 255)
    draw = ImageDraw.Draw(mask)
    limit = min(length, h if axis == "y" else w)
    if limit <= 1:
        if axis == "y":
            draw.line([(0, 0), (w - 1, 0)], fill=0)
        else:
            draw.line([(0, 0), (0, h - 1)], fill=0)
        return mask
    for i in range(limit):
        t = i / (limit - 1)
        if curve == "smooth":
            t = t * t * (3 - 2 * t)
        value = int(round(255 * t))
        if axis == "y":
            draw.line([(0, i), (w - 1, i)], fill=value)
        else:
            draw.line([(i, 0), (i, h - 1)], fill=value)
    return mask

def draw_visibility_overlay(im, path, box_w, box_h, fit, anchor, fade_rect, anchor_x=None, anchor_y=None):
    sw, sh = im.size
    fit = fit or "stretch"
    anchor = anchor or "center"
    if fit == "stretch":
        vx0, vy0, vx1, vy1 = 0.0, 0.0, float(sw), float(sh)
        def map_rect(r):
            return (
                r["x"] / box_w * sw,
                r["y"] / box_h * sh,
                (r["x"] + r["width"]) / box_w * sw,
                (r["y"] + r["height"]) / box_h * sh,
            )
    elif fit == "cover":
        scale = max(box_w / max(1, sw), box_h / max(1, sh))
        nw = max(box_w, int(round(sw * scale)))
        nh = max(box_h, int(round(sh * scale)))
        ox, oy = anchor_offsets(nw - box_w, nh - box_h, anchor, anchor_x, anchor_y)
        vx0 = ox * sw / nw
        vy0 = oy * sh / nh
        vx1 = (ox + box_w) * sw / nw
        vy1 = (oy + box_h) * sh / nh
        def map_rect(r):
            return (
                (ox + r["x"]) * sw / nw,
                (oy + r["y"]) * sh / nh,
                (ox + r["x"] + r["width"]) * sw / nw,
                (oy + r["y"] + r["height"]) * sh / nh,
            )
    else:
        scale = min(box_w / max(1, sw), box_h / max(1, sh))
        nw = max(1, min(box_w, int(round(sw * scale))))
        nh = max(1, min(box_h, int(round(sh * scale))))
        ox, oy = anchor_offsets(box_w - nw, box_h - nh, anchor, anchor_x, anchor_y)
        vx0, vy0, vx1, vy1 = 0.0, 0.0, float(sw), float(sh)
        def map_rect(r):
            return (
                (r["x"] - ox) * sw / nw,
                (r["y"] - oy) * sh / nh,
                (r["x"] + r["width"] - ox) * sw / nw,
                (r["y"] + r["height"] - oy) * sh / nh,
            )
    overlay = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    red = (255, 0, 0, 115)
    amber = (255, 190, 0, 125)
    if vx0 > 0.5:
        draw.rectangle([0, 0, min(sw, vx0), sh], fill=red)
    if vx1 < sw - 0.5:
        draw.rectangle([max(0, vx1), 0, sw, sh], fill=red)
    if vy0 > 0.5:
        draw.rectangle([0, 0, sw, min(sh, vy0)], fill=red)
    if vy1 < sh - 0.5:
        draw.rectangle([0, max(0, vy1), sw, sh], fill=red)
    if fade_rect and fade_rect["width"] > 0 and fade_rect["height"] > 0:
        px0, py0, px1, py1 = map_rect(fade_rect)
        px0 = max(vx0, min(vx1, px0))
        px1 = max(vx0, min(vx1, px1))
        py0 = max(vy0, min(vy1, py0))
        py1 = max(vy0, min(vy1, py1))
        if px1 - px0 > 0.5 and py1 - py0 > 0.5:
            draw.rectangle([px0, py0, px1, py1], fill=amber)
    out = Image.alpha_composite(im.convert("RGBA"), overlay)
    out.convert("RGB").save(path)

canvas_cfg = config.get("canvas", {})
base_cfg = config.get("base", {})
canvas_w = int(canvas_cfg.get("width") or base.size[0])
canvas_h = int(canvas_cfg.get("height") or base.size[1])
base_box = base_cfg.get("box") or {"x": 0, "y": 0, "width": canvas_w, "height": canvas_h}
bx, by, bw, bh = (int(base_box[k]) for k in ("x", "y", "width", "height"))
base_fit = base_cfg.get("fit") or "stretch"
base_anchor = base_cfg.get("anchor") or "center"
base_ax = base_cfg.get("anchorX")
base_ay = base_cfg.get("anchorY")
base_im, _, base_ox, base_oy = fit_pair(base.convert("RGBA"), None, bw, bh, base_fit, base_anchor, base_ax, base_ay)
preview_cfg = config.get("previews") or {}
base_preview_path = preview_cfg.get("base")
if base_preview_path:
    split_cfg = config.get("split") or {}
    band = split_cfg.get("blendBand")
    base_fade_rect = None
    if band:
        ix0 = max(bx, int(band["x"]))
        iy0 = max(by, int(band["y"]))
        ix1 = min(bx + bw, int(band["x"]) + int(band["width"]))
        iy1 = min(by + bh, int(band["y"]) + int(band["height"]))
        if ix1 > ix0 and iy1 > iy0:
            base_fade_rect = {
                "x": ix0 - bx,
                "y": iy0 - by,
                "width": ix1 - ix0,
                "height": iy1 - iy0,
            }
    draw_visibility_overlay(base, base_preview_path, bw, bh, base_fit, base_anchor, base_fade_rect, base_ax, base_ay)
canvas = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
canvas.alpha_composite(base_im, dest=(bx + base_ox, by + base_oy))

warnings = []
for index, layer in enumerate(layers, 1):
    box = layer["box"]
    x, y, w, h = int(box["x"]), int(box["y"]), int(box["width"]), int(box["height"])
    im = Image.open(layer["image"]).convert("RGBA")
    mask_path = layer.get("mask")
    mask = Image.open(mask_path).convert("L") if mask_path else None
    if mask is not None:
        hist = mask.histogram()
        white = sum(hist[128:])
        total = max(1, mask.size[0] * mask.size[1])
        coverage = white / total
        if coverage > 0.9:
            warnings.append(
                "layer %d: mask covers %.1f%% of the layer image - looks like a full-canvas or inverted mask; "
                "if you meant to composite only the subject, fix the subject mask (or omit mask to paste the whole layer)"
                % (index, coverage * 100)
            )
    im, mask = transform_pair(im, mask, layer.get("flip"), float(layer.get("rotate", 0) or 0))
    fit = layer.get("fit") or "stretch"
    anchor = layer.get("anchor") or "center"
    layer_ax = layer.get("anchorX")
    layer_ay = layer.get("anchorY")
    layer_preview_paths = preview_cfg.get("layers") or []
    if index - 1 < len(layer_preview_paths) and layer_preview_paths[index - 1]:
        fade_cfg = layer.get("fadeIn")
        layer_fade_rect = None
        if fade_cfg:
            length = int(fade_cfg.get("length") or 0)
            if length > 0:
                if fade_cfg.get("axis", "y") == "y":
                    layer_fade_rect = {"x": 0, "y": 0, "width": w, "height": min(h, length)}
                else:
                    layer_fade_rect = {"x": 0, "y": 0, "width": min(w, length), "height": h}
        draw_visibility_overlay(im, layer_preview_paths[index - 1], w, h, fit, anchor, layer_fade_rect, layer_ax, layer_ay)
    fitted_im, fitted_mask, ox, oy = fit_pair(im, mask, w, h, fit, anchor, layer_ax, layer_ay)

    clip = None
    clip_path = layer.get("clipMask")
    if clip_path:
        clip = Image.open(clip_path).convert("L")
        if clip.size != (canvas_w, canvas_h):
            raise SystemExit(
                "layer %d clip mask is %dx%d but the output canvas is %dx%d"
                % (index, clip.size[0], clip.size[1], canvas_w, canvas_h)
            )
        clip = clip.crop((x, y, x + w, y + h))

    alpha = Image.new("L", (w, h), 0)
    if fitted_mask is not None:
        alpha.paste(fitted_mask, (ox, oy))
    else:
        alpha.paste(fitted_im.getchannel("A"), (ox, oy))
    if clip is not None:
        alpha = ImageChops.multiply(alpha, clip)
    fade = layer.get("fadeIn")
    fade_mask = make_fade_mask(w, h, fade) if fade else None
    if fade_mask is not None:
        alpha = ImageChops.multiply(alpha, fade_mask)
    feather = float(layer.get("feather", 0) or 0)
    if (
        fitted_mask is not None
        or clip is not None
        or fade_mask is not None
        or ox != 0
        or oy != 0
    ) and feather > 0:
        alpha = alpha.filter(ImageFilter.GaussianBlur(feather))

    if (
        fitted_mask is not None
        or clip is not None
        or fade_mask is not None
        or ox != 0
        or oy != 0
    ):
        boxed_im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        boxed_im.alpha_composite(fitted_im, dest=(ox, oy))
        boxed_im.putalpha(alpha)
    else:
        boxed_im = fitted_im
    canvas.alpha_composite(boxed_im, dest=(x, y))

out = canvas if has_alpha else canvas.convert("RGB")

def tone_stats(im):
    rgb = im.convert("RGB")
    max_side = max(rgb.size)
    if max_side > 256:
        factor = 256.0 / max_side
        rgb = rgb.resize(
            (max(1, int(round(rgb.width * factor))), max(1, int(round(rgb.height * factor)))),
            Resampling.BILINEAR,
        )
    mean = ImageStat.Stat(rgb).mean
    luma = 0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2]
    contrast = ImageStat.Stat(rgb.convert("L")).stddev[0]
    saturation = ImageStat.Stat(rgb.convert("HSV")).mean[1]
    return {
        "luma": round(float(luma), 1),
        "saturation": round(float(saturation), 1),
        "contrast": round(float(contrast), 1),
    }

def delta(a, b, key):
    return round(abs(float(a[key]) - float(b[key])), 1)

tone = {"overall": tone_stats(out)}
split_cfg = config.get("split")
if split_cfg and split_cfg.get("direction") in ("vertical", "horizontal"):
    direction = split_cfg["direction"]
    W, H = out.size
    band = split_cfg.get("blendBand")
    if direction == "vertical":
        first_end = int(band["y"]) if band else int(split_cfg["firstBox"]["y"] + split_cfg["firstBox"]["height"])
        second_start = int(band["y"] + band["height"]) if band else int(split_cfg["secondBox"]["y"])
        axis = H
    else:
        first_end = int(band["x"]) if band else int(split_cfg["firstBox"]["x"] + split_cfg["firstBox"]["width"])
        second_start = int(band["x"] + band["width"]) if band else int(split_cfg["secondBox"]["x"])
        axis = W
    first_end = max(0, min(axis, first_end))
    second_start = max(0, min(axis, second_start))
    strip = max(8, min(32, max(1, int(round(axis * 0.05)))))

    def crop_tone(x0, y0, x1, y1):
        x0, x1 = max(0, min(W, int(x0))), max(0, min(W, int(x1)))
        y0, y1 = max(0, min(H, int(y0))), max(0, min(H, int(y1)))
        if x1 <= x0 or y1 <= y0:
            return None
        return tone_stats(out.crop((x0, y0, x1, y1)))

    if direction == "vertical":
        first = crop_tone(0, 0, W, first_end) or tone["overall"]
        second = crop_tone(0, second_start, W, H) or tone["overall"]
        seam_first = crop_tone(0, first_end - strip, W, first_end) or first
        seam_second = crop_tone(0, second_start, W, second_start + strip) or second
        band_tone = (
            crop_tone(0, int(band["y"]), W, int(band["y"]) + int(band["height"]))
            if band
            else None
        )
    else:
        first = crop_tone(0, 0, first_end, H) or tone["overall"]
        second = crop_tone(second_start, 0, W, H) or tone["overall"]
        seam_first = crop_tone(first_end - strip, 0, first_end, H) or first
        seam_second = crop_tone(second_start, 0, second_start + strip, H) or second
        band_tone = (
            crop_tone(int(band["x"]), 0, int(band["x"]) + int(band["width"]), H)
            if band
            else None
        )
    tone["split"] = {
        "direction": direction,
        "stripWidth": strip,
        "first": first,
        "second": second,
        "seamFirst": seam_first,
        "seamSecond": seam_second,
        "seamDeltaLuma": delta(seam_first, seam_second, "luma"),
        "seamDeltaSaturation": delta(seam_first, seam_second, "saturation"),
        "seamDeltaContrast": delta(seam_first, seam_second, "contrast"),
        "sectionDeltaLuma": delta(first, second, "luma"),
        "sectionDeltaSaturation": delta(first, second, "saturation"),
        **({"band": band_tone} if band_tone else {}),
    }

out.save(dst_path)
print(json.dumps({"width": canvas.size[0], "height": canvas.size[1], "warnings": warnings, "tone": tone}))
`

/**
 * Composite placed layer images onto a base image locally with PIL (no model
 * or server). Each layer is scaled to its destination box (stretch/cover/contain
 * with anchor) and alpha-composited using its optional subject mask and/or
 * canvas-sized destination clip mask with optional Gaussian feather. Optional
 * width/height define the final canvas; split is a two-image vertical/horizontal
 * helper (base = first section, single layer = second section).
 */
export async function composite(
  cfg: ComfyConfig,
  sessionDir: string,
  input: CompositeInput,
): Promise<CompositeResult> {
  const started = Date.now()
  const sourcePath = resolveImageSource(sessionDir, input.from, "composite base")
  const sourceSize = pngSize(readFileSync(sourcePath))
  if (!sourceSize) throw new Error(`Not a PNG: ${sourcePath}`)
  if (!Array.isArray(input.layers) || input.layers.length === 0) {
    throw new Error("composite needs at least one layer.")
  }
  const outputSize = compositeOutputSize(
    sourceSize.width,
    sourceSize.height,
    input.width,
    input.height,
  )
  const splitDirection = input.split && input.split !== "none" ? input.split : undefined
  if (splitDirection !== undefined && splitDirection !== "vertical" && splitDirection !== "horizontal") {
    throw new Error('split must be "vertical" (top/bottom) or "horizontal" (left/right).')
  }
  if (input.blend !== undefined && input.blend !== 0 && !splitDirection) {
    throw new Error("blend (seam crossfade) requires split vertical or horizontal.")
  }
  const splitLayout = compositeSplitLayout(
    outputSize.width,
    outputSize.height,
    splitDirection,
    input.splitRatio,
    input.blend,
    input.blendCurve,
  )
  if (splitLayout && input.layers.length !== 1) {
    throw new Error(
      "split is a two-image helper: from is the first image and layers must contain exactly one second image.",
    )
  }
  const rawFit = input.fit === undefined || input.fit === "none" ? undefined : String(input.fit).toLowerCase()
  if (rawFit !== undefined && !["stretch", "cover", "contain"].includes(rawFit)) {
    throw new Error('fit must be "stretch", "cover" or "contain".')
  }
  const defaultFit: CompositeFit = (rawFit as CompositeFit | undefined) ?? (splitLayout ? "cover" : "stretch")
  if (input.anchor !== undefined && !CROP_ANCHORS.has(input.anchor)) {
    throw new Error(`Unknown anchor "${String(input.anchor)}".`)
  }
  const defaultAnchor: CropAnchor = input.anchor ?? "center"
  const checkTopCoord = (value: number | undefined, name: string): number | undefined => {
    if (value === undefined) return undefined
    const numeric = Number(value)
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 1) {
      throw new Error(`${name} must be between 0 and 1.`)
    }
    return Math.round(numeric * 1000) / 1000
  }
  const topAnchorX = checkTopCoord(input.anchorX, "anchor_x")
  const topAnchorY = checkTopCoord(input.anchorY, "anchor_y")

  let commonClip:
    | { path: string; width: number; height: number }
    | undefined
  if (input.clipMask?.trim()) {
    const clipPath = resolveImageSource(sessionDir, input.clipMask, "clip mask")
    const clipSize = pngSize(readFileSync(clipPath))
    if (!clipSize) throw new Error(`Not a PNG: ${clipPath}`)
    if (clipSize.width !== outputSize.width || clipSize.height !== outputSize.height) {
      throw new Error(
        `Top-level clip mask is ${clipSize.width}x${clipSize.height} but the output canvas is ${outputSize.width}x${outputSize.height}; clip_mask must match the output canvas size.`,
      )
    }
    commonClip = { path: clipPath, width: clipSize.width, height: clipSize.height }
  }

  const resolvedLayers: CompositePlanLayerInput[] = input.layers.map((layer, index) => {
    const label = `layer ${index + 1}`
    if (!layer || typeof layer !== "object") throw new Error(`${label} must be an object.`)
    if (!layer.image?.trim()) throw new Error(`${label} needs an image path.`)
    const imagePath = resolveImageSource(sessionDir, layer.image, "layer image")
    const imageSize = pngSize(readFileSync(imagePath))
    if (!imageSize) throw new Error(`Not a PNG: ${imagePath}`)
    let maskPath: string | undefined
    let maskSize: { width: number; height: number } | undefined
    if (layer.mask?.trim()) {
      maskPath = resolveImageSource(sessionDir, layer.mask, "mask")
      maskSize = pngSize(readFileSync(maskPath))
      if (!maskSize) throw new Error(`Not a PNG: ${maskPath}`)
    }
    let clip: { path: string; width: number; height: number } | undefined = commonClip
    if (layer.clipMask?.trim()) {
      const clipPath = resolveImageSource(sessionDir, layer.clipMask, "clip mask")
      const clipSize = pngSize(readFileSync(clipPath))
      if (!clipSize) throw new Error(`Not a PNG: ${clipPath}`)
      if (clipSize.width !== outputSize.width || clipSize.height !== outputSize.height) {
        throw new Error(
          `${label} clip mask is ${clipSize.width}x${clipSize.height} but the output canvas is ${outputSize.width}x${outputSize.height}; clip_mask must match the output canvas size.`,
        )
      }
      clip = { path: clipPath, width: clipSize.width, height: clipSize.height }
    }
    const layerFit =
      layer.fit && layer.fit !== "none"
        ? String(layer.fit).toLowerCase()
        : defaultFit
    const layerAnchor = layer.anchor ?? defaultAnchor
    const layerAnchorX = layer.anchorX ?? topAnchorX
    const layerAnchorY = layer.anchorY ?? topAnchorY
    return {
      image: imagePath,
      ...(splitLayout ? {} : { box: layer.box }),
      ...(maskPath ? { mask: maskPath } : {}),
      ...(clip ? { clipMask: clip.path } : {}),
      fit: layerFit as CompositeFit,
      anchor: layerAnchor,
      ...(layerAnchorX !== undefined ? { anchorX: layerAnchorX } : {}),
      ...(layerAnchorY !== undefined ? { anchorY: layerAnchorY } : {}),
      ...(layer.flip ? { flip: layer.flip } : {}),
      ...(layer.rotate !== undefined ? { rotate: layer.rotate } : {}),
      feather: layer.feather,
      imageWidth: imageSize.width,
      imageHeight: imageSize.height,
      ...(maskSize ? { maskWidth: maskSize.width, maskHeight: maskSize.height } : {}),
      ...(clip ? { clipMaskWidth: clip.width, clipMaskHeight: clip.height } : {}),
    }
  })
  const plan = compositeGeometry(outputSize.width, outputSize.height, resolvedLayers, {
    split: splitLayout?.direction,
    splitRatio: input.splitRatio,
    blend: input.blend,
    blendCurve: input.blendCurve,
  })
  const baseBox: CropBox = splitLayout
    ? splitLayout.firstBox
    : { x: 0, y: 0, width: outputSize.width, height: outputSize.height }

  const stem = basename(sourcePath).replace(/\.png$/i, "")
  const target = input.path
    ? isAbsolute(input.path)
      ? input.path
      : resolve(sessionDir, input.path)
    : join(dirname(sourcePath), `${stem}-composite.png`)
  const finalPath = extname(target) ? target : `${target}.png`
  const suffixPath = (path: string, suffix: string) => {
    const extension = extname(path)
    return `${path.slice(0, -extension.length)}${suffix}${extension}`
  }
  const preview = input.preview === true
  const previewPath = preview ? suffixPath(finalPath, "-preview") : undefined
  const basePreviewPath = preview ? suffixPath(finalPath, "-preview-base") : undefined
  const layerPreviewPaths = preview
    ? plan.map((_, index) => suffixPath(finalPath, `-preview-layer-${index + 1}`))
    : []
  const outputPath = previewPath ?? finalPath
  const inputs = [
    sourcePath,
    ...plan.flatMap((layer) => [
      layer.image,
      ...(layer.mask ? [layer.mask] : []),
      ...(layer.clipMask ? [layer.clipMask] : []),
    ]),
  ]
  if (inputs.some((path) => resolve(path) === resolve(outputPath))) {
    throw new Error("Composite output would overwrite an input image; pass a different path.")
  }
  await mkdir(dirname(finalPath), { recursive: true })

  const splitFade =
    splitLayout?.blend && splitLayout.blendBand
      ? {
          axis: splitLayout.direction === "vertical" ? "y" : "x",
          length:
            splitLayout.direction === "vertical"
              ? splitLayout.blendBand.height
              : splitLayout.blendBand.width,
          curve: splitLayout.blendCurve ?? "smooth",
        }
      : undefined
  const scriptLayers = plan.map((layer, index) => ({
    image: layer.image,
    ...(layer.mask ? { mask: layer.mask } : {}),
    ...(layer.clipMask ? { clipMask: layer.clipMask } : {}),
    box: layer.box,
    ...(layer.fit ? { fit: layer.fit } : {}),
    ...(layer.anchor ? { anchor: layer.anchor } : {}),
    ...(layer.anchorX !== undefined ? { anchorX: layer.anchorX } : {}),
    ...(layer.anchorY !== undefined ? { anchorY: layer.anchorY } : {}),
    ...(layer.flip ? { flip: layer.flip } : {}),
    ...(layer.rotate !== undefined ? { rotate: layer.rotate } : {}),
    feather: layer.feather,
    ...(splitFade && index === 0 ? { fadeIn: splitFade } : {}),
  }))
  const scriptConfig = {
    canvas: { width: outputSize.width, height: outputSize.height },
    base: {
      box: baseBox,
      fit: defaultFit,
      anchor: defaultAnchor,
      ...(topAnchorX !== undefined ? { anchorX: topAnchorX } : {}),
      ...(topAnchorY !== undefined ? { anchorY: topAnchorY } : {}),
    },
    ...(splitLayout ? { split: splitLayout } : {}),
    ...(preview ? { previews: { base: basePreviewPath, layers: layerPreviewPaths } } : {}),
  }
  let warnings: string[] = []
  let tone: CompositeToneReport | undefined
  try {
    const stdout = execFileSync(
      cfg.python,
      [
        "-c",
        COMPOSITE_SCRIPT,
        sourcePath,
        outputPath,
        JSON.stringify(scriptLayers),
        JSON.stringify(scriptConfig),
      ],
      { encoding: "utf8", timeout: 120_000 },
    )
    try {
      const parsed = JSON.parse(stdout.trim()) as { warnings?: unknown; tone?: unknown }
      if (Array.isArray(parsed.warnings)) warnings = parsed.warnings.map(String)
      if (parsed.tone && typeof parsed.tone === "object") {
        tone = parsed.tone as CompositeToneReport
      }
    } catch {
      // Output is saved; only diagnostics are unavailable.
    }
  } catch (error) {
    throw new Error(`Composite failed (${cfg.python} + PIL): ${(error as Error).message}`)
  }

  if (tone) {
    warnings.push(...compositeToneWarnings(tone, splitLayout?.blend, splitLayout?.blendAuto))
  }
  const outSize = pngSize(readFileSync(outputPath)) ?? outputSize
  const previews: CompositePreview[] = preview
    ? [
        ...(basePreviewPath
          ? [
              {
                role: "base" as const,
                path: basePreviewPath,
                box: baseBox,
                width: sourceSize.width,
                height: sourceSize.height,
              },
            ]
          : []),
        ...plan.map((layer, index) => ({
          role: "layer" as const,
          index: index + 1,
          path: layerPreviewPaths[index],
          box: layer.box,
          width: layer.imageWidth,
          height: layer.imageHeight,
        })),
      ]
    : []
  const sourceMeta = readRenderInfo(sourcePath)
  const outputRequested =
    input.width !== undefined ||
    input.height !== undefined ||
    outSize.width !== sourceSize.width ||
    outSize.height !== sourceSize.height
  if (!preview) {
  const metadata: RenderMetadata = {
    version: 1,
    createdAt: Date.now(),
    file: basename(finalPath),
    prompt: sourceMeta?.prompt ?? "",
    negativePrompt: sourceMeta?.negativePrompt ?? "",
    model: sourceMeta?.model ?? "unknown",
    modelLabel: sourceMeta?.model ?? "Composite",
    seed: sourceMeta?.seed ?? 0,
    width: outSize.width,
    height: outSize.height,
    steps: 0,
    sampler: "composite",
    scheduler: "alpha",
    promptId: "composite",
    durationMs: Date.now() - started,
    kind: "composite",
    composite: {
      from: sourcePath,
      ...(outputRequested ? { width: outSize.width, height: outSize.height } : {}),
      ...(defaultFit !== "stretch" ? { fit: defaultFit } : {}),
      ...(defaultAnchor !== "center" ? { anchor: defaultAnchor } : {}),
      ...(topAnchorX !== undefined ? { anchorX: topAnchorX } : {}),
      ...(topAnchorY !== undefined ? { anchorY: topAnchorY } : {}),
      ...(splitLayout ? { split: splitLayout } : {}),
      ...(splitLayout || defaultFit !== "stretch" || defaultAnchor !== "center"
        ? { baseBox }
        : {}),
      layers: plan.map((layer) => ({
        image: layer.image,
        box: layer.box,
        ...(layer.mask ? { mask: layer.mask } : {}),
        ...(layer.clipMask ? { clipMask: layer.clipMask } : {}),
        ...(layer.fit ? { fit: layer.fit } : {}),
        ...(layer.anchor ? { anchor: layer.anchor } : {}),
        ...(layer.anchorX !== undefined ? { anchorX: layer.anchorX } : {}),
        ...(layer.anchorY !== undefined ? { anchorY: layer.anchorY } : {}),
        ...(layer.flip ? { flip: layer.flip } : {}),
        ...(layer.rotate !== undefined ? { rotate: layer.rotate } : {}),
        feather: layer.feather,
      })),
      ...(tone ? { tone } : {}),
      ...(input.insert ? { insert: input.insert } : {}),
    },
  }
  await writeRenderFiles(finalPath, readFileSync(finalPath), metadata)
  }

  return {
    path: previewPath ?? finalPath,
    from: sourcePath,
    width: outSize.width,
    height: outSize.height,
    sourceWidth: sourceSize.width,
    sourceHeight: sourceSize.height,
    fit: defaultFit,
    anchor: defaultAnchor,
    ...(topAnchorX !== undefined ? { anchorX: topAnchorX } : {}),
    ...(topAnchorY !== undefined ? { anchorY: topAnchorY } : {}),
    ...(splitLayout ? { split: splitLayout } : {}),
    baseBox,
    layers: plan,
    ...(tone ? { tone } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(preview ? { preview: true, plannedPath: finalPath, previews } : {}),
    durationMs: Date.now() - started,
  }
}

function isCompositeFlip(value: unknown): value is CompositeFlip | "none" | undefined {
  return value === undefined || value === "none" || value === "horizontal" || value === "vertical" || value === "both"
}

/**
 * Stage 1 of the subject-tile fallback (#43): compute the verified target mask
 * bounds and a model-safe tile size, then generate standalone subject candidate
 * tiles with the local GPU. Nothing is composited; the base image is untouched.
 */
export async function subjectTile(
  cfg: ComfyConfig,
  sessionDir: string,
  input: SubjectTileInput,
  onProgress?: Progress,
): Promise<SubjectTileResult> {
  const started = Date.now()
  const prompt = input.prompt?.trim()
  if (!prompt) {
    throw new Error(
      'subject tile needs a standalone prompt in prompt (one centered subject, source style/medium words, clean simple background).',
    )
  }
  const plan = subjectTilePlan(cfg, sessionDir, { from: input.from, mask: input.mask })
  const sourceInfo = readRenderInfo(plan.from)
  const sourceModel = sourceInfo?.model
  const modelFromSource =
    sourceModel && MODELS[sourceModel] && !MODELS[sourceModel].inpaint ? sourceModel : undefined
  const resolvedModel =
    input.model?.trim() || modelFromSource || defaultModelForStyle(input.style, sessionDir)
  const route = resolveSubjectInsertRoute(sessionDir, {
    ...(input.direct === true
      ? { preferSubjectTile: true }
      : input.direct === false
        ? { preferSubjectTile: false }
        : {}),
  })
  const count =
    input.count === undefined
      ? 3
      : Math.min(Math.max(Math.round(Number(input.count) || 1), 1), 4)
  const baseStem = basename(plan.from).replace(/\.png$/i, "")
  const slugMaxLength = resolveSlugMaxLength(sessionDir)
  const defaultPath = join(
    dirname(plan.from),
    "subject-tiles",
    `${formatTimestamp(Date.now())}-${sanitizeSlug(baseStem, Math.min(40, slugMaxLength))}-subject`,
  )
  const generated = await generate(
    cfg,
    sessionDir,
    {
      prompt,
      negativePrompt: input.negativePrompt,
      model: resolvedModel,
      width: plan.tileWidth,
      height: plan.tileHeight,
      steps: input.steps,
      seed: input.seed,
      count,
      style: input.style,
      ...(input.path?.trim() ? { path: input.path } : { path: defaultPath }),
      autoStart: input.autoStart === false ? false : true,
      subjectTile: {
        mode: route.mode,
        modeSource: route.source,
        ...(route.file ? { modeFile: route.file } : {}),
      },
      signal: input.signal,
    },
    onProgress,
  )
  const warnings = [
    ...(plan.warnings ?? []),
    ...(route.error ? [route.error] : []),
    ...Array.from(new Set(generated.flatMap((tile) => tile.warnings ?? []))),
  ]
  return {
    ...plan,
    ...(warnings.length ? { warnings } : {}),
    prompt,
    resolvedModel,
    mode: route.mode,
    modeSource: route.source,
    ...(route.file ? { modeFile: route.file } : {}),
    tiles: generated.map((tile) => ({
      path: tile.path,
      seed: tile.seed,
      model: tile.model,
      width: tile.width,
      height: tile.height,
      steps: tile.steps,
    })),
    durationMs: Date.now() - started,
  }
}

/**
 * Stage 2 of the subject-tile fallback (#43): segment the subject on the chosen
 * standalone tile (or validate a supplied subject mask), refuse background-like
 * masks over 85% coverage, and composite only the masked subject into the target
 * mask bounds on the original base image. Records insert provenance metadata.
 */
export async function insertSubject(
  cfg: ComfyConfig,
  sessionDir: string,
  input: InsertSubjectInput,
  onProgress?: Progress,
): Promise<InsertSubjectResult> {
  const started = Date.now()
  if (!input.from?.trim()) throw new Error("insert subject needs the original base image in from.")
  const basePath = resolveImageSource(sessionDir, input.from, "composite base")
  const baseInfo = readRenderInfo(basePath)
  if (baseInfo?.kind === "composite") {
    throw new Error(
      `${basePath} is already a composite; pass the original base image and the chosen tile so earlier layers are not flattened or stacked. Use comfy_composite directly for deliberate layered edits.`,
    )
  }
  const subject = input.subject?.trim()
  if (!subject) {
    throw new Error('subject is required (short label for SAM3 on the tile, e.g. "manta ray").')
  }
  if (!input.tile?.trim()) throw new Error("tile is required (the chosen standalone subject tile).")
  if (!isCompositeFlip(input.flip)) {
    throw new Error("flip must be none, horizontal, vertical or both.")
  }
  const tilePath = resolveImageSource(sessionDir, input.tile, "subject tile")
  const tileInfo = readRenderInfo(tilePath)
  const insertRoute = resolveSubjectInsertRoute(sessionDir)
  const tileRouteMode = tileInfo?.subjectTile?.mode
  const directSubjectTile =
    input.direct === true ||
    tileRouteMode === "direct" ||
    (tileRouteMode === undefined && insertRoute.mode === "direct")
  const plan = subjectTilePlan(cfg, sessionDir, { from: input.from, mask: input.mask })

  let subjectMaskPath: string
  let subjectMaskOverlay: string | undefined
  let subjectPixels: number
  let maskWidth: number
  let maskHeight: number

  if (input.subjectMask?.trim()) {
    subjectMaskPath = resolveImageSource(sessionDir, input.subjectMask, "subject mask")
    const stats = maskStats(cfg, subjectMaskPath)
    const tileSize = pngSize(readFileSync(tilePath))
    if (
      !tileSize ||
      stats.width !== tileSize.width ||
      stats.height !== tileSize.height
    ) {
      throw new Error(
        `Subject mask is ${stats.width}x${stats.height} but the tile is ${tileSize?.width ?? "?"}x${tileSize?.height ?? "?"}; it must match the tile image size.`,
      )
    }
    maskWidth = stats.width
    maskHeight = stats.height
    subjectPixels = stats.maskPixels
    const overlayCandidate = subjectMaskPath.replace(/\.png$/i, "-overlay.png")
    if (existsSync(overlayCandidate)) subjectMaskOverlay = overlayCandidate
  } else {
    const tileStem = basename(tilePath).replace(/\.png$/i, "")
    subjectMaskPath = join(dirname(tilePath), `${tileStem}_subject-mask.png`)
    const seg = await segment(
      cfg,
      sessionDir,
      {
        from: tilePath,
        prompt: subject,
        ...(input.engine ? { engine: input.engine } : {}),
        threshold: input.threshold,
        refineIterations: input.refineIterations,
        path: subjectMaskPath,
        overlay: true,
        autoStart: input.autoStart === false ? false : true,
        signal: input.signal,
      },
      onProgress,
    )
    const selected = seg.masks[0]
    if (!selected || selected.maskPixels === 0) {
      throw new Error(
        `Subject segmentation produced an empty mask for "${subject}" on ${tilePath}. Check the tile/prompt with comfy_segment manually.`,
      )
    }
    subjectMaskPath = selected.path
    subjectMaskOverlay = selected.overlay
    subjectPixels = selected.maskPixels
    maskWidth = selected.width
    maskHeight = selected.height
  }

  if (subjectPixels === 0) {
    throw new Error(
      `Subject mask is empty for "${subject}" on ${tilePath} (${subjectMaskPath}). Re-run comfy_segment with a clearer prompt/bbox/positive point.`,
    )
  }
  const percent = (subjectPixels / Math.max(1, maskWidth * maskHeight)) * 100
  if (percent > 85) {
    throw new Error(
      `Subject mask covers ${percent.toFixed(1)}% of the tile (${subjectMaskPath}) — likely background/full-canvas, refusing to composite. Re-run comfy_segment on the tile with a clearer prompt/bbox/points and verify the mask covers only the subject, then retry comfy_insert_subject with subject_mask set to the refined mask (or use comfy_composite manually). Do NOT invert the mask or hand-draw polygons.`,
    )
  }

  await onProgress?.("Compositing subject tile into the target mask bounds")
  const subjectSlug = sanitizeSlug(subject, Math.min(30, resolveSlugMaxLength(sessionDir)))
  const defaultTarget = uniqueDefaultPath(
    join(dirname(basePath), `${basename(basePath).replace(/\.png$/i, "")}-insert-${subjectSlug}.png`),
  )
  const result = await composite(cfg, sessionDir, {
    from: input.from,
    layers: [
      {
        image: tilePath,
        mask: subjectMaskPath,
        box: plan.bounds,
        ...(input.flip && input.flip !== "none" ? { flip: input.flip } : {}),
        ...(input.rotate !== undefined ? { rotate: input.rotate } : {}),
        feather: input.feather ?? 2,
      },
    ],
    insert: {
      subject,
      ...(directSubjectTile ? { directSubjectTile: true } : {}),
      bounds: plan.bounds,
      baseMask: plan.mask,
      subjectMask: subjectMaskPath,
      ...(subjectMaskOverlay ? { subjectMaskOverlay } : {}),
      subjectPixels,
      ...(tileInfo?.prompt ? { tilePrompt: tileInfo.prompt } : {}),
      ...(tileInfo?.model ? { tileModel: tileInfo.model } : {}),
      ...(tileInfo?.seed !== undefined ? { tileSeed: tileInfo.seed } : {}),
    },
    path: input.path?.trim() ? input.path : defaultTarget,
  })
  const warnings = [...(plan.warnings ?? []), ...(result.warnings ?? [])]
  return {
    ...result,
    ...(warnings.length ? { warnings } : {}),
    subject,
    subjectMask: subjectMaskPath,
    ...(subjectMaskOverlay ? { subjectMaskOverlay } : {}),
    subjectPixels,
    subjectMaskPercent: Math.round(percent * 10) / 10,
    targetBox: plan.bounds,
    baseMask: plan.mask,
    tile: tilePath,
    ...(tileInfo?.prompt ? { tilePrompt: tileInfo.prompt } : {}),
    ...(tileInfo?.model ? { tileModel: tileInfo.model } : {}),
    ...(tileInfo?.seed !== undefined ? { tileSeed: tileInfo.seed } : {}),
    ...(directSubjectTile ? { directSubjectTile: true } : {}),
  }
}

/**
 * Resample an existing render with a local upscale model. Composition is
 * preserved because the prompt never runs again: this is not a re-generation.
 */export async function upscale(
  cfg: ComfyConfig,
  sessionDir: string,
  input: UpscaleInput,
  onProgress?: Progress,
): Promise<UpscaleResult> {
  const started = Date.now()
  const sourcePath = resolveUpscaleSource(sessionDir, input.from)
  if (readRenderInfo(sourcePath)?.kind === "pixelate") {
    throw new Error(
      "That file is pixel art; comfy_upscale would smooth it. Use comfy_pixelate with a larger scale instead.",
    )
  }
  const sourceBytes = readFileSync(sourcePath)
  const sourceSize = pngSize(sourceBytes)!
  const requestedScale = input.scale === 2 ? 2 : 4
  const modelName = pickUpscaler(cfg, input.model, requestedScale)

  await ensureServer(cfg, input.autoStart, onProgress)
  const uploaded = await uploadImage(cfg, sourcePath)
  const loadedName = uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name

  await onProgress?.(
    `Upscaling ${sourceSize.width}x${sourceSize.height} with ${modelName}`,
  )
  const { promptId, entry } = await submitAndWait(
    cfg,
    buildUpscaleGraph(loadedName, modelName),
    started,
    onProgress,
  )

  const image = firstImage(entry)
  if (!image) throw new Error("ComfyUI finished but returned no image.")
  const bytes = await downloadImage(cfg, image)
  // The upload was only a transport for this pass; the graph has finished.
  await unlink(uploaded.inputPath).catch(() => {})
  const outSize = pngSize(bytes) ?? {
    width: sourceSize.width * requestedScale,
    height: sourceSize.height * requestedScale,
  }
  const factor = Math.max(1, Math.round(outSize.width / sourceSize.width))
  const tiled = upscaleIsTiled(sourceSize.width, sourceSize.height)

  const baseName = basename(sourcePath).replace(/\.png$/i, "")
  const target = input.path
    ? isAbsolute(input.path)
      ? input.path
      : resolve(sessionDir, input.path)
    : join(dirname(sourcePath), `${baseName}-${factor}x.png`)
  const finalPath = extname(target) ? target : `${target}.png`
  await mkdir(join(finalPath, ".."), { recursive: true })

  const sourceMeta = readRenderInfo(sourcePath)
  const metadata: RenderMetadata = {
    version: 1,
    createdAt: Date.now(),
    file: basename(finalPath),
    prompt: sourceMeta?.prompt ?? "",
    negativePrompt: sourceMeta?.negativePrompt ?? "",
    model: sourceMeta?.model ?? "unknown",
    modelLabel: sourceMeta?.model ?? "Upscaled",
    seed: sourceMeta?.seed ?? 0,
    width: outSize.width,
    height: outSize.height,
    steps: 0,
    sampler: "upscale",
    scheduler: modelName,
    promptId,
    durationMs: Date.now() - started,
    kind: "upscale",
    upscale: { model: modelName, from: sourcePath, factor, ...(tiled ? { tiled: true } : {}) },
  }
  await writeRenderFiles(finalPath, bytes, metadata)
  await removeComfyDuplicate(cfg, image)

  return {
    path: finalPath,
    from: sourcePath,
    upscaleModel: modelName,
    sourceWidth: sourceSize.width,
    sourceHeight: sourceSize.height,
    width: outSize.width,
    height: outSize.height,
    factor,
    tiled,
    durationMs: Date.now() - started,
  }
}

export async function generate(
  cfg: ComfyConfig,
  sessionDir: string,
  input: GenerateInput,
  onProgress?: Progress,
): Promise<GenerateResult[]> {
  const replay = input.replayFrom ? resolveReplaySource(sessionDir, input.replayFrom) : undefined
  const requested = mergeReplayInput(input, replay)
  const model = requested.model ?? defaultModelForStyle(input.style, sessionDir)
  const spec = MODELS[model]
  if (!spec) throw new Error(`Unknown model "${model}". Available: ${Object.keys(MODELS).join(", ")}`)
  if (spec.inpaint) {
    throw new Error(
      `Model "${model}" is an inpainting checkpoint for masked comfy_edit calls; use model "sdxl" for comfy_generate.`,
    )
  }

  const requestedReferences = input.references?.length ? input.references : (replay?.reference ?? [])
  if (requestedReferences.length > 4) {
    throw new Error("At most four reference images are supported.")
  }
  if (requestedReferences.length > 0 && model !== "flux3" && model !== "flux2") {
    throw new Error(
      "Reference conditioning is wired for flux2/flux3 only. Use model: \"flux3\" or \"flux2\" for comfy_reference.",
    )
  }
  const referencePaths = requestedReferences.map((path) =>
    resolveImageSource(sessionDir, path, "reference"),
  )

  let prompt = requested.prompt
  if (!prompt?.trim()) {
    throw new Error("A non-empty prompt is required (or replay_from a render that recorded one).")
  }
  let enhanced = false
  if (input.enhancePrompt && input.prompt?.trim() && !replay) {
    await ensureServer(cfg, input.autoStart, onProgress)
    prompt = await enhancePrompt(cfg, prompt, input.signal)
    enhanced = true
  }
  let negativePrompt = requested.negativePrompt ?? ""
  let style: string | undefined
  if (input.style) {
    if (!input.prompt?.trim()) {
      throw new Error(
        "style applies to a prompt, and replay_from already restores the recorded one. Pass prompt to restyle the replay.",
      )
    }
    const styled = applyStyle(
      input.style,
      model,
      prompt,
      negativePrompt,
      resolveStyles(sessionDir).styles,
    )
    prompt = styled.prompt
    negativePrompt = styled.negativePrompt
    style = styled.style
  }
  let negativePreset: string | undefined
  if (input.negativePreset) {
    negativePrompt = applyNegativePreset(input.negativePreset, model, negativePrompt)
    negativePreset = input.negativePreset
  }

  const stylePack = input.style ? resolveStylePack(sessionDir, input.style) : undefined
  const requestedLoras: LoraSpec[] = input.loras?.length ? input.loras : (replay?.lora ?? [])
  const resolvedLoras = resolveLoras(cfg, [
    ...(stylePack
      ? [
          {
            name: stylePack.lora,
            strength: stylePack.strength,
            strengthClip: stylePack.strengthClip,
          },
        ]
      : []),
    ...requestedLoras,
  ])
  let controlSpec: { path: string; model: string; strength: number } | undefined
  const controlSource = input.controlImage ?? replay?.control?.image
  if (controlSource) {
    if (model !== "sdxl") {
      throw new Error("ControlNet is wired for sdxl only in this build.")
    }
    const path = resolveImageSource(sessionDir, controlSource, "control image")
    const controlModel = pickControlnet(cfg, input.controlModel ?? replay?.control?.model)
    const strength = Math.min(
      2,
      Math.max(0, Number(input.controlStrength ?? replay?.control?.strength ?? 1)),
    )
    controlSpec = { path, model: controlModel, strength }
  }

  const warnings = input.style
    ? styleWarnings(input.style, model, referencePaths.length > 0, prompt)
    : []

  const started = Date.now()
  const aspectOnly = input.aspect && input.width === undefined && input.height === undefined
  const { width, height } = resolveSize(
    aspectOnly
      ? { aspect: input.aspect }
      : { aspect: input.aspect, width: requested.width, height: requested.height },
    spec.snap,
    spec.maxSide,
  )
  const steps = Math.min(Math.max(Math.round(requested.steps ?? spec.steps), 1), 60)
  const count = Math.min(Math.max(Math.round(Number(input.count) || 1), 1), 4)

  let seed: number
  let seedFrom: string | undefined
  if (Number.isFinite(input.seed)) {
    seed = Math.trunc(input.seed as number)
  } else if (input.seedFrom) {
    const reused = resolveSeedFrom(sessionDir, input.seedFrom)
    seed = reused.seed
    seedFrom = reused.file
  } else if (replay?.seed !== undefined) {
    seed = replay.seed
  } else {
    seed = Math.floor(Math.random() * 2 ** 32)
  }

  const slugMaxLength = resolveSlugMaxLength(sessionDir)
  const baseSlug = input.slug?.trim()
    ? sanitizeSlug(input.slug, slugMaxLength)
    : replay?.slug && !input.prompt?.trim()
      ? sanitizeSlug(replay.slug, slugMaxLength)
      : slugifyPrompt(requested.prompt ?? prompt, slugMaxLength)

  const outputConfig = resolveOutputConfig(sessionDir)
  const requestedPath = input.path
    ? isAbsolute(input.path)
      ? input.path
      : resolve(sessionDir, input.path)
    : undefined
  if (!requestedPath) ensureOutputDir(outputConfig.dir)
  const stopWatching = watchInterrupt(cfg, input.signal)

  await ensureServer(cfg, input.autoStart, onProgress)
  await refreshModelCatalog(cfg)

  const referenceUploads: Awaited<ReturnType<typeof uploadImage>>[] = []
  for (const path of referencePaths) {
    referenceUploads.push(await uploadImage(cfg, path))
  }
  const referenceNames = referenceUploads.map((upload) =>
    upload.subfolder ? `${upload.subfolder}/${upload.name}` : upload.name,
  )
  const controlUpload = controlSpec ? await uploadImage(cfg, controlSpec.path) : undefined
  const controlName = controlUpload
    ? controlUpload.subfolder
      ? `${controlUpload.subfolder}/${controlUpload.name}`
      : controlUpload.name
    : undefined

  const graph = buildGraph(
    cfg,
    model,
    {
      prompt,
      negativePrompt,
      width,
      height,
      steps,
      seed,
      ...(referenceNames.length ? { references: referenceNames } : {}),
      ...(resolvedLoras.length ? { loras: resolvedLoras } : {}),
      ...(controlName && controlSpec
        ? {
            control: {
              image: controlName,
              model: controlSpec.model,
              strength: controlSpec.strength,
            },
          }
        : {}),
      modelFile: input.modelFile,
      sampler: input.sampler,
      scheduler: input.scheduler,
      cfg: input.cfg,
      shift: input.shift,
    },
    count,
  )

  const batchNote = count > 1 ? ` x${count}` : ""
  await onProgress?.(
    `Queued ${spec.label}: ${width}x${height}, ${steps} steps${batchNote}${referenceNames.length ? `, ${referenceNames.length} reference(s)` : ""}`,
  )
  const { promptId, entry } = await submitAndWait(cfg, graph, started, onProgress, input.signal)

  const images = allImages(entry)
  if (images.length === 0) throw new Error("ComfyUI finished but returned no image.")
  const total = images.length
  const ext = extname(images[0].filename) || ".png"
  const stamp = Date.now()
  const defaultDir = outputConfig.dir

  const results: GenerateResult[] = []
  for (let index = 0; index < total; index++) {
    const image = images[index]
    const bytes = await downloadImage(cfg, image)
    const finalPath = outputPathFor(requestedPath, defaultDir, baseSlug, ext, index, total, stamp)
    await mkdir(join(finalPath, ".."), { recursive: true })

    const metadata: RenderMetadata = {
      version: 1,
      createdAt: Date.now(),
      file: basename(finalPath),
      prompt,
      negativePrompt,
      model,
      modelLabel: spec.label,
      ...(input.modelFile ? { modelFile: input.modelFile } : {}),
      slug: baseSlug,
      basePrompt: requested.prompt !== prompt ? requested.prompt : undefined,
      enhanced: enhanced || undefined,
      warnings: warnings.length ? warnings : undefined,
      aspect: input.aspect,
      style,
      negativePreset,
      reference: referencePaths.length ? referencePaths : undefined,
      lora: resolvedLoras.length ? resolvedLoras : undefined,
      control: controlSpec
        ? { image: controlSpec.path, model: controlSpec.model, strength: controlSpec.strength }
        : undefined,
      frameSet: input.frameSet,
      frameLabel: input.frameLabel,
      ...(input.subjectTile ? { subjectTile: input.subjectTile } : {}),
      batchIndex: total > 1 ? index + 1 : undefined,
      batchCount: total > 1 ? total : undefined,
      seed,
      width,
      height,
      steps,
      sampler: input.sampler ?? spec.sampler,
      scheduler: input.scheduler ?? spec.scheduler,
      cfg: input.cfg ?? spec.cfg,
      shift: input.shift ?? spec.shift,
      promptId,
      durationMs: Date.now() - started,
    }
    await writeRenderFiles(finalPath, bytes, metadata)
    await removeComfyDuplicate(cfg, image)

    results.push({
      path: finalPath,
      model: spec.label,
      promptId,
      seed,
      width,
      height,
      steps,
      durationMs: Date.now() - started,
      ...(enhanced ? { enhanced: true } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(seedFrom ? { seedFrom } : {}),
      ...(style ? { style } : {}),
      ...(negativePreset ? { negativePreset } : {}),
      ...(input.aspect ? { aspect: input.aspect } : {}),
      ...(total > 1 ? { batchIndex: index + 1, batchCount: total } : {}),
      ...(referencePaths.length ? { references: referencePaths } : {}),
      ...(resolvedLoras.length ? { loras: resolvedLoras } : {}),
      ...(controlSpec
        ? {
            control: {
              image: controlSpec.path,
              model: controlSpec.model,
              strength: controlSpec.strength,
            },
          }
        : {}),
      ...(input.frameSet ? { frameSet: input.frameSet } : {}),
      ...(input.frameLabel ? { frameLabel: input.frameLabel } : {}),
      ...(replay ? { replayFrom: replay.path } : {}),
      ...(replay && (replay.width !== width || replay.height !== height)
        ? { replayResized: true }
        : {}),
    })
  }

  for (const upload of referenceUploads) {
    await unlink(upload.inputPath).catch(() => {})
  }
  if (controlUpload) await unlink(controlUpload.inputPath).catch(() => {})
  stopWatching()

  return results
}

/** Best-effort removal of ComfyUI's own copy, so a render is not stored twice. */
async function removeComfyDuplicate(cfg: ComfyConfig, image: SavedImage): Promise<void> {
  if (cfg.keepOutput || !image.filename.startsWith("opencode")) return
  const path = join(cfg.home, "output", image.subfolder ?? "", image.filename)
  await unlink(path).catch(() => {})
}

export function describeConfig(cfg: ComfyConfig, sessionDir?: string) {
  const output = resolveOutputConfig(sessionDir ?? process.cwd())
  const slugConfig = resolveSlugConfig(sessionDir ?? process.cwd())
  const subjectTileConfig = resolveSubjectTileMode(sessionDir ?? process.cwd())
  const outputDir = output.dir
  let renderCount = 0
  try {
    renderCount = readdirSync(outputDir).filter((name) => /\.png$/i.test(name)).length
  } catch {
    renderCount = 0
  }

  const catalog = getModelCatalog(cfg)
  return {
    home: cfg.home,
    homeExists: existsSync(join(cfg.home, "main.py")),
    python: cfg.python,
    pythonExists: existsSync(cfg.python),
    configSource: cfg.source,
    configFile: configFilePath(),
    ...(cfg.configError ? { configError: cfg.configError } : {}),
    baseUrl: cfg.baseUrl,
    outputDir,
    slugMaxLength: slugConfig.maxLength,
    slugMaxLengthSource: slugConfig.source,
    ...(slugConfig.file ? { slugConfigFile: slugConfig.file } : {}),
    ...(slugConfig.error ? { slugConfigError: slugConfig.error } : {}),
    subjectTileMode: subjectTileConfig.mode,
    subjectTileModeSource: subjectTileConfig.source,
    ...(subjectTileConfig.file ? { subjectTileModeFile: subjectTileConfig.file } : {}),
    ...(subjectTileConfig.error ? { subjectTileModeError: subjectTileConfig.error } : {}),
    outputSource: output.source,
    outputConfigured: output.source !== "default",
    outputDirExists: existsSync(outputDir),
    ...(output.file ? { outputConfigFile: output.file } : {}),
    ...(output.error ? { outputError: output.error } : {}),
    renderCount,
    models: Object.entries(MODELS).map(([id, spec]) => ({
      id,
      label: spec.label,
      ...(spec.inpaint ? { inpaint: true } : {}),
      files: listModelFiles(cfg, spec.unetDir, spec.unetPattern),
      defaults: { steps: spec.steps, sampler: spec.sampler, scheduler: spec.scheduler },
    })),
    modelDiscovery: {
      source: catalog?.source ?? "filesystem",
      ...(catalog ? { fetchedAt: catalog.fetchedAt } : {}),
      loaders: {
        diffusion_models: listAllModelFiles(cfg, "diffusion_models"),
        checkpoints: listAllModelFiles(cfg, "checkpoints"),
        text_encoders: listAllModelFiles(cfg, "text_encoders"),
        vae: listAllModelFiles(cfg, "vae"),
      },
    },
    upscalers: listUpscalers(cfg),
    loras: listLoras(cfg),
    controlnets: listControlnets(cfg),
    promptUpsamplers: listPromptUpsamplers(cfg),
    idle: describeIdleState(cfg),
    stylePacks: describeStylePacks(sessionDir ?? process.cwd()),
    ...(() => {
      const catalog = resolveStyles(sessionDir ?? process.cwd())
      return {
        styles: Object.entries(catalog.styles).map(([id, style]) => ({
          id,
          label: style.label,
          description: style.description,
          defaultModel: catalog.defaultModels[id] ?? null,
          source: catalog.sources[id] ?? "builtin",
        })),
        styleConfigErrors: catalog.errors,
      }
    })(),
    negativePresets: Object.entries(NEGATIVE_PRESETS).map(([id, preset]) => ({
      id,
      label: preset.label,
      description: preset.description,
    })),
    aspects: Object.entries(ASPECTS).map(([id, aspect]) => ({
      id,
      label: aspect.label,
      width: aspect.width,
      height: aspect.height,
    })),
    keepComfyOutput: cfg.keepOutput,
  }
}

export { MODELS }
