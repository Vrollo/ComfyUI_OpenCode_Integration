---
name: ComfyUI Local Images
description: Generate images locally on this machine's GPU with ComfyUI via comfy_generate, upscale drafts to production resolution, pick models and sizes, locate saved art, and review the plugin roadmap and recommended next models.
---

# ComfyUI Local Images

Local, free, offline image generation through the `comfy-local` OpenCode plugin.

## When to use

Prefer `comfy_generate` when the user wants image drafts, variations, private
renders, or anything where per-image cost matters. Use the hosted
`generate_image` only when its quality is explicitly required or the user asks
for it — and never inside the `image-designer` agent, where `generate_image` is
denied because the local model otherwise calls the hosted OpenCode API /
`muse-image-2.0` instead of the local GPU. Local models are roughly a tier
below the best hosted ones but cost nothing after setup.

## Tools

| Tool | Purpose |
| --- | --- |
| `comfy_generate` | Text-to-image with styles, LoRAs, ControlNet and batches; returns the saved PNG path(s). |
| `comfy_edit` | img2img edit of an existing render, optionally masked, with optional SDXL ControlNet guide or dedicated `sdxl-inpaint` checkpoint; keeps size/prompt/seed. In opt-in direct subject-tile mode (`prefer_subject_tile: true` or project `subjectTileMode: "direct"`) a masked subject edit is refused before any model run and points to `comfy_subject_tile`. |
| `comfy_remove` | Prompt-free object removal: pass `target: "beach ball"` to auto-segment with SAM3.1 and remove in one call, or pass a verified mask; 3 candidate fills by default. Optional `model: "flux3"`. |
| `comfy_reference` | Generate on FLUX3/FLUX2 from 1–4 references; optional multi-view sheet. |
| `comfy_upscale` | Resample an existing render (2x/4x ESRGAN); same image, more pixels. |
| `comfy_pixelate` | True pixel art: logical grid + palette + nearest-neighbour; no model load. |
| `comfy_posterize` | Full-resolution colour bands: levels/palette + optional dither/edges; no model load. |
| `comfy_crop` | Local crop/scale for poster/flyer framing: box or aspect+anchor, optional output size. |
| `comfy_composite` | Local PIL layer compositor: placed boxes, optional final `width`/`height`, `fit` (`stretch`/`cover`/`contain`) + `anchor`, subject masks, canvas-sized destination `clip_mask`, `flip`/`rotate`/feather, two-image `split` (`vertical`/`horizontal`) helper, and soft seam `blend` crossfade; no model load. |
| `comfy_subject_tile` | Subject-tile stage 1 (fallback or opt-in direct): compute target mask bounds + model-safe tile size, generate standalone subject candidates (default 3) with inline previews; `direct: true` records the opt-in route; no compositing. |
| `comfy_insert_subject` | Subject-tile fallback stage 2: auto-segment the chosen tile's subject (or validate supplied `subject_mask`), refuse >85% coverage, then composite only the masked subject into the target box with `composite.insert` metadata. |
| `comfy_mask` | Local PIL **coordinate** mask drawer (does NOT detect objects): boxes/ellipses/polygons, add/subtract, base, union, invert/grow/feather, plus labeled coordinate-grid preview (`grid: true`); only for exact known pixel coords/refinement. |
| `comfy_segment` | **Preferred for text-described objects**: native SAM3.1 auto-segments from text/bbox/point prompts → mask PNG + overlay; optional `engine: "grounding-sam2"` fallback (GroundingDINO text→boxes + SAM2 masks via transformers in ComfyUI venv). |
| `comfy_list` | Recent renders with prompt, seed, model and size; optional `query` filters filename/prompt/model/seed across output dir and `art/comfy`. |
| `comfy_metadata` | Read a render's metadata (prompt/seed/model/size/kind/sidecar) from a PNG, `.png.json`, bare filename, or `"last"`. |
| `comfy_show` | Show an existing local image inline in chat (`file`: path, bare filename, or `"last"`); no browser tab, no model/server. |
| `comfy_status` | Server state, queue depth, idle timer, models + `modelDiscovery` loader files from `/object_info`, resolved output dir. |
| `comfy_start_server` | Boot ComfyUI and wait until ready without generating a test image or loading a model; use this when asked to start the server. |
| `comfy_stop_server` | Stop ComfyUI to free VRAM; the next render restarts it. Idle auto-stop defaults to 15 min. |

## Hard rule — use the plugin tools only (local-model guardrail)

- **Never call ComfyUI's raw HTTP API yourself.** Do not use `curl`, Python
  `requests`/`urllib`, or `fetch` against the local ComfyUI port, do not write
  ComfyUI workflow JSON, do not search for model files manually, and do not
  launch ComfyUI. The `comfy_*` plugin tools start/stop the server, build valid
  graphs, manage uploads/model routing and save metadata.
- In Code Mode call tools as JavaScript, e.g.
  `await tools.comfy_generate({ prompt: "...", model: "flux3", width: 1920, height: 384 })`.
  If you need a tool shape, use `search({ query: "comfy_generate" })` (or
  `comfy_status`), then call the documented tool.
- **If a `comfy_*` call errors, don't pivot to curl/Python/raw workflows.**
  Re-read the tool signature with `search`, call `comfy_status`, or report the
  exact tool error. The plugin registers hooks that block shell/Code Mode
  commands targeting the ComfyUI API and injects this rule into each request.
- **Propose then confirm:** before running `comfy_generate` or `comfy_composite` on a new request, show the exact complete tool call with all arguments in a code block and wait for the user's explicit confirmation; never auto-chain `comfy_composite` after generation. Runtime guards enforce this: "show me the exact ... call" turns are show-only and block image tools; "Then call ... preview: true" turns block everything except `comfy_composite(..., preview: true)`; and one user message permits one requested image step by default (a second generate/composite is rejected with a stop-and-ask error). For compositing/split/blend tuning, call `comfy_composite({ ..., preview: true })` first — it returns a `-preview.png` composite preview plus `-preview-base.png` / `-preview-layer-N.png` visibility overlays on the full source images (unchanged = visible, amber = blend/fade zone, red = cropped/hidden) without writing the final path — then wait before the final call. A short reply to a proposed call — "yes", "go", "run it", "preview it", "confirm for preview" — is explicit approval: execute that exact call ("preview it" -> same call with `preview: true`) and never reply with only the same code block again. With `preview: true`, keep `path` as the intended final filename; preview suffixes are added automatically.
- **Showing an image:** when the user asks to show/view/display an image, locate
  it (`comfy_list({ query })` or glob if outside the session output dir) and
  call `comfy_show({ file: "<path or filename>" })`; it returns the image inline
  in chat. Do not say you can't display images, open a browser tab, or only
  print the path.
- **Grid requests:** when the user asks for "the grid", a coordinate grid, a
  composition grid/guide, or "show me a grid, I want to add masks", call
  `comfy_mask({ from: "<image path or bare filename>", grid: true, grid_spacing: 100 })`
  (use the requested spacing when given, e.g. `320`). Never call `comfy_show`
  for a grid request, never ask a clarifying question instead, and never say
  there is no grid tool — it returns the labeled coordinate grid preview
  inline.
- **Starting the server:** call `comfy_start_server` — never `comfy_generate`
  with a throwaway test prompt just to boot ComfyUI.
- **Localized edits to an existing image:** when the user asks to add, remove,
  move, recolor or replace only part of an image — or says "keep the top/rest as
  is" — never call `comfy_generate` or `comfy_reference` (including passing
  `images`/`resolution`, which `comfy_generate` does not accept). **"Add a
  manta in the masked area" means `comfy_edit` on the original image with
  `mask: "<mask path>"`, a new positive prompt with the source's concrete style
  words, explicit `model: "flux3"` (or `"sdxl-inpaint"`), `strength: 0.9`,
  `steps: 30`, and one `seed`.** `comfy_generate` has no mask and re-renders the
  entire image, so it can never add/replace content inside a masked region. Use
  `comfy_remove` for prompt-free removal; describe only the masked replacement
  content and refine the mask if the result drifts. Do not silently generate a
  new whole image or invent a new seed/prompt for the entire scene.
