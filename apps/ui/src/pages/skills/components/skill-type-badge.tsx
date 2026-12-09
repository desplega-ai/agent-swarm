import { Globe, Tag, User } from "lucide-react";
import { Badge } from "@/components/ui/badge";

export function SkillTypeBadge({ type }: { type: string }) {
  if (type === "remote") {
    return (
      <Badge
        variant="outline"
        size="tag"
        className="border-status-info/30 bg-status-info/10 text-status-info-strong"
      >
        <Globe aria-hidden="true" />
        {type}
      </Badge>
    );
  }

  if (type === "personal") {
    return (
      <Badge
        variant="outline"
        size="tag"
        className="border-status-neutral/30 bg-status-neutral/10 text-status-neutral-strong"
      >
        <User aria-hidden="true" />
        {type}
      </Badge>
    );
  }

  return (
    <Badge variant="outline" size="tag">
      <Tag aria-hidden="true" />
      {type}
    </Badge>
  );
}
