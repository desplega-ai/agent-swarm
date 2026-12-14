/**
 * Renders the static Open Graph cards to PNG:
 *
 *   bun run og:render
 *     -> apps/ui/public/og-image.png  (Dashboard card, dark tone)
 *     -> assets/og-image.png          (GitHub repo social preview, amber tone)
 *
 * The dashboard is a static SPA and GitHub social previews are uploaded from
 * a PNG, so both cards are generated once and committed.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import { MONO, OG_SIZE, type OgStyle, type OgText, SANS, SwarmOgCard } from "./card";

const CARDS: { out: string; style: OgStyle; text: OgText }[] = [
  {
    out: "../public/og-image.png",
    style: "dark",
    text: {
      eyebrow: "/ dashboard",
      lead: "Watch your swarm",
      accent: "do the work.",
      subtitle:
        "Tasks, sessions, agents, workflows, apps, and shared memory. Point it at your own API.",
      footnote: "Open source · MIT · Self-hosted",
    },
  },
  {
    out: "../../../assets/og-image.png",
    style: "amber",
    text: {
      eyebrow: "github.com/desplega-ai/agent-swarm",
      lead: "The open-source",
      accent: "company OS.",
      subtitle: "Your company's AI team. One lead agent, many workers, one shared memory.",
      footnote: "Open source · MIT · Self-hosted",
    },
  },
];

const here = import.meta.dir;
const font = (file: string) => readFile(join(here, "fonts", file));
const toDataUrl = (buf: Buffer) => `data:image/png;base64,${buf.toString("base64")}`;

const [g400, g500, g700, m400, logo, mascot] = await Promise.all([
  font("space-grotesk-400.ttf"),
  font("space-grotesk-500.ttf"),
  font("space-grotesk-700.ttf"),
  font("space-mono-400.ttf"),
  readFile(join(here, "../public/logo.png")),
  readFile(join(here, "lead.png")),
]);

const fonts = [
  { name: SANS, data: g400, weight: 400 as const, style: "normal" as const },
  { name: SANS, data: g500, weight: 500 as const, style: "normal" as const },
  { name: SANS, data: g700, weight: 700 as const, style: "normal" as const },
  { name: MONO, data: m400, weight: 400 as const, style: "normal" as const },
];

const logoUrl = toDataUrl(logo);
const mascotUrl = toDataUrl(mascot);

for (const card of CARDS) {
  const svg = await satori(
    <SwarmOgCard text={card.text} style={card.style} logo={logoUrl} mascot={mascotUrl} />,
    { ...OG_SIZE, fonts },
  );
  const png = new Resvg(svg, { fitTo: { mode: "width", value: OG_SIZE.width } }).render().asPng();
  const out = join(here, card.out);
  await writeFile(out, png);
  console.log(out);
}
