import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Lock, RotateCw } from "lucide-react";
import {
  type ComponentType,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { api } from "@/api/client";
import { useEnvPresence } from "@/api/hooks/use-integrations-meta";
import {
  isOnboardingFinished,
  ONBOARDING_QUERY_KEY,
  ONBOARDING_STEPS,
  type OnboardingStepDef,
  onboardingResumeStep,
  useOnboarding,
  useOnboardingAction,
  useVisibleOnboardingSteps,
  visibleOnboardingSteps,
} from "@/api/hooks/use-onboarding";
import type { OnboardingResponse, OnboardingStepId, OnboardingStepStatus } from "@/api/types";
import { ConnectionParamsCleanup } from "@/components/layout/root-layout";
import { FirstTaskInvitePrompt } from "@/components/onboarding/first-task-invite-prompt";
import { markSetupVisited, setupExitHref } from "@/components/onboarding/onboarding-redirect";
import { stepNumber } from "@/components/onboarding/step-status";
import { ErrorBoundary } from "@/components/shared/error-boundary";
import { HiveLoadingScreen } from "@/components/shared/hive-loading-screen";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Button } from "@/components/ui/button";
import { useConfig } from "@/hooks/use-config";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useCan } from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { CONNECTED_TIP, HexyGuide, type HexyMood, INSTALL_TIP } from "./components/hexy-guide";
import { InstallPromptCard, OrDivider } from "./components/install-prompt-card";
import { type SetupBusyAction, SetupFooter } from "./components/setup-footer";
import { SETUP_COLUMN } from "./components/setup-layout";
import { SetupStepper } from "./components/setup-stepper";
import { SetupTopBar } from "./components/setup-top-bar";
import { StepHeader } from "./components/step-header";
import { StepTransition } from "./components/step-transition";
import type { StepProps } from "./step-contract";
import { PRESENCE_KEYS } from "./steps/ai/model";
import { canRetryFirstTask } from "./steps/first-task/recovery";
import { StepAgents } from "./steps/step-agents";
import { StepAi } from "./steps/step-ai";
import { StepConnect, useIdentityPick } from "./steps/step-connect";
import { StepFiles } from "./steps/step-files";
import { StepFirstTask } from "./steps/step-first-task";
import { StepIntegrations } from "./steps/step-integrations";
import { StepMemory } from "./steps/step-memory";
import { StepName } from "./steps/step-name";
import { StepSource } from "./steps/step-source";

const STEP_COPY: Record<OnboardingStepId, { title: string; description: string }> = {
  connect: {
    title: "Connect your swarm",
    description: "You are connected. Continue to the next step.",
  },
  name: {
    title: "Name your swarm",
    description: "Your team sees it in the sidebar, in Slack, and on pages.",
  },
  source: {
    title: "How did you hear about us?",
    description: "One tap, optional. It helps us find more teams like yours.",
  },
  ai: {
    title: "Choose your AI providers",
    description:
      "Each card is a harness, the runtime your agents use. Add the key or login it needs. One verified key is enough to start.",
  },
  agents: {
    title: "Pick a model for each agent",
    description: "Each agent runs at one of three levels. Optimal fits most swarms.",
  },
  memory: {
    title: "Turn on memory",
    description: "Agents remember past work and find it by meaning.",
  },
  integrations: {
    title: "Connect your tools",
    description: "All optional. Connect what your team already uses.",
  },
  files: {
    title: "Share files with agents",
    description:
      "Agents save their work in agent-fs, the shared drive of your swarm. You review it in Files.",
  },
  first_task: {
    title: "Run your first task",
    description: "Send your lead a goal. Setup is done when that task completes.",
  },
};

/**
 * Step 1 says what to do next: get a swarm, pick who you are, or move on. A
 * deep link (`deepLink`) arrives with a swarm that runs: it only connects.
 */
function connectDescription(configured: boolean, pickIdentity: boolean, deepLink: boolean): string {
  if (!configured && deepLink) return "Connect to your swarm to open the page you followed.";
  if (!configured) return "Start a swarm with your coding agent, or connect one that runs.";
  if (pickIdentity) return "You are connected. Now tell the swarm who you are.";
  return STEP_COPY.connect.description;
}

/** Skip tooltips that say what skipping costs. */
const SKIP_HINT: Partial<Record<OnboardingStepId, string>> = {
  memory: "Agents still remember, but find past work by keyword only. Add a key later in Settings.",
};

