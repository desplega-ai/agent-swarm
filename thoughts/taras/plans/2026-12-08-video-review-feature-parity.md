---
date: 2026-12-08
author: taras
topic: "Video review: threads, authors, resolve and full screen in the deployed tool"
status: implemented
autonomy: critical
commit: per-phase
---

# Video review feature parity Implementation Plan

## Overview

The video review tool in `examples/video-review/` gets the features that a newer local copy of the tool has: reply
threads, an author on each comment and reply, a resolved state, full screen, and a way for an agent to write in a
review. The static page, the swarm Page with its App script, `render.py` and the docs all change.

- **Motivation**: Taras, 2026-12-08: "i would like to update the deployed video review tool w the changes we did".
- **Related**: `examples/video-review/`, `docs-site/content/docs/(documentation)/guides/video-review.mdx`, PR #3547
  (last change of the tool), PR #3517 (first version).

## Current State Analysis

Three copies of the tool exist. "Source" is the newer local copy (a private repository, read in full for this
plan). "Static" is `examples/video-review/index.html`. "Swarm" is `examples/video-review/swarm/page/index.html`
with `swarm/scripts/video-review-api.ts`.

| Feature | Source | Static page | Swarm Page |
| --- | --- | --- | --- |
| Comment id | String, stable (`c7k2p`), in the export | Number, not in the export (`index.html:393`, `:847`) | Number, in the file (`page/index.html:376`) |
| Author of a comment | Yes, name kept in the browser | No | No. The file has one `updatedBy` (`video-review-api.ts:109`) |
| Reply threads | Yes | No | No |
| Resolve and reopen (button, menu, `R`) | Yes | No | No. Only "sent in round N" (`sentIn`) |
| Hide resolved comments | Yes | No | No |
| Full screen (button, `F`) | Yes | No | No |
| Carried comment (`from`) | Yes | No | No |
| Where comments are saved | Browser, and a file through a local server | Browser only (`index.html:373-379`) | agent-fs file through the App script |
| Two writers | `rev` number, 409, three-way merge by id, read every 2 s | One writer | Last writer on `updatedAt`. On a conflict the page drops its own changes (`page/index.html:875-879`) |
| Writes from an agent | CLI: add, reply, resolve, reopen, move, carry | None | None. An agent must edit the JSON file |
| Load an export into the page | Only through the server | No | Not applicable |
| Open a file from the computer | No | Yes (`index.html:896-908`) | Picker over agent-fs |
| Light and dark theme | Dark only | Both (`index.html:45-51`) | Dashboard tokens |
| Picture shape | 16:9 only | From the video (`index.html:875`) | From the video |
| Rounds sent as tasks | No | No | Yes |

Export format today (static): `tool, project, version, video, src, fps, frames, exportedAt, comments[]` with
`n, in, out, inFrame, outFrame, startSec, endSec, text, strokes[]` (`index.html:841-851`). The source adds, all
optional: comment `id`, `author`, `replies[] { id, author, at, text }`, `resolved { by, at }`,
`from { version, id }`, and a top-level `rev` that only the server sets.

`render.py`: the deployed one has `--video` and keeps the shape of the video (`render.py:22-55`). The source one
has `--open` and prints id, author, state and replies, but has a fixed 1280x720 frame and no `--video`. Neither
is a superset.

Facts that limit the design:

- The dashboard shows a Page in an iframe with `sandbox="allow-scripts allow-forms allow-same-origin allow-popups"`
  and no fullscreen permission (`apps/ui/src/pages/pages/[id]/page.tsx:272`). `requestFullscreen()` fails there.
  `prompt()` and `confirm()` are blocked too (no `allow-modals`).
- An agent can run an App action with the MCP tool `app-action-run`. The script then gets
  `caller { kind, id, name }` (`src/tools/app-action-run.ts:62-67`, `src/apps/action-runner.ts:99`). A person on
  the Page gets `caller.kind = "user"` with the name (`src/http/apps.ts:885`).
- Each call of the App `api` action is one script run. A poll must be slow.
- `tsconfig.json` has no `include`, so `tsc` reads new `.ts` files in `examples/`. Biome skips
  `examples/video-review` (`biome.json:27`).
