/** Browser-safe citation presentation shared by Slack and the dashboard. */
export interface TaskCitation {
  index: number;
  kind: "task" | "memory" | "github" | "slack" | "agent-fs" | "page" | "script-run" | "url";
  ref: string;
  label?: string | null;
  quote?: string | null;
  resolvedUrl: string | null;
  verified: "true" | "false" | "unchecked";
  /** Backs the whole answer rather than one claim; may stay unreferenced in the text. */
  general?: boolean;
  /** The claim this citation proves; a citation with `verifies` is a verification. */
  verifies?: string | null;
}

const CITATION_MARKER = /\[citation:(\d+)\]/g;

// Inline code, which Slack and Markdown show verbatim and never link, and the
// escapes before it, which keep a backslashed backtick from opening a span (as
// in the Slack LINKIFY_PATTERN).
const INLINE_CODE_PATTERN = new RegExp(
  [
    String.raw`\\[\s\S]`,
    String.raw`(?<!\`)(\`+)(?!\`)(?:(?!\r?\n[ \t]*\r?\n)[\s\S])*?(?<!\`)\1(?!\`)`,
  ].join("|"),
  "g",
);
// A CommonMark fence opener: up to 3 spaces, then 3+ backticks (no backtick in
// the info string, so a one-line ```code``` stays an inline span) or 3+ tildes.
const FENCE_OPEN = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;

/**
 * `text` with each code segment (fenced block or inline span) passed through
 * `replace`. Fences are scanned by line, so a quoted ``` inside a block never
 * closes it: only a line of the opening char, at least as long, closes it.
 */
export function replaceCode(text: string, replace: (code: string) => string): string {
  const inline = (prose: string) =>
    prose.replace(INLINE_CODE_PATTERN, (match) =>
      match.startsWith("\\") ? match : replace(match),
    );
  let out = "";
  let prose = "";
  let block = "";
  let close: RegExp | null = null;
  for (const line of text.split(/(?<=\n)/)) {
    const body = line.replace(/\r?\n$/, "");
    if (close) {
      if (!close.test(body)) {
        block += line;
        continue;
      }
      out += replace(block + body) + line.slice(body.length);
      block = "";
      close = null;
      continue;
    }
    const open = FENCE_OPEN.exec(body);
    if (!open) {
      prose += line;
      continue;
    }
    const fence = (open[1] ?? open[2]) as string;
    out += inline(prose);
    prose = "";
    block = line;
    close = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
  }
  // An unclosed fence runs to the end of the text.
  return out + inline(prose) + (block ? replace(block) : "");
}
// A marker inside code, set aside while the markers outside code render.
const CODE_MARKER = "\uE000citation:";

/**
 * `text` with each marker inside code set aside as `CODE_MARKER`: code is shown
 * verbatim and never links, so a marker there draws no check and stays as written.
 */
function setAsideCodeMarkers(text: string): string {
  return replaceCode(text, (code) => code.replaceAll("[citation:", CODE_MARKER));
}

/**
 * The claim a citation verifies, whitespace-collapsed, or null. A blank
 * `verifies` is absent: it proves nothing.
 */
export function citationVerifies(citation: Pick<TaskCitation, "verifies">): string | null {
  return citation.verifies?.replace(/\s+/g, " ").trim() || null;
}

/** Indices referenced by `[citation:N]` markers in `text` outside code. */
export function citedIndices(text: string): Set<number> {
  return new Set(
    [...setAsideCodeMarkers(text).matchAll(CITATION_MARKER)].map((match) => Number(match[1])),
  );
}

export function citationHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

const EXPECTED_REF: Record<TaskCitation["kind"], string> = {
  task: "a task UUID",
  memory: "a memory UUID",
  github: "owner/repo#N, owner/repo@<sha>, or a github.com pull, issues, or commit URL",
  slack: "a Slack permalink or channel/ts",
  "agent-fs": "an agent-fs file path",
  page: "a page id",
  "script-run": "a script run id",
  url: "an http(s) URL",
};

/**
 * Why a citation is dropped from rendered output, or null when it renders.
 * The dashboard shows this reason next to dropped citations.
 */
