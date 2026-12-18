import { sql } from "../db";
import { asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { repoRoot } from "../sut";
import {
  callTool,
  expectToolError,
  expectToolOk,
  type McpSession,
  registerAgent,
} from "./knowledge-helpers";

/** The kit gallery the pages skill ships; together they cover all 4 templates. */
const EXAMPLES = [
  ["kit-report-incident-review", "kit-report"],
  ["kit-one-pager-trial-result", "kit-onepager"],
  ["kit-one-pager-decision-memo", "kit-onepager"],
  ["kit-dashboard-release-health", "kit-dashboard"],
  ["kit-deck-quarterly-review", "kit-deck"],
] as const;
const PAPER_BACKGROUND = "oklch(0.973 0.004 91.446)";

type Kit = { template: string; slots: Record<string, unknown> };

async function example(name: string): Promise<Kit> {
  return (await Bun.file(
    `${repoRoot}/templates/skills/pages/files/examples/${name}.json`,
  ).json()) as Kit;
}

async function createKitPage(
  session: McpSession,
  slug: string,
  kit: unknown,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; data: Record<string, unknown> }> {
  const outcome = expectToolOk(
    await callTool(session, "create_page", {
      title: `Kit ${slug}`,
      slug,
      kit,
      authMode: "public",
      ...extra,
    }),
    `create_page kit ${slug}`,
  );
  return { id: asString(outcome.data.id, "page id"), data: outcome.data };
}

async function served(ctx: ScenarioContext, id: string, query = ""): Promise<string> {
  return (await view(ctx, id, query)).html;
}

/** One anonymous view, with whether the kit render came from the cache. */
async function view(
  ctx: ScenarioContext,
  id: string,
  query = "",
): Promise<{ html: string; kitRender: string | null }> {
  const response = await ctx.api("GET", `/p/${id}${query}`, { apiKey: null });
  expectStatus(response, [200], `serve page ${id}${query}`);
  return { html: response.text, kitRender: response.headers.get("x-swarm-kit-render") };
}

function storedKit(ctx: ScenarioContext, id: string): string | null {
  return (
    ctx.db.get<{ kit: string | null }>(sql`SELECT kit FROM pages WHERE id = ${id}`)?.kit ?? null
  );
}

export const pageKit: Scenario = {
  name: "page-kit",
  // After design-system, which leaves the org on "declined": kit pages render on the default look.
  order: 698,
  async run(ctx) {
    const agent = await registerAgent(ctx, "page-kit");
    const session = await ctx.connectMcp(agent);
    try {
      // ── Every template renders from its spec, on the theme head, with no color literal ──
      const pages: Record<string, string> = {};
      for (const [name, rootClass] of EXAMPLES) {
        const kit = await example(name);
        const page = await createKitPage(session, `${name}-${ctx.nonce}`, kit);
        expect(page.data.kitTemplate === kit.template, `${name}: result names the template`);
        expect(page.data.designVersion === 2, `${name}: kit pages are design version 2`);
        expect(page.data.colorLiteralCount === 0, `${name}: rendered with no color literal`);
        const html = await served(ctx, page.id);
        expect(
          html.includes(`class="swarm-page ${rootClass}"`) || html.includes(`class="${rootClass}"`),
          `${name}: ${rootClass} root`,
        );
        expect(
          html.includes('id="swarm-theme"') && html.includes('id="swarm-kit"'),
          `${name}: theme head and kit CSS`,
        );
        expect(html.includes("window.swarmSdk"), `${name}: the browser SDK is injected`);
        expect(
          storedKit(ctx, page.id)?.includes(`"template":"${kit.template}"`) === true,
          `${name}: spec stored`,
        );
        pages[name] = page.id;
      }
      const dashboardHtml = await served(ctx, pages["kit-dashboard-release-health"] as string);
      expect(dashboardHtml.includes("<swarm-chart"), "charts render as <swarm-chart> SVG");
      expect(
        dashboardHtml.includes("<title>14 May, Crashes per 10,000 sessions: 110</title>"),
        "every bar has a tooltip",
      );
      const deckHtml = await served(ctx, pages["kit-deck-quarterly-review"] as string);
      expect(
        deckHtml.includes('id="s7" aria-label="Slide 7 of 7"'),
        "the deck renders one section per slide",
      );
      expect(
        deckHtml.includes('"ArrowRight"') && deckHtml.includes("break-after: page"),
        "keyboard navigation and one slide per printed page",
      );

      // ── Signed bar values grow from 0, in both orientations, stacked or not ──────────
      const signedChart = (title: string, horizontal: boolean, stacked: boolean) => ({
        type: "Chart",
        props: {
          title,
          chart: {
            type: "bar",
            categories: ["a", "b", "c"],
            series: stacked
              ? [
                  { name: "S", values: [-10, 0, 10] },
                  { name: "T", values: [5, -5, 5] },
                ]
              : [{ name: "S", values: [-10, 0, 10] }],
            horizontal,
            stacked,
          },
        },
      });
      const signed = await createKitPage(session, `kit-signed-${ctx.nonce}`, {
        template: "report",
        slots: {
          header: { type: "Header", props: { title: "Signed bars" } },
          sections: [
            {
              type: "Section",
              children: [
                signedChart("vertical", false, false),
                signedChart("horizontal", true, false),
                signedChart("vertical stacked", false, true),
                signedChart("horizontal stacked", true, true),
              ],
            },
          ],
        },
      });
      const signedHtml = await served(ctx, signed.id);
      const chartRects = (title: string) => {
        const svg = signedHtml.split(`aria-label="${title}"`)[1]?.split("</svg>")[0] ?? "";
        const rects = new Map<string, { x: number; y: number; w: number; h: number }>();
        for (const m of svg.matchAll(
          /<rect x="([-\d.]+)" y="([-\d.]+)" width="([-\d.]+)" height="([-\d.]+)"[^>]*><title>([^<]*)<\/title>/g,
        ))
          rects.set(m[5] as string, { x: +m[1]!, y: +m[2]!, w: +m[3]!, h: +m[4]! });
        return (label: string) => {
          const r = rects.get(label);
          expect(r !== undefined, `${title}: a bar titled "${label}"`);
          return r as { x: number; y: number; w: number; h: number };
        };
      };
      const near = (a: number, b: number) => Math.abs(a - b) <= 1.1;
      {
        const bar = chartRects("vertical");
        const [neg, pos] = [bar("a, S: -10"), bar("c, S: 10")];
        expect(
          neg.h > 0 && near(neg.h, pos.h) && near(neg.y, pos.y + pos.h),
          `vertical: -10 hangs below the 0 line that 10 stands on: ${JSON.stringify({ neg, pos })}`,
        );
        expect(bar("b, S: 0").h === 0, "vertical: a 0 value draws no bar");
        // 11px chart text: box from baseline - ascent to baseline + descent, ~0.62em per char.
        // Centred text only, so the y-axis tick "-10" (text-anchor="end") is not picked up.
        const svg = signedHtml.split('aria-label="vertical"')[1]?.split("</svg>")[0] ?? "";
        const textBox = (text: string) => {
          const centred =
            /<text[^>]* x="([-\d.]+)" y="([-\d.]+)" text-anchor="middle">([^<]*)<\/text>/g;
          const m = [...svg.matchAll(centred)].find((t) => t[3] === text);
          expect(m !== undefined, `vertical: a text "${text}"`);
          const [x, y, w] = [+m![1]!, +m![2]!, text.length * 11 * 0.62];
          return { x1: x - w / 2, x2: x + w / 2, y1: y - 11 * 0.8, y2: y + 11 * 0.25 };
        };
        const [label, cat] = [textBox("-10"), textBox("a")];
        expect(
          label.x2 <= cat.x1 || cat.x2 <= label.x1 || label.y2 <= cat.y1 || cat.y2 <= label.y1,
          `vertical: the -10 value label clears the "a" category label: ${JSON.stringify({ label, cat })}`,
        );
      }
      {
        const bar = chartRects("horizontal");
        const [neg, pos] = [bar("a, S: -10"), bar("c, S: 10")];
        expect(
          neg.w > 1 && near(neg.w, pos.w) && near(neg.x + neg.w, pos.x),
          `horizontal: -10 grows left of the 0 axis that 10 starts from: ${JSON.stringify({ neg, pos })}`,
        );
      }
      {
        const bar = chartRects("vertical stacked");
        const [negA, posA, negB] = [bar("a, S: -10"), bar("a, T: 5"), bar("b, T: -5")];
        expect(
          negA.h > 0 && near(negA.h, posA.h * 2) && near(negA.y, posA.y + posA.h),
          `vertical stacked: -10 and 5 split at 0: ${JSON.stringify({ negA, posA })}`,
        );
        expect(
          near(negB.y, negA.y) && near(negB.h, posA.h),
          `vertical stacked: -5 hangs from 0: ${JSON.stringify({ negB, negA })}`,
        );
      }
      {
        const bar = chartRects("horizontal stacked");
        const [negA, posA, negB] = [bar("a, S: -10"), bar("a, T: 5"), bar("b, T: -5")];
        expect(
          negA.w > 0 && near(negA.w, (posA.w + 1) * 2 - 1) && near(negA.x + negA.w + 1, posA.x),
          `horizontal stacked: -10 and 5 split at 0: ${JSON.stringify({ negA, posA })}`,
        );
        expect(
          near(negB.x + negB.w + 1, posA.x),
          `horizontal stacked: -5 ends at 0: ${JSON.stringify({ negB, posA })}`,
        );
      }

      // ── A vertical chart beside a one-category horizontal chart keeps its bars ────────
      const pairedChart = (title: string, horizontal: boolean) => ({
        type: "Chart",
        props: {
          title,
          chart: horizontal
            ? {
                type: "bar",
                categories: ["only"],
                series: [{ name: "S", values: [5] }],
                horizontal,
              }
            : { type: "bar", categories: ["a", "b"], series: [{ name: "S", values: [10, 20] }] },
        },
      });
      // A deck "split" slide pairs its two children through the same path.
      const pairs = (["split", "aside", "deck"] as const).flatMap((layout) =>
        [true, false].map((verticalFirst) => ({
          layout,
          verticalFirst,
          title: `${layout} ${verticalFirst ? "v-h" : "h-v"}`,
        })),
      );
      const pairedChildren = (title: string, verticalFirst: boolean) => {
        const [v, h] = [pairedChart(title, false), pairedChart(`${title} horizontal`, true)];
        return verticalFirst ? [v, h] : [h, v];
      };
      const paired = await createKitPage(session, `kit-paired-${ctx.nonce}`, {
        template: "report",
        slots: {
          header: { type: "Header", props: { title: "Paired charts" } },
          sections: pairs
            .filter((p) => p.layout !== "deck")
            .map(({ layout, verticalFirst, title }) => ({
              type: "Section",
              props: { layout },
              children: pairedChildren(title, verticalFirst),
            })),
        },
      });
      const pairedDeck = await createKitPage(session, `kit-paired-deck-${ctx.nonce}`, {
        template: "deck",
        slots: {
          slides: pairs
            .filter((p) => p.layout === "deck")
            .map(({ verticalFirst, title }) => ({
              type: "Slide",
              props: { layout: "split", title },
              children: pairedChildren(title, verticalFirst),
            })),
        },
      });
      const pairedHtml = (await served(ctx, paired.id)) + (await served(ctx, pairedDeck.id));
      for (const { title } of pairs) {
        const svg = pairedHtml.split(`aria-label="${title}"`)[1]?.split("</svg>")[0] ?? "";
        const heights = Object.fromEntries(
          [...svg.matchAll(/height="([-\d.]+)"[^>]*><title>([^<]*)<\/title>/g)].map((m) => [
            m[2],
            +m[1]!,
          ]),
        );
        const [ten, twenty] = [heights["a, S: 10"] ?? 0, heights["b, S: 20"] ?? 0];
        expect(
          ten >= 40 && near(twenty, ten * 2),
          `${title}: the vertical bars 10 and 20 stay visible: ${JSON.stringify(heights)}`,
        );
      }

      // ── A grouped chart in a narrow column draws every bar ────────────────────────────
      const days = Array.from({ length: 30 }, (_, i) => `d${i + 1}`);
      const groupedChart = (title: string) => ({
        type: "Chart",
        props: {
          title,
          chart: {
            type: "bar",
            categories: days,
            series: [1, 2, 3, 4, 5].map((s) => ({
              name: `S${s}`,
              values: days.map((_, i) => i + s),
            })),
          },
        },
      });
      const narrow = await createKitPage(session, `kit-narrow-${ctx.nonce}`, {
        template: "report",
        slots: {
          header: { type: "Header", props: { title: "Narrow grouped bars" } },
          sections: [
            {
              type: "Section",
              props: { layout: "aside" },
              children: [groupedChart("aside wide"), groupedChart("aside narrow")],
            },
          ],
          aside: [groupedChart("rail")],
        },
      });
      const narrowHtml = await served(ctx, narrow.id);
      for (const title of ["aside wide", "aside narrow", "rail"]) {
        const svg = narrowHtml.split(`aria-label="${title}"`)[1]?.split("</svg>")[0] ?? "";
        const widths = [...svg.matchAll(/<rect [^>]*width="([-\d.]+)"/g)].map((m) => +m[1]!);
        expect(
          widths.length === 150 && widths.every((w) => w > 0),
          `${title}: all 150 grouped bars have a positive width: ${widths.length} bars, min ${Math.min(...widths)}`,
        );
      }

      // ── A target line sits at its value, below, at or above 0, in both orientations ─
      const targets = [false, true].flatMap((horizontal) =>
        [-5, 0, 7].map((value) => ({
          horizontal,
          value,
          title: `target ${horizontal ? "h" : "v"} ${value}`,
        })),
      );
      const targeted = await createKitPage(session, `kit-target-${ctx.nonce}`, {
        template: "report",
        slots: {
          header: { type: "Header", props: { title: "Targets" } },
          sections: [
            {
              type: "Section",
              children: targets.map(({ horizontal, value, title }) => ({
                type: "Chart",
                props: {
                  title,
                  chart: {
                    type: "bar",
                    categories: ["a", "b"],
                    series: [{ name: "S", values: [5, 10] }],
                    horizontal,
                    reference: { value, label: `Goal ${value}` },
                  },
                },
              })),
            },
          ],
        },
      });
      const targetedHtml = await served(ctx, targeted.id);
      for (const { horizontal, value, title } of targets) {
        const svg = targetedHtml.split(`aria-label="${title}"`)[1]?.split("</svg>")[0] ?? "";
        const line = (cls: string) => {
          const m = svg.match(
            new RegExp(`<line class="${cls}" x1="([-\\d.]+)" x2="[-\\d.]+" y1="([-\\d.]+)"`),
          );
          return m ? (horizontal ? +m[1]! : +m[2]!) : Number.NaN;
        };
        const ten = svg.match(/width="([-\d.]+)" height="([-\d.]+)"[^>]*><title>b, S: 10</)!;
        // Value units per viewBox unit, from the 10 bar; y grows downward, so v flips the sign.
        const per = (horizontal ? +ten[1]! : -+ten[2]!) / 10;
        const [ref, axis] = [line("ref"), line("axis")];
        expect(
          near(ref, axis + value * per),
          `${title}: the target line sits at ${value}: ${JSON.stringify({ ref, axis, per })}`,
        );
        expect(
          svg.includes(`class="reflabel"`) && svg.includes(`>Goal ${value}</text>`),
          `${title}: the target label renders`,
        );
      }

      // ── The page theme still restyles a kit page ──────────────────────────────────────
      const themed = await createKitPage(
        session,
        `kit-themed-${ctx.nonce}`,
        await example("kit-one-pager-decision-memo"),
        { theme: "paper" },
      );
      expect(
        (await served(ctx, themed.id)).includes(PAPER_BACKGROUND),
        "theme paper reaches a kit page",
      );

      // ── A repeat view serves the cached render; an edit renders again ─────────────────
      const cachedId = pages["kit-report-incident-review"] as string;
      const first = await view(ctx, cachedId);
      const repeat = await view(ctx, cachedId);
      expect(repeat.kitRender === "hit", `a repeat view is a cache hit: ${repeat.kitRender}`);
      expect(repeat.html === first.html, "a repeat view serves the same HTML");
      const edited = await example("kit-report-incident-review");
      const editedTitle = `Cache check ${ctx.nonce}`;
      (edited.slots.header as { props: { title: string } }).props.title = editedTitle;
      await createKitPage(session, `kit-report-incident-review-${ctx.nonce}`, edited);
      const afterEdit = await view(ctx, cachedId);
      expect(afterEdit.kitRender === "miss", `an edit renders again: ${afterEdit.kitRender}`);
      expect(afterEdit.html.includes(editedTitle), "the next view shows the edit");
      const afterEditRepeat = await view(ctx, cachedId);
      expect(
        afterEditRepeat.kitRender === "hit" && afterEditRepeat.html === afterEdit.html,
        "the edited render is cached",
      );

      // ── Invalid slots are rejected with their paths ───────────────────────────────────
      const report = await example("kit-report-incident-review");
      const slots = report.slots as { metrics: { props: { items: Record<string, unknown>[] } } };
      const noCompare = structuredClone(report);
      delete (noCompare.slots as typeof slots).metrics.props.items[0]?.compare;
      expectToolError(
        await callTool(session, "create_page", {
          title: "Bad",
          slug: `kit-bad-${ctx.nonce}`,
          kit: noCompare,
        }),
        "a metric without a comparison",
        "slots.metrics.props.items.0.compare",
      );
      expectToolError(
        await callTool(session, "create_page", {
          title: "Bad",
          kit: {
            template: "report",
            slots: {
              header: { type: "Header", props: { title: "x" } },
              sections: [{ type: "Section", children: [{ type: "Marquee", props: {} }] }],
            },
          },
        }),
        "an unknown component",
        "slots.sections.0.children.0",
      );
      expectToolError(
        await callTool(session, "create_page", {
          title: "Bad",
          kit: {
            template: "report",
            slots: {
              header: { type: "Header", props: { title: "x" } },
              sections: [
                {
                  type: "Section",
                  children: [{ type: "Table", props: { headers: ["a", "b"], rows: [["1"]] } }],
                },
              ],
            },
          },
        }),
        "a short table row",
        "Row has 1 cells; the table has 2 headers.",
      );
      expectToolError(
        await callTool(session, "create_page", {
          title: "Bad",
          body: "<p>x</p>",
          contentType: "text/html",
          kit: report,
        }),
        "body and kit together",
        "either body or kit",
      );
      const poster = await callTool(session, "create_page", {
        title: "Bad",
        kit: { template: "poster", slots: {} },
      });
      expect(poster.isError, "an unknown template is rejected by the input schema");

      // ── A dashboard data slot reads the owner's KV on every view ──────────────────────
      const dashboard = await example("kit-dashboard-release-health");
      const key = `release-health-${ctx.nonce}`;
      dashboard.slots.data = { key };
      const live = await createKitPage(session, `kit-live-${ctx.nonce}`, dashboard);
      const namespace = `task:agent:${agent}`;
      expect(
        live.data.dataNamespace === namespace,
        `result names the data namespace: ${String(live.data.dataNamespace)}`,
      );
      expect(
        !(await served(ctx, live.id)).includes("Live adoption"),
        "before the KV write the spec renders",
      );
      expectToolOk(
        await callTool(session, "kv-set", {
          namespace,
          key,
          value: {
            metrics: {
              type: "Metrics",
              props: { items: [{ label: "Live adoption", value: "64%", compare: "target 50%" }] },
            },
            notice: null,
          },
        }),
        "kv-set the dashboard data",
      );
      const refreshedView = await view(ctx, live.id);
      const refreshed = refreshedView.html;
      expect(refreshedView.kitRender === "miss", "a data write renders again");
      expect(refreshed.includes("Live adoption"), "the KV value replaces the metrics slot");
      const refreshedRepeat = await view(ctx, live.id);
      expect(
        refreshedRepeat.kitRender === "hit" && refreshedRepeat.html === refreshed,
        "a repeat dashboard view serves the cached render",
      );
      expect(!refreshed.includes("Android rollout is paused"), "null clears the notice slot");
      expectToolOk(
        await callTool(session, "kv-set", {
          namespace,
          key,
          value: { metrics: { type: "Metrics", props: { items: [{ label: "x", value: "1" }] } } },
        }),
        "kv-set an invalid data value",
      );
      expect(
        (await served(ctx, live.id)).includes("Android rollout is paused"),
        "an invalid data value falls back to the spec",
      );

      // ── A run of `[` renders in linear time, and links beside it still render ─────────
      const brackets = {
        type: "Text",
        props: { content: `[docs](https://example.com/a) ${"[".repeat(19_900)}` },
      };
      const started = performance.now();
      const bracketPage = await createKitPage(session, `kit-brackets-${ctx.nonce}`, {
        template: "report",
        slots: {
          header: { type: "Header", props: { title: "Brackets" } },
          // 40 blocks took ~14 s with the old quadratic link pattern.
          sections: Array(2).fill({ type: "Section", children: Array(20).fill(brackets) }),
        },
      });
      const elapsed = performance.now() - started;
      expect(elapsed < 5_000, `40 runs of 19,900 "[" render fast: ${Math.round(elapsed)} ms`);
      expect(
        (await served(ctx, bracketPage.id)).includes('<a href="https://example.com/a">docs</a>'),
        "a link before a run of [ still renders",
      );

      // ── A body write turns the page back into free HTML ───────────────────────────────
      const freeId = pages["kit-one-pager-trial-result"] as string;
      expectToolOk(
        await callTool(session, "create_page", {
          title: "Kit kit-one-pager-trial-result",
          slug: `kit-one-pager-trial-result-${ctx.nonce}`,
          body: '<!doctype html><html><head></head><body><main class="swarm-page"><h1>Free</h1></main></body></html>',
          contentType: "text/html",
          authMode: "public",
        }),
        "overwrite a kit page with a body",
      );
      expect(storedKit(ctx, freeId) === null, "the body write cleared the spec");
      const free = await served(ctx, freeId);
      expect(
        free.includes("<h1>Free</h1>") && !free.includes("kit-onepager"),
        "the free body is served",
      );
    } finally {
      await session.close();
    }
  },
};
