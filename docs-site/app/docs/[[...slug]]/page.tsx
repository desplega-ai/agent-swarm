import { source } from "@/lib/source";
import { DocsBody, DocsTitle, DocsDescription } from "fumadocs-ui/layouts/docs/page";
import { DocsPage } from "@/components/docs-page";
import { notFound } from "next/navigation";
import { getMDXComponents } from "@/mdx-components";
import type { Metadata } from "next";
import type { MDXContent } from "mdx/types";
import type { TOCItemType } from "fumadocs-core/toc";

const DEFAULT_DOCS_SUBTITLE =
  "Guides, architecture, playbooks, and API reference for the open-source company OS.";

function buildDocsOgImage(title: string, subtitle?: string) {
  const params = new URLSearchParams({
    title,
    subtitle: subtitle?.trim() || DEFAULT_DOCS_SUBTITLE,
  });
  return `https://www.agent-swarm.dev/api/og?${params.toString()}`;
}

interface DocsPageData {
  title: string;
  description?: string;
  body: MDXContent;
  toc: TOCItemType[];
  full?: boolean;
}

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const data = page.data as unknown as DocsPageData;
  const MDX = data.body;

  return (
    <DocsPage toc={data.toc} full={data.full}>
      <DocsTitle>{data.title}</DocsTitle>
      <DocsDescription>{data.description}</DocsDescription>
      <DocsBody>
        <MDX components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
}

export async function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: {
  params: Promise<{ slug?: string[] }>;
}): Promise<Metadata> {
  const params = await props.params;
  const page = source.getPage(params.slug);
  // The page component calls notFound() for an unknown slug; this only names the tab.
  if (!page) return { title: "Page not found" };

  const title = page.data.title;
  const description = page.data.description;
  const slug = params.slug?.join("/") ?? "";
  const url = `https://docs.agent-swarm.dev/docs${slug ? `/${slug}` : ""}`;
  const ogImage = buildDocsOgImage(title, description);

  return {
    title,
    description,
    alternates: {
      canonical: url,
    },
    openGraph: {
      title: `${title} | Agent Swarm Docs`,
      description,
      url,
      siteName: "Agent Swarm Docs",
      type: "article",
      images: [
        {
          url: ogImage,
          width: 1200,
          height: 630,
          alt: `${title} | Agent Swarm Documentation`,
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      site: "@agent__swarm",
      creator: "@agent__swarm",
      title: `${title} | Agent Swarm Docs`,
      description,
      images: [ogImage],
    },
  };
}
