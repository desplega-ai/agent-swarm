import type { ReactElement, SVGProps } from "react";
import type { ProviderIconKey } from "@/lib/agent-runtime-models";
import { cn } from "@/lib/utils";
import { AmpMark } from "./amp-mark";

type IconProps = Omit<SVGProps<SVGSVGElement>, "viewBox" | "fill" | "xmlns" | "children">;

const ICON_BASE: SVGProps<SVGSVGElement> = {
  fill: "currentColor",
  fillRule: "evenodd",
  viewBox: "0 0 24 24",
  xmlns: "http://www.w3.org/2000/svg",
  "aria-hidden": true,
  focusable: false,
};

function AnthropicIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      <path d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z" />
    </svg>
  );
}

function OpenAIIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
    </svg>
  );
}

function OpenRouterIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      <path d="M16.804 1.957l7.22 4.105v.087L16.73 10.21l.017-2.117-.821-.03c-1.059-.028-1.611.002-2.268.11-1.064.175-2.038.577-3.147 1.352L8.345 11.03c-.284.195-.495.336-.68.455l-.515.322-.397.234.385.23.53.338c.476.314 1.17.796 2.701 1.866 1.11.775 2.083 1.177 3.147 1.352l.3.045c.694.091 1.375.094 2.825.033l.022-2.159 7.22 4.105v.087L16.589 22l.014-1.862-.635.022c-1.386.042-2.137.002-3.138-.162-1.694-.28-3.26-.926-4.881-2.059l-2.158-1.5a21.997 21.997 0 00-.755-.498l-.467-.28a55.927 55.927 0 00-.76-.43C2.908 14.73.563 14.116 0 14.116V9.888l.14.004c.564-.007 2.91-.622 3.809-1.124l1.016-.58.438-.274c.428-.28 1.072-.726 2.686-1.853 1.621-1.133 3.186-1.78 4.881-2.059 1.152-.19 1.974-.213 3.814-.138l.02-1.907z" />
    </svg>
  );
}

function AmazonBedrockIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      {/* Three stacked strata — evokes a bedrock/foundation layer stack. */}
      <path d="M4 4.5h16a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1zm0 6h16a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1zm0 6h16a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1z" />
    </svg>
  );
}

function NanIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      {/* A number sign struck through: "not a number". */}
      <rect x="7" y="3" width="2" height="18" rx="1" />
      <rect x="15" y="3" width="2" height="18" rx="1" />
      <rect x="3" y="7" width="18" height="2" rx="1" />
      <rect x="3" y="15" width="18" height="2" rx="1" />
      <rect x="11" y="-1.5" width="2" height="27" rx="1" transform="rotate(45 12 12)" />
    </svg>
  );
}

function HelmcodeIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      {/* A ship's wheel: evokes a helm. */}
      <path d="M12 4.5a7.5 7.5 0 1 1 0 15a7.5 7.5 0 1 1 0-15zm0 2.2a5.3 5.3 0 1 0 0 10.6a5.3 5.3 0 1 0 0-10.6z" />
      <circle cx="12" cy="12" r="2.5" />
      <rect x="11" y="1" width="2" height="22" rx="1" />
      <rect x="11" y="1" width="2" height="22" rx="1" transform="rotate(45 12 12)" />
      <rect x="11" y="1" width="2" height="22" rx="1" transform="rotate(90 12 12)" />
      <rect x="11" y="1" width="2" height="22" rx="1" transform="rotate(135 12 12)" />
    </svg>
  );
}

// Z.ai logo mark: the glyph of Z.ai's published brand asset
// (public/provider-logos/zai.svg), drawn in currentColor.
function ZaiCodingPlanIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      <path d="M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z" />
    </svg>
  );
}

function IoNetIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      {/* Initials "io" fallback mark — no official brand glyph in the icon set. */}
      <rect x="4" y="5" width="2.5" height="14" rx="1" />
      <path d="M14.5 5a7 7 0 1 1 0 14a7 7 0 1 1 0-14zm0 2.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9z" />
    </svg>
  );
}

function VercelIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      <path d="M12 3 24 24H0L12 3z" />
    </svg>
  );
}

function GoogleIcon(props: IconProps) {
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, provider label provides accessible name
    <svg aria-hidden {...ICON_BASE} {...props}>
      <path d="M23 12.245c0-.905-.075-1.565-.236-2.25h-10.54v4.083h6.186c-.124 1.014-.797 2.542-2.294 3.569l-.021.136 3.332 2.53.23.022C21.779 18.417 23 15.593 23 12.245z" />
      <path d="M12.225 23c3.03 0 5.574-.978 7.433-2.665l-3.542-2.688c-.948.648-2.22 1.1-3.891 1.1a6.745 6.745 0 01-6.386-4.572l-.132.011-3.465 2.628-.045.124C4.043 20.531 7.835 23 12.225 23z" />
      <path d="M5.84 14.175A6.65 6.65 0 015.463 12c0-.758.138-1.491.361-2.175l-.006-.147-3.508-2.67-.115.054A10.831 10.831 0 001 12c0 1.772.436 3.447 1.197 4.938l3.642-2.763z" />
      <path d="M12.225 5.253c2.108 0 3.529.892 4.34 1.638l3.167-3.031C17.787 2.088 15.255 1 12.225 1 7.834 1 4.043 3.469 2.197 7.062l3.63 2.763a6.77 6.77 0 016.398-4.572z" />
    </svg>
  );
}

const ICON_BY_PROVIDER: Record<ProviderIconKey, (p: IconProps) => ReactElement> = {
  anthropic: AnthropicIcon,
  google: GoogleIcon,
  openai: OpenAIIcon,
  openrouter: OpenRouterIcon,
  vercel: VercelIcon,
  "amazon-bedrock": AmazonBedrockIcon,
  amp: AmpMark,
  nan: NanIcon,
  helmcode: HelmcodeIcon,
  "zai-coding-plan": ZaiCodingPlanIcon,
  "io-net": IoNetIcon,
};

export interface ProviderIconProps extends IconProps {
  provider: ProviderIconKey | null | undefined;
}

export function ProviderIcon({ provider, className, ...rest }: ProviderIconProps) {
  if (!provider) return null;
  const Icon = ICON_BY_PROVIDER[provider];
  if (!Icon) return null;
  return <Icon className={cn("h-3.5 w-3.5 shrink-0 opacity-80", className)} {...rest} />;
}
