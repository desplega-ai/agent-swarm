import { LogOut, ShieldCheck } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { subscribeKeyRejection } from "@/api/access-rejection";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { isLocalWebAuth, WEB_SESSION_MARKER } from "@/lib/deployment-config";

const SESSION_CHANGE = "swarm-local-web-session-change";

function announceSessionChange() {
  try {
    window.localStorage.setItem(SESSION_CHANGE, crypto.randomUUID());
  } catch {
    /* storage disabled */
  }
}

type LoginStatus = {
  enabled: boolean;
  authenticated: boolean;
  userId: string | null;
  bootstrapAvailable: boolean;
};

async function authRequest(path: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${WEB_SESSION_MARKER}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function localLogout(): Promise<void> {
  try {
    const response = await authRequest("/api/auth/logout", "POST");
    if (!response.ok) throw new Error("Sign-out failed");
    clearOldCache();
    announceSessionChange();
    window.location.replace("/");
  } catch {
    toast.error("Could not sign out. Please try again.");
  }
}

function clearOldCache() {
  try {
    window.localStorage.removeItem("agent-swarm-query-cache-v1");
    // Opting into native login retires any legacy operator/user keys saved
    // under this dashboard origin; no old connection can bypass the gate.
    window.localStorage.removeItem("agent-swarm-config");
    window.localStorage.removeItem("agent-swarm-connections");
    window.sessionStorage.removeItem("agent-swarm-embed-connection");
  } catch {
    /* browser storage disabled */
  }
}

export function LocalAuthGate({ children }: { children: ReactNode }) {
  return isLocalWebAuth ? <NativeLoginGate>{children}</NativeLoginGate> : <>{children}</>;
}

function NativeLoginGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<LoginStatus | null>(null);
  const [error, setError] = useState("");
  const previousUser = useRef<string | null>(null);
  const running = useRef(false);
  const refresh = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      const response = await authRequest("/api/auth/status");
      if (!response.ok) throw new Error();
      const result: LoginStatus = await response.json();
      if (typeof result.enabled !== "boolean" || typeof result.authenticated !== "boolean")
        throw new Error();
      // All providers, cached queries and sockets must start fresh if the
      // browser changes identity in another tab or its session expires.
      if (previousUser.current && previousUser.current !== result.userId) {
        clearOldCache();
        window.location.replace("/");
        return;
      }
      previousUser.current = result.userId;
      setStatus(result);
      setError(result.enabled ? "" : "Local login is not enabled on this server.");
    } catch {
      setError("Unable to contact the authentication server. Try again.");
    } finally {
      running.current = false;
    }
  }, []);
  useEffect(() => {
    clearOldCache();
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    const wake = () => void refresh();
    window.addEventListener("focus", wake);
    const changed = (event: StorageEvent) => {
      if (event.key === SESSION_CHANGE) {
        clearOldCache();
        window.location.replace("/");
      }
    };
    window.addEventListener("storage", changed);
    const unsubscribe = subscribeKeyRejection(wake);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", wake);
      window.removeEventListener("storage", changed);
      unsubscribe();
    };
  }, [refresh]);
  if (status?.authenticated && status.enabled && !error) return <>{children}</>;
  if (error || !status)
    return (
      <main className="flex min-h-svh items-center justify-center bg-background px-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle role="heading" aria-level={1}>
              Agent Swarm
            </CardTitle>
            <CardDescription>{error || "Checking your session…"}</CardDescription>
          </CardHeader>
          {error && (
            <CardContent>
              <Button onClick={() => void refresh()}>Try again</Button>
            </CardContent>
          )}
        </Card>
      </main>
    );
  return <LoginForm bootstrapAvailable={status.bootstrapAvailable} />;
}

