---
name: video-review-loop
description: Run review rounds on a video cut with a human reviewer. Use when you edit or render a video for a person and they give feedback on it. Read it before you show a render, when a feedback export from the Video Review page arrives, when you answer on a review comment, and when a comment asks for options.
---

# Review rounds on a video

How a video goes from a first cut to an approved one. We learned this on a 78-second film: 8 versions in one night
and one morning. The reviewer is the person who decides if the cut is good.

## The loop

1. **Align before you build.** Ask the decisions that change the build, in sets of at most four, each with a
   recommendation: the voice, the picture source, the script version, the build order.
2. **Stills first.** Show the text pieces (cards, tags, end card, captions) as stills over real frames before any
   cut exists. A design that is wrong costs seconds on a still and minutes in a render.
3. **One act next.** Build the first 15 to 20 s completely: picture, voice, music, effects, text. Get the style
   approved on this part.
4. **Then the whole film**, act by act. Check each act on a contact sheet before the next one starts.
5. **Comments, options, picks.** The reviewer comments in the review tool. A comment that asks for options gets 2
   or 3 built options as short clips, not a description.
6. **Full size and delivery** only when the reviewer asks.

## Read a round

The reviewer leaves comments on the Video Review page. The README of the tool has the format and each command.

- **With the server (use this when you and the reviewer are on one machine).** Write a `config.js` for the
  project, newest cut first, then run `bun serve.ts <config.js>` and give the reviewer the URL
  (`http://127.0.0.1:4680/`). Each change goes to `feedback-<version>.json` next to the config about 1 s later.
  Read the file when the reviewer says that they are done.
- **Without the server.** The reviewer opens `index.html` or https://video-edit.agent-swarm.dev, clicks
  "Download JSON" and gives you the file. Save it next to the cut, with the version in its name. To show your
  replies, give the file back: the reviewer loads it with "Load JSON".
- Give each new cut a new file name and a new version. Do not overwrite a cut that has comments. With the
  server, copy the open comments to the new version: `bun comment.ts <config.js> <new version> carry --from <last
  version>`. When the cut moved a moment, `move` each carried comment to its new time.
- Draw the marks: `uv run --no-project --with pillow python -I render.py <feedback.json> [out-dir] [--video <path>] [--open]`.
  It prints the comments with their replies and writes one marked frame for each. `--open` leaves the resolved
  comments out. Look at each marked frame before you read the text of its comment: a mark shows what the words do
  not.
- Write in the review only with `comment.ts` (add, reply, resolve, reopen, move, carry), never by an edit of the
  JSON. The server merges these changes into the open page. An edit of the file is lost at the next save of the
  page.
- Set `--author "<agent> (<session>)"`, so the reviewer sees who wrote. Do not put "[DONE]" or "[OPEN]" in the
  text: the author and the resolved state say it.
- Resolve only your own comments (a note on a change that you made, for example). On a comment of the reviewer,
  reply with what changed and where ("New take in v8, check 1:41") and let the reviewer resolve it.
- Answer with a table: the comment numbers, how you read them, the change. Group the comments that have one cause.
  Six comments about slow motion can be one cause and one rule.
- A comment that can mean two things gets a question, not a guess.

## Before you show a render

Run these on the file you show, not on an earlier one:

- Words: transcribe the audio and compare the words with the script. Report each difference.
- Blank frames and still spans: no black frame, and a still span of 0.5 s or more only where the film holds the
  picture on purpose (a menu, a freeze, a card).
- Loudness: about -14 LUFS, true peak not above -1 dB (`ffmpeg -i <file> -af ebur128=peak=true -f null -`).
- The text rules of the reviewer. When the reviewer bans something in the text on screen, make the build stop on
  it. Do not rely on your memory of the rule.
- A contact sheet at 2 frames each second, read by you.
- At a join that the reviewer reported: a strip of the 12 frames around it.

Say what you cannot check. You cannot hear: the tone of the voice, the music and the sound effects are for the
ears of the reviewer. Write that in the message each time.

## How to present

- Start with the result and attach a preview at half size. Give the full size as a link.
- One list of what changed, one list of what you checked, one list of what is open.
- A choice is one question with your recommendation. Show what the reviewer must see before you ask.
- Options: one short clip for each option (5 to 15 s around the moment), one frame of every option side by side,
  and your pick with one reason. Build an option as a setting, so the pick becomes the default with one edit.
- Do not hide a limit. "The end card is 7 s, not 5.5 s, because the three lines need 6 s of speech."

## Versions and files

- Name each full render with its version. Keep the newest and the one before it. Delete older renders, raw renders
  and contact sheets.
- Write one entry in a decision log for each round: the ask, the decisions, the output, what is open.
- Upload and commit only when the reviewer asks.

## Subagents

- One agent at a time on one cut. Two agents that edit the same files break the render of each other.
- A good brief has: the goal in one sentence, the context files, the taste of the reviewer so far as a list, a
  timeline table (line, picture, text and sound), the limits for paid calls, the verification steps, and the shape
  of the report.
- Give the words of the reviewer for each comment. Do not give only your reading of them.
- Judge the result yourself: read the contact sheets and run the checks again before you show anything.
