import { ArrowLeft, ExternalLink, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Streamdown } from "streamdown";
import "streamdown/styles.css";
import { useDeleteRepo, useRepo, useUpdateRepo } from "@/api/hooks/use-repos";
import type { RepoGuidelines, SwarmRepo } from "@/api/types";
import { useGitHubWebUrl } from "@/app/status-context";
import { BrandLogo } from "@/components/shared/brand-logo";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DetailPageBody,
  DetailPageRail,
  QuickStat,
  QuickStats,
} from "@/components/ui/detail-page-layout";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { githubHostOf, githubOrigin } from "@/lib/swarm-links";
import { formatSmartTime } from "@/lib/utils";

interface RepoFormData {
  url: string;
  name: string;
  clonePath: string;
  defaultBranch: string;
  autoClone: boolean;
  hooks: { enabled: boolean };
}

function RepoEditDialog({
  open,
  onOpenChange,
  repo,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repo: SwarmRepo;
  onSubmit: (data: RepoFormData) => void;
}) {
  const [form, setForm] = useState<RepoFormData>({
    url: repo.url,
    name: repo.name,
    clonePath: repo.clonePath,
    defaultBranch: repo.defaultBranch,
    autoClone: repo.autoClone,
    hooks: repo.hooks,
  });
  const githubWebUrl = useGitHubWebUrl();

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    onSubmit(form);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>Edit repo</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="repo-url">Repo URL</Label>
              <Input
                id="repo-url"
                placeholder={`${githubOrigin(githubWebUrl)}/org/repo`}
                value={form.url}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="repo-name">Name</Label>
              <Input
                id="repo-name"
                placeholder="my-repo"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="repo-clone-path">Clone path</Label>
              <Input
                id="repo-clone-path"
                placeholder="/workspace/personal/repos/my-repo"
                value={form.clonePath}
                onChange={(e) => setForm({ ...form, clonePath: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="repo-branch">Default branch</Label>
              <Input
                id="repo-branch"
                placeholder="main"
                value={form.defaultBranch}
                onChange={(e) => setForm({ ...form, defaultBranch: e.target.value })}
              />
            </div>
            <div className="flex items-center gap-2">
              <Switch
                id="repo-auto-clone"
                checked={form.autoClone}
                onCheckedChange={(checked) => setForm({ ...form, autoClone: checked })}
              />
              <Label htmlFor="repo-auto-clone">Auto-clone on worker start</Label>
            </div>
            <div className="flex items-center gap-2">
              <Switch
                id="repo-hooks-enabled"
                checked={form.hooks.enabled}
                onCheckedChange={(checked) => setForm({ ...form, hooks: { enabled: checked } })}
              />
              <Label htmlFor="repo-hooks-enabled">Install git hooks</Label>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit">Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function GuidelinesSection({ guidelines }: { guidelines: RepoGuidelines }) {
  const sections = [
    { title: "PR checks", items: guidelines.prChecks },
    { title: "Merge checks", items: guidelines.mergeChecks },
    { title: "Review guidelines", items: guidelines.review },
  ].filter((section) => section.items.length > 0);

  return (
    <div className="space-y-4">
      <p className="text-sm">
        {guidelines.allowMerge
          ? "Agents can merge pull requests."
          : "Agents cannot merge pull requests."}
      </p>

      {sections.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {sections.map((section) => (
            <Card key={section.title}>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold">{section.title}</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2">
                  {section.items.map((item, i) => (
                    <li key={i} className="text-sm">
                      <Streamdown>{item}</Streamdown>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function detectProvider(
  url: string,
  githubWebUrl: string,
): "github" | "gitlab" | "bitbucket" | null {
  if (url.includes("gitlab.com") || url.includes("gitlab.")) return "gitlab";
  if (url.includes("bitbucket.org")) return "bitbucket";
  if (url.includes("github.com") || url.includes(githubHostOf(githubWebUrl))) return "github";
  return null;
}

export default function RepoDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data: repo, isLoading } = useRepo(id!);
  const updateRepo = useUpdateRepo();
  const deleteRepo = useDeleteRepo();
  const [editOpen, setEditOpen] = useState(false);
  const githubWebUrl = useGitHubWebUrl();

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!repo) {
    return <p className="text-muted-foreground">Repo not found.</p>;
  }

  const provider = detectProvider(repo.url, githubWebUrl);

  function handleEditSubmit(data: RepoFormData) {
    updateRepo.mutate({ id: repo!.id, data });
  }

  function handleDelete() {
    deleteRepo.mutate(repo!.id, { onSuccess: () => navigate("/settings/repos") });
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-auto gap-4">
      <button
        type="button"
        onClick={() => navigate("/settings/repos")}
        className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground w-fit"
      >
        <ArrowLeft className="h-4 w-4" /> Back to Repos
      </button>

      <PageHeader
        className="shrink-0"
        title={
          <div className="flex min-w-0 items-center gap-2">
            {provider ? <BrandLogo src={`/integration-logos/${provider}.svg`} /> : null}
            <h1 className="break-all text-base font-semibold leading-snug max-sm:line-clamp-2">
              {repo.name}
            </h1>
          </div>
        }
        action={
          <>
            {/* Icon-only actions below sm so they never cover the name */}
            <Button
              size="sm"
              variant="outline"
              className="gap-1"
              aria-label="Edit repo"
              onClick={() => setEditOpen(true)}
            >
              <Pencil className="h-3.5 w-3.5" /> <span className="hidden sm:inline">Edit</span>
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  size="sm"
                  variant="destructive-outline"
                  className="gap-1"
                  aria-label="Delete repo"
                >
                  <Trash2 className="h-3.5 w-3.5" />{" "}
                  <span className="hidden sm:inline">Delete</span>
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete this repo?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This removes <strong>{repo.name}</strong> from the swarm. This action cannot be
                    undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction variant="destructive" onClick={handleDelete}>
                    Delete
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        }
      />

      <DetailPageBody
        main={
          repo.guidelines ? (
            <GuidelinesSection guidelines={repo.guidelines} />
          ) : (
            <p className="text-sm text-muted-foreground">This repo has no guidelines.</p>
          )
        }
        rail={
          <DetailPageRail>
            <QuickStats>
              {/* Label column hugs, the long value takes the rest and ellipsizes */}
              <QuickStat
                label="URL"
                className="grid-cols-[auto_minmax(0,1fr)]"
                value={
                  <a
                    href={repo.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={repo.url}
                    className="inline-flex min-w-0 max-w-full items-center gap-1 align-bottom text-primary hover:underline"
                  >
                    <span className="truncate">{repo.url}</span>
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                }
              />
              <QuickStat
                label="Clone path"
                className="grid-cols-[auto_minmax(0,1fr)]"
                value={<span title={repo.clonePath}>{repo.clonePath}</span>}
                mono
              />
              <QuickStat
                label="Default branch"
                className="grid-cols-[auto_minmax(0,1fr)]"
                value={<span title={repo.defaultBranch}>{repo.defaultBranch}</span>}
                mono
              />
              <QuickStat label="Created" value={formatSmartTime(repo.createdAt)} />
              <QuickStat label="Auto-clone" value={repo.autoClone ? "On" : "Off"} />
              <QuickStat label="Git hooks" value={repo.hooks.enabled ? "On" : "Off"} />
            </QuickStats>
          </DetailPageRail>
        }
      />

      <RepoEditDialog
        key={repo.id}
        open={editOpen}
        onOpenChange={setEditOpen}
        repo={repo}
        onSubmit={handleEditSubmit}
      />
    </div>
  );
}
