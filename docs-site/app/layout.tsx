import { RootProvider } from "fumadocs-ui/provider/next";
import type { ReactNode } from "react";
import type { Metadata } from "next";
import "./globals.css";

const docsOgImage =
  "https://www.agent-swarm.dev/api/og?title=Agent+Swarm+Documentation&subtitle=Guides%2C+architecture%2C+playbooks%2C+and+API+reference+for+the+open-source+company+OS.";

export const metadata: Metadata = {
  title: {
    default: "Agent Swarm Documentation",
    template: "%s | Agent Swarm Docs",
  },
  description:
    "Agent Swarm documentation for the open-source AI company operating system: lead delegation, isolated workers, shared memory, workflows, apps, RBAC, and integrations.",
  keywords: [
    "agent swarm",
    "AI company OS",
    "documentation",
    "multi-agent orchestration",
    "claude code",
    "codex",
    "MCP tools",
    "workflows",
    "shared memory",
    "self-hosted AI agents",
  ],
  manifest: "/manifest.json",
  icons: {
    icon: "/favicon.ico",
    apple: "/apple-touch-icon.png",
  },
  metadataBase: new URL("https://docs.agent-swarm.dev"),
  alternates: {
    canonical: "https://docs.agent-swarm.dev/docs",
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
    },
  },
  openGraph: {
    title: "Agent Swarm Documentation",
    description:
      "Guides, architecture, playbooks, and API reference for Agent Swarm, the open-source AI company operating system.",
    url: "https://docs.agent-swarm.dev/docs",
    siteName: "Agent Swarm Docs",
    type: "website",
    locale: "en_US",
    images: [
      {
        url: docsOgImage,
        width: 1200,
        height: 630,
        alt: "Agent Swarm Documentation",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    site: "@agent__swarm",
    creator: "@agent__swarm",
    title: "Agent Swarm Documentation",
    description:
      "Guides, architecture, playbooks, and API reference for Agent Swarm, the open-source AI company operating system.",
    images: [docsOgImage],
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@graph": [
                {
                  "@type": "Organization",
                  "@id": "https://www.agent-swarm.dev/#organization",
                  name: "Desplega Labs",
                  alternateName: "agent-swarm.dev",
                  url: "https://www.agent-swarm.dev",
                  logo: {
                    "@type": "ImageObject",
                    url: "https://agent-swarm.dev/logo.png",
                  },
                },
                {
                  "@type": "WebSite",
                  "@id": "https://docs.agent-swarm.dev/#website",
                  url: "https://docs.agent-swarm.dev/docs",
                  name: "Agent Swarm Documentation",
                  publisher: {
                    "@id": "https://www.agent-swarm.dev/#organization",
                  },
                },
                {
                  "@type": "TechArticle",
                  name: "Agent Swarm Documentation",
                  description:
                    "Guides, architecture, playbooks, and API reference for Agent Swarm, the open-source AI company operating system.",
                  url: "https://docs.agent-swarm.dev",
                  image: docsOgImage,
                  mainEntity: {
                    "@type": "SoftwareApplication",
                    "@id": "https://www.agent-swarm.dev/#software",
                    name: "Agent Swarm",
                    applicationCategory: "DeveloperApplication",
                    operatingSystem: "Linux, macOS",
                  },
                },
              ],
            }),
          }}
        />
        <script async src="https://plausible.io/js/pa-N5qqdwlGhd8el6aPC8pJ7.js" />
        <script
          dangerouslySetInnerHTML={{
            __html: `window.plausible=window.plausible||function(){(plausible.q=plausible.q||[]).push(arguments)},plausible.init=plausible.init||function(i){plausible.o=i||{}};plausible.init()`,
          }}
        />
      </head>
      <body
        style={{
          display: "flex",
          flexDirection: "column",
          minHeight: "100vh",
        }}
      >
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
