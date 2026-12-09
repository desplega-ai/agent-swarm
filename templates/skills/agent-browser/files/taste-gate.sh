#!/usr/bin/env bash
#
# taste-gate.sh: render a page at 375, 768, 1280 and 1920 px wide with agent-browser
# and fail while it has a layout or readability fault a reader would hit.
#
# Usage:  bash taste-gate.sh <url> [out-dir]
#         WIDTHS="375 1280" bash taste-gate.sh <url>     # fewer widths while iterating
#         IGNORE='ag-cell' bash taste-gate.sh <url>      # drop findings whose line matches this
#                                                        # extended regex; name it in the handoff
#         PRIME=<dashboard url> bash taste-gate.sh <url>  # open this first so an authed page gets its
#                                                        # session cookie (ui-dev ready-line url)
#
# Checks (FAIL blocks handoff, WARN is listed only):
#   overflow     the page scrolls sideways (FAIL), with the elements that stick out
#   tap-size     at phone width, a link/button/field under 24px with another target
#                within 8px (FAIL); under 44px tall (WARN)
#   font-size    visible text under 11px (FAIL; the design system's smallest label is 11px)
#   contrast     text under 4.5:1 against its solid background, 3:1 for large text (FAIL)
#   broken-image an <img> that failed to load (FAIL)
#   console      uncaught page errors and console.error lines (FAIL)
#   http-status  the page itself answered 4xx/5xx (FAIL)
#   loading      the page still shows a loading state after SETTLE_MS (default 15000) (FAIL)
#   wide-table   at phone width, a table wider than its box, so its columns scroll (WARN)
#   emoji        an emoji in the visible label of a heading, button, tab or nav link (FAIL)
#   eyebrow      a short uppercase, tracked or monospace label right above an h2-h6 (FAIL)
#   purple-accent an indigo/violet/purple fill on a control or button text that is not the
#                theme's primary token (FAIL)
#   blur-blob    a painted shape over 20,000 px² under filter: blur(40px) or more (FAIL)
#   glow         a colored box or text shadow blurred over 4px (FAIL)
#   icon-tile    3+ icons each alone in a tinted rounded square (FAIL)
#   card-grid    2+ grids of 3+ identical cards with headings (FAIL)
#
# Output: one line per finding on stdout, <out-dir>/findings.json and one screenshot per
# width in <out-dir>. Exit 0 = clean, 1 = FAIL findings, 2 = the gate could not run.
#
# The checks are a small port of the browser checks in taste-skill's consistency.mjs:
# Copyright (c) 2026 Leonxlnx, MIT License (github.com/Leonxlnx/taste-skill).
set -uo pipefail

URL="${1:-}"
OUT="${2:-./taste-gate}"
WIDTHS="${WIDTHS:-375 768 1280 1920}"
SESSION="taste-gate-$$"
[[ -n "$URL" ]] || { echo "usage: taste-gate.sh <url> [out-dir]" >&2; exit 2; }
command -v agent-browser >/dev/null || { echo "taste-gate: agent-browser is not installed (slim image?)" >&2; exit 2; }
command -v jq >/dev/null || { echo "taste-gate: jq is not installed" >&2; exit 2; }
mkdir -p "$OUT" && [[ -w "$OUT" ]] || { echo "taste-gate: cannot write to $OUT" >&2; exit 2; }
ab() { agent-browser --session "$SESSION" "$@"; }
trap 'ab close >/dev/null 2>&1' EXIT

declare -A HEIGHT=([375]=812 [768]=1024 [1280]=800 [1920]=1080)