export function citationDropReason(citation: TaskCitation): string | null {
  // A blank ref points at nothing, so it can back no claim, Slack's included.
  if (!citation.ref.trim()) return `ref is blank; expected ${EXPECTED_REF[citation.kind]}`;
  if (citation.verified === "false") {
    return citation.kind === "memory" && citation.quote
      ? "memory not found, or the quote does not appear in it"
      : `${citation.kind} "${citation.ref}" was not found`;
  }
  if (citation.resolvedUrl === null) {
    if (["memory", "script-run", "slack"].includes(citation.kind)) return null;
    // A web link under a typed kind: name the fix, so the retry is not a guessed identifier.
    const hint =
      citation.kind !== "url" && citationHttpUrl(citation.ref)
        ? '; to cite a web link as written, use kind "url"'
        : "";
    return `ref does not resolve to a link; expected ${EXPECTED_REF[citation.kind]}${hint}`;
  }
  return citationHttpUrl(citation.resolvedUrl) === null ? "resolved URL is not http(s)" : null;
}

function isRenderableCitation(citation: TaskCitation): boolean {
  return citationDropReason(citation) === null;
}

export interface TaskCitationIssues {
  /** `[citation:N]` markers with no citation entry. */
  missingEntries: number[];
  /** Citations dropped from rendered output. */
  invalid: { index: number; reason: string }[];
  /** Renderable, non-general citations that no marker references. */
  unreferenced: number[];
}

export function taskCitationIssues(
  text: string,
  citations: readonly TaskCitation[],
): TaskCitationIssues {
  const used = citedIndices(text);
  const invalid = citations.flatMap((entry) => {
    const reason = citationDropReason(entry);
    return reason ? [{ index: entry.index, reason }] : [];
  });
  return {
    missingEntries: [...used].filter((index) => !citations.some((entry) => entry.index === index)),
    invalid,
    unreferenced: citations
      .filter(
        (entry) =>
          !entry.general &&
          !citationVerifies(entry) &&
          !used.has(entry.index) &&
          !invalid.some((problem) => problem.index === entry.index),
      )
      .map((entry) => entry.index),
  };
}

export function stripInvalidTaskCitations(
  text: string,
  citations: readonly TaskCitation[],
): string {
  const valid = citations.filter(isRenderableCitation);
  return stripCitationMarkers(setAsideCodeMarkers(text), (index) =>
    valid.some((entry) => entry.index === index),
  ).replaceAll(CODE_MARKER, "[citation:");
}

/**
 * Removes the markers `keep` rejects. `keep` sees every marker once, in textual
 * order, so it may keep state (the first marker of a claim, say).
 */
function stripCitationMarkers(text: string, keep: (index: number) => boolean): string {
  // Remove runs of dropped markers together, cleaning only the adjacent whitespace.
  // Preserve line breaks, indentation elsewhere, and spacing around kept citations.
  return text.replace(
    /[ \t]*\[citation:\d+\](?:[ \t]*\[citation:\d+\])*[ \t]*/g,
    (run, offset: number) => {
      const rendered = run.replace(/\[citation:(\d+)\]/g, (match: string, index: string) =>
        keep(Number(index)) ? match : "",
      );
      if (rendered === run) return run;
      const cleaned = rendered.replace(/[ \t]+/g, " ");
      const before = text[offset - 1];
      const after = text[offset + run.length];
      return cleaned
        .replace(/^[ \t]+/, before && before !== "\n" ? " " : "")
        .replace(/[ \t]+$/, after && !/[\n.,;:!?)}\]…]/.test(after) ? " " : "");
    },
  );
}

function citationUrl(citation: TaskCitation | undefined): string | null {
  return citation?.resolvedUrl ? citationHttpUrl(citation.resolvedUrl) : null;
}

