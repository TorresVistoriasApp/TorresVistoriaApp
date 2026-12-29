import { Check, ClipboardList, Camera, FileCheck2, Lock } from "lucide-react";
import { cn } from "@/shared/lib/utils";

export const WIZARD_STEP_COUNT = 3;

export const WIZARD_STEPS = [
  { step: 1, label: "Fotos", description: "Captura das evidências", icon: Camera },
  { step: 2, label: "Avaliação", description: "Dados e checklist", icon: ClipboardList },
  { step: 3, label: "Laudo", description: "Revisão e PDF", icon: FileCheck2 },
] as const;

export type WizardStep = (typeof WIZARD_STEPS)[number]["step"];

interface InspectionWizardStepperProps {
  currentStep: WizardStep;
  inspectionId?: string;
  onStepClick?: (step: WizardStep) => void;
}

function getStepHint(step: WizardStep): string {
  switch (step) {
    case 1:
      return "Capture as fotografias obrigatórias para liberar a avaliação técnica.";
    case 2:
      return "Preencha os dados, checklist e parecer para liberar o laudo.";
    case 3:
      return "Revise tudo e gere o laudo em PDF.";
  }
}

export function InspectionWizardStepper({
  currentStep,
  inspectionId,
  onStepClick,
}: InspectionWizardStepperProps) {
  return (
    <nav aria-label="Progresso da vistoria" className="w-full">
      <ol className="grid grid-cols-3 gap-2 sm:gap-4">
        {WIZARD_STEPS.map(({ step, label, description, icon: Icon }) => {
          const isCompleted = step < currentStep;
          const isCurrent = step === currentStep;
          const isClickable = Boolean(inspectionId && isCompleted && onStepClick);
          const StatusIcon = isCompleted ? Check : isCurrent ? Icon : Lock;

          const content = (
            <span className="block w-full pt-3 text-left">
              <span
                className={cn(
                  "flex items-center gap-2 text-sm font-semibold sm:text-base",
                  step > currentStep ? "text-subtle-foreground" : "text-foreground",
                )}
              >
                <StatusIcon
                  className={cn(
                    "size-4 shrink-0 sm:size-5",
                    isCompleted && "text-success",
                    isCurrent && "text-primary",
                  )}
                  strokeWidth={2}
                  aria-hidden
                />
                <span className="truncate">{label}</span>
                <span className="sr-only">
                  {isCompleted ? ", concluído" : isCurrent ? ", em andamento" : ", bloqueado"}
                </span>
              </span>
              <span className="mt-0.5 hidden text-sm text-muted-foreground sm:block">
                {description}
              </span>
            </span>
          );

          return (
            <li
              key={step}
              aria-current={isCurrent ? "step" : undefined}
              className={cn(
                "min-w-0 border-t-4",
                isCompleted && "border-success",
                isCurrent && "border-primary",
                step > currentStep && "border-border",
              )}
            >
              {isClickable ? (
                <button
                  type="button"
                  onClick={() => onStepClick?.(step)}
                  aria-label={`Voltar ao passo ${step}: ${label}`}
                  className="w-full rounded-sm underline-offset-4 hover:underline"
                >
                  {content}
                </button>
              ) : (
                content
              )}
            </li>
          );
        })}
      </ol>
      <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
        {getStepHint(currentStep)}
      </p>
    </nav>
  );
}
