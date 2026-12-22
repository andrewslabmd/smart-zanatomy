# smart-zanatomy

A lightweight 3D anatomy viewer and anatomy assistant built on top of the untouched **Z-Anatomy** model, with an overnight **Omega + Tirion** QA and repair shift (Night Shift hackathon).

## Data & Attribution

No Z-Anatomy assets are committed to this repository. Running the fetch script downloads the raw files directly from [`Z-Anatomy/Models-of-human-anatomy`](https://github.com/Z-Anatomy/Models-of-human-anatomy) (Creative Commons Attribution-ShareAlike 4.0 International, CC-BY-SA 4.0; derived from BodyParts3D and Wikipedia definitions).

## Step 1: Fetch Raw Z-Anatomy & Export Untouched GLB

Requirements: Node.js 20+, `unzip`, and Blender (`Blender.app` on macOS or `blender` in `PATH`).

```bash
# 1. Download raw Z-Anatomy.zip, TA2.csv, License.txt, and Readme.md into data/raw/
node scripts/fetch-zanatomy.mjs

# 2. Extract Z-Anatomy.zip
mkdir -p data/raw/extracted
unzip -o data/raw/Z-Anatomy.zip -d data/raw/extracted

# 3. Export the untouched .blend to data/exported/z-anatomy-raw.glb + raw-inventory.json
/Applications/Blender.app/Contents/MacOS/Blender --background "<path-to-.blend>" \
  --python scripts/export-raw-glb.py -- \
  data/exported/z-anatomy-raw.glb data/exported/raw-inventory.json
```

`scripts/export-raw-glb.py` makes zero modifications to object names, IDs, transforms, materials, or collection hierarchy.

## Step 2: Run the viewer and assistant

Requires the exported `data/exported/z-anatomy-raw.glb` from Step 1 and the local [`claude`](https://docs.claude.com/en/docs/claude-code) CLI (your existing Claude Code subscription; no API key is used).

```bash
npm install && npm run dev   # API on http://localhost:8787, web on http://localhost:5173
npm run typecheck            # TypeScript check of both workspaces
npm test                     # Vitest unit tests (api + web)
npm run build                # production build of both workspaces
```

- `apps/api` parses only the GLB JSON header into a raw-name catalog, streams the GLB, and runs the assistant through `claude -p` (prompt over stdin, strict JSON commands validated with `zod`).
- `apps/web` is the React + three.js viewer: search pill, assistant composer, and a raw structure inspector. All names shown are the untouched Z-Anatomy node names.

## License

Code in this repository is licensed under the MIT License (`LICENSE`). Z-Anatomy data downloaded by the scripts remains under CC-BY-SA 4.0.
