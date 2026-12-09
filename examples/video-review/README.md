# Video review

A page to leave comments on a video: ranges on a timeline, marks drawn on the picture, a JSON export. A person
reviews, an agent reads the export and makes the next cut. Each comment has an author, a list of replies and a
resolved state, so the person and the agent can answer each other on the comment.

Three ways to run it live here:

| Version | Where the video is | Where the comments go | Folder |
|---|---|---|---|
| Local page | A file on your computer | The browser, then a JSON file that you give to your agent | this folder |
| Local page with the server | Files that a `config.js` names | `feedback-<version>.json` next to the config. An agent writes there too | this folder (`serve.ts`) |
| Swarm app | agent-fs | A feedback file next to the video, and one swarm task for each round | [swarm/](swarm/) |

Guide: https://docs.agent-swarm.dev/docs/guides/video-review

## Local page

Open https://video-edit.agent-swarm.dev, or open `index.html` from a clone. One HTML file: no server, no build, no
dependency. The video and the comments never leave the browser. The public site counts visits with Plausible. A
clone or a `file://` copy makes no request to another origin.

1. Choose a video, or drop a file on the page. The video is read through a blob URL. It stays on your computer.
2. Set the frame rate before you choose the file (default 30, or `?fps=24` in the URL). It sets the length of one
   frame step. The times in the export are correct with any value.
3. Comment:
   - Timeline: drag in the empty area to make a range. Drag a range to move it. Drag its ends to trim it. Right
     click for options. Click the ruler to move the playhead. Cmd+scroll or pinch to zoom.
   - Picture: drag to draw (pen, arrow, box). A click plays or pauses.
   - Text box: it belongs to the selected comment. With no selection, the first letter or the first mark starts a
     new comment at the current frame. Cmd+Enter finishes the comment.
   - Threads: each comment has a list of replies. Select a comment, type in the reply box under its text, Enter
     sends. The x next to your own reply deletes it.
   - Resolve: the Resolve button on a card, in the editor or in the right click menu, or the R key. Resolved
     comments are grey on the timeline and in the list. "Hide N resolved" hides them.
   - Author: "You: reviewer" over the list sets your name for this browser. Set it before you write. Each comment
     and reply keeps the name of its author. A name that is not yours shows in blue.
   - Full screen: the "Full screen" button or F. The picture and its marks fill the screen. F again or Esc leaves
     it.
   - Keys: Space, arrows (frame, with Shift a second), up and down (previous and next comment), I and O (range in
     and out), P A B (tools), C (write), R (resolve), F (full screen), Delete, Esc, + - 0 (zoom), Cmd+Z. The Help
     button lists them.
4. "Download JSON" writes `<file name>-feedback-<version>.json`. "Copy JSON" puts the same text on the clipboard.
   Give it to your agent with the video.
5. "Load JSON" brings a file back into the page, for example the export after your agent added replies to it.
   You can also drop the file on the page. The file merges into the list by comment id: the values of the file
   win, a comment that is only in the browser stays, and replies of both sides stay. Cmd+Z takes the load back.
   An export from before threads has no ids: the page finds its comments by range, text and marks.

The top bar has links to the guide, to the repository on GitHub and to agent-swarm.dev. Its last button changes
between the light theme and the dark theme, and the browser keeps the choice. Without a choice, the page follows
the setting of your system. `?theme=light` or `?theme=dark` in the URL comes before both.

Comments are saved in the browser (`localStorage`) under the file name and the version (`v1`, or `?version=`). A
file with the same name opens the same comments. Give each new cut a new file name or a new `?version=`, so it
starts with an empty list.

### Other ways to open a video

These work from `file://`, for a project that keeps its renders on disk:

```
open "index.html?src=../../out/render.mp4&version=v3&fps=24"
open "index.html?config=../my-project/review/config.js"
```

`config.js` lists the cuts of one project. A `src` is relative to the config file. Sources with the same `version`
share one timeline and one list of comments (the same cut with and without subtitles, for example).