read -r -d '' CHECKS <<'JS'
(() => {
  const W = innerWidth, H = innerHeight, out = [];
  const cs = (e) => getComputedStyle(e);
  const sel = (e) => {
    const parts = [];
    for (let n = e; n && n.nodeType === 1 && parts.length < 3; n = n.parentElement) {
      if (n.id) { parts.unshift('#' + n.id); break; }
      parts.unshift(n.tagName.toLowerCase() + [...n.classList].slice(0, 2).map((c) => '.' + c).join(''));
    }
    return parts.join(' > ');
  };
  const add = (check, sev, e, detail) => out.push({ check, sev, sel: e ? sel(e) : '', detail });
  // `aria` false asks only whether it paints: an aria-hidden or inert element is still on screen.
  const shown = (e, aria = true) => {
    if (e.closest(aria ? '[hidden], [aria-hidden="true"], [inert], dialog:not([open])' : '[hidden], dialog:not([open])')) return false;
    const s = cs(e), r = e.getBoundingClientRect();
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    for (let p = e; p; p = p.parentElement) if (+cs(p).opacity === 0) return false; // a closed tooltip hides through its parent
    if (r.width <= 1 || r.height <= 1) return false; // sr-only text and empty boxes
    if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return false; // parked off-canvas (a closed drawer)
    if (/^rect\(0/.test(s.clip) || s.clipPath === 'inset(50%)') return false;
    // scrolled out of a scroll box (a capped table wrap): not on screen where its rect says
    for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
      const ps = cs(p);
      if (ps.overflowX === 'visible' && ps.overflowY === 'visible') continue;
      const q = p.getBoundingClientRect();
      if (r.bottom <= q.top || r.top >= q.bottom || r.right <= q.left || r.left >= q.right) return false;
    }
    // covered by an overlay (a full-screen app over the dashboard): only testable on the first screen
    const x0 = Math.max(r.left, 0), x1 = Math.min(r.right, W), y0 = Math.max(r.top, 0), y1 = Math.min(r.bottom, H);
    if (x1 > x0 && y1 > y0) {
      const hit = document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2);
      if (hit && hit !== e && !e.contains(hit) && !hit.contains(e)) return false;
    }
    return true;
  };
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  // Any CSS color (oklch, color-mix, named) to sRGB through a 1px canvas.
  const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (c) => { cv.clearRect(0, 0, 1, 1); cv.fillStyle = '#000'; cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); const d = cv.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const blend = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3]));
  // What shows through a transparent page: the canvas, dark under `color-scheme: dark`.
  const probe = document.documentElement.appendChild(document.createElement('div'));
  probe.style.background = 'Canvas';
  const canvasRgb = rgba(cs(probe).backgroundColor).slice(0, 3);
  probe.remove();
  const painted = (s) => s.backgroundImage !== 'none' || rgba(s.backgroundColor)[3] > 0;
  // The solid colour behind an element, or null when a picture, gradient or painted
  // ::before/::after is behind it (its box is unknown, so the colour is too).
  const ground = (e) => {
    const layers = [];
    for (let n = e; n; n = n.parentElement) {
      const s = cs(n);
      if (s.backgroundImage !== 'none') return null;
      for (const ps of ['::before', '::after']) { const p = getComputedStyle(n, ps); if (p.content !== 'none' && painted(p)) return null; }
      const c = rgba(s.backgroundColor);
      if (c[3] > 0) { layers.push(c); if (c[3] >= 1) break; }
    }
    let base = canvasRgb;
    for (const c of layers.reverse()) base = blend(c, base);
    return base;
  };

  // an error page renders clean too
  const status = performance.getEntriesByType('navigation')[0]?.responseStatus || 0;
  if (status >= 400) add('http-status', 'FAIL', null, `the page answered HTTP ${status}`);

  // overflow
  const over = document.documentElement.scrollWidth - W;
  if (over > 1) {
    const culprits = [];
    for (const e of document.body.querySelectorAll('*')) {
      const r = e.getBoundingClientRect();
      if (r.right <= W + 1 || !shown(e)) continue;
      let clipped = false;
      for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (cs(p).overflowX !== 'visible') { clipped = true; break; }
      if (!clipped && !culprits.some((c) => c.contains(e))) culprits.push(e);
      if (culprits.length >= 5) break;
    }
    add('overflow', 'FAIL', null, `page scrolls sideways by ${over}px; sticks out: ${culprits.map((c) => sel(c) + ' (right ' + Math.round(c.getBoundingClientRect().right) + 'px)').join(', ') || 'unknown'}`);
  }

  const els = [...document.body.querySelectorAll('*')].filter((e) => shown(e)); // not .filter(shown): the index would land in `aria`

  // tap-size, phone widths only
  if (W <= 600) {
    const TAP = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="link"], [role="checkbox"], [role="switch"]';
    const taps = els.filter((e) => e.matches(TAP) && !e.disabled && cs(e).pointerEvents !== 'none').map((e) => ({ e, r: e.getBoundingClientRect() }));
    const seen = new Set();
    for (const { e, r } of taps) {
      if (e.tagName === 'A' && cs(e).display === 'inline') {
        const rest = (e.parentElement?.textContent || '').replace(e.textContent || '', '').trim();
        if (rest.length > 15) continue; // a link inside a sentence
      }
      if (r.height >= 44 && r.width >= 24) continue;
      let near = Infinity, next = null;
      if (r.height < 24 || r.width < 24) for (const o of taps) {
        if (o.e === e || o.e.contains(e) || e.contains(o.e)) continue;
        const d = Math.hypot(Math.max(0, o.r.left - r.right, r.left - o.r.right), Math.max(0, o.r.top - r.bottom, r.top - o.r.bottom));
        if (d < near) { near = d; next = o.e; }
      }
      const sev = near < 8 ? 'FAIL' : 'WARN', key = sev + sel(e);
      if (seen.has(key)) continue;
      seen.add(key);
      add('tap-size', sev, e, `${Math.round(r.width)}x${Math.round(r.height)}px target` + (sev === 'FAIL' ? `, ${Math.round(near)}px from ${sel(next)}` : ', under 44px tall'));
    }
  }

  // wide-table, phone widths only: a table that scrolls inside its box hides columns off-screen
  if (W <= 600) for (const t of els) {
    if (t.tagName !== 'TABLE' || !t.parentElement) continue;
    const tw = Math.round(t.getBoundingClientRect().width), bw = t.parentElement.clientWidth;
    if (tw > bw + 1) add('wide-table', 'WARN', t, `${tw}px table in a ${bw}px box scrolls sideways; keep the label and main number, move or hide the rest`);
  }

  // font-size and contrast, on elements that hold text themselves
  // One finding per selector and check (a table of 50 faint cells is one fault), with a count of the rest.
  const told = new Map();
  const once = (k, report) => { if (told.has(k)) { told.get(k).more = (told.get(k).more || 0) + 1; return; } report(); told.set(k, out[out.length - 1]); };
  for (const e of els) {
    if (!ownText(e) || e.closest('svg, canvas, video, [disabled]')) continue;
    const s = cs(e), fs = parseFloat(s.fontSize), key = sel(e);
    if (fs < 11) once('f' + key, () => add('font-size', 'FAIL', e, `${fs}px text: "${e.textContent.trim().slice(0, 40)}"`));
    const bg = ground(e);
    if (!bg) continue;
    const fg = rgba(s.color);
    const a = lum(blend(fg, bg)), b = lum(bg), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const large = fs >= 24 || (fs >= 18.66 && +s.fontWeight >= 700), min = large ? 3 : 4.5;
    if (ratio < min) once('c' + key, () => add('contrast', 'FAIL', e, `${ratio.toFixed(2)}:1, needs ${min}:1: "${e.textContent.trim().slice(0, 40)}"`));
  }

  // emoji: none in headings or controls; an icon set carries meaning, an emoji only decorates
  const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F/u;
  const BUTTON_INPUT = 'input[type="submit"], input[type="button"], input[type="reset"]';
  const CHROME = `h1, h2, h3, h4, h5, h6, button, summary, nav a, [role="button"], [role="tab"], [role="menuitem"], ${BUTTON_INPUT}`;
  // The label a reader sees: a button input's value, else the text of the visible text nodes
  // (a hidden, display:none, transparent or sr-only child is not on screen).
  const label = (e) => {
    if (e.matches(BUTTON_INPUT)) return e.value;
    let t = '';
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const p = n.parentElement, r = p.getBoundingClientRect();
      if (p.closest('[hidden]') || !p.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || r.width <= 1 || r.height <= 1) continue;
      t += n.textContent;
    }
    return t.trim();
  };
  for (const e of els) {
    if (!e.matches(CHROME)) continue;
    const t = label(e);
    if (EMOJI.test(t)) once('e' + sel(e), () => add('emoji', 'FAIL', e, `emoji in a ${e.tagName.toLowerCase()}: "${t.slice(0, 40)}"`));
  }

  // eyebrow: a short uppercase, tracked or monospace label right above a section heading.
  // An h1 may keep one `.swarm-eyebrow` with the page's source and date.
  // shortcut: reads only the heading's previous sibling, widen it if wrapped eyebrows slip through
  for (const h of els) {
    if (!/^H[2-6]$/.test(h.tagName)) continue;
    const p = h.previousElementSibling, t = p?.textContent.trim() || '';
    if (!p || p.children.length || !t || t.length > 60 || !els.includes(p)) continue;
    const s = cs(p), caps = s.textTransform === 'uppercase' || (t === t.toUpperCase() && /\p{Lu}{2}/u.test(t));
    if (caps && (parseFloat(s.letterSpacing) / parseFloat(s.fontSize) >= 0.04 || /mono/i.test(s.fontFamily))) {
      add('eyebrow', 'FAIL', p, `label "${t.slice(0, 40)}" above "${h.textContent.trim().slice(0, 40)}"; the heading says it alone`);
    }
  }

  // purple: an indigo, violet or purple fill or label on a control, the template default accent
  const hue = ([r, g, b]) => {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 510;
    if (!d) return { h: 0, s: 0, l };
    const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { h: (h * 60 + 360) % 360, s: d / 255 / (1 - Math.abs(2 * l - 1)), l };
  };
  const violet = (c) => { const { h, s, l } = hue(c); return c[3] >= 0.5 && h >= 235 && h <= 300 && s >= 0.3 && l > 0.15 && l < 0.85; };
  // The active theme's primary at an element: a theme that picks violet (the Iris preset) passes.
  const PRIMARY = ['--color-primary', '--primary', '--swarm-primary'];
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= (i < 3 ? 3 : 0.05));
  const themed = (s, c) => PRIMARY.some((v) => { const t = s.getPropertyValue(v).trim(); return t && near(c, rgba(t)); });
  // shortcut: checks control fills and button text only, not link text (Chrome's default link blue is hue 240) or gradients
  for (const e of els) {
    if (!e.matches(`button, [role="button"], [role="tab"], a[href], ${BUTTON_INPUT}`)) continue;
    const s = cs(e), bg = rgba(s.backgroundColor), fg = rgba(s.color);
    const what = violet(bg) && !themed(s, bg) ? `fill ${s.backgroundColor}` : e.tagName !== 'A' && violet(fg) && !themed(s, fg) ? `text ${s.color}` : '';
    if (what) once('p' + sel(e), () => add('purple-accent', 'FAIL', e, `${what} on "${label(e).slice(0, 40)}"; use the theme's primary token`));
  }

  // blur-blob: a big blurred color shape behind the content. Blobs are aria-hidden and covered,
  // so this reads every painted element, not only the shown ones; one under an opacity:0 ancestor is not seen.
  const seeThrough = (e) => { for (let p = e; p; p = p.parentElement) if (+cs(p).opacity === 0) return true; return false; };
  for (const e of document.body.querySelectorAll('*')) {
    const s = cs(e), px = +(/blur\(([\d.]+)px\)/.exec(s.filter)?.[1] || 0);
    if (px < 40 || s.display === 'none' || s.visibility === 'hidden' || !painted(s) || seeThrough(e)) continue;
    const r = e.getBoundingClientRect();
    if (r.width * r.height >= 20000) add('blur-blob', 'FAIL', e, `blur(${px}px) on a ${Math.round(r.width)}x${Math.round(r.height)}px shape; use a plain background or a real picture`);
  }

  // glow: a colored shadow (box or text) blurred over 4px. A gray drop shadow is fine.
  const saturated = (c) => { const { s, l } = hue(c); return c[3] >= 0.15 && s >= 0.4 && l > 0.15 && l < 0.85; };
  for (const e of els) {
    for (const prop of ['boxShadow', 'textShadow']) {
      for (const [, c, b] of cs(e)[prop].matchAll(/(\w+\([^)]*\)|#\w+|[a-z]+) -?[\d.]+px -?[\d.]+px ([\d.]+)px/g)) {
        if (+b > 4 && saturated(rgba(c))) { once('g' + sel(e), () => add('glow', 'FAIL', e, `${prop === 'boxShadow' ? 'box' : 'text'}-shadow ${c} blurred ${b}px; use a solid fill or a gray shadow`)); break; }
      }
    }
  }

  // icon-tile: three or more icons each alone in a tinted rounded square (the AI feature-card icon).
  // One tile (a logo) passes. A circle is an avatar, not a tile. Everything here is what paints, ARIA aside:
  // an SVG <title> or an sr-only label does not make the tile a labelled control, an aria-hidden icon
  // still shows, and the one painted child must be (or hold) a painted icon, not a hidden sibling's.
  const onScreen = new Set(els), paints = (e) => shown(e, false), ICON = 'svg, img, i';
  const tiles = [...document.body.querySelectorAll('*')].filter((e) => {
    const r = e.getBoundingClientRect(), s = cs(e), rad = parseFloat(s.borderTopLeftRadius);
    if (r.width < 24 || r.width > 72 || Math.abs(r.width - r.height) > 4 || rad < 6 || rad >= r.width / 2 - 1) return false;
    if (!paints(e) || label(e)) return false;
    const kids = [...e.children].filter(paints);
    if (kids.length !== 1 || !(kids[0].matches(ICON) || [...kids[0].querySelectorAll(ICON)].some(paints))) return false;
    const bg = rgba(s.backgroundColor), { s: sat, l } = hue(bg);
    return bg[3] > 0 && sat >= 0.25 && (bg[3] < 0.4 || l > 0.8); // a see-through tint or an opaque pastel
  });
  if (tiles.length >= 3) add('icon-tile', 'FAIL', tiles[0], `${tiles.length} icons in tinted rounded squares; drop the squares, or show a screenshot or a number instead`);

  // card-grid: two or more rows of identical cards (same tag and classes, same size, each an enclosed box
  // with a heading). One grid where the items really compare passes. A list row with only a divider
  // line, or a fill the same as what is behind it, is not a card.
  const SIDES = ['Top', 'Right', 'Bottom', 'Left'];
  const card = (k) => {
    const s = cs(k);
    if (s.boxShadow !== 'none' || SIDES.every((d) => parseFloat(s[`border${d}Width`]) > 0)) return true;
    if (s.backgroundImage !== 'none') return true;
    const c = rgba(s.backgroundColor), g = c[3] > 0 && ground(k.parentElement);
    return c[3] > 0 && (!g || !near(blend(c, g), g));
  };
  const grids = els.filter((p) => {
    const kids = [...p.children].filter((k) => onScreen.has(k));
    if (kids.length < 3) return false;
    const k0 = kids[0], r0 = k0.getBoundingClientRect();
    return kids.every((k) => {
      const r = k.getBoundingClientRect();
      return k.tagName === k0.tagName && k.className === k0.className && Math.abs(r.width - r0.width) <= 2 && Math.abs(r.height - r0.height) <= 2 && card(k) && k.querySelector('h2, h3, h4, h5, h6');
    });
  });
  if (grids.length >= 2) add('card-grid', 'FAIL', grids[1], `${grids.length} grids of identical cards; keep one where the items compare, turn the rest into a list or a lead item`);

  // broken images
  for (const img of document.images) if (img.getAttribute('src') && img.complete && img.naturalWidth === 0) add('broken-image', 'FAIL', img, img.currentSrc || img.getAttribute('src'));

  return out.map((f) => (f.more ? { ...f, detail: `${f.detail} (+${f.more} more like it)` } : f));
})()
JS

