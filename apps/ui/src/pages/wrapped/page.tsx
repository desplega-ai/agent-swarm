import { ArrowLeft } from "lucide-react";
import { MotionConfig } from "motion/react";
import { useEffect, useRef } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router-dom";
import { StatusProvider, useOptionalStatusContext } from "@/app/status-context";
import { HiveLoadingScreen } from "@/components/shared/hive-loading-screen";
import { Button } from "@/components/ui/button";
import { AgentFsProvider } from "@/contexts/agent-fs-context";
import { useCurrentUser } from "@/contexts/current-user-context";
import { useUrlSearchState } from "@/hooks/use-url-search-state";
import { storedOrgName } from "@/lib/company-profile";
import { AccessNote } from "./access-note";
import { useWrappedAudio } from "./audio";
import {
  usePersonWrapped,
  useSwarmWrapped,
  useWrappedAccess,
  useWrappedPeople,
  wrappedYear,
} from "./data";
import { fmtWindow } from "./format";
import { PersonAwardsSlide, personAwards, SwarmAwardsSlide, swarmAwards } from "./slides/awards";
import { BridgeSlide } from "./slides/bridge";
import { CastSlide } from "./slides/cast";
import { ClimbSlide } from "./slides/climb";
import { CoverSlide } from "./slides/cover";
import { DreamingSlide } from "./slides/dreaming";
import { PersonExtrasSlide, personExtras } from "./slides/extras";
import { type IntroKey, personIntros, type SlideIntro, swarmIntros } from "./slides/intros";
import { MemorySlide } from "./slides/memory";
import { ModelsSlide } from "./slides/models";
import { hasNight, NightSlide } from "./slides/night";
import { PersonNumbersSlide, PersonPending } from "./slides/person";
import { PersonaSlide } from "./slides/persona";
import { PERSONA_IDS } from "./slides/persona-visuals";
import { hasRecords, RecordsSlide } from "./slides/records";
import { RhythmSlide } from "./slides/rhythm";
import { SavingsSlide, savingsHeadline } from "./slides/savings";
import { ShareSlide } from "./slides/share";
import { hasShipLog, ShipLogSlide } from "./slides/ship-log";
import { swarmType } from "./slides/swarm-type";
import { TogetherSlide } from "./slides/together";
import { TokensSlide } from "./slides/tokens";
import { TypeSlide } from "./slides/type";
import { WordsSlide } from "./slides/words";
import { YearSlide } from "./slides/year";
import { Stories, type StorySlide } from "./stories";
import type { PersonaId, PersonWrapped, SwarmAwardId, WrappedWindow } from "./types";
import "./wrapped.css";

/** No swarm ran before this year. */
const FIRST_YEAR = 2020;

/** The month the window ends in (0 = January). Later months have not happened. */
function lastMonthOf(window: WrappedWindow): number {
  return new Date(new Date(window.to).getTime() - 1).getMonth();
}

/** The window's last day as a day of `year` (0 = January 1). */
function lastDayIndex(window: WrappedWindow, year: number): number {
  const end = new Date(new Date(window.to).getTime() - 1);
  const day = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
  return Math.round((day - new Date(year, 0, 1).getTime()) / 86_400_000);
}

/**
 * Dev only: `?persona=<id>` shows that persona's slide for the picked person,
 * to review every drawing against real data. Production ignores it.
 */
function withPersonaPreview(person: PersonWrapped | null, id: string | null): PersonWrapped | null {
  if (!import.meta.env.DEV || !person?.persona || !id) return person;
  if (!(PERSONA_IDS as string[]).includes(id)) return person;
  const title = `The ${id
    .split("-")
    .map((w) => (w === "pr" ? "PR" : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ")}`;
  return { ...person, persona: { ...person.persona, id: id as PersonaId, title } };
}