/** `text` linked to `url` (plain without one); `text` is already escaped. */
export function citationLink(
  url: string | null,
  text: string,
  format: "slack" | "markdown",
): string {
  if (!url) return text;
  // encodeURIComponent leaves `(` and `)` as they are, and a Markdown destination ends
  // at the first unbalanced `)`, so Markdown gets them as %28/%29. mrkdwn keeps them.
  const destination = url.replace(
    format === "slack" ? /[<>|\\]/g : /[<>|()\\]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return format === "slack" ? `<${destination}|${text}>` : `[${text}](${destination})`;
}

function citationMarker(
  index: number,
  valid: readonly TaskCitation[],
  format: "slack" | "markdown",
): string {
  const citation = valid.find((entry) => entry.index === index);
  if (!citation) return "";
  return citationLink(citationUrl(citation), `[${index}]`, format);
}

function slackEscape(label: string): string {
  return label.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The http(s) links of the citations that render, in index order. */
export function taskCitationUrls(citations: readonly TaskCitation[]): string[] {
  return citations
    .filter(isRenderableCitation)
    .sort((a, b) => a.index - b.index)
    .flatMap((citation) => {
      const url = citationUrl(citation);
      return url ? [url] : [];
    });
}

export interface TaskCitationSourceGroup {
  heading: "Sources" | "General sources";
  /** One rendered `[N] label` entry per citation, in index order. */
  items: string[];
}

/**
 * Renderable citations grouped for display. Citations referenced in
 * `referenceText` go under "Sources"; the rest (general, or never referenced)
 * go under "General sources" so they never read as inline-cited.
 */
export function taskCitationSourceGroups(
  referenceText: string,
  citations: readonly TaskCitation[],
  format: "slack" | "markdown" = "slack",
  /** Show a verification as `✓ <claim>`; off, it shows its label like any source. */
  showVerifies = true,
): TaskCitationSourceGroup[] {
  const valid = citations.filter(isRenderableCitation);
  const verifications = showVerifies ? taskVerifications(valid) : [];
  const used = citedIndices(referenceText);
  return taskCitationSourceCitations(referenceText, citations)
    .map((group) => ({
      heading: group.heading,
      items: group.citations.flatMap((citation) => {
        // Citations proving the same claim share one `✓ claim` item, at the first cited
        // one (so under "Sources" when the text cites any of them), else the first.
        const merged = verifications.find((entry) => entry.citations.includes(citation));
        const anchor =
          merged?.citations.find((entry) => used.has(entry.index)) ?? merged?.citations[0];
        if (merged && anchor !== citation) return [];
        const label = (merged ? `✓ ${merged.claim}` : citation.label || citation.kind)
          .replace(/\s+/g, " ")
          .trim();
        const escaped =
          format === "slack" ? slackEscape(label) : label.replace(/[\\`*_{}[\]()<>!#|]/g, "\\$&");
        const markers = (merged?.citations ?? [citation]).map((entry) =>
          citationMarker(entry.index, valid, format),
        );
        return [`${markers.join(" ")} ${escaped}`];
      }),
    }))
    .filter((group) => group.items.length > 0);
}

/**
 * Slack's single caption line for a reply's citations. With `inlineVerified`,
 * the claims the visible text draws as inline checks (`drawnClaims`, filled by
 * `renderTaskCitations`) collapse into one `✓ N checked` count; a claim with no
 * visible check gets its own check here, linked to its first linked proof, so
 * every verification keeps a clickable proof. Every other renderable citation
 * follows, cited ones as `[N] label` and then general ones as `📚 label`. A
 * citation whose link `skipUrl` accepts (the body already links it) is left out.
 * Without `drawnClaims`, a claim counts as drawn when `referenceText` cites it.
 */
export function taskCitationCaptionItems(
  referenceText: string,
  citations: readonly TaskCitation[],
  inlineVerified: boolean,
  skipUrl: (url: string) => boolean = () => false,
  drawnClaims?: ReadonlySet<string>,
): string[] {
  const valid = citations.filter(isRenderableCitation);
  const verifications = inlineVerified ? taskVerifications(valid) : [];
  const used = citedIndices(referenceText);
  const drawn = verifications.filter((verification) =>
    drawnClaims
      ? drawnClaims.has(verification.claim)
      : verification.citations.some((entry) => used.has(entry.index)),
  );
  const undrawn = verifications
    .filter((verification) => !drawn.includes(verification))
    .map(
      (verification) =>
        `${citationLink(verification.citations.map(citationUrl).find(Boolean) ?? null, "✓", "slack")} ${slackEscape(verification.claim)}`,
    );
  const proofs = new Set(verifications.flatMap((entry) => entry.citations));
  const items = taskCitationSourceCitations(referenceText, citations).flatMap((group) =>
    group.citations.flatMap((citation) => {
      const url = citationUrl(citation);
      if (proofs.has(citation) || (url && skipUrl(url))) return [];
      const label = slackEscape((citation.label || citation.kind).replace(/\s+/g, " ").trim());
      return [
        group.heading === "Sources"
          ? `${citationMarker(citation.index, valid, "slack")} ${label}`
          : `📚 ${citationLink(url, label, "slack")}`,
      ];
    }),
  );
  if (drawn.length === 0) return [...undrawn, ...items];
  const drawnProofs = drawn.reduce((total, entry) => total + entry.citations.length, 0);
  const sources = drawnProofs > drawn.length ? ` (${drawnProofs} sources)` : "";
  return [`✓ ${drawn.length} checked${sources}`, ...undrawn, ...items];
}

/**
 * The claims of `drawn` whose check is still in `visibleText`, a prefix of the
 * text `renderTaskCitations` filled `drawn` from (say, cut to a length cap).
 * Checks appear in the order they were drawn, so each is looked for after the
 * previous one.
 */
export function visibleCheckClaims(
  visibleText: string,
  drawn: ReadonlyMap<string, string>,
): Set<string> {
  const visible = new Set<string>();
  let from = 0;
  for (const [claim, check] of drawn) {
    const at = visibleText.indexOf(check, from);
    if (at < 0) break;
    visible.add(claim);
    from = at + check.length;
  }
  return visible;
}

export interface TaskVerification {
  /** The claim, whitespace-collapsed (`citationVerifies`). */
  claim: string;
  /** The renderable citations proving it, in index order. */
  citations: TaskCitation[];
}

/** The renderable verifications, one per claim: citations proving the same claim merge. */
export function taskVerifications(citations: readonly TaskCitation[]): TaskVerification[] {
  const byClaim = new Map<string, TaskCitation[]>();
  for (const citation of citations.filter(isRenderableCitation).sort((a, b) => a.index - b.index)) {
    const claim = citationVerifies(citation);
    if (claim) byClaim.set(claim, [...(byClaim.get(claim) ?? []), citation]);
  }
  return [...byClaim].map(([claim, proofs]) => ({ claim, citations: proofs }));
}

/** The in-text link `renderTaskCitations` writes for a verification when `inlineVerified` is on. */
export const VERIFIED_CHECK_HREF = /^#(?:user-content-)?verified-(\d+)$/;
/** The in-text link that `renderTaskCitations` writes for any other source in the format `drawn`. */
export const CITED_SOURCE_HREF = /^#(?:user-content-)?source-(\d+)$/;

/** The renderable citations of `taskCitationSourceGroups`, unformatted, for a UI that draws them. */
export function taskCitationSourceCitations(
  referenceText: string,
  citations: readonly TaskCitation[],
): { heading: TaskCitationSourceGroup["heading"]; citations: TaskCitation[] }[] {
  const valid = citations.filter(isRenderableCitation).sort((a, b) => a.index - b.index);
  const used = citedIndices(referenceText);
  const cited = valid.filter((citation) => used.has(citation.index));
  const general = valid.filter((citation) => !used.has(citation.index));
  return [
    ...(cited.length ? [{ heading: "Sources" as const, citations: cited }] : []),
    ...(general.length ? [{ heading: "General sources" as const, citations: general }] : []),
  ];
}

/** Source lines for renderable citations; see `taskCitationSourceGroups`. */
export function renderTaskCitationSources(
  referenceText: string,
  citations: readonly TaskCitation[],
  format: "slack" | "markdown" = "slack",
): string {
  return taskCitationSourceGroups(referenceText, citations, format)
    .map((group) => `${group.heading}: ${group.items.join(" · ")}`)
    .join(format === "slack" ? "\n" : "\n\n");
}

export function renderTaskCitations(
  text: string,
  citations: readonly TaskCitation[],
  /**
   * `slack-markdown` is Markdown for Slack's `markdown` block: standard links,
   * and each check links to its proof as in `slack` (no UI to draw a fragment).
   * `drawn` is Markdown for a UI that also draws the sources (`CITED_SOURCE_HREF`).
   */
  format: "slack" | "markdown" | "slack-markdown" | "drawn" = "slack",
  appendSources = true,
  /**
   * A verification's marker becomes a check. Markdown writes `[✓](#verified-N)`,
   * for a UI that draws it (`VERIFIED_CHECK_HREF`); Slack writes a `✓` linked to
   * the proof (plain when no proof has a link). A claim gets one check, at its
   * first marker in the text; its later markers, any proof's, are removed.
   * A marker inside code is left as written and draws nothing.
   */
  inlineVerified = false,
  /**
   * Claims already drawn as a check, mapped to the check written for each, in
   * drawing order. Pass one map to every text of one visible reply (a message
   * and its card blocks), so a claim gets one check across all of them; this
   * call adds the checks it draws.
   */
  drawnChecks: Map<string, string> = new Map(),
): string {
  const valid = citations.filter(isRenderableCitation);
  const linkFormat = format === "slack" ? "slack" : "markdown";
  const claimOf = new Map<number, TaskVerification>();
  if (inlineVerified) {
    for (const verification of taskVerifications(valid))
      for (const entry of verification.citations) claimOf.set(entry.index, verification);
  }
  const drawn = new Set<string>();
  const stripped = stripCitationMarkers(setAsideCodeMarkers(text), (index) => {
    if (!valid.some((entry) => entry.index === index)) return false;
    const claim = claimOf.get(index)?.claim;
    if (claim === undefined) return true;
    if (drawn.has(claim) || drawnChecks.has(claim)) return false;
    drawn.add(claim);
    return true;
  });
  // Every claim marker left is its claim's first, so each draws the check.
  const body = stripped.replace(CITATION_MARKER, (_, raw: string) => {
    const index = Number(raw);
    const verification = claimOf.get(index);
    if (!verification) {
      return format === "drawn"
        ? `[${index}](#source-${index})`
        : citationMarker(index, valid, linkFormat);
    }
    const own = citationUrl(valid.find((entry) => entry.index === index));
    const check =
      format === "markdown" || format === "drawn"
        ? `[✓](#verified-${index})`
        : citationLink(
            own ?? verification.citations.map(citationUrl).find(Boolean) ?? null,
            "✓",
            linkFormat,
          );
    drawnChecks.set(verification.claim, check);
    return check;
  });
  const shown = body.replaceAll(CODE_MARKER, "[citation:");
  const sources = appendSources ? renderTaskCitationSources(text, valid, linkFormat) : "";
  return sources ? `${shown}\n\n${sources}` : shown;
}

export function taskCitationWarnings(text: string, citations: readonly TaskCitation[]): string[] {
  const issues = taskCitationIssues(text, citations);
  return [
    ...issues.missingEntries.map(
      (index) =>
        `WARNING: [citation:${index}] has no citation entry; its marker is removed from rendered output.`,
    ),
    ...issues.invalid.map(
      ({ index, reason }) =>
        `WARNING: citation ${index} failed validation (${reason}); its marker and source are removed from rendered output.`,
    ),
    ...issues.unreferenced.map(
      (index) =>
        `WARNING: citation ${index} is not referenced in output; it renders under "General sources".`,
    ),
  ];
}

// Backtested on 160 labeled completions. `merged` and `passed` skip their
// adjective and "forwarded" uses; landed, resolved, verified and completed
// stay out (30-62% precision).
const DONE_CLAIM =
  /\b(?:done|fixed|deployed|passing|passes|passed(?!\s+(?:it|them|along|to)\b)|succeeded|green|works|shipped|released|(?<![-/])merged(?![-/])(?!\s+(?:PRs?|pull requests?|SHA|commits?|checkouts?|heads?|branch(?:es)?|code|state)\b)|(?:is|are|now|went) live)\b/i;
// Straight and curly apostrophes. Future/conditional sentences are plans, not claims.
const NEGATION =
  /\b(?:not|no|nothing|none|neither|nor|never|cannot|unverified|without|until|will|would|should|could|might|if|unless)\b|\b(?:once|when)\s+(?:done|green|merged|it|its|they|that|this|the|each|every|both|all|CI)\b|n['’]t\b|['’]ll\b/i;

/**
 * The first sentence of `text` that claims finished work (done, fixed, live,
 * deployed, passed, succeeded, shipped, released, merged, green), or null. A
 * sentence with a negation or a plan ("not yet verified", "aren’t passing",
 * "once CI is green", "it will be deployed") is not a claim, nor is a list
 * header ending in a colon ("Merged fixes:"): the items below it carry the claim.
 */
export function doneClaim(text: string): string | null {
  return (
    text
      .split(/(?<=[.!?])\s+|\n+/)
      .map((sentence) => sentence.trim())
      .find(
        (sentence) =>
          !sentence.endsWith(":") && DONE_CLAIM.test(sentence) && !NEGATION.test(sentence),
      ) ?? null
  );
}
