import type { Metadata } from "next";
import { Header } from "@/components/header";
import { Footer } from "@/components/footer";
import { UnifiedGallery } from "@/components/unified-gallery";
import { templatesOgUrl } from "@/lib/og";
import { getAllTemplates, getAllAssets } from "@/lib/templates";

const description =
  "Browse pre-configured agent templates, skills, schedules, and workflows for your swarm. Ready to deploy.";
const ogImage = templatesOgUrl({
  title: "Agent Swarm Templates",
  subtitle: "Pre-configured agents, skills, schedules, and workflows for your swarm.",
});

export const metadata: Metadata = {
  title: "Browse Templates",
  description,
  openGraph: {
    title: "Browse Agent Swarm Templates",
    description,
    images: [{ url: ogImage, width: 1200, height: 630, alt: "Browse Agent Swarm Templates" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "Browse Agent Swarm Templates",
    description,
    images: [ogImage],
  },
};

export default function Home() {
  const templates = getAllTemplates();
  const assets = getAllAssets();

  return (
    <div className="flex min-h-screen flex-col">
      <Header />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-12">
        <UnifiedGallery templates={templates} assets={assets} />
      </main>
      <Footer />
    </div>
  );
}
