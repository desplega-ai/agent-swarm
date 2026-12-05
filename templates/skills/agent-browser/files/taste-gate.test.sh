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
page spinner '' '<span role="status" id="s"><svg aria-hidden="true" width="16" height="16"></svg><span>Loading report…</span></span><script>setTimeout(()=>{document.getElementById("s").outerHTML="<p style=\"font-size:8px\">Report body</p>"},5000)</script>'
: >"$DIR/not-a-dir"

FAILED=0
expect() { # <want exit> <name> <fixture> [out-dir] [env...]
  local want=$1 name=$2 url="file://$DIR/$3.html" out=${4:-$DIR/out-$2}; shift 4 2>/dev/null || shift $#
  env WIDTHS=375 "$@" bash "$GATE" "$url" "$out" >"$DIR/$name.log" 2>&1
  local got=$?
  if [[ $got -eq $want ]]; then echo "ok   $name (exit $got)"; else echo "FAIL $name: exit $got, want $want"; sed 's/^/     /' "$DIR/$name.log"; FAILED=1; fi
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
expect 2 bad-ignore-regex tiny "" IGNORE='['       # a broken filter is "could not run", never clean
expect 2 out-is-a-file clean "$DIR/not-a-dir"      # no evidence written is "could not run"
expect 1 endless-loading late "" SETTLE_MS=1000   # still loading at the deadline fails

exit $FAILED
