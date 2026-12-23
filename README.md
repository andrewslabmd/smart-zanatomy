# Smart Z-Anatomy

A 3D human anatomy atlas you can talk to. Say "show me the heart" or "muestra el corazón" and it isolates exactly those parts of the body, out of almost 3,000 raw Z-Anatomy meshes.

The hard part wasn't the viewer. It was teaching the assistant which meshes make up "the heart", "the brain" or "the femor" (with a typo), in several languages, without renaming anything in the original model. That kind of work is slow trial and error, so I gave it to a team of AI agents and let them run overnight.

[![Live demo](https://img.shields.io/badge/live%20demo-try%20it%20now-10b981)](https://smart-zanatomy.vercel.app)
[![Demo video](https://img.shields.io/badge/demo-watch%20on%20YouTube-red)](https://youtu.be/jG7T9OnbxdI)
[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=andrewslabmd_smart-zanatomy&metric=alert_status)](https://sonarcloud.io/project/overview?id=andrewslabmd_smart-zanatomy)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Try it live at [smart-zanatomy.vercel.app](https://smart-zanatomy.vercel.app) (text and voice included, with daily usage caps).

## Before and after one night

Same request, same model. Left is the app before the shift, right is the app the next morning.

| Request | Before | After |
| --- | --- | --- |
| "show the heart" | <img src="docs/images/before-heart-en.png" width="360" alt="Before: zoomed into a single blurry artery"> | <img src="docs/images/after-heart-en.png" width="360" alt="After: the whole heart, isolated"> |
| "isolate the brain" | <img src="docs/images/before-brain-en.png" width="360" alt="Before: brain not found"> | <img src="docs/images/after-brain-en.png" width="360" alt="After: the whole brain, isolated"> |
| "show the skull" | <img src="docs/images/before-skull-en.png" width="360" alt="Before: skull not found"> | <img src="docs/images/after-skull-en.png" width="360" alt="After: the whole skull, isolated"> |

The shift ran for 6 hours 19 minutes without me. In that time it promoted 15 changes, rolled back 8 that didn't hold up, and took my 25-question test from 13 to 20 correct. Every promoted change passed SonarQube Cloud with zero open issues.

## How the night shift works

The shift runs on [Omega](https://github.com/future-agi/omega), Future AGI's agent framework, and every code change goes through [Tirion](https://github.com/tirioncode/tirion), Sonar's coding agent.

Each round, one agent writes new requests the app hasn't seen: other languages, typos, left and right, organ groups. The app answers them, and a second agent opens the real 3D viewer in headless Chrome, takes a screenshot and checks that the right structure is actually visible. A list of names that looks correct isn't enough; if the heart is hidden behind chest muscles, it fails.

When something fails, Tirion writes the fix. Before it's kept, it has to pass the type check, the tests, a secrets scan and SonarQube Cloud. If SonarQube finds issues, Tirion gets the exact rule and line and tries again, up to twice. If it still doesn't pass, the shift rolls back to the last good checkpoint and moves on.

Every finished step is saved to SQLite and Omega's task journal. You can kill the process with `kill -9` and start it again with `--resume`: it skips what's done and retries only the step that was interrupted. When my first Claude account hit its usage limit during the night, the shift switched to my second account on its own and kept going (it did this three times).

The full log is in [`runs/shift-20261223.log`](runs/shift-20261223.log), and the morning report with every before and after screenshot is in [`runs/morning-report.md`](runs/morning-report.md). Download [`runs/morning-report.html`](runs/morning-report.html) for the version with images.

## Run it

You'll need Node.js 20.12 or newer, `unzip`, Blender, and the [`claude`](https://docs.claude.com/en/docs/claude-code) CLI signed in to your Claude subscription (it answers the text requests the fast path can't).

Z-Anatomy isn't committed here, so first download it and export the untouched model:

```bash
node scripts/fetch-zanatomy.mjs
mkdir -p data/raw/extracted
unzip -o data/raw/Z-Anatomy.zip -d data/raw/extracted

/Applications/Blender.app/Contents/MacOS/Blender --background "<path-to-.blend>" \
  --python scripts/export-raw-glb.py -- \
  data/exported/z-anatomy-raw.glb data/exported/raw-inventory.json
```

The export script doesn't change any names, IDs, transforms or materials. Then start the app:

```bash
npm install
npm run dev
```

Open http://localhost:5173 and type a request in the box at the bottom.

To use voice, add `OPENAI_API_KEY=...` to a `.env` file in the repository root and click the mic. The server hands the browser a short-lived token, so your key never leaves your machine. Without a key, everything except voice still works.

## Try the shift yourself

To compare the two versions of the app, check out the tag from before the shift:

```bash
git checkout shift-00-baseline   # before: 13/25 on the test
git checkout main                # after: 20/25
```

To see crash recovery, start a shift, kill it, and resume it:

```bash
npm run shift -- --local-only --run-id my-test
# in another terminal, once "start step-0-baseline" appears:
pkill -9 -f "run-id my-test"
npm run shift -- --local-only --run-id my-test --resume
```

The resumed run prints `resume: 1 interrupted job(s) will retry: step-0-baseline` and picks up from there. `--local-only` skips pushing to GitHub and the SonarQube check.

<details>
<summary>What's in the repository</summary>

- `apps/web` is the React and three.js viewer, with the request box, the mic button and the pill that shows what's selected.
- `apps/api` reads the model's list of parts, resolves requests through the anatomy groups and multilingual names the shift built, and falls back to Claude when it can't. Every command is checked against the real part names before the viewer sees it.
- `shift` is the overnight runner: the test set, visual checks, checkpoints, rollbacks, account switching and the morning report.
- `runs` has the logs, checkpoints and morning report from the real overnight run.

`npm test` runs about 770 unit tests across all three, and `npm run typecheck` checks the TypeScript.

</details>

## Tools I used

Tirion built the app and wrote every fix during the shift, and Omega ran the agents. SonarQube Cloud checked every change with its default quality gate. Claude Sonnet wrote the test requests and judged the screenshots. OpenAI Realtime powers the live voice, and I used Antigravity to plan and supervise the work.

## Credits and license

The anatomy model is [Z-Anatomy](https://github.com/Z-Anatomy/Models-of-human-anatomy), licensed CC BY-SA 4.0 and based on BodyParts3D. It's downloaded by the setup script and stays under that license.

The code in this repository is MIT licensed.