const STEP_BODIES: Record<Exclude<OnboardingStepId, "connect">, ComponentType<StepProps>> = {
  name: StepName,
  source: StepSource,
  ai: StepAi,
  agents: StepAgents,
  memory: StepMemory,
  integrations: StepIntegrations,
  files: StepFiles,
  first_task: StepFirstTask,
};

/** `?step=` accepts a number (1 to the visible step count) or the id of a visible step. */
function parseStepParam(
  value: string | null,
  steps: ReadonlyArray<OnboardingStepDef>,
): OnboardingStepId | null {
  if (!value) return null;
  const n = Number(value);
  if (Number.isInteger(n) && n >= 1 && n <= steps.length) return steps[n - 1].id;
  return steps.find((step) => step.id === value)?.id ?? null;
}

/** Where to land after connecting: the page the layout sent us from, never `/setup` itself. */
function resolveFrom(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  if (typeof from !== "string" || !from.startsWith("/") || from.startsWith("/setup")) return "/";
  return from;
}

function stepStatuses(
  data: OnboardingResponse | null | undefined,
): Record<OnboardingStepId, OnboardingStepStatus> {
  return Object.fromEntries(
    ONBOARDING_STEPS.map(({ id }) => [id, data ? data.state.steps[id].status : "todo"]),
  ) as Record<OnboardingStepId, OnboardingStepStatus>;
}

/** Why Continue is disabled for a step that is neither done nor skipped. */
function unsettledReason(
  step: OnboardingStepId,
  status: OnboardingStepStatus,
  data: OnboardingResponse | null | undefined,
  aiKeySaved: boolean,
): string {
  if (step === "connect") return "Connect to your API first.";
  if (step === "name") return "Name your swarm to continue.";
  if (status === "failed") return "Last check failed. Retry or skip.";
  if (step === "ai") {
    // The step completes when a worker verifies a key (the API derives it).
    const checking = data?.signals.providers.some((p) => p.state === "configured");
    return aiKeySaved || checking
      ? "Waiting for a worker to check the key."
      : "Add a key for one provider, or skip.";
  }
  return "Finish this step or skip it.";
}

/** A credential among the step 3 presence keys (not a base URL or an org id). */
const AI_KEY_VARS = PRESENCE_KEYS.filter((key) => /_(KEY|TOKEN)$/.test(key));

interface Blocker {
  reason: string;
  busy: boolean;
}

interface ContinueAction {
  run: () => Promise<void>;
  /** The action can finish a step that is not done: Continue is enabled while it is set. */
  unlocks: boolean;
}

interface StepSetters {
  setContinueBlocker: StepProps["setContinueBlocker"];
  setContinueAction: StepProps["setContinueAction"];
}

interface StepControls {
  blockers: Partial<Record<OnboardingStepId, Blocker>>;
  // An object, not a bare function: a bare function in state reads as an updater.
  actions: Partial<Record<OnboardingStepId, ContinueAction>>;
}

/**
 * Continue blockers and Continue actions, one slot per step. A step gets
 * stable setters bound to its own slot, so a step still animating out can
 * never affect the step that replaced it. A step's hooks clear its slot on
 * unmount; a step change never clears it. A quick Back or Next brings an
 * exiting step back without a remount, and its hooks do not set the slot
 * again, so a slot wiped on the step change would stay empty.
 */
function useStepControls(stepId: OnboardingStepId) {
  const [state, setState] = useState<StepControls>({ blockers: {}, actions: {} });

  const setters = useMemo(
    () =>
      Object.fromEntries(
        ONBOARDING_STEPS.map(({ id }): [OnboardingStepId, StepSetters] => [
          id,
          {
            setContinueBlocker: (reason, options) =>
              setState((prev) => {
                const current = prev.blockers[id];
                const busy = options?.busy ?? false;
                if (
                  reason === null ? !current : current?.reason === reason && current.busy === busy
                )
                  return prev;
                const blockers = { ...prev.blockers };
                if (reason === null) delete blockers[id];
                else blockers[id] = { reason, busy };
                return { ...prev, blockers };
              }),
            setContinueAction: (action, options) =>
              setState((prev) => {
                const current = prev.actions[id];
                const unlocks = options?.unlocks ?? false;
                if (
                  action === null
                    ? !current
                    : current?.run === action && current.unlocks === unlocks
                )
                  return prev;
                const actions = { ...prev.actions };
                if (action === null) delete actions[id];
                else actions[id] = { run: action, unlocks };
                return { ...prev, actions };
              }),
          },
        ]),
      ) as Record<OnboardingStepId, StepSetters>,
    [],
  );

  return {
    blocker: state.blockers[stepId] ?? null,
    action: state.actions[stepId] ?? null,
    setters,
  };
}

