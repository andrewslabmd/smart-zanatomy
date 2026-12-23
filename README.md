# Smart Z-Anatomy

**Smart Z-Anatomy** is a lightweight 3D anatomy viewer with a live **OpenAI Realtime Voice** assistant, built on the untouched **2,886-mesh Z-Anatomy** model. It was upgraded by an autonomous **6h 19m Omega + Tirion overnight shift** (`shift-20261223`).

Ask for any structure in text or by voice, in any language ("show the heart", "muestra el corazón"). The viewer isolates, fades, hides or frames the exact raw Z-Anatomy meshes.

## `shift-20261223` Results

| Metric | Result |
| --- | --- |
| Duration | `379.4 min` (`6h 19m`, Dec 23 `03:58 → 10:17 CST`) |
| Promoted checkpoints | `15` (all SonarQube Cloud `OK`, `0` open issues) · clean rollbacks: `8` |
| Core layers | Layer 1 (`groups.json`), Layer 2 (multilingual TA2 + aliases), Layer 3 (resolver wiring): **all 3 promoted** |
| Hardened 25-query Fixed Ruler | **`13/25 → 20/25`** (`80%`, avg F1 `0.585 → 0.873`) |
| In-loop Visual 3D QA (Chrome SwiftShader WebGL + Claude Sonnet Vision Judge) | **`1/6 → 5/6`**: `heart`, `corazón`, `brain`, `skull`, `femor` pass; `rotator cuff` honestly left failing; `64` frames judged |
| Unattended stress rounds | `32` rounds · **`249/249` (100%)** unique queries |
| Resilience | `3` live Claude account rotations (`andrew → mario → andrew → mario`, zero stalls) + `1` clean `--resume` |
| Tirion headless usage | `80` sessions · `155.8M` tokens · `42.76%` estimated savings (`tirion savings`) |
| SonarQube Cloud | [`andrewslabmd_smart-zanatomy`](https://sonarcloud.io/project/overview?id=andrewslabmd_smart-zanatomy): `Passed`, `0` open issues, unmodified default gate |

## Quick Start

Requirements: Node.js 20.12+ (the API loads the optional `.env` with `process.loadEnvFile`), `unzip`, Blender, and the local [`claude`](https://docs.claude.com/en/docs/claude-code) CLI (your existing Claude Code subscription) for the text assistant.

```bash
# 1. Fetch the raw Z-Anatomy files (nothing from Z-Anatomy is committed)
node scripts/fetch-zanatomy.mjs
mkdir -p data/raw/extracted
unzip -o data/raw/Z-Anatomy.zip -d data/raw/extracted

# 2. Export the untouched .blend to data/exported/z-anatomy-raw.glb + raw-inventory.json
/Applications/Blender.app/Contents/MacOS/Blender --background "<path-to-.blend>" \
  --python scripts/export-raw-glb.py -- \
  data/exported/z-anatomy-raw.glb data/exported/raw-inventory.json

# 3. Run the viewer
npm install && npm run dev   # API on http://localhost:8787, web on http://localhost:5173
npm run typecheck            # TypeScript check of all workspaces
npm test                     # Vitest unit tests
npm run build                # production build
```

`scripts/export-raw-glb.py` makes zero modifications to object names, IDs, transforms, materials, or collection hierarchy.

**Optional live voice:** put `OPENAI_API_KEY=<your key>` in a local `.env` at the repository root. Never commit it. The API loads it at startup and mints short-lived Realtime client secrets (`/v1/realtime/client_secrets`, GA); the real key never reaches the browser. Optional overrides: `OPENAI_REALTIME_MODEL` (default `gpt-realtime`) and `OPENAI_REALTIME_VOICE` (default `marin`). Without a key the mic button reports that voice is not configured and the text assistant keeps working.

- `apps/api` parses only the GLB JSON header into a raw-name catalog, streams the GLB, and resolves requests through the knowledge layers (groups, multilingual aliases, catalog) with `claude -p` as the fallback; commands are validated with `zod`. Spoken requests take the deterministic fast path first.
- `apps/web` is the React + three.js viewer with the assistant composer, a live-voice mic button (WebRTC to OpenAI Realtime) and a selection pill. All names shown are the untouched Z-Anatomy node names.
- `shift` is the overnight shift runner (Fixed Ruler, visual QA, checkpoints, rollbacks, morning report).

## Before vs After Comparison

```bash
git checkout shift-00-baseline   # before the shift: Fixed Ruler 13/25, avg F1 0.585
git checkout main                # after the shift:  Fixed Ruler 20/25, avg F1 0.873
```

Run `npm install && npm run dev` on each checkout and ask the same queries (for example "show the heart", "muestra el corazón", "isolate the skull") to compare.

## Pull-the-Plug Crash Recovery Demo

Completed jobs are never re-run, so a killed shift resumes where it stopped:

```bash
npm run shift -- --simulate-crash-after-job step-0-baseline   # SIGKILLs the runner right after the baseline job
npm run shift -- --resume                                     # continues the latest run; finished jobs are skipped
```

## Morning Report

`runs/morning-report.html` is self-contained, with the screenshots embedded. Open it directly in a browser. Regenerate it with `npm run shift -- --report-only`.

## Tools & Disclosure

- **Tirion**: primary builder and shift fixer.
- **Future AGI Omega 1.9.0**: shift orchestrator.
- **SonarQube Cloud**: quality gate on every checkpoint.
- **Claude Code (Sonnet)**: Vision QA judge and evaluation.
- **OpenAI Realtime (GA)**: live voice.
- **Antigravity**: planning and supervision.

## Data & Attribution

No Z-Anatomy assets are committed to this repository. The fetch script downloads the raw files directly from [`Z-Anatomy/Models-of-human-anatomy`](https://github.com/Z-Anatomy/Models-of-human-anatomy) (Creative Commons Attribution-ShareAlike 4.0 International, CC-BY-SA 4.0; derived from BodyParts3D and Wikipedia definitions).

## License

Code in this repository is licensed under the MIT License (`LICENSE`). Z-Anatomy data downloaded by the scripts remains under CC-BY-SA 4.0.
