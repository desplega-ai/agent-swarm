#!/usr/bin/env bash
#
# taste-gate.test.sh: run taste-gate.sh on small fixture pages and check each exit code.
# Usage: bash taste-gate.test.sh     (needs agent-browser and jq, like the gate)
set -uo pipefail

GATE="$(dirname "$0")/taste-gate.sh"
DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT
page() { printf '<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>%s</style></head><body>%s</body></html>' "$2" "$3" >"$DIR/$1.html"; }

page clean '' '<h1>Weekly report</h1><p>Body text at the default size.</p>'
page tiny '' '<p style="font-size:8px">Tiny text</p>'
page dark-faint ':root{color-scheme:dark}' '<p style="color:#333">Faint text on a dark page</p>'
page dark ':root{color-scheme:dark}' '<p style="color:#fff">White text on the dark canvas</p>'
page before-panel 'section{position:relative;color:#fff;padding:16px}section::before{content:"";position:absolute;inset:0;background:#111;z-index:-1}' '<section><p>White text on a dark panel painted by ::before</p></section>'
page tooltip '' '<p>Hover me</p><div style="opacity:0"><span style="font-size:8px">Help</span></div>'
page late '' '<p id="r">Loading</p><script>setTimeout(()=>{document.getElementById("r").outerHTML="<p style=\"font-size:8px\">Report body</p>"},2500)</script>'
page progress '' '<h1>Report</h1><p>Done.</p><div role="progressbar" aria-valuenow="65" aria-valuemin="0" aria-valuemax="100">65%</div>'
page wide-table '' '<div style="overflow-x:auto"><table><tr><td style="white-space:nowrap">src/tests/workflow-resume-binding.test.ts</td><td style="white-space:nowrap">3f9c2a7e1b4d8f6a0c5e2d9b7a1f3e8c4d6b2a90</td><td>9</td></tr></table></div>'
page fit-table '' '<div style="overflow-x:auto"><table><tr><td>workflow-resume-binding.test.ts</td><td>9</td></tr></table></div>'
page skeleton '' '<div id="s"><div data-slot="skeleton" style="height:16px;width:160px;background:#eee"></div><div data-slot="skeleton" style="height:128px;background:#eee"></div></div><script>setTimeout(()=>{document.getElementById("s").outerHTML="<p style=\"font-size:8px\">Report body</p>"},5000)</script>'
page spinner '' '<span role="status" id="s"><svg aria-hidden="true" width="16" height="16"></svg><span>Loading report…</span></span><script>setTimeout(()=>{document.getElementById("s").outerHTML="<p style=\"font-size:8px\">Report body</p>"},5000)</script>'
page emoji-heading '' '<h2>🚀 Fast runs</h2><p>Body</p>'
page emoji-body '' '<h2>Fast runs</h2><p>Shipped on time 🎉</p>'
page eyebrow '' '<p style="text-transform:uppercase;letter-spacing:.1em;font-size:12px">01 // Overview</p><h2>Overview</h2>'
page h1-eyebrow '' '<p style="text-transform:uppercase;letter-spacing:.1em;font-size:12px">Weekly report · 2026-10-31</p><h1>Error rates</h1><p class="note">Plain note</p><h2>Findings</h2>'
page purple-button '' '<button style="background:#6366f1;color:#fff;padding:12px 24px">Save</button>'
page iris-button ':root{--color-primary:oklch(0.541 0.281 293.009);--color-primary-foreground:oklch(0.985 0 0)}' '<button style="background:var(--color-primary);color:var(--color-primary-foreground);padding:12px 24px">Save</button> <button style="background:#fff;color:var(--color-primary);padding:12px 24px">Cancel</button>'
page iris-indigo ':root{--color-primary:oklch(0.541 0.281 293.009)}' '<button style="background:#6366f1;color:#fff;padding:12px 24px">Save</button>'
page emoji-hidden '' '<button style="padding:12px 24px">Export<span hidden>🚀</span></button>'
page emoji-submit '' '<input type="submit" value="🚀 Publish" style="padding:12px 24px">'
page blue-button '' '<button style="background:#1d4ed8;color:#fff;padding:12px 24px">Save</button><p><a href="#x">A default blue link</a></p>'
page blob-hidden-panel '' '<h1>Report</h1><div style="opacity:0"><div style="width:200px;height:120px;background:#a855f7;filter:blur(48px)"></div></div><p>Body</p>'
page blob '' '<div aria-hidden="true" style="position:absolute;top:0;left:0;width:300px;height:300px;background:#a855f7;filter:blur(64px);z-index:-1"></div><h1>Report</h1><p>Body</p>'
page glow '' '<button style="background:#1d4ed8;color:#fff;padding:12px 24px;box-shadow:0 0 24px rgba(59,130,246,.6)">Save</button>'
page gray-shadow '' '<div style="padding:16px;box-shadow:0 10px 15px -3px rgba(0,0,0,.1)"><p>A card with a plain drop shadow</p></div>'
TILE='<div style="width:40px;height:40px;border-radius:12px;background:rgba(99,102,241,.12)"><svg width="20" height="20"></svg></div>'
page icon-tiles '' "<h1>Features</h1>$TILE$TILE$TILE"
TITLED='<div style="width:40px;height:40px;border-radius:12px;background:#e0e7ff;display:grid;place-items:center"><svg width="20" height="20"><title>Speed</title><circle cx="10" cy="10" r="8" fill="#4f46e5"/></svg></div>'
page icon-tiles-titled '' "<h1>Features</h1>$TITLED$TITLED$TITLED"
SRONLY='<div style="width:40px;height:40px;border-radius:12px;background:#e0e7ff;position:relative"><svg width="20" height="20"><circle cx="10" cy="10" r="8" fill="#4f46e5"/></svg><span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">Speed</span></div>'
page icon-tiles-sr-only '' "<h1>Features</h1>$SRONLY$SRONLY$SRONLY"
HIDDEN='<div class="tile"><svg aria-hidden="true" width="20" height="20"><circle cx="10" cy="10" r="8" fill="#4f46e5"/></svg></div>'
TILECSS='.tile{width:40px;height:40px;border-radius:12px;background:#e0e7ff;display:grid;place-items:center}'
page icon-tiles-aria-hidden "$TILECSS" "<h1>Features</h1>$HIDDEN$HIDDEN$HIDDEN"
SWATCH='<div class="tile"><span style="display:block;width:20px;height:20px;background:#dc2626"></span><svg style="display:none" width="20" height="20"><circle cx="10" cy="10" r="8"/></svg></div>'
page swatch-tiles "$TILECSS" "<h1>Colors</h1>$SWATCH$SWATCH$SWATCH"
page icon-tile-one '' "<h1>Acme</h1>$TILE"
CARDS='<div style="display:grid;gap:16px"><div class="card" style="border:1px solid #ccc;padding:16px"><h3>Fast</h3><p>Runs in seconds.</p></div><div class="card" style="border:1px solid #ccc;padding:16px"><h3>Safe</h3><p>Runs in seconds.</p></div><div class="card" style="border:1px solid #ccc;padding:16px"><h3>Open</h3><p>Runs in seconds.</p></div></div>'
page card-grids '' "<h1>Product</h1>$CARDS<h2>More</h2>$CARDS"
page card-grid-one '' "<h1>Plans</h1>$CARDS"
ROWS='<ul style="list-style:none;padding:0"><li style="border-top:1px solid #ddd;padding:12px 0"><h3>Fast</h3></li><li style="border-top:1px solid #ddd;padding:12px 0"><h3>Safe</h3></li><li style="border-top:1px solid #ddd;padding:12px 0"><h3>Open</h3></li></ul>'
page divider-lists '' "<h1>Product</h1>$ROWS<h2>More</h2>$ROWS"
GLYPH='<span aria-hidden="true" style="font-size:8px">•</span>'
page glyph-first '' "$GLYPH<p>Body</p>"
page glyph-second '' "<div hidden></div>$GLYPH<p>Body</p>"
FILLED="${ROWS//border-top:/background:#fff;border-top:}"
page filled-lists 'body{background:#fff}' "<h1>Product</h1>$FILLED<h2>More</h2>$FILLED"
: >"$DIR/not-a-dir"