- **Subject-tile fallback (no repeated masked edits):** a masked `comfy_edit`
  for adding/replacing a subject gets ONE attempt only. If it shows no clear
  recognizable subject — plain water/paper/background, empty texture, only a
  thin line, or a blob/artifact — OR the user corrects/rejects the result in ANY
  way (too large/small, spills outside the mask, floating in the air, wrong
  position/placement/style/object, doesn't fit, missing, or any other
  dissatisfaction), that is a FAILED masked edit. STOP immediately: do NOT retry
  `comfy_edit` with another prompt/strength/model/seed, and do NOT call
  `comfy_remove` to clean it up/undo it. Do not "try a different approach
  first". The plugin injects a correction lock and blocks `comfy_edit` and
  `comfy_remove` for that request; treat the block as the instruction to switch
  tools. Switch directly to the subject-tile fallback:
  1. Call `comfy_subject_tile({ from: base, mask: verifiedMask, prompt: "<one
     centered subject + source style/medium words + simple background>",
     count: 3 })`. It computes the target box from the verified mask bounds and
     generates 3 standalone tile candidates at a model-safe size matching the
     mask aspect (min side 256, multiples of 16) without modifying the base.
  2. All 3 previews are already returned inline by the tool — do NOT call
     `comfy_show` for each candidate. Summarize them and STOP; never regenerate
     tiles unprompted. Wait for the user to choose a tile/seed (or request
     another seed) AND explicitly confirm insertion before any
     segmentation/compositing.
  3. After the user chooses AND explicitly confirms insertion, call
     `comfy_insert_subject({ from: base, tile: chosenPath, subject: "<short
     label>" })` to auto-segment the subject on the tile with `comfy_segment` (SAM3.1; pass `engine: "grounding-sam2"` if
     needed), validate coverage, and composite only the masked subject into the
     target box with feather 2 plus `composite.insert` metadata. Manual path:
     `comfy_segment({ from: tile, prompt: "<subject>" })`, inspect the reported
     white-pixel percentage/overlay, then `comfy_composite({ from: base, layers:
     [{ image: tile, mask: subjectMask, box: targetBox, feather: 2 }] })` (or
     pass the refined mask as `subject_mask` to `comfy_insert_subject`).

  A valid subject mask should isolate the subject, not cover the whole
  tile/background gradients. If the mask covers more than ~85% of the tile (or
  includes background), do NOT invert it and do NOT hand-draw polygons — re-run
  `comfy_segment` with a clearer prompt and/or bbox/positive point, or refine
  only with `comfy_mask` base subtract. `comfy_composite` also warns when a
  layer mask covers >90% of the layer image. `comfy_composite` scales
  tile+mask into the box — never crop the tile or composite its white
  background. Use `flip: "horizontal"` to fix facing direction instead of
  regenerating; moving/resizing is a `box` change; to tweak an earlier composite
  read `comfy_metadata` (`composite.from`/`layers`) and re-run from the original
  base + chosen tile/mask with new `box`/`flip`/`rotate` — never composite over
  the flattened result.
