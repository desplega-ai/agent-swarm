import { Link } from "react-router-dom";
import { type MarketplacePackage, relatedPackages } from "./marketplace-data";
import { packageHref, usePackageLinkState } from "./marketplace-nav";
import { OriginBadge, StatusBadge } from "./package-parts";
import { Cover, PackageIcon } from "./package-visuals";
import { Block } from "./page-block";

/** The other extensions that fit this one, at the end of the extension page. */
export function RelatedPackages({
  pkg,
  packages,
}: {
  pkg: MarketplacePackage;
  packages: MarketplacePackage[];
}) {
  const linkState = usePackageLinkState();
  const related = relatedPackages(pkg, packages);
  if (related.length === 0) return null;
  return (
    <div className="@container mt-4 border-t border-border pt-8">
      <Block title="Related extensions">
        <p className="-mt-2 text-xs leading-5 text-muted-foreground">
          Other extensions that fit this one.
        </p>
        {/* By the width of this block: two small cards in a row on a phone, four on a desktop. */}
        <ul className="mt-1 grid grid-cols-2 gap-3 @2xl:grid-cols-4">
          {related.map((entry) => (
            <li key={entry.name} className="min-w-0">
              <Link
                to={packageHref(entry.name)}
                state={linkState}
                className="group flex h-full flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-sm outline-none transition-[transform,border-color,box-shadow] duration-200 ease-snappy hover:-translate-y-0.5 hover:border-primary/60 hover:shadow-md hover:ring-2 hover:ring-primary/20 focus-visible:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/20 motion-reduce:transition-none motion-reduce:hover:translate-y-0"
              >
                <Cover pkg={entry} className="border-b border-border/60" />
                <div className="flex flex-1 flex-col gap-2.5 p-3">
                  <div className="flex items-start gap-2.5">
                    <PackageIcon pkg={entry} size="sm" />
                    <span className="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-4 group-hover:text-primary">
                      {entry.title}
                    </span>
                  </div>
                  <span className="mt-auto flex">
                    {entry.installed ? <StatusBadge pkg={entry} /> : <OriginBadge pkg={entry} />}
                  </span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      </Block>
    </div>
  );
}