/** +1 when the step index grows (Next), -1 when it shrinks (Back). */
function useStepDirection(index: number): 1 | -1 {
  const [nav, setNav] = useState<{ index: number; direction: 1 | -1 }>({ index, direction: 1 });
  // Render-phase update: React re-renders with the new direction before it commits.
  if (nav.index !== index) setNav({ index, direction: index > nav.index ? 1 : -1 });
  return nav.direction;
}

/** First-run onboarding: a full page outside the app shell (no sidebar, no header). */
export default function SetupPage() {
  const { pendingConnection } = useConfig();
  const canSetup = useCan("config.write.any");
  // A connection from URL params is not stored yet, and the API client only
  // reads stored connections. The shell's `NameConnectionModal` stores it.
  if (pendingConnection) return <Navigate to="/" replace />;
  if (!canSetup) return <SetupForAdminsOnly />;
  return (
    <ErrorBoundary>
      {/* The `?step=` sync copies the router's search params: drop a setup link's key first. */}
      <ConnectionParamsCleanup />
      <SetupFlow />
    </ErrorBoundary>
  );
}

function SetupFlow() {
  const { config, isConfigured, setupLink } = useConfig();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  // Captured once: `?step=` syncs replace the history entry and drop its state.
  const [from] = useState(() => resolveFrom(location.state));
  // The layout sent a deep link here (for example `/fs/continue`) because this
  // browser has no connection. Step 1 connects, then returns to that page.
  const deepLink = from !== "/";
  const [mountedAt] = useState(Date.now);
  const query = useOnboarding({ refetchInterval: 5000, enabled: isConfigured });
  const { mutateAsync: act } = useOnboardingAction();
  // The footer action in flight: its button shows the spinner.
  const [busyAction, setBusyAction] = useState<SetupBusyAction | null>(null);
  const busy = busyAction !== null;
  // True from a successful connect until the shell knows whether step 1 must
  // still ask "Who are you?". Step 1 stays on screen the whole time.
  const [afterConnect, setAfterConnect] = useState(false);
  // "Change" on step 1: the connect form again, over the connected swarm.
  const [changingConnection, setChangingConnection] = useState(false);
  const connecting = !isConfigured || changingConnection;
  const identityPick = useIdentityPick();

  const visibleSteps = useVisibleOnboardingSteps({ enabled: isConfigured });
  // Before a connection exists only step 1 renders, whatever the cache holds.
  const data = isConfigured ? query.data : undefined;
  const steps = isConfigured ? visibleSteps : visibleOnboardingSteps(null, null);
  const total = steps.length;
  const fresh = query.dataUpdatedAt >= mountedAt;
  const paramStep = parseStepParam(searchParams.get("step"), steps);
  // Nobody picked a user yet (a fresh install): step 1 asks "Who are you?"
  // first, so step 2 can pre-fill the name from that email.
  const resumeStep: OnboardingStepId =
    data && !identityPick.needed ? onboardingResumeStep(data.state, steps) : "connect";
  // Wait for the identity checks before a resume picks the step (and writes `?step=`).
  const choosingStep = isConfigured && !afterConnect && !paramStep && identityPick.resolving;
  const stepId: OnboardingStepId =
    connecting || afterConnect ? "connect" : (paramStep ?? resumeStep);
  const index = stepNumber(stepId, steps);
  const stepParam = String(index);
  const currentStep = data?.state.currentStep;
  const { blocker, action, setters } = useStepControls(stepId);
  const direction = useStepDirection(index);
  // Same query as step 3, so the Continue tooltip can say a key waits for its check.
  const { data: presence } = useEnvPresence(stepId === "ai" ? PRESENCE_KEYS : []);
  const aiKeySaved = AI_KEY_VARS.some((key) => presence?.[key]);
  // A check runs: the step holds Continue with a busy reason, or step 3 waits
  // for a worker to check a saved key. Shown only after half a second, so a
  // quick autosave does not flash the crew member's "thinking" pose.
  const shownStatus = data?.state.steps[stepId]?.status;
  const aiChecking =
    stepId === "ai" &&
    shownStatus !== "done" &&
    shownStatus !== "skipped" &&
    (aiKeySaved || Boolean(data?.signals.providers.some((p) => p.state === "configured")));
  const checking = Boolean(blocker?.busy) || aiChecking;
  const checkingShown = useDebouncedValue(checking, 500) && checking;

  // Only the content region scrolls: a new step starts at its top.
  const mainRef = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on step change only
  useLayoutEffect(() => {
    mainRef.current?.scrollTo({ top: 0 });
  }, [stepId]);

  // A step change moves focus to the new step's heading, so the next Tab
  // starts in the step, not on the stepper. A step that focused one of its
  // own controls on mount keeps that focus.
  const focusedStep = useRef(stepId);
  useEffect(() => {
    if (focusedStep.current === stepId) return;
    focusedStep.current = stepId;
    const heading = mainRef.current?.querySelector<HTMLElement>(`[data-step-heading="${stepId}"]`);
    if (!heading || heading.closest("[data-step-root]")?.contains(document.activeElement)) return;
    heading.focus({ preventScroll: true });
  }, [stepId]);

  useEffect(() => {
    markSetupVisited(config.apiUrl);
  }, [config.apiUrl]);

  // Set when a connect leaves for the dashboard: a step sync after that
  // navigation would land there as a stray `?step=`.
  const leaving = useRef(false);

  // Keep `?step=N` in the URL once the payload decides the step.
  useEffect(() => {
    if (!data || leaving.current || choosingStep || searchParams.get("step") === stepParam) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("step", stepParam);
        return next;
      },
      { replace: true },
    );
  }, [data, choosingStep, searchParams, setSearchParams, stepParam]);

  // Opening setup on purpose resumes it. Decide once, on a payload fetched
  // after mount (a persisted cache can still say "minimized").
  const resumeChecked = useRef(false);
  useEffect(() => {
    if (!data || !fresh || resumeChecked.current) return;
    resumeChecked.current = true;
    if (data.state.minimizedAt || data.state.dismissedAt) {
      act({ action: "resume" }).catch(() => {});
    }
  }, [data, fresh, act]);

  // Record the step on screen when it differs from the stored one, once per step.
  const viewed = useRef<OnboardingStepId | null>(null);
  useEffect(() => {
    if (!currentStep || choosingStep || currentStep === stepId || viewed.current === stepId) return;
    viewed.current = stepId;
    act({ action: "view", step: stepId }).catch(() => {});
  }, [currentStep, choosingStep, stepId, act]);

  const goTo = useCallback(
    (step: OnboardingStepId) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("step", String(stepNumber(step, steps)));
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams, steps],
  );

  // After a connect, stay on step 1 when the operator still has to pick who
  // they are. Otherwise continue where setup left off, as before.
  useEffect(() => {
    if (!afterConnect || !data || identityPick.resolving) return;
    // A finished setup leaves for the dashboard (`handleConnected`).
    if (isOnboardingFinished(data.state)) return;
    setAfterConnect(false);
    if (deepLink && !identityPick.needed) {
      leaving.current = true;
      void navigate(from, { replace: true });
      return;
    }
    goTo(resumeStep);
  }, [
    afterConnect,
    data,
    identityPick.resolving,
    identityPick.needed,
    resumeStep,
    goTo,
    deepLink,
    from,
    navigate,
  ]);

  /** `via` names the control that left; a Continue or Skip already in flight keeps its spinner. */
  async function leave(via: SetupBusyAction = "primary") {
    // Minimizing must not look like "opened while minimized" to the resume check.
    resumeChecked.current = true;
    setBusyAction((current) => current ?? via);
    if (data && !isOnboardingFinished(data.state)) {
      try {
        await act({ action: "minimize" });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not minimize setup");
      }
    }
    void navigate("/");
  }

  function goNext() {
    // A deep link waited only for "Who are you?": go back to it, not to step 2.
    if (stepId === "connect" && deepLink) {
      leaving.current = true;
      void navigate(from, { replace: true });
      return;
    }
    const next = steps[stepNumber(stepId, steps)];
    if (next) goTo(next.id);
    else void leave();
  }

  async function skip(step: Exclude<OnboardingStepId, "connect">) {
    setBusyAction("skip");
    try {
      await act({ action: "skip", step });
      goNext();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not skip this step");
    } finally {
      setBusyAction(null);
    }
  }

  /** Continue: run the step's Continue action first when it registered one. */
  async function continueStep() {
    if (!action) {
      goNext();
      return;
    }
    setBusyAction("primary");
    try {
      await action.run();
      goNext();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not finish this step.";
      // Same id as the save toast (`useSetupSave`): one toast per error, not two.
      toast.error(message, { id: message });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleConnected() {
    // Set before the first await: the shell must keep step 1 on screen (never
    // the full-page loader) while the payload and the identity checks load.
    setAfterConnect(true);
    let next: OnboardingResponse | null;
    try {
      next = await queryClient.fetchQuery({
        queryKey: ONBOARDING_QUERY_KEY,
        queryFn: () => api.fetchOnboarding(),
        staleTime: 0,
      });
    } catch {
      return; // The configured view shows the error and a way to fix the connection.
    }
    if (!next || isOnboardingFinished(next.state)) {
      leaving.current = true;
      setAfterConnect(false);
      void navigate(from, { replace: true });
    }
    // Otherwise the effect above picks the step once the identity checks settle.
  }

  if (isConfigured) {
    if (query.isError && !data) {
      return <SetupError message={query.error.message} onRetry={() => void query.refetch()} />;
    }
    // A cached `null` (older API) must not bounce the operator: wait for a fresh answer.
    if (!afterConnect && (data === undefined || (data === null && !fresh) || choosingStep)) {
      return <FullPageLoading />;
    }
    if (data === null) return <Navigate to={from} replace />;
  }

  const statuses = stepStatuses(data);
  const status = statuses[stepId];
  const finished = data ? isOnboardingFinished(data.state) : false;
  const copy = STEP_COPY[stepId];
  const Body = stepId === "connect" ? null : STEP_BODIES[stepId];
  const settled = status === "done" || status === "skipped";
  // A check that runs wins over a pass: a step tests again (memory) before it cheers.
  const hexyMood: HexyMood =
    stepId === "connect" && connecting
      ? "welcome"
      : checkingShown
        ? "busy"
        : status === "done"
          ? "done"
          : "idle";
  // Step 7 before its task is sent: Send in the composer is the primary
  // action, and Skip is the one exit in the footer.
  const firstTaskSent = Boolean(data?.state.firstTaskId);
  const firstTaskCanRetry = data ? canRetryFirstTask(data) : false;
  const composing = stepId === "first_task" && !firstTaskSent && !finished;
  const primary = composing
    ? undefined
    : data && (stepId === "first_task" || finished)
      ? { label: "Go to dashboard", blockedBy: null, onClick: () => void leave() }
      : {
          label: "Continue",
          blockedBy: changingConnection
            ? unsettledReason("connect", status, data, aiKeySaved)
            : (blocker?.reason ??
              (settled || action?.unlocks
                ? null
                : unsettledReason(stepId, status, data, aiKeySaved))),
          onClick: () => void continueStep(),
          enterKey: true,
        };

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      <SetupTopBar
        configured={isConfigured}
        stepper={
          <SetupStepper
            steps={steps}
            statuses={statuses}
            current={stepId}
            // Right after a connect the shell picks the step; the stepper waits.
            onSelect={data && !afterConnect && !changingConnection ? goTo : undefined}
          />
        }
        onMinimize={data ? () => void leave("minimize") : undefined}
        minimizing={busy}
      />

      <main
        ref={mainRef}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable_both-edges]"
      >
        {/* Every step is top-aligned at the same offset, so the title and
            content do not jump between steps. A taller step grows the column
            and scrolls. */}
        <div
          className={cn(
            SETUP_COLUMN,
            "relative flex min-h-full flex-col pt-8 pb-12 sm:pt-10 short:pt-6 short:pb-6",
          )}
        >
          <HexyGuide
            stepId={stepId}
            mood={hexyMood}
            tip={
              stepId !== "connect"
                ? undefined
                : connecting
                  ? deepLink
                    ? undefined
                    : INSTALL_TIP
                  : identityPick.needed
                    ? undefined
                    : CONNECTED_TIP
            }
          />
          <StepTransition stepKey={stepId} direction={direction} className="flex-1">
            <div data-step-root className="flex flex-1 flex-col">
              <StepHeader
                stepId={stepId}
                index={index}
                total={total}
                title={copy.title}
                description={
                  stepId === "connect"
                    ? connectDescription(!connecting, identityPick.needed, deepLink)
                    : copy.description
                }
              />
              <div className="flex flex-1 flex-col">
                {Body === null ? (
                  // Centered in the height under the header, like step 7.
                  <div className="flex flex-1 flex-col justify-center gap-4 pt-2 pb-16 short:pb-2">
                    {/* No swarm yet: the landing's install prompt is the first way in.
                        An install link already fills the form, and a deep link has a
                        swarm that runs, so both skip the prompt. */}
                    {!isConfigured && !setupLink && !deepLink ? (
                      <>
                        <InstallPromptCard />
                        <OrDivider>Or connect a swarm that runs</OrDivider>
                      </>
                    ) : null}
                    <StepConnect
                      onboarding={data ?? null}
                      onConnected={() => {
                        setChangingConnection(false);
                        void handleConnected();
                      }}
                      act={data ? act : undefined}
                      changing={changingConnection}
                      onChanging={setChangingConnection}
                      {...setters.connect}
                    />
                  </div>
                ) : data ? (
                  // A failing step must not take the shell (navigation, Minimize) down with it.
                  <ErrorBoundary key={stepId}>
                    <Body onboarding={data} act={act} {...setters[stepId]} />
                  </ErrorBoundary>
                ) : null}
              </div>
            </div>
          </StepTransition>
        </div>
      </main>

      {data ? <FirstTaskInvitePrompt key={config.apiUrl} /> : null}

      <SetupFooter
        pending={
          // Continue and Skip spin on their own button; other work spins in the footer.
          busyAction === "primary" || busyAction === "skip"
            ? null
            : busy
              ? "Working…"
              : blocker?.busy
                ? blocker.reason
                : null
        }
        busy={busy}
        busyAction={busyAction}
        onBack={index > 1 && data ? () => goTo(steps[index - 2].id) : undefined}
        skip={
          // Keep Skip available when the recorded first task ends unsuccessfully.
          // The swarm name is required: no Skip.
          data &&
          stepId !== "connect" &&
          stepId !== "name" &&
          status !== "done" &&
          !(stepId === "first_task" && firstTaskSent && !firstTaskCanRetry)
            ? {
                label: status === "skipped" ? "Skipped" : "Skip",
                // A pending save could fail after Skip and turn `skipped` into `failed`.
                blockedBy:
                  status === "skipped"
                    ? "Already skipped."
                    : blocker
                      ? `${blocker.reason} Skip when it is done.`
                      : null,
                onSkip: () => void skip(stepId),
                hint: SKIP_HINT[stepId],
              }
            : undefined
        }
        primary={primary}
      />
    </div>
  );
}

