# comfy-local

OpenCode plugin that generates images on your local GPU through
[ComfyUI](https://github.com/comfyanonymous/ComfyUI). Free, offline, no uploads,
no per-image cost.

## Install

From a checkout of the repository: `./install.sh` copies the plugin and skill
into `~/.config/opencode/`, `./install.sh --link` symlinks them for development.
Restart the service once after a fresh install:

```sh
opencode service restart
```

## Tools

| Tool | Purpose |
| --- | --- |
| `comfy_generate` | Text-to-image with style/aspect presets, LoRA chains, ControlNet guides and 1–4 variations. Saves a PNG plus metadata, returns its absolute path(s). |
| `comfy_edit` | img2img edit of an existing render, optionally inside a mask (PNG or box), with optional SDXL ControlNet guide. Same size, prompt, model and seed by default. In opt-in direct subject-tile mode (`prefer_subject_tile: true` or project `subjectTileMode: "direct"`), a masked subject edit is refused before any model run and points to `comfy_subject_tile` instead. |
| `comfy_remove` | Prompt-free object removal: pass `target: "beach ball"` to auto-segment with SAM3.1, or pass a verified mask; 3 candidate fills by default (`sdxl-inpaint`, optional `model: "flux3"`). |
| `comfy_reference` | Generate from 1–4 reference images on FLUX3 or FLUX2, for character/product consistency; optional multi-view sheet. |
| `comfy_upscale` | Resample an existing render with a local ESRGAN model; keeps the composition. |
| `comfy_pixelate` | Turn a render into true pixel art: logical grid + palette + nearest-neighbour. |
| `comfy_posterize` | Full-resolution colour quantization: levels or palette, dither/edges; poster and print looks. |
| `comfy_crop` | Local crop/scale helper: exact box or aspect/anchor crop, optional output width/height; poster and flyer framing. |
| `comfy_composite` | Local PIL layer compositor: placed `box` layers, optional final `width`/`height`, `fit` (`stretch`/`cover`/`contain`) + `anchor`, subject masks, canvas-sized destination `clip_mask`, `flip`/`rotate`/feather, two-image `split` (`vertical`/`horizontal`) helper, and soft seam `blend` crossfade for style transitions; no model/server. |
| `comfy_subject_tile` | Subject-tile stage 1 (fallback or opt-in direct): compute target mask bounds + model-safe tile size, generate standalone subject candidates (default 3) with inline previews; `direct: true` records the opt-in route; no compositing. |
| `comfy_insert_subject` | Subject-tile fallback stage 2: auto-segment the chosen tile's subject (or validate supplied `subject_mask`), refuse >85% coverage, then composite only the masked subject into the target box with `composite.insert` metadata. |
| `comfy_mask` | Local **coordinate** mask drawer (PIL, no object detection): boxes/ellipses/polygons, add/subtract, base, union, invert/grow/feather, overlay, and labeled coordinate-grid preview (`grid: true`); for exact known pixel coords or refining a segment mask. |
| `comfy_segment` | Preferred automatic mask tool: native SAM3.1 (text/bbox/point prompts) → mask PNG + red overlay preview; optional `engine: "grounding-sam2"` fallback (GroundingDINO + SAM2 via Hugging Face transformers in the ComfyUI venv). |
| `comfy_list` | Recent renders, newest first, with prompt/seed/model/size; optional `query` searches filename/prompt/model/seed across output dir and `art/comfy`. |
| `comfy_metadata` | Read a render's metadata (prompt, seed, model, size, kind, sidecar) from a PNG or `.png.json`; bare filenames resolve in output dir/`art/comfy`, or `"last"`. |
| `comfy_show` | Show an existing local image inline in chat (path, bare filename, or `"last"`); no model/server, no browser tab. |
| `comfy_status` | Server state, live queue depth, idle-shutdown timer, installed models and upscalers, config, output directory. |
| `comfy_start_server` | Start ComfyUI and wait until ready without generating a test image or loading a model; use this instead of `comfy_generate` when asked to boot the server. |
| `comfy_stop_server` | Stop ComfyUI to free VRAM. Auto-restarts on the next render. |

Image-producing tools return the text summary **and** PNG file content, so the
TUI/desktop can render a thumbnail alongside the saved path.

## Verified setup

Tested against ComfyUI 0.46.0, Python 3.14, torch 2.13.0+rocm7.1, ROCm 7.1,
Radeon RX 7900 XTX (24 GB), 62 GB RAM.

| Run | Time | Notes |
| --- | --- | --- |
| Z-Image 768×768, 8 steps | 17 s | warm server |
| Z-Image 768×768, 8 steps | 20.6 s | cold start included |
| Z-Image 1024×1024, 8 steps | 15.1 s | warm |
| SDXL 768×768, 20 steps | 7.7 s | warm |
| FLUX 3 1024×1024, 30 steps | 34.6 s warm | int8 convrot; fine grain on asphalt at high zoom |
| FLUX 3 1920×432 / 2048×512, 30 steps | 23.1 s / 29.8 s warm | banners stay coherent |
| FLUX 2 Klein 4B, 1024×1024, 4 steps | 3.5 s warm / 21.0 s cold | fast-draft tier |
| FLUX 2 Klein 4B, 1920×432, 4 steps | 3.5 s warm | banner |

A 1024×1024 preview was inspected manually and matched its prompt, so the
workflow, sampler and VAE wiring are correct — not merely non-black output.

## Installed models

| ID | Files | Defaults | Notes |
| --- | --- | --- | --- |
| `z-image-turbo` (default) | `z_image_turbo_bf16`, `qwen_3_4b`, `ae` | 8 steps, CFG 1, `res_multistep` / `simple`, AuraFlow shift 3 | Apache-2.0, fast, 6B DiT. Ignores negative prompts. |
| `sdxl` | `sd_xl_base_1.0` | 25 steps, CFG 7, `dpmpp_2m` / `karras` | OpenRAIL. Old but the strongest LoRA/ControlNet ecosystem. |
| `sdxl-inpaint` | `sd_xl_base_1.0_inpainting_0.1` | 25 steps, CFG 7, `dpmpp_2m` / `karras` | CreativeML Open RAIL++-M (6.46 GiB). Dedicated 9-channel SDXL inpainting checkpoint for masked `comfy_edit` calls; requires a mask and uses `InpaintModelConditioning` with a soft mask. Edit-only (not accepted by `comfy_generate`). |
| `flux2` | `flux-2-klein-4b-fp8`, `qwen_3_4b`, `flux2-vae` | 4 steps, CFG 1, `euler` / Flux2Scheduler | Apache-2.0. Fast-draft tier: ~3.5 s per 1024², references and edits work; lower detail than FLUX3 and negatives have no effect at CFG 1. |
| `flux3` | `flux3-image-klein-base-int8-convrot`, `qwen3vl_4b_int8_convrot`, `flux2-vae` | 30 steps, CFG 5, `euler` / Flux2Scheduler | FLUX Kommunity License (free commercial use under $5M revenue). Highest quality overall; strong prompt following and editing. Heaviest per image. |

Model files are auto-detected in `models/{diffusion_models,text_encoders,vae,checkpoints}`.
When ComfyUI is running, the plugin asks `/object_info/{UNETLoader,
CheckpointLoaderSimple,CLIPLoader,VAELoader}` and uses those actual dropdown
options (including subfolders and `extra_model_paths`) for graph building and
`comfy_status.modelDiscovery`; when stopped it falls back to scanning the model
folders. New files therefore self-register without editing specs: `sdxl` accepts
any discovered checkpoint, `sdxl-inpaint` prefers an `*inpaint*` checkpoint, and
**`model_file`** on `comfy_generate`/`comfy_edit` selects an exact discovered
UNET/checkpoint (validated against the list). Override a specific file with
`COMFYUI_ZIMAGE_UNET`, `COMFYUI_ZIMAGE_CLIP`, `COMFYUI_ZIMAGE_VAE`,
`COMFYUI_SDXL_CKPT`, `COMFYUI_SDXL_INPAINT_CKPT`, `COMFYUI_FLUX3_UNET`,
`COMFYUI_FLUX3_CLIP`, `COMFYUI_FLUX3_VAE`, `COMFYUI_FLUX2_UNET`,
`COMFYUI_FLUX2_CLIP` or `COMFYUI_FLUX2_VAE`.

Not wired yet: **MOSS-Image** files are on disk
(`moss_image_sft_int8_convrot.safetensors`, `qwen3.5_9b_w4a8_gptq.safetensors`,
`flux2-vae_small.safetensors`) but no `moss` model exists in the plugin; see
roadmap #45 (parked until current testing feedback loops finish). **Krea 2
Turbo** is not installed or wired either (needs `krea2_turbo_fp8_scaled` / `int8_convrot`,
`qwen3vl_4b_fp8_scaled`, `qwen_image_vae`); see roadmap #46.

## Model profiles

Rule-of-thumb strengths on this setup. Treat them as routing hints, not
guarantees: a `/16` is worth spending before believing any of it.

| Model | Strong at | Weaker at | Prompt language that works |
| --- | --- | --- | --- |
| `z-image-turbo` | Photoreal product, food, macro, portraits, architecture; soft/overcast light; short readable text; clean 1024² renders in ~15 s. | Heavy stylisation (anime, comic) without a LoRA; strong negative-prompt control; fine-grained multi-subject composition; very large scenes. CFG 1 and 8 steps leave little room to steer. | Describe the photograph: subject, material, lighting, lens, mood. "50mm photo, overcast window light, shallow depth of field" beats "masterpiece, 8k". |
| `sdxl` | Stylised illustration, cartoon/comic, concept art, 3D/isometric render, and anything with community LoRAs or ControlNet; negatives actually work; CFG 7 follows long prompts more literally. | Photoreal detail and skin at 1024²; text rendering; hands and small faces; the base checkpoint alone is dated against Z-Image. | Pile on style keywords and negatives ("illustration, thick ink outlines, flat colour, no gradients"); use `negative_prompt` for what to remove. |
| `flux2` | Fast FLUX drafts: 4 steps, CFG 1, ~3.5 s per 1024², Apache-2.0, references and edits; good prompt following for its size. Preferred photoreal/cinematic/anime/manga/pixel drafts; best colour manga/anime panels of the three — `style: "manga-color"` or `"anime"` produces a page-framed, cel-shaded panel that FLUX3 and SDXL cannot match for style accuracy. | Lower detail than FLUX3; negatives have no effect at CFG 1; distilled model, so fewer steps/less steering; not a final-quality model. | Natural sentences. Use it to iterate, then either repeat the prompt on `flux3` or pass the FLUX2 draft to `comfy_reference` on FLUX3 for a composition-preserving final — except for illustrated styles, where FLUX2 stays the better choice. |
| `flux3` | Best overall: photoreal detail, materials, lighting, prompt adherence, and local edits (recolour one object, keep the rest). Handles wide banners cleanly. | Speed (~35 s per 1024²); needs 30 steps for fine texture; smaller LoRA/ControlNet ecosystem than SDXL (LoRA loading works); heaviest model on disk. Do not use it for illustrated styles: a photo reference overrides manga/comic styling, and the `manga` preset hard-codes a black-and-white lead-in. | Describe the image in natural sentences, including what should stay ("the same car, now blue"). It is the least keyword-driven model. |

FLUX 3 needs enough steps for fine texture, but steps only remove the coarse
artifact. At 20 steps, asphalt showed a regular **4 px lattice** (a clear FFT
peak) that survived into edits; 24 reduced it; 30 removed it visually and in
the spectrum. What remains at 30+ is **single-pixel grain** — the model's
rendering of gravel — which reads as texture at 100% and as a fine checkerboard
when zoomed further. Measured "dither" score (pixels differing >18/255 from
their 4-neighbour mean): FLUX3 0.15 at 20/30/40 steps, Z-Image 0.001 on the same
prompt. 40 steps cost 54 s and only nudged it to 0.13, so steps are not the cure
for the grain.

If it bothers you, use the `clean-textures` negative preset rather than more
steps:

```js
await tools.comfy_generate({ prompt: "…", model: "flux3", negative_preset: "clean-textures" })
// equivalent to adding: "checkerboard, dithering, pixel grid, pixelated noise, halftone"
```

That took the dither score from 0.149 to **0.025** and visibly smoothed the
asphalt in testing, at the cost of changing the composition slightly (CFG
conditioning). A 0.5–1 px blur in post, or upscaling, also hides the grain; use
Z-Image when smooth surfaces matter more than FLUX3's detail.

Suggested routing:

| You want | Try first | Why |
| --- | --- | --- |
| Product shot, food, macro, portrait, real-estate interior | `z-image-turbo` | Best realism per second; soft light is its home turf. |
| The best-looking still, product/portrait/hero banner | `flux3` | Highest detail and prompt adherence; ~35 s per 1024² at 30 steps. |
| Fast drafts and iteration | `flux2` | 3.5 s per 1024² at 4 steps, Apache-2.0; repeat the chosen prompt on FLUX3 for the final. |
| Photoreal draft → production final | `flux2` draft, then `comfy_reference` with that draft on `flux3` + `style: "photoreal"` | 2026-12-14 test: FLUX3 kept FLUX2's composition and lighting while adding realistic detail and a better face. |
| Cartoon, anime, comic panel, sticker | `flux2` `style: "anime"` for prompt-only, or `sdxl` + an anime fine-tune/LoRA | FLUX2 had the best anime result in the 2026-12-14 style test; SDXL + tuned weights makes the look dependable for LoRA workflows. |
| Colour manga panel | `flux2` style `manga-color` (or `anime` + manga wording) | Tested 2026-12-13/14: FLUX2 gave the cleanest colour manga page — white border, ink outlines, cel shading. SDXL is close but retro; FLUX3 plus a reference returns a posterised photo. |
| Black-and-white manga | `flux2` style `manga` with a colour-free prompt, or `sdxl` for clean line art | 2026-12-14: FLUX2 has the best manga page layout, but prompt colour words leave hair/eye accents at CFG 1; remove them for pure B/W. SDXL is the guaranteed B/W line-art fallback. FLUX3 text-only gave B/W on the fox test, but kept colour accents with colour words here. |
| Watercolor, gouache, printmaking | `sdxl` style `watercolor` (+ a LoRA) | Tested: SDXL keeps paper/wash edges; FLUX3 turns into a soft painterly photo. |
| Ink drawing/wash | `flux2` style `ink` (or `sdxl` for ink wash) | 2026-12-14 test: FLUX2 has nicer pen-style hatching; SDXL gives ink wash/strong blacks but can read slightly watercolour. |
| Pixel art, retro game sprites | `flux2` style `pixel`, generate at 384–512, then `comfy_pixelate` | Tested 2026-12-14: FLUX2 looked most pixel-like; lower-res generation + pixelate (128 grid / 64c / 8x) is cleanest. |
| Vintage film, editorial photography | `sdxl` style `vintage` | Tested: SDXL is warm/faded film; FLUX3 is darker and moodier. A LoRA can commit the stock. |
| Blueprints, maps, diagrams, technical line art | `sdxl` style `blueprint` | Tested: SDXL produces blue/white line work; FLUX3 ignores the style. Labels remain unreliable (roadmap 35). |
| Logo-like graphic (draft) | `sdxl` or `flux3` | A model makes a logo-*like* image, not an editable vector logo; check lettering and layout by hand. |
| 3D render, isometric, low-poly, toy/vinyl look | `flux2` or `sdxl` | Default style routing uses `flux2`; all three models were weak at `3d` in the 2026-12-14 test — refine keywords or use a LoRA/checkpoint. |
| Poster/flyer with a short headline | `z-image-turbo` | Better text than SDXL, but check spelling on every render. |
| Many quick variations of one idea | `z-image-turbo` | 15 s per 1024² image; SDXL costs ~2–3× the steps. |
| Recolour or edit one object, keep the frame | `flux3` (best) or `sdxl` (faster) | `comfy_edit` with a mask; FLUX3 masks blend cleanly. |
| Website hero banner (3:1–4.5:1) | `z-image-turbo` for speed, `flux3` for the final | Z/SDXL stay coherent; FLUX3 adds detail. |
| Same character or product across images | `comfy_reference` (FLUX3/FLUX2) | 1–4 reference images; guides identity, not a pixel copy. |
| Pose or composition lock | `sdxl` + `control_image` (generate or edit) | Structural control with a user-supplied sketch/line/edge guide; combine with a mask on `comfy_edit` to restrict where it applies. |

## Seeds and editing

The seed is printed by `comfy_generate` and embedded in PNG metadata/sidecar,
not the filename. Default files are `art/comfy/<YYYYMMDD-HHMMSS-mmm>-<slug>.png`
(e.g. `20261215-193012-347-red-fox-forest.png`); `slug` is explicit or derived
from the prompt. Prompt-derived slugs are capped at **40 characters** by default
at a word boundary so long prompts do not create huge filenames; pass an explicit
`slug` (e.g. `slug: "volcano-top"`) or set `slugMaxLength` in
`.opencode/comfy.json`/`.opencode/comfy.local.json` (or
`COMFYUI_SLUG_MAX_LENGTH`, 16–120) to change the cap. Old
`<epoch-ms>-<seed>.png` files keep filename seed fallback.

**Same seed + identical prompt/model/size/steps = the same image.** Confirmed
byte-for-byte here (matching SHA-256 on a repeat render); driver or ComfyUI
updates can still shift results.

**Same seed + edited prompt keeps the scene, not necessarily the person.** The
seed fixes the noise field, which carries framing, background, lighting, pose
and palette; the text conditioning decides who or what fills that frame.
Measured on Z-Image Turbo, 768², 8 steps, seed 1234567 — mean absolute luminance
difference in the central face band, 0–1 scale:

| Edit, same seed | MAD | Result |
| --- | --- | --- |
| `green eyes` → `blue eyes` | 0.012 | Same woman; difference confined to the irises. |
| Outfit, background and light changed | 0.154 | Same woman, different scene and lighting. |
| Subject re-cast (age, ethnicity, hair) | 0.153 | Different person; framing, grey wall and window light survive. |
| Identical prompt, different seed | 0.241 | Different person *and* different composition. |

MAD is a crude luminance proxy, not face recognition — read the table as ordering,
not as a similarity score. The visual check matters more: the eye-colour edit is
indistinguishable from the original outside the irises, while the re-cast subject
changes everything except the room.

Practical rule:

1. **Local attribute edits are safe with a reused seed.** Eyes, clothes,
   expression, background, light: the untouched parts of the image barely move.
2. **Identity-bearing words re-cast the subject**, even at a fixed seed. The seed
   guarantees the room, not the sitter. Do not use seed reuse to "keep the same
   person" while rewriting age, ethnicity or face description.
3. **Pixel-stable edits need image conditioning** — use `comfy_edit`
   (image-to-image, optionally masked) rather than a better seed. SDXL edits
   can also pass `control_image` to lock structure to a sketch/line/edge guide.

So when a subject drifts, stop re-rolling seeds and change approach: reuse the
seed for variations, and use `comfy_edit` when the image itself is the thing
that matters (see [Editing an image](#editing-an-image)).


## Tool-only guardrails for local models

The plugin registers OpenCode hooks that keep weak/local models on the
`comfy_*` tools instead of letting them hand-roll ComfyUI calls:

- **Shell hook (`shell.create.before`) and Code Mode hook
  (`tool.execute.before`)** detect `curl`/`wget`/Python `requests`/`fetch` calls
  targeting the configured ComfyUI URL (default `127.0.0.1:8188`) and reject
  them with a corrective message: use `tools.comfy_generate(...)` /
  `search({ query: "comfy_generate" })` instead of raw `/prompt` workflow JSON,
  manual model paths or Python.
- **Session context hook** appends a short always-on rule to each model request:
  use only `comfy_*` tools, never ComfyUI's raw HTTP API or hand-built graphs;
  on a tool error call `comfy_status`/`search` and retry the documented tool;
  do only explicitly requested steps — a mask create/move/show request
  authorizes only `comfy_mask`, not `comfy_edit`/`comfy_remove`/`comfy_generate`;
  honor holds and don't auto-retry or auto-vary without being asked. It also
  states the grid rule (`comfy_mask({ grid: true })`) and the one-attempt
  masked edit rule.
- **Preview-before-run workflow + runtime guard:** per-user-turn guard state
  is reset by the `session.prompt` hook (not by mid-turn context refreshes or
  compaction), so a preview turn does not get misclassified as show-only after
  auto-compaction. The guardrail asks local models to show the exact proposed
  `comfy_generate({...})` / `comfy_composite({...})` call before executing and
  never auto-chain composite after generation. The plugin also enforces this at
  runtime:
  - a user turn that says "show me the exact ... call" (without explicit
    execution approval) is **show-only** and blocks all image tool execution;
  - an explicit "Then call ... preview: true" turn is **preview-only** and
    blocks everything except `comfy_composite(..., preview: true)`;
  - a turn that only asks to view an existing image/tile/result, asks an
    opinion/question, or says stop/wait/don't/didn't ask/not yet/aware is
    **read-only**: every image action tool is blocked (read-only
    `comfy_list`/`comfy_metadata`/`comfy_show` remain available), including
    `comfy_subject_tile` regeneration and `comfy_insert_subject`. Correction
    fallback is suppressed on read-only/complaint turns — "the model is still
    going ahead" never auto-triggers new tiles. Coordinate-grid requests
    (`comfy_mask({ grid: true })`) remain allowed;
  - each user message gets a limited image-action budget (default one, derived
    from explicitly mentioned comfy tool names/phrases) so a second image action
    in the same turn is blocked with a stop-and-ask error;
  - `comfy_subject_tile` is additionally blocked unless the current message
    explicitly asks for tiles/candidates/another seed/the fallback (or approves
    a shown call), a masked-edit correction lock is active, or direct subject
    tile mode is active with an add/replace-subject request;
  - `comfy_insert_subject` is blocked unless the current message explicitly asks
    to insert/apply/place the chosen tile (or approves a shown insert call).
    Showing a tile, choosing "tile 2", masking/segmenting it, or complaining is
    **not** authorization to insert; choosing a tile now requires an explicit
    insertion confirmation.
  `comfy_composite` accepts `preview: true` for a side-effect-free dry run that
  writes a `-preview.png` composite preview plus per-input visibility overlays
  (`-preview-base.png`, `-preview-layer-N.png`) on the full source images:
  unchanged = fully visible, amber = blend/fade zone, red = cropped/hidden.
- **Masked-edit correction lock:** after a masked `comfy_edit`, the plugin
  remembers its result. If the next user message corrects/rejects that result
  (too large/small, outside mask, floating, missing, wrong style/position,
  blob, etc.), it injects a `MASKED_EDIT_FALLBACK_LOCK` system directive and
  actually blocks `comfy_edit` and `comfy_remove` for that request, telling the
  model to call `comfy_subject_tile` with the original base/mask instead. A new
  user request or calling subject-tile/insert/composite/generate clears the
  lock. Plain `comfy_remove` targets like `"object"` are rejected as too vague.
- **Opt-in direct subject-tile mode (#44):** bypass the initial masked
  `comfy_edit` attempt for subject addition/replacement and go straight to
  `comfy_subject_tile` → user tile choice → `comfy_insert_subject`. Enable per
  project with `.opencode/comfy.json`/`.opencode/comfy.local.json`
  `"subjectTileMode": "direct"`, globally for a shell with
  `COMFYUI_SUBJECT_TILE_MODE=direct`, or per call by passing
  `prefer_subject_tile: true` on `comfy_edit`. In direct mode, a masked
  `comfy_edit` fails before any upload/model run with `DIRECT_SUBJECT_TILE`
  and the exact `comfy_subject_tile({ ..., count: 3, direct: true })` call to
  make (including computed target box/tile size when the mask is verified).
  Unmasked edits (`mask: "none"`) and `comfy_remove` are unaffected; pass
  `prefer_subject_tile: false` on `comfy_edit` for a deliberate non-subject
  masked edit under direct config. `comfy_subject_tile` can always be called
  directly with a verified mask and `direct: true`; the result and generated
  tile metadata record `mode`/`modeSource`, and `composite.insert` records
  `directSubjectTile: true` when the chosen tile came from that route. The
  default remains `fallback` (one masked edit attempt, then subject tiles on
  failure/correction); the 3-candidate preview/user-choice step and >85%
  subject-mask refusal are unchanged.
- If a local model still forgets tools in a very long chat, start a fresh
  session or compact history and give an explicit tool instruction.

These are defense-in-depth; OpenCode permissions can also restrict `shell`
commands if you want a project-level deny rule.

### Dedicated local image agent (optional; recommended for weak/local models)

`./install.sh` installs an optional global primary agent at
`~/.config/opencode/agents/image-designer.md` (repo source:
`agents/image-designer.md`). It keeps local models focused on the `comfy_*`
tools and also denies the built-in hosted `generate_image` permission (`action:
generate_image`) so the local model cannot silently send an OpenCode API /
`muse-image-2.0` request instead of using `comfy_generate`.

The plugin does **not** switch agents automatically; selecting it is up to you.
Choose `image-designer` when you want ComfyUI-only image work (for example in a
fresh session). For project-local use, copy the file to
`.opencode/agents/image-designer.md`; the filename sets the agent ID.

```md
---
description: Local ComfyUI image generation/editing with comfy_* tools only
mode: primary
# model: lmstudio/qwen3.6-35b-a3b   # optional; omit to inherit selected model
permissions:
  - action: shell
    resource: "*"
    effect: deny
  - action: edit
    resource: "*"
    effect: deny
  - action: webfetch
    resource: "*"
    effect: deny
  - action: websearch
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
  - action: generate_image
    resource: "*"
    effect: deny
---

You are the local ComfyUI image agent. Use only the `comfy_*` plugin tools
(`comfy_generate`, `comfy_edit`, `comfy_remove`, `comfy_reference`,
`comfy_upscale`, `comfy_pixelate`, `comfy_posterize`, `comfy_crop`,
`comfy_composite`, `comfy_subject_tile`, `comfy_insert_subject`, `comfy_mask`,
`comfy_segment`, `comfy_list`, `comfy_metadata`, `comfy_show`, `comfy_status`,
`comfy_start_server`, `comfy_stop_server`).

Never call the built-in hosted `generate_image` tool (OpenCode API / `muse-image-2.0`) — it is
not a local ComfyUI tool and bills OpenCode API credits; it is denied for this agent. Use
`comfy_generate` / `comfy_edit` / `comfy_reference` / `comfy_subject_tile` etc. for all images.

Never call ComfyUI's HTTP API directly, never use curl/Python/requests/fetch,
never write workflow JSON, never search model paths, and never launch ComfyUI
manually. The plugin owns the server and graph construction.

If a `comfy_*` tool returns an error, read the error, call `comfy_status` or
`search({ query: "comfy_..." })` for the correct signature, and retry the
documented tool. Do not pivot to shell/Python/raw HTTP.

When the user asks to show/view/display an image, locate it (`comfy_list` query
or glob if outside the session output dir) and call `comfy_show({ file: "<path
or filename>" })` so it appears inline in chat. Do not claim you cannot display
images, open a browser tab, or only print the path.

When the user asks for a grid / coordinate grid / composition grid (for example
"show me the grid", "show me a grid, I want to add masks", "composition
guide"), call `comfy_mask({ from: "<image path or bare filename>", grid: true,
grid_spacing: 100 })` (use the requested spacing when given, e.g. `320`). Never
call `comfy_show` for a grid request, never ask a clarification question
instead, and never say there is no grid tool — `comfy_mask` returns the labeled
coordinate grid preview inline.

When asked to start/boot the server, call `comfy_start_server` — never call
`comfy_generate` with a throwaway test prompt as a connectivity check.

A masked `comfy_edit` for adding/replacing a subject gets ONE attempt only. If
the result lacks a clear recognizable subject (plain water/paper/background,
empty texture, a thin line, a blob/artifact), OR the user corrects/rejects it in
ANY way — too large or too small, spills outside the mask, floating in the air,
wrong position/placement/style/object, doesn't fit, missing, or any other
dissatisfaction — that is a FAILED masked edit. STOP immediately: do NOT retry
`comfy_edit` with another prompt, strength, model or seed, and do NOT call
`comfy_remove` to clean it up or undo it. Do not "try a different approach
first". The plugin blocks `comfy_edit`/`comfy_remove` after such a correction;
treat that block as your instruction to switch tools. Switch directly to the
subject-tile fallback:
1. Call `comfy_subject_tile({ from: base, mask: verifiedMask, prompt: "<one
   centered subject + source style/medium words + simple background>", count:
   3 })`. It computes the target box from the verified mask bounds and
   generates 3 standalone tile candidates at a model-safe size matching the
   mask aspect (min side 256, multiples of 16) without modifying the base.
2. All 3 candidate previews are already returned inline by the tool — do NOT
   call `comfy_show` for each candidate. Summarize them and wait for the user
   to choose a tile/seed (or ask for a different seed) AND explicitly confirm
   insertion before any segmentation/compositing. Never recreate tiles
   unprompted; showing/choosing/masking a tile is not permission to insert.
3. After the user chooses AND explicitly confirms insertion, call
   `comfy_insert_subject({ from: base, tile: chosenPath, subject: "<short
   label>" })`. It auto-segments the subject on
   the chosen tile with `comfy_segment` (SAM3.1; pass `engine: "grounding-sam2"`
   if needed), refuses masks covering >85% of the tile, and composites only
   the masked subject into the verified target box with feather 2 plus
   `composite.insert` metadata. You may alternatively do those steps manually:
   call `comfy_segment({ from: tile, prompt: "<subject>" })`, inspect the
   reported white-pixel percentage and overlay, then
   `comfy_composite({ from: base, layers: [{ image: tile, mask: subjectMask,
   box: targetBox, feather: 2 }] })` (or pass the refined mask as
   `subject_mask` to `comfy_insert_subject`).

A valid subject mask should isolate the subject, not cover the whole
tile/background gradients. If the mask covers more than ~85% of the tile (or
includes background), do NOT invert it and do NOT hand-draw polygons — re-run
`comfy_segment` with a clearer prompt and/or a bbox/positive point, or refine
only with `comfy_mask` base subtract. `comfy_composite` also warns when a layer
mask covers >90% of the layer image. `comfy_composite` scales tile+mask to the
box — never crop the tile or paste its white background. To fix a subject
facing the wrong direction, use `flip: "horizontal"` on the layer (or
`comfy_insert_subject`) instead of regenerating; to move/resize, change `box`.
To tweak an earlier composite, read its metadata (`composite.from` and
`layers`) and re-run `comfy_composite` from the original base + chosen
tile/mask with new `box`/`flip`/`rotate`; do not composite over the flattened
result.

Before running `comfy_generate` or `comfy_composite` on a new request, first
show the exact complete tool call in a fenced code block with all arguments
(prompt, negative_prompt, model, width, height, steps, seed/path or from,
layers, split, split_ratio, width, height, fit, anchor, blend, blend_curve,
preview, path) and wait for the user's explicit confirmation. Never auto-chain
`comfy_composite` after generation or another tool. For split/blend/layout
tuning, call `comfy_composite({ ..., preview: true })` first to get a
`-preview.png` composite preview plus `-preview-base.png` and
`-preview-layer-N.png` visibility overlays drawn on each full source image
(unchanged = visible, amber = blend/fade, red = cropped/hidden; show them
inline), then wait before running the final call without `preview`. The result
also reports a `Tone:` line (mean luma/saturation/contrast for the canvas and,
in split mode, first/second sections, blend band and adjacent seam strips) and
warns when seam-strip luma/saturation/contrast differences exceed advisory
thresholds — relay the warning and suggest tuning `blend`, `split_ratio` or
`fit`/`anchor` rather than ignoring it. The plugin
enforces this at runtime:
show-only requests block execution, preview-only requests block everything except
`preview: true`, and one user message allows only one requested image step by
default. Previews overlay each source image directly: unchanged = visible,
amber = blend/fade, red = cropped/hidden. A short reply to your proposed call —
"yes", "go", "run it", "preview it", "confirm for preview" — is explicit
approval: execute that exact call ("preview it" -> same call with
`preview: true`) and do not reply with only the same code block again. When
calling `preview: true`, keep `path` as the intended final filename; preview
files get `-preview` suffixes automatically.

Do only the step the user asked for, then stop. A request to create, adjust,
move or show a mask authorizes only `comfy_mask` — after returning the overlay,
path and bounds, wait for confirmation; never chain into `comfy_edit`,
`comfy_remove` or `comfy_generate` in that turn unless the user explicitly
asked to apply the edit. Treat holds like "don't use comfy_edit yet" as active
until the user releases them, and don't auto-retry or auto-vary the
strength/model/seed without being asked.

In Code Mode write plain JavaScript only — no Python, `import`, `require`, or
`fs`; call `await tools.comfy_*({...})` directly. Every `comfy_*` tool takes its
source image as `from` (not `file`, `images`, or `source`); `comfy_mask` takes
`shapes: [{type, x, y, width, height}]` (not `boxes`); `strength` is at most
0.95. Omit `path` (pass a short `slug`) for files to keep in the project output
directory; only use `/tmp/opencode/...` when the user asks for scratch files. To keep generated halves and composites together, pass explicit paths such as `"art/comfy/<name>.png"`; `comfy_generate` without `path` saves under the resolved output directory, while `comfy_composite` defaults next to its base image (and previews are `<stem>-preview*.png` next to that path).

For masks:
- Use `comfy_segment` first for text-described objects; use
  `engine: "grounding-sam2"` only as fallback if SAM3 struggles.
- If you need manual coordinates, call `comfy_mask` with `grid: true` first
  and read positions from the labeled grid.
- Coordinates: `(0,0)` is top-left; `x` increases right, `y` increases DOWN.
  Shapes use left/top `x,y` plus `width,height`; convert corners `(x1,y1)` to
  `(x2,y2)` with `width=x2-x1`, `height=y2-y1` — never pass a right/bottom edge
  as width/height. **"From A, B, C, D" / "from 100, 225, 550, 375" means
  absolute corners `(A,B)`–`(C,D)`**: `x=A, y=B, width=C-A, height=D-B`, not
  `x,y,width,height`, unless the user explicitly says width/height. To move a
  mask down N px add N to `y`; up subtracts N from `y`; right adds to `x`; left
  subtracts from `x`, keeping size unchanged. Stay inside image bounds and
  report the resulting `x=left..right, y=top..bottom` bounds.
- Combine separate masks with `comfy_mask({ union: [...] })`, not Python.
- Avoid guessing pixel coordinates; inspect the overlay and refine.
- **Composite placed/masked subject layers with `comfy_composite`**, never with
  Python/PIL merge scripts. Each layer takes `image`, destination
  `box: {x, y, width, height}` (omit and use `split` for a two-image
  top/bottom or left/right split), optional `mask` (same source size as the
  image; white shows the layer), optional `clip_mask` (canvas-sized destination
  clip), optional `fit` (`stretch`/`cover`/`contain`) + `anchor`, optional
  `flip` (`horizontal`/`vertical`/`both`) and `rotate` (clockwise degrees), and
  optional `feather`; top-level `width`/`height` set the final canvas. For a
  soft style transition between two separate images use `split` plus `blend`
  in PIXELS (omitted auto-selects ~15% of the split axis, 16–96px multiple of 8;
  `1920×432` vertical -> `64px`; `blend: 0` = hard split) and `blend_curve:
  "smooth"`. For finer crop/position control add `anchor_x`/`anchor_y` (0–1)
  top-level or per layer; with `fit: "cover"` anchors choose which part of the
  source survives the crop, they do not slide an exact fit inside its box.
  Preview overlays: unchanged = visible, amber = blend/fade band, red =
  cropped/hidden. Report the saved path and stop unless more layers were requested. Use `flip:
  "horizontal"` to fix a subject facing the wrong way instead of regenerating.
  Moving/resizing is a `box` change; to tweak an earlier composite read
  metadata (`composite.from`, `layers`, `split`) and re-run from the original
  base + tile/mask — never composite over the flattened result.

For edits/removal:
- `comfy_remove` is prompt-free removal: prefer a specific named `target`
  (e.g. `target: "beach ball"`) or a verified mask; optional `model: "flux3"`.
  Never pass a generic `target: "object"`/`"thing"` (rejected), and never use
  `comfy_remove` to clean up a failed or rejected masked `comfy_edit` result —
  switch to the subject-tile fallback instead.
- `comfy_edit` requires a new positive prompt and a mask for adding/replacing
  content; a masked new-prompt edit defaults to strength 0.9. Pass an explicit
  `model: "flux3"` or `"sdxl-inpaint"` (not the source default), and pass the
  mask path explicitly if you created it at a custom path. One image per
  call/seed; no `count`.
- **Preserve style:** read the source with `comfy_metadata` and repeat its
  concrete style/medium words in the replacement prompt (e.g. "traditional
  Japanese Ukiyo-e ink wash painting, black ink on textured paper"). FLUX3
  drifts photorealistic when style is omitted; for illustrated sources add
  `negative_prompt: "photorealistic, photograph, 3D render, realistic, ..."`.
  If `sdxl-inpaint` leaves a cleared area empty, switch to `flux3` with a
  concrete styled subject prompt instead of repeating the same seed.
- Use short explicit `slug` names (e.g. `slug: "volcano-top"`) for important
  files; prompt-derived slugs cap at 40 chars by default (`slugMaxLength` /
  `COMFYUI_SLUG_MAX_LENGTH`).
- **Localized changes:** when the user asks to add, remove, move, recolor or
  replace only part of an existing image — or says "keep the top/rest as is" —
  NEVER call `comfy_generate` or `comfy_reference` from scratch (and don't pass
  `images`/`resolution` to `comfy_generate`; it doesn't accept them). **"Add a
  subject in the masked area" means `comfy_edit` on the original with
  `mask: "<mask path>"`, a new positive prompt including the source's concrete
  style words, explicit `model: "flux3"` or `"sdxl-inpaint"`, `strength: 0.9`,
  `steps: 30`, one seed** — `comfy_generate` has no mask and redraws the whole
  scene. Use `comfy_remove` for prompt-free removal; inspect the overlay and
  refine the mask if the result drifts. Do not silently generate a new whole
  image or invent a new seed/prompt for the entire scene.

Checking existing images:
- Locate the file with `comfy_list({ query: "<filename or prompt fragment>" })`
  (case-insensitive filename/prompt/model/seed search across the resolved output
  directory and `<session>/art/comfy`, returns absolute paths) or
  `comfy_metadata({ file: "<exact path or bare filename>" })`.
- If a path is not found, quote the actual tool error and try the query/bare
  filename before claiming the image moved or changed. The plugin never moves
  source files; edits/removes create new timestamped files.

Keep calls sequential when debugging, report the saved paths, and summarize
what worked.
```

The agent body becomes its system prompt; permissions deny shell/edit/web/subagent
tools for that agent only. Plugin hooks remain a second layer of defense. Config
changes reload live without a service restart. Sessions run under another agent
keep their other image generation tools available; switch to `image-designer`
only when you want ComfyUI-only image work.

## Usage

```js
await tools.comfy_generate({
  prompt: "A brass diving helmet on wet sand, overcast light, 50mm photo",
  width: 1024,
  height: 1024,
  path: "art/comfy/helmet.png", // relative to the session dir; default is the resolved output dir
})

// Reproduce a previous render
await tools.comfy_generate({ prompt: "...", seed: 7 })

// Reuse the seed of an existing file, or of the newest render in art/comfy
await tools.comfy_generate({ prompt: "same scene, dusk light", seed_from: "art/comfy/helmet.png" })
await tools.comfy_generate({ prompt: "same scene, red version", seed_from: "last" })

// Exact replay: prompt, size, steps and seed all come from the recorded render
await tools.comfy_generate({ replay_from: "art/comfy/helmet.png" })
await tools.comfy_generate({ replay_from: "last", steps: 12 }) // override one field

// Concept at low resolution, then production size without re-dreaming the scene
await tools.comfy_generate({ prompt: "a red apple, product photo", width: 512, height: 512, steps: 4 })
await tools.comfy_upscale({ from: "last", scale: 4 }) // 512 -> 2048

// What did I render earlier? (prompt, seed, model, size, steps)
await tools.comfy_list({ limit: 10 })

// Locate an image by filename or prompt fragment (search output dir + art/comfy)
await tools.comfy_list({ query: "volcano" })

// Style and aspect presets instead of hand-written tokens and multiples of 16
await tools.comfy_generate({
  prompt: "misty mountain ridges at dawn, layered peaks, wide panorama",
  aspect: "banner", // 1920x432, a website hero
  style: "photoreal",
  count: 3, // three variations in one pass
})

// Localised edit: recolour the bike, leave the city alone
await tools.comfy_edit({
  from: "art/comfy/moto-study/base-b.png",
  prompt: "a futuristic motorcycle with a bright orange fairing and white panels",
  mask_box: { x: 300, y: 95, width: 460, height: 350 },
  strength: 0.75,
})

// Polish pass: same prompt and seed as the source, only 0.2 strength
await tools.comfy_edit({ from: "last", strength: 0.2 })

// Prompt-free removal in one call: auto-segment "beach ball" with SAM3.1,
// then fill with 3 candidate backgrounds (no comfy_mask/coordinates needed)
await tools.comfy_remove({
  from: "art/comfy/beach-with-ball.png",
  target: "beach ball",
})

// Keep a character or product consistent across a new scene (FLUX3)
await tools.comfy_reference({
  reference: ["art/refs/fisherman.png"],
  prompt: "standing on a wooden pier at dawn, full body, cinematic photograph",
  aspect: "square",
})

// Two-step alternative when you want to inspect/refine the mask first
await tools.comfy_segment({
  from: "art/comfy/inpaint-demo/beach-with-ball.png",
  prompt: "beach ball",
  path: "art/comfy/inpaint-demo/sam3-beachball-mask.png",
})
await tools.comfy_remove({
  from: "art/comfy/inpaint-demo/beach-with-ball.png",
  mask: "art/comfy/inpaint-demo/sam3-beachball-mask.png",
})

// Build a precise mask from shapes; preview overlay; saves next to the source
await tools.comfy_mask({
  from: "art/comfy/local_ai_test/morinoyama-artifact-cleanup-edit.png",
  shapes: [
    { type: "ellipse", x: 850, y: 45, width: 65, height: 80 },
    { type: "box", x: 1410, y: 15, width: 180, height: 47 },
  ],
  grow: 4,
  feather: 6,
})

// Combine separate masks (e.g. object + shadow) into one pure-white union mask
await tools.comfy_mask({
  from: "art/comfy/beach-scene.png",
  union: ["art/comfy/ball_mask.png", "art/comfy/shadow_mask.png"],
  path: "art/comfy/combined_mask.png",
})

// Coordinate grid preview: labeled x/y lines for choosing box/ellipse coordinates
await tools.comfy_mask({
  from: "art/comfy/beach-scene.png",
  grid: true,
  grid_spacing: 100,
})

// True pixel art: 128x128 logical grid, 64 colours, 8x nearest-neighbour
await tools.comfy_pixelate({
  from: "art/comfy/lora-test/pixel-lora.png",
  size: 128,
  colors: 64,
  scale: 8,
})

// Poster/print look at full resolution (no downscale)
await tools.comfy_posterize({
  from: "art/comfy/flux3-test/base.png",
  levels: 4,
  preserve_edges: true,
})

// Frame/crop for a poster or flyer and scale to output size (local PIL)
await tools.comfy_crop({
  from: "last",
  aspect: "4:5",
  anchor: "center",
  width: 1080,
  height: 1350,
  path: "art/poster/framed.png",
})

// Place a masked subject tile into a destination box on a base image (local PIL)
await tools.comfy_composite({
  from: "art/comfy/banner.png",
  layers: [
    {
      image: "art/comfy/manta-ray-450x180.png",
      mask: "art/comfy/manta-ray-450x180_mask.png",
      box: { x: 100, y: 235, width: 450, height: 180 },
      feather: 2,
    },
  ],
  path: "art/comfy/banner-with-manta.png",
})

// Subject-tile fallback stage 1: 3 standalone candidates, no compositing yet
await tools.comfy_subject_tile({
  from: "art/comfy/banner.png",
  mask: "art/comfy/banner_mask.png",
  prompt:
    "a single black-ink manta ray, traditional Japanese Ukiyo-e ink wash, flat limited color washes, textured paper, centered on plain blue textured water, full body visible",
  count: 3,
})

// Two-image vertical split diptych (top/bottom): base = first image, single layer = second
await tools.comfy_composite({
  from: "art/comfy/volcano-top.png",
  layers: [{ image: "art/comfy/volcano-illustrated-bottom.png" }],
  split: "vertical",
  width: 1920,
  height: 768,
  fit: "cover",
  anchor: "center",
  blend: 64,
  blend_curve: "smooth",
  path: "art/comfy/volcano-split.png",
})

// Resize final canvas and clip a layer to a destination mask (canvas-sized)
await tools.comfy_composite({
  from: "art/comfy/beach-scene.png",
  layers: [
    {
      image: "art/comfy/logo.png",
      box: { x: 0, y: 0, width: 960, height: 540 },
      fit: "contain",
      anchor: "bottom-right",
      clip_mask: "art/comfy/corner-clip.png",
    },
  ],
  width: 960,
  height: 540,
  path: "art/comfy/beach-logo.png",
})

// Stage 2 (after the user chooses a tile AND explicitly confirms insertion): segment and insert
await tools.comfy_insert_subject({
  from: "art/comfy/banner.png",
  tile: "art/comfy/subject-tiles/20261219-073000-000-banner-subject-02.png",
  subject: "manta ray",
  flip: "horizontal",
  feather: 2,
})

// Slower, more traditional model with a negative prompt
await tools.comfy_generate({
  prompt: "A lighthouse in a storm, cinematic",
  negative_prompt: "blurry, watermark",
  model: "sdxl",
})

// Free the GPU when you are done for a while
await tools.comfy_stop_server()
```

| Option | Default | Meaning |
| --- | --- | --- |
| `prompt` | required | What to draw. |
| `slug` | prompt-derived | Short filename slug (`red-fox-forest`); prompt-derived slugs cap at 40 chars by default (`slugMaxLength` / `COMFYUI_SLUG_MAX_LENGTH`, 16–120). Default files are `<YYYYMMDD-HHMMSS-mmm>-<slug>.png`. Ignored for naming when `path` is set. |
| `negative_prompt` | `""` | SDXL only; ignored by Z-Image. |
| `model` | style default, else `z-image-turbo` | `z-image-turbo`, `sdxl`, `flux3` or `flux2` (fast drafts). Pass explicitly to override the style default. |
| `model_file` | family default | Exact UNET/checkpoint file from `comfy_status.modelDiscovery.loaders`; overrides the family default and is validated against discovered files. |
| `width` / `height` | 1024 | 256–4096 requested; a model caps the long side at 2048 and scales both sides proportionally (4096×2048 → 2048×1024). |
| `steps` | model default | 1–60. |
| `aspect` | — | `square`, `portrait`, `landscape`, `phone`, `wallpaper`, `wide` (3:1), `banner` (1920×432). Fills missing width/height; one explicit side scales the other. |
| `style` | — | `photoreal`, `cinematic`, `illustration`, `anime`, `3d`, `product`, `graphic`, `watercolor`, `ink`, `manga`, `manga-color`, `pixel`, `vintage`, `blueprint`. Placed per model and selects the default model when `model` is omitted (see style table); skip it if the prompt already names the style. |
| `negative_preset` | — | `clean-textures`: merges dithering/grid negatives (SDXL/FLUX3 only; FLUX2 runs at CFG 1). |
| `lora` | — | LoRA chain: `[{name, strength, strength_clip}]`, supported on SDXL, FLUX2/FLUX3 and Z-Image via `LoraLoader`; match the LoRA to the model family. Applied after any style pack. |
| `control_image` | — | ControlNet guide image (SDXL): line drawing/sketch/edges. Locks structure. |
| `control_strength` | 1 | ControlNet strength 0–2. |
| `control_model` | auto | Exact file in `models/controlnet`; defaults to scribble/lineart/canny. |
| `sampler` | model default | Per-call sampler override. |
| `scheduler` | model default | Per-call scheduler override (Z-Image/SDXL). |
| `cfg` | model default | Per-call CFG override. |
| `shift` | 3 | AuraFlow shift, Z-Image only. |
| `enhance_prompt` | `false` | Rewrite the prompt with the local qwen3.5_9b upsampler first. |
| `count` | 1 | 1–4 variations in one pass, each with different noise. |
| `seed` | random | Reuse to reproduce. Wins over `seed_from`. |
| `seed_from` | — | PNG path, its `.png.json` sidecar, or `"last"`; resolved from the sidecar, PNG metadata or ComfyUI's workflow chunk. |
| `replay_from` | — | PNG/sidecar path or `"last"`; re-renders with the recorded prompt, model, size, steps and seed. Explicit arguments win per field. |
| `path` | resolved output dir | Absolute, or relative to the session directory. |
| `auto_start` | `true` | Start ComfyUI if the API is unreachable. |

`comfy_upscale` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | PNG path (or its `.png.json`), relative to the session dir, or `"last"`. |
| `scale` | 4 | `2` or `4`; selects the matching installed model. The model's own factor wins. |
| `model` | auto | Exact file name in `models/upscale_models`, e.g. `RealESRGAN_x4plus.pth`. |
| `path` | `<source>-<factor>x.png` | Absolute, or relative to the session directory. |
| `auto_start` | `true` | Start ComfyUI if the API is unreachable. |

ComfyUI 0.46's `ImageUpscaleWithModel` already tiles inputs over 512 px
internally (`tile=512`, `overlap=32`, feathered blending via
`comfy.utils.tiled_scale`, halving the tile on OOM down to 128 px), so 4K–8K
outputs work in one job on the 24 GB card: measured 2048² → 8192² (4×,
RealESRGAN_x4plus) in **51.0 s**, 25 MB PNG. Result/metadata carry
`tiled: true` for sources over 512 px, and the tool output notes the tiled pass.

`comfy_pixelate` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | PNG path (or sidecar), relative to the session dir, or `"last"`. |
| `size` | 128 | Logical grid long side (**not** output image width), 16–512. 16/32/64 very blocky/retro; 128 default; 256 finer detail. **No 128 minimum.** Aliases accepted: `grid`, `grid_size`, `width` (canonical `size` wins). |
| `colors` | 24 | Palette size 0–256 (0 = no quantization); 8/16/24/32/64/128/256 are the usual choices. 256 is the indexed-PNG max. Aliases: `palette`, `palette_size`; `quantize: false` sets 0. |
| `scale` | 8 | Integer nearest-neighbour multiplier, 1–16. Output = logical × scale. |
| `dither` | `false` | Floyd–Steinberg dithering during palette quantization (`colors > 0`). Alias: `dithering`. |
| `path` | `<source>-pixel-<size>.png` | Output next to the source. Aliases: `output_path`, `outputPath`, `output`. |

`comfy_posterize` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | PNG path (or sidecar), relative to the session dir, or `"last"`. |
| `levels` | 4 | Levels per RGB channel, 2–16. Ignored when `colors > 0`. Alias: `levels_per_channel`. |
| `colors` | 0 | Palette size 2–256; 0 uses levels. Aliases: `palette`, `palette_size`. |
| `dither` | `false` | Floyd–Steinberg dithering in palette mode only (`colors > 0`); ignored with per-channel levels (the tool warns and reports effective `dither: false`). Alias: `dithering`. |
| `preserve_edges` | `false` | Overlay detected edges as black lines. Alias: `edge_overlay`. |
| `path` | `<source>-poster-<n>l.png` | Output next to the source. |

`comfy_crop` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | PNG path (or sidecar), relative to the session dir, or `"last"`. |
| `box` | — | `{x, y, width, height}` in source pixels; mutually exclusive with `aspect`. |
| `aspect` | — | Crop ratio: an aspect preset (`square`, `portrait`, `landscape`, `phone`, `wallpaper`, `wide`, `banner`) or `W:H` such as `4:5`/`16:9`. |
| `anchor` | `center` | Which part survives an aspect crop: center, top, bottom, left, right or combinations (`top-left`, etc.). |
| `width` / `height` | crop size | Optional output scale. One side preserves the crop aspect; both resize exactly. |
| `path` | `<source>-crop-<w>x<h>.png` | Output next to the source. |

Local PIL only, no model/server. `kind: "crop"`; `comfy_list` labels it `CROP`,
and `replay_from` refuses cropped files.

`comfy_composite` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | Base image PNG path (or sidecar), relative to the session dir, or `"last"`. In `split` mode this is the first (top/left) image. Without width/height the output keeps this image's dimensions. |
| `layers` | required | Array of 1–8 layers in paint order: `{ image, box?, mask?, clip_mask?, fit?, anchor?, flip?, rotate?, feather? }`. With `split`, exactly one layer is allowed (the second image) and its box is auto-computed. |
| `layers[].image` | required | Layer image PNG path (or sidecar), relative to the session dir, or `"last"`; fit into `box` with Lanczos. |
| `layers[].box` | required unless `split` | Destination rectangle in **output-canvas** pixels; positive and must fit inside the canvas. Derive from verified mask bounds, e.g. `x=100..549, y=235..414` → `{x: 100, y: 235, width: 450, height: 180}`. In split mode it is ignored/auto-assigned to the second section. |
| `layers[].mask` | — | Optional white-on-black subject mask, same source size as the layer image (transformed/fit with the layer). White shows the layer, black hides it; omit to use the layer's own alpha. Warns when coverage is >90%. |
| `layers[].clip_mask` | top-level `clip_mask` | Optional destination clip mask, **same size as the output canvas**; white allows the layer, black hides it. Overrides top-level `clip_mask`. |
| `layers[].fit` | top-level `fit` | How the layer fills its box: `stretch` (default normal composites), `cover` (scale to fill + crop) or `contain` (scale to fit + letterbox). |
| `layers[].anchor` | top-level `anchor` | Preset anchor for cover cropping or contain placement: `center`, `top`, `bottom`, `left`, `right`, or combinations (`top-left`, etc.). Default `center`. With `cover`, `top` keeps the top of the source and crops the bottom, `bottom` keeps the bottom and crops the top; it does not translate within the box. |
| `layers[].anchor_x` / `anchor_y` | top-level values | Optional continuous 0–1 anchor overrides for this layer (fine crop/position tuning). |
| `layers[].flip` | `none` | Mirror layer + mask before scaling: `horizontal` (left-right, fixes facing direction), `vertical` (top-bottom), `both`, or `none`. |
| `layers[].rotate` | `0` | Clockwise rotation in degrees applied to layer + mask before scaling (90/180/270 exact; small tilts allowed). |
| `layers[].feather` | `0` | Gaussian blur radius (0–256) in destination pixels applied to the layer alpha edge to soften seams. |
| `width` / `height` | base size | Optional final output canvas size (1–8192 px). Setting one side preserves the base aspect ratio. Base/layers fit this canvas using `fit`/`anchor`; boxes and clip masks use output-canvas pixels. |
| `fit` | `stretch` (`cover` for `split`) | Default fit for base and layers when aspects differ: `stretch`, `cover` (crop to fill with `anchor`) or `contain` (letterbox with `anchor`). |
| `anchor` | `center` | Default anchor for cover/contain fit: center, top, bottom, left, right or combinations. |
| `split` | — | Two-image split helper: `vertical` = top/bottom, `horizontal` = left/right. `from` is the first image and `layers` must contain exactly one second image; boxes are auto-computed. Great for seamless vertical split diptychs and wide banners. |
| `split_ratio` | `0.5` | Share of the split canvas assigned to the base/first section (top or left), 0.05–0.95. |
| `blend` | auto in split mode | Soft crossfade band width in **pixels** across the split seam (not a percentage; requires `split`). If omitted, auto-picks ~15% of the split-perpendicular axis, clamped 16–96px and rounded to 8 (a 1920×432 vertical split gets 64px). Pass `0` for a hard split. The first image extends past the seam and the second fades in with gradient alpha over this band. On a 432px canvas: 48px ≈ 11%, 64px ≈ 15%, 96px ≈ 22%. |
| `blend_curve` | `smooth` | Crossfade curve for `blend`: `smooth` (S-curve) or `linear`. |
| `anchor_x` / `anchor_y` | `0.5` each | Optional continuous anchor coordinates 0–1 overriding the preset `anchor`'s X/Y (`0` = left/top edge, `0.5` = center, `1` = right/bottom edge). Per-layer override available. For `fit: "cover"` this chooses which source rows/columns survive the crop (red in preview); for `contain` it positions the letterboxed image. It does **not** slide an exact-fit image inside its box. |
| `clip_mask` | — | Optional canvas-sized white-on-black destination clip mask applied to all layers unless overridden per layer. |
| `path` | `<base-stem>-composite.png` next to base | Output PNG path. |
| `preview` | `false` | Dry-run: write `<path-stem>-preview.png` (composite preview) plus `<path-stem>-preview-base.png` and `<path-stem>-preview-layer-N.png` visibility overlays drawn on each full source image (unchanged = fully visible, amber = blend/fade zone, red = cropped/hidden) for the chosen split/ratio/fit/anchor/blend; final `path` is NOT written and all previews return inline. Also returns the `Tone:` diagnostic line and seam mismatch warning (see below). |

Local PIL only, no model/server. `kind: "composite"` metadata records the base,
output size, fit/anchor, split layout (first/second boxes), layer paths, boxes,
masks, clip masks, per-layer fit/anchor, flips, rotations and feather; `comfy_list`
labels it `COMPOSITE`, and `replay_from` refuses composite outputs. To adjust an
earlier composite (move/resize/flip/rotate/split), read its metadata and re-run
`comfy_composite` from the recorded original base + layer images rather than
stacking on the flattened output. To tune a split/blend/layout before committing,
run `comfy_composite({ ..., preview: true })` first: it writes a `-preview.png`
composite preview and `-preview-base.png` / `-preview-layer-N.png` visibility
overlays drawn on each full source image: **unchanged = fully visible**, **amber
= blend/fade band** (its thickness is the pixel `blend` value), **red =
cropped/hidden** (affected by `fit` and `anchor`). Returns all previews inline
and does not write the requested final path. Changing `anchor_x`/`anchor_y`
moves the red crop regions; changing `blend` resizes the amber band; changing
`split_ratio` moves the boundary and both boxes. Every composite (preview and
final) computes tone diagnostics in the local PIL pass: mean luma
(`0.2126R + 0.7152G + 0.0722B`), mean HSV saturation and luma stddev contrast
(0–255 scale) overall and, for split mode, for first/second non-overlapping
sections, the blend band and `stripWidth`-px strips immediately outside the
band/seam (`stripWidth = clamp(5% of split axis, 8–32px)`). `Tone:` reports the
values and seam deltas; a `Warning: Seam tone mismatch…` is emitted when the
adjacent seam-strip deltas reach `COMPOSITE_TONE_THRESHOLDS` (`luma >= 35`,
`saturation >= 40`, `contrast >= 45`), suggesting a larger/different blend,
a `split_ratio` shift to meet more similar rows/edges, or a fit/anchor change.
Diagnostics are recorded in `composite.tone` metadata. Show the exact
proposed `comfy_generate({...})` / `comfy_composite({...})` call and wait for user
confirmation before executing; never auto-chain composite after generation.
The rule is: never merge images with
Python/PIL scripts — use `comfy_composite`. Phase 1 (placed/masked layers) and
phase 2 (final width/height, cover/contain + anchor, destination clip masks,
vertical/horizontal split helpers, soft seam `blend` crossfade) are implemented
(#42), including overall/section/blend-band/seam-strip tone diagnostics and
advisory seam mismatch warnings (thresholds 35 luma / 40 saturation / 45
contrast on 0–255 scale).
`feather` softens a layer mask/clip edge only; to fade a full rectangular
layer edge at a split seam use `blend` rather than `feather`. Orchestrated subject-tile
insertion is provided by `comfy_subject_tile` + `comfy_insert_subject` (#43).

`comfy_subject_tile` options (#43 stage 1):

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | Original base image PNG/sidecar, relative to the session dir, or `"last"`. The base is never modified. |
| `mask` | sibling mask | Verified target mask (same size as `from`); defaults to the conventional `<stem>_mask.png` sibling or `art/masks/<stem>_mask.png`. White-pixel bounds become the target box. |
| `prompt` | required | Standalone subject prompt: one centered subject, the source's concrete style/medium words from `comfy_metadata`, and a simple background context, with the full subject visible. |
| `negative_prompt` | `""` | Optional tile negatives (SDXL/FLUX3 only; ignored by Z-Image/FLUX2). |
| `model` | source model | Model family; inherits the base render's model when valid (else z-image-turbo/style default). |
| `style` | — | Optional style preset id (usually skip if the prompt already names the style). |
| `steps` / `seed` | model defaults | Sampling overrides; omitted seed picks a random one shared by the candidate batch. |
| `count` | `3` | Candidate tiles (1–4), each returned inline for user selection. |
| `direct` | configured mode | Set `true` when invoking intentionally via the #44 opt-in direct flow (no masked edit attempted); records `mode: "direct"`, `modeSource: "option"` in the result and generated tile metadata. Omit for fallback-after-edit or to use configured `subjectTileMode`. |
| `path` | `<base-dir>/subject-tiles/<timestamp>-<base-slug>-subject.png` | Optional output base path; multi-candidate outputs get `-01`, `-02`, `-03` suffixes. |

Call this only after a failed/corrected masked edit, on an explicit user
request for tiles/another seed/the fallback, or in opt-in direct mode for an
explicit add/replace-subject request. Never regenerate tiles because the user
merely asked to see the original tile, mask/segment it, or complained; a
showing/choosing/masking turn does not authorize new candidates or insertion.

The tool computes the mask bbox and the smallest model-safe tile matching its
aspect (multiples of 16, min side 256, max long side 2048; e.g. 450×180 →
640×256), reports `bounds`, `coverage`, `tile_width`/`tile_height`, and generates
candidate tiles with normal `comfy_generate` metadata plus a `subjectTile:
{ mode, modeSource }` route stamp. It only plans and generates — it never
segments or composites, and stops after returning all previews so the user can
pick a tile/seed. In direct mode (`subjectTileMode: "direct"` or explicit
`direct: true`), call it directly with a verified target mask instead of first
calling `comfy_edit`; no masked edit is attempted.

`comfy_insert_subject` options (#43 stage 2):

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | Original base image (refuses a base already marked `kind: "composite"`). |
| `tile` | required | Chosen standalone subject tile PNG. |
| `subject` | required | Short SAM3 prompt label for the subject on the tile, e.g. `"manta ray"` (avoid compound phrases). |
| `mask` | sibling mask | Target base mask whose white-pixel bounds become the destination box. |
| `subject_mask` | auto-segment | Optional verified white-on-black subject mask matching the tile size; skips segmentation and validates coverage. |
| `engine` | `sam3` | Auto-segmentation engine: `sam3` or `grounding-sam2` fallback (no server). |
| `threshold` / `refine_iterations` | engine defaults | Auto-segmentation tuning hints. |
| `flip` | `none` | `none`/`horizontal`/`vertical`/`both`; mirror tile + mask before scaling (fix facing direction without regenerating). |
| `rotate` | `0` | Clockwise rotation in degrees applied to tile + mask before scaling. |
| `feather` | `2` | Gaussian blur radius (0–256) in destination pixels on the subject mask edge. |
| `path` | `<base-dir>/<base-stem>-insert-<subject-slug>.png` (numeric suffix if it exists) | Output composite PNG path. |
| `auto_start` | `true` | Start ComfyUI for auto-segmentation; ignored when `subject_mask` is supplied or engine is grounding-sam2. |

With auto-segmentation it calls `comfy_segment` on the tile using `subject` as
the prompt and writes `<tile-stem>_subject-mask.png` + overlay. It refuses an
empty subject mask or a mask covering more than 85% of the tile (likely
background/full-canvas) with guidance to refine with `comfy_segment`/`comfy_mask`
rather than inverting or hand-tracing. On success it composites the masked
tile into the target box locally with PIL, preserving base pixels outside the
box, and writes `kind: "composite"` metadata with `composite.insert` recording
the subject label, tile prompt/model/seed, subject mask/overlay/pixel count,
target mask and destination box, plus `directSubjectTile: true` when the tile
was generated by the opt-in direct route. `comfy_list` labels the result `COMPOSITE`;
`replay_from` refuses it; tweak orientation with `flip`/`rotate` on a re-run
from the original base instead of regenerating or stacking composites.

`comfy_mask({ from, shapes?, shape?, base?, union?, invert?, grow?, feather?, overlay?, grid?, grid_spacing?, path? })`
builds masks locally in PIL (no model/server). Set `grid: true` to also save a
labeled coordinate-grid preview `<source-stem>_grid.png` for choosing
box/ellipse coordinates; calling with `grid: true` and no shapes/base/union
creates only the grid preview.

`comfy_mask` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | Source render (defines width/height); PNG/sidecar or `"last"`. |
| `shapes` | `[]` | Array drawn in order (plural key; `shape` is accepted as an alias): `{type: "box"|"rectangle"|"ellipse", x, y, width, height}` or `{type: "polygon", points: [[x,y], ...]}`, optional `op: "add"|"subtract"`. Example: `shapes: [{type: "ellipse", x: 384, y: 192, width: 100, height: 70}]`. |
| `base` | — | Existing mask PNG (same size) to start from; shapes add/subtract on top. |
| `union` | — | Array of existing mask PNG paths (same size) to OR/union into the result, e.g. `["ball_mask.png", "shadow_mask.png"]`; each is thresholded to pure white/black before union so grey pixels still fully remove. Use this instead of a Python script to combine masks. |
| `invert` | `false` | Invert the final mask. |
| `grow` | 0 | Dilate mask outward by N px. |
| `feather` | 0 | Gaussian-blur mask edge by N px. |
| `overlay` | `true` | Also write a red translucent preview `<mask>-overlay.png`. |
| `grid` | `false` | Also write a labeled coordinate-grid preview `<source-stem>_grid.png` (yellow major lines every `grid_spacing`, faint half-spacing lines, `x=` labels top, `y=` labels left). With no shapes/base/union, creates only the grid preview. |
| `grid_spacing` | `100` | Grid spacing in source pixels when `grid` is true (10–1000). |
| `path` | `<source-dir>/<source-stem>_mask.png` | Output mask PNG. Default is the sibling mask `comfy_edit`/`comfy_remove` auto-detect (overwrites existing default mask; pass `path` for alternates). |

Local PIL only, no model/server. Returns the mask and overlay paths plus PNG
content. Shape coordinates are source pixels; boxes/ellipses are filled shapes.

`comfy_segment` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | Source render (defines mask size); PNG/sidecar or `"last"`. |
| `engine` | `sam3` | `sam3` = native SAM3.1 (default); `grounding-sam2` = fallback GroundingDINO text→boxes + SAM2 box→masks via transformers in the ComfyUI venv. |
| `prompt` | — | Text object description, e.g. `"beach ball"`. At least one of `prompt`, `bbox`/`bboxes`, or `positive_points` is required for SAM3; `prompt` is required for `grounding-sam2` (use periods for multiple phrases, e.g. `"beach ball. cast shadow."`). |
| `bbox` | — | Single `{x, y, width, height}` hint in source pixels; with a prompt it restricts detection, without a prompt it segments the object inside the box. Mutually exclusive with `bboxes`. |
| `bboxes` | — | Array of 1–20 boxes; without a prompt each box is segmented. |
| `positive_points` / `negative_points` | — | Arrays of `{x, y}` pixel points to include/exclude. |
| `threshold` | 0.5 (0.3 grounding-sam2) | Detection confidence threshold for text prompts (0–1). |
| `refine_iterations` | 2 | SAM3 decoder refinement passes (0–5); ignored by grounding-sam2. |
| `individual_masks` | `false` | Output one mask per object/box instead of the union; files get `-01`, `-02` suffixes. |
| `path` | `<source-dir>/<source-stem>_mask.png` | Output mask PNG (overwrites existing sibling mask; pass `path` for alternates). |
| `overlay` | `true` | Save red translucent preview `<mask>-overlay.png`. |
| `auto_start` | `true` | Start ComfyUI if unreachable; ignored by grounding-sam2 (no server needed). |

Uses ComfyUI 0.46 native **`SAM3_Detect`** and `sam3.1_multiplex_fp16.safetensors`
in `models/checkpoints/` (1.75 GB, `Comfy-Org/sam3.1` from `facebook/sam3.1`,
SAM License, SHA-256 verified 2026-12-16). No custom nodes or extra Python
libraries. Outputs white-on-black mask PNG(s) + red overlay preview(s), reports
white-pixel count and warns if the mask is empty (lower threshold or add a
bbox/point hint). Default sibling mask is auto-detected by
`comfy_edit`/`comfy_remove`; refine with `comfy_mask` (base + shapes/grow/
feather), e.g. to include a shadow. Live-tested on the beachball demo: prompt
`"beach ball"` 22,402 white px (16.7 s cold), bbox-only 22,584 px (0.8 s warm),
positive-point-only 22,357 px (0.8 s warm).

#### Fallback segmentation engine: GroundingDINO + SAM2 (#41)

For prompts SAM3 struggles with (cast shadows, multi-part descriptions), pass
`engine: "grounding-sam2"`. GroundingDINO grounds text phrases to boxes, then
SAM2.1 segments each box into a pixel mask; boxes are NMS-deduped, masks are
unioned by default (`individual_masks: true` writes one mask per box), and the
result reports detections + white-pixel count + red overlay.

```js
await tools.comfy_segment({
  from: "art/comfy/beach-scene.png",
  engine: "grounding-sam2",
  prompt: "beach ball. cast shadow.",
  threshold: 0.3,
})
```

- Runs through `transformers` + `torch` in the **ComfyUI venv** using the
  native `GroundingDinoForObjectDetection` and `Sam2Model` classes — **no custom
  nodes, no ComfyUI server, and no extra pip packages** beyond the installed
  `transformers`/`torch`/`torchvision`/`safetensors`/`accelerate`/`Pillow`/`numpy`
  stack.
- Default weights (Apache-2.0): `IDEA-Research/grounding-dino-tiny` (~689 MB)
  and `facebook/sam2.1-hiera-base-plus` (~323 MB). First call downloads them to
  the Hugging Face cache; prefetch manually with
  `"$VENV/bin/hf" download IDEA-Research/grounding-dino-tiny` and
  `"$VENV/bin/hf" download facebook/sam2.1-hiera-base-plus`.
- Local folders are auto-detected when they contain `config.json`:
  `ComfyUI/models/detection/grounding-dino-tiny/` for GroundingDINO and
  `ComfyUI/models/segmentation/sam2.1-hiera-base-plus/` (or
  `ComfyUI/models/detection/sam2.1-hiera-base-plus/`) for SAM2. Otherwise it
  falls back to the HF repo ids above.
- Overrides: `COMFYUI_GROUNDING_MODEL`, `COMFYUI_SAM2_MODEL` (HF repo id or local
  model directory), `COMFYUI_GROUNDING_DEVICE` (`cuda`/`cpu`; auto uses CUDA/ROCm
  when available), `COMFYUI_GROUNDED_SAM2_TIMEOUT_MS` (default 30 min including
  first download).
- Requires a text prompt; bbox/point-only hints stay on SAM3. Separate phrases
  with periods so each phrase gets its own grounding pass/label.
- Live-tested on the golden-hour beach image: local folders were auto-detected,
  model files validated, and the pipeline ran in 15.6 s cold / ~10 s warm on GPU.
  Clear object phrases ground well; small/low-contrast phrases such as `shadow`
  can mis-ground to dark foreground regions (e.g. the bottom-left rocks), so
  inspect the overlay and use `individual_masks`, a lower/higher threshold, or
  manual `comfy_mask` refinement when a sub-region is wrong.

`comfy_edit` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | PNG path (or its `.png.json`), relative to the session dir, or `"last"`. |
| `prompt` | source's prompt | What the result should look like. Omitting reuses the recorded source prompt (which may describe an object you are trying to remove); pass a positive replacement prompt for removals/restyles. |
| `slug` | source slug | Override default filename slug; default edit path is `<timestamp>-<slug>-edit.png`. |
| `negative_prompt` | source's negative | |
| `model` | source's model | `z-image-turbo`, `sdxl`, `sdxl-inpaint`, `flux3` or `flux2`. Defaults to the source model (not automatically `flux3`); pass `model: "flux3"` explicitly for FLUX 3. One image per call — no `count`/batch; call once per seed. |
| `model_file` | family default | Exact discovered UNET/checkpoint file override (same as generate). |
| `strength` | 0.35; 0.9 for masked new-prompt edits | 0.05–0.95 denoise: polish ↔ redraw. If a mask and a new prompt are supplied and `strength` is omitted, defaults to 0.9 so added/replaced content actually appears; pass an explicit lower value for subtle masked restyles. |
| `steps` | model default | 1–60. |
| `mask` | auto | White-on-black PNG, same size as the source. A `<source-stem>_mask.png` next to the source or in `art/masks/` is picked up automatically; `"none"` ignores it, `"auto"` requires it. |
| `mask_box` | — | `{x, y, width, height}` in source pixels. Mutually exclusive with `mask`/`mask_boxes`. |
| `mask_boxes` | — | Array of `{x, y, width, height}` regions combined as a union (1–20); useful for several thin artifacts/objects. Mutually exclusive with `mask`/`mask_box`. |
| `mask_invert` | `false` | Edit black instead of white. |
| `mask_grow` | 0 | Expand the mask (px) to cover fringes. |
| `mask_feather` | 12 (box), 0 (PNG) | Soften the mask edge (px) to hide the seam. |
| `prefer_subject_tile` | project/env mode (default fallback) | `true` skips this masked subject edit before any model work and returns `DIRECT_SUBJECT_TILE` guidance to call `comfy_subject_tile`; `false` forces a deliberate masked edit even when project `subjectTileMode` is `"direct"`. A short redirect error tells you the next tool call. |
| `style` | — | Optional style preset for the edit prompt. |
| `lora` | — | LoRA chain for the edit: SDXL, FLUX2/FLUX3, Z-Image (match family). |
| `control_image` | — | SDXL only: ControlNet guide image (sketch/line/edge), scaled to the source size; rejects non-SDXL models. |
| `control_strength` | 1 | ControlNet strength, 0–2. |
| `control_model` | scribble/lineart/canny | Exact ControlNet file in `models/controlnet`. |
| `sampler` / `scheduler` / `cfg` / `shift` | model default | Per-call sampling overrides (shift is Z-Image only). |
| `seed` | source's seed | Reproducible edits by default. |
| `seed_from` | — | Another render's seed, or `"last"`. |
| `path` | resolved output dir as `<timestamp>-<slug>-edit.png` | Absolute or session-relative. |
| `auto_start` | `true` | Start ComfyUI if the API is unreachable. |

`comfy_remove` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `from` | required | Source PNG path (or `.png.json`), relative to the session dir, or `"last"`. |
| `target` | — | Text description of the object to remove (e.g. `"beach ball"`). Auto-runs SAM3.1 segmentation, best-effort unions a `<target> shadow` pass so cast shadows/contact edges don't ghost, writes the sibling `<stem>_mask.png` + red overlay, then removes. Mutually exclusive with `mask`/`mask_box`/`mask_boxes`. |
| `model` | `sdxl-inpaint` | Removal engine: `sdxl-inpaint` (prompt-free SDXL inpainting) or `flux3` (FLUX 3 masked edit with the same built-in removal prompt/negatives); also accepts `flux2`/`sdxl`/`z-image-turbo`. |
| `mask` | auto | White-on-black PNG mask, same size as the source. A `<source-stem>_mask.png` next to the source or in `art/masks/` is auto-detected; `"auto"` requires one. Removal needs a mask (or `mask_box`). |
| `mask_box` | — | `{x, y, width, height}` in source pixels. Mutually exclusive with `mask`/`mask_boxes`. |
| `mask_boxes` | — | Array of rectangular regions combined as a union (1–20); mutually exclusive with `mask`/`mask_box`. |
| `mask_invert` | `false` | Remove black instead of white. |
| `mask_grow` | 12 | Expand the mask outward (px) before feathering; keeps the feather band outside tight object/SAM3 masks and avoids ghost fringes. Pass 0 to disable. |
| `mask_feather` | 4 | Soften the mask edge (px). Use larger values only for generous masks; tight masks + high feather can leave ghost edges. |
| `count` | 3 | Candidate fills to generate (1–4) with consecutive seeds; default 3 lets you pick the cleanest. |
| `prompt` | built-in fill prompt | Optional override; usually omit for prompt-free removal. |
| `negative_prompt` | built-in removal negatives | Optional override. |
| `slug` | source slug | Default files are `<timestamp>-<slug>-remove.png`; candidates get `-01…`. |
| `strength` | 0.95 | High denoise for clean background replacement. |
| `steps` | model default | 1–60. |
| `seed` | source seed + 1, else random | First candidate seed; additional candidates use seed+1, +2, … |
| `seed_from` | — | Another render's seed, or `"last"`. Ignored when `seed` is set. |
| `path` | resolved output dir | Output path, or base path for candidates (`-01`, `-02`). |
| `auto_start` | `true` | Start ComfyUI if unreachable. |

Removal results are tagged `kind: "remove"`, labelled `REMOVE …` in
`comfy_list`, and rejected by `replay_from` (start from the source render).

`comfy_reference` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `reference` | required | 1–4 PNG paths (or sidecars) relative to the session dir; uploaded and cleaned after the render. |
| `prompt` | required | What to draw; describe what should stay consistent. |
| `model` | `flux3` | `flux3` (quality) or `flux2` (fast drafts); both support references. |
| `negative_prompt`, `width`, `height`, `aspect`, `style`, `negative_preset`, `count`, `steps`, `seed`, `seed_from`, `path`, `auto_start` | — | Same meaning as `comfy_generate`. |

## Sampling overrides

`sampler`, `scheduler`, `cfg` and `shift` override the model recipe per call:

```js
await tools.comfy_generate({
  prompt: "…",
  model: "flux3",
  sampler: "euler",
  cfg: 3.5,
  steps: 40,
})
```

- `scheduler` applies to Z-Image/SDXL; FLUX always uses Flux2Scheduler.
- `shift` is AuraFlow shift, Z-Image only.
- `comfy_edit` accepts the same overrides.
- Actual values are recorded in the sidecar.

## Prompt enhancement

`enhance_prompt: true` rewrites the prompt with the local
`qwen3.5_9b_flux3_prompt_upsampler_w4a8` model before rendering:

```js
await tools.comfy_generate({ prompt: "a fox in a forest", model: "flux2", enhance_prompt: true })
```

- Graph: `CLIPLoader` (type `flux3`) → `TextGenerate` → `SaveText`; the text is
  read back and the temp file deleted. Local, no cloud call.
- The original is stored as `basePrompt`, `enhanced: true` is recorded, and the
  result says `Prompt enhanced: local upsampler`.
- Ignored with `replay_from` (the recorded prompt is already final).
- `comfy_status` lists `promptUpsamplers`; override the file/type with
  `COMFYUI_PROMPT_UPSAMPLER` and `COMFYUI_PROMPT_UPSAMPLER_TYPE`.
- The ComfyUI "Prompt Enhance" blueprint uses the Gemini API node; this path uses
  the installed local upsampler instead.
- Caveat: it invents concrete details (pose, clothing, light). Inspect the
  rewritten prompt when exact wording matters. First call pays the encoder load.

## Editing an image

`comfy_edit` encodes the source PNG into a latent, re-noises it at `strength`,
and samples again. Size, prompt, model and seed default to the source, so
`{ from: "last", strength: 0.2 }` is a polish pass, and
`{ from: "…", prompt: "…", mask_box }` is a local restyle. It is a re-render
conditioned on the image, not a pixel edit.

| `strength` | Effect (guideline) |
| --- | --- |
| 0.10–0.25 | Polish: cleaner detail, same picture. Measured at 0.2: MAD 0.028, edge correlation 0.91. |
| 0.30–0.50 | Material, light or palette drift while keeping the frame. |
| 0.60–0.80 | Repaint an object, keeping its silhouette. |
| 0.90+ | Near redraw; the source mostly supplies layout. |

To **add a new object inside a mask** (e.g. driftwood on a beach), use
`comfy_edit` with a verified mask, a positive prompt describing the object plus
placement and lighting, and an explicit model (`flux3` or `sdxl-inpaint`).
Never use `comfy_generate` or `comfy_reference` for masked additions:
`comfy_generate` has no mask and redraws the whole image. Pass
`strength: 0.9` (0.85–0.95), or omit it: a masked edit with a new prompt now
defaults to `strength: 0.9` instead of 0.35. Polish/same-prompt edits still
default to 0.35. The result prints the effective `strength` and warns when a
polish-level strength is used with an explicit prompt.

**One step per request.** Creating, moving, resizing, adjusting or previewing a
mask is a standalone task: `comfy_mask` should return the overlay, mask path
and actual bounds, then the agent must stop and wait for confirmation — it must
not follow a mask change with `comfy_edit`/`comfy_remove` unless you explicitly
asked to apply that edit. Likewise, after an edit/removal/result, the agent
reports what happened and asks what is next rather than auto-retrying with a
different strength/model/seed or generating variants. Explicit holds ("don't
use `comfy_edit` yet") remain in effect until released.

**Preserve the source's style.** `comfy_edit` inherits the source image but not
an automatic style guard. Read the source metadata (`comfy_metadata`) and repeat
its concrete medium/style words in the replacement prompt — e.g. "traditional
Japanese Ukiyo-e ink wash painting, black ink strokes on textured paper, limited
colour washes" — rather than a vague "matching the existing artistic style".
FLUX3 masked edits drift photorealistic when no medium is named, so for
illustrated/stylized sources add `negative_prompt: "photorealistic, photograph,
3D render, realistic, ..."` (FLUX3 CFG 5 honours negatives; Z-Image ignores
them). If `sdxl-inpaint` leaves an emptied region as plain water/background
instead of adding the subject, switch to `model: "flux3"` with a concrete
styled subject prompt and anti-photoreal negatives rather than repeating the
same seed. Always pass the mask path explicitly when you created it at a custom
`path`, and check the result line does not say `Mask: none`.

### Masks

- A mask PNG must be the **same size** as the source, white where the image may
  change and black where it must not.
- **Name it `<source-stem>_mask.png`** and put it next to the source or in
  `art/masks/`; `comfy_edit` uses it automatically when no `mask` is passed.
  `mask: "none"` ignores an existing conventional mask, `mask: "auto"` fails if
  there is none. An explicit `mask` path always wins.
- `mask_box: {x, y, width, height}` is the quick alternative for "this object";
  `mask_boxes: [{x,y,width,height}, ...]` unions several rectangles (clamped to
  the image). `mask_feather` defaults to 12 px for boxes so the edge blends.
- **Coordinate system and moving masks:** `(0,0)` is top-left; `x` increases
  right and `y` increases **downward**. `x,y` is the top-left corner and
  `width,height` are spans — convert corner/range requests ("from x=100, y=250
  to x=550, y=400" or "x 100–550, y 250–400") to `x=100, y=250, width=450,
  height=150`. Four bare numbers after "from" ("create a mask from 100, 225,
  550, 375") are **absolute corners** left, top, right, bottom → `x=100, y=225,
  width=450, height=150`; only use x/y/width/height directly when the user
  explicitly says width/height. Never pass a right/bottom edge as width/height.
  The tool prints a warning when a shape extends outside the image; treat that
  as a likely corner/width mix-up and fix the conversion before asking to edit. To translate a
  mask: **down N px adds N to y**, up N px subtracts N from y, right adds N to
  x, left subtracts N from x, with width/height unchanged. `comfy_mask` reports
  the final white-area bounds (`x=left..right, y=top..bottom`); use that line
  to verify the region is inside the image (a 1920×432 banner clips at y=431)
  before editing. The AI does not automatically reinterpret a shape, so adjust
  the coordinates and recreate the mask from the overlay/grid.
- Masks created with `comfy_mask` default next to their `from` source; pass an
  explicit `path` to keep them elsewhere. Renders/edits/removes default to the
  resolved project output directory — omit `path` and use `slug` for kept
  attempts instead of pointing the tool at `/tmp/opencode/...`.
- **Automatic masks with `comfy_segment`** use native SAM3.1: give a text
  prompt (`"beach ball"`), a bbox hint, and/or positive/negative points; it
  writes the mask (default sibling `<source>_mask.png`) and a red overlay
  preview. Inspect the overlay and white-pixel count; if the detected mask is
  too tight (e.g. object only, no shadow), layer it into `comfy_mask` with
  `base` + extra shapes/grow/feather. For arbitrary thin artifacts where text
  detection is unreliable, use `comfy_mask` directly.
- **Create precise masks with `comfy_mask`** when you already know exact pixel
  coordinates or need to refine a segment mask: draw boxes/rectangles/ellipses/
  polygons with `op: "add"|"subtract"`, start from a `base` mask,
  `invert`/`grow`/`feather`, and get a red `overlay` preview. It saves
  `<source-stem>_mask.png` next to the source by default, so
  `comfy_edit`/`comfy_remove` pick it up automatically. `comfy_mask` does **not**
  detect or look at objects — it only draws coordinates. For an object described
  in text, use `comfy_segment` (or `target` on `comfy_remove`) instead of
  guessing coordinates; use `comfy_mask` for exact known shapes, thin artifacts,
  or `base` refinement.
- `mask_grow` expands the region to cover fringes (hair, glow, motion blur);
  `mask_invert` flips white/black.
- Measured on the motorcycle at `strength: 0.75` with a 460×350 box: inside the
  mask MAD 0.198 (repainted), outside 0.018 (the rest of the city, reflections
  and rider pose stay). A whole-image polish at 0.2 is MAD 0.028.
- Everything inside the mask can change, including background behind the
  subject — make the mask as tight as the edit allows.
- Conventional sibling masks (`base-b_mask.png` next to `base-b.png`) are fine:
  `comfy_list` ignores unseeded PNGs and `"last"` skips them. `art/masks/` is
  tidier when several sources share a directory.
- Cleaning thin artifact lines: use a **tight mask** around just the artifacts
  (e.g. `comfy_mask` shapes or `mask_boxes`), a higher edit strength (FLUX3
  ~0.8–0.9; avoid repeated low-strength full-sky passes), and a **positive**
  replacement prompt describing the clean sky/clouds; put `lines, wires,
  scratches, text, artifacts` in `negative_prompt`. A broad sky mask at low
  strength preserves high-contrast lines and can compound artifacts across
  iterations. For prompt-free cleanup, `comfy_remove` also works on the tight
  artifact mask.

A masked edit with the base model is capable but not a dedicated inpainting
pipeline: at high strength a seam or invented detail can appear at the mask
edge. Feather generously, grow the mask slightly, or paint a looser mask. For
larger masked changes use the dedicated `sdxl-inpaint` checkpoint below. SDXL
ControlNet guides are also supported on edits (below).

### Dedicated inpaint checkpoint (`sdxl-inpaint`)

`model: "sdxl-inpaint"` switches to the installed 9-channel SDXL inpainting
checkpoint, which takes the masked image and mask as conditioning instead of
only masking the latent noise. It is **edit-only and requires a mask** — pass
`mask`, `mask_box`, or provide a conventional `<stem>_mask.png`; unmasked calls
(or `mask: "none"`) fail with a clear error, because ordinary img2img should use
`model: "sdxl"`.

```js
await tools.comfy_edit({
  from: "art/comfy/source.png",
  model: "sdxl-inpaint",
  prompt: "a smooth silver metal panel with a small engraved dial",
  mask_box: { x: 230, y: 250, width: 310, height: 310 },
  strength: 0.9,
})
```

- Graph: `CheckpointLoaderSimple` (inpaint checkpoint) → `CLIPTextEncode` pair
  → mask chain → `InpaintModelConditioning(positive, negative, vae, pixels,
  mask, noise_mask: true)` → `KSampler` (latent from output 2). This is
  ComfyUI's full latent-mask conditioning for 9-channel inpaint models and keeps
  `mask_grow`/`mask_feather` soft, so feathered masks blend without a hard ring.
  (`VAEEncodeForInpaint` was replaced because it calls `mask.round()`, discarding
  feathering and leaving a visible mask edge.) The usual `VAEEncode` +
  `SetLatentNoiseMask` path is kept for `sdxl`, FLUX and Z-Image.
- Preserves the normal edit defaults: source prompt/model/seed/size unless
  overridden, all mask modes (`mask`, `mask_box`, auto sibling mask,
  `mask_invert`, `mask_grow`, `mask_feather`), style/LoRA/sampler overrides, and
  metadata recording (`model: "sdxl-inpaint"`, `modelLabel`, `kind: "edit"`,
  `edit.mask`).
- Not available for `comfy_generate` (rejected with a clear error); `model_file`
  can still point at a different discovered inpainting checkpoint, or override
  the default with `COMFYUI_SDXL_INPAINT_CKPT`.
- ControlNet on `sdxl-inpaint` is not wired yet: `control_image` is accepted on
  `sdxl` only. Use `sdxl` + mask + ControlNet, or `sdxl-inpaint` without a
  guide.
- Checkpoint provenance: `sd_xl_base_1.0_inpainting_0.1.safetensors`
  (6,938,069,944 bytes / 6.46 GiB, sha256
  `fe1b97fe…813fa8a`), repackaged from the official
  `diffusers/stable-diffusion-xl-1.0-inpainting-0.1` weights with the FP16-fixed
  SDXL VAE; CreativeML Open RAIL++-M licence.
  Source: <https://huggingface.co/benjamin-paine/sd-xl-alternative-bases>.
- Live-tested on a 768² camera source with a 310×310 box mask at `strength: 0.9`,
  25 steps (15.1 s cold load): the masked region changed (inside-mask MAD 0.122
  at 0–1 scale) while the rest of the frame stayed (outside 0.014). A second
  768² beach-portrait test compared old/new on an elliptical face mask with
  `mask_feather: 32`: `VAEEncodeForInpaint` showed a hard oval ring, while
  `InpaintModelConditioning` removed the visible edge on both the fisherman and
  woman prompts. Soft masking helps, but aligning the mask edge with natural
  boundaries still gives the cleanest result.

### Prompt-free removal (`comfy_remove`)

Describe the unwanted object with `target` and call `comfy_remove` — it
auto-segments with SAM3.1 (also best-effort unions a `<target> shadow` pass so
cast shadows/contact edges don't ghost, writing the sibling mask + red overlay)
and removes it in one call; no prompt or coordinates needed:

```js
await tools.comfy_remove({
  from: "art/comfy/inpaint-demo/beach-with-ball.png",
  target: "beach ball",
})
```

Or mask first with `comfy_segment` (preferred for text-described objects) and
pass the verified `mask`/`mask_box`; `comfy_mask` is only for exact known
coordinates or refinement via `base`.

- Defaults to the `sdxl-inpaint` checkpoint with `InpaintModelConditioning`
  (soft mask); pass `model: "flux3"` to use the FLUX 3 masked edit graph with
  the same built-in prompt/negatives. At default `strength: 0.95`, `mask_grow: 12`, `mask_feather: 4`, and the
  built-in background-continuation prompt (`clean empty background seamlessly
  continuing the surrounding scene, matching the existing lighting, perspective,
  texture, color and grain, photorealistic, sharp focus, no objects`) plus
  removal negatives. The grow/feather defaults are tuned for tight
  object/SAM3 masks: a 24 px feather on an exact ball outline previously left a
  translucent ghost sphere because the feather band cut into the object; growing
  12 px outward and feathering 4 px places the soft blend on surrounding
  background instead. Pass `mask_grow`/`mask_feather` explicitly to override.
- Generates **3 candidate fills by default** (consecutive seeds) so you can pick
  the cleanest result; pass `count: 1–4`. The first candidate seed is the
  source's recorded seed + 1 (or random) to avoid repeating the source noise,
  which can bias generation toward recreating an object-shaped remnant.
- Optional `prompt` / `negative_prompt` overrides for scenes where the automatic
  fill needs guidance (e.g. continuing a waterline or rippled sand).
- Live-tested on the 768² beachball demo: prompt-free run with default 3
  candidates produced three clean sand fills (seeds 37002–37004) at ~4 s each
  warm; reusing the source seed (37001) produced object-shaped artifacts, which
  is why candidates are seed-offset and multiple by default.
- Easiest is `target: "beach ball"`, which runs `comfy_segment` internally
  (plus a best-effort `<target> shadow` pass unioned into the mask, because
  text prompts like "beach ball" often return only the ball — leaving the cast
  shadow can make the inpaint invent dark artifacts) and writes the sibling
  mask + overlay before removing. Otherwise pass an
  object-shaped PNG mask (include shadows/contact edges), `mask_box`/`mask_boxes`,
  or a conventional sibling `<stem>_mask.png`. `comfy_mask` only draws supplied
  coordinates — do not use it to find/detect objects; use `comfy_segment`.
  Keep the mask generous around the object so the soft feather doesn't leave
  fringes.
- Records `kind: "remove"` + `edit` (from/strength/mask) in metadata; default
  filenames are `<timestamp>-<slug>-remove-01.png` etc.

### ControlNet on edits (SDXL)

Pass `control_image` to `comfy_edit` to lock structure to a sketch/line/edge
guide while the prompt and mask control appearance. The guide is scaled to the
source size and applied via `ControlNetLoader` + `ControlNetApplyAdvanced` to
positive/negative conditioning before sampling.

```js
await tools.comfy_edit({
  from: "art/comfy/source.png",
  model: "sdxl",
  prompt: "a compact mechanical camera, orthographic front view, dimension lines",
  style: "blueprint",
  control_image: "art/comfy/control-test/sketch.png",
  control_strength: 0.9,
  strength: 0.9,
})
```

- SDXL only in this build (`sdxl`, not `sdxl-inpaint`); FLUX/Z-Image and
  `sdxl-inpaint` return a clear error until their ControlNet branches are
  wired.
- Combine with `mask` / `mask_box` to restrict where the edit applies: the mask
  limits pixels, the guide supplies the shape. `mask: "none"` still ignores a
  conventional sibling mask.
- Guide paths accept the usual session-relative PNG paths; missing guides and
  unknown/missing ControlNet models fail with a clear error before sampling.
- The render metadata (`control`) and result print record the guide path,
  ControlNet model and strength. Live-tested on SDXL scribble:
  blueprint edit on the camera sketch followed the box/circle/lens layout; a
  box mask + guide changed only the masked region. A guide is structural
  guidance, not a pixel match; very sparse guides can force harsh contrast at
  high strength in photo edits, so try a lower `control_strength` or
  `strength` when that happens.

FLUX 3 edits run through a plain `euler`/`simple` KSampler — generation uses the
Flux2Scheduler custom path — but they tested clean: a 0.2 polish stayed at MAD
0.03, and a masked car recolour changed the car and interior while the coast
and sky stayed put (outside-mask MAD 0.021).

Edited files record `kind: "edit"` with the source, strength and mask;
`comfy_list` labels them `EDIT …` and `replay_from` refuses them — edit the
source again instead.

## Reference conditioning

`comfy_reference` generates a new scene guided by 1–4 reference images, on
FLUX3 (quality) or FLUX2 (fast drafts). It is the answer to "the same
person/product, different scene" — not a pixel copy.

- The reference PNGs are uploaded, VAE-encoded, and chained through
  `ReferenceLatent` on both positive and negative conditioning (matching
  ComfyUI's FLUX2/3 editing blueprint).
- Output size/aspect come from `aspect`/`width`/`height`, not the references;
  references guide identity and style.
- Metadata records the reference paths. `comfy_list` shows `ref N`, and
  `replay_from` inherits the references, so a replay is reproducible.
- Uploads are deleted after the render, like `comfy_edit`.

**Multi-view concept sheets:** pass `views: ["front view", "three-quarter view",
"portrait"]`. Each label is appended to the prompt; all views share the same
seed and references. Output paths get a `-<label>` suffix, and metadata records a
shared `frameSet` plus `frameLabel`; `comfy_list` shows `[front view]`. This is a
consistency aid, not measured orthographic projection. Tested on FLUX2: three
512² views in 8 s.

Verified on the same seed and a neutral prompt ("standing on a wooden pier at
dawn"): with the reference, the render kept the same bearded fisherman; without
it, a different person. Replaying the reference render produced identical
pixels.

Limits: FLUX3 and FLUX2 only for now (SDXL IP-Adapter/PhotoMaker remains roadmap
24); references are guidance, not a face lock — extreme poses/lighting can
drift, and a clear, front-facing reference works best. Use `comfy_edit` when you
need the same frame/composition rather than a new scene.

## ControlNet and technical drawings

ControlNet takes a **guide image** (a line drawing, sketch or edge map) and locks
the output structure to it. It is the missing piece for blueprints, layouts and
technical concepts; the prompt supplies materials/labels, the guide supplies
geometry.

```js
await tools.comfy_generate({
  prompt: "a compact mechanical camera, orthographic front view, dimension lines, hatching, title block",
  model: "sdxl",
  style: "blueprint",
  control_image: "art/comfy/control-test/sketch.png",
  control_strength: 0.9,
})
```

- **SDXL only** in this build; `control_image`, `control_strength` and
  `control_model` work on both `comfy_generate` and `comfy_edit` (on edits the
  guide is scaled to the source size and can be combined with a mask). Sketch
  control at FLUX 3 / Z-Image quality is tracked as roadmap #47.
- Install a guide model in `models/controlnet`; the plugin prefers
  scribble/lineart/canny. Tested with
  `controlnet-scribble-sdxl-1.0.safetensors` (Apache-2.0, 2.4 GB,
  sha256 `b3e4ac47…b852`).

```sh
D=~/AI_Workspace/ComfyUI_project/ComfyUI/models/controlnet
curl -L -o "$D/controlnet-scribble-sdxl-1.0.safetensors" \
  https://huggingface.co/xinsir/controlnet-scribble-sdxl-1.0/resolve/main/diffusion_pytorch_model.safetensors
```

The stricter `blueprint` preset now asks for front/side/top views, section
cuts, dimension lines, hatching, centre lines, a title block, scale bar and
construction grid, with perspective/photorealism/shading/fur negatives. Tested
at 768²/25 steps: without a guide it invents a multi-view sheet; with a camera
sketch at strength 0.9 it follows that front view. Labels and dimensions remain
**decorative pseudo-text** — a real drawing needs CAD/SVG.

Subject guard: use `blueprint` for objects, mechanisms, architecture and
layouts, **not animals or people**. Route organic subjects to `illustration`,
`anime` or `photoreal`.

There is no permissively licensed blueprint/technical LoRA installed; the
style-pack mechanism is ready if you add one. ControlNet covers the structural
part better than a LoRA can.

Candidates to evaluate (**SDXL only**, matching our LoRA branch):

- **Blueprintify SD XL 1.0** — <https://civitai.com/models/150986> (~870 MB)
- **Technical Blueprint — Art Style (SDXL LoRA)** — <https://civitai.com/models/2870213> (~327 MB)
- **Schematics (SDXL)** — <https://civitai.com/models/140979> (~870 MB)

Civitai does not expose a clear commercial-use flag on these listings; check the
model page/permissions before shipping. The FLUX.1 D blueprint LoRAs are not
compatible with our FLUX2/3 branch (and FLUX.1 dev is non-commercial); SD1.5 and
Pony LoRAs do not match the SDXL base.

## Styles and aspect presets

### Style presets

Built-in ids are listed below; project `.opencode/comfy.json` / local
`.opencode/comfy.local.json` can override fields or add new ids (local wins):

```json
{
  "styles": {
    "poster": {
      "label": "Poster",
      "description": "Bold flat poster look",
      "leadIn": "A bold poster of",
      "keywords": "poster, bold shapes, limited palette",
      "negatives": "photo, 3d render",
      "defaultModel": "flux2"
    },
    "anime": { "leadIn": "A custom anime scene of" }
  }
}
```

String fields (`label`, `description`, `leadIn`, `keywords`, `negatives`) and
`defaultModel` (must be an installed model id) merge over the built-in preset;
a new id becomes available as `style` immediately (`comfy_status.styles` lists
the active catalog and `styleConfigErrors` reports invalid entries). The tool
schema accepts style strings so project-defined ids work without a restart.

| `style` | Default model | Look |
| --- | --- | --- |
| `photoreal` | `flux2` | Natural light, sharp focus, real materials. |
| `cinematic` | `flux2` | Film still: contrast, atmosphere, lens character. |
| `illustration` | `sdxl` | Bold linework, flat colour, graphic shapes. |
| `anime` | `flux2` | Cel shading, clean line art, vivid colour, detailed backgrounds. |
| `3d` | `flux2` | CGI finish: soft studio light, clean geometry, subsurface scattering. |
| `product` | `sdxl` | Studio product shot: seamless background, controlled light. |
| `graphic` | `sdxl` | Flat vector/poster design: bold shapes, limited palette. |
| `watercolor` | `sdxl` | Translucent washes, paper texture, soft edges. |
| `ink` | `flux2` | Ink drawing/wash: brush strokes, high contrast, paper. |
| `manga` | `flux2` | Black-and-white manga: line art, screentone, hatching. |
| `manga-color` | `flux2` | Full-colour manga page: cel shading, ink line art, flat fills, page border. |
| `pixel` | `flux2` | Pixel-art sprite: limited palette, crisp pixels, no smoothing. |
| `vintage` | `sdxl` | Vintage/editorial film: grain, faded colour, soft contrast. |
| `blueprint` | `sdxl` | White line work on blue, orthographic, grid. |

When `comfy_generate` is called with a `style` and no `model`, it uses the
style's default model; pass `model` explicitly to override it (for example
`style: "photoreal", model: "flux3"` for a final pass). Without a style the
default remains `z-image-turbo`. `comfy_edit` still inherits the source model,
and `comfy_reference` still defaults to `flux3` unless `model: "flux2"` is
passed.

Placement follows the model, not the preset: Z-Image and FLUX 2/3 get a
natural-language lead-in ("A cinematic film still of …"), SDXL gets a keyword
suffix ("…, illustration, thick ink outlines") plus style negatives merged with
the caller's own. The user prompt always keeps the subject. The applied id is
recorded in the metadata (`style`), and `comfy_status` lists the presets with
their default models.

If the prompt already names a style, skip the preset — stacking "anime,
cel shading" onto "a photorealistic photo" gives mush.

### Measured style matrix

Two same-prompt/seed comparisons at 768²: the original fox matrix (seed 7001,
SDXL + FLUX3) and the 2026-12-14 woman-at-a-mountain-lake comparison (seed 8100,
SDXL + FLUX2 + FLUX3, all 13 non-blueprint presets; outputs in
`art/comfy/style-woman/`).

- **Photoreal:** FLUX2 is the preferred draft/default. FLUX3 has the best
  photographic detail, but text-only FLUX3 made the face look slightly odd;
  passing the FLUX2 draft as a reference to FLUX3 (`comfy_reference`,
  `model: "flux3"`, `style: "photoreal"`) kept FLUX2's composition and added
  production detail. Use FLUX2 → FLUX3 reference as the draft-to-final path.
- **Cinematic:** FLUX2 produced the strongest composition; FLUX3 was a close
  second. **Anime / manga-color:** FLUX2 gives the best pages. FLUX3 with a
  reference drifts to a posterised photo (warning emitted); use FLUX2.
- **Illustration / graphic / watercolor:** SDXL clearly matched the media;
  FLUX2/FLUX3 drifted toward soft illustration or photo. **Vintage:** SDXL is
  the warm faded-film pick; FLUX3 was close but produced wrong hands.
- **Product:** SDXL was closest to a studio portrait (none of the models made a
  true product shot for a person prompt). **3D:** FLUX2 was closest, but all
  three remain weak; refine the style keywords or add a LoRA.
- **Ink:** FLUX2 is the default for its nicer pen-style hatching; SDXL reads
  slightly watercolour-like.
- **Manga:** FLUX2 has the best page layout and screentone, but at CFG 1 it
  keeps colour accents when the prompt names colours (e.g. red hair, green
  eyes). A colour-free prompt gives complete B/W
  (`manga-flux2-bw-no-color-words.png`). SDXL is the clean B/W line-art
  fallback; on the earlier fox test FLUX3 text-only gave a B/W panel, but with
  colour words in this prompt it kept hair/eye colour. The plugin warns when
  FLUX2 `manga` is used with colour words in the prompt.
- **Pixel:** FLUX2 looks the most like pixel art. `comfy_pixelate` is still
  required for a true grid; generating the source at 384–512 then pixelating
  (128 grid / 64 colours / 8x) gives cleaner pixels than 768². Pre-downscaling
  a 768² render adds little because `comfy_pixelate` boxes down internally.
  A 64 logical grid is chunkier and loses facial detail.
- **Blueprint:** SDXL produces blue/white line work; FLUX3 ignored the style.
  Use SDXL + `control_image`; objects/architecture only, never animals.

FLUX3 style placement is a natural-language lead-in, which is not enough for
strong media styles; route watercolour, vintage and blueprint to SDXL. Ink
defaults to FLUX2. Illustrated styles still emit a warning when combined with
FLUX3 and references.

### Style packs (LoRA)

A project can bind a LoRA to a style id in `.opencode/comfy.json`:

```json
{
  "stylePacks": {
    "pixel": {
      "lora": "pixel-art-xl.safetensors",
      "strength": 0.9,
      "strengthClip": 0.9
    }
  }
}
```

Selecting `style: "pixel"` then applies the prompt tokens **and** the LoRA.
Pass `model` matching the LoRA's architecture (e.g. `sdxl` for the SDXL
pixel-art LoRA; the `pixel` default model is `flux2`). `.opencode/comfy.local.json`
overrides the shared file. The LoRA must exist in ComfyUI's `models/loras`; a
missing file fails with the installed list.

- **All families wired:** SDXL uses `LoraLoader` chains as before; FLUX2/FLUX3
  and Z-Image insert `LoraLoader` nodes between the loaders and
  `CLIPTextEncode`/model sampling, so both `lora` and `stylePacks` work on them.
  Compatibility is per-asset: use a LoRA trained for the selected model family
  (an SDXL LoRA will not patch a FLUX/Z-Image model meaningfully).
- **Per-call chains:** `lora: [{ name, strength, strength_clip }]` applies after
  the style pack, so it can extend or neutralise it (`strength: 0`).
- `comfy_status` lists `loras` and `stylePacks`; `comfy_list` shows `+N lora`.
- LoRA metadata is recorded and inherited by `replay_from`.

Tested LoRAs (per-asset licences; check before shipping):

- SDXL: `pixel-art-xl.safetensors` (CreativeML OpenRAIL-M, ~163 MB). Measured:
  plain "red fox" at strength 1.0 became pixel art; zero strength reproduced the
  prompt-only result.
- FLUX2: `flux2-klein4b-pixelart-lora-v1-64px.safetensors`
  (`minas2025/klein-4b-pixelart-lora`, Apache-2.0, ~64 MB; trigger `pxlrt`).
  Use strength **0.125** in this ComfyUI: this diffusers PEFT file stores
  `lora_alpha=4`/rank 32 only in metadata (no `.alpha` tensor), so ComfyUI
  defaults alpha to 1.0 and strength 1.0 overdrives/collapses the image; 0.125
  restores the intended 4/32 scale and produces clean pixel art.
- FLUX3: `flux3-klein-angles-lora.safetensors`
  (`akhaliq/flux-3-image-klein-angles-lora`, FLUX Kommunity License, ~77 MB;
  camera-angle `<mva>` LoRA; strength 1.0 verified).
- Z-Image: `z-image-turbo-realism-lora.safetensors`
  (`suayptalha/Z-Image-Turbo-Realism-LoRA`, Apache-2.0, ~82 MB; trigger
  `Realism`; strength 1.0 verified).

### True pixel art

A pixel style + LoRA gives the **look**, not a guaranteed grid: at 768² the model
still draws one-pixel diagonals and anti-aliased edges. `comfy_pixelate` does the
missing post-process locally (PIL in the ComfyUI venv, no model/server):

1. box-downscale to a logical long side (`size`, 16–512),
2. optional palette quantization (`colors`, 0–256; 256 is the indexed-PNG max),
3. nearest-neighbour upscale (`scale`, 1–16).

```js
await tools.comfy_pixelate({
  from: "art/comfy/lora-test/pixel-lora.png",
  size: 128, // logical grid
  colors: 64, // 8/16/24/32/64/128/256; 0 = no quantization
  scale: 8, // 128 → 1024
})
```

- 64/96/128 are the useful logical sizes; lower is chunkier.
- More colours (64/128/256) preserve shading but stop looking like a limited
  console palette; fewer (8/16/24) are more stylised.
- `dither: true` adds Floyd–Steinberg noise during quantization; usually leave it
  off for clean pixel art.
- Output is `<source>-pixel-<size>.png` with `kind: "pixelate"`; `comfy_list`
  labels it `PIXELATE 128px/64c`, and `replay_from` refuses it.
- Do **not** run `comfy_upscale` on pixel art — it smooths the grid and invents
  detail; the tool now refuses pixelated sources with a pointer to
  `comfy_pixelate`.
- To request a specific grid, pass `size` (canonical): e.g. `size: 256` gives a
  256px-long-side logical grid and `size: 16` gives a very blocky 16×9-style
  grid — 16 is fully valid, there is **no 128px minimum**. Aliases `grid`,
  `grid_size` and `width` are accepted but are **not** output-image resizes.
  Read the returned `... grid (<n>px long side)` line to verify what actually
  ran before summarizing, and never claim a parameter clamp that does not exist.
  Output dimensions are logical grid × `scale` (default 8), not the source size:
  1792×1024 at size 16 → 16×9 logical → 128×72 output; size 128 → 128×73 →
  1024×584; size 256 → 256×146 → 2048×1168.
- For cleaner pixel art, generate the pixel-style source at **384–512** before
  pixelating. In the 2026-12-14 FLUX2 test, 384² → 128 grid / 64c / 8x was
  cleaner than 768²; pre-downscaling an existing 768² PNG to 384 first looked
  close to pixelating 768² directly, because pixelate already box-downscales.
  A 64 logical grid is chunkier and loses facial detail.

Tested on the style matrix:

- **Watercolor** pixelates well but loses the paper/wash texture. 64 colours
  keep the washes; 24 flattens them into a more classic pixel palette. Use
  16–32 for chunky sprites, 64+ for painterly pixel scenes.
- **Manga** turns screentone into dither and makes speech-bubble text
  unreadable at a 128 grid. Pixelate **before** lettering, or add text after.
  8 colours give harder contrast; 16 keeps more grey tones.

### Posterize

`comfy_posterize` keeps the full resolution and quantizes colour into flat
bands — the print/poster/comic look, without the pixel grid.

```js
await tools.comfy_posterize({
  from: "art/comfy/flux3-test/base.png",
  levels: 4, // per channel, 2–16
  preserve_edges: true,
})
```

- `levels` (3–6 typical) or `colors` (palette, 2–256; takes precedence).
- `dither` uses Floyd–Steinberg in palette mode only (`colors > 0`); it is
  ignored with per-channel `levels` (the tool warns and reports `dither: false`).
  Usually off for clean bands.
- Common parameter aliases work: `levels_per_channel` → `levels`,
  `dithering` → `dither`, `edge_overlay` → `preserve_edges`, `palette` /
  `palette_size` → `colors`. Prefer canonical names and read the returned
  mode/flags/warnings before describing the result.
- `preserve_edges` overlays detected edges as black lines; useful for print and
  comic plates, but can thicken detail.
- Output `<source>-poster-<n>l.png` (or `<n>c.png`), `kind: "posterize"`;
  `comfy_list` shows `POSTERIZE 4l`, and `replay_from` refuses it.
- Local PIL, no model/server. Use `comfy_pixelate` when you want a sprite grid;
  posterize never downscales.

Tested: a photoreal FLUX3 car at 4 levels becomes a screen-print poster; a manga
panel at 3 levels keeps the page and cleans the greys (lettering stays
gibberish); a watercolor at 16 colours flattens into a poster-like wash. Edge
overlay is optional and best on graphic subjects.

### Posters, flyers and typography

Typography is the part diffusion models still fumble; treat generated assets as
artwork, not as editable type or logos. Checklist for poster/flyer requests:

1. **Generate the art/background first** (often with `aspect: "portrait"` or
   `"banner"`), leaving negative space/safe margins for the copy. Use
   `enhance_prompt: true` for richer concepting, but read the rewritten prompt:
   the local upsampler can invent pose, clothing, lighting and extra text.
2. **Set real text in a design tool** (InDesign/Figma/SVG/HTML) for exact
   spelling, kerning, hierarchy and print bleed. If you ask the model for text,
   keep it to a short headline, render at high resolution, and spellcheck every
   word manually; small or dense lettering often turns into pseudo-glyphs.
3. **Frame and scale with `comfy_crop`** after choosing the art: crop to
   `4:5`, `16:9`, A-series proportions, or an exact `box`, using `anchor` to
   keep the subject, then set output `width`/`height` (one side preserves the
   crop ratio). Use `comfy_upscale` for clean production resolution; never
   upscale pixel art (`comfy_pixelate` instead).
4. **Check the layout at final size**: 5–8% safe margins, headline/CTA
   contrast, no clipped subject, phone-thumbnail legibility for social, and no
   distorted aspect ratio. Re-render or edit the art if copy space is cramped.
5. **Do not promise editable vector logos** or exact brand typography from a
   diffusion model; use real vector/type tools (roadmap #33 covers a possible
   SVG/layout workflow).

Suggested recipe:

```js
// 1. Art draft with copy space
await tools.comfy_generate({
  prompt: "minimal poster background: mountain lake at dawn, large calm sky area for a headline, cinematic",
  aspect: "portrait",
  model: "flux2",
})
// 2. Frame + scale for the final placement (exact 4:5 at 1080×1350)
await tools.comfy_crop({
  from: "last", aspect: "4:5", anchor: "top", width: 1080, height: 1350,
  path: "art/poster/background-4x5.png",
})
// 3. Add and spellcheck the headline in your design tool; upscale art if needed
await tools.comfy_upscale({ from: "art/poster/background-4x5.png", scale: 2 })
```

### Negative presets

| `negative_preset` | What it merges | Use for |
| --- | --- | --- |
| `clean-textures` | `checkerboard, dithering, pixel grid, pixelated noise, halftone` | FLUX3 asphalt/concrete grain (0.149 → 0.025 dither score), any flat surface. |

The preset is merged with — never replaces — the caller's `negative_prompt`,
and is rejected for Z-Image (no negative branch) and FLUX2 (CFG 1 makes
negatives a no-op). Applying negatives changes CFG conditioning, so expect small
composition shifts; skip it when the exact framing matters.

### Aspect presets

| `aspect` | Size | Ratio |
| --- | --- | --- |
| `square` | 1024×1024 | 1:1 |
| `portrait` | 832×1216 | 2:3 |
| `landscape` | 1216×832 | 3:2 |
| `phone` | 768×1344 | 9:16 |
| `wallpaper` | 1344×768 | 16:9 |
| `wide` | 1536×512 | 3:1 |
| `banner` | 1920×432 | ~4.4:1 |

`aspect` only fills dimensions you did not pass: `{ aspect: "portrait", width: 1024 }`
gives 1024×1496; passing both `width` and `height` wins and the preset is
ignored. On a replay, the recorded size is used only when no `aspect` is given,
so `{ replay_from: "last", aspect: "banner" }` re-renders at the banner size
(a re-generation, as always). The model cap still applies (long side 2048,
proportional scale-down).

### Batches

`count: 1–4` renders that many images in one ComfyUI pass — one prompt, one seed,
different noise per image. Files get a `-01`, `-02`… suffix when `count > 1`,
and the metadata records `batchIndex`/`batchCount`. Use it for the normal
"give me four ideas" loop instead of four round trips. Batch size multiplies
VRAM use, hence the cap.

### Website banners

Tested with the same seed at 3:1, 4:1 and 1920×432 (4.44:1), landscape and a car:

| Model | 1536×512 | 2048×512 | 1920×432 |
| --- | --- | --- | --- |
| Z-Image Turbo | coherent | coherent, ~8 s warm | coherent, ~8 s warm |
| SDXL | coherent | coherent, ~7 s warm | coherent, ~6 s warm |
| FLUX 3 Klein | not tested | coherent, ~30 s warm | coherent, ~23 s warm |

**Neither model mangled 4.4:1 on these prompts.** All six banners were usable: no
duplicated subjects, no stretching. What breaks wide images is not the ratio
alone but:

- **Ratios far beyond 4.5:1** — not tested here, but vertical room runs out and
  compositions tend to duplicate or squash.
- **A single centred subject** asked for at panoramic size — models often duplicate
  it or squash it to fill the width.
- **A non-panoramic prompt** ("a portrait of …") stretched to 4:1.

Recommended:

- **Photoreal landscape/product banners** → `z-image-turbo` for speed, `flux3`
  for the final: clean at 4:1 and 4.44:1, with the most detail, at ~30 s per
  2048×512.
- **Anime/illustration banners, or when negatives matter** → `sdxl`: better style
  control, slightly more painterly at 4:1.
- Prompt the panorama explicitly: "layered ridges, horizon, wide shot, panoramic".
- Use `aspect: "banner"` or `"wide"`, then override `width` for the site
  (`{ aspect: "banner", width: 1600 }` → 1600×360).
- If a specific banner still mangles, render at **2:1** (2048×1024), crop the
  middle band to the site ratio, then upscale 2x. You lose some sky/foreground
  but keep a coherent composition.

## Metadata and seed reuse

Every render is stored twice over, on purpose:

- **Inside the PNG** as an `iTXt` chunk with keyword `comfy_local`, holding
  `{prompt, negativePrompt, model, seed, width, height, steps, sampler,
  scheduler, promptId, durationMs, createdAt}`. Survives moving or renaming the
  file, and is readable by anything that parses PNG text (`exiftool`, ComfyUI,
  A1111 tooling).
- **Next to it** as `<file>.png.json`, a pretty-printed copy that is easy to read
  and edit.

Read metadata with `comfy_metadata({ file: "<name>.png" })`,
`comfy_metadata({ file: "<name>.png.json" })`, or `file: "last"` — no need to
open `.png.json` relative to the working directory. Bare filenames (and relative
paths like `subdir/foo.png`) are resolved against the session directory, the
resolved output directory and `<session>/art/comfy/`; masks also check
`<session>/art/masks/`. Bare names also search subfolders of the output
directories (e.g. `local_ai_test/foo.png` or just `foo.png`) and work without
the `.png` extension. The same fallback applies to `from`, `mask`,
`seed_from`, `replay_from` and other file inputs, and missing-path errors name
the output directory checked.

ComfyUI's own `prompt`/`workflow` chunks are left untouched, so older renders
that predate this feature are still readable. `comfy_list` and `seed_from`
recover metadata in this order:

1. sidecar `<file>.png.json`
2. PNG `comfy_local` chunk
3. ComfyUI's `prompt` chunk (workflow graph: seed, prompt text, latent size, steps)
4. legacy filename `<epoch-ms>-<seed>[-NN|-edit].png` only (new
   `<timestamp>-<slug>.png` names never parse as a seed)

That means `seed_from` works on renders made before the metadata feature, and
`comfy_list` can show their prompt and settings rather than just a filename.

`seed_from` carries **only the seed**. It does not inherit the prompt, size,
steps, model or sampler — pass those explicitly if you want a true replay. The
sidecar path itself is accepted too, so `seed_from: "art/comfy/foo.png.json"`
works the same as the PNG.

`replay_from` is the true replay: it fills prompt, negative prompt, model, size,
steps and seed from the metadata, and explicit arguments override individual
fields. So `{ replay_from: "last", steps: 12 }` is a controlled variation, while
`{ replay_from: "art/comfy/foo.png" }` alone reproduces the render. Verified
pixel-identical (0 differing pixels) on the same machine, ComfyUI build and
driver; the file bytes still differ because `createdAt`, `durationMs` and
`promptId` are fresh.

There is deliberately **no output cache yet**: an identical request re-renders.
A cache would need to key on sampler, scheduler and CFG as well as prompt and
seed, and silently serving an old file during experimentation is worse than
paying 15 seconds.

## Drafts, replays and upscaling

Concept work wants speed, production wants pixels. They are different
operations, and the difference is measurable:

| You want | Call | What happens |
| --- | --- | --- |
| A fast idea at 256–512 | `comfy_generate` at that size, 4–6 steps | 0.7–7 s warm on this card |
| The **same image** again | `replay_from` | Pixel-identical (verified, 0 differing pixels) |
| The same image, **larger** | `comfy_upscale` | Composition preserved; texture and sharpness are synthesized |
| A **new** render at a new size | `replay_from` + `width`/`height` | The scene drifts — this is a re-generation |

The rule: **draft at the smallest size that will still survive the upscale,
improve it at that size, then upscale once.** Never replay to a larger size and
expect the same frame.

Why `width`/`height` is not a zoom knob: the seed seeds a noise tensor shaped by
the latent grid, so 256² and 1024² do not receive the same noise. Replaying the
apple render at 1024² (same prompt, same 4 steps, same seed) produced a similar
apple — but bigger in frame, restaged, with water droplets that the 256² render
never had. That is the model spending its new detail budget, not an upscale.

Measured on that apple (256², 4 steps, seed `20202020`), comparing each result
downscaled back to 256² against the original:

| Result | MAD (0–1 luma) | Read |
| --- | --- | --- |
| Exact replay at 256² | 0.000 | Identical pixels |
| `comfy_upscale` 4x, downscaled | 0.018 | Same image, sharpened; no new objects |
| Native re-generation at 1024² | 0.078 | Same idea, different picture |

`comfy_upscale` never runs the prompt or the sampler. The graph is literally
`LoadImage → UpscaleModelLoader → ImageUpscaleWithModel → SaveImage`, so the
model can only resample what is already in the pixels: it sharpens edges and
invents plausible micro-texture (grain, pores, fibre), but it cannot add a
droplet that was not there. Re-generating, by contrast, redraws the scene.

### The practical ladder

1. **Concept** — `flux2` at 512²/1024², 4 steps (~2–3.5 s warm) is the fastest
   loop; Z-Image 512² is an alternative when its photoreal look fits. Use 256²
   only for thumbnails or composition checks. If the draft looks undercooked,
   replay it at the **same** size with more steps first — that keeps the noise
   field and usually the layout — then upscale the better version.
2. **Choose and iterate** — `comfy_list` to find the one, `seed_from` for
   variations, `replay_from` to re-run it exactly.
3. **Production** — repeat the chosen prompt on `flux3` at 1024²/30 steps, then
   `comfy_upscale({ from: "<that file>", scale: 4 })` (a 512² draft becomes 2048²
   in ~3 s warm).

Fast tier: **FLUX.2 Klein 4B distilled** (4B, 4 steps, Apache-2.0) measured
**3.5 s** per 1024² warm. It is smaller and faster than FLUX3, and supports
references and edits; FLUX3 remains the quality fallback.

Measured on this setup (RX 7900 XTX):

| Step | Time |
| --- | --- |
| 256² generate, 4 steps | 0.7 s warm |
| 256² → 1024² (x4) | 10.4 s first call (model load), then ~3 s |
| 512² generate, 4 steps | 7.0 s warm |
| 512² → 2048² (x4) | 2.8 s warm |
| 256² → 512² (x2) | 0.7 s warm |

So a 2048² production render costs about 10 s total through this route, versus
~20 s for a native 1024² generation and a different-looking 2048² attempt.

### Measured example: anime cityscape (SDXL)

Base render: 1024×512, SDXL base 1.0, 25 steps, seed `424242`, 17.5 s. Every
number below is that one file, downscaled back to 1024×512 for comparison.

| Operation | Result | Time | MAD vs base |
| --- | --- | --- | --- |
| Base generation | 1024×512 | 17.5 s | — |
| `comfy_upscale` 2x (`x2plus`) | 2048×1024 | 1.4 s | 0.026 |
| `comfy_upscale` 4x (`anime_6B`) | 4096×2048 | 2.2 s | 0.032 |
| `comfy_upscale` 4x (`x4plus`, general) | 4096×2048 | 5.6 s | 0.029 |
| `replay_from` + 2048×1024 | 2048×1024 | 15.4 s | **0.245** |
| `replay_from` + 4096×2048 | 2048×1024 (capped) | 0.7 s (cache) | 0.245 |

The two replays are **pixel-identical** to each other: asking for 4096×2048 is
scaled back to 2048×1024 by the model cap before anything is sampled, so a "4x
replay" is not a 4096 image at all. It is also a completely different city from
the base — skyline, signage and car placement all change (MAD 0.245, the same
order as a different seed), while both upscales stay recognisably the same frame.

### Does a more specific prompt help?

No. Same seed, same 1024×512 start, but a much more specific prompt (red
hatchback on the left, tall pink sign on the right, umbrellas ahead, low camera
angle, 35 mm lens), replayed at three sizes:

| Replay target | MAD vs its base | Edge correlation | Palette similarity |
| --- | --- | --- | --- |
| 1280×640 (1.25x) | 0.267 | 0.04 | 0.83 |
| 1536×768 (1.5x) | 0.242 | 0.04 | 0.80 |
| 2048×1024 (2x) | 0.236 | 0.06 | 0.72 |
| *Same size, new seed* | *0.287* | *0.01* | *0.84* |

Every replay is as different as a new seed, and **even a 1.25x change re-rolls
the scene** — there is no "small nudge" resolution step. Edge correlation near
zero means no structure survives; only the palette and general style do, because
those come from the prompt. The prompt was not the problem: the noise field is.

### Same size, changed colours (the controlled case)

The contrast: a **same-size** replay with an edited prompt keeps the frame.
Measured on the anime motorcycle render (SDXL, 1024×512, seed `880012`):

| Edit, same size + seed | Global MAD | Edge corr. | Bike-region MAD |
| --- | --- | --- | --- |
| White bike + red lights → matte black + cyan | 0.093 | 0.47 | 0.144 |
| Night sky → deep violet sky | 0.070 | 0.57 | 0.116 |
| Both changes | 0.099 | 0.48 | 0.144 |
| *2x replay of the same base (reference)* | *0.252* | *0.04* | — |

Rider pose, bike position and angle, skyline, sign placement and reflections all
stay put; the requested colour changes, plus small incidental drift (visor tint,
one traffic light, reflection hues). Two caveats: colour words are **global** —
"violet sky" also tinted the bike and the wet road — and any prompt edit can
redraw small props. Use a same-size replay for colour/style variations; never a
size change.

At 100% zoom the two 4x models differ in character: `anime_6B` keeps the flat
colour and clean outlines and smooths the neon signs, while `x4plus` adds
photographic grain and edge ringing that looks wrong on line art. For
illustration, pass the anime model explicitly:

```js
await tools.comfy_upscale({ from: "art/comfy/anime/city-1024x512.png", scale: 4, model: "RealESRGAN_x4plus_anime_6B.pth" })
```

### Honest limits

- **4x from 256² looks soft and slightly waxy.** ESRGAN cannot recover detail
  that was never sampled. Draft at 512² if the final will be 2048².
- **It hallucinates texture, not content.** Grain and sharpening are invented;
  objects, faces and text are only preserved or degraded. Upscaling cannot fix
  a mangled hand, and repeated upscaling compounds the smoothing.
- **It is not a face restoration model.** GFPGAN or CodeFormer would be the
  tool for that; ESRGAN treats faces like any other texture, so upscaling a
  blurry face gives a bigger blurry face.
- Upscaled files record `kind: "upscale"` and
  `upscale: {model, from, factor}`, so `comfy_list` labels them and
  `replay_from` refuses them with a pointer back to the source.
- Output size is bounded by VRAM, not by the 2048 cap that applies to
  `comfy_generate`; 512² → 4x is comfortable here, 2048² → 4x (8192²) is not.

### Installing an upscaler

ComfyUI loads upscale models from `<comfy-home>/models/upscale_models` with
`UpscaleModelLoader`, which uses **spandrel** (0.4.2 here, bundled with
ComfyUI 0.46). Nothing needs to be pip-installed for ESRGAN; `comfy_status`
lists what is present under `upscalers`, and nothing is downloaded
automatically.

```sh
D=~/AI_Workspace/ComfyUI_project/ComfyUI/models/upscale_models
curl -L -o "$D/RealESRGAN_x4plus.pth" \
  https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth
curl -L -o "$D/RealESRGAN_x2plus.pth" \
  https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.1/RealESRGAN_x2plus.pth
curl -L -o "$D/RealESRGAN_x4plus_anime_6B.pth" \
  https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.2.4/RealESRGAN_x4plus_anime_6B.pth
```

| File | Size | Scale | SHA-256 (verified) |
| --- | --- | --- | --- |
| `RealESRGAN_x4plus.pth` | 67 MB | 4x | `4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1` |
| `RealESRGAN_x2plus.pth` | 67 MB | 2x | `49fafd45f8fd7aa8d31ab2a22d14d91b536c34494a5cfe31eb5d89c2fa266abb` |
| `RealESRGAN_x4plus_anime_6B.pth` | 18 MB | 4x | `f872d837d3c90ed2e05227bed711af5671a6fd1c9f7d7e91c911a61f155e99da` |

All three are **BSD-3-Clause** (Real-ESRGAN), so commercial use is fine. The
general models suit photos and product shots; `anime_6B` is the
cartoon/illustration counterpart and is 4x only (there is no x2 anime model in
that release). Other spandrel architectures work too — pass `model` with the
exact file name — but non-commercial extras (`spandrel_extra_arches`) are not
installed, so their weights will be rejected.

## Configuration

Resolution order: **environment > `comfy.json` > auto-detection**.

- `COMFYUI_HOME` (env) — highest priority.
- `~/.config/opencode/comfy.json` — optional, for a fixed setup. Environment
  variables of the same name still win.

  ```json
  {
    "home": "/srv/ComfyUI",
    "python": "/srv/ComfyUI/venv/bin/python",
    "url": "http://127.0.0.1:8188",
    "idleTimeoutMinutes": 15,
    "keepComfyOutput": false
  }
  ```

  `~` expands to the home directory. The file is read at plugin load; a broken
  file is reported by `comfy_status` as `configError` and ignored.
- Auto-detection — if neither is set, the first candidate with `main.py` is
  used: `~/AI_Workspace/ComfyUI_project/ComfyUI`, `~/ComfyUI`, `~/comfyui`,
  `~/Projects/ComfyUI`, `~/src/ComfyUI`, `/opt/ComfyUI`. The Python interpreter
  defaults to the nearest `venv/bin/python` (sibling, `./venv`, `./.venv`).

Environment variables — set them in your shell profile or the service
environment (`opencode service set env NAME value`). They override the file:

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMFYUI_HOME` | auto-detected checkout | Directory containing `main.py`. |
| `COMFYUI_PYTHON` | nearest `venv/bin/python` | Interpreter with torch/ROCm. |
| `COMFYUI_URL` | `http://127.0.0.1:8188` | Server base URL. |
| `COMFYUI_LOG` | `/tmp/opencode-comfyui.log` | Auto-start log. |
| `COMFYUI_START_TIMEOUT_MS` | `180000` | Server boot timeout. |
| `COMFYUI_GENERATION_TIMEOUT_MS` | `900000` | Per-image timeout. |
| `COMFYUI_IDLE_TIMEOUT_MINUTES` | `15` | Auto-stop ComfyUI after this many idle minutes; `0` disables. |
| `COMFYUI_KEEP_OUTPUT` | unset (delete) | Keep ComfyUI's own `output/opencode_*` duplicate. |
| `COMFYUI_OUTPUT_DIR` | `<project>/art/comfy` | Default output dir when the project has no config. |
| `COMFYUI_SLUG_MAX_LENGTH` | `40` | Max prompt-derived/explicit slug length in characters (16–120), capped at a word boundary. Project `slugMaxLength` config takes precedence. |
| `COMFYUI_SUBJECT_TILE_MODE` | `fallback` | Subject addition/replacement route: `fallback` (one masked `comfy_edit` attempt, then subject tiles on failure) or `direct` (skip masked edit, go straight to `comfy_subject_tile`). Project `subjectTileMode` config takes precedence. |

### Project output directory

Without an explicit `path`, renders, edits, `comfy_list` and `"last"` default to
the first of:

1. `<project>/.opencode/comfy.local.json` → `{ "outputDir": "assets/hero" }`
2. `<project>/.opencode/comfy.json`
3. `$COMFYUI_OUTPUT_DIR`
4. `<project>/art/comfy/`

```json
// .opencode/comfy.json (committable)
{ "outputDir": "assets/hero", "slugMaxLength": 32, "subjectTileMode": "direct" }
```

`slugMaxLength` (16–120, default 40) caps generated and inherited filename slugs
at a word boundary; project-local `.opencode/comfy.local.json` overrides the
shared project file, and `COMFYUI_SLUG_MAX_LENGTH` overrides the default when no
project value is set. Explicit `slug` still names an individual render/mask.
`subjectTileMode` is `"fallback"` (default: one masked `comfy_edit` attempt,
then subject tiles on failure/correction) or `"direct"` (skip the masked edit
for subject addition/replacement and call `comfy_subject_tile` directly with a
verified mask; a masked `comfy_edit` is refused with `DIRECT_SUBJECT_TILE`
unless `prefer_subject_tile: false` is passed). Precedence: project-local >
shared project > `COMFYUI_SUBJECT_TILE_MODE` > `fallback`; read per call.

Relative paths resolve against the **project root**, `~` expands to the home
directory, and the files are read **per call**, so edits apply without a reload.
A missing directory is created; an unwritable one fails with a readable message.
Put machine-specific paths in `.opencode/comfy.local.json` and gitignore it
(shared config wins only when no local file exists). A malformed file is ignored
and reported as `outputError` in `comfy_status`.

This affects `comfy_generate`, `comfy_edit`, `comfy_list` and every `"last"`
lookup; `comfy_upscale` still writes next to its source, and an explicit `path`
always wins. The same project file can also hold `styles` (project style
overrides/new presets) and `stylePacks` (see [Style packs](#style-packs-lora)).

`comfy_status` reports the resolved `home`, `python`, `configSource`
(`env`/`config`/`auto`), `configFile`, plus `outputDir`, `outputSource`, `slugMaxLength`/`slugMaxLengthSource`
(`project-local`/`project`/`env`/`default`), `outputConfigFile`,
`outputDirExists`, `subjectTileMode`/`subjectTileModeSource`/`subjectTileModeFile`
and any `outputError`/`subjectTileModeError`. When the server is running it also
reports `queue: {running, pending}`, an `idle` block (`timeoutMinutes`, `busy`,
`queued`, `lastActivityAt`, `lastIdleStopAt`), and `modelDiscovery` (source
`object_info` or `filesystem`, plus all loader dropdown files).

## Behaviour and notes

- **The first call after a reboot pays the model load** (roughly 15–30 s on
  this card). Later calls reuse the loaded model and are much faster.
- **ComfyUI is started on demand**, detached, with
  `--base-directory … --disable-auto-launch`. Output is appended to
  `COMFYUI_LOG`.
- **ComfyUI is normally left stopped**; the plugin starts it again when needed.
  Call `comfy_stop_server` from the chat to release its VRAM immediately; it
  only targets the ComfyUI process for the configured checkout/port. The
  `pkill -f "[C]omfyUI/main.py"` fallback still works.
- **Idle shutdown** — after the last ComfyUI activity, the plugin auto-stops the
  server after `idleTimeoutMinutes` (default **15**, env
  `COMFYUI_IDLE_TIMEOUT_MINUTES`, `0` disables). It skips while a local request
  is active or the ComfyUI queue has running/pending jobs. The next render
  starts it again. `comfy_status` shows countdown/activity state.
- **Queue awareness and serialization** — progress lines include queue state
  (`Rendering (queue: 1 running, 2 pending)`, `Queued: position 2 of 3 (1
  running)`, etc.). Concurrent calls from different sessions are serialized
  client-side per server URL instead of interleaving; the waiting call reports
  `Waiting for another local ComfyUI request to finish`.
- **Images are returned as file content** — image-producing tools include the
  PNG as `Tool.FileContent` data URL(s) alongside the text summary, so the
  TUI/desktop can show thumbnails instead of only paths. Batch calls include all
  rendered files.
- **Per-step progress over WebSocket** — before/while waiting the status line
  reports queue position (`Queued: position 2 of 3 (1 running)`); once execution
  starts, a WebSocket connected to `/ws?clientId=…` reads ComfyUI `progress` and
  `progress_state` events and reports real step counts
  (`Rendering 12/30`). If the socket cannot connect, polling `/queue` and
  `/history` still provides Rendering/Waiting fallback status.
  **Client caveat (OpenCode 2.5.1):** in Desktop, plugin tools are invoked
  inside Code Mode; OpenCode passes nested tools a no-op progress callback
  (`progress: () => {}`), so these statuses are discarded before reaching the
  session event stream (only `toolCalls` running/completed events appear), and
  the generic Desktop tool row renders only the Working spinner without reading
  progress metadata. The backend is ready for clients that forward/render
  `Tool.Progress`; Desktop visibility needs an OpenCode client/server fix.
- **Upscaling uploads, then cleans up.** The source PNG is posted to ComfyUI's
  `input/` for the pass and deleted once the graph finishes, so `input/` does
  not fill with copies. Its output copy is removed like any other render.
- **Renders are stored once, not twice.** After downloading and saving a PNG, the
  plugin deletes ComfyUI's own `output/opencode_*` copy (best effort, and only
  files it created). Set `keepComfyOutput: true` in `comfy.json` or
  `COMFYUI_KEEP_OUTPUT=1` to keep both. Files from before this behaviour can be
  pruned with `rm "$COMFYUI_HOME"/output/opencode_*.png`.
- **A dead server fails fast.** If ComfyUI crashes mid-render, the call aborts
  after a few missed polls with a pointer to `COMFYUI_LOG` instead of waiting
  for the 15-minute generation timeout. On this ROCm setup, switching directly
  from Z-Image to SDXL once caused a GPU memory-access fault while loading the
  checkpoint; stopping the server between model families avoids it.
- **Stopping the session cancels the job.** `context.signal` is wired to
  `POST /interrupt`; the render throws `Cancelled` instead of continuing in the
  background. Local PIL post-processes (`pixelate`, `posterize`) are too fast to
  matter.
- **Platform support** — Linux uses `/proc` (with `ps` fallback), `venv/bin/python`,
  signals and `~/.config/opencode`. macOS uses `ps` and `venv/bin/python`; Windows
  uses `venv\Scripts\python.exe`, PowerShell CIM process discovery, `taskkill`
  with `/T`/`/F` escalation, `windowsHide` launch, and the OS temp directory for
  logs. `candidateHomes` includes platform-specific defaults. Windows manual
  install steps are in the top-level README; Linux is the only live-tested OS.
- **Plugin edits reload automatically.** Loading a brand-new plugin directory
  needed a one-time `opencode service restart`; subsequent edits are watched
  (`~/.config/opencode/plugins/comfy/{index,core}.ts`).
- **External-directory permission** is granted in
  `~/.config/opencode/opencode.jsonc` for
  `AI_Workspace/ComfyUI_project/**` and the plugin directory. Without it,
  tools and shell commands outside the project are denied even though the
  server starts fine.
- Images default to the **resolved output directory** (project config,
  `COMFYUI_OUTPUT_DIR`, or `art/comfy/`), named `<YYYYMMDD-HHMMSS-mmm>-<slug>.png`
(prompt-derived or explicit `slug`; batch gets `-01`; edits `-edit`). Pass
  `path` to change the name or location; an absolute path can leave the repo.
  Gitignore the output directory if you do not want renders tracked; this repo
  ignores `art/`.
  Clean the folder periodically if the duplication bothers you.
- The negative prompt is only wired for SDXL because Z-Image's official graph
  uses `ConditioningZeroOut` for the negative branch.

## Limitations

- **MiniMax H3 is not wired.** FLUX 3 Klein now is; MiniMax (21 GB diffusion + 27 GB text encoder) still needs its own graph (see recommendations).
- **Batches are capped at four images per call.** Enough for drafting, safe for
  24 GB of VRAM; larger batches need more memory than the cap allows.
- **FLUX 3 fine texture is grain-heavy.** 30 steps removes the 20-step 4 px
  lattice, but asphalt and gravel are drawn as single-pixel grain (visible at
  high zoom). A `negative_prompt: "checkerboard, dithering, pixel grid,
  pixelated noise, halftone"` reduced it ~6× in testing; smoothing in post also
  helps.
- **LoRAs work on all model families**, but matching is per-asset: SDXL LoRAs
  target SDXL checkpoints, FLUX2/FLUX3 LoRAs target their respective Klein
  models, and Z-Image LoRAs target Z-Image. Incompatible LoRAs load with key
  warnings or are ignored rather than adapting automatically.
- **Reference conditioning is FLUX3/FLUX2 only.** `comfy_reference` keeps
  identity across new scenes, but there is no SDXL IP-Adapter/PhotoMaker path
  yet, and references guide rather than pixel-lock the subject.
- **FLUX2 is a draft model.** At CFG 1 its negative prompt has no effect, so
  `negative_preset` is rejected; 4-step edits are subtle at best. Use FLUX3 for
  finals and stronger edits.
- **Editing is img2img + mask (+ optional SDXL ControlNet or `sdxl-inpaint`).**
  `comfy_edit` re-renders the source rather than moving pixels; base-model
  masked edits at high strength can leave a seam or invented detail at the mask
  edge. Use `model: "sdxl-inpaint"` (requires a mask) for the dedicated 9-channel
  inpaint checkpoint. SDXL edits accept a `control_image` guide to lock
  structure; ControlNet on `sdxl-inpaint` and FLUX/Z-Image ControlNet branches
  remain open.
- **Illustrated styles want FLUX 2 or SDXL, not FLUX 3.** Tested 2026-12-13 on
  the same beach prompt: FLUX 2 produced a page-framed colour manga panel, SDXL
  a retro ink-comic variant, while FLUX 3 — even with `style: "anime"` and
  photo-suppressing negatives — kept returning a posterised photograph once a
  reference image was attached. `manga` is black-and-white by design; use
  `manga-color` on FLUX2 for colour pages (or `anime` plus manga wording).
  Smooth shading likewise comes from dropping "screentone dots" and asking for
  flat cel fills — FLUX2 at CFG 1 ignores negatives. The plugin warns on
  illustrated styles + FLUX3 + references.
- **Small subjects lose facial detail.** With the 2048 long-side cap, a
  head-to-toe frame puts the face near 80 px — below what FLUX3 resolves at 30
  steps, so eyes and expression can come out wrong even when the rest of the
  frame is clean. `comfy_reference` carries identity but cannot recover detail
  the latent never had. Framing changes re-roll the face; changing resolution
  does too. See roadmap 30/31 for the detail pass and the paired-framing
  workflow.
- **Model-specific sampling quirks remain.** Per-call sampler/scheduler/CFG/
  shift overrides and LoRA chains exist, but FLUX always uses Flux2Scheduler,
  `shift` is Z-Image only, and FLUX2 negatives are a no-op at CFG 1.
- **MiniMax `int8_convrot` weights are unverified here.** The 21 GB diffusion
  model plus 27 GB text encoder (48 GB total) will stream through 24 GB VRAM at
  a significant speed penalty, and the `convrot` int8 variant has been reported
  to render black on newer RDNA (gfx12xx). It would need a smoke test before
  trusting it.

## Suggested enhancements

Roughly in value order for this setup. Numbering is stable, so later rows are
not necessarily lower value — they are newer asks.

| # | Enhancement | Why it matters | Effort |
| --- | --- | --- | --- |
| 1 | **Image-to-image / edit tool** (`comfy_edit`) | *Done (img2img + mask + dedicated inpaint).* `comfy_edit` uploads the source, encodes it, re-noises at a `strength`, and optionally restricts changes to a PNG or box mask; prompt/model/size/seed default to the source. Dedicated `sdxl-inpaint` model uses `InpaintModelConditioning` (soft full latent-mask conditioning; requires a mask, edit-only) alongside the base `SetLatentNoiseMask` path; snapshot/stub/error tests and live 768² masked edit plus an old/new feathered-mask edge comparison verified. Decisions recorded below (also see #27 for SDXL ControlNet guides). | M–L |
| 2 | **FLUX 3 Klein graph** | *Done.* Third model: UNETLoader + `CLIPLoader type=flux3` + Flux2Scheduler/CFGGuider custom sampler, 30 steps at CFG 5. ~35 s per 1024² warm. Styles (lead-in), aspects, batches and edits all work. | S |
| 3 | **Batch size + multi-return** | *Done.* `count: 1–4` renders variations in one pass via the model's native batch; files get `-01…` suffixes and metadata records the index. | S |
| 4 | **Dynamic model discovery** | *Done.* `refreshModelCatalog` reads `/object_info/{UNETLoader,CheckpointLoaderSimple,CLIPLoader,VAELoader}` when the server is running and caches the exact dropdown options for graph building/status (`modelDiscovery.loaders`), with filesystem fallback when stopped. `sdxl` accepts any discovered checkpoint; new `model_file` on generate/edit selects and validates an exact UNET/checkpoint file. Tested against a stub `/object_info`; live verified on ComfyUI. | M |
| 5 | **Sampler/scheduler/CFG/LoRA overrides** | *Done.* LoRA chains plus per-call `sampler`, `scheduler`, `cfg` and `shift` (Z-Image) on generate/edit; actual values recorded. FLUX uses Flux2Scheduler. | S–M |
| 6 | **Second-pass upscale** | *Done.* `comfy_upscale` runs `UpscaleModelLoader` + `ImageUpscaleWithModel` on an existing render (RealESRGAN 2x/4x), preserving composition; measured 512² → 2048² in 2.8 s and 2048² → 8192² (8K) in 51 s via ComfyUI's internal tile loop (#23). | S |
| 7 | **Idle shutdown** | *Done.* Auto-stops ComfyUI after the last activity once `idleTimeoutMinutes` passes (default 15; env `COMFYUI_IDLE_TIMEOUT_MINUTES`, 0 disables). Skips while a local request is active or the ComfyUI queue is busy; `comfy_status.idle` reports state. | S |
| 8 | **Per-step progress over WebSocket** | *Done (backend); Desktop 2.5.1 visibility blocked.* `submitAndWait` connects `/ws?clientId=…` with the submitting client id, parses `progress` and `progress_state` events into `Rendering 12/30` statuses, filters prompt ids and duplicate/utility 0/1 transitions, and keeps polling `/queue` + `/history` as fallback. Verified live (FLUX2: `Rendering 1/4` → `4/4`) and with a stub WebSocket in tests. **Limitation:** OpenCode 2.5.1 Code Mode passes nested tools a no-op progress callback (`progress:()=>p`) and Desktop's generic tool row doesn't render progress metadata, so Desktop shows Working until completion; revisit when OpenCode forwards nested progress. | M |
| 9 | **Cancellation** | *Done.* `context.signal` is wired to `POST /interrupt`; stopping the session aborts the render with `Cancelled`. | S |
| 10 | **PNG metadata + sidecar + seed reuse** | *Done.* `comfy_local` iTXt chunk plus a `<file>.png.json` sidecar; filenames are `<YYYYMMDD-HHMMSS-mmm>-<slug>.png` (no seed in name; legacy `<epoch>-<seed>.png` still parses seed as fallback); `seed_from` accepts a path or `"last"`, reading metadata then workflow chunk/legacy filename. `comfy_metadata` reads a PNG/sidecar/`"last"`, and bare filenames resolve in the session dir, resolved output dir and `art/comfy` across tools (masks also `art/masks`). Output caching remains open. | S |
| 11 | **Return the image as file content** | *Done.* Image-producing tools return a text part plus `Tool.FileContent` PNG data URLs (`mime: image/png`, basename), so the TUI/desktop can render thumbnails; batch/reference/frame-set results include every image. | S |
| 12 | **JSON config file** | *Done.* `~/.config/opencode/comfy.json` with env overrides, auto-detection, and validation surfaced in `comfy_status`. | S |
| 13 | **Per-project output directory** | *Done.* `.opencode/comfy.json` (shared) or `.opencode/comfy.local.json` (machine-specific) sets `outputDir`; precedence local > shared > `COMFYUI_OUTPUT_DIR` > `art/comfy`, read per call. Affects generate/edit/list/"last"; status reports the source. | M |
| 14 | **Recent-render list** (`comfy_list`) | *Done.* Newest-first list with prompt, seed, model, size and steps; uses the same metadata chain, so pre-feature renders show up without sidecars. | S |
| 15 | **Model profiles + style presets** | *Done (built-in catalog + project overrides + default model routing).* All 14 built-in presets; project `.opencode/comfy.json` / local `comfy.local.json` `styles` can override string fields or add new ids with `defaultModel`, local wins; tool schema accepts style strings so project ids work without restart; `comfy_status.styles` shows source/defaultModel and `styleConfigErrors` reports invalid entries. Each style selects its default model when `model` is omitted; explicit `model` overrides. Live verified with a project-defined `poster-test` style (default flux2). | S–M |
| 16 | **Aspect-ratio presets** | *Done.* `square`, `portrait`, `landscape`, `phone`, `wallpaper`, `wide` (3:1) and `banner` (1920×432); one explicit side scales the other. | S |
| 17 | **Prompt enhancement** | *Done.* `enhance_prompt: true` runs the installed qwen3.5_9b upsampler locally via `TextGenerate` (the ComfyUI Prompt Enhance blueprint uses Gemini instead). Original kept as `basePrompt`. | S |
| 18 | **Output hygiene** | *Done.* The plugin deletes ComfyUI's `output/opencode_*` duplicate after saving; `keepComfyOutput`/`COMFYUI_KEEP_OUTPUT` opts out. Upscale uploads were already cleaned. | S |
| 19 | **Portability (Windows/macOS)** | *Done (Linux live-tested; Windows/macOS helper-tested only).* Platform candidates in `candidateHomes`/`pythonCandidates` (`venv/Scripts/python.exe` on Windows), process lookup via `/proc` (Linux), `ps` (Linux/macOS), PowerShell `Get-CimInstance Win32_Process` (Windows), `taskkill /T` + `/F` fallback, `windowsHide` launch, `os.tmpdir()` logs, and Windows manual-install docs (Git Bash/WSL or PowerShell copy). Actual Windows/macOS ComfyUI runs still need verification on those machines. | M |
| 20 | **Graph regression tests** | *Done.* `test/graphs.test.ts` snapshots generate/edit/enhance/upscale graphs for every model (including references, LoRA chains, ControlNet, masks, batches), plus a golden FLUX2 render at seed 424242 served by a stub HTTP server and checked by IDAT SHA-256. Runs with plain Node; GitHub Actions workflow added. `UPDATE_SNAPSHOTS=1` refreshes snapshots intentionally. | M |
| 21 | **Queue awareness** | *Done.* `comfy_status` reports `queue: {running, pending}`; progress lines include queue depth and our pending position (`Queued: position 2 of 3 (1 running)`); concurrent local calls are serialized per server URL FIFO with a clear waiting status. | S–M |
| 22 | **Replay from metadata** (`replay_from`) | *Done.* Re-renders with the recorded prompt, model, size, steps and seed, with explicit arguments overriding per field. Pixel-identical on the same setup; useful as a baseline before `comfy_edit` variations. | S |
| 23 | **Tiled or latent upscale for 4K–8K** | *Done (verified, no new graph needed).* ComfyUI 0.46's `ImageUpscaleWithModel` already runs `comfy.utils.tiled_scale` with 512 px tiles, 32 px overlap, linear feathered blending, and OOM tile halving to 128 px. Live verified 2048² → 8192² (RealESRGAN_x4plus) on the 24 GB card: **51.0 s**, 25 MB PNG, no seams in the test pattern. `comfy_upscale` now records `tiled: true` for sources >512 px and notes the tiled pass in output; a dedicated latent upscaler remains optional, not required for 4K–8K. | M |
| 24 | **Reference conditioning** (`comfy_reference`) | *Done (FLUX3/FLUX2).* Accepts 1–4 reference PNGs, VAE-encodes them and chains `ReferenceLatent` on positive and negative conditioning; references are recorded and inherited by `replay_from`. The SDXL IP-Adapter/PhotoMaker path remains open. | M–L |
| 25 | **Style packs** (LoRA/checkpoint-aware styles) | *Done (SDXL + FLUX2/FLUX3 + Z-Image).* Per-call `lora` chains and project `.opencode/comfy.json` `stylePacks` bind a style id to a LoRA and strengths; graph builders insert `LoraLoader` chains for all four families (SDXL rewires CLIP/text encoders; FLUX/Z-Image insert before conditioning/sampling). Metadata/list/replay record the chain; LoRA compatibility is per-asset. Test LoRAs installed for FLUX2/FLUX3/Z-Image; live verified FLUX2 pixel-art (strength 0.125), FLUX3 angles (1.0), Z-Image Realism (1.0); 69 tests incl. new graph snapshots. | M |
| 26 | **Extended prompt-only styles** | *Done and tested.* Added `watercolor`, `ink`, `manga`, `manga-color`, `pixel`, `vintage` and `blueprint`; 2026-12-14 three-model comparison added per-style default models (see style table) and FLUX2 references for photoreal finals. FLUX2 gives best colour manga and pen hatching; manga needs a colour-free prompt for pure B/W; SDXL wins watercolor/vintage/graphic/illustration/blueprint; pixel uses lower-res source + `comfy_pixelate` (#32). Blueprint labels remain unreliable. | S |
| 27 | **Pose/structure control** | *Done (SDXL generate + edit).* `control_image` + `control_strength`/`control_model` wire `ControlNetLoader` + `ControlNetApplyAdvanced`; generate and `comfy_edit` (guide scaled to source, works with masks), tested with scribble SDXL. Live-verified blueprint guide-lock edit and mask + ControlNet edit; unit tests cover control wiring, snapshots, non-SDXL/missing/unknown errors, and a stub-server edit test covers guide upload/cleanup, default model/strength, mask + ControlNet wiring and saved metadata. Z-Image Canny/Depth/Pose ControlNets remain future work (decision recorded below). | M |
| 28 | **Typography/layout assist** | *Done (docs + crop helper).* Poster/flyer checklist covers prompt enhancement, safe margins, real-type placement, manual spellcheck and no editable vector logo promises; `comfy_crop` provides local PIL crop/scale (box or aspect+anchor, output width/height, metadata, replay-refused). | S |
| 29 | **FLUX.2 Klein 4B as the optional fast-draft tier** | *Done.* `flux2` model: distilled 4B fp8, Apache-2.0, 4 steps / CFG 1, measured **3.5 s per 1024² warm**; supports references and edits. FLUX3 stays the final-quality model. | S |
| 30 | **Face/detail pass** | A full-body frame at the 2048 long-side cap leaves the face around 80 px, and the sampler renders eyes at that scale unreliably: a 2026-12-13 beach test produced a clean face at 3/4 crop (`1797168083134`, 1408×2048) but visibly wrong eyes in the head-to-toe frame (`1797168868811`, 1152×2016, subject ~700 px tall). Same run also showed why a mask alone is not enough: a full-face mask at `strength` 0.55 destroyed the face (`1797158645016`), while 0.15–0.30 on a tight eye mask held it. Design: detect the face (or take a user mask), crop the region, upscale it so the face lands at several hundred px, repaint at low strength, composite back. The #1 inpaint checkpoint is now available; the face/detail pass itself and region-local detection (face/eye detector dependency) remain to build. | M |
| 31 | **Multi-shot consistency** | *Done.* `comfy_reference({ views: [...] })` emits one image per label with the same seed/references; paths get a `-<label>` suffix and metadata records `frameSet`/`frameLabel`, shown in `comfy_list`. FLUX2: three 512² views in 8 s. Concept consistency, not measured orthographic projection. | S–M |
| 32 | **Pixel-art post-process** (`comfy_pixelate`) | *Done.* Box-downscale to a logical grid (16–512), optional palette (0–256; 256 max), nearest-neighbour upscale. Runs locally with PIL, no model/server. Guards `comfy_upscale` against smoothing pixel art. 2026-12-14: for cleaner pixels generate pixel-style sources at 384–512 before pixelating; pre-downscaling 768² adds little because pixelate box-downscales internally. | S |
| 33 | **Vector/SVG generation tool** | *Future investigation.* A separate tool, not a diffusion model: agent-written SVG/TikZ/Mermaid/Draw.io or StarVector/OmniSVG, producing editable, text-accurate layouts. Scope the preview/export workflow and decide whether it belongs in this plugin or a companion skill/tool. | M–L |
| 34 | **Posterize post-process** (`comfy_posterize`) | *Done.* Full-resolution levels (2–16) or palette (2–256), optional dither/edge overlay; no downscale. Local PIL, no model/server. Tested: photoreal → print/poster, manga → cleaned plates, watercolor → flat bands. `kind: "posterize"`, `comfy_list` labels `POSTERIZE 4l`, `replay_from` refuses it. Parameter aliases (`levels_per_channel`, `dithering`, `edge_overlay`, `palette`) are normalized; dithering is palette-mode only and reports `dither: false` + warning when requested with per-channel levels. | S |
| 35 | **Text generation + in-image lettering** | *Future investigation.* Decide the best approach before building: deterministic local typesetting (`comfy_text` PIL/SVG with layer/anchor/font/wrap/effects/bubble presets; exact spelling, no model) versus diffusion-rendered integrated text (test current models first; Qwen-Image 2512 only if stylized scene text justifies the 20B cost). Details and features to design below. | M |
| 36 | **Reference-based face/head swap** (`comfy_faceswap`) | *Planned — not implemented.* Keep a chosen variation as the target and replace its face from a reference image. Uses existing FLUX.2 Klein 4B + approved MIT `bfs_head_v1_flux-klein_4b.safetensors` LoRA and built-in `ReferenceLatent`. Start with a **face-only** default plus an explicit face+hair (head) option; live comparisons decide whether the default should change. Default output `<timestamp>-<slug>-faceswap.png` with `kind: "faceswap"` metadata. | M |
| 37 | **Prompt-free remove mode** (`comfy_remove`) | *Done.* `comfy_remove({ from, target/mask/mask_box, count?, model? })` removes an object without a prompt using `sdxl-inpaint` + `InpaintModelConditioning` by default (or `model: "flux3"` for FLUX 3 masked removal) at default `strength: 0.95`, `mask_grow: 12`, `mask_feather: 4`, built-in background-continuation prompt/removal negatives, and 3 candidates by default (seeds source seed + 1, +2, …). `target: "<object>"` now auto-runs SAM3.1 segmentation internally (writing the sibling mask + overlay) so the local model needs no `comfy_mask`/coordinates; explicit masks remain supported. Optional prompt/negative overrides. Records `kind: "remove"` + mask metadata, `REMOVE` label in `comfy_list`, refused by `replay_from`. Stub tests + live 768² beachball prompt-free run verified (3 clean candidates); note default seed offset avoids source-seed object artifacts; grow/feather defaults were tuned after an exact SAM3 ball mask with 24 px feather left a ghost outline. | S–M |
| 38 | **Reference-guided masked replacement** | *Planned investigation — not implemented.* Provide a second image as source material for what goes inside a mask on the target (e.g. a pothole, bench, vase or material reference), with the fill matching target perspective and lighting. Current `sdxl-inpaint` only accepts a text prompt; evaluate FLUX2/FLUX3 `ReferenceLatent` + masked edit composition versus a caption/description-assisted inpaint fallback (and later adapters). Record the reference image and mask in metadata. | M–L |
| 39 | **Local mask builder + multi-region masks** | *Done.* New `comfy_mask` local PIL tool draws/combines boxes/rectangles/ellipses/polygons (`op: add/subtract`), starts from a base mask, supports `invert`/`grow`/`feather`, saves `<source>_mask.png` + red overlay preview for auto-detection. `comfy_edit`/`comfy_remove` accept `mask_boxes` arrays (union of up to 20 rectangles) alongside `mask_box`. Validated shape/graph/stub tests and live mask-tool verification; `comfy_mask` only draws known coordinates (text-described objects use `comfy_segment` or `comfy_remove` `target`) and remains the manual refinement/thin-artifact path. | S |
| 40 | **Automatic text-grounded segmentation** (`comfy_segment`) | *Done (Option A).* Added `comfy_segment({ from, engine?, prompt?, bbox?, bboxes?, positive_points?, negative_points?, threshold?, refine_iterations?, individual_masks?, path?, overlay? })` using ComfyUI 0.46 native `SAM3_Detect` + `sam3.1_multiplex_fp16.safetensors` (1.75 GB; SAM License; SHA-256 verified). Prompt/bbox/point prompts work live on the beachball demo; writes white-on-black mask + red overlay, reports white-pixel count and empty-mask warning; default sibling mask auto-detected by edit/remove; `comfy_remove({ target })` composes it in one call; graph snapshot + validation tests; no custom nodes or extra Python libraries. | M |
| 41 | **Fallback grounding + SAM2 segmentation** | *Done (fallback engine, live-verified with local weights).* `comfy_segment({ engine: "grounding-sam2", prompt: "beach ball. cast shadow." })` uses Hugging Face `transformers` native `GroundingDinoForObjectDetection` (`IDEA-Research/grounding-dino-tiny`, Apache-2.0) for text→boxes plus `Sam2Model` (`facebook/sam2.1-hiera-base-plus`, Apache-2.0) for box→pixel masks inside the ComfyUI venv — no custom nodes, no ComfyUI server, and no extra pip packages beyond the existing transformers/torch/torchvision stack. Boxes are NMS-deduped; masks union by default or `individual_masks: true`; outputs report detections, white-pixel count and red overlay. Env overrides: `COMFYUI_GROUNDING_MODEL`, `COMFYUI_SAM2_MODEL`, `COMFYUI_GROUNDING_DEVICE`, `COMFYUI_GROUNDED_SAM2_TIMEOUT_MS`. Optional weights prefetch into the HF cache with `hf download`; no global pip installs. Live-tested on the golden-hour beach image (15.6 s cold / ~10 s warm on GPU): local folders auto-detected, JSON + safetensors headers valid, and clear prompts ground well; small/low-contrast phrases like "shadow" can mis-ground to dark foreground regions, so inspect the overlay and refine manually or use a single clear object prompt. | M |

| 42 | **Two-image composite** (`comfy_composite`) | *Done — phase 1 (placed/masked layers) 2026-12-19; phase 2 (final size, cover/contain + anchor, destination clip masks, split helper) 2026-12-20.* `comfy_composite({ from, layers, width?, height?, fit?, anchor?, split?, split_ratio?, clip_mask?, path? })` locally composites layers in paint order onto a base: each layer is fit (`stretch` default, `cover` crop or `contain` letterbox, anchored) into its output-canvas `box`, optionally mirrored/rotated, with same-source-size subject `mask` and/or canvas-sized destination `clip_mask`, optional Gaussian `feather`, and Lanczos resampling. `split: "vertical"|"horizontal"` is a two-image helper (`from` = first/top or left; exactly one layer = second/bottom or right; boxes auto, default `cover`, `split_ratio` first share). Optional `width`/`height` set the final canvas (one side preserves base aspect); the base is fit to the canvas (or first split section) with `fit`/`anchor`. Optional `blend` (pixels, 0–1024) + `blend_curve` (`smooth`/`linear`) adds a soft crossfade overlap band centered on the split seam; omitting `blend` in split mode now auto-selects ~15% of the split axis clamped 16–96px rounded to 8 (1920×432 vertical -> 64px), with `blend: 0` for hard splits. Custom continuous anchors `anchor_x`/`anchor_y` (0–1, top-level or per layer) refine which source region survives cover-crop or where contain content sits; live-verified 1920×432 PNG with 64 px smooth blend (top/base exact above band, bottom exact below, sampled overlap rows match the smoothstep alpha ramp). Optional `preview: true` dry-run writes a `-preview.png` composite plus `-preview-base.png` / `-preview-layer-N.png` visibility overlays on the full source images (unchanged = visible, amber = blend/fade zone, red = cropped/hidden) without writing the final path; unit-tested and live-verified with 1920×432 split previews. Runtime turn guards enforce show-only proposal turns, preview-only turns, and default one image action per user message (no auto-chaining). No model/server; preserves outside pixels. Metadata `kind: "composite"` records base, output size, fit/anchor, split boxes/blend band, layers, boxes, masks, clip masks, flips, rotations and feather; `comfy_list` labels it `COMPOSITE`; `replay_from` refuses it. Unit tests cover canvas/split geometry, fit/anchor validation, clip-mask size checks, stub-server payload/metadata and non-overwrite; live PIL verification on two 1920×384 volcano halves produced a pixel-exact 1920×768 vertical split (top/bottom match, seam checked), clip-mask left/right selection was exact, and contain+anchor placement passed; `comfy_insert_subject` live insert was re-verified after the script update. Prompt/SKILL rule: never merge images with Python/PIL scripts — use `comfy_composite`. Seam/tone diagnostics added: local PIL computes mean luma/saturation/contrast overall and for split first/second sections, blend band and adjacent seam strips (5% axis, 8–32px); result/Tone output and metadata `composite.tone` report values and deltas; `compositeToneWarnings` emits advisory warning when seam-strip luma Δ≥35, saturation Δ≥40 or contrast Δ≥45 with blend/split_ratio/anchor tuning guidance. Pure/helper + fake-Python integration tests and live PIL preview verification cover it. | S–M |
| 43 | **Subject-tile masked insertion fallback** | *Done (2026-12-20; consent/read-only guards tightened 2026-12-26).* Added two tools built on #42 + `comfy_segment`: `comfy_subject_tile({ from, mask?, prompt, model?, style?, steps?, seed?, count?=3, negative_prompt?, path? })` computes the target mask bounds and smallest model-safe tile matching its aspect (multiples of 16, min side 256, max long side 2048; 450×180 → 640×256), inherits the base model/style context from the prompt, and generates standalone candidate tiles (default 3, inline previews, no compositing). `comfy_insert_subject({ from, tile, subject, mask?, subject_mask?, engine?, threshold?, refine_iterations?, flip?, rotate?, feather?=2, path? })` auto-segments the chosen tile with SAM3.1 (or grounding-sam2 fallback), refuses empty masks or coverage >85% (with guidance instead of invert/hand-tracing), composites only the masked subject into the verified target box locally with PIL, and records `kind: "composite"` + `composite.insert` provenance (subject, tile prompt/model/seed, subject mask/overlay/pixels, base mask, destination box). Defaults: tiles in `<base-dir>/subject-tiles/`; insert output `<base-stem>-insert-<subject-slug>.png` (unique suffix if present). Guardrail + skill + image-designer agent route failed/corrected masked edits to this pipeline, show 3 candidates, and STOP; never regenerate tiles unprompted, and require an explicit user request to insert/apply/place the chosen tile (choosing/showing/masking a tile or complaining is not insert authorization). Runtime read-only turns block all image actions and suppress forced fallback on stop/complaint turns. Unit + stub-server tests cover tile dimensions/plan bounds, default 3-candidate graph generation, mask validation/refusal, metadata, non-overwrite and guard classification/consent helpers. | M |
| 44 | **Opt-in direct subject-tile insertion mode** | *Done.* Added project/env/per-call routing to skip the initial masked `comfy_edit` attempt for subject addition/replacement: `.opencode/comfy.json`/`.opencode/comfy.local.json` `subjectTileMode` (`fallback` default or `direct`), `COMFYUI_SUBJECT_TILE_MODE=direct`, and `comfy_edit({ prefer_subject_tile: true|false })` overrides; precedence local > project > env > default, read per call and reported in `comfy_status` (`subjectTileMode*`). In direct mode, masked `comfy_edit` calls fail before upload/model work with `DIRECT_SUBJECT_TILE` and the exact `comfy_subject_tile` call (verified target box/coverage/tile size when possible), while `mask: "none"` edits and `comfy_remove` modes pass through, and `prefer_subject_tile: false` overrides direct config for a deliberate non-subject masked edit. `comfy_subject_tile({ ..., direct: true })` works directly with a verified mask, records `mode`/`modeSource` in its result and tile metadata, and keeps all guardrails: compute target mask bounds, model-safe tile size, default 3 standalone candidates, wait for user tile/seed choice before `comfy_insert_subject`, and refuse empty/>85% subject masks; `comfy_insert_subject` records `composite.insert.directSubjectTile: true` when the chosen tile came from the direct route. Routing/config/redirect/graph/stub tests added; default fallback behavior unchanged. | S |
| 45 | **MOSS-Image model family** (text-in-image / typography) | *Planned investigation — parked behind existing testing feedback loops; not implemented.* Evaluate adding a `moss` model for in-image text (cards, signs, posters, labels) — OpenMOSS MOSS-Image is a 5B single-stream DiT under Apache-2.0 with strong English/Chinese typography, prompts up to ~4K tokens, native JSON bounding-box layout guidance (text boxes render their wording), and an optional prompt enhancer. Files already on disk: `moss_image_sft_int8_convrot.safetensors`, `qwen3.5_9b_w4a8_gptq.safetensors` (CLIPLoader type `moss_image`) and `flux2-vae_small.safetensors`. Wiring needed: add `moss` to `MODELS` and a KSampler graph branch (`CLIPLoader type=moss_image`, `EmptyFlux2LatentImage`, `ModelSamplingAuraFlow` shift 5, `KSampler` `er_sde`/`simple`, 25 steps, CFG 2.5–3, real negative branch), expose it in tool enums, add layout/text-box prompting guidance and tests. Optional later: edit LoRA (`moss_image_edit_lora_rank_64_bf16`), color/depth control LoRA + MoGe 3 geometry estimator. Decide the benchmark first: short headline text (e.g. "Merry Christmas" on a card) vs the current `z-image-turbo` / `sdxl` routes, then keep exact-typography overlay (`comfy_text`, #35) separate from diffusion-rendered integrated lettering. | S–M |
| 46 | **Krea 2 Turbo model family** (aesthetic-first photorealism / style range) | *Planned investigation — parked behind existing testing feedback loops; not implemented.* Evaluate adding a `krea2-turbo` model for photoreal hero images, moodboards and style exploration — Krea AI's 12–13B single-stream DiT is trained from scratch for aesthetic quality and stylistic diversity; Turbo is an 8-step distilled checkpoint at CFG ~1.0, 1K–2K native output, with a Qwen3-VL-4B text encoder and Qwen-Image VAE. Official style LoRAs (watercolor, tarot, retro anime, etc., strength 1.0) and a style-reference workflow (1–2 refs + `krea2_style_reference` LoRA) exist; RAW (52 steps, CFG 3.5) is the base for LoRA training, and RAW-trained LoRAs apply directly to Turbo. **Not installed on this machine.** Needs `krea2_turbo_fp8_scaled` (~13 GB; full stack ~18.6 GB on a 24 GB card) or `krea2_turbo_int8_convrot`, `qwen3vl_4b_fp8_scaled` and `qwen_image_vae`. Wiring needed: add a model spec + graph branch (`CLIPLoader type=krea2`, `EmptyFlux2LatentImage`, shift 1.15, KSampler 8 steps CFG 1.0 `euler`/`simple` or `er_sde`/`simple`, prompt-only; negatives ineffective at CFG 1), expose in tool enums, prompting docs (natural language, long detailed prompts work best, quote text to render) and tests. Optional later: style reference/edit LoRA path. Licence: Krea 2 Community License — free commercial use only under the revenue threshold (commonly cited $1M/yr; verify exact terms). Benchmark against `flux3`/`flux2` for photorealism before wiring. | S–M |
| 47 | **Higher-quality composition control (sketch/ControlNet beyond SDXL)** | *Planned investigation — parked behind existing testing feedback loops; not implemented.* Make sketch-to-image and layout-locked generation available at FLUX 3 / Z-Image quality. Today `control_image` / `control_strength` / `control_model` works on `sdxl` only (`controlnet-scribble-sdxl-1.0.safetensors`); FLUX/Z-Image have no ControlNet wiring, and Z-Image Canny/Depth/Pose exist only as ComfyUI blueprints with weights not installed. Evaluate: (a) Z-Image ControlNets (Canny/Depth/Pose) — fast 8-step path, needs weights plus a `controlnet_conditioning` branch on generate/edit; (b) FLUX.2/FLUX.3-compatible structural conditioning (union/depth/pose ControlNets, sketch ControlNet LoRAs, or `ReferenceLatent`/in-context editing as a looser composition guide); (c) sketch preprocessing — accept a user sketch PNG, optionally derive Canny/lineart/depth maps from a rough thumbnail, and define expected line/contrast conventions; (d) fixed-sketch benchmark (e.g. cabin/card composition) comparing SDXL scribble, FLUX 3 rough block-in + `comfy_edit`, Z-Image ControlNet and any FLUX ControlNet, noting hold strength, composition fidelity and quality/freedom trade-off. Keep SDXL scribble as the existing fallback; add tool options, metadata and tests only once a route proves reliable. | M |
No quick wins remain in the current list.

### Edit + ControlNet decisions (recorded 2026-12-15, #1/#27)

**Status:** #27 (SDXL ControlNet on `comfy_edit`) is implemented and tested.
#1 (`sdxl-inpaint`) is implemented and live-tested: the approved checkpoint
`sd_xl_base_1.0_inpainting_0.1.safetensors` (CreativeML Open RAIL++-M,
6.46 GiB) is installed and `comfy_edit` uses `InpaintModelConditioning` for
masked `sdxl-inpaint` calls so feathered masks blend softly. (An initial
`VAEEncodeForInpaint` graph was replaced after live tests showed it rounds masks
and leaves a visible edge.)

Decisions recorded before coding:

1. **Dedicated inpaint checkpoint:** add an SDXL inpainting checkpoint rather
   than relying only on base-checkpoint masked edits. Exact candidate file,
   size and licence must be reported for approval before download.
2. **Exposure:** expose it as a separate model id, **`sdxl-inpaint`**, so normal
   `sdxl` behaviour is unchanged.
3. **Inpaint graph:** use **full latent-mask conditioning** for inpaint
   checkpoints (better than plain `SetLatentNoiseMask`); keep
   `SetLatentNoiseMask` for base-model/FLUX/Z-Image edits. *Implementation note
   (2026-12-16):* this uses ComfyUI's **`InpaintModelConditioning`** node;
   `VAEEncodeForInpaint` was tried first but rounds the mask to binary, so
   feathering had no effect and produced a visible edge. Preserve mask modes
   (`mask`, `mask_box`, auto `<stem>_mask.png`) and source
   prompt/model/seed/size defaults; record inpaint model + mask metadata.
4. **ControlNet on edit first scope:** **SDXL only** using the installed
   `controlnet-scribble-sdxl-1.0.safetensors` and user-supplied guide images
   (sketch/line/edge). **Z-Image Canny/Depth/Pose ControlNets (B) are worth
   adding later** (fast default model, Apache-2.0 weights/blueprints exist),
   after the SDXL edit path is proven and weights/preprocessors are checked.
5. **Preprocessors:** start minimal — accept user-supplied guide maps, no
   preprocessors. Automatic pose/depth extraction (OpenPose/DWPose/depth) is
   desirable later as a separate step.
6. **API/scope:** add `control_image`, `control_strength`, optional
   `control_model` to `comfy_edit`; scale guide to source size, apply via
   `ControlNetLoader` + `ControlNetApplyAdvanced` to positive/negative before
   sampling; reject non-SDXL for now with a clear error; record ControlNet
   source/model/strength metadata; snapshot + live tests (guide lock, mask +
   ControlNet together, missing/unknown model errors). No extra user decision
   needed here.

### Face/head swap decisions (recorded 2026-12-16, #36 — planned, not implemented)

Decisions recorded before building; no `comfy_faceswap` code or graph changes
have been made yet.

1. **Approach:** use the existing **FLUX.2 Klein 4B** model with the approved
   MIT BFS head-swap LoRA (`bfs_head_v1_flux-klein_4b.safetensors`,
   369,644,384 bytes, sha256
   `77aabcd6144612dd4873080b99283dd9a27977712548bee161894f62c91ff09c`,
   source <https://huggingface.co/Alissonerdx/BFS-Best-Face-Swap>), stored in
   `models/loras/`. Wire it through ComfyUI's built-in `ReferenceLatent` and
   `LoraLoaderModelOnly`; no new Python dependencies, no InsightFace/ONNX
   pipeline, and no new base model.
2. **Meaningful use case:** a generated variation has the right body, scene,
   lighting or pose but the wrong face. Pass that variation as the target/body
   image and a face/head reference as the second image to transfer identity
   while preserving the chosen frame.
3. **Input contract:** body-first, matching the BFS LoRA: Picture 1 is the
   target/body image (`from`), Picture 2 is the reference face/head (`face`).
   The prompt follows the BFS head-swap contract (keep target lighting,
   environment, pose, body, clothing and framing; take identity from the
   reference); body/background composition is preserved by the LoRA/reference
   conditioning rather than a literal pixel lock.
4. **Modes:** start with **face-only as the default** (replace the face while
   preserving the target's hair), with an explicit **face + hair / head** option
   (`mode: "face"` default, `mode: "head"` option). Live comparisons will decide
   whether the default should change.
5. **API/metadata scope:** dedicated `comfy_faceswap({ from, face, prompt?, mode?,
   seed?, steps?, path?, auto_start? })`; default output
   `<timestamp>-<slug>-faceswap.png`; record `kind: "faceswap"` metadata with
   target, face reference, mode and LoRA; label `FACESWAP` in `comfy_list`;
   refuse `replay_from` on faceswap outputs. Keep the BFS default prompt unless
   the user supplies prompt overrides/expression guidance.
6. **Implementation sequence (later):** graph snapshots + unit/stub tests for the
   FLUX.2 reference/LoRA wiring and missing-LoRA errors, then live face-only vs
   face+hair comparisons on generated variations before choosing the final
   default. The LoRA download is approved; the feature is not built yet.

### Remove mode + reference-guided replacement decisions (recorded 2026-12-16, #37 implemented / #38 planned)

1. **Prompt-free remove mode (#37 — implemented):** Lightroom-style workflow for
   removing an unwanted object from a masked region. The user supplies only the
   source image and mask (or `mask_box`), no prompt; `comfy_remove` uses a
   built-in background-continuation prompt plus removal negatives on the
   `sdxl-inpaint` path at default `strength: 0.95`, with optional prompt override
   and 3 candidate fills by default (consecutive seeds, source seed offset by +1
   to avoid repeating source noise), `mask_grow` default 12 and `mask_feather`
   default 4 (tuned for tight object/SAM3 masks; larger feathers can leave ghost
   fringes on exact outlines). Records
   `kind: "remove"` + mask metadata; `comfy_list` labels `REMOVE`; `replay_from`
   refuses remove outputs. Live-tested on the beachball demo. Early object
   removal/insertion experiments also informed the high-strength default.
2. **Reference-guided masked replacement (#38):** support an additional
   reference image indicating what a masked region should become (object,
   material, texture or scene element). `sdxl-inpaint` currently has no
   reference-image input and `comfy_reference` is whole-scene FLUX2/FLUX3
   generation rather than masked replacement, so this is a planned
   investigation. Evaluate (a) FLUX2/FLUX3 reference-latent conditioning
   combined with masked img2img/inpaint composition, (b) a lighter fallback
   where the reference image is described/captioned into the inpaint prompt,
   and (c) any future SDXL reference adapter. Preserve target framing/lighting,
   support irregular masks and record the reference path + mask metadata.
3. **Status:** #37 (`comfy_remove`) is implemented and live-tested; #38
   (reference-guided masked replacement) remains a planned investigation with
   no implementation yet.

### Subject-tile masked insertion decisions (recorded 2026-12-19, #43 implemented 2026-12-20)

Triggered by a live local-AI test where masked edits could not add a manta ray
to an empty-water mask on a wide Ukiyo-e banner:

- **Test case:** source `20261219-071618-198-…-highly-stylized-manner.png`
  (1920×432, z-image-turbo, seed 2159598016) with mask corners `(100,235)` →
  `(550,415)` = 450×180 px (`x=100..549, y=235..414`). `z-image-turbo` edit at
  0.75, `sdxl-inpaint` at 0.9/0.95, and two FLUX3 edits at 0.9/0.95 all failed
  to produce a recognizable ray (thin partial line, blank water, or a cream
  paper-like blob). Metadata and mask application were verified correct: only
  the masked pixels changed; the issue was subject generation inside that
  mask, not mask routing.
- **Successful alternative:** generating a standalone subject on z-image-turbo
  at a model-safe 640×256 (2.5:1 matching the mask aspect; min side 256) with
  the banner's Ukiyo-e/sumi-e style words produced a clean black-ink manta ray
  on blue textured water (seed 77002). `comfy_crop` then downscaled it to the
  exact 450×180 destination size. A solo subject prompt with only the subject
  and style/background context succeeded where in-mask synthesis failed.

Implemented pipeline: `comfy_subject_tile` (stage 1) + `comfy_insert_subject`
(stage 2), built on `comfy_composite` placed/masked layers and `comfy_segment`
(no new model needed):

1. `comfy_subject_tile` computes the destination box from the verified mask's
   bounds (`x=left..right, y=top..bottom` and size) and the smallest model-safe
   tile matching the mask aspect (multiples of 16, min side 256, max long side
   2048; e.g. 450×180 → 640×256). Tiles save under `<base-dir>/subject-tiles/`
   with timestamped names; the base is untouched.
2. Read `comfy_metadata` on the target for its style/medium words and pass a
   prompt describing a single centered standalone subject (plus simple
   background context), explicit `model`/`seed`/`steps` when needed; `model`
   defaults to the source render's model. It generates 3 candidate tiles and
   returns all previews inline. User approval/choice is still required before
   stage 2; never auto-run generation/composite without the go-ahead.
3. After the user chooses a tile, `comfy_insert_subject` masks the subject on
   the chosen tile with `comfy_segment` (same short prompt as the subject, e.g.
   `"manta ray"`), inspects coverage (refuses empty or >85% background-like
   masks), and allows refining thin tails/fins with `comfy_mask` (then pass
   `subject_mask` or use `comfy_composite`).
4. It composites only the masked subject from the tile into the destination
   box on the original base locally with PIL (small edge feather 2 px default,
   optional `flip`/`rotate`), leaving the source outside unchanged and writing
   `kind: "composite"` metadata with `composite.insert` recording the tile
   prompt/model/seed, subject mask/overlay/pixels, target mask and box. The
   result is refused by `replay_from` and tweaked by re-running from the
   original base (never over the flattened result).
5. A skill/agent/guardrail rule now routes a failed masked edit (empty water or
   blob) or a user-reported missing/wrong subject straight to this pipeline:
   stop retrying `comfy_edit` seeds, generate 3 candidates, show them, and wait
   for user selection before compositing.

This generalizes #42 beyond split merges: any layer image + destination box +
subject mask becomes a masked insert, while #38 remains the model-native
reference-conditioned replacement investigation. For two-image split diptychs,
use `comfy_composite({ from, layers: [{ image }], split: "vertical"|"horizontal",
width?, height?, fit: "cover", anchor? })`; destination clip masks are
canvas-sized and applied after fit. Tone diagnostics compare first/second
sections, blend band and adjacent seam strips and warn on large luma/saturation/
contrast mismatches.

### Detection/segmentation decisions (recorded 2026-12-16, #40 implemented / #41 planned)

1. **Option A first (#40): native SAM3.1 `comfy_segment`.** ComfyUI 0.46
   already ships `SAM3_Detect` (open-vocabulary detection + mask segmentation
   from text conditioning, bounding boxes or point prompts, with threshold,
   refinement iterations and individual/union masks) plus core mask/image nodes.
   Add a `comfy_segment` tool using **SAM3.1** first:
   - checkpoint candidate `sam3.1_multiplex_fp16.safetensors` (1,745,546,848
     bytes) in `models/checkpoints/`; source `Comfy-Org/sam3.1` (base
     `facebook/sam3.1`); **SAM License**; sha256
     `9ba99c92703c2e8b4f47de2d34a539bb8e18923049e238b780d70dbe6368eb03`;
     downloaded and SHA-256 verified 2026-12-16 after approval;
   - inputs: source `from`, optional text prompt (e.g. `"beach ball"`), optional
     bbox/point prompts to refine or segment a known area, threshold,
     refine_iterations, individual_masks; outputs mask PNG + red overlay preview
     compatible with `comfy_edit`/`comfy_remove`;
   - **no additional Python libraries or custom nodes** — it uses the existing
     ComfyUI PyTorch/native SAM3 implementation and the plugin talks over HTTP;
   - the local vision model provides language/approximate region hints; SAM3
     handles exact pixel mask extraction.
2. **Option B fallback only if #40 is insufficient (#41): GroundingDINO or
   Florence-2 + SAM2.** Evaluate text→box grounding (GroundingDINO or
   Florence-2 phrase grounding) followed by SAM2 box/point→mask via ComfyUI
   custom node packs. This adds custom nodes, multiple weights, and Python
   libraries (typically `transformers`, `timm`, `einops`, an OCR/vision helper,
   OpenCV/ONNX tools depending on the chosen pack) which must be installed into
   the **ComfyUI venv** (never globally), and requires ROCm/Python 3.14,
   VRAM-offload and licence checks. It is not the first choice.
3. **Keep manual `comfy_mask` always.** The local shape/polygon/base/subtract/
   grow/feather builder and `mask_boxes` remain first-class tools for arbitrary
   thin artifacts, fallback masks, and refining or reviewing automatic masks.
   Recommended chain: agent/VLM prompt or rough box → `comfy_segment` (or
   `comfy_mask` for manual shapes) → red overlay review → `comfy_edit` /
   `comfy_remove`.
4. **Status:** #40 (`comfy_segment` with native SAM3.1) is implemented and
   live-tested (prompt, bbox and point prompts); the checkpoint is installed and
   verified. #41 (GroundingDINO/Florence-2 + SAM2 fallback) remains planned and
   unbuilt; manual `comfy_mask` remains the permanent refinement/fallback path.

### Text generation and in-image lettering (future investigation, #35)

Not implemented yet; investigate and choose an approach first. Two distinct
problems:

1. **Exact typography overlaid on a render** (titles, posters, captions, labels,
   CTAs, comic speech bubbles). Diffusion models misspell and warp glyphs;
   deterministic local typesetting is the likely default.
   - Candidate tool: `comfy_text` (PIL, or SVG renderer later), sequential
     `layers` with `box` or anchors/margins/safe area, font discovery via
     fontconfig with aliases (sans/serif/mono/comic/display), size/weight,
     wrap + auto-shrink/max lines, alignment/line-height/letter spacing,
     colour/stroke/shadow/pill-or-rounded background, opacity/rotation, and
     optional speech-bubble shapes.
   - Copywriting is done by the OpenCode agent; the existing prompt-upsampler
     is not a general copy model. No new model is needed for exact text.
   - Record source + layer JSON in metadata (`kind: "text"`, `comfy_list` label,
     `comfy_text({from})` re-typeset, `replay_from` refuses); returns PNG file
     content (#11). Ordering: generate/crop/upscale to final size, then typeset;
     pixel art needs a pixel font or typeset-after-pixelate decision.
   - Manga flow: blank bubbles with `comfy_edit` (mask + prompt) then exact
     bubble lettering; optional OCR auto-detection later.
2. **Text rendered inside the image by diffusion** (neon signs, painted signs,
   embossed covers). Benchmark short words on current models first (`z-image-turbo`
   is the best current candidate; SDXL is weak; FLUX is unreliable for exact
   words). **MOSS-Image** is now installed locally and is the strongest candidate
   for integrated English/Chinese lettering and layout-guided text boxes; wiring
   it is tracked separately as roadmap #45 (parked behind the current testing
   feedback loops). Qwen-Image 2512 (Apache-2.0, ~20B + encoder ≈36 GB, heavy
   offload) remains the fallback if MOSS-Image is not enough; prefer it over
   non-commercial Qwen-Image 2.1 or SD-era AnyText/TextDiffuser/GlyphControl.
   Keep spelling checks and do not promise editable vector logos (#33).

Phases to decide: (1) local `comfy_text` core, (2) templates/speech bubbles,
(3) optional diffusion-text benchmark/model.

### Per-project output directory (implemented)

Implemented; see [Project output directory](#project-output-directory) under
Configuration for precedence and behaviour. `comfy_status` exposes
`outputSource`, `outputConfigFile` and `outputError`; relative paths resolve
against the project root, and `.opencode/comfy.local.json` wins over the shared
file.

### Style presets (implemented)

Implemented as item 15; the notes below document the decisions.

- **Source: built-ins + project catalog.** All 14 built-ins are defined in
  `core.ts`; project `.opencode/comfy.json` / `.opencode/comfy.local.json`
  `styles` override fields or add ids (local wins) and are read per call. Each
  style has a default model (`STYLE_DEFAULT_MODELS`, overridable via
  `defaultModel` in the project file) used when `model` is omitted; explicit
  `model` always wins.
- **Token placement is per model, not global.**
  - `z-image-turbo`: the preset becomes a natural-language lead-in
    ("A cinematic photograph of …"), because the model follows sentences better
    than keyword piles. No style negatives, since CFG 1 zeroes the branch.
  - `sdxl`: the preset appends a keyword suffix ("…, illustration, thick ink
    outlines, flat colour") and contributes style negatives ("photo, 3d
    render"), merged with — never replacing — a user-supplied `negative_prompt`.
- **The user prompt keeps the subject.** Style only decorates it. If the prompt
  already names a style, the agent skips the preset instead of stacking both.
- **Surfacing:** the enum appears in the tool schema, and `comfy_status` lists
  the available presets with a one-line description each.
- **Asking:** with no style cue in the request, the agent asks (photoreal /
  illustration / anime / 3D / product / graphic) instead of picking silently.
- **Not the same as a style pack.** These are prompt tokens. The extended media
  styles are implemented (#26); dependable anime, pixel-art and blueprint line
  work still benefit from a LoRA/checkpoint binding (#25).

## Recommended next models

Ranked for a 24 GB gfx1100 card that already has these files. Licences matter:
"commercial" below means small-team commercial use is allowed without a
separate deal; verify the exact terms on the model card before shipping.

Exact labels, so they do not blur together: **FLUX 3 Klein** is under the FLUX
Kommunity License (free commercial use for individuals/companies under $5M
annual revenue). **FLUX.2 Klein 4B** is Apache-2.0. **FLUX.1 dev** is
non-commercial and is not installed here; "flux3" never refers to FLUX.1.

| Rank | Model | Why | What's needed | Licence |
| --- | --- | --- | --- | --- |
| 1 | **FLUX 3 Image Klein** (wired) | *Done.* Third model in the plugin: strongest quality-per-second, cleanest masked edits, and reference conditioning via `comfy_reference`. | Graph implemented with `CLIPLoader type=flux3` and the Flux2Scheduler custom sampler; 30 steps / CFG 5, ~35 s per 1024². | FLUX Kommunity (free under $5M revenue) |
| 2 | **Qwen-Image 2.1** | Best open-weight quality and text rendering; strong editing. FP8 fits 24 GB; GGUF Q8/Q6 if you want headroom. | Download diffusion + Qwen3-VL 8B encoder (~14 GB + ~16 GB); add a `qwen_image` branch (a blueprint already exists). | Qwen Research — **non-commercial** |
| 3 | **FLUX.2 Klein 4B (distilled, fast-draft tier)** | *Done.* Apache-2.0, 4 steps at CFG 1, measured **3.5 s per 1024² warm**, multi-reference editing; use it for drafts and FLUX3 for finals. The 4B **Base** is the 50-step fine-tuning variant — do not confuse either with the non-commercial 9B. | Model `flux2` wired with `CLIPLoader type=flux2`, `qwen_3_4b` and `flux2-vae`. | Apache-2.0 |
| 4 | **SDXL add-ons** (LoRAs, ControlNet, IP-Adapter) | Cheapest quality jump: no new base model, huge ecosystem, and `sdxl` already works. | *LoRA chain and ControlNet done.* IP-Adapter/PhotoMaker remain open. | Mostly OpenRAIL / per-LoRA |
| 5 | **Upscaler** (`Real-ESRGAN x4plus`, `4x-UltraSharp`) | ~64 MB model, makes 1K drafts presentable at 2–4K. Best effort-to-result ratio on the list. | Download one `.pth` into `models/upscale_models`; add an `UpscaleModelLoader` + `ImageUpscaleWithModel` pass. | BSD-style / per-model |
| 6 | **Z-Image ControlNets** (Canny / Depth / Pose) | Blueprints for all three already ship with ComfyUI 0.46; turns the fast model into a controllable one. | Download the Z-Image-Turbo controlnet weights; add `controlnet_conditioning` input. | Apache-2.0 (verify weights) |
| 7 | **Qwen-Image-Edit 2511** or **Boogu Image Edit** | If editing, product shots or character consistency matter more than raw text-to-image. Boogu is Apache-2.0 and does t2i + edit in one 10B family. | ~10 GB FP8/Q4 + Qwen3-VL 8B; custom graph. | Qwen Research / Apache-2.0 |
| 8 | **Qwen-Image 2512** | Apache-2.0 alternative to Qwen 2.1 for commercial work. | 20B; FP8 is ~32 GB plus encoder, so expect heavy offload on a 24 GB card. | Apache-2.0 |
| 9 | **MOSS-Image** (installed, not wired) | Best open text rendering for in-image lettering and card/sign/poster text; native layout boxes, 4K-token prompts, 5B, Apache-2.0. Explore after current testing feedback loops (roadmap #45). | Files already on disk (`moss_image_sft_int8_convrot`, `qwen3.5_9b_w4a8_gptq`, `flux2-vae_small`); add a `moss` model branch (`CLIPLoader type=moss_image`, `EmptyFlux2LatentImage`, AuraFlow shift 5, `er_sde`/`simple`, ~25 steps, CFG 2.5–3) plus layout/text-box guidance. Optional edit/control LoRAs not installed. | Apache-2.0 |
| 10 | **Krea 2 Turbo** (not installed) | Aesthetic-first 12–13B DiT: top-tier photorealism (skin, hands, landmarks), strong stylistic diversity, 8-step distilled, 1K–2K output, style reference/LoRAs. Explore after current testing feedback loops (roadmap #46). | Needs `krea2_turbo_fp8_scaled` or `krea2_turbo_int8_convrot` (~12–13 GB; full stack ~18.6 GB in FP8) + `qwen3vl_4b_fp8_scaled` + `qwen_image_vae`; add `CLIPLoader type=krea2` model branch (8 steps, CFG ~1, `euler`/`simple`, shift 1.15). | Krea 2 Community License (commercial under ~$1M/yr revenue; verify) |

**Prompt upsampling, free win:** you already have
`qwen3.5_9b_flux3_prompt_upsampler_w4a8` and the `Prompt Enhance` blueprint.
Adding an optional `enhance_prompt` flag would turn terse prompts into detailed
ones before rendering, which helps Z-Image more than most models.

**Skip for now**

- **MiniMax H3 Image** — 48 GB of weights and the `int8_convrot` variant; will
  offload heavily on a 24 GB card and needs a black-frame smoke test first.
- **FLUX.1 dev** — non-commercial licence and superseded by FLUX 3/FLUX.2 here;
  only worth adding if you specifically need an old FLUX.1 LoRA or ControlNet.
- **SD 1.5** — smaller and faster, but visibly behind Z-Image at the same
  resolution; no reason to start there.

## Troubleshooting

- **"ComfyUI did not start"** — run `comfy_status` first: it shows the resolved
  `home`, `python`, `configSource`, and any `configError`. Then read the log
  (`COMFYUI_LOG`, default `/tmp/opencode-comfyui.log`). Common causes:
  wrong `COMFYUI_PYTHON`, the port taken by another instance, or ROCm not
  visible to that interpreter (`python -c "import torch; print(torch.cuda.is_available())"`).
- **Black or empty images** — usually a quantisation/architecture mismatch (see
  the MiniMax note) or an incompatible text encoder. Try the `sdxl` branch to
  isolate whether it is the model or the bridge.
- **Out of VRAM** — lower `width`/`height`, drop to 768², or restart the server
  to clear the loaded model. `COMFYUI_GENERATION_TIMEOUT_MS` also protects
  against a render that silently stalls.
- **Tool missing from the catalog** — confirm `~/.config/opencode/plugins/comfy/index.ts`
  exists, then `opencode service restart` once.

## Files

Repository layout:

```
ComfyUI_OpenCode_Integration/
├── install.sh              copy or symlink the plugin and skill into ~/.config/opencode
├── plugins/comfy/
│   ├── index.ts            plugin definition, tool schemas, progress plumbing
│   ├── core.ts             HTTP client, graphs, server lifecycle, config, metadata
│   ├── test/metadata.test.ts  metadata, presets, edit graph and upscaler tests (no GPU)
│   ├── test/graphs.test.ts    graph snapshots + golden-render stub-server test (no GPU)
│   ├── test/snapshots/        checked-in workflow graph snapshots
│   ├── test/fixtures/         golden FLUX2 fixture (seed 424242)
│   └── README.md           this file
└── skills/comfy-local/
    └── SKILL.md            advertises the tools and points here for details
```

Installed layout:

```
~/.config/opencode/plugins/comfy/{index.ts,core.ts,README.md,test/}
~/.config/opencode/skills/comfy-local/SKILL.md
~/.config/opencode/comfy.json          optional config
```

Run the tests with plain Node (18+ for the test runner, 22+ for type
stripping; no GPU or ComfyUI server needed):

```sh
npm test
# or explicitly:
node --experimental-strip-types --test plugins/comfy/test/metadata.test.ts plugins/comfy/test/graphs.test.ts
```

`graphs.test.ts` checks snapshots for every model graph (generate, edit,
enhance, upscale; references, LoRA chains, ControlNet, masks, batches) and runs
one golden FLUX2 render through a stub HTTP server (seed 424242, IDAT SHA-256
checked). After an intentional graph change, review the snapshot diff and run:

```sh
npm run test:update-snapshots
```

CI runs `npm test` on Node 22 via `.github/workflows/tests.yml`.

The skill is what makes this discoverable: OpenCode lists it to every session,
so a future agent finds the tools, the output convention, and this roadmap
without being told about them. Keep `SKILL.md` short and treat the README as the
detailed reference.
