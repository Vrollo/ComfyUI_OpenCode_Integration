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
| `comfy_generate` | Text-to-image. Renders, saves a PNG plus metadata, returns its absolute path. |
| `comfy_list` | Recent renders, newest first, with prompt/seed/model/size. |
| `comfy_status` | Server state, installed models, config, output directory. |
| `comfy_stop_server` | Stop ComfyUI to free VRAM. Auto-restarts on the next render. |

## Verified setup

Tested against ComfyUI 0.46.0, Python 3.14, torch 2.13.0+rocm7.1, ROCm 7.1,
Radeon RX 7900 XTX (24 GB), 62 GB RAM.

| Run | Time | Notes |
| --- | --- | --- |
| Z-Image 768×768, 8 steps | 17 s | warm server |
| Z-Image 768×768, 8 steps | 20.6 s | cold start included |
| Z-Image 1024×1024, 8 steps | 15.1 s | warm |
| SDXL 768×768, 20 steps | 7.7 s | warm |

A 1024×1024 preview was inspected manually and matched its prompt, so the
workflow, sampler and VAE wiring are correct — not merely non-black output.

## Installed models

| ID | Files | Defaults | Notes |
| --- | --- | --- | --- |
| `z-image-turbo` (default) | `z_image_turbo_bf16`, `qwen_3_4b`, `ae` | 8 steps, CFG 1, `res_multistep` / `simple`, AuraFlow shift 3 | Apache-2.0, fast, 6B DiT. Ignores negative prompts. |
| `sdxl` | `sd_xl_base_1.0` | 25 steps, CFG 7, `dpmpp_2m` / `karras` | OpenRAIL. Old but the strongest LoRA/ControlNet ecosystem. |

Model files are auto-detected in `models/{diffusion_models,text_encoders,vae,checkpoints}`,
so renaming or upgrading a checkpoint usually needs no code change. Override a
specific file with `COMFYUI_ZIMAGE_UNET`, `COMFYUI_ZIMAGE_CLIP`,
`COMFYUI_ZIMAGE_VAE` or `COMFYUI_SDXL_CKPT`.

## Model profiles

Rule-of-thumb strengths on this setup. Treat them as routing hints, not
guarantees: a `/16` is worth spending before believing any of it.

| Model | Strong at | Weaker at | Prompt language that works |
| --- | --- | --- | --- |
| `z-image-turbo` | Photoreal product, food, macro, portraits, architecture; soft/overcast light; short readable text; clean 1024² renders in ~15 s. | Heavy stylisation (anime, comic) without a LoRA; strong negative-prompt control; fine-grained multi-subject composition; very large scenes. CFG 1 and 8 steps leave little room to steer. | Describe the photograph: subject, material, lighting, lens, mood. "50mm photo, overcast window light, shallow depth of field" beats "masterpiece, 8k". |
| `sdxl` | Stylised illustration, cartoon/comic, concept art, 3D/isometric render, and anything with community LoRAs or ControlNet; negatives actually work; CFG 7 follows long prompts more literally. | Photoreal detail and skin at 1024²; text rendering; hands and small faces; the base checkpoint alone is dated against Z-Image. | Pile on style keywords and negatives ("illustration, thick ink outlines, flat colour, no gradients"); use `negative_prompt` for what to remove. |

Suggested routing:

| You want | Try first | Why |
| --- | --- | --- |
| Product shot, food, macro, portrait, real-estate interior | `z-image-turbo` | Best realism per second; soft light is its home turf. |
| Cartoon, anime, comic panel, sticker, logo-ish graphic | `sdxl` (base today, LoRA later) | Style comes from checkpoints/LoRAs; base 1.0 is the weakest link. |
| 3D render, isometric, low-poly, toy/vinyl look | `sdxl` | CFG 7 + style keywords handle "render" aesthetics better than the turbo model. |
| Poster/flyer with a short headline | `z-image-turbo` | Better text than SDXL, but check spelling on every render. |
| Many quick variations of one idea | `z-image-turbo` | 15 s per 1024² image; SDXL costs ~2–3× the steps. |
| Needs a reference image, mask or pose lock | neither, yet | Editing is not wired (roadmap 1). |