/** A Requester or Viewer opened `/setup` directly: setup writes swarm config. */
function SetupForAdminsOnly() {
  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <AlertCallout tone="info" icon={Lock} title="Setup is for admins" className="w-full max-w-md">
        <p>Setup is for admins. Ask an admin of this swarm to finish it.</p>
        <div className="mt-3">
          <Button asChild variant="outline" size="sm">
            <Link to="/">Go to dashboard</Link>
          </Button>
        </div>
      </AlertCallout>
    </div>
  );
}

function FullPageLoading() {
  return <HiveLoadingScreen fullPage />;
}

function SetupError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <AlertCallout
        tone="error"
        icon={AlertTriangle}
        title="Could not load setup"
        className="w-full max-w-md"
      >
        <p>
          {message}. Check the API URL and key in{" "}
          {/* A new tab: this one keeps its place and retries once the connection is fixed. */}
          <Link
            to={setupExitHref("/settings/connections")}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2"
          >
            Settings, Connections
          </Link>
          .
        </p>
        <div className="mt-3 flex gap-2">
          <Button variant="outline" size="sm" onClick={onRetry}>
            <RotateCw />
            Retry
          </Button>
          {/* An API that fails here (a proxy, a 5xx) still serves the dashboard. */}
          <Button asChild variant="ghost" size="sm">
            <Link to="/">Go to dashboard</Link>
          </Button>
        </div>
      </AlertCallout>
    </div>
  );
}
