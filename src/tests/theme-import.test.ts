import { describe, expect, test } from "bun:test";
import { importThemeTokens, ThemeImportError, type ThemeImportInput } from "../themes/import";

const PRIMARY = "oklch(0.5 0.2 30)";

/** The error that importing `input` throws (fails the test when nothing is thrown). */
function importError(input: ThemeImportInput): ThemeImportError {
  try {
    importThemeTokens(input);
  } catch (error) {
    if (error instanceof ThemeImportError) return error;
    throw error;
  }
  throw new Error("expected importThemeTokens to throw");
}

function lightTokens(light: Record<string, string>) {
  return importThemeTokens({ light }).tokens.light;
}

describe("importThemeTokens: tokens format names", () => {
  test("--color-primary, --primary, primary and color-primary all name --color-primary", () => {
    for (const name of ["--color-primary", "--primary", "primary", "color-primary"]) {
      expect(lightTokens({ [name]: PRIMARY })).toEqual({ "--color-primary": PRIMARY });
    }
  });
});

describe("importThemeTokens: css format", () => {
  test("reads :root as light and .dark as dark", () => {
    const result = importThemeTokens({
      format: "css",
      css: `:root { --primary: ${PRIMARY}; --radius: 0.5rem }\n.dark { --primary: oklch(0.7 0.15 30); }`,
    });
    expect(result).toEqual({
      tokens: {
        light: {
          "--color-primary": PRIMARY,
          "--radius-sm": "calc(0.5rem - 4px)",
          "--radius-md": "calc(0.5rem - 2px)",
          "--radius-lg": "0.5rem",
          "--radius-xl": "calc(0.5rem + 4px)",
        },
        dark: { "--color-primary": "oklch(0.7 0.15 30)" },
      },
      ignored: [],
    });
  });

  test("a shadcn (Tailwind v4) globals.css keeps the :root and .dark values, not the @theme inline plumbing", () => {
    const result = importThemeTokens({
      format: "css",
      css: `@import "tailwindcss";
@import "tw-animate-css";

@custom-variant dark (&:is(.dark *));

@theme inline {
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  --font-sans: var(--font-geist-sans);
  --color-primary: var(--primary);
  --color-ring: var(--ring);
  --color-sidebar-ring: var(--sidebar-ring);
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);
}

:root {
  --radius: 0.625rem;
  --background: oklch(1 0 0);
  --foreground: oklch(0.145 0 0);
  --primary: oklch(0.205 0 0);
  --ring: oklch(0.708 0 0);
  --sidebar-ring: oklch(0.708 0 0);
}

.dark {
  --background: oklch(0.145 0 0);
  --foreground: oklch(0.985 0 0);
  --primary: oklch(0.922 0 0);
  --ring: oklch(0.556 0 0);
}

@layer base {
  * {
    @apply border-border outline-ring/50;
  }
  body {
    @apply bg-background text-foreground;
  }
}`,
    });
    expect(result).toEqual({
      tokens: {
        light: {
          "--color-background": "oklch(1 0 0)",
          "--color-foreground": "oklch(0.145 0 0)",
          "--color-primary": "oklch(0.205 0 0)",
          "--color-ring": "oklch(0.708 0 0)",
          "--radius-sm": "calc(var(--radius-lg) - 4px)",
          "--radius-md": "calc(var(--radius-lg) - 2px)",
          "--radius-lg": "0.625rem",
          "--radius-xl": "calc(var(--radius-lg) + 4px)",
        },
        dark: {
          "--color-background": "oklch(0.145 0 0)",
          "--color-foreground": "oklch(0.985 0 0)",
          "--color-primary": "oklch(0.922 0 0)",
          "--color-ring": "oklch(0.556 0 0)",
        },
      },
      ignored: [
        "--font-sans (references --font-geist-sans)",
        "--color-sidebar-ring",
        "--sidebar-ring",
      ],
    });
  });

  test("a tweakcn export keeps colors, fonts and radius, and ignores shadows and tracking", () => {
    const result = importThemeTokens({
      format: "css",
      css: `:root {
  --background: oklch(0.9911 0 0);
  --primary: oklch(0.4365 0.1044 156.7556);
  --sidebar: oklch(0.9911 0 0);
  --font-sans: Outfit, sans-serif;
  --font-serif: ui-serif, Georgia, Cambria, "Times New Roman", Times, serif;
  --font-mono: monospace;
  --radius: 0.5rem;
  --shadow-2xs: 0px 1px 3px 0px hsl(0 0% 0% / 0.09);
  --tracking-normal: 0.025em;
  --spacing: 0.25rem;
}

.dark {
  --background: oklch(0.1822 0 0);
  --primary: oklch(0.4365 0.1044 156.7556);
  --font-sans: Outfit, sans-serif;
}

@theme inline {
  --color-background: var(--background);
  --color-primary: var(--primary);
  --color-sidebar: var(--sidebar);
  --font-sans: var(--font-sans);
  --font-mono: var(--font-mono);
  --font-serif: var(--font-serif);
  --radius-lg: var(--radius);
  --shadow-2xs: var(--shadow-2xs);
  --tracking-tighter: calc(var(--tracking-normal) - 0.05em);
}

body {
  letter-spacing: var(--tracking-normal);
}`,
    });
    expect(result).toEqual({
      tokens: {
        light: {
          "--color-background": "oklch(0.9911 0 0)",
          "--color-primary": "oklch(0.4365 0.1044 156.7556)",
          "--font-sans": "Outfit, sans-serif",
          "--font-mono": "monospace",
          "--radius-sm": "calc(0.5rem - 4px)",
          "--radius-md": "calc(0.5rem - 2px)",
          "--radius-lg": "0.5rem",
          "--radius-xl": "calc(0.5rem + 4px)",
        },
        dark: {
          "--color-background": "oklch(0.1822 0 0)",
          "--color-primary": "oklch(0.4365 0.1044 156.7556)",
          "--font-sans": "Outfit, sans-serif",
        },
      },
      ignored: [
        "--sidebar",
        "--font-serif",
        "--shadow-2xs",
        "--tracking-normal",
        "--spacing",
        "--color-sidebar",
        "--tracking-tighter",
      ],
    });
  });
});