function LoginForm({ bootstrapAvailable }: { bootstrapAvailable: boolean }) {
  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const body = {
      email: fields.get("email"),
      password: fields.get("password"),
      ...(setup ? { name: fields.get("name"), bootstrapToken: fields.get("bootstrapToken") } : {}),
    };
    setBusy(true);
    setError("");
    try {
      const response = await authRequest(
        setup ? "/api/auth/bootstrap" : "/api/auth/login",
        "POST",
        body,
      );
      if (!response.ok) {
        setError(
          response.status === 429
            ? "Too many attempts. Try again in a minute."
            : setup
              ? "Setup failed. Verify the setup token and administrator email."
              : "Invalid email or password.",
        );
        return;
      }
      clearOldCache();
      announceSessionChange();
      window.location.replace("/");
    } catch {
      setError("Connection failed. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="flex min-h-svh items-center justify-center bg-background px-4 py-8">
      <Card className="w-full max-w-md shadow-lg">
        <CardHeader>
          <div className="mb-2 flex size-11 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <ShieldCheck aria-hidden />
          </div>
          <CardTitle className="text-2xl" role="heading" aria-level={1}>
            {setup ? "Configure administrator" : "Sign in to Agent Swarm"}
          </CardTitle>
          <CardDescription>
            {setup
              ? "Use the one-time setup token configured by your operator."
              : "Access your workspace with your personal account."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form className="grid gap-4" onSubmit={submit} key={setup ? "setup" : "login"}>
            {setup && (
              <div className="grid gap-2">
                <Label htmlFor="name">Name</Label>
                <Input id="name" name="name" required maxLength={120} autoComplete="name" />
              </div>
            )}
            <div className="grid gap-2">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                name="email"
                type="email"
                required
                autoComplete="username"
                maxLength={254}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                name="password"
                type="password"
                required
                minLength={setup ? 12 : 1}
                maxLength={128}
                autoComplete={setup ? "new-password" : "current-password"}
              />
            </div>
            {setup && (
              <div className="grid gap-2">
                <Label htmlFor="bootstrapToken">Setup token</Label>
                <Input
                  id="bootstrapToken"
                  name="bootstrapToken"
                  type="password"
                  required
                  maxLength={512}
                  autoComplete="off"
                />
              </div>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" disabled={busy}>
              {busy ? "Please wait…" : setup ? "Create administrator access" : "Sign in"}
            </Button>
          </form>
          {bootstrapAvailable && (
            <Button
              variant="link"
              className="mt-3 p-0"
              onClick={() => {
                setSetup(!setup);
                setError("");
              }}
            >
              {setup ? "Back to sign in" : "First-time setup"}
            </Button>
          )}
        </CardContent>
      </Card>
    </main>
  );
}

export function LocalLogoutButton() {
  if (!isLocalWebAuth) return null;
  return (
    <Button
      variant="ghost"
      size="icon"
      title="Sign out"
      aria-label="Sign out"
      onClick={() => void localLogout()}
    >
      <LogOut className="size-4" />
    </Button>
  );
}

export function WebPasswordDialog({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!isLocalWebAuth) return null;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (data.get("password") !== data.get("confirm")) {
      setError("Passwords do not match.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await authRequest(
        `/api/auth/users/${encodeURIComponent(userId)}/password`,
        "PUT",
        { password: data.get("password") },
      );
      if (!response.ok) {
        setError(
          response.status === 403
            ? "You do not have permission to reset this account."
            : "Password could not be saved.",
        );
        return;
      }
      setOpen(false);
      toast.success("Password saved. Existing web sessions were revoked.");
    } catch {
      setError("Connection failed. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setError("");
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          Set login password
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Set login password</DialogTitle>
          <DialogDescription>
            Use at least 12 characters. The existing web sessions for this person will be revoked.
            API and agent credentials are not changed.
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit}>
          <div className="grid gap-2">
            <Label htmlFor="new-web-password">New password</Label>
            <Input
              id="new-web-password"
              name="password"
              type="password"
              required
              minLength={12}
              maxLength={128}
              autoComplete="new-password"
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="confirm-web-password">Confirm password</Label>
            <Input
              id="confirm-web-password"
              name="confirm"
              type="password"
              required
              minLength={12}
              maxLength={128}
              autoComplete="new-password"
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save password"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