```js
window.REVIEW = {
  project: "launch-film",        // key of the saved comments and name of the export file
  title: "Launch film review",
  fps: 24,
  sources: [                     // newest first: the first one opens
    { version: "v8", label: "v8 (1080p)", src: "../renders/film-v8.mp4" },
  ],
};
```

### Auto-save server

With the server, each change goes to a file, and an agent can write in the review while the page is open. It
needs [Bun](https://bun.sh) and a `config.js` (see above).

```
bun serve.ts ../my-project/review/config.js
```

Open the URL that it prints (`http://127.0.0.1:4680/`). Ctrl+C stops the server.

- The page sends the comments about 1 s after each change. The server writes `feedback-<version>.json` in the
  folder of the config. The file has the format of "Download JSON".
- The line under "Comments" shows the state: saved, saving, or not saved with the cause.
- The server is the only writer of the file. Agents write through it with `comment.ts`. Each write adds 1 to `rev`
  in the file.
- The page sends the `rev` that it read last. When an agent wrote in the meantime, the server refuses the list and
  sends the file back. The page merges by comment id and sends again. A field that the page changed keeps the
  page's value. The other fields take the file's value. Replies from both sides stay.
- The page reads the file every 2 s while it has nothing to send, so comments and replies of an agent show up
  live. A change from the file clears Cmd+Z, so an undo cannot remove an agent's reply.
- A list with no comments never replaces a file that has comments. To clear a version, delete its file.
- The server listens on 127.0.0.1 only. It serves the page, the config, and the videos that the config names. It
  writes no other file. A new cut in the config needs no restart: reload the page.
- `--port <n>` changes the port. The browser keeps the comments for each port apart, so keep one port.
- The page talks to a server only on `127.0.0.1` or `localhost`. The public site and a `file://` copy never do.
  A video that you choose with "Open video" is not in the config, so its comments stay in the browser.

### Comments from agents

```
bun comment.ts <config.js> <version> <command> [flags]
```

| Command | What it does |
| --- | --- |
| `list [--open] [--json]` | The comments with id, number, author, state, `from` and replies. |
| `add --in <time> [--out <time>] --text <text>` | A new comment. |
| `reply <ref> --text <text>` | A reply under a comment. |
| `resolve <ref>`, `reopen <ref>` | Resolve only your own comments. Reply on the others. |
| `move <ref> --in <time> [--out <time>]` | A new range. Without `--out` the length stays. The marks move with it. |
| `carry --from <version>` | Copy the open comments of that version, with their replies, into this version. Once only. |

- `<ref>`: the id (`c7k2p`) or the number (`#3`). Use the id: the numbers change when a comment comes before it.
- `<time>`: `1:23.50`, `83.5` (seconds) or `f2004` (frame). `--text -` reads stdin.
- `--author "agent (session 4)"` (default: `$VIDEO_REVIEW_AUTHOR`, else `agent`). `--port <n>` (default 4680).
- With `serve.ts` up for this config on the port, the change goes through the server, and an open page merges it.
  Without a server, the script writes the file.
- The rule for agents: resolve only your own comments. On a comment of the reviewer, reply with what changed and
  where ("done in v9, check 0:41"). The reviewer resolves it.
- New round: add the new cut to `config.js` with a new `version`, then `carry --from <last version>`. A carried
  comment keeps its id and gets `from: { version, id }`. When the cut moved a moment, `move` each comment to its
  new time.

### Read an export

```
uv run --no-project --with pillow python -I render.py <feedback.json> [out-dir] [--video <path>] [--open]
```

It prints each comment with its time range, id, author, state and replies, and writes one frame for each comment
with the marks drawn on it. `--open` leaves the resolved comments out. It needs `ffmpeg`. An export from a chosen
file holds only the file name, so give the path with `--video`, or keep the export next to the video. It also
reads a feedback file of the swarm app. An agent that reads the marked frames sees what the words do not say.

### A skill for the agent that edits the video

[skill/SKILL.md](skill/SKILL.md) is the agent's side of the loop, as a skill a coding agent can load: what to ask
before a build, how to read a round, the checks before a render, how to present options, and what to say it could
not check.

### Export format

```json
{
  "tool": "video-review", "project": "film-v8", "version": "v1", "video": "film-v8.mp4", "src": "film-v8.mp4",
  "fps": 24, "frames": 1754, "exportedAt": "2026-11-20T16:37:25.478Z", "rev": 12,
  "comments": [
    { "n": 1, "id": "c7k2p", "author": "reviewer",
      "in": "0:21.00", "out": "0:21.00", "inFrame": 504, "outFrame": 504, "startSec": 21, "endSec": 21.042,
      "text": "Tag sits too near the edge.",
      "strokes": [{ "tool": "rect", "color": "#ff3b30", "width": 0.005, "frame": 504, "points": [[0.04, 0.076], [0.278, 0.254]] }],
      "replies": [{ "id": "r1x9", "author": "agent (session 4)", "at": "2026-11-20T17:02:00Z", "text": "Moved in v9, check 0:21." }],
      "resolved": { "by": "reviewer", "at": "2026-11-20T18:00:00Z" },
      "from": { "version": "v7", "id": "c7k2p" } }
  ]
}
```

`inFrame` and `outFrame` are both inside the range. `startSec` is the start of the in frame and `endSec` is the end
of the out frame. A stroke has `tool` (`pen`, `arrow`, `rect`), `color`, `width` (a share of the picture width),
`frame` (where it was drawn) and `points` as shares of the picture: `[0,0]` is top left and `[1,1]` is bottom right.

The fields of threads are optional, so a file from before threads still loads:

- `id` stays the same for the life of the comment. `n` is the place in the list and changes. A comment without
  `id` (an old file) is `n<number>`, for example `n3`: the page, the server and `comment.ts` use the same rule.
- `author`, `replies`, `resolved` and `from` are in the file only when they have a value. `from` is on a comment
  that `carry` copied from another version.
- `rev` is in a file that the server wrote. The server adds 1 on each write. Other writers must not set it.

### Limits

- Chrome, Brave and Edge. Not tested in Safari or Firefox.
- The browser must be able to play the file. MP4 (H.264) and WebM work. ProRes does not.
- The page cannot read the frame rate or the path of a chosen file.
- The export has the strokes as numbers, not as a picture. `render.py` draws them on the frame.
- A new name in "You: ..." does not change the comments that you wrote before.
- Server: when the tab closes less than 1 s after a change, the page sends the change at once. Chrome can drop
  this last request when the export is larger than 64 KB (many pen marks). The next load of the page sends it.
- `comment.ts` without a server writes the file directly, with no lock. Two agents that write the same file at
  the same moment can lose one change. Start the server when several agents work on one round.

## Swarm app

[swarm/](swarm/) installs the same reviewer in your swarm as a Page plus a Swarm App. Videos come from agent-fs,
comments save next to the video, and **Send to swarm** makes one task for each review round. An agent answers on
each comment through the app. See [swarm/README.md](swarm/README.md) for the install steps.

## How the public page deploys

https://video-edit.agent-swarm.dev serves this folder as a static site, in the same way as
[talks/2026-09-21-ai-builders-memory/](../../talks/2026-09-21-ai-builders-memory/README.md). `vercel.json` sets no
framework, no install and no build. The Vercel Git integration deploys a merge to `main`. No GitHub Action deploys it.

| Setting | Value |
| --- | --- |
| Project | `agent-swarm-video-review` (`prj_VIhT8nda7zN1u4kdyFuW0t5UJX7K`), team `desplega-labs` |
| Git repository | `desplega-ai/agent-swarm` |
| Production branch | `main` |
| `rootDirectory` | `examples/video-review` |
| Production domain | `video-edit.agent-swarm.dev` |

`rootDirectory`, the Git link and the domain are project settings, not `vercel.json` properties. Do not rename or
move this folder without a change to `rootDirectory` in the project.