# A signature of the page plus "busy" while a loading state shows: an aria-busy region, an
# indeterminate progressbar, a dashboard skeleton (data-slot="skeleton"), a status that starts with "Loading", or a visible element that reads
# "Loading" or "Loading <something>…". A determinate progressbar (aria-valuenow) is a value, not a
# loading state: it only joins the signature, so the page settles once it stops moving.
read -r -d '' SETTLE <<'JS'
(() => {
  const vis = (e) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const busy = [...document.querySelectorAll('[aria-busy="true"], [role="progressbar"]:not([aria-valuenow]), progress:indeterminate, [data-slot="skeleton"]')].some(vis)
    || [...document.querySelectorAll('[role="status"]')].some((e) => /^\s*loading\b/i.test(e.getAttribute('aria-label') || e.textContent) && vis(e))
    || [...document.body.querySelectorAll('*')].some((e) => !e.children.length && /^\s*loading(\b.{0,40}(\.{3}|…))?\s*$/is.test(e.textContent) && vis(e));
  const values = [...document.querySelectorAll('[aria-valuenow], progress[value]')].map((e) => e.getAttribute('aria-valuenow') ?? e.value).join();
  return (busy ? 'busy ' : '') + document.body.innerText.length + ':' + document.getElementsByTagName('*').length + ':' + values;
})()
JS
SETTLE_MS="${SETTLE_MS:-15000}"