- A merge to `main` deploys `examples/video-review/` to video-edit.agent-swarm.dev (`README.md`, "How the public
  page deploys").
- A bug in the deployed swarm Page: the saved file has no `n` on a comment (`page/index.html:840`), and
  `render.py` reads `c["n"]` (`render.py:88`). `render.py` stops with a `KeyError` on a swarm feedback file.

## Desired End State

- Static page: a comment has an author, replies and a resolved state. Full screen works with the button and `F`.
  The export has the new fields. "Load JSON" merges an export (old or new) into the page. Both themes are correct.
  A `file://` copy makes no request to another origin.
- With the local server (if Taras agrees): each change goes to `feedback-<version>.json`, and an agent writes
  with `comment.ts`. Replies show up in the open page.
- Swarm Page: the same threads, authors, resolve and full screen. An agent writes a reply through the App. A
  conflict merges, it does not drop changes.
- `render.py` reads old exports, new exports and swarm feedback files.
- The READMEs, both skills and the docs guide describe the new behaviour.

## What We're NOT Doing

- No change to the source tool in the private repository. Bugs found there go in the report.
- No `install.sh` run against a real swarm. No change to a deployed Page or App.
- No merge. Taras merges.
- No change to the dashboard iframe (the fullscreen permission). It is an open decision after this PR.
- No media, names or exports from the private repository.
- No build step and no dependency for the static page.

## Implementation Approach

- Port the source page logic into the static page, not the other way: the static page keeps its start screen,
  themes, top bar and picture shape. New styles use the theme variables.
- One comment model in all three places: string ids, `author`, `replies`, `resolved`, `from`. Old data loads:
  number ids from the browser become `x<n>`, comments of a file without ids become `n<number>`.
- The merge code of the source (`merge3`, `mergeReplies`, `adopt`) is reused as it is for "Load JSON", for the
  local server and for the swarm Page.
- Order: static page, then local server, then `render.py`, then swarm, then docs. Each phase is one commit.
- One PR. The diff is large, so the review map names the three areas.

### Decisions (Taras chose the recommended option for all four, 2026-12-08)

**D1. Static page: storage, export, old exports.**
Recommended: the browser keeps `{ comments }` for each version under the same key as today
(`<project>-review:<version>`). The old array format still loads. The export gets `id`, `author`, `replies`,
`resolved` and `from`, each only when it has a value. A new "Load JSON" button (and a drop of a `.json` file)
merges an export by comment id: the values of the file win, comments that are only in the browser stay, replies
of both sides stay, Cmd+Z takes the load back. An export without ids is matched by range, text and marks.
The default author name is `reviewer`. The "You: ..." button changes it.

**D2. Swarm Page: storage, and how an agent writes.**
Recommended: the feedback file keeps its place and gets the same comment fields, `schema: 2` and a `rev` number.
The script gets two ops. `comment` applies one change (add, reply, resolve, reopen, move, carry) on the server
side and stamps the caller as the author. `read` returns the file without a new signed video URL. An agent calls
`app-action-run` with action `api` and `{ op: "comment", path, change }`. A round task carries the comment ids
and the app id, and its prompt tells the agent to reply on each comment and to resolve only its own. The page
takes the viewer's name from the script, merges on a conflict, and reads the file every 30 s while the tab is
visible. Full screen uses the browser API when it is allowed, else the picture fills the Page frame.

**D3. The auto-save server.**
Recommended: bring `serve.ts`, `comment.ts` and `feedback.ts` to `examples/video-review/` as a third way to run
the page. It is the only local mode where an agent's reply reaches the open page. The page talks to the server
only on `127.0.0.1` or `localhost`, so the public site and a `file://` copy make no extra request.

**D4. Feedback format and `render.py`.**
Recommended: the format only grows (see D1), so old readers keep working. `render.py` must not change to read a
new export, but it gets `--open` and prints id, author, state and replies. It keeps `--video` and the shape of
the video. It reads `n` with a fallback, and the swarm Page writes `n`, so a swarm file renders.

## Quick Verification Reference

- `bun x tsc --noEmit -p tsconfig.json` for the new `.ts` files
- `bun scripts/build-docs-index.ts --check` after the guide changes
- `uv run --no-project --with pillow python -I examples/video-review/render.py <feedback.json> /tmp/vrparity-frames --video <video>`
- `bun scripts/check-pr-body.ts --title "<title>" --body-file <file>`
- Browser: `AGENT_BROWSER_SESSION=vrparity agent-browser open <url>`

---

## Phase 1: Static page (threads, author, resolve, full screen, Load JSON)

### Overview

`examples/video-review/index.html` has threads, authors, the resolved state, full screen and "Load JSON", in both
themes, and still works as one file from `file://`.

### Changes Required:

#### 1. Comment model and storage
**File**: `examples/video-review/index.html`
**Changes**: String ids (`newId`), `norm`, `fromDisk`, hash-based `colorOf`, `byOrder`. `load()` reads the old
array and the new object. `addComment` stamps the author. Author name and "hide resolved" in `localStorage`, each
read inside `try`.

#### 2. Interface
**File**: `examples/video-review/index.html`
**Changes**: Author tag, reply list, reply box, Resolve and Reopen (card, editor, right click menu, `R`), "Hide N
resolved", "You: ..." button, open count, full screen button and `F`, help text. New styles use the theme
variables, with light theme values.

#### 3. Export and Load JSON
**File**: `examples/video-review/index.html`
**Changes**: `exportData()` writes the new fields. `importJson()` with `merge3`, `mergeReplies`, `adopt`. A
"Load JSON" button and the drop handler accept a `.json` file.

### Success Criteria:

#### Automated Verification:
- [x] No request to another origin outside the Plausible block: `grep -nE "https?://" examples/video-review/index.html` shows only links, meta tags and the Plausible block
- [x] The page script parses: `bun -e "const h=await Bun.file('examples/video-review/index.html').text(); for (const m of h.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(m[1])"`

#### Automated QA:
- [x] `agent-browser` on a `file://` copy with a generated test video: a comment, a reply, resolve, reopen, hide resolved, the author name, full screen by button and by `F`, export, reload
- [x] An export made by `main` loads with "Load JSON" and gives no duplicate on a second load
- [x] `localStorage` written by the page of `main` still loads
- [x] Light and dark theme screenshots show readable tags, replies and resolved cards
- [x] The network log of a `file://` load has no request to another origin

#### Manual Verification:
- [ ] Taras: the look of threads and resolved cards in both themes

**Implementation Note**: After this phase, commit and continue (Taras asked for one run to a PR).

---

## Phase 2: Local auto-save server

### Overview

`bun examples/video-review/serve.ts <config.js>` serves the page and writes `feedback-<version>.json`.
`comment.ts` lets an agent add, reply, resolve, reopen, move and carry.

### Changes Required:

#### 1. Server and CLI
**File**: `examples/video-review/serve.ts`, `examples/video-review/comment.ts`, `examples/video-review/feedback.ts`
**Changes**: Port the three files. Paths in the usage text fit this folder. The default author is `agent`. Types
pass the strict root `tsconfig.json`.

#### 2. Page client
**File**: `examples/video-review/index.html`
**Changes**: Save state line, `syncFile`, `flush`, `send`, `applyDisk`, `poll`. Active only on `127.0.0.1` or
`localhost`, and not for a file that the reviewer chose from the computer.

### Success Criteria:

#### Automated Verification:
- [x] Typecheck passes: `bun x tsc --noEmit -p tsconfig.json`
- [x] CLI round trip without a server: `bun examples/video-review/comment.ts /tmp/vrparity-proj/config.js v1 add --in 1.0 --text "note"` then `list --json`

#### Automated QA:
- [x] Server up, page open: a comment in the page reaches the file in about 1 s
- [x] `comment.ts reply` shows in the open page with no reload, with the agent's name in the other-author colour
- [x] A reply from the page and a reply from `comment.ts` on one comment both stay
- [x] The public-style load (no server, `file://`) shows no save state line and sends no API request

#### Manual Verification:
- None

**Implementation Note**: After this phase, commit and continue.

---

## Phase 3: render.py

### Overview

`examples/video-review/render.py` reads old exports, new exports and swarm feedback files, and prints threads.

### Changes Required:

#### 1. Reader
**File**: `examples/video-review/render.py`
**Changes**: `--open`. Header with the open count. Each comment line gets id, author, state and `from`. Replies
print under the text. `n` falls back to the place in the list. `--video` and the picture shape stay.

### Success Criteria:

#### Automated Verification:
- [x] Old export renders: `uv run --no-project --with pillow python -I examples/video-review/render.py /tmp/vrparity-old.json /tmp/vrparity-frames-old --video /tmp/vrparity-test.mp4`
- [x] New export renders, and `--open` leaves the resolved comments out
- [x] A swarm-shaped file (no `n`) renders

#### Automated QA:
- [x] One marked frame is read by the agent: the mark is on the right place of the picture

#### Manual Verification:
- None

**Implementation Note**: After this phase, commit and continue.

---

## Phase 4: Swarm Page, App script and round prompt

### Overview

The swarm reviewer has threads, authors, resolve and full screen. An agent replies through the App. Two writers
merge.

### Changes Required:

#### 1. Script
**File**: `examples/video-review/swarm/scripts/video-review-api.ts`
**Changes**: `rev` on each write, `baseRev` check on `save` (the old `updatedAt` check stays for a page from
before this change). Ops `comment` (add, reply, resolve, reopen, move, carry) and `read`. `open` and `read`
return the viewer name. The app row counts open comments as not sent and not resolved.

#### 2. Page
**File**: `examples/video-review/swarm/page/index.html`
**Changes**: Same comment model and interface as phase 1, with the dashboard tokens. Viewer name from the
script, no `prompt()`. Merge on a conflict. Read every 30 s while visible and idle. Full screen with the fill
fallback. "Send to swarm" leaves resolved comments out and sends comment ids and the app id. The saved file has
`n`.

#### 3. App definition and example
**File**: `examples/video-review/swarm/app-definition.json`, `examples/video-review/swarm/feedback.example.json`
**Changes**: The `send` prompt tells the agent how to reply and that it resolves only its own comments. The
example file shows `schema: 2` with a reply and a resolved comment.

### Success Criteria:

#### Automated Verification:
- [x] Typecheck passes: `bun x tsc --noEmit -p tsconfig.json`
- [x] `examples/video-review/swarm/app-definition.json` is valid JSON: `python3 -c "import json;json.load(open('examples/video-review/swarm/app-definition.json'))"`
- [x] Script ops against a fake context (a throwaway harness in `/tmp`, not committed): save, conflict, comment add, reply, resolve, move, carry, read

#### Automated QA:
- [x] The Page served by the throwaway harness with a fake `/@swarm/api`: comment, reply, resolve, reload, an agent reply through the script shows after the poll, a conflict keeps both sides
- [x] Full screen fallback inside a sandboxed iframe without the fullscreen permission

#### Manual Verification:
- [ ] Taras, on a real swarm after his OK for `install.sh`: install, open a video, send a round, an agent replies with `app-action-run`

**Implementation Note**: After this phase, commit and continue. The real swarm check stays open in the report.

---

## Phase 5: Docs

### Overview

The READMEs, both skills and the docs guide describe threads, authors, resolve, full screen, Load JSON, the
server and the agent's write path.

### Changes Required:

#### 1. Example docs
**File**: `examples/video-review/README.md`, `examples/video-review/swarm/README.md`, `examples/video-review/swarm/SKILL.md`, `examples/video-review/skill/SKILL.md`
**Changes**: New use steps, the export format with the new fields, the server and `comment.ts`, the swarm
`comment` op, the rule "resolve only your own comments", the limits.

#### 2. Docs guide
**File**: `docs-site/content/docs/(documentation)/guides/video-review.mdx`, `docs-site/public/guides/video-review/local-page.png`
**Changes**: The same facts for a reader of the docs. The screenshots stay: a new one needs a frame that Taras
picks (see the derail notes).

### Success Criteria:

#### Automated Verification:
- [x] Docs index is current: `bun scripts/build-docs-index.ts --check`
- [x] No long dash in the changed docs: `git diff main --name-only | xargs grep -nE "\xe2\x80\x94" || true` prints nothing new

#### Automated QA:
- [x] Each command in the READMEs was run once in this session, or the report names it as not run

#### Manual Verification:
- None

**Implementation Note**: After this phase, commit and open the PR.

---

## Manual E2E

Static page, from a clone:

```
ffmpeg -f lavfi -i testsrc=duration=10:size=1280x720:rate=30 -pix_fmt yuv420p /tmp/vrparity-test.mp4
open examples/video-review/index.html        # choose /tmp/vrparity-test.mp4
# comment, reply, R, F, Download JSON, reload, Load JSON with the downloaded file
uv run --no-project --with pillow python -I examples/video-review/render.py ~/Downloads/vrparity-test-feedback-v1.json /tmp/vrparity-frames --video /tmp/vrparity-test.mp4 --open
```

Local server (D3):

```
mkdir -p /tmp/vrparity-proj && printf 'window.REVIEW = { project: "demo", fps: 30, sources: [{ version: "v1", label: "v1", src: "../vrparity-test.mp4" }] };\n' > /tmp/vrparity-proj/config.js
bun examples/video-review/serve.ts /tmp/vrparity-proj/config.js      # open http://127.0.0.1:4680/
bun examples/video-review/comment.ts /tmp/vrparity-proj/config.js v1 add --in 2.0 --text "note from the agent" --author "agent"
bun examples/video-review/comment.ts /tmp/vrparity-proj/config.js v1 reply '#1' --text "done" --author "agent"
cat /tmp/vrparity-proj/feedback-v1.json
```

Swarm (only after Taras's OK, in a worker of a real swarm):

```
cd <bundle folder> && bash install.sh
# open <dashboard>/pages/<pageId>?path=<url-encoded video path>, comment, Send to swarm
# as the agent of the round: app-action-run { appId: <appId>, action: "api", input: { op: "comment", path: "<video path>", change: { op: "reply", ref: "<comment id>", text: "done in the new cut" } } }
agent-fs cat <video-dir>/.review/<stem>.feedback.json
```

---

## Appendix

- **Follow-up plans**: fullscreen permission on the dashboard Page iframe. A real swarm install check.
- **Derail notes**: `render.py` on `main` stops on a swarm feedback file (no `n`). The swarm Page on `main` drops
  local changes on a save conflict. Both are fixed here. The screenshots in the docs and in `swarm/README.md` show the
  page before threads. `bun run tsc:check` is not the typecheck command: use `bun x tsc --noEmit -p tsconfig.json`.
- **References**:
  - PR #3517, PR #3547
  - Guide: https://docs.agent-swarm.dev/docs/guides/video-review
