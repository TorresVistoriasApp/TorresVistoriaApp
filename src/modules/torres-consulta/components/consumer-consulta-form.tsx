import { useState } from "react";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Check, Search } from "lucide-react";
import { Button } from "@/shared/ui/button";
import { Input } from "@/shared/ui/input";
import { Label } from "@/shared/ui/label";
import { cn } from "@/shared/lib/utils";
import { maskChassis, maskPlate } from "@/shared/lib/masks";
import { PRICING_PLANS } from "@/modules/torres-consulta/components/landing/pricing-carousel";
import {
  getConsumerPlanPriceLabel,
  type ConsumerPlanName,
} from "@/modules/torres-consulta/domain/consumer-plan-catalog";
import {
  consumerConsultaFormSchema,
  toConsumerConsultaRequest,
  type ConsumerConsultaFormInput,
  type ConsumerConsultaRequestInput,
} from "@/modules/torres-consulta/schemas/consumer-consulta";

interface ConsumerConsultaFormProps {
  onSubmit: (input: ConsumerConsultaRequestInput) => Promise<void> | void;
  submitting?: boolean;
  defaultPlanName?: ConsumerPlanName;
}

const SEARCH_MODES = [
  { id: "plate", label: "Por placa" },
  { id: "chassis", label: "Por chassi" },
] as const;

export function ConsumerConsultaForm({
  onSubmit,
  submitting,
  defaultPlanName = "Completo",
}: ConsumerConsultaFormProps) {
  const [searchBy, setSearchBy] = useState<"plate" | "chassis">("plate");

  const {
    control,
    handleSubmit,
    watch,
    setValue,
    formState: { errors },
  } = useForm<ConsumerConsultaFormInput>({
    resolver: zodResolver(consumerConsultaFormSchema),
    defaultValues: {
      searchBy: "plate",
      plate: "",
      chassis: "",
      planName: defaultPlanName,
    },
  });

  const selectedPlan = watch("planName");
  const selectedPlanData = PRICING_PLANS.find((plan) => plan.name === selectedPlan);
  const priceLabel = getConsumerPlanPriceLabel(selectedPlan);

  const switchMode = (mode: "plate" | "chassis") => {
    setSearchBy(mode);
    setValue("searchBy", mode);
    setValue(mode === "plate" ? "chassis" : "plate", "");
  };

  return (
    <form
      onSubmit={handleSubmit((data) => onSubmit(toConsumerConsultaRequest(data)))}
      className="space-y-8"
    >
      <div className="space-y-3">
        <div className="landing-segment inline-flex! w-full sm:w-auto">
          {SEARCH_MODES.map((mode) => (
            <button
              key={mode.id}
              type="button"
              onClick={() => switchMode(mode.id)}
              aria-pressed={searchBy === mode.id}
              className={cn(
                "relative z-10 flex-1 whitespace-nowrap rounded-md px-5 py-2 text-sm font-semibold transition-colors duration-150",
                searchBy === mode.id
                  ? "bg-card text-foreground shadow-soft"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {mode.label}
            </button>
          ))}
        </div>

        {searchBy === "plate" ? (
          <div className="space-y-2">
            <Label htmlFor="consumer-consulta-plate">Placa do veículo</Label>
            <Controller
              control={control}
              name="plate"
              render={({ field }) => (
                <div className="plate flex! w-full max-w-sm transition-shadow duration-150 focus-within:ring-2 focus-within:ring-primary focus-within:ring-offset-2">
                  <span className="plate-band h-6 px-3 text-xs" aria-hidden>
                    <span>BRASIL</span>
                    <span>BR</span>
                  </span>
                  <input
                    id="consumer-consulta-plate"
                    placeholder="ABC1D23"
                    autoComplete="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    aria-invalid={Boolean(errors.plate)}
                    className="plate-code h-16 w-full bg-transparent px-3 text-center text-[2.25rem] text-ink outline-none placeholder:text-[#8d9097]"
                    value={field.value ?? ""}
                    onChange={(event) => field.onChange(maskPlate(event.target.value))}
                  />
                </div>
              )}
            />
            {errors.plate && <p className="text-sm text-destructive">{errors.plate.message}</p>}
          </div>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="consumer-consulta-chassis">Chassi</Label>
            <Controller
              control={control}
              name="chassis"
              render={({ field }) => (
                <Input
                  id="consumer-consulta-chassis"
                  placeholder="9BWZZZ377VT004251"
                  autoComplete="off"
                  className="font-mono uppercase tracking-wider"
                  value={field.value ?? ""}
                  onChange={(event) => field.onChange(maskChassis(event.target.value))}
                />
              )}
            />
            {errors.chassis && <p className="text-sm text-destructive">{errors.chassis.message}</p>}
          </div>
        )}
      </div>

      <div className="space-y-3">
        <p id="consumer-consulta-plano" className="text-sm font-medium text-foreground">
          Escolha o plano
        </p>
        <div
          role="group"
          aria-labelledby="consumer-consulta-plano"
          className="grid gap-3 sm:grid-cols-3"
        >
          {PRICING_PLANS.map((plan) => {
            const isSelected = selectedPlan === plan.name;
            return (
              <button
                key={plan.name}
                type="button"
                onClick={() => setValue("planName", plan.name as ConsumerPlanName)}
                aria-pressed={isSelected}
                className={cn(
                  "flex items-center justify-between gap-3 rounded-lg border p-4 text-left transition-colors duration-150 sm:flex-col sm:items-start",
                  isSelected
                    ? "border-primary bg-brand-subtle ring-1 ring-primary"
                    : "border-border-strong bg-card hover:border-foreground/40",
                )}
              >
                <span className="flex min-w-0 items-center gap-3 sm:w-full sm:justify-between">
                  <span className="font-display text-lg font-semibold text-foreground">
                    {plan.name}
                  </span>
                  <span
                    className={cn(
                      "order-first flex size-5 shrink-0 items-center justify-center rounded-full border sm:order-none",
                      isSelected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border-strong",
                    )}
                    aria-hidden
                  >
                    {isSelected && <Check className="size-3.5" strokeWidth={3} />}
                  </span>
                </span>
                <span className="shrink-0 text-right sm:text-left">
                  <span className="ui-metric block text-xl font-semibold text-foreground">
                    R$ {plan.price}
                  </span>
                  <span className="block text-[13px] text-muted-foreground">
                    {plan.highlighted ? "Recomendado" : "Pagamento avulso"}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        {errors.planName && <p className="text-sm text-destructive">{errors.planName.message}</p>}
      </div>

      <div className="flex flex-col gap-5 border-t border-border pt-6 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="flex items-baseline gap-2">
            <span className="ui-metric text-[1.75rem] font-semibold leading-none text-foreground">
              {priceLabel}
            </span>
            {selectedPlanData?.originalPrice && (
              <s className="text-sm text-subtle-foreground">R$ {selectedPlanData.originalPrice}</s>
            )}
          </p>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Valor desta consulta, no cartão ou PIX.
          </p>
        </div>
        <Button type="submit" size="lg" disabled={submitting} className="w-full sm:w-auto">
          <Search className="h-5 w-5" aria-hidden />
          {submitting ? "Processando..." : `Consultar por ${priceLabel}`}
        </Button>
      </div>
    </form>
  );
}
