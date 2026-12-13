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
| `comfy_generate` | Text-to-image. Renders, saves a PNG, returns its absolute path. |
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
| `seed` | random | Reuse to reproduce. |
| `path` | `art/comfy/` in the session dir | Absolute, or relative to the session directory. |
| `auto_start` | `true` | Start ComfyUI if the API is unreachable. |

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

Roughly in value order for this setup:

| # | Enhancement | Why it matters | Effort |
| --- | --- | --- | --- |
| 1 | **Image-to-image / edit tool** (`comfy_edit`) | Uploads a reference via `POST /upload/image`, builds a `LoadImage` graph and a denoise/strength knob. Covers the main gap versus hosted `generate_image`. | M |
| 2 | **FLUX 3 Klein graph** | Best quality per second among the files already installed; no download needed. | S |
| 3 | **Batch size + multi-return** | Four draft variations per prompt is the normal way to work; saves four round trips. | S |
| 4 | **Dynamic model discovery** | Read `UNETLoader` / `CheckpointLoaderSimple` options from `/object_info` instead of hard-coding specs; makes new checkpoints self-registering. | M |
| 5 | **Sampler/scheduler/CFG/LoRA overrides** | Lets you tune quality without editing `core.ts`; LoRA support unlocks the SDXL ecosystem. | S–M |
| 6 | **Second-pass upscale** | Real-ESRGAN or a latent upscale pass makes 1024² outputs look finished at 2K–4K. Tiny model, big perceived gain. | S |
| 7 | **Idle shutdown** | `comfy_stop_server` covers manual stops; automatically releasing VRAM after N minutes idle is still missing. | S |
| 8 | **Per-step progress over WebSocket** | `/ws?clientId=…` gives `progress` events; nicer than polling, and lets long renders show a real bar. | M |
| 9 | **Cancellation** | Wire `context.signal` to `POST /interrupt` so stopping the session stops the GPU job. | S |
| 10 | **Metadata sidecar + output cache** | Write `{prompt, seed, model, steps}` next to each PNG, and reuse identical requests. Makes results reproducible/shareable. | S |
| 11 | **Return the image as file content** | TUI/desktop can render a thumbnail instead of only printing a path. | S |
| 12 | **JSON config file** | `~/.config/opencode/comfy.json` is friendlier than six environment variables, and survives service restarts. | S |
| 13 | **Per-project output directory** | Lets each repo choose where art lands (committed `assets/`, ignored `art/comfy/`, or an external drive) instead of one global default. Design below. | M |

Quick wins are 2, 3, 5 and 9 — all contained in `core.ts`.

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
│   ├── core.ts             HTTP client, graphs, server lifecycle, config resolution
│   └── README.md           this file
└── skills/comfy-local/
    └── SKILL.md            advertises the tools and points here for details
```

Installed layout:

```
~/.config/opencode/plugins/comfy/{index.ts,core.ts,README.md}
~/.config/opencode/skills/comfy-local/SKILL.md
~/.config/opencode/comfy.json          optional config
```

The skill is what makes this discoverable: OpenCode lists it to every session,
so a future agent finds the tools, the output convention, and this roadmap
without being told about them. Keep `SKILL.md` short and treat the README as the
detailed reference.
