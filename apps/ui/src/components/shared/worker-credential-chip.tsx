import type { WorkerCredential } from "@/api/types";
import { Badge } from "@/components/ui/badge";

/** The one name of each worker credential kind, for the chip and the dialog behind it. */
export const WORKER_CREDENTIAL_LABEL: Record<WorkerCredential["kind"], string> = {
  worker_token: "Own token",
  shared_key: "Shared key",
  runtime_token: "Pool token",
  unknown: "Unknown until restart",
};

/** Which credential a worker uses. Neutral in every state: the shared key is a supported setup. */
export function WorkerCredentialChip({ kind }: { kind: WorkerCredential["kind"] }) {
  return (
    <Badge variant="outline" size="tag" className="text-muted-foreground">
      {WORKER_CREDENTIAL_LABEL[kind]}
    </Badge>
  );
}
