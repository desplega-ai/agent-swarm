import type { Agent, AgentBedrockStatus, AgentCredStatus } from "@/api/types";
import { HarnessCell } from "@/components/shared/harness-cell";
import { MetaItems } from "@/components/shared/meta-items";
import { StatusIcon, type StatusTone } from "@/components/shared/status-icon";
import { Card, CardContent } from "@/components/ui/card";
import { DefinitionList, InfoRow } from "@/components/ui/info-row";
import { formatRelative } from "@/lib/relative-time";

type CredHealth = "verified" | "configured" | "blocked" | "untested" | "unreported";

function classify(s: AgentCredStatus | null | undefined): CredHealth {
  if (!s) return "unreported";
  if (!s.ready) return "blocked";
  if (s.liveTest?.ok === true) return "verified";
  if (s.liveTest && s.liveTest.ok === false) return "configured";
  return "untested";
}

// Glyphs: green check = verified (the amber check is for `/setup` progress
// only), warning = the live test failed, hollow ring = not checked yet. The
// icon takes focus and shows `help` in its tooltip, next to the visible label.
const TONE: Record<CredHealth, { icon: StatusTone; label: string; help: string }> = {
  verified: {
    icon: "success",
    label: "Verified",
    help: "A recent live test with the provider passed.",
  },
  configured: {
    icon: "warning",
    label: "Live test failed",
    help: "The worker has the credentials, but its last live test with the provider failed.",
  },
  untested: {
    icon: "dirty",
    label: "Not tested yet",
    help: "The worker has the credentials. No live test with the provider has run.",
  },
  blocked: {
    icon: "error",
    label: "Missing credentials",
    help: "A required credential is missing. The worker waits until you add it.",
  },
  unreported: {
    icon: "dirty",
    label: "Not reported",
    help: "The worker has not reported its credentials. It is still starting, or CRED_CHECK_DISABLE=1 is set.",
  },
};

/** Where the worker found its credential. */
const SATISFIED_BY: Record<string, string> = {
  env: "Environment variable",
  file: "Auth file",
  // The worker writes the auth file from the variable when it starts the harness.
  "side-effect-pending": "Environment variable",
  "sdk-delegated": "AWS SDK credentials",
};

/** A reported moment (epoch ms) as relative time. */
function ago(ms: number): string {
  return formatRelative(new Date(ms));
}

function ErrorText({ children }: { children: string }) {
  return (
    <pre className="rounded bg-muted/50 p-2 font-mono text-xs break-words whitespace-pre-wrap">
      {children}
    </pre>
  );
}

function MissingNames({ names }: { names: string[] }) {
  return (
    <span className="font-mono text-xs break-words text-status-error-strong">
      {names.join(", ")}
    </span>
  );
}

/** The Bedrock check of a Pi worker. Its worker reports none outside Bedrock mode. */
function BedrockCard({ bedrock }: { bedrock: AgentBedrockStatus }) {
  return (
    <Card className="py-0">
      <CardContent className="space-y-3 p-4">
        <div className="flex items-center gap-2">
          <StatusIcon
            tone={bedrock.ready ? "success" : "error"}
            label={
              bedrock.ready
                ? "The worker reached Bedrock in this region."
                : "The worker could not reach Bedrock. It waits until you fix the AWS credentials or AWS_REGION."
            }
          />
          <span className="text-sm font-semibold">
            {bedrock.ready ? "AWS Bedrock ready" : "AWS Bedrock blocked"}
          </span>
        </div>
        <DefinitionList>
          {bedrock.error ? (
            <InfoRow label="Error">
              <ErrorText>{bedrock.error}</ErrorText>
            </InfoRow>
          ) : null}
          <InfoRow label="Region">
            <code className="text-xs">{bedrock.region}</code>
          </InfoRow>
          <InfoRow label="Usable models">
            <span className="font-mono tabular-nums">{bedrock.models.length}</span>
          </InfoRow>
          <InfoRow label="Checked">{ago(bedrock.probedAt)}</InfoRow>
        </DefinitionList>
      </CardContent>
    </Card>
  );
}

function LiveTest({ test }: { test: NonNullable<AgentCredStatus["liveTest"]> }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <StatusIcon tone={test.ok ? "success" : "error"} />
        <MetaItems
          items={[
            test.ok ? "Passed" : "Failed",
            <span key="latency" className="font-mono tabular-nums">
              {test.latency_ms}ms
            </span>,
            <span key="at" className="text-muted-foreground">
              {ago(test.testedAt)}
            </span>,
          ]}
        />
      </div>
      {test.error ? <ErrorText>{test.error}</ErrorText> : null}
      {test.warning ? <p className="text-xs text-status-warning-strong">{test.warning}</p> : null}
      {test.keys && test.keys.length > 1 ? (
        <ul className="space-y-0.5 text-xs">
          {test.keys.map((key) => (
            <li key={`${key.keyType}:${key.index}`} className="flex items-center gap-2">
              <StatusIcon tone={key.ok ? "success" : "error"} />
              <span className="font-mono">…{key.suffix}</span>
              <span className="text-muted-foreground">
                {key.ok
                  ? `${key.latency_ms}ms`
                  : key.httpStatus
                    ? `HTTP ${key.httpStatus}`
                    : (key.error ?? "Failed")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function CredentialsPanel({ agent }: { agent: Agent }) {
  const cred = agent.credStatus ?? null;
  const tone = TONE[classify(cred)];
  const bedrock = agent.harnessProvider === "pi" ? cred?.bedrock : null;
  // Workers on an older version report only the missing names, with no status.
  const legacyMissing = cred ? [] : (agent.credentialMissing ?? []);
  const reported = cred !== null || legacyMissing.length > 0;

  return (
    <div className="space-y-4">
      <Card className="py-0">
        <CardContent className="space-y-4 p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <StatusIcon tone={tone.icon} label={reported ? tone.help : undefined} />
              <span className="text-sm font-semibold">{tone.label}</span>
            </div>
            {agent.harnessProvider ? (
              <HarnessCell
                harnessProvider={agent.harnessProvider}
                credStatus={cred}
                className="text-sm"
              />
            ) : null}
          </div>

          {cred ? (
            <DefinitionList>
              {cred.missing.length > 0 ? (
                <InfoRow label="Missing">
                  <MissingNames names={cred.missing} />
                </InfoRow>
              ) : null}
              {cred.hint ? <InfoRow label="Hint">{cred.hint}</InfoRow> : null}
              {cred.satisfiedBy ? (
                <InfoRow label="Found in">
                  {SATISFIED_BY[cred.satisfiedBy] ?? cred.satisfiedBy}
                </InfoRow>
              ) : null}
              {cred.liveTest ? (
                <InfoRow label="Live test">
                  <LiveTest test={cred.liveTest} />
                </InfoRow>
              ) : null}
              <InfoRow label="Reported">
                {ago(cred.reportedAt)}
                {cred.reportKind === "boot"
                  ? ", at worker start"
                  : cred.reportKind === "post_task"
                    ? ", after a task"
                    : null}
              </InfoRow>
            </DefinitionList>
          ) : legacyMissing.length > 0 ? (
            <DefinitionList>
              <InfoRow label="Missing">
                <MissingNames names={legacyMissing} />
              </InfoRow>
              <p className="text-xs text-muted-foreground">
                This worker runs an older version. Restart it on the current version to see its full
                credential status.
              </p>
            </DefinitionList>
          ) : (
            <p className="text-xs text-muted-foreground">{tone.help}</p>
          )}
        </CardContent>
      </Card>

      {bedrock ? <BedrockCard bedrock={bedrock} /> : null}
    </div>
  );
}