## Seeds and editing

The seed is printed by `comfy_generate` and embedded in the default filename
(`art/comfy/<epoch-ms>-<seed>.png`), so it is always recoverable.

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
3. **Pixel-stable edits need image conditioning** — image-to-image, inpainting,
   ControlNet or a reference latent — not a better seed.

So when a subject drifts, stop re-rolling seeds and change approach: reuse the
seed for variations, and use `comfy_edit` (with the metadata from item 10 and the
render list in item 14) when the image itself is the thing that matters.


## Usage

```js
await tools.comfy_generate({
  prompt: "A brass diving helmet on wet sand, overcast light, 50mm photo",
  width: 1024,
  height: 1024,
  path: "art/comfy/helmet.png", // relative to the session dir; default is art/comfy/
})

// Reproduce a previous render
await tools.comfy_generate({ prompt: "...", seed: 7 })

// Reuse the seed of an existing file, or of the newest render in art/comfy
await tools.comfy_generate({ prompt: "same scene, dusk light", seed_from: "art/comfy/helmet.png" })
await tools.comfy_generate({ prompt: "same scene, red version", seed_from: "last" })

// Exact replay: prompt, size, steps and seed all come from the recorded render
await tools.comfy_generate({ replay_from: "art/comfy/helmet.png" })
await tools.comfy_generate({ replay_from: "last", steps: 12 }) // override one field

// What did I render earlier? (prompt, seed, model, size, steps)
await tools.comfy_list({ limit: 10 })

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
| `negative_prompt` | `""` | SDXL only; ignored by Z-Image. |
| `model` | `z-image-turbo` | `z-image-turbo` or `sdxl`. |
| `width` / `height` | 1024 | 256–2048, snapped to a multiple of 16. |
| `steps` | model default | 1–60. |
| `seed` | random | Reuse to reproduce. Wins over `seed_from`. |
| `seed_from` | — | PNG path, its `.png.json` sidecar, or `"last"`; resolved from the sidecar, PNG metadata or ComfyUI's workflow chunk. |
| `replay_from` | — | PNG/sidecar path or `"last"`; re-renders with the recorded prompt, model, size, steps and seed. Explicit arguments win per field. |
| `path` | `art/comfy/` in the session dir | Absolute, or relative to the session directory. |
| `auto_start` | `true` | Start ComfyUI if the API is unreachable. |

## Metadata and seed reuse

Every render is stored twice over, on purpose:

- **Inside the PNG** as an `iTXt` chunk with keyword `comfy_local`, holding
  `{prompt, negativePrompt, model, seed, width, height, steps, sampler,
  scheduler, promptId, durationMs, createdAt}`. Survives moving or renaming the
  file, and is readable by anything that parses PNG text (`exiftool`, ComfyUI,
  A1111 tooling).
- **Next to it** as `<file>.png.json`, a pretty-printed copy that is easy to read
  and edit.

ComfyUI's own `prompt`/`workflow` chunks are left untouched, so older renders
that predate this feature are still readable. `comfy_list` and `seed_from`
recover metadata in this order:

1. sidecar `<file>.png.json`
2. PNG `comfy_local` chunk
3. ComfyUI's `prompt` chunk (workflow graph: seed, prompt text, latent size, steps)
4. the filename suffix `-<seed>.png`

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

## Configuration

Resolution order: **environment > `comfy.json` > auto-detection**.

- `COMFYUI_HOME` (env) — highest priority.
- `~/.config/opencode/comfy.json` — optional, for a fixed setup. Environment
  variables of the same name still win.

  ```json
  {
    "home": "/srv/ComfyUI",
    "python": "/srv/ComfyUI/venv/bin/python",
    "url": "http://127.0.0.1:8188"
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

`comfy_status` reports the resolved `home`, `python`, `configSource`
(`env`/`config`/`auto`), `configFile`, and whether the paths exist.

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
- **Progress is coarse** — the status line reports Checking / Queued /
  Rendering / Waiting, not per-step counts. Rendering a 1024² image takes
  ~15 s, so this is rarely a problem.
- **Plugin edits reload automatically.** Loading a brand-new plugin directory
  needed a one-time `opencode service restart`; subsequent edits are watched
  (`~/.config/opencode/plugins/comfy/{index,core}.ts`).
- **External-directory permission** is granted in
  `~/.config/opencode/opencode.jsonc` for
  `AI_Workspace/ComfyUI_project/**` and the plugin directory. Without it,
  tools and shell commands outside the project are denied even though the
  server starts fine.
- Images default to `art/comfy/` inside the session directory, named
  `<epoch-ms>-<seed>.png`. Pass `path` to change the name or location; pass an
  absolute path to leave the repo. Add `art/comfy/` to `.gitignore` if you do
  not want renders tracked.
- ComfyUI's `SaveImage` node also writes its own copy to
  `ComfyUI/output/opencode_*.png`; the plugin downloads that copy via `/view`.
  Clean the folder periodically if the duplication bothers you.
- The negative prompt is only wired for SDXL because Z-Image's official graph
  uses `ConditioningZeroOut` for the negative branch.

## Limitations

- **Only Z-Image Turbo and SDXL are wired.** FLUX 3 Klein and MiniMax H3 are on
  disk but need their own graphs (see recommendations).
- **One image per call.** No batch option yet.
- **No image-to-image or editing.** The tool is text-to-image only; reference
  images and `/upload/image` are not handled.
- **Fixed sampling recipes.** Sampler, scheduler, CFG and shift come from the
  model spec; there is no per-call override or LoRA chain.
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
| 1 | **Image-to-image / edit tool** (`comfy_edit`) | Takes an existing PNG plus an instruction: `POST /upload/image`, `LoadImage`, a denoise/strength knob for img2img, an optional mask for inpainting, a ControlNet branch to lock structure, and `seed_from` to reuse the original seed. This is the real fix for "edit the image I just made" — seed reuse alone only fixes the noise (see [Seeds and editing](#seeds-and-editing)). | M–L |
| 2 | **FLUX 3 Klein graph** | Best quality per second among the files already installed; no download needed. | S |
| 3 | **Batch size + multi-return** | Four draft variations per prompt is the normal way to work; saves four round trips. | S |
| 4 | **Dynamic model discovery** | Read `UNETLoader` / `CheckpointLoaderSimple` options from `/object_info` instead of hard-coding specs; makes new checkpoints self-registering. | M |
| 5 | **Sampler/scheduler/CFG/LoRA overrides** | Lets you tune quality without editing `core.ts`; LoRA support unlocks the SDXL ecosystem. | S–M |
| 6 | **Second-pass upscale** | Real-ESRGAN or a latent upscale pass makes 1024² outputs look finished at 2K–4K. Tiny model, big perceived gain. | S |
| 7 | **Idle shutdown** | `comfy_stop_server` covers manual stops; automatically releasing VRAM after N minutes idle is still missing. | S |
| 8 | **Per-step progress over WebSocket** | `/ws?clientId=…` gives `progress` events; nicer than polling, and lets long renders show a real bar. | M |
| 9 | **Cancellation** | Wire `context.signal` to `POST /interrupt` so stopping the session stops the GPU job. | S |
| 10 | **PNG metadata + sidecar + seed reuse** | *Done.* `comfy_local` iTXt chunk plus a `<file>.png.json` sidecar; `seed_from` accepts a path or `"last"` and falls back to ComfyUI's workflow chunk, then the filename. Output caching remains open — a correct cache key needs sampler, scheduler and CFG too. | S |
| 11 | **Return the image as file content** | TUI/desktop can render a thumbnail instead of only printing a path. | S |
| 12 | **JSON config file** | *Done.* `~/.config/opencode/comfy.json` with env overrides, auto-detection, and validation surfaced in `comfy_status`. | S |
| 13 | **Per-project output directory** | Lets each repo choose where art lands (committed `assets/`, ignored `art/comfy/`, or an external drive) instead of one global default. Design below. | M |
| 14 | **Recent-render list** (`comfy_list`) | *Done.* Newest-first list with prompt, seed, model, size and steps; uses the same metadata chain, so pre-feature renders show up without sidecars. | S |
| 15 | **Model profiles + style presets** | Declare `strengths`, `weaknesses`, native size and style tokens per model, surfaced in `comfy_status` and the tool description; add a fixed `style` enum (`photoreal`, `cinematic`, `illustration`, `anime`, `3d`, `product`, `graphic`) whose tokens are placed per model — natural-language lead-in for Z-Image, keyword suffix + negatives for SDXL. Project-file overrides come later. Design below. | S–M |
| 16 | **Aspect-ratio presets** | `aspect: square \| portrait \| landscape \| phone \| wallpaper \| wide` mapping to model-native sizes (1024², 832×1216, 1216×832, 864×1536…) so nobody has to remember multiples of 16. | S |
| 17 | **Prompt enhancement** | Optional `enhance_prompt: true` through the installed `qwen3.5_9b_flux3_prompt_upsampler_w4a8` and `Prompt Enhance` blueprint. Biggest win for Z-Image, which rewards description over keyword piles. | S |
| 18 | **Output hygiene** | Start ComfyUI with `--output-directory` on a temp dir, or delete the `/view`-downloaded duplicate after saving, so each render is not stored twice (repo copy + `ComfyUI/output`). | S |
| 19 | **Portability (Windows/macOS)** | `findServerPids` is Linux-only (`/proc`, `ps -eo`); venv path assumes `bin/python`; log defaults to `/tmp`. Add `Scripts/python.exe`, `tasklist`, `os.tmpdir()`, and document the alternative. Also what makes this repo installable by anyone else. | M |
| 20 | **Graph regression tests** | Snapshot tests per model graph plus one golden render at a fixed seed (hash or perceptual diff), run against a stub HTTP server. Protects the JSON wiring from refactors and gives the repo real CI. | M |
| 21 | **Queue awareness** | Report ComfyUI queue depth/position in `comfy_status` and progress; serialize concurrent calls from two sessions instead of silently interleaving. | S–M |
| 22 | **Replay from metadata** (`replay_from`) | *Done.* Re-renders with the recorded prompt, model, size, steps and seed, with explicit arguments overriding per field. Pixel-identical on the same setup; useful as a baseline before `comfy_edit` variations. | S |

Quick wins are 2, 3, 5, 9, 16, 17 and 18 — all contained in `core.ts` or a
small companion module.

### Per-project output directory (planned)

Goal: a render without an explicit `path` uses a location chosen per project, not
just `<session>/art/comfy/`.

Resolution order for the default output directory:

1. `path` argument on the call (always wins)
2. `<project>/.opencode/comfy.json` → `{ "outputDir": "art/comfy" }`
3. `$COMFYUI_OUTPUT_DIR`, if set
4. `<session working dir>/art/comfy/` (current behaviour)

Details worth settling before implementation:

- **Relative paths** in the project file resolve against the project root, not
  the config file. `~/` expands to the home directory.
- **Which file:** `.opencode/comfy.json` for a shared, committable choice;
  `.opencode/comfy.local.json` for machine-specific paths (gitignore it). If
  both exist, the local file wins.
- **Asking once:** a plugin `setup` cannot show UI, so the prompt has to happen
  on the first `comfy_generate` in a project (agent asks via the `question`
  tool, then writes the file), or the plugin writes the default itself and
  `comfy_status` reports `configured: false` until it is edited. The second is
  less intrusive; the first is more discoverable.
- **Read lazily per call** rather than at `setup`, so editing the file takes
  effect without reloading the plugin.
- **Validate and create** the directory, and fail with a readable message if it
  is not writable.
- **Git hygiene:** when writing a project config, offer to append the output
  directory to `.gitignore` if it is not already ignored.

The implementation is small: a `readProjectConfig(sessionDir)` helper in
`core.ts`, one branch in the output-path resolution, and a couple of fields in
`comfy_status`.

### Style presets (decided, planned)

Decisions taken for item 15:

- **Source: a fixed enum now.** `photoreal`, `cinematic`, `illustration`,
  `anime`, `3d`, `product`, `graphic`, defined in `core.ts`. A project-level
  override (`.opencode/comfy.json` extending or replacing entries) is a later
  addition; the lookup should be structured so that can be added without
  changing call sites.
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

## Recommended next models

Ranked for a 24 GB gfx1100 card that already has these files. Licences matter:
"commercial" below means small-team commercial use is allowed without a
separate deal; verify the exact terms on the model card before shipping.

| Rank | Model | Why | What's needed | Licence |
| --- | --- | --- | --- | --- |
| 1 | **FLUX 3 Image Klein** (already on disk) | Strongest quality-per-second among the installed files; editing and multi-reference support; same family as the FLUX.2 VAE you have. | Graph only: `UNETLoader` (`flux3-image-klein-base-int8`), `CLIPLoader type=flux3` (`qwen3vl_4b`), `VAELoader` (`flux2-vae`), `EmptyFlux2LatentImage`, `Flux2Scheduler`. Base wants ~24–50 steps, CFG ~3.5; distilled variants want fewer. | FLUX Kommunity (free under $5M revenue) |
| 2 | **Qwen-Image 2.1** | Best open-weight quality and text rendering; strong editing. FP8 fits 24 GB; GGUF Q8/Q6 if you want headroom. | Download diffusion + Qwen3-VL 8B encoder (~14 GB + ~16 GB); add a `qwen_image` branch (a blueprint already exists). | Qwen Research — **non-commercial** |
| 3 | **FLUX.2 Klein 4B** | Apache-2.0, ~8 GB, 4-step drafting, and a ready-made editing blueprint. Best commercially safe "fast" model. | Download `flux-2-klein-base-4b-fp8` (you already have `flux2-vae` and `qwen_3_4b`). | Apache-2.0 |
| 4 | **SDXL add-ons** (LoRAs, ControlNet, IP-Adapter) | Cheapest quality jump you can make: no new base model, huge ecosystem, and your `sdxl` branch already works. | Drop files into `models/loras` and `models/controlnet`; add a LoRA-chain option. | Mostly OpenRAIL / per-LoRA |
| 5 | **Upscaler** (`Real-ESRGAN x4plus`, `4x-UltraSharp`) | ~64 MB model, makes 1K drafts presentable at 2–4K. Best effort-to-result ratio on the list. | Download one `.pth` into `models/upscale_models`; add an `UpscaleModelLoader` + `ImageUpscaleWithModel` pass. | BSD-style / per-model |
| 6 | **Z-Image ControlNets** (Canny / Depth / Pose) | Blueprints for all three already ship with ComfyUI 0.46; turns the fast model into a controllable one. | Download the Z-Image-Turbo controlnet weights; add `controlnet_conditioning` input. | Apache-2.0 (verify weights) |
| 7 | **Qwen-Image-Edit 2511** or **Boogu Image Edit** | If editing, product shots or character consistency matter more than raw text-to-image. Boogu is Apache-2.0 and does t2i + edit in one 10B family. | ~10 GB FP8/Q4 + Qwen3-VL 8B; custom graph. | Qwen Research / Apache-2.0 |
| 8 | **Qwen-Image 2512** | Apache-2.0 alternative to Qwen 2.1 for commercial work. | 20B; FP8 is ~32 GB plus encoder, so expect heavy offload on a 24 GB card. | Apache-2.0 |

**Prompt upsampling, free win:** you already have
`qwen3.5_9b_flux3_prompt_upsampler_w4a8` and the `Prompt Enhance` blueprint.
Adding an optional `enhance_prompt` flag would turn terse prompts into detailed
ones before rendering, which helps Z-Image more than most models.

**Skip for now**

- **MiniMax H3 Image** — 48 GB of weights and the `int8_convrot` variant; will
  offload heavily on a 24 GB card and needs a black-frame smoke test first.
- **FLUX.1 dev** — superseded by FLUX 3/FLUX.2 here; only worth adding if you
  specifically need an old FLUX.1 LoRA or ControlNet.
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
│   ├── test/metadata.test.ts  PNG/metadata tests (no GPU, no server)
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

Run the metadata tests with plain Node (18+ for the test runner, 22+ for type
stripping):

```sh
node --experimental-strip-types --test plugins/comfy/test/metadata.test.ts
```

The skill is what makes this discoverable: OpenCode lists it to every session,
so a future agent finds the tools, the output convention, and this roadmap
without being told about them. Keep `SKILL.md` short and treat the README as the
detailed reference.
