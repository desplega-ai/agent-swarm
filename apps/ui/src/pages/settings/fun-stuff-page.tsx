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
      <PageHeader title="Fun stuff" />
      {access === "loading" ? (
        <Skeleton className="h-24 w-full rounded-xl" />
      ) : access === "allowed" ? (
        <Card>
          <CardHeader>
            <CardTitle>Swarm Wrapped {year}</CardTitle>
            <CardDescription>
              What your swarm did this year, with a receipt to share.
            </CardDescription>
            <CardAction>
              <Button asChild size="sm">
                <Link to={`/wrapped/${year}`}>Open Wrapped</Link>
              </Button>
            </CardAction>
          </CardHeader>
        </Card>
      ) : (
        <AccessNote access={access} />
      )}
    </div>
  );
}