describe("importThemeTokens: unsafe values", () => {
  test("rejects external image functions in token maps and CSS blocks", () => {
    for (const value of [
      'image-set("https://example.com/track.png" 1x)',
      'IMAGE-SET("https://example.com/track.png" 1x)',
      '-webkit-image-set("https://example.com/track.png" 1x)',
      'image("https://example.com/track.png")',
      'src("https://example.com/track.png")',
      'cross-fade(image-set("https://example.com/track.png" 1x), red, 50%)',
    ]) {
      for (const input of [
        { light: { "--color-surface": value } },
        { format: "css" as const, css: `:root { --color-surface: ${value}; }` },
      ]) {
        expect(importError(input).message).toContain("value must not contain");
      }
    }
  });

  const unsafe = [
    "red; color: blue",
    "red{",
    "red}",
    "<b>",
    "a > b",
    "\\72 ed",
    "red\nblue",
    "red\tblue",
    "url(https://example.com/x.png)",
    "URL(x)",
    "expression(alert(1))",
    "@import 'x.css'",
    "javascript:alert(1)",
    "red /* note",
    "",
    "   ",
    "x".repeat(201),
    "oklch(0.5 0.2 30",
    "oklch(0.5 0.2 30))",
    '"Inter, sans-serif',
  ];

  for (const value of unsafe) {
    test(`throws for ${JSON.stringify(value.slice(0, 40))}`, () => {
      const error = importError({ light: { primary: value } });
      expect(error.name).toBe("ThemeImportError");
      expect(error.message).toContain('"primary"');
    });
  }
});
