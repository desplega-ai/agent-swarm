"""Read a review export: print the comments and write one marked frame per comment.

It reads an export of index.html, a feedback-<version>.json of serve.ts, and a feedback file of the swarm Page.

Usage:
  uv run --no-project --with pillow python -I render.py <feedback.json> [out-dir] [--video <path>] [--open]

--open: only the comments that are not resolved.
It prints the id, the author, the state and the replies when the file has them (files from before threads have none).

The frame is the one where the first mark was drawn, or the in frame when the comment has no marks.
The export holds the path of the video. A relative path is tried from the export's folder, then from this folder.
An export from a chosen file (the public page) holds only the file name: give the path with --video, or keep the
export next to the video.
Default out-dir: out/review/<project>/<version>/
Needs ffmpeg on PATH.
"""
import io
import json
import os
import subprocess
import sys

from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
WIDTH = 1280   # width of a marked frame; the height follows the shape of the video

args = sys.argv[1:]
given = None
if "--video" in args:
    i = args.index("--video")
    if i + 1 >= len(args):
        sys.exit("--video needs a path")
    given = args[i + 1]
    del args[i:i + 2]
only_open = "--open" in args
args = [a for a in args if a != "--open"]
if not args:
    sys.exit(__doc__)
sys.argv = [sys.argv[0]] + args

data = json.load(open(sys.argv[1]))
fps = data["fps"]
src = given or data.get("src") or data.get("video") or ""
if src.startswith("file://"):
    from urllib.parse import unquote, urlparse
    src = unquote(urlparse(src).path)
candidates = [src] if os.path.isabs(src) else [os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), src), os.path.join(HERE, src)]
video = next((os.path.normpath(c) for c in candidates if os.path.exists(c)), None)
if not video:
    sys.exit("video not found: %s. Give its path with --video <path>." % src)
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join("out", "review", str(data.get("project", "video")), str(data.get("version", "x")))
out = os.path.normpath(out)
os.makedirs(out, exist_ok=True)


def frame(f):
    # -ss before -i keeps the first frame at or after the time, so aim just before the frame's own time
    t = max(0.0, f / fps - 0.002)
    png = subprocess.run(["ffmpeg", "-v", "error", "-ss", "%.4f" % t, "-i", video, "-frames:v", "1",
                          "-vf", "scale=%d:-2" % WIDTH, "-f", "image2pipe", "-vcodec", "png", "-"],
                         check=True, capture_output=True).stdout
    return Image.open(io.BytesIO(png)).convert("RGB") if png else None   # no picture: the frame is after the end of the video


def mark(d, s, W, H):
    p = [(x * W, y * H) for x, y in s["points"]]
    lw = max(2, round(s["width"] * W))
    for colour, extra in (((0, 0, 0), max(2, round(lw * 0.9))), (s["color"], 0)):
        w = lw + extra
        if s["tool"] == "rect":
            (x0, y0), (x1, y1) = p[0], p[-1]
            d.line([(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0), (x1, y0)], fill=colour, width=w, joint="curve")
        elif s["tool"] == "arrow":
            import math
            (x0, y0), (x1, y1) = p[0], p[-1]
            ang, h = math.atan2(y1 - y0, x1 - x0), max(lw * 4, 14)
            d.line([(x0, y0), (x1, y1)], fill=colour, width=w)
            for side in (-0.45, 0.45):
                d.line([(x1 - h * math.cos(ang + side), y1 - h * math.sin(ang + side)), (x1, y1)], fill=colour, width=w)
        else:
            d.line(p if len(p) > 1 else p * 2, fill=colour, width=w, joint="curve")


def tc(f):
    s = f / fps
    return "%d:%05.2f" % (s // 60, s % 60)


comments = data["comments"]
n_open = sum(1 for c in comments if not c.get("resolved"))
print("%s, %d comments (%d open), exported %s" % (data.get("video", "?"), len(comments), n_open,
                                                  data.get("exportedAt") or data.get("updatedAt") or "?"))
for i, c in enumerate(comments):
    if only_open and c.get("resolved"):
        continue
    n = c.get("n", i + 1)   # a swarm feedback file from before threads has no n
    f = c["strokes"][0]["frame"] if c.get("strokes") else c["inFrame"]
    im = frame(f)
    strokes = c.get("strokes") or []
    name = "%02d_f%04d.jpg" % (n, f)
    if im:
        d = ImageDraw.Draw(im)
        for s in strokes:
            mark(d, s, *im.size)
        im.save(os.path.join(out, name), quality=88)
    else:
        name = "(no frame %d in this video)" % f
    t_in, t_out = c.get("in") or tc(c["inFrame"]), c.get("out") or tc(c["outFrame"])
    span = t_in if c["inFrame"] == c["outFrame"] else "%s to %s" % (t_in, t_out)
    who = [str(c["id"])] if c.get("id") else []
    who += [c["author"]] if c.get("author") else []
    who += ["resolved by %s" % c["resolved"].get("by", "?")] if c.get("resolved") else (["open"] if c.get("id") else [])
    who += ["from %s %s" % (c["from"].get("version"), c["from"].get("id"))] if c.get("from") else []
    print("\n#%d  %s  (frames %d-%d, %d marks)  %s%s" % (n, span, c["inFrame"], c["outFrame"], len(strokes), name,
                                                    "  [" + ", ".join(who) + "]" if who else ""))
    print("    " + (c.get("text") or "(drawing only)").replace("\n", "\n    "))
    for r in c.get("replies") or []:
        print("    > %s (%s UTC): %s" % (r.get("author", "?"), str(r.get("at", ""))[:16].replace("T", " "),
                                        r.get("text", "").replace("\n", "\n      ")))
print("\nframes in " + out)
