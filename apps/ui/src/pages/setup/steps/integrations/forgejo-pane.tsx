import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FORGEJO_FIELDS } from "./catalog";
import { FieldGrid } from "./setup-field";
import { type PaneProps, useConfigForm } from "./use-config-form";

export function ForgejoPane({ configs, presence }: PaneProps) {
  const form = useConfigForm(configs, presence);
  const [kind, setKind] = useState("issues");
  const [number, setNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [task, setTask] = useState("");
  async function send(action: "check" | "import") {
    setBusy(true);
    setStatus("");
    setTask("");
    try {
      const response = await api.fetchApi(`/api/forgejo/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "import" ? { kind, number: Number(number) } : {}),
      });
      if (!response.ok) {
        setStatus(
          response.status === 403
            ? "Sign in as an administrator."
            : response.status === 503
              ? "Check saved settings and FORGEJO_ALLOWED_ORIGIN."
              : "Request failed. Check the server, repository, number and token permissions.",
        );
        return;
      }
      const result = await response.json();
      if (action === "check") setStatus(`Verified ${result.repo} as ${result.login}.`);
      else if (result.taskId) setTask(result.taskId);
      else setStatus("Already imported for this account.");
    } catch {
      setStatus("Could not reach the swarm API.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-4 text-sm">
      <p>
        Sign in as an administrator. Set <code>FORGEJO_ALLOWED_ORIGIN</code> on the API to the
        trusted HTTPS server URL. Use a read token for your account, repository and issues. Git
        workers use a separate credential.
      </p>
      <FieldGrid specs={FORGEJO_FIELDS} form={form} />
      <p className="text-xs text-muted-foreground">
        Fields save individually. Test the saved connection before importing. For signed events,
        configure the sender and owner on the API and use <code>/api/forgejo/webhook</code>.
      </p>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => send("check")}>
        Test connection
      </Button>
      <div className="flex flex-wrap items-center gap-2">
        <select
          className="h-9 rounded-md border bg-background px-2"
          aria-label="Forgejo item type"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
        >
          <option value="issues">Issue</option>
          <option value="pulls">Pull request</option>
        </select>
        <Input
          className="w-28"
          aria-label="Forgejo number"
          placeholder="Number"
          value={number}
          inputMode="numeric"
          onChange={(e) => setNumber(e.target.value)}
        />
        <Button
          size="sm"
          disabled={busy || !/^[1-9]\d{0,8}$/.test(number)}
          onClick={() => send("import")}
        >
          Create review task
        </Button>
      </div>
      <output className="block break-words">
        {busy ? "Contacting Forgejo…" : status}
        {task && (
          <Link className="underline" to={`/sessions/${task}`}>
            Open review session
          </Link>
        )}
      </output>
    </div>
  );
}