- **Opt-in direct subject-tile mode (#44):** when the user asks to skip the
  masked `comfy_edit` attempt, or project config `subjectTileMode` is
  `"direct"` (or `COMFYUI_SUBJECT_TILE_MODE=direct`), do not call `comfy_edit`
  for subject addition/replacement. With a verified target mask, call
  `comfy_subject_tile({ from: base, mask: verifiedMask, prompt: "<one centered
  subject + source style/medium words + simple background>", count: 3, direct:
  true })` directly, present the 3 inline previews, and STOP; wait for the
  user's tile choice AND explicit confirmation before `comfy_insert_subject` — never bypass the >85% subject
  mask refusal or auto-insert. Under direct config a masked `comfy_edit` is
  refused before any upload/model run with `DIRECT_SUBJECT_TILE` and the exact
  `comfy_subject_tile` call to make; this block is an instruction to switch
  tools, not an error to retry with another prompt/strength/model/seed. Pass
  `prefer_subject_tile: true` on `comfy_edit` to opt in per call; pass
  `prefer_subject_tile: false` only for a deliberate non-subject masked edit
  under direct config. Unmasked edits (`mask: "none"`) and `comfy_remove` are
  unaffected. `comfy_subject_tile` output/metadata report `mode`/`modeSource`;
  `comfy_insert_subject` records `directSubjectTile: true` for direct tiles.
- **Read-only / stop turns (important):** when the user only asks to see an
  existing image/tile/result (e.g. "show me the option we initially chose"),
  says stop/wait/don't/not yet/I did not ask for this, says they are aware of an
  issue, or asks an opinion/question, run NO image action tool at all — no
  generate/edit/mask/segment/subject-tile/insert/composite. Use only read-only
  `comfy_list`/`comfy_metadata`/`comfy_show` if needed, then answer and STOP.
  Never regenerate subject tiles or insert on a stop/show/complaint turn. The
  runtime guard classifies these as `read-only`, blocks every image action
  tool, and suppresses the masked-edit correction fallback (stop/complaint text
  never triggers new tiles). Coordinate-grid requests (`comfy_mask({grid:
  true})`) remain allowed.
- **Explicit consent for tiles and insertion:** `comfy_subject_tile` needs an
  explicit request for tiles/candidates/another seed/the fallback (or approval
  of a proposed call, a masked-edit correction lock, or direct mode with an
  add/replace-subject request). `comfy_insert_subject` needs an explicit user
  request to insert/apply/place the chosen tile (or approval of the shown insert
  call). Showing a tile, choosing "tile 2", masking/segmenting it, or
  complaining is NOT authorization to insert; after a tile choice, show the
  proposed insert call or ask for confirmation and wait.
- **Placed/masked layers:** never merge/composite images with Python/PIL
  scripts — use `comfy_composite({ from, layers: [{ image, box?, mask?, clip_mask?, fit?, anchor?, flip?, rotate?, feather? }], width?, height?, fit?, anchor?, split?, split_ratio?, clip_mask?, path? })`.
  Boxes are in output-canvas pixels and must fit inside the canvas; a mask must
  be the same source size as its layer image (white shows the layer, black hides
  it); a destination `clip_mask` must match the output canvas size. Use `split:
  "vertical"|"horizontal"` for a two-image top/bottom or left/right split
  (`from` = first image, exactly one layer = second image, boxes auto, default
  cover) and `width`/`height` for a final output size. Do a requested composite
  step, report the path, and stop unless more layers were requested; never
  auto-chain unrelated edits.
- **Checking an existing image:** locate it with
  `comfy_list({ query: "<filename or prompt fragment>" })` or
  `comfy_metadata({ file: "<exact path or bare filename>" })`. If a path isn't
  found, quote the actual tool error and try the query/bare filename before
  claiming the image moved/changed; plugins never move source files (edits
  create new timestamped files).
- Use short explicit `slug` names (e.g. `slug: "volcano-top"`) for key files;
  prompt-derived slugs cap at 40 chars by default (`slugMaxLength` /
  `COMFYUI_SLUG_MAX_LENGTH`).
- **Code Mode tool calls (weak/local models):** inside `execute` write plain
  JavaScript only — `await tools.comfy_*({...})`. Never write Python, `import`,
  `require(...)`, or `fs`/`path` filesystem calls; those abort the script with a
  code error. Every `comfy_*` tool names its source image `from` (not `file`,
  `images`, or `source`); `comfy_mask` takes `shapes: [{type, x, y, width, height}]`
  (not `boxes`); `shape`/`width`/`height` must be positive and `strength` max
  0.95. Use `comfy_list`/`comfy_metadata`/`comfy_status` for inspection instead
  of shelling out.
- **One step per request — never run unsolicited steps (important):** do only
  what the user asked in this turn, then stop. If the user asks to create,
  adjust, move, or show a mask, call only `comfy_mask` (plus read-only lookups
  if needed), show the overlay, path and actual pixel bounds, and wait for
  confirmation — do **NOT** call `comfy_edit`, `comfy_remove`, `comfy_generate`,
  or any other generating/editing tool until the user explicitly says to apply
  the edit or approves the mask. If the user says "not yet", "don't use X", or
  asks a question, treat that tool as on hold until they explicitly release it.
  Do not auto-retry with another strength/model/seed, auto-generate variants,
  upscale, or chain a follow-up step after showing a result unless asked; report
  the outcome and ask what is next. Multi-step workflows (e.g. clear a region,
  then add an object) stop after each requested step.
- **Mask coordinates and moving a mask (important):** origin `(0,0)` is the
  top-left corner; `x` increases to the right, `y` increases **downward**.
  Shape fields are top-left `x`, `y` plus `width`, `height` — never pass a right
  or bottom edge as `width`/`height`. **Four bare numbers in "from A, B, C, D"
  / "create a mask from 100, 225, 550, 375" are absolute corner coordinates
  (left, top, right, bottom):** use `x=A`, `y=B`, `width=C-A`, `height=D-B`
  (here `x=100, y=225, width=450, height=150`). Only treat the last two numbers
  as width/height when the user explicitly says "width"/"height". Likewise
  "from x=100, y=250 to x=550, y=400" and "x 100–550, y 250–400" convert with
  `x=x1`, `y=y1`, `width=x2-x1`, `height=y2-y1`. To move a mask:
  **down N px = add N to y (`y += N`); up N px = subtract N from y (`y -= N`);
  right N px = add N to x; left N px = subtract N from x** — keep `width` and
  `height` unchanged. Stay inside the image bounds (do not let the shape clip
  past the bottom/right edge); report the resulting pixel bounds
  (`x=left..right, y=top..bottom`) and inspect the overlay after each change.
- Keep image sessions short: start a fresh session or compact history after big
  tool outputs/screenshots; weak local models can forget tool names in very long
  chats. Use explicit phrasing: "Use `comfy_generate`; do not use curl/Python."
- If available, run image sessions under the dedicated primary agent
  `image-designer` (optional; `./install.sh` installs it to
  `~/.config/opencode/agents/image-designer.md`, documented in the plugin
  README). It denies shell/edit/web tools and restricts the model to `comfy_*`
  image work. The plugin never switches agents automatically — the user
  selects `image-designer` when they want ComfyUI-only sessions.

## Tool selection (important for local/small models)

- **Remove an object (one call):** `comfy_remove({ from, target: "beach ball" })`
  auto-runs SAM3.1 segmentation, best-effort unions a `<target> shadow` pass so
  cast shadows/contact edges don't ghost, writes/overwrites the sibling
  `<source>_mask.png` + red overlay, then removes the object with `sdxl-inpaint`
  and returns 3 candidates. If you need to review or refine the mask first, call
  `comfy_segment({ from, prompt: "beach ball" })`, inspect the red overlay, then
  `comfy_remove({ from, mask: "<generated-mask.png>" })`.
- **`comfy_mask` does NOT detect objects.** It only draws shapes at coordinates
  you supply. Never use it to "find" an object from vision or guess coordinates
  for a text-described subject; when a mask is bad or missing, use
  `comfy_segment` instead (or `target` on `comfy_remove`). Use `comfy_mask`
  only for exact known pixel shapes, manual thin artifacts, or refining an
  existing segment mask via `base`.
- **Unsure of pixel positions?** Call `comfy_mask({ from, grid: true, grid_spacing: 100 })`
  first to get `<source-stem>_grid.png` with `x=` labels across the top and `y=`
  labels down the left (yellow lines every 100 px, faint 50 px lines), then read
  coordinates off the grid and pass `shapes` (box/ellipse) to `comfy_mask`. No
  model/server needed. You can also pass `grid: true` alongside shapes to get
  both the mask overlay and a fresh grid preview.
- **Combine masks with `comfy_mask({ from, union: [...] })`**, not a Python/PIL
  script: pass existing same-size mask PNGs (e.g. separate ball and shadow
  masks) and an output `path`; the union is OR'd and normalized to pure white
  so grey pixels still remove fully. Example:
  `comfy_mask({ from, union: ["ball_mask.png", "shadow_mask.png"], path: "combined_mask.png" })`.
  Do not write models/scripts to merge mask images — use this tool.
- **If SAM3 struggles (cast shadow / multi-part prompt):** retry
  `comfy_segment({ from, engine: "grounding-sam2", prompt: "beach ball. cast shadow.", threshold: 0.3 })`.
  This fallback runs GroundingDINO text→boxes + SAM2 box→masks locally through
  the ComfyUI venv's `transformers` (no ComfyUI server, no custom nodes); it
  requires a text prompt, and periods separate phrases. Inspect the overlay and
  union/refine with `comfy_mask` if needed.
- **FLUX3 removal:** use `comfy_remove({ from, target: "beach ball", model: "flux3", count: 3 })`
  or `comfy_remove({ from, mask, model: "flux3", count: 3 })` (same built-in
  removal prompt) OR explicitly call
  `comfy_edit({ from, mask, model: "flux3", prompt: "<clean background description>", strength: 0.85–0.95, steps: 30, seed: <one seed> })`.
- **Add/replace content in a mask:** use `comfy_edit` with a verified `mask`
  (or `mask_box`), a new positive `prompt` describing the object + placement +
  lighting, an explicit `model: "flux3"` or `"sdxl-inpaint"` (don't rely on the
  source default), `steps: 30`, and one seed per call. Always pass the mask path
  explicitly when you created it at a custom `path`, and check the result line
  doesn't say `Mask: none`. Example:
  `comfy_edit({ from, mask, model: "flux3", prompt: "a weathered piece of driftwood lying on the wet sand at the high waterline, natural wood grain, matching lighting and shadows, photorealistic", strength: 0.9, steps: 30, seed: 10001 })`.
  When a mask and a new prompt are supplied without `strength`, the tool
  defaults to `strength: 0.9`; you can still pass 0.85–0.95 explicitly, or a
  lower value for a subtle masked restyle.
- **Preserve the source's style in edits:** call `comfy_metadata` on the source
  first and repeat its concrete style/medium words in the new prompt (e.g.
  "traditional Japanese Ukiyo-e ink wash painting, black ink strokes on
  textured paper, limited colour washes") instead of vague phrases like
  "matching the existing artistic style". FLUX3 masked edits drift photorealistic
  when no medium is named; for illustrated/stylized sources add
  `negative_prompt: "photorealistic, photograph, 3D render, realistic, ..."`
  (FLUX3 CFG 5 honors negatives). If `sdxl-inpaint` leaves an emptied area as
  plain water/background instead of adding the subject, switch to
  `model: "flux3"` with a concrete subject + style prompt and anti-photoreal
  negatives rather than repeating the same seed.
- **`comfy_edit` footguns:** omitted `prompt` reuses the source's recorded
  prompt (which may describe the object you want to remove!), and omitted `model`
  reuses the source model (not automatically FLUX3). `comfy_edit` has **no
  `count`/batch** — one image per call; call once per seed. Always pass a
  positive replacement prompt when removing/restyling, and check the returned
  `strength` line.
- **Keyword names:** source is `from`; mask is `mask` (not `source_image` /
  `mask_path`). `comfy_remove` is always prompt-free; `comfy_edit` is not.

Typical call:

```js
await tools.comfy_generate({
  prompt: "A brass diving helmet on wet sand, overcast light, 50mm photo",
  width: 1024,
  height: 1024,
})
```

Options: `slug` (short filename slug; defaults to a prompt-derived slug capped
at 40 chars at a word boundary by default — set project `slugMaxLength` in
`.opencode/comfy.json` or `COMFYUI_SLUG_MAX_LENGTH` (16–120), or pass an explicit
short `slug`; e.g. `red-fox-forest`; ignored for naming when `path` is set),
`negative_prompt`
(SDXL/FLUX; ignored by Z-Image), `model`
(`sdxl`, `flux3`, `flux2`, or `z-image-turbo`; defaults to the style's model
when `style` is set, else `z-image-turbo`; `sdxl-inpaint` is edit-only),
`model_file` (exact discovered
UNET/checkpoint file from `comfy_status.modelDiscovery.loaders`; overrides the
family default), `width`/`height` (256–4096
requested; the model caps the long side at 2048 and scales both proportionally),
`steps` (1–60), `seed`,
`seed_from` (PNG path, its `.png.json`, or `"last"`), `replay_from` (same inputs;
repeats prompt/model/size/steps/seed, explicit fields override), `aspect`
(`square`, `portrait`, `landscape`, `phone`, `wallpaper`, `wide` 3:1, `banner`
1920×432), `style` (`photoreal`, `cinematic`, `illustration`, `anime`, `3d`,
`product`, `graphic`, `watercolor`, `ink`, `manga`, `manga-color`, `pixel`,
`vintage`, `blueprint`), `negative_preset` (`clean-textures`, SDXL/FLUX3 only), `lora`
(`[{name, strength, strength_clip}]`, SDXL/FLUX2/FLUX3/Z-Image — match the LoRA
to the model family), `control_image` /
`control_strength` / `control_model` (SDXL ControlNet guide for generate/edit),
`sampler`/`scheduler`/`cfg`/`shift` overrides, `enhance_prompt` (local qwen3.5
upsampler), `count` (1–4 variations), `path`, `auto_start`.

Skip `style` when the prompt already names the style. When `model` is omitted,
the style chooses its default: `flux2` for photoreal, cinematic, anime, 3d, ink,
manga, manga-color and pixel; `sdxl` for illustration, product, graphic,
watercolor, vintage and blueprint. Pass `model` explicitly to override. Project
`.opencode/comfy.json` / `.opencode/comfy.local.json` `styles` can override
string fields (`label`, `description`, `leadIn`, `keywords`, `negatives`) or add
new style ids with `defaultModel`; local wins, `comfy_status.styles` lists the
active catalog and `styleConfigErrors` reports invalid entries. Style placement
is per model: Z-Image/FLUX get a natural-language lead-in, SDXL a keyword suffix
plus style negatives merged with yours.

For dependable media/pixel looks, bind a LoRA to a style in
`.opencode/comfy.json`:

```json
{ "stylePacks": { "pixel": { "lora": "pixel-art-xl.safetensors", "strength": 0.9 } } }
```

`style: "pixel"` then applies tokens + LoRA; pass `model` matching the LoRA
architecture (e.g. `sdxl` for the SDXL pixel-art LoRA, since `pixel` defaults
to `flux2`). Per-call `lora` chains apply after the pack. LoRAs work on SDXL,
FLUX2/FLUX3 and Z-Image (match the model family); `comfy_status` lists installed
files and packs, and `replay_from` inherits the chain.

Measured style routing (768², seed 7001 fox matrix + 2026-12-14 woman/lake
three-model test): **FLUX2** is default for photoreal (draft → FLUX3 reference
pass for final), cinematic, anime, 3d, ink (pen hatching), manga (best page
layout; use a colour-free prompt for true B/W — colour words leave accents at
CFG 1), manga-color and pixel. **SDXL** wins illustration, product, graphic,
watercolor, vintage and blueprint. FLUX3 + reference drifts to a posterised
photo for illustrated styles (warning emitted). Pixel art needs `comfy_pixelate`
and cleaner results come from a 384–512 source than 768²; pixelating watercolor
loses the paper/wash texture and pixelating manga makes speech text unreadable,
so letter after pixelating.

`enhance_prompt: true` rewrites the prompt with the installed qwen3.5_9b
upsampler (`CLIPLoader type=flux3` → `TextGenerate`) before rendering. It is
local, keeps the original as `basePrompt`, and is ignored with `replay_from`.
Inspect the rewrite when exact details matter; it invents pose/clothing/light.

## Website banners

- Use `aspect: "banner"` (1920×432) or `"wide"` (1536×512); override `width`
  to fit the site (`{ aspect: "banner", width: 1600 }` → 1600×360).
- Both models stay coherent up to ~4.5:1. Mangling usually means a ratio beyond
  ~5:1, or a prompt built around one centred subject stretched panoramic.
- Photoreal landscape/product: `z-image-turbo` for speed, `flux3` for the final.
  Illustration/anime or when negatives matter: `sdxl`.
- If one still mangles: generate 2:1, crop the middle band, then `comfy_upscale`.

`comfy_upscale({ from, scale, model?, path?, auto_start? })` uses
`RealESRGAN_x2plus`/`x4plus` from ComfyUI's `models/upscale_models`. Inputs over
512 px are tiled internally by ComfyUI (512 px tiles, 32 px overlap, OOM tile
halving), so 4K–8K works in one job (2048² → 8192² verified in ~51 s); results
mark `upscale.tiled` when tiled. It never
runs the prompt, so the composition survives. Upscaled files are labelled
`UPSCALE <n>x` in `comfy_list` and rejected by `replay_from`.

`comfy_edit({ from, prompt?, strength?, model?, mask?, mask_box?, mask_boxes?, ... })`
re-renders an existing image. Size, prompt, model, strength and seed default to
the source when omitted — pass `model: "flux3"` explicitly for FLUX3 and a new
prompt for any real change; omitting `prompt` reuses the source prompt (often
describing the object you want to remove) and default `strength: 0.35` preserves
the source. One image per call: no `count`/batch; call once per seed.
`strength` 0.1–0.25 is a polish pass, 0.6–0.8 repaints an object, 0.85–0.95
for masked removal. A masked edit with a new prompt defaults to 0.9 if
`strength` is omitted (polish/same-prompt edits still default to 0.35). A mask
PNG (white = edit, same size as the source) or
`mask_box`/`mask_boxes` restricts the change; a `<source-stem>_mask.png` next
to the source or in `art/masks/` is picked up automatically. Edited files are
labelled `EDIT …` and rejected by `replay_from` — edit the source again
instead. `model: "sdxl-inpaint"` is the dedicated 9-channel SDXL inpainting
checkpoint and requires a mask; it is edit-only and does not accept ControlNet
yet.

`comfy_remove({ from, target?, mask?, mask_box?, mask_boxes?, model?, count?, prompt?, ... })`
removes an object without a prompt. Easiest is `target: "beach ball"`: it runs
SAM3.1 segmentation internally (also best-effort unions a `<target> shadow`
pass to catch cast shadows/contact edges, then writes/overwrites
`<stem>_mask.png` + red overlay) and removes the object, so no `comfy_mask` or
coordinates are needed. Alternatively pass a verified `mask`/`mask_box`/`mask_boxes` or rely on
an auto-detected sibling `<stem>_mask.png`; `target` is mutually exclusive with
explicit masks. Default model is `sdxl-inpaint`; pass `model: "flux3"` to use
the FLUX 3 masked edit graph with the same built-in removal
prompt/negatives. Defaults: `count: 3` candidate fills (seeds offset from
source seed), `strength: 0.95`, `mask_grow: 12`, `mask_feather: 4`,
built-in background-continuation prompt and removal negatives. The grow/feather
defaults keep the soft blend on surrounding background for tight object/SAM3
masks (pass explicit values to override; avoid high feather on exact outlines —
it can leave ghost edges). Optional `prompt`/`negative_prompt` override for
difficult scenes. Outputs are `<timestamp>-<slug>-remove-01.png` etc., metadata
`kind: "remove"`, `comfy_list` label `REMOVE`, refused by `replay_from`.

`comfy_reference({ reference: ["a.png", "b.png"], prompt, ... })` generates a
new scene on FLUX3 (quality) or FLUX2 (fast drafts) while keeping a
character/product consistent. 1–4 references;
size comes from `aspect`/`width`/`height`. It guides identity, not a pixel copy.
Metadata records the references and `replay_from` inherits them. Add
`views: ["front view", "side view", "top view"]` for a multi-view concept sheet:
same seed/references, `<timestamp>-<slug>-<label>.png` filenames,
`frameSet`/`frameLabel` metadata.

`comfy_pixelate({ from, size, colors, scale, dither })` turns a pixel-style
render into true pixel art: box-downscale to a logical long side (16–512),
optional palette (0–256; 256 max; 0 = none), then nearest-neighbour upscale.
`size` is the **logical grid long side** (64/96/128 for sprites, 256 for
softer/refined pixels), not the output image width; **16 is valid (very
blocky), there is no 128 minimum**. Aliases `grid`, `grid_size` and `width` map
to `size`, `palette`/`palette_size` to `colors`, `dithering` to `dither`, and
`output_path`/`outputPath`/`output` to `path`; `quantize: false` sets colors 0.
`dither` applies only during palette quantization (`colors > 0`). Read the
returned grid line to verify the actual size before summarizing. Output
dimensions are logical grid × `scale` (default 8), not the source resolution:
1792×1024 at size 16 → 16×9 grid → 128×72 output (128 → 1024×584; 256 →
2048×1168). Generate pixel-style sources at 384–512 for cleaner pixels than
768²; pre-downscaling an existing 768² PNG adds little because pixelate
box-downscales internally. Runs locally, no model load. Never `comfy_upscale`
pixel art — it smooths the grid.

`comfy_posterize({ from, levels, colors, dither, preserve_edges })` keeps full
resolution and flattens colour into bands: levels 2–16 per channel or a palette
2–256, optional edge overlay. Aliases `levels_per_channel` → `levels`,
`dithering` → `dither`, `edge_overlay` → `preserve_edges`,
`palette`/`palette_size` → `colors` are accepted. `dither` works only in palette
mode (`colors > 0`); with per-channel levels it is ignored, effective `dither`
is reported false, and a warning is returned. Use it for print/poster/comic
looks; use `comfy_pixelate` for a sprite grid. No model load. Always verify the
returned grid size / actual mode/flags/warnings before summarizing the effect.

`comfy_crop({ from, box? | aspect?, anchor?, width?, height?, path? })` is the
local crop/scale helper for posters and flyers: exact `box` or aspect ratio (`4:5`,
`16:9`, or presets) with `anchor` (center/top/bottom/left/right/combinations),
then optional output width/height (one side preserves crop ratio; both resize
exactly). No model/server; `kind: "crop"` is refused by `replay_from`.

`comfy_composite({ from, layers: [{image, box?, mask?, clip_mask?, fit?, anchor?, flip?, rotate?, feather?}], width?, height?, fit?, anchor?, split?, split_ratio?, clip_mask?, path? })`
places one or more layer images onto a base image locally in PIL (no model or
server). Each layer is mirrored (`flip`: `horizontal`/`vertical`/`both`) and/or
rotated clockwise (`rotate`), then fit (`fit`: `stretch` default, `cover` crop
to fill, or `contain` letterbox; anchored by `anchor`: center/top/bottom/left/
right/combinations) into its destination `box` in output-canvas pixels, and
alpha-composited in paint order using its optional same-source-size
white-on-black subject `mask` and/or canvas-sized destination `clip_mask` (white
shows/allows, black hides), with optional Gaussian `feather` (0–256 px). Top-
level `width`/`height` set an optional final canvas (one side preserves base
aspect); the base is fit to it (or to the first split section) using
`fit`/`anchor`. `split: "vertical"` (top/bottom) or `"horizontal"`
(left/right) is a two-image helper: `from` is the first image, `layers` must
contain exactly one second image, boxes are auto-computed, `split_ratio` sets
the first share (default 0.5), and split defaults to cover-fit. `blend` is in
PIXELS (not percent): omit it in split mode for an automatic soft blend of
~15% of the split-perpendicular axis, clamped 16–96px and rounded to 8
(1920×432 vertical -> 64px); pass `0` for a hard cut. `blend_curve:
"smooth"|"linear"` chooses the ramp; `blend` requires `split`. `feather` only
blurs a mask/clip edge, not an unmasked rectangular layer. Anchor presets or
custom continuous `anchor_x`/`anchor_y` (0–1, top-level or per layer) choose
which source region survives a `cover` crop (top keeps top and crops bottom,
bottom keeps bottom, etc.) or where a `contain` image sits; they do NOT slide
an exact-fit image inside its box. Add `preview: true` for a dry-run preview:
it writes `-preview.png` plus `-preview-base.png` and `-preview-layer-N.png`
visibility overlays on each full source image — unchanged = fully visible,
amber = blend/fade band (pixel width = `blend`), red = cropped/hidden by
`fit`/`anchor` — returns them inline, and does not write the final path. Every composite also
returns a `Tone:` line (mean luma/saturation/contrast overall and, in split
mode, for first/second sections, blend band and adjacent seam strips) and may
warn on seam tone mismatch (luma Δ≥35, saturation Δ≥40, contrast Δ≥45 on
0–255); relay the warning and suggest adjusting `blend`, `split_ratio` or
`fit`/`anchor`. Use it for masked subject-tile insertion (e.g. paste a 450×180 subject + its mask at the
verified mask bounds box), seamless vertical/horizontal split diptychs, and
resized/clipped composites; never use Python/PIL merge scripts. For subject
tiles, generate `count: 3` candidate tiles with `comfy_generate`, show previews
and let the user pick before masking/compositing. Use `flip: "horizontal"` to
fix a reversed subject instead of regenerating; move/resize by changing `box`;
to revise an existing composite use `comfy_metadata` to recover
`composite.from`/layers/split and re-run from the original base — never
composite on the flattened result. Validation errors for out-of-canvas boxes,
size-mismatched masks or clip masks, bad fit/anchor/flip/rotate, split with
wrong layer count, or feather outside 0–256; output defaults to
`<base-stem>-composite.png` next to the base. Metadata is `kind: "composite"`
(base, output size, fit/anchor, split boxes, layer paths, boxes, masks, clip
masks, flips, rotations, feather), label `COMPOSITE` in `comfy_list`, refused
by `replay_from`. Placed/masked layers, final sizing, cover/contain + anchor,
destination clip masks and split helpers are implemented (#42), including
tone diagnostics (luma/saturation/contrast overall, split sections, blend band,
adjacent seam strips) and advisory seam mismatch warnings. In previews, report
the `Tone:` line and any seam warning accurately; suggest blend/split_ratio/
anchor tuning when warned.

`comfy_subject_tile({ from, mask?, prompt, model?, style?, steps?, seed?, count?, negative_prompt?, direct?, path? })`
is stage 1 of the subject-tile pipeline (#43 fallback / #44 opt-in direct): it reads the verified target mask
bounds, derives the smallest model-safe standalone tile matching the mask aspect
(multiples of 16, min side 256, max long side 2048; e.g. 450×180 → 640×256), and
generates standalone subject candidates on the local GPU (default `count: 3`,
inline previews). `model` defaults to the base render's model; write a prompt
with one centered subject, the source's concrete style/medium words, and simple
background context. It does NOT modify/composite the base; tiles save under
`<base-dir>/subject-tiles/` as `<timestamp>-<base-slug>-subject[-NN].png`. All
previews are returned inline — do not call `comfy_show` for each candidate; stop
and wait for the user to pick a tile/seed (and explicitly confirm insertion
before `comfy_insert_subject`). `direct: true` marks the opt-in
#44 flow (no masked edit attempted) and stamps `subjectTile` route metadata on
the tiles; omit it for fallback-after-edit or configured `subjectTileMode`.
After a masked edit is corrected, the plugin's correction lock also blocks
`comfy_edit`/`comfy_remove` and redirects here.

`comfy_insert_subject({ from, tile, subject, mask?, subject_mask?, engine?, threshold?, refine_iterations?, flip?, rotate?, feather?, path?, auto_start? })`
is stage 2: it auto-segments `subject` on the chosen tile with `comfy_segment`
(SAM3.1 default, or `engine: "grounding-sam2"`, or skips segmentation when a
verified `subject_mask` is supplied), refuses an empty mask or coverage >85% of
the tile, then locally composites only the masked subject into the target box
with PIL (default feather 2, optional `flip`/`rotate`), preserving the base
outside the box. `from` must be the original base (not an existing composite).
Output defaults to `<base-stem>-insert-<subject-slug>.png` next to the base
(unique suffix if it exists). Metadata is `kind: "composite"` with
`composite.insert` recording the subject, tile prompt/model/seed, subject
mask/overlay/pixels, base mask and destination box; label `COMPOSITE` in
`comfy_list`; refused by `replay_from`. Tweak by re-running from the original
base with `flip`/`rotate` (or `comfy_composite` directly), never over the
flattened result.

`comfy_segment({ from, engine?, prompt?, bbox?, bboxes?, positive_points?, negative_points?, threshold?, refine_iterations?, individual_masks?, path?, overlay? })`
auto-segments objects with ComfyUI's native SAM3.1 (`SAM3_Detect` +
`sam3.1_multiplex_fp16.safetensors` in `models/checkpoints`, no extra Python
libraries). This is the preferred automatic mask tool: give a text prompt
(`"beach ball"`), a bbox/bboxes hint, or positive points (negative points
optional). Writes a white-on-black mask (default `<source>_mask.png` sibling,
auto-detected by edit/remove) + red overlay preview, reports white-pixel count,
and warns if empty (lower threshold or add bbox/point). Use `comfy_mask` with
`base` to add missing areas like a shadow, grow/feather, or for arbitrary thin
artifacts where text detection is unreliable.

**Mask-only requests:** creating, moving, resizing, adjusting or showing a mask
is a complete task on its own. After `comfy_mask` returns, present the overlay,
mask path and bounds, then wait for confirmation — never follow a mask change
with `comfy_edit`/`comfy_remove` in the same turn unless the user explicitly
asked to apply that edit.

**Coordinates and moving masks:** `x,y` is the top-left corner and `y` grows
downward. Shape fields are `x`, `y`, `width`, `height`; convert a corner range
`(x1,y1)`–`(x2,y2)` with `width=x2-x1`, `height=y2-y1` (do not pass `x2`/`y2`
as width/height). "From A, B, C, D" means absolute corners
`(A,B)`–`(C,D)` → `x=A, y=B, width=C-A, height=D-B`, not x/y/width/height.
Translating a mask: down +N px → `y += N`, up -N → `y -= N`,
right → `x += N`, left → `x -= N`, keeping `width`/`height` unchanged. Check the
reported mask bounds against the image (e.g. a 1920×432 banner clips at y=431);
rebuild or ask rather than allowing a shape to run past the edge.

**Fallback engine:** `engine: "grounding-sam2"` uses GroundingDINO
(`IDEA-Research/grounding-dino-tiny`) for text→boxes and SAM2.1
(`facebook/sam2.1-hiera-base-plus`) for box→masks through the ComfyUI venv's
existing `transformers`/`torch` stack — no custom nodes, no ComfyUI server, no
extra pip packages. Requires a text prompt; separate phrases with periods
(`"beach ball. cast shadow."`); default threshold 0.3. First call may download
weights to the HF cache (prefetch with `hf download <repo>`); local model
folders are auto-detected at `ComfyUI/models/detection/grounding-dino-tiny/`
and `ComfyUI/models/segmentation/sam2.1-hiera-base-plus/`, or override with
`COMFYUI_GROUNDING_MODEL`, `COMFYUI_SAM2_MODEL`, `COMFYUI_GROUNDING_DEVICE`.
Outputs detections + mask + overlay; still verify/refine with `comfy_mask`.

`comfy_mask({ from, shapes?, shape?, base?, union?, invert?, grow?, feather?, overlay?, grid?, grid_spacing?, path? })`
builds a white-on-black mask locally in PIL from supplied coordinates (no
model/server, and **no object detection**). `grid: true` also writes a labeled
coordinate-grid preview `<source-stem>_grid.png` (yellow lines every 100 px by
default, faint 50 px lines, `x=` labels top, `y=` labels left); with no
shapes/base/union it writes only the grid preview. Pass `shapes: [{...}]` (plural
array, not just `shape:`) — e.g.
`shapes: [{type:"ellipse", x:384, y:192, width:100, height:70}]`. Shapes:
`{type:"box"|"rectangle"|"ellipse", x, y, width, height}` or
`{type:"polygon", points:[[x,y],...]}`, with optional `op:"add"|"subtract"`;
`base` combines an existing mask; `union: ["a_mask.png", "b_mask.png"]` ORs
existing same-size masks into one pure-white union (no Python script needed;
grey pixels are thresholded to white); `invert`/`grow`/`feather` post-process;
reports white-pixel count, saves `<source>_mask.png` next to the source
(auto-detected by edit/remove) and a red `<mask>-overlay.png` preview. Use it
only for exact known coordinates, manual refinement of a segment mask via `base`,
combining masks via `union`, or thin artifacts — for a text-described object use
`comfy_segment` instead.
`mask_boxes: [{x,y,width,height}, ...]` is also accepted directly by
`comfy_edit`/`comfy_remove` as a union of rectangular regions (mutually
exclusive with `mask`/`mask_box`).

Poster/flyer typography checklist: generate art/background first with copy
space; add exact headlines/CTAs in a real design tool; if the model renders text
keep it to a short headline and spellcheck at full size; keep 5–8% safe margins
and check thumbnail legibility; use `comfy_crop` for placement and
`comfy_upscale` for clean resolution. Never promise editable vector logos or
exact brand typography from a diffusion model. Image tools also return PNG file
content for thumbnails; `comfy_status` shows queue/idle state, and concurrent
calls are serialized across sessions.

## Where images go

- Default: the **resolved output directory**, then
  `<YYYYMMDD-HHMMSS-mmm>-<slug>.png` (prompt-derived or explicit `slug`; batch
  `-01`, edit `-edit`, seed not in filename). Omit `path` (or pass a short
  `slug`) for renders/edits/removes you want to keep in the project output dir;
  only use `/tmp/opencode/...` when the user explicitly asks for scratch files.
  Masks default next to their `from` source, so editing a `/tmp` source keeps
  masks there too — pass `path` deliberately if you want them with the project.
  Pass explicit paths such as `"art/comfy/<name>.png"` to keep generated halves
  and composites together: `comfy_generate` without `path` saves under the
  resolved output directory, while `comfy_composite` defaults next to its base
  image (previews are `<stem>-preview*.png` next to that path).
  Slugs are capped at 40 chars by
  default at a word boundary; precedence for `slugMaxLength`:
  `.opencode/comfy.local.json` > `.opencode/comfy.json` >
  `COMFYUI_SLUG_MAX_LENGTH` > 40 (range 16–120). Output-dir precedence:
  `.opencode/comfy.local.json` > `.opencode/comfy.json`
  (`{ "outputDir": "assets/hero" }`) > `COMFYUI_OUTPUT_DIR` >
  `<session>/art/comfy/`. Read per call, relative to the project root; the
  directory is created if missing.
- Each render carries its prompt/seed/settings inside the PNG (`comfy_local`
  iTXt chunk) and in a `<file>.png.json` sidecar. To inspect metadata use
  `comfy_metadata({ file: "<name>.png" | "<name>.png.json" | "last" })` or
  `comfy_list`; to find/check a specific image use
  `comfy_list({ query: "<filename or prompt fragment>" })` (searches the
  resolved output dir and `<session>/art/comfy` for filename/prompt/model/seed,
  returns absolute paths) before claiming it is missing or moved. Do **not** try
  to open a `.png.json` relative to the working directory — sidecars live in
  the resolved output dir (default `<session>/art/comfy/`). Bare filenames and relative paths passed to
  `comfy_metadata`, `from`, `mask`, `seed_from`, `replay_from` and other file
  inputs resolve in the session dir, resolved output dir and `art/comfy/`
  (masks also check `art/masks/`). Bare names also search output subfolders
  (e.g. `local_ai_test/foo.png` or `foo.png`) and work without `.png`.
  `comfy_list`/`seed_from` also fall back for renders made before the metadata
  feature.
- Relative `path` resolves against the session working directory; absolute
  `path` wins.
- `comfy_upscale` defaults to `<source>-<factor>x.png` next to the source.
- Remind the user to gitignore the output directory; this repo ignores `art/`.
- ComfyUI's own `output/opencode_*` copy is deleted after saving unless
  `keepComfyOutput`/`COMFYUI_KEEP_OUTPUT` is set; old files are safe to prune.

## Behaviour

- ComfyUI is started on demand (`--disable-auto-launch`), logging to
  `/tmp/opencode-comfyui.log`, and is normally left stopped afterwards.
  `comfy_stop_server` releases VRAM immediately, e.g. when the user is done
  experimenting or needs the GPU for something else.
- The first render after a reboot pays a 15–30 s model load; warm renders are
  ~15 s at 1024² (Z-Image) and faster at 768².
- Progress reports queue position (`Queued: position 2 of 3`) then per-step counts
  over WebSocket (`Rendering 12/30`), with polling fallback; `comfy_status`
  includes live queue depth. Caveat: OpenCode 2.5.1 Desktop/Code Mode discards
  nested tool progress and only shows Working until completion — Backend emits
  the step statuses for clients that render tool progress.
- Stopping the session calls `POST /interrupt`; the render aborts with
  `Cancelled` instead of running on in the background.
- Configuration resolves in this order: `COMFYUI_*` environment variables, then
  `~/.config/opencode/comfy.json`, then auto-detected checkout under `$HOME`.
  `comfy_status` reports which source won.

## Picking a model and style

| ID | Strong at | Weaker at |
| --- | --- | --- |
| `z-image-turbo` (default) | Photoreal product, food, macro, portraits, architecture, soft light, short readable text; ~15 s per 1024². | Heavy illustration/anime styling, negative prompts, strict multi-subject composition. |
| `sdxl` | Illustration, cartoon/comic, concept art, 3D/isometric, negatives, LoRA/ControlNet ecosystem. | Photoreal detail, text, hands; the base checkpoint alone is dated. |
| `flux2` | Fast drafts: 4 steps, ~3.5 s per 1024², Apache-2.0, references and edits; good prompt following for 4B. Default for photoreal/cinematic/anime/3d/ink/manga/manga-color/pixel; **best colour manga/anime panels** with `style: "anime"`/`"manga-color"` and best pen hatching on `ink`. | Lower detail than FLUX3; negatives are a no-op at CFG 1; distilled, less steerable; use it for illustrated finals too. Manga with colour words in the prompt keeps colour accents. |
| `flux3` | Best overall: photoreal detail, materials, lighting, prompt following, local edits; clean wide banners. Use as the production pass for a FLUX2 draft via `comfy_reference` (`model: "flux3"`), preserving composition. | ~35 s per 1024² at 30 steps; fine textures carry single-pixel grain even at 30 (20 adds a 4 px grid); no LoRA/ControlNet ecosystem yet; do **not** use for illustrated styles with a reference image (posterises the photo). |

Describe photographs as photographs (subject, material, light, lens). Describe
stylised work with style keywords and a `negative_prompt` on SDXL. When the
request is bare ("a fox"), ask for a style first — photoreal, cinematic,
illustration, anime, 3D render, product, graphic/poster — instead of assuming.
FLUX 3 defaults to 30 steps; 20 leaves a 4 px lattice on fine textures, and even
at 30 asphalt carries single-pixel grain. FLUX 2 is 4 steps at CFG 1, so its
negative prompt does nothing; use FLUX3 when negatives or a final render matter. If the user objects to the grain, add
`negative_preset: "clean-textures"` (measured ~6× less grain) rather than raising
steps to 40 — that cost 54 s for little gain. Post-blur or upscaling also hides
it.
Full routing table: `~/.config/opencode/plugins/comfy/README.md`, section
"Model profiles".

Limits to state plainly:

- Anime/manga, watercolor/ink and pixel art are SDXL **fine-tune/LoRA**
  territory; bare SDXL is a draft. LoRA chains/style packs work on all model
  families via `LoraLoader`; LoRAs are architecture-specific (an SDXL LoRA
  won't patch FLUX/Z-Image). Test LoRAs are installed for SDXL/FLUX2/FLUX3/
  Z-Image; for true pixel grids use
  `comfy_pixelate` after a 384–512 pixel-style source. Colour manga is FLUX2
  (`anime` or `manga-color`); FLUX2 `manga` is best with a colour-free prompt
  (SDXL is clean B/W line-art fallback); ink defaults to FLUX2; watercolor,
  vintage and blueprint route to SDXL.
- Blueprints, maps and technical diagrams are SDXL + `blueprint` + a ControlNet
  guide now; labels remain pseudo-text, so a real drawing needs CAD/SVG.
  Blueprint is for objects/architecture, never animals or people.
- Logos and dense typography are drafts; models do not produce editable vectors,
  and every lettering pass needs checking.
- The same character/product across images works on FLUX3/FLUX2 via
  `comfy_reference` (1–4 refs, identity guidance); `views` adds a multi-view
  concept sheet. There is no SDXL IP-Adapter/PhotoMaker path yet; references are
  not a pixel/face lock.
- A pose/composition lock is supported on **SDXL generate and `comfy_edit`**
  via `control_image` (sketch/line/edge guide); on edits it scales to the source
  size and works alongside a mask. FLUX/Z-Image ControlNet control remains open.

Wired but not yet enabled: MiniMax H3 (files on disk, no graph).

## Iterating on a render

- Reuse the `seed` for small prompt tweaks: it keeps the noise field, so palette
  and layout often stay close. `seed_from: "last"` reuses the newest render's
  seed; `seed_from: "<path>"` targets a specific file.
- For an exact re-render, use `replay_from` (PNG, `.png.json` or `"last"`); it
  repeats prompt, model, size, steps and seed, and explicit fields override the
  recorded ones.
- Local edits (eyes, clothes, expression, background, light, colours) usually
  hold the subject at the **same size**; identity-bearing words (age, ethnicity,
  face description) re-cast it even at a fixed seed. Colour words are global, so
  "violet sky" tints the whole scene, not just the sky.
- Subject-preserving *image* edits need image conditioning: use `comfy_edit`
  (img2img, optionally masked; SDXL can add a `control_image` ControlNet guide;
  larger masked edits can use `model: "sdxl-inpaint"`) rather than re-rolling
  seeds and hoping.
- Quote the seed that `comfy_generate` returned; never invent one. The seed is
  recorded in PNG metadata and the `.png.json` sidecar, and `comfy_list` shows it
  without opening the file.

## Editing an image

- `comfy_edit` is the answer to "edit the image I just made": same size, prompt,
  model and seed by default, no need to repeat them. All models edit; FLUX 3
  blends masked edits the most cleanly, and `model: "sdxl-inpaint"` uses the
  dedicated SDXL inpainting checkpoint for larger masked changes (requires a
  mask; `mask`/`mask_box`/auto sibling). **When the user asks to add or replace
  a subject inside an existing mask, always use `comfy_edit` with that mask
  path on the source image — never `comfy_generate` (no mask support; it
  redraws the whole scene) and never `comfy_reference`.**
- **Failed masked edit fallback (#43 implemented):** a masked add/replace
  `comfy_edit` gets ONE attempt. If it leaves a mask as empty water/background
  or an obvious blob, OR the user corrects/rejects it in ANY way (too
  large/small, outside the mask, floating, wrong style/position/object, missing,
  any dissatisfaction), stop retrying and do NOT call `comfy_edit` again or
  `comfy_remove` to clean it up — the correction lock blocks both. Switch to the
  subject-tile pipeline: `comfy_subject_tile` computes the mask bounds +
  model-safe tile size and generates 3 standalone candidate tiles (inline
  previews, base untouched); STOP and wait for the user to choose a tile/seed
  AND explicitly confirm insertion (no per-candidate `comfy_show` calls, no
  unprompted tile regeneration); then `comfy_insert_subject` segments the
  chosen tile's subject with `comfy_segment` (refusing empty/>85% masks) and
  composites only the masked subject into the target box with
  `composite.insert` metadata. Never auto-run stage 1 or stage 2 without the
  user's explicit request/confirmation.
- **Style fidelity on edits:** read the source metadata (`comfy_metadata`) and
  name its actual medium/style in the replacement prompt. Never rely on "same
  style" alone; FLUX3 falls back to photorealism unless style words are present.
  For ink/illustration sources use e.g. "traditional Japanese Ukiyo-e ink wash
  painting, bold black ink linework, flat limited colour washes, textured paper"
  and negative terms `photorealistic, photograph, 3D render, realistic`; for
  photographic sources keep camera/light/material words instead.
- Whole-image changes: `strength: 0.15–0.3` polishes, 0.4–0.6 restyles, 0.7+
  redraws. Masked changes: use `mask_box` around the object and a strength of
  0.6–0.8; the rest of the frame stays (measured: outside-mask MAD 0.018).
- White mask areas are re-drawn. Feather to hide the seam (`mask_feather` 12–24),
  grow a little for glow/hair (`mask_grow` 4–8), and name masks
  `<source>_mask.png` next to the source or in `art/masks/`; they are picked up
  automatically. Use `mask: "none"` to ignore one, `"auto"` to require it.
- Masks repaint everything inside, including background behind the subject; make
  them as tight as the edit allows. For non-rectangular regions, build a mask with
  `comfy_mask` shapes/polygons (or pass `mask_boxes` for multiple rectangles);
  verify the red overlay and reported pixel bounds before editing. Coordinates
  are top-left origin with y increasing downward: moving the mask down adds to
  y; moving it up subtracts from y; widths/heights are spans, not right/bottom
  corner values. Base-model masked edits can still leave
  seams at high strength — use `model: "sdxl-inpaint"` for a dedicated inpainting
  checkpoint (requires a mask; `InpaintModelConditioning` keeps feathering soft),
  and feather/grow the mask. On SDXL (`sdxl` only, not `sdxl-inpaint`),
  `control_image` / `control_strength` / `control_model` add a ControlNet guide
  (sketch/line/edge, scaled to the source) to lock structure while recolouring
  or restyling; combine with a mask to restrict where it applies. Non-SDXL models
  (and `sdxl-inpaint`) reject `control_image` with a clear error.
- **Cleaning thin artifacts/lines:** use a tight `comfy_mask` mask around just the
  artifacts, higher strength (FLUX3 ~0.8–0.9; repeated low-strength full-scene
  passes at 0.4–0.55 preserve/compound high-contrast lines), and a *positive*
  replacement prompt describing the clean sky/clouds/surface; put
  `lines, wires, scratches, text, artifacts` in `negative_prompt`. Broad masks at
  low strength leave lines. For prompt-free fills use tight-mask `comfy_remove`.
- For "same image, more pixels" use `comfy_upscale`, not `comfy_edit` at a bigger
  size (the size always follows the source).


## Drafts then production

Iterate cheaply, then promote the chosen frame — do not "replay at 2048" and
expect the same picture:

- Concept: 512² at 4 steps (~7 s warm) is the practical draft size; 256² only
  for thumbnails.
- Replaying at a different `width`/`height` is a **new generation**: the seed
  does not produce the same noise at another resolution, so the subject moves
  and new details appear. Say so instead of implying a zoom. Even a 1.25x change
  re-rolls the scene, and a more specific prompt does not help — measured drift
  is the same as a new seed. A "4x replay" is impossible anyway: the model caps
  the long side at 2048, so 4096×2048 renders as 2048×1024, pixel-identical to
  the 2x replay.
- Production: `comfy_upscale({ from: "<chosen file>", scale: 4 })` keeps the
  composition and adds texture (512² → 2048² in ~3 s). It cannot add objects or
  fix faces; 4x from 256² looks soft, so draft at 512² when the final is large.
- For anime or line art, pass `model: "RealESRGAN_x4plus_anime_6B.pth"` (4x
  only); the general model adds photographic grain that fights flat colour.


## Reference

The plugin README is the source of truth for details, the full roadmap, and
model recommendations:

```
~/.config/opencode/plugins/comfy/README.md
```

Read it when the user asks about enhancements, per-project output directories,
licences, or which models to add next. Top planned items: an SDXL
IP-Adapter/PhotoMaker identity path, Z-Image ControlNets, a face/detail
pass (small-subject faces lose their eyes at the 2048 cap; the SDXL inpaint
checkpoint #1 is now available), a reference-based face/head swap tool
(`comfy_faceswap`, planned #36, not built yet; face-only default with a
face+hair option), reference-image-guided masked replacement/insertion
(planned #38), two-image composite (`comfy_composite`: phases 1+2 implemented — placed
boxes/layers, optional final width/height, cover/contain + anchor, destination
clip masks, vertical/horizontal split helper, soft seam `blend` crossfade,
`preview: true` per-section/composite dry runs, masks/feather/flip/rotate,
metadata/replay handling; tone/seam diagnostics + advisory warnings implemented), subject-tile masked insertion fallback (`comfy_subject_tile` +
`comfy_insert_subject`, implemented #43: after a failed masked edit, compute
mask bounds + model-safe tile size, generate 3 standalone candidates and wait
for user choice, auto-segment the chosen tile with `comfy_segment`, then
composite only the masked subject into the destination box with
`composite.insert` metadata; opt-in direct mode #44 skips the masked edit via
project `subjectTileMode: "direct"`, `COMFYUI_SUBJECT_TILE_MODE=direct`, or
`comfy_edit({ prefer_subject_tile: true })`), native SAM3.1 automatic
segmentation (`comfy_segment` implemented
with no extra Python libraries; `comfy_remove` accepts `target` to auto-segment
and remove in one call), and the GroundingDINO + SAM2 fallback engine
(`comfy_segment({ engine: "grounding-sam2" })`, implemented #41 with native
transformers in the ComfyUI venv; live-verified with local weights — clear
object prompts work; small/low-contrast phrases like `shadow` can mis-ground, so
inspect the overlay and refine with `comfy_mask` when needed). Manual `comfy_mask` draws coordinates only and remains the
refinement/thin-artifact fallback; never guess object coordinates with it — use
`comfy_segment` instead. A separate
vector/SVG generation
tool is under investigation for editable, text-accurate layouts. Text generation
and in-image lettering is also a future investigation (#35): compare a
deterministic local `comfy_text` typesetting overlay (layers, anchors/safe
areas, font discovery, wrap/shrink, stroke/shadow/background, speech bubbles,
metadata) with diffusion-rendered integrated text (benchmark current models
first; Qwen-Image only if stylized scene text justifies the cost). No new model
is needed for exact typography. Implemented:
project output directories, reference conditioning with multi-view sheets, style
packs, ControlNet generate/edit, the `sdxl-inpaint` checkpoint, prompt-free
`comfy_remove`, local `comfy_mask` + `mask_boxes` masks, native SAM3.1
`comfy_segment` plus the GroundingDINO + SAM2 fallback engine, sampler/CFG
overrides, cancellation, prompt enhancement, the FLUX.2 Klein 4B
fast-draft tier (Apache-2.0, 4 steps, ~3–5 s) with FLUX3 kept for finals.

## Source

Plugin code:

```
~/.config/opencode/plugins/comfy/index.ts   tool definitions
~/.config/opencode/plugins/comfy/core.ts    HTTP client, graphs, server lifecycle, config
~/.config/opencode/skills/comfy-local/      this skill
```

Repository: https://github.com/Vrollo/ComfyUI_OpenCode_Integration
(`./install.sh` copies or `--link` symlinks both trees into `~/.config/opencode`).
