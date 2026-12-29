import type { OnboardingStepId } from "@/api/types";

/**
 * The centered title block of a `/setup` step: a large title and one short
 * line under it. The header stepper shows the position of the step. A short
 * viewport (`short:`) tightens it. The shell moves focus to the title on a
 * step change (`data-step-heading`).
 */
export function StepHeader({
  stepId,
  title,
  description,
}: {
  stepId: OnboardingStepId;
  title: string;
  description?: string;
}) {
  return (
    <div className="mx-auto mb-8 flex max-w-[44rem] flex-col items-center text-center sm:mb-10 short:mb-6">
      <h1
        data-step-heading={stepId}
        tabIndex={-1}
        className="text-[1.75rem] leading-[1.1] font-medium tracking-[-0.035em] text-balance outline-none sm:text-4xl sm:leading-[1.05] short:text-[2rem]"
      >
        {title}
      </h1>
      {description ? (
        <p className="mt-3 max-w-[52ch] text-[0.9375rem] leading-relaxed text-pretty text-muted-foreground short:mt-2">
          {description}
        </p>
      ) : null}
    </div>
  );
}
