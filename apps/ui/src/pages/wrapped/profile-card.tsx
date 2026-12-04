import { forwardRef } from "react";
import { Backdrop } from "./backdrop";
import { BrandLogo } from "./brand";
import { PROFILE_SIZE } from "./export";
import { PersonaTitle, personaFacts } from "./slides/persona";
import { PersonaMascot } from "./slides/persona-visuals";
import type { Persona, PersonWrapped } from "./types";

/** The mascot stage is drawn for the tall slide: the square shows it smaller. */
const MASCOT_BOX = 262;
const MASCOT_SCALE = 0.7;

/**
 * The profile card: the persona as a square share image. It is the persona
 * slide in a square, with the same amber stage, title and mascot. `hideNames`
 * drops the person and the swarm name.
 */
export const ProfileCard = forwardRef<
  HTMLDivElement,
  {
    person: PersonWrapped;
    persona: Persona;
    swarmName: string | null;
    hideNames: boolean;
  }
>(function ProfileCard({ person, persona, swarmName, hideNames }, ref) {
  const facts = personaFacts(person, persona);
  const side = Math.round(MASCOT_BOX * MASCOT_SCALE);
  return (
    <div
      ref={ref}
      className="relative overflow-hidden bg-primary text-primary-foreground"
      style={{ width: PROFILE_SIZE, height: PROFILE_SIZE }}
    >
      <Backdrop mood="amber" pulse={0} reduced />
      <div className="relative flex h-full flex-col px-7 py-6">
        <div className="flex items-center gap-2">
          <BrandLogo size={20} ink />
          <span className="text-[13px] font-semibold leading-none">Swarm Wrapped</span>
          <span className="font-mono text-[13px] font-bold leading-none">{person.window.year}</span>
          <span className="ml-auto font-mono text-meta text-primary-foreground/70">
            agent-swarm.dev
          </span>
        </div>
        <div className="mt-5 flex items-center gap-2.5 font-mono text-meta uppercase tracking-[0.14em]">
          <span className="truncate">{hideNames ? "Persona" : `${person.name}'s persona`}</span>
          <span className="h-px min-w-6 flex-1 bg-primary-foreground/20" />
          {swarmName && !hideNames ? <span className="truncate">{swarmName}</span> : null}
        </div>
        <div className="mt-3">
          <PersonaTitle title={persona.title} max={54} />
        </div>
        <div className="flex min-h-0 flex-1 items-end gap-3">
          <div className="flex min-w-0 flex-1 flex-col justify-between self-stretch pt-3">
            {/* Narrow: a prop (a net, a speech bubble) may reach left of the disc. */}
            <p className="line-clamp-4 max-w-[132px] text-[14px] font-medium leading-[1.3]">
              {persona.reason}
            </p>
            <div className="grid gap-2.5 border-t border-primary-foreground/25 pt-3">
              {facts.map((fact) => (
                <div key={fact.label} className="flex min-w-0 items-baseline gap-2">
                  <span className="font-mono text-[20px] font-bold leading-none tracking-[-0.04em] tabular-nums">
                    {fact.value}
                  </span>
                  <span className="truncate text-xs leading-none text-primary-foreground/75">
                    {fact.label}
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="relative mr-3 shrink-0" style={{ width: side, height: side }}>
            <div
              className="absolute left-0 top-0 origin-top-left"
              style={{ transform: `scale(${MASCOT_SCALE})` }}
            >
              <PersonaMascot id={persona.id} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