# Wait until the page shows no loading state and its DOM holds still for ~0.6 s.
# Prints the last signature; it starts with "busy" when the page never finished loading.
settle() {
  local prev="" sig="" same=0 end=$((SECONDS + SETTLE_MS / 1000))
  while ((SECONDS < end)); do
    sig=$(printf '%s' "$SETTLE" | ab --json eval --stdin | jq -r '.data.result // .result // ""' 2>/dev/null)
    if [[ -n "$sig" && "$sig" != busy* && "$sig" == "$prev" ]]; then ((++same >= 2)) && break; else same=0; fi
    prev="$sig"
    ab wait 300 >/dev/null
  done
  printf '%s' "$sig"
}

if [[ -n "${PRIME:-}" ]]; then
  ab open "$PRIME" >/dev/null || { echo "taste-gate: could not open PRIME $PRIME" >&2; exit 2; }
  ab wait 3000 >/dev/null # shortcut: fixed wait for the page-session cookie, poll for it if 3 s proves short
fi

ALL="[]"
for W in $WIDTHS; do
  H="${HEIGHT[$W]:-900}"
  ab set viewport "$W" "$H" >/dev/null || { echo "taste-gate: set viewport failed" >&2; exit 2; }
  ab errors --clear >/dev/null 2>&1; ab console --clear >/dev/null 2>&1
  ab open "$URL" >/dev/null || { echo "taste-gate: could not open $URL" >&2; exit 2; }
  ab wait --load load >/dev/null 2>&1
  SIG=$(settle) # late layout: fonts, client-rendered sections, data that loads after the first paint
  RES=$(printf '%s' "$CHECKS" | ab --json eval --stdin) || { echo "taste-gate: eval failed at ${W}px" >&2; exit 2; }
  FOUND=$(jq -c --argjson w "$W" '(.data.result // .result // []) | map(. + {width: $w})' <<<"$RES") || { echo "taste-gate: unreadable eval output at ${W}px" >&2; exit 2; }
  ERRS=$(ab --json errors 2>/dev/null | jq -c --argjson w "$W" '[(.data.errors // [])[] | {check: "console", sev: "FAIL", sel: "", detail: ((.text // .message // tostring) | split("\n")[0] | .[0:200]), width: $w}]' 2>/dev/null || echo '[]')
  LOGS=$(ab --json console 2>/dev/null | jq -c --argjson w "$W" '[(.data.messages // [])[] | select(.type == "error") | {check: "console", sev: "FAIL", sel: "", detail: ((.text // tostring) | .[0:200]), width: $w}]' 2>/dev/null || echo '[]')
  [[ "$SIG" == busy* ]] && FOUND=$(jq -c --argjson w "$W" --arg s "$((SETTLE_MS / 1000))" '. + [{check: "loading", sev: "FAIL", sel: "", detail: "still shows a loading state after \($s)s; the checks above ran on the placeholder", width: $w}]' <<<"$FOUND")
  ALL=$(jq -c -n --argjson a "$ALL" --argjson b "$FOUND" --argjson c "$ERRS" --argjson d "$LOGS" '$a + $b + $c + $d') || { echo "taste-gate: could not merge findings at ${W}px" >&2; exit 2; }
  rm -f "$OUT/w$W.png"
  ab screenshot --full "$OUT/w$W.png" >/dev/null 2>&1 || ab screenshot "$OUT/w$W.png" >/dev/null 2>&1
  [[ -s "$OUT/w$W.png" ]] || { echo "taste-gate: could not write $OUT/w$W.png" >&2; exit 2; }
done

if [[ -n "${IGNORE:-}" ]]; then
  ALL=$(jq -c --arg re "$IGNORE" '[.[] | select("\(.check) \(.sel) \(.detail)" | test($re) | not)]' <<<"$ALL") || { echo "taste-gate: IGNORE is not a valid regex: $IGNORE" >&2; exit 2; }
fi
jq . <<<"$ALL" >"$OUT/findings.json" || { echo "taste-gate: could not write $OUT/findings.json" >&2; exit 2; }
# One line per fault, with every width it shows at.
jq -r 'group_by([.sev, .check, .sel, .detail])[] | "\(.[0].sev) \(.[0].check) at \(map(.width | tostring + "px") | join(",")): \(.[0].sel) \(.[0].detail)"' <<<"$ALL"
FAILS=$(jq '[.[] | select(.sev == "FAIL")] | length' <<<"$ALL")
echo "taste-gate: $FAILS FAIL, $(jq length <<<"$ALL") findings at widths $WIDTHS; details in $OUT/findings.json"
[[ "$FAILS" -eq 0 ]]