/**
 * Swarm Wrapped: the year in review, full screen outside the app shell.
 * `/wrapped` opens the year of this season. `?user=<id>` picks the person
 * for the personal slides, `?s=<n>` is the slide (1-based).
 */
export default function WrappedPage() {
  const { year: yearParam } = useParams();
  const location = useLocation();
  const access = useWrappedAccess();

  if (!yearParam) {
    return <Navigate to={`/wrapped/${wrappedYear(new Date())}${location.search}`} replace />;
  }
  if (!/^\d{4}$/.test(yearParam)) return <Navigate to="/wrapped" replace />;
  const year = Number(yearParam);
  // A year that has not started, or one before any swarm, has nothing to show.
  if (year < FIRST_YEAR || year > new Date().getFullYear())
    return <Navigate to="/wrapped" replace />;
  if (access === "loading") return <HiveLoadingScreen fullPage />;
  if (access !== "allowed") {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-background px-6">
        <h1 className="text-xl font-semibold">Swarm Wrapped {year}</h1>
        <div className="w-full max-w-md">
          <AccessNote access={access} />
        </div>
        <Button asChild variant="outline">
          <Link to="/">
            <ArrowLeft />
            Back to the dashboard
          </Link>
        </Button>
      </main>
    );
  }
  // Outside the app shell there is no `/status` snapshot and no agent-fs
  // connection. A person's stored avatar can be an agent-fs image: it needs both.
  return (
    <StatusProvider pollIntervalMs={60_000}>
      <AgentFsProvider>
        <WrappedStories year={year} variant="page" />
      </AgentFsProvider>
    </StatusProvider>
  );
}

/**
 * The story itself. `page` is the full-screen route. `overlay` runs over the
 * dashboard page the viewer was on, inside the app shell's providers.
 */
