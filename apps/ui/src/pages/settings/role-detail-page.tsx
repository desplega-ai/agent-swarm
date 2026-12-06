import { AlertCircle, ArrowLeft, Info, Plus, Save, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import {
  useCreateRbacRole,
  useDeleteRbacRole,
  useRbacRoles,
  useUpdateRbacRole,
} from "@/api/hooks/use-rbac-roles";
import type { RbacArea, RbacRole } from "@/api/types";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { ChipButton } from "@/components/shared/suggestion-chips";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertCallout } from "@/components/ui/alert-callout";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DetailPageBody } from "@/components/ui/detail-page-layout";
import { DefinitionList, InfoRow } from "@/components/ui/info-row";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { SettingsRow } from "@/components/ui/settings-row";
import { Textarea } from "@/components/ui/textarea";
import {
  accessFromPreset,
  accessFromRole,
  BLANK_PRESET,
  hasNoPage,
  MISSING_CATALOG,
  pageLabel,
  pagesText,
  peopleText,
  ROLE_PRESETS,
  ROLES_PATH,
  type RoleAccess,
} from "@/lib/rbac-roles";
import { RoleAccessGrid } from "./role-access-grid";
import { RolesGuard } from "./roles-guard";
import { errorProps, FieldError } from "./runtime-pool-fields";

interface RoleForm {
  name: string;
  description: string;
  access: RoleAccess;
}

const NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Both sides are built in catalog order, so a plain serialization compares them. */
function same<T>(a: T, b: T): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function BackButton() {
  return (
    <Button type="button" size="sm" variant="ghost" asChild>
      <Link to={ROLES_PATH} aria-label="Back to roles">
        <ArrowLeft className="h-4 w-4" />
        <span className="hidden sm:inline">Back</span>
      </Link>
    </Button>
  );
}

function VisibilityNote() {
  return (
    <AlertCallout tone="neutral" icon={Info} role="note">
      Hiding a page does not block the API. The server enforces permissions. Some reads stay open to
      every signed-in person: the people directory, tasks with no owner, and agent data.
    </AlertCallout>
  );
}

function roleSummary(role: RbacRole): string {
  const permissions = role.grantsAll
    ? "All permissions"
    : `${role.verbs.length} permission${role.verbs.length === 1 ? "" : "s"}`;
  return [peopleText(role.holders), pagesText(role), permissions].join(" · ");
}

