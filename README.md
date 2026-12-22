# ComfyUI_OpenCode_Integration

Local image generation for [OpenCode](https://opencode.ai): a plugin that turns a
local [ComfyUI](https://github.com/comfyanonymous/ComfyUI) install into the
`comfy_generate`, `comfy_edit`, `comfy_remove` and `comfy_upscale` tools, plus a
skill that tells every agent the tools exist.

Free, offline, GPU-only, no uploads, no per-image cost.

## Layout

```
plugins/comfy/            the plugin (installed to ~/.config/opencode/plugins/comfy)
├── index.ts              tool definitions: comfy_generate, comfy_edit, comfy_remove,
│                         comfy_reference, comfy_upscale, comfy_pixelate, comfy_posterize,
│                         comfy_crop, comfy_composite, comfy_subject_tile, comfy_insert_subject,
│                         comfy_mask, comfy_segment, comfy_list, comfy_metadata, comfy_show,
│                         comfy_status, comfy_start_server, comfy_stop_server
├── core.ts               ComfyUI client, graphs, server lifecycle, config, render metadata
├── test/metadata.test.ts  metadata, presets, edit graphs, upscale tests (no GPU)
├── test/graphs.test.ts    graph snapshots + golden-render stub-server test (no GPU)
├── test/snapshots/        checked-in workflow graph snapshots
├── test/fixtures/         golden FLUX2 fixture (seed 424242)
└── README.md             reference: verified timings, options, limitations, roadmap
skills/comfy-local/
└── SKILL.md              discoverability for agents (installed under ~/.config/opencode/skills)
agents/
└── image-designer.md     optional ComfyUI-only primary agent (installed under ~/.config/opencode/agents)
install.sh                copies or symlinks the plugin, skill and agent into the OpenCode config dir
comfy.json.example        optional config file (comfy.json)
```

Tests run on plain Node (no GPU, no ComfyUI server):

```sh
npm test
# or: node --experimental-strip-types --test plugins/comfy/test/metadata.test.ts plugins/comfy/test/graphs.test.ts
```

Graph snapshots live in `plugins/comfy/test/snapshots/`; after an intentional
graph change, review the diff and run `npm run test:update-snapshots`.

## Requirements

- ComfyUI checked out somewhere, with its Python venv (torch, ideally with ROCm or CUDA).
- At least one supported model on disk — see [Installed models](plugins/comfy/README.md#installed-models):
  - `z-image-turbo` (default): `models/diffusion_models/z_image_turbo_bf16`, `models/text_encoders/qwen_3_4b`, `models/vae/ae`
  - `sdxl`: `models/checkpoints/sd_xl_base_1.0`
  - `flux3` (highest quality): `models/diffusion_models/flux3-image-klein-base-int8-convrot`, `models/text_encoders/qwen3vl_4b_int8_convrot`, `models/vae/flux2-vae`
  - `flux2` (fast drafts): `models/diffusion_models/flux-2-klein-4b-fp8`, `models/text_encoders/qwen_3_4b`, `models/vae/flux2-vae`
- Optional: an upscale model in `models/upscale_models` for `comfy_upscale`
  (`RealESRGAN_x4plus.pth` / `x2plus.pth`, BSD-3-Clause). See
  [Installing an upscaler](plugins/comfy/README.md#installing-an-upscaler).
- Optional: `sdxl-inpaint` for masked edits: `models/checkpoints/sd_xl_base_1.0_inpainting_0.1.safetensors`
  (CreativeML Open RAIL++-M, inherited from the official SDXL Inpainting 0.1 weights; 6.46 GiB).
- Optional: LoRAs in `models/loras` for style packs / `lora` chains (SDXL, FLUX2/FLUX3, Z-Image; match the architecture; per-asset licences).
- Optional: a ControlNet in `models/controlnet` for structure/technical layouts and SDXL edit guides.
- Optional: the `qwen3.5_9b` prompt upsampler in `models/text_encoders` for `enhance_prompt`.
- Optional: extra checkpoints/UNETs/encoders/VAEs are discovered from ComfyUI's
  `/object_info`; pass `model_file` to choose an exact discovered file.
- OpenCode with a config dir at `~/.config/opencode` (or `OPENCODE_CONFIG_DIR`).

Verified on ComfyUI 0.46.0, Python 3.14, torch 2.13.0+rocm7.1, ROCm 7.1,
Radeon RX 7900 XTX (24 GB).

## Install

```sh
git clone https://github.com/Vrollo/ComfyUI_OpenCode_Integration.git
cd ComfyUI_OpenCode_Integration
./install.sh          # copy into ~/.config/opencode
./install.sh --link   # or symlink, so edits in the repo take effect immediately
```

`install.sh` copies by default — keep that mode unless you are actively editing
the plugin, in which case `--link` makes the installed files symlinks to this
repo. Existing plugin/skill directories or the optional image agent are moved to
`~/.config/opencode/.backups/<timestamp>/` instead of being deleted. The
`image-designer` agent is provided for convenience but is never selected
automatically; switch to it yourself when you want ComfyUI-only image work.

Restart the service once after installing a new plugin directory:

```sh
opencode service restart
```

Subsequent edits inside an already-loaded plugin directory are picked up
automatically.

### Windows / macOS

- **macOS** works like Linux: `./install.sh`, `venv/bin/python`, `ps` process
  lookup, and `~/.config/opencode`.
- **Windows**: the plugin supports `venv\Scripts\python.exe`, PowerShell CIM
  process lookup, `taskkill` stop/escalation, hidden server launch
  (`windowsHide`), and the OS temp dir for logs. `install.sh` works under Git
  Bash/WSL; otherwise copy the folders manually in PowerShell:

  ```powershell
  $dst = "$env:USERPROFILE\.config\opencode"
  New-Item -ItemType Directory -Force "$dst\plugins","$dst\skills","$dst\agents" | Out-Null
  Copy-Item -Recurse -Force plugins\comfy "$dst\plugins\comfy"
  Copy-Item -Recurse -Force skills\comfy-local "$dst\skills\comfy-local"
  Copy-Item -Force agents\image-designer.md "$dst\agents\image-designer.md"
  ```

  Then restart OpenCode (`opencode service restart`). `OPENCODE_CONFIG_DIR` or
  `XDG_CONFIG_HOME` still override the config directory.
- Linux is the primary tested platform; the Windows/macOS path, process-list,
  and command-matching helpers are unit-tested, but live ComfyUI runs on those
  OSes have not been verified in this repo yet.

## Configure

The plugin looks for the ComfyUI checkout in this order:

| Precedence | Source | Example |
| --- | --- | --- |
| 1 | Environment | `COMFYUI_HOME=/srv/ComfyUI` |
| 2 | `~/.config/opencode/comfy.json` | `{ "home": "/srv/ComfyUI" }` |
| 3 | Auto-detect | `~/AI_Workspace/ComfyUI_project/ComfyUI`, `~/ComfyUI`, `~/comfyui`, `~/Projects/ComfyUI`, `~/src/ComfyUI`, `/opt/ComfyUI` (plus Windows paths such as `source\repos\ComfyUI`, `Documents\ComfyUI`, `C:\ComfyUI`) |

Copy `comfy.json.example` to `~/.config/opencode/comfy.json` only if
auto-detection fails. Supported keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `home` | auto-detected | ComfyUI checkout containing `main.py`. |
| `python` | nearest `venv/bin/python` | Interpreter that can import torch. |
| `url` | `http://127.0.0.1:8188` | ComfyUI server base URL. |
| `log` | `/tmp/opencode-comfyui.log` | Log for plugin-started servers. |
| `startTimeoutMs` | `180000` | Boot timeout. |
| `generationTimeoutMs` | `900000` | Per-image timeout. |
| `keepComfyOutput` | `false` | Keep ComfyUI's own `output/opencode_*` copy. |

Environment variables of the same name win over the file:
`COMFYUI_HOME`, `COMFYUI_PYTHON`, `COMFYUI_URL`, `COMFYUI_LOG`,
`COMFYUI_START_TIMEOUT_MS`, `COMFYUI_GENERATION_TIMEOUT_MS`,
`COMFYUI_KEEP_OUTPUT`, `COMFYUI_OUTPUT_DIR`.

`comfy_status` reports which source was used, whether the paths exist, and any
parse error in `comfy.json`.

### Project output directory

A project can choose its own output location with a committable
`.opencode/comfy.json`:

```json
{ "outputDir": "assets/hero" }
```

Precedence: explicit `path` → `.opencode/comfy.local.json` →
`.opencode/comfy.json` → `COMFYUI_OUTPUT_DIR` → `<session>/art/comfy/`. Paths are
relative to the project root, read per call, and the directory is created when
missing. `comfy_status` reports `outputDir`, `outputSource` and any
`outputError`; `comfy_list` and `"last"` follow the same directory.

The same file can override/add style presets and bind a LoRA to a style:

```json
{
  "styles": {
    "poster": { "leadIn": "A bold poster of", "keywords": "poster, flat colour", "defaultModel": "flux2" }
  },
  "stylePacks": {
    "pixel": { "lora": "pixel-art-xl.safetensors", "strength": 0.9 }
  }
}
```

Project `styles` merge over built-ins (local `.opencode/comfy.local.json` wins);
`comfy_status.styles` shows the active catalog. Style packs/`lora` chains work
on SDXL, FLUX2/FLUX3 and Z-Image — pass `model` matching the LoRA's architecture
(e.g. `sdxl` for the SDXL pixel-art LoRA, since `pixel` defaults to `flux2`).
LoRAs go in `models/loras`, and `comfy_status` lists what is installed.

## Usage

```js
await tools.comfy_generate({
  prompt: "A brass diving helmet on wet sand, overcast light, 50mm photo",
  width: 1024,
  height: 1024,
})

// Every render records prompt/seed/settings in the PNG and a .png.json sidecar
await tools.comfy_list({ limit: 5 })

// Iterate on the newest render without changing the noise field
await tools.comfy_generate({ prompt: "same scene, dusk light", seed_from: "last" })

// Exact replay from a render's recorded prompt/size/steps/seed
await tools.comfy_generate({ replay_from: "art/comfy/helmet.png" })

// Concept at 512, then production at 2048 without re-dreaming the scene
await tools.comfy_generate({ prompt: "a red apple, product photo", width: 512, height: 512, steps: 4 })
await tools.comfy_upscale({ from: "last", scale: 4 })

// Style + aspect presets, with a few variations in one pass
await tools.comfy_generate({
  prompt: "misty mountain ridges at dawn, layered peaks, wide panorama",
  aspect: "banner", // 1920x432 website hero
  style: "photoreal",
  count: 3,
})

// LoRA-backed style: bind pixel-art-xl in .opencode/comfy.json, then:
await tools.comfy_generate({ prompt: "a red fox in a forest", model: "sdxl", style: "pixel" })

// True pixel grid: logical 128, 64 colours, 8x nearest-neighbour
await tools.comfy_pixelate({ from: "last", size: 128, colors: 64, scale: 8 })

// Full-resolution poster/print bands
await tools.comfy_posterize({ from: "last", levels: 4 })

// Per-call sampling overrides
await tools.comfy_generate({ prompt: "a red fox", model: "flux3", cfg: 3.5, steps: 40 })

// Rewrite a short prompt with the local upsampler first
await tools.comfy_generate({ prompt: "a fox in a forest", model: "flux2", enhance_prompt: true })

// Technical layout: blueprint style + a sketch as ControlNet guide
await tools.comfy_generate({
  prompt: "a compact mechanical camera, orthographic front view, dimension lines",
  model: "sdxl",
  style: "blueprint",
  control_image: "art/comfy/control-test/sketch.png",
  control_strength: 0.9,
})

// Multi-view concept sheet from one reference set
await tools.comfy_reference({
  reference: ["art/refs/fisherman.png"],
  prompt: "the same elderly fisherman",
  views: ["front view", "three-quarter view", "portrait"],
})

// Local edit: change one object, keep the rest of the frame.
// A file named base-b_mask.png next to the image (or in art/masks/) is used
// automatically; pass mask: "none" to ignore it.
await tools.comfy_edit({
  from: "art/comfy/moto-study/base-b.png",
  prompt: "a futuristic motorcycle with a bright orange fairing",
  mask_box: { x: 300, y: 95, width: 460, height: 350 },
  strength: 0.75,
})

// Prompt-free removal: mask an object, get candidate background fills
await tools.comfy_remove({
  from: "art/comfy/inpaint-demo/beach-with-ball.png",
  mask: "art/comfy/inpaint-demo/beach-ball-mask.png",
})

// Keep a character/product consistent in a new scene (FLUX3)
await tools.comfy_reference({
  reference: ["art/refs/fisherman.png"],
  prompt: "standing on a wooden pier at dawn, full body, cinematic photograph",
})

await tools.comfy_stop_server() // free the GPU when done
```

Images default to the project's resolved output directory — `.opencode/comfy.json`
(`{ "outputDir": "assets/hero" }`), `.opencode/comfy.local.json`, or
`$COMFYUI_OUTPUT_DIR`, falling back to `<session>/art/comfy`. Pass `path` to
override. Gitignore the output directory unless you want renders tracked.
Full precedence: [Project output directory](plugins/comfy/README.md#project-output-directory).

Each render carries its metadata inside the PNG (`comfy_local` iTXt chunk) and in
a `<file>.png.json` sidecar, so `comfy_list` can show what a file was made with,
`seed_from` can reuse its seed, and `replay_from` can reproduce it — including
for renders made before the metadata feature, via ComfyUI's own workflow chunk.

`replay_from` with a different `width`/`height` is a **new generation**, not a
zoom: the same seed does not produce the same noise at another resolution. To
keep the composition and gain resolution, use `comfy_upscale` — it resamples the
existing pixels with an ESRGAN model and never runs the prompt (512² → 2048² in
about 3 s here). Details and measured numbers:
[Drafts, replays and upscaling](plugins/comfy/README.md#drafts-replays-and-upscaling).

The plugin starts ComfyUI on demand and is happy to leave it stopped between
renders; `comfy_generate` restarts it when needed.

## Which model?

| You want | Use |
| --- | --- |
| Product, food, macro, portraits, interiors, soft light | `z-image-turbo` (unstyled default) |
| Illustration, graphic, watercolor, vintage, blueprint | `sdxl` style presets (LoRA optional) |
| Photoreal | `flux2` style `photoreal` draft → `flux3` reference pass for the final |
| Cinematic | `flux2` style `cinematic` |
| Anime, 3D render | `flux2` style `anime` / `3d` |
| Ink drawing/wash | `flux2` style `ink` (pen hatching); `sdxl` for a wash look |
| Technical drawings/layouts | `sdxl` `blueprint` + a ControlNet sketch; labels are decorative |
| Colour manga | `flux2` style `manga-color` (or `anime` + manga wording) |
| Black-and-white manga | `flux2` style `manga` with a colour-free prompt, or `sdxl` for clean line art |
| Pixel art | `flux2` style `pixel` at 384–512, then `comfy_pixelate` |
| Poster/print or flat comic bands | any render, then `comfy_posterize` |
| Crop/scale for a poster or flyer | `comfy_crop` (local PIL; aspect/anchor or box, optional width/height) |
| Remove an object from a photo | `comfy_remove` with a mask (prompt-free; 3 candidate fills by default) |
| Highest quality, best prompt following, editing | `flux3` (~35 s per 1024², 30 steps) |
| Same character or product across images | `comfy_reference` on `flux3`/`flux2` (1–4 references) |
| Short text in the image | `z-image-turbo`, then check the spelling |
| Many quick variations / fast drafts | `flux2` (~3.5 s per 1024², 4 steps) |
| A website hero banner (3:1–4.5:1) | `z-image-turbo` for photoreal, `sdxl` for illustration |
| A larger version of a render you liked | `comfy_upscale` (keeps the composition) |
| Negative prompts | `sdxl` |

Style presets choose their own default model when `model` is omitted: `flux2`
for photoreal, cinematic, anime, 3d, ink, manga, manga-color and pixel; `sdxl`
for illustration, product, graphic, watercolor, vintage and blueprint. Pass
`model` explicitly to override; unstyled prompts still default to
`z-image-turbo`.

Full strengths/weaknesses table: [Model profiles](plugins/comfy/README.md#model-profiles).

## Reproducing a render

`comfy_generate` returns the seed; it is stored in the PNG metadata and
`.png.json` sidecar, not in the filename. Default filenames are
`<YYYYMMDD-HHMMSS-mmm>-<slug>.png` (e.g.
`20261215-193012-347-red-fox-forest.png`), where `slug` comes from an explicit
`slug` or is derived from the prompt; edits use `<timestamp>-<slug>-edit.png`.
With a fixed seed, small local edits — eyes, clothes,
expression, background, lighting — leave the rest of the image almost untouched.
Identity-bearing words (age, ethnicity, face description) re-cast the subject
even at the same seed: the seed fixes the room, not the sitter. For edits that
must keep the image itself, use `comfy_edit` (img2img, optionally masked; add
an SDXL `control_image` guide to lock structure, or `model: "sdxl-inpaint"` for
larger masked changes) rather than seed reuse; see
[Editing an image](plugins/comfy/README.md#editing-an-image).

## Docs

- [plugins/comfy/README.md](plugins/comfy/README.md) — options, verified timings,
  behaviour notes, limitations, roadmap, recommended next models.
- [skills/comfy-local/SKILL.md](skills/comfy-local/SKILL.md) — the agent-facing summary.

## License

MIT — see [LICENSE](LICENSE).

ComfyUI and the model weights are not part of this repository and keep their
own licenses (Z-Image Turbo is Apache-2.0, SDXL OpenRAIL); see
[Installed models](plugins/comfy/README.md#installed-models) and each model card
before redistributing anything you render or ship.

## Uninstall

```sh
rm -rf ~/.config/opencode/plugins/comfy ~/.config/opencode/skills/comfy-local
```

Backups left by `install.sh` (`*.bak.<timestamp>`) can be removed too.