export function WrappedStories({
  year,
  variant,
  onClose,
}: {
  year: number;
  variant: "page" | "overlay";
  onClose?: () => void;
}) {
  const { searchParams, setParam, setParams } = useUrlSearchState();
  const swarmQuery = useSwarmWrapped(year, true);
  // The organization name from /status. The placeholder names count as unset.
  const orgName = storedOrgName(useOptionalStatusContext()?.data?.identity.name);
  const swarmName = orgName && orgName !== "Swarm" ? orgName : null;
  const peopleQuery = useWrappedPeople(year, true);
  const { userId: meId } = useCurrentUser();
  // `?user=` wins. Without it, the signed-in person starts picked when they are on the list.
  const userId =
    searchParams.get("user") ||
    (meId && peopleQuery.data?.some((p) => p.userId === meId) ? meId : null);
  const personQuery = usePersonWrapped(year, userId);
  const audio = useWrappedAudio();

  // Leaving the page stops the tune.
  const audioRef = useRef(audio);
  audioRef.current = audio;
  useEffect(() => () => audioRef.current.stop(), []);

  const swarm = swarmQuery.data;
  const people = peopleQuery.data ?? [];
  const person = withPersonaPreview(personQuery.data ?? null, searchParams.get("persona"));
  const personName = person?.name ?? people.find((p) => p.userId === userId)?.name ?? "this person";
  const lastMonth = swarm ? lastMonthOf(swarm.window) : 11;
  // A swarm below the data minimum has no chapter: the cover says so and nothing follows.
  const quiet =
    !!swarm &&
    !(
      swarm.climb ||
      swarm.savings ||
      swarm.cast ||
      swarm.shipLog ||
      swarm.rhythm ||
      swarm.models ||
      swarm.records ||
      swarm.together ||
      swarm.memory ||
      swarm.tokens ||
      swarm.words ||
      swarm.heat
    );

  const goTo = (index: number) => setParam("s", index + 1, { defaultValue: "1" });
  const tick = () => audio.sfx("tick");

  const slides: StorySlide[] = [
    {
      key: "cover",
      label: "Cover",
      wait: true,
      unnumbered: true,
      content: (
        <CoverSlide
          year={year}
          swarmName={swarmName}
          windowLabel={swarm ? fmtWindow(swarm.window.from, swarm.window.to) : null}
          agents={swarm?.climb?.agents ?? swarm?.cast?.totalAgents ?? null}
          people={swarm?.climb?.people ?? null}
          loading={swarmQuery.isLoading}
          failed={!swarmQuery.isLoading && !swarm}
          quiet={quiet}
          onStart={() => {
            audio.start();
            goTo(1);
          }}
        />
      ),
    },
  ];

  if (swarm && !quiet) {
    const type = swarmType(swarm);
    // The joke before each slide's data, picked from the numbers.
    const intros: Partial<Record<IntroKey, SlideIntro>> = {
      ...swarmIntros(swarm, type?.code ?? null),
      ...(person ? personIntros(person) : {}),
    };
    let chapter = 0;
    const nextIndex = () => String(++chapter).padStart(2, "0");
    if (swarm.climb) {
      slides.push({
        key: "climb",
        intro: intros.climb,
        label: "The climb",
        content: (
          <ClimbSlide climb={swarm.climb} lastMonth={lastMonth} index={nextIndex()} onTick={tick} />
        ),
      });
    }
    if (swarm.savings && savingsHeadline(swarm.savings)) {
      slides.push({
        key: "savings",
        intro: intros.savings,
        label: "The savings",
        content: <SavingsSlide savings={swarm.savings} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.cast && swarm.cast.members.length > 0) {
      slides.push({
        key: "cast",
        intro: intros.cast,
        label: "The cast",
        content: <CastSlide cast={swarm.cast} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.models && swarm.models.top.length > 0) {
      slides.push({
        key: "models",
        intro: intros.models,
        label: "The models",
        content: <ModelsSlide models={swarm.models} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.tokens) {
      slides.push({
        key: "tokens",
        intro: intros.tokens,
        label: "Tokens",
        content: <TokensSlide tokens={swarm.tokens} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.shipLog && hasShipLog(swarm.shipLog)) {
      slides.push({
        key: "ship-log",
        intro: intros["ship-log"],
        label: "Ship log",
        content: <ShipLogSlide ship={swarm.shipLog} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.records && hasRecords(swarm.records)) {
      slides.push({
        key: "records",
        intro: intros.records,
        label: "Records",
        content: <RecordsSlide records={swarm.records} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.together) {
      slides.push({
        key: "together",
        intro: intros.together,
        label: "Together",
        content: (
          <TogetherSlide
            together={swarm.together}
            people={people}
            index={nextIndex()}
            onTick={tick}
          />
        ),
      });
    }
    if (swarm.words) {
      slides.push({
        key: "words",
        intro: intros.words,
        label: "Who talked more",
        content: <WordsSlide words={swarm.words} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.memory) {
      slides.push({
        key: "memory",
        intro: intros.memory,
        label: "Memory",
        content: <MemorySlide memory={swarm.memory} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.memory?.dreaming) {
      slides.push({
        key: "dreaming",
        intro: intros.dreaming,
        label: "Dreaming",
        content: (
          <DreamingSlide dreaming={swarm.memory.dreaming} index={nextIndex()} onTick={tick} />
        ),
      });
    }
    if (swarm.rhythm) {
      slides.push({
        key: "rhythm",
        intro: intros.rhythm,
        label: "Rhythm",
        content: <RhythmSlide rhythm={swarm.rhythm} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarm.heat) {
      slides.push({
        key: "year",
        intro: intros.year,
        label: "The year",
        content: (
          <YearSlide
            heat={swarm.heat}
            year={year}
            lastIndex={lastDayIndex(swarm.window, year)}
            index={nextIndex()}
            onTick={tick}
          />
        ),
      });
    }
    if (swarm.rhythm && hasNight(swarm.rhythm)) {
      slides.push({
        key: "night",
        intro: intros.night,
        label: "While you slept",
        content: <NightSlide rhythm={swarm.rhythm} index={nextIndex()} onTick={tick} />,
      });
    }
    if (swarmAwards(swarm.awards).length > 0) {
      // Awards whose number a slide above already leads with.
      const headlined = new Set<SwarmAwardId>();
      if (swarm.heat) headlined.add("unbroken-chain");
      if (swarm.words) headlined.add("chatterbox");
      if (swarm.tokens) headlined.add("token-furnace");
      if (swarm.together) headlined.add("group-chat");
      if (swarm.memory?.dreaming) headlined.add("lucid-dreamer");
      if (swarm.models) headlined.add("model-sommelier");
      slides.push({
        key: "awards",
        intro: intros.awards,
        label: "Awards",
        content: (
          <SwarmAwardsSlide
            awards={swarm.awards ?? []}
            headlined={headlined}
            index={nextIndex()}
            onTick={tick}
          />
        ),
      });
    }
    if (type) {
      slides.push({
        key: "type",
        intro: intros.type,
        label: "Swarm type",
        content: <TypeSlide type={type} index={nextIndex()} onTick={tick} />,
      });
    }

    // Picking a person opens the slide after the bridge.
    const afterBridge = slides.length + 1;
    slides.push({
      key: "bridge",
      label: "Now pick a person",
      wait: true,
      content: (
        <BridgeSlide
          people={people}
          loading={peopleQuery.isLoading}
          failed={!peopleQuery.isLoading && peopleQuery.data === undefined}
          meId={meId}
          selectedId={userId}
          onPick={(picked) => setParams({ user: picked.userId, s: afterBridge + 1 })}
        />
      ),
    });

    if (userId) {
      slides.push({
        key: `numbers:${userId}`,
        intro: intros.numbers,
        label: `${personName}'s year in numbers`,
        content: person ? (
          <PersonNumbersSlide person={person} lastMonth={lastMonth} onTick={tick} />
        ) : (
          <PersonPending name={personName} loading={personQuery.isLoading} />
        ),
      });
      if (person && personExtras(person).length > 0) {
        slides.push({
          key: `extras:${userId}`,
          intro: intros.extras,
          label: `More about ${personName}`,
          content: (
            <PersonExtrasSlide
              person={person}
              lookups={{ people, cast: swarm.cast?.members ?? [] }}
              onTick={tick}
            />
          ),
        });
      }
      if (person && personAwards(person).length > 0) {
        slides.push({
          key: `awards:${userId}`,
          intro: intros["person-awards"],
          label: `${personName}'s awards`,
          content: <PersonAwardsSlide person={person} onTick={tick} />,
        });
      }
      if (person?.persona) {
        slides.push({
          key: `persona:${userId}`,
          intro: intros.persona,
          label: `${personName}'s persona`,
          amber: true,
          content: (
            <PersonaSlide
              person={person}
              persona={person.persona}
              onReveal={() => audio.sfx("reveal")}
            />
          ),
        });
      }
    }

    slides.push({
      key: "share",
      label: "Share your receipt",
      wait: true,
      content: (
        <ShareSlide
          swarm={swarm}
          person={person}
          swarmName={swarmName}
          sfx={(name) => audio.sfx(name)}
          onReplay={() => goTo(0)}
        />
      ),
    });
  }

  const requested = Number(searchParams.get("s") ?? 1);
  const index = Number.isInteger(requested)
    ? Math.max(0, Math.min(slides.length - 1, requested - 1))
    : 0;

  return (
    // Reduced motion: motion keeps opacity and drops every transform.
    <MotionConfig reducedMotion="user">
      <Stories
        year={year}
        slides={slides}
        index={index}
        onIndexChange={goTo}
        audio={audio}
        variant={variant}
        swarmName={swarmName}
        onClose={onClose}
      />
    </MotionConfig>
  );
}
