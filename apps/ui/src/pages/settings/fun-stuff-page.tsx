import { ArrowRight, Gift } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { AccessNote } from "@/pages/wrapped/access-note";
import { useWrappedAccess, wrappedYear } from "@/pages/wrapped/data/access";

/**
 * Settings › Fun stuff: extras that change nothing about how the swarm runs.
 * Swarm Wrapped lives here all year; the header button shows only in its
 * season, until the viewer hides it.
 */
export default function FunStuffPage() {
  const access = useWrappedAccess();
  const year = wrappedYear(new Date());

  return (
    <div className="flex flex-col gap-4 sm:gap-6">
      <PageHeader
        title="Fun stuff"
        description="Extras. Nothing here changes how the swarm runs."
      />
      {access === "loading" ? (
        <Skeleton className="h-28 w-full max-w-xl rounded-xl" />
      ) : access === "allowed" ? (
        <Card className="max-w-xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Gift className="size-4 text-muted-foreground" aria-hidden="true" />
              Swarm Wrapped {year}
            </CardTitle>
            <CardDescription>
              The year of your swarm as a story: the climb, the savings, the cast, and a receipt to
              share.
            </CardDescription>
            <CardAction>
              <Button asChild size="sm">
                <Link to={`/wrapped/${year}`}>
                  Open
                  <ArrowRight />
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
        </Card>
      ) : (
        <div className="max-w-xl">
          <AccessNote access={access} />
        </div>
      )}
    </div>
  );
}