function DeleteRole({ role }: { role: RbacRole }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const remove = useDeleteRbacRole(role.id);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        // The running delete reports its result in the dialog.
        if (remove.isPending) return;
        if (!next) remove.reset();
        setOpen(next);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button type="button" size="sm" variant="destructive-outline" aria-label="Delete role">
          <Trash2 className="h-4 w-4" />
          <span className="hidden sm:inline">Delete</span>
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {role.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {role.holders === 0
              ? "Nobody holds this role."
              : `${peopleText(role.holders)} ${role.holders === 1 ? "holds" : "hold"} this role. Give them another role first.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {remove.error ? (
          <AlertCallout tone="error" icon={AlertCircle}>
            {remove.error.message}
          </AlertCallout>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={remove.isPending}
            onClick={(event) => {
              // Keep the dialog open until the server answers.
              event.preventDefault();
              remove.mutate(undefined, {
                onSuccess: () => {
                  toast.success(`Deleted ${role.name}`);
                  void navigate(ROLES_PATH);
                },
              });
            }}
          >
            {remove.isPending ? "Deleting…" : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A built-in role: read-only, with its raw verbs. */
function BuiltinRole({ role }: { role: RbacRole }) {
  const pages = role.grantsAll
    ? "All pages"
    : role.sections.length === 0
      ? "None"
      : role.sections.map(pageLabel).join(", ");
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Role</CardTitle>
        </CardHeader>
        <CardContent>
          <DefinitionList>
            <InfoRow label="Name">{role.name}</InfoRow>
            <InfoRow label="Description">{role.description ?? "None"}</InfoRow>
          </DefinitionList>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Access</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <VisibilityNote />
          <DefinitionList>
            <InfoRow label="Pages">{pages}</InfoRow>
            <InfoRow label="Permissions">
              {role.grantsAll ? (
                "All permissions"
              ) : (
                <ul
                  aria-label="Permissions"
                  className="grid gap-x-6 gap-y-1 pt-1 font-mono text-xs sm:grid-cols-2"
                >
                  {role.verbs.map((verb) => (
                    <li key={verb} className="break-all">
                      {verb}
                    </li>
                  ))}
                </ul>
              )}
            </InfoRow>
          </DefinitionList>
        </CardContent>
      </Card>
    </div>
  );
}

function RoleEditor({ role, areas }: { role: RbacRole | null; areas: RbacArea[] }) {
  const navigate = useNavigate();
  const create = useCreateRbacRole();
  const update = useUpdateRbacRole(role?.id ?? "");
  // The draft holds unsaved edits, and the role as it was at the first edit.
  // Without one the form shows the polled role, so a background refetch never
  // overwrites an edit.
  const [draft, setDraft] = useState<{
    form: RoleForm;
    base: RoleForm;
    baseRole: RbacRole | null;
  } | null>(null);
  const [showErrors, setShowErrors] = useState(false);

  const stored: RoleForm = {
    name: role?.name ?? "",
    description: role?.description ?? "",
    access: role ? accessFromRole(role, areas) : accessFromPreset(BLANK_PRESET, areas),
  };
  const form = draft?.form ?? stored;
  const base = draft?.base ?? stored;
  const baseRole = draft ? draft.baseRole : role;
  const edit = (change: Partial<RoleForm>) =>
    setDraft({ base, baseRole, form: { ...form, ...change } });
  const descriptionChanged = form.description !== base.description;
  const accessChanged = !same(form.access, base.access);
  const dirty = descriptionChanged || accessChanged;
  const saving = create.isPending || update.isPending;
  // Another admin changed what this draft changes: a save would undo their write.
  const conflict =
    !saving &&
    ((descriptionChanged && stored.description !== base.description) ||
      (accessChanged && !same(stored.access, base.access)));

  const name = form.name.trim();
  const nameError =
    role || NAME_PATTERN.test(name)
      ? undefined
      : name
        ? "Use lowercase letters, digits and dashes. Start with a letter."
        : "Enter a name.";
  const shownNameError = showErrors ? nameError : undefined;
  // Only a new role or an access edit must keep a page per area. A stored
  // role can have none left (its only page, Debug, became admin-only), and a
  // description-only save must still work.
  const emptyAreas =
    !role || accessChanged ? areas.filter((area) => hasNoPage(form.access, area)) : [];
  const refusal = (create.error ?? update.error)?.message;
  const saveError =
    showErrors && emptyAreas.length > 0
      ? `Pick at least one page, or set None: ${emptyAreas.map((area) => area.label).join(", ")}.`
      : refusal === "role_changed"
        ? // The conflict notice says it once the fresh role is there.
          undefined
        : refusal;

  function save() {
    setShowErrors(true);
    if (saving || conflict || nameError || emptyAreas.length > 0) return;
    const description = form.description.trim() || null;
    const access = { areas: form.access.levels, sections: form.access.sections };
    if (!role) {
      create.mutate(
        { name, description, ...access },
        {
          onSuccess: (created) => {
            toast.success(`Created ${created.name}`);
            void navigate(`${ROLES_PATH}/${created.id}`, { replace: true });
          },
        },
      );
      return;
    }
    // Only what changed: an unsent field keeps its stored value.
    update.mutate(
      {
        ...(descriptionChanged && { description }),
        ...(accessChanged && {
          ...access,
          expected: { areas: baseRole?.areas ?? {}, sections: baseRole?.sections ?? [] },
        }),
      },
      {
        onSuccess: (saved) => {
          toast.success(`Saved ${saved.name}`);
          setDraft(null);
          setShowErrors(false);
        },
      },
    );
  }

  const header = (
    <PageHeader
      title={
        role ? (
          <span className="flex min-w-0 flex-wrap items-center gap-x-2">
            <Badge variant="outline" size="tag">
              {role.isBuiltin ? "Built-in" : "Custom"}
            </Badge>
            <span className="text-xs text-muted-foreground">{roleSummary(role)}</span>
            {dirty ? <span className="text-xs font-medium">Unsaved changes</span> : null}
          </span>
        ) : (
          "New role"
        )
      }
      description={role ? undefined : "Start from a preset, then set a level per area."}
      action={
        <div className="flex items-center gap-2">
          {/* Icon-only actions below sm, labels from sm up */}
          <BackButton />
          {role && !role.isBuiltin ? <DeleteRole role={role} /> : null}
          {role?.isBuiltin ? null : (
            <Button
              type="button"
              size="sm"
              onClick={save}
              disabled={saving || conflict || (role !== null && !dirty)}
              aria-label={role ? "Save role" : "Create role"}
            >
              {role ? <Save className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              <span className={role ? "hidden sm:inline" : undefined}>
                {saving ? "Saving…" : role ? "Save" : "Create role"}
              </span>
            </Button>
          )}
        </div>
      }
    />
  );

  const editor = (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      {conflict ? (
        <AlertCallout
          tone="warning"
          icon={AlertCircle}
          action={
            <Button type="button" size="xs" variant="outline" onClick={() => setDraft(null)}>
              Discard my changes
            </Button>
          }
        >
          Someone else changed this role while you edited it.
        </AlertCallout>
      ) : null}
      {saveError ? (
        <Alert variant="destructive">
          <AlertDescription>{saveError}</AlertDescription>
        </Alert>
      ) : null}
      <fieldset disabled={saving} className="min-w-0 space-y-4">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Role</CardTitle>
          </CardHeader>
          <CardContent className="space-y-5">
            <SettingsRow
              label="Name"
              htmlFor="role-name"
              required={!role}
              helper={role ? "The name cannot change." : undefined}
            >
              <Input
                id="role-name"
                value={form.name}
                onChange={(event) => {
                  // A new name makes the last server error stale.
                  create.reset();
                  update.reset();
                  edit({ name: event.target.value });
                }}
                placeholder="support-team"
                maxLength={40}
                disabled={role !== null}
                autoComplete="off"
                {...errorProps("role-name", shownNameError)}
              />
              <FieldError fieldId="role-name" message={shownNameError} />
            </SettingsRow>
            <SettingsRow label="Description" htmlFor="role-description">
              <Textarea
                id="role-description"
                rows={2}
                value={form.description}
                onChange={(event) => edit({ description: event.target.value })}
                placeholder="Who this role is for"
              />
            </SettingsRow>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Access</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {role ? null : (
              <fieldset className="flex flex-wrap gap-2">
                <legend className="sr-only">Preset</legend>
                {ROLE_PRESETS.map((preset) => {
                  const access = accessFromPreset(preset, areas);
                  return (
                    <ChipButton
                      key={preset.id}
                      pressed={same(access, form.access)}
                      onClick={() => edit({ access })}
                      className="pointer-coarse:min-h-9 pointer-coarse:px-4 pointer-coarse:text-sm"
                    >
                      {preset.label}
                    </ChipButton>
                  );
                })}
              </fieldset>
            )}
            <VisibilityNote />
            <RoleAccessGrid
              areas={areas}
              access={form.access}
              onChange={(access) => edit({ access })}
            />
          </CardContent>
        </Card>
      </fieldset>
    </form>
  );

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-6">
      {header}
      <DetailPageBody main={role?.isBuiltin ? <BuiltinRole role={role} /> : editor} />
    </div>
  );
}

/** A page that cannot render the editor: a missing role or a failed load. */
function RoleLoadProblem({ error }: { error?: string }) {
  return (
    <div className="flex flex-col flex-1 min-h-0 gap-6">
      <PageHeader
        title="Role"
        description={
          error
            ? "The role could not be loaded."
            : "This role does not exist. It may have been deleted."
        }
        action={<BackButton />}
      />
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

function RoleDetail() {
  const { id } = useParams<{ id: string }>();
  const roles = useRbacRoles();

  if (!roles.isFetchedAfterMount) return <PageSkeleton />;
  if (!roles.data?.areas) {
    return <RoleLoadProblem error={roles.error?.message ?? MISSING_CATALOG} />;
  }

  const role = roles.data.roles.find((candidate) => candidate.id === id) ?? null;
  if (id && !role) return <RoleLoadProblem />;

  // Remount on a different role (or create -> saved) so the draft resets.
  return <RoleEditor key={role?.id ?? "new"} role={role} areas={roles.data.areas} />;
}

/** Create (`/settings/roles/new`) or edit one role. A built-in role is read-only. */
export default function RoleDetailPage() {
  return (
    <RolesGuard>
      <RoleDetail />
    </RolesGuard>
  );
}
