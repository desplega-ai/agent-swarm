import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AlertCircle, ArrowDown, ArrowUp, GripVertical, Info, Plus, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ModelsApiError } from "@/api/client";
import { useSaveModelGroup } from "@/api/hooks/use-swarm-model-groups";
import type { ModelProfile, SwarmModelGroup } from "@/api/types";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { SettingsRow } from "@/components/ui/settings-row";
import { HARNESS_LABEL } from "@/lib/agent-runtime-models";
import { PROFILE_HARNESSES, PROFILE_NAME_PATTERN } from "@/lib/model-profile-form";
import { errorProps, FieldError } from "../runtime-pool-fields";

/** The API's cap (`MAX_MODEL_GROUP_MEMBERS`). */
const MAX_MEMBERS = 20;

function MemberRow({
  name,
  index,
  count,
  profile,
  onMove,
  onRemove,
}: {
  name: string;
  index: number;
  count: number;
  profile: ModelProfile | undefined;
  onMove: (to: number) => void;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } =
    useSortable({ id: name });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className="flex items-center gap-1.5 bg-background px-2 py-1.5"
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        className="cursor-grab touch-none text-muted-foreground"
        aria-label={`Drag ${name}`}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="h-4 w-4" />
      </button>
      <span className="w-5 text-xs text-muted-foreground tabular-nums">{index + 1}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-mono text-xs">{name}</span>
        {/* The chip sits on the model line, so a phone row keeps the whole name. */}
        {profile ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <Badge variant="outline" size="tag">
              {HARNESS_LABEL[profile.harness] ?? profile.harness}
            </Badge>
            <span className="truncate font-mono text-xs text-muted-foreground">
              {profile.model}
            </span>
          </span>
        ) : null}
      </span>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="h-8 w-8"
        aria-label={`Move ${name} up`}
        disabled={index === 0}
        onClick={() => onMove(index - 1)}
      >
        <ArrowUp className="h-4 w-4" />
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="h-8 w-8"
        aria-label={`Move ${name} down`}
        disabled={index === count - 1}
        onClick={() => onMove(index + 1)}
      >
        <ArrowDown className="h-4 w-4" />
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="h-8 w-8"
        aria-label={`Remove ${name}`}
        onClick={onRemove}
      >
        <X className="h-4 w-4" />
      </Button>
    </li>
  );
}

