import { useModelProfiles } from "@/api/hooks/use-model-profiles";
import { useSwarmModelGroups } from "@/api/hooks/use-swarm-model-groups";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type ModelPick, modelPickValue, parseModelPick } from "@/lib/model-pick";

export type { ModelPick };

/**
 * Picks a model group or a model profile, resolved when each fired task is
 * claimed. The server refuses either beside `model`/`modelTier`, so the forms
 * clear those on a pick.
 */
export function ModelPickSelect({
  value,
  onChange,
}: {
  value: ModelPick;
  onChange: (pick: ModelPick) => void;
}) {
  const { data: groups } = useSwarmModelGroups();
  const { data: profiles } = useModelProfiles();
  return (
    <Select value={modelPickValue(value)} onValueChange={(v) => onChange(parseModelPick(v))}>
      <SelectTrigger aria-label="Model group or profile">
        <SelectValue placeholder="None" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="_none">None</SelectItem>
        {groups?.length ? (
          <SelectGroup>
            <SelectLabel>Groups</SelectLabel>
            {groups.map((group) => (
              <SelectItem key={group.name} value={`group:${group.name}`}>
                {group.name}
              </SelectItem>
            ))}
          </SelectGroup>
        ) : null}
        {profiles?.length ? (
          <SelectGroup>
            <SelectLabel>Profiles</SelectLabel>
            {profiles.map((profile) => (
              <SelectItem key={profile.name} value={`profile:${profile.name}`}>
                {profile.name}
                <span className="ml-1 text-muted-foreground">{profile.harness}</span>
              </SelectItem>
            ))}
          </SelectGroup>
        ) : null}
      </SelectContent>
    </Select>
  );
}
