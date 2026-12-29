import { CheckCircle } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { useInstallRemoteSkill } from "@/api/hooks/use-skills";
import { Button } from "@/components/ui/button";
import type { RecommendedSkill } from "@/lib/integrations-catalog";

/**
 * The skills an integration needs on specific agent roles, under its fields.
 *
 * A template skill with `templateRepo` installs from here through
 * `skill-install-remote`. A skill that is only in the registry links to the
 * Skills page. A skill flagged `installOnSetup` installs when the parent form
 * is saved for the first time.
 */
export function RecommendedSkillsSection({
  recommendedSkills,
}: {
  recommendedSkills: RecommendedSkill[];
}) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold">Recommended skills</h2>
      <ul className="divide-y divide-border-subtle">
        {recommendedSkills.map((rs) => (
          <RecommendedSkillRow key={rs.name} recommended={rs} />
        ))}
      </ul>
    </section>
  );
}

function RecommendedSkillRow({ recommended }: { recommended: RecommendedSkill }) {
  const installRemote = useInstallRemoteSkill();
  const [installed, setInstalled] = useState(false);

  async function handleInstall() {
    if (!recommended.templateRepo) return;
    try {
      await installRemote.mutateAsync({
        sourceRepo: recommended.templateRepo,
        sourcePath: recommended.templatePath,
      });
      setInstalled(true);
      toast.success(`Skill "${recommended.name}" installed successfully.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Install failed";
      toast.error(`Failed to install "${recommended.name}": ${msg}`);
    }
  }

  const canInstallRemote = recommended.source === "template" && !!recommended.templateRepo;
  const source =
    recommended.templateRepo && recommended.templatePath
      ? `From ${recommended.templateRepo}/${recommended.templatePath}`
      : undefined;

  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1">
        <code className="font-mono text-xs" title={source}>
          {recommended.name}
        </code>
        <p className="text-xs text-muted-foreground">
          {recommended.reason}
          {recommended.installOnSetup ? " Installs when you save this form." : null}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {recommended.roles.map((role) =>
          installed ? (
            <span
              key={role}
              className="inline-flex items-center gap-1 text-xs text-status-success-strong"
            >
              <CheckCircle className="size-3.5" aria-hidden="true" />
              Installed on {role}
            </span>
          ) : canInstallRemote ? (
            <Button
              key={role}
              type="button"
              size="sm"
              variant="outline"
              status={installRemote.isPending ? "loading" : "idle"}
              onClick={handleInstall}
              aria-label={`Install ${recommended.name} on ${role}`}
            >
              Install on {role}
            </Button>
          ) : (
            <Button key={role} asChild size="sm" variant="outline">
              <Link to="/skills" aria-label={`Install ${recommended.name} on ${role} from Skills`}>
                Install on {role}
              </Link>
            </Button>
          ),
        )}
      </div>
    </li>
  );
}