FAILED=0
expect() { # <want exit> <name> <fixture> [out-dir] [env...]
  local want=$1 name=$2 url="file://$DIR/$3.html" out=${4:-$DIR/out-$2}; shift 4 2>/dev/null || shift $#
  env WIDTHS=375 "$@" bash "$GATE" "$url" "$out" >"$DIR/$name.log" 2>&1
  local got=$?
  if [[ $got -eq $want ]]; then echo "ok   $name (exit $got)"; else echo "FAIL $name: exit $got, want $want"; sed 's/^/     /' "$DIR/$name.log"; FAILED=1; fi
}
saw() { # <name> <want 1 present, 0 absent> <regex>: a finding line in that run's output
  local got=0; grep -Eq "$3" "$DIR/$1.log" && got=1
  if [[ $got -eq $2 ]]; then echo "ok   $1 ($3: $got)"; else echo "FAIL $1: '$3' present=$got, want $2"; sed 's/^/     /' "$DIR/$1.log"; FAILED=1; fi
}

expect 0 clean clean
expect 1 tiny-text-fails tiny                     # control: the font-size check still fires
expect 1 faint-on-dark-fails dark-faint            # control: contrast still fires on a dark canvas
expect 0 dark-canvas-passes dark                   # white text on color-scheme: dark is readable
expect 0 before-panel-passes before-panel          # a ::before panel is an unknown ground, not white
expect 0 hidden-tooltip-passes tooltip             # opacity 0 on a parent hides the tiny span
expect 1 late-content-is-checked late              # checks run after "Loading" is replaced
expect 0 static-progress-passes progress        # a determinate 65% progressbar is a value, not loading
expect 1 labeled-spinner-is-waited-for spinner    # "Loading report…" in a status is waited out, then checked
expect 1 skeleton-is-waited-for skeleton          # a dashboard skeleton (PageSkeleton, BlockSkeleton) is waited out, then checked
expect 0 wide-table-warns wide-table; saw wide-table-warns 1 '^WARN wide-table'   # a WARN, so exit 0
expect 0 fit-table-quiet fit-table; saw fit-table-quiet 0 'wide-table'           # control: a fitting table is not flagged
expect 1 emoji-heading-fails emoji-heading; saw emoji-heading-fails 1 '^FAIL emoji'
expect 0 emoji-in-prose-passes emoji-body          # control: emoji in running text is copy, not chrome
expect 1 eyebrow-fails eyebrow; saw eyebrow-fails 1 '^FAIL eyebrow'
expect 0 h1-eyebrow-passes h1-eyebrow              # control: one source-and-date label above the h1 is allowed
expect 1 purple-button-fails purple-button; saw purple-button-fails 1 '^FAIL purple-accent'
expect 0 iris-theme-passes iris-button          # violet that is the active theme's primary (Iris preset) is the brand
expect 1 indigo-under-iris-fails iris-indigo; saw indigo-under-iris-fails 1 '^FAIL purple-accent'   # control: hardcoded indigo still fails under Iris
expect 0 hidden-emoji-passes emoji-hidden         # a hidden span is not part of the visible label
expect 1 submit-emoji-fails emoji-submit; saw submit-emoji-fails 1 '^FAIL emoji'   # a native button input shows its value
expect 0 blue-button-passes blue-button            # control: blue-700 and Chrome's default link blue are not violet
expect 1 blur-blob-fails blob; saw blur-blob-fails 1 '^FAIL blur-blob'   # a hidden, covered blob still counts
expect 1 glow-fails glow; saw glow-fails 1 '^FAIL glow'
expect 0 blob-in-hidden-panel-passes blob-hidden-panel   # a blob under an opacity:0 panel is not seen
expect 0 gray-shadow-passes gray-shadow             # control: a gray drop shadow is not a glow
expect 1 icon-tiles-fail icon-tiles; saw icon-tiles-fail 1 '^FAIL icon-tile'
expect 1 titled-icon-tiles-fail icon-tiles-titled; saw titled-icon-tiles-fail 1 '^FAIL icon-tile'   # an SVG <title> is not a visible label
expect 1 sr-only-icon-tiles-fail icon-tiles-sr-only; saw sr-only-icon-tiles-fail 1 '^FAIL icon-tile'   # nor is an sr-only span
expect 1 aria-hidden-icon-tiles-fail icon-tiles-aria-hidden; saw aria-hidden-icon-tiles-fail 1 '^FAIL icon-tile'   # aria-hidden icons still paint
expect 0 swatch-tiles-pass swatch-tiles          # the painted child is a swatch; the SVG beside it is display:none
expect 0 one-icon-tile-passes icon-tile-one         # control: one tile is a logo, not a pattern
expect 1 card-grids-fail card-grids; saw card-grids-fail 1 '^FAIL card-grid'
expect 0 one-card-grid-passes card-grid-one         # control: one grid of items that compare is allowed
expect 0 divider-lists-pass divider-lists          # list rows with only a top divider are not cards
expect 0 filled-lists-pass filled-lists            # nor are rows filled the same white as the page
expect 0 aria-hidden-glyph-first-passes glyph-first     # an aria-hidden 8px glyph is decoration, first in <body>
expect 0 aria-hidden-glyph-second-passes glyph-second   # and after another element
expect 2 bad-ignore-regex tiny "" IGNORE='['       # a broken filter is "could not run", never clean
expect 2 out-is-a-file clean "$DIR/not-a-dir"      # no evidence written is "could not run"
expect 1 endless-loading late "" SETTLE_MS=1000   # still loading at the deadline fails

exit $FAILED
