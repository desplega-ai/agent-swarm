import { ImageWithFallback } from "@/components/shared/image-with-fallback";
import { cn } from "@/lib/utils";
import { isLightColor, packageCoverSrc, packageIconSrc, useIconColor } from "./icon-color";
import { type MarketplacePackage, packageHue } from "./marketplace-data";

/** What the icon and the cover need to know. */
type PackageLook = Pick<MarketplacePackage, "name" | "category" | "icon" | "origin" | "listed">;

/** An image of a registry listing. It can also be a path inside the extension: that has no URL. */
function listedImage(ref: string | undefined): string | undefined {
  return ref && /^https?:\/\//i.test(ref) ? ref : undefined;
}

/**
 * The built-in art belongs to the catalog entry. Other content under the same name does not get
 * it: a registry extension has the art of its own listing.
 */
function iconSrcOf(pkg: PackageLook): string | undefined {
  return pkg.origin === "built-in" ? packageIconSrc(pkg.name) : listedImage(pkg.listed?.icon);
}

export function coverSrcOf(pkg: PackageLook): string | undefined {
  return pkg.origin === "built-in" ? packageCoverSrc(pkg.name) : listedImage(pkg.listed?.cover);
}

/** The category color behind a glyph icon, and a darker one behind a cover without an image. */
const iconColor = (hue: number) => `oklch(0.5 0.16 ${hue})`;
const coverColor = (hue: number) => `oklch(0.32 0.09 ${hue})`;

const ICON_SIZES = {
  sm: "size-8 rounded-lg [&>svg]:size-4",
  md: "size-10 rounded-[10px] [&>svg]:size-5",
  lg: "size-12 rounded-xl [&>svg]:size-6",
  xl: "size-16 rounded-2xl [&>svg]:size-8",
};

/**
 * The app icon of an extension: its image, or a glyph tile on the category color when the extension
 * has no image.
 */
export function PackageIcon({
  pkg,
  size = "md",
  className,
}: {
  pkg: PackageLook;
  size?: keyof typeof ICON_SIZES;
  className?: string;
}) {
  const Icon = pkg.icon;
  return (
    <ImageWithFallback
      src={iconSrcOf(pkg)}
      alt=""
      className={cn(
        "shrink-0 object-cover shadow-sm ring-1 ring-inset ring-white/10",
        ICON_SIZES[size],
        className,
      )}
      fallback={
        <div
          aria-hidden="true"
          className={cn(
            "flex shrink-0 items-center justify-center text-white shadow-sm ring-1 ring-inset ring-white/20",
            ICON_SIZES[size],
            className,
          )}
          style={{ background: iconColor(packageHue(pkg)) }}
        >
          <Icon strokeWidth={1.75} />
        </div>
      }
    />
  );
}

/** The cover of an extension: its image, or its icon on its colors when it has none. */
export function Cover({
  pkg,
  active = false,
  className,
}: {
  pkg: PackageLook;
  /** The card is hovered or focused: the image comes a little closer. */
  active?: boolean;
  className?: string;
}) {
  const cover = useCoverLook(pkg);
  return (
    <div
      aria-hidden="true"
      className={cn(
        "relative flex aspect-video items-center justify-center overflow-hidden",
        className,
      )}
      style={cover.style}
    >
      <ImageWithFallback
        src={coverSrcOf(pkg)}
        alt=""
        loading="lazy"
        className={cn(
          "size-full object-cover transition-transform duration-500 ease-snappy motion-reduce:transition-none",
          active && "scale-105",
        )}
        fallback={<PackageIcon pkg={pkg} size="xl" />}
      />
    </div>
  );
}

export interface CoverLook {
  style: { background: string };
  /** The background is light: text on it must be dark. */
  light: boolean;
}

/**
 * The background of a banner or a cover of the extension: the color of its icon. An extension with
 * no icon image gets a dark shade of its category color.
 */
export function useCoverLook(pkg: PackageLook | undefined): CoverLook {
  const color = useIconColor(pkg ? iconSrcOf(pkg) : undefined);
  if (color) return { style: { background: color }, light: isLightColor(color) };
  return { style: { background: coverColor(pkg ? packageHue(pkg) : 70) }, light: false };
}