/** Create or edit one model group. The name is fixed after create. */
export function GroupDialog({
  group,
  profiles,
  onOpenChange,
  onForbidden,
}: {
  /** Null to create. */
  group: SwarmModelGroup | null;
  /** Every profile, for the member picker. */
  profiles: ModelProfile[];
  onOpenChange: (open: boolean) => void;
  /** A 403: this caller may not write groups. */
  onForbidden: () => void;
}) {
  const save = useSaveModelGroup();
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [members, setMembers] = useState<string[]>(group?.members ?? []);
  const [showErrors, setShowErrors] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const byName = new Map(profiles.map((profile) => [profile.name, profile]));
  const addOptions = profiles.filter((profile) => !members.includes(profile.name));
  const covered = new Set(members.map((member) => byName.get(member)?.harness));
  const uncovered = PROFILE_HARNESSES.filter((harness) => !covered.has(harness));

  const trimmedName = name.trim();
  const nameError = group
    ? null
    : !trimmedName
      ? "Enter a name."
      : !PROFILE_NAME_PATTERN.test(trimmedName)
        ? "Use lowercase letters, digits, '.', '_' or '-' (100 at most)."
        : null;
  const membersError = members.length === 0 ? "Add at least one member." : null;
  const shown = (message: string | null) => (showErrors ? (message ?? undefined) : undefined);

  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    setMembers((current) =>
      arrayMove(current, current.indexOf(String(active.id)), current.indexOf(String(over.id))),
    );
  }

  function submit() {
    setShowErrors(true);
    setError(null);
    if (nameError || membersError) return;
    const nextDescription = description.trim() || null;
    const input = group
      ? {
          create: false,
          name: group.name,
          members: members.join("\n") === group.members.join("\n") ? undefined : members,
          description: nextDescription === group.description ? undefined : nextDescription,
        }
      : { create: true, name: trimmedName, description: nextDescription, members };
    if (!input.create && !input.members && input.description === undefined) {
      onOpenChange(false);
      return;
    }
    save.mutate(input, {
      onSuccess: () => {
        toast.success(`${group ? "Saved" : "Created"} ${input.name}`);
        onOpenChange(false);
      },
      onError: (err) => {
        // A 403 closes this dialog (the tab turns read-only), so the reason goes to a toast.
        if (err instanceof ModelsApiError && err.status === 403) {
          toast.error(err.message);
          onForbidden();
          return;
        }
        setError(err.message);
      },
    });
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{group ? `Edit ${group.name}` : "New model group"}</DialogTitle>
          <DialogDescription>
            A group is an ordered list of profiles, first preferred. A task on the group runs the
            first member its agent's harness can run.
          </DialogDescription>
        </DialogHeader>
        <form
          className="max-h-[65vh] space-y-4 overflow-y-auto pr-1"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <SettingsRow
            label="Name"
            htmlFor="group-name"
            required={!group}
            helper={group ? "Fixed after create." : "Groups and profiles share one name space."}
          >
            <Input
              id="group-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={Boolean(group)}
              autoFocus={!group}
              {...errorProps("group-name", shown(nameError))}
            />
            <FieldError fieldId="group-name" message={shown(nameError)} />
          </SettingsRow>
          <SettingsRow label="Description" htmlFor="group-description">
            <Input
              id="group-description"
              value={description}
              maxLength={500}
              onChange={(event) => setDescription(event.target.value)}
            />
          </SettingsRow>
          <SettingsRow
            label="Members"
            required
            helper="Drag or use the arrows to reorder. Any harness; each profile once."
          >
            {members.length > 0 ? (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={onDragEnd}
              >
                <SortableContext items={members} strategy={verticalListSortingStrategy}>
                  <ol
                    aria-label="Members"
                    className="divide-y divide-border-subtle overflow-hidden rounded-md border border-border"
                  >
                    {members.map((member, index) => (
                      <MemberRow
                        key={member}
                        name={member}
                        index={index}
                        count={members.length}
                        profile={byName.get(member)}
                        onMove={(to) => setMembers((current) => arrayMove(current, index, to))}
                        onRemove={() =>
                          setMembers((current) => current.filter((other) => other !== member))
                        }
                      />
                    ))}
                  </ol>
                </SortableContext>
              </DndContext>
            ) : null}
            {members.length < MAX_MEMBERS && addOptions.length > 0 ? (
              <Select value="" onValueChange={(value) => setMembers([...members, value])}>
                <SelectTrigger className="w-full" aria-label="Add member">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <Plus className="h-4 w-4" />
                    Add member
                  </span>
                </SelectTrigger>
                {/* Popper: item-aligned has no selected item to align to and opens off screen. */}
                <SelectContent position="popper">
                  {addOptions.map((profile) => (
                    <SelectItem key={profile.id} value={profile.name}>
                      {profile.name}
                      <span className="ml-2 text-xs text-muted-foreground">
                        {HARNESS_LABEL[profile.harness] ?? profile.harness}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            <FieldError fieldId="group-members" message={shown(membersError)} />
            {members.length > 0 && uncovered.length > 0 ? (
              <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                No member runs on {uncovered.map((h) => HARNESS_LABEL[h] ?? h).join(", ")}: an agent
                on that harness cannot run this group.
              </p>
            ) : null}
          </SettingsRow>
          {error ? (
            <AlertCallout tone="error" icon={AlertCircle}>
              {error}
            </AlertCallout>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? "Saving…" : group ? "Save" : "Create group"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
