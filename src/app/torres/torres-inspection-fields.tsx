import { useId, type ReactNode } from "react";
import type { FieldErrors, UseFormRegister } from "react-hook-form";
import { SITUATION_LABELS } from "@/app/torres/torres-inspection-detail";
import { INSPECTION_DATE_RANGE, type InspectionFormValues } from "@/app/torres/torres-inspection-form";
import type { TorresInspectionContentField, TorresInspectionType } from "@/infra/torres-api";
import { CAR_BRANDS } from "@/modules/torres-vistoria/domain/vehicle-brands";
import { FormField } from "@/shared/components/forms/form-field";
import { formGridClass, formGridFullWidthClass, selectInputClass } from "@/shared/lib/form-styles";
import { Button } from "@/shared/ui/button";
import { Input } from "@/shared/ui/input";

/** Sugestões de digitação: o campo é livre, como no backend. */
const FUELS = ["Flex", "Gasolina", "Etanol", "Diesel", "GNV", "Elétrico", "Híbrido"];

/** Tipos ativos da empresa da sessão. */
export type InspectionTypesState =
  | { status: "loading" }
  | { status: "error"; message: string; onRetry: () => void }
  | { status: "ready"; types: readonly TorresInspectionType[] };

/** Os 20 campos da vistoria, em seções. Só os controles: regras em torres-inspection-form.ts. */
export function TorresInspectionFields({
  register,
  errors,
  types,
  currentTypeId = null,
}: {
  register: UseFormRegister<InspectionFormValues>;
  errors: FieldErrors<InspectionFormValues>;
  types: InspectionTypesState;
  /** Tipo que a vistoria já tem (edição): sempre aparece, mesmo sem a lista ou se não estiver mais ativo. */
  currentTypeId?: string | null;
}) {
  const id = useId();
  const input = (name: TorresInspectionContentField, label: string, props: Parameters<typeof Input>[0] = {}, className?: string) => (
    <FormField label={label} error={errors[name]?.message} {...(className ? { className } : {})}>
      {/* `off`: os dados são do cliente, não de quem digita, e não devem ficar no preenchimento automático. */}
      <Input autoComplete="off" {...props} {...register(name)} />
    </FormField>
  );
  const digits = { inputMode: "numeric" } as const;
  const activeTypes = types.status === "ready" ? types.types : [];
  const otherTypes = activeTypes.filter((type) => type.id !== currentTypeId);
  const currentTypeLabel =
    activeTypes.find((type) => type.id === currentTypeId)?.name ??
    { loading: "Tipo atual (carregando o nome…)", error: "Tipo atual (nome indisponível)", ready: "Tipo atual (não está mais ativo)" }[types.status];
  // Sem a lista não se troca o tipo; com ela, dá para ao menos retirar o que a vistoria tem.
  const typeLocked = activeTypes.length === 0 && !(types.status === "ready" && currentTypeId);

  return (
    <>
      <Section title="Dados da vistoria">
        <div>
          <FormField label="Tipo de vistoria" error={errors.inspectionTypeId?.message}>
            <select className={selectInputClass} disabled={typeLocked} {...register("inspectionTypeId")}>
              <option value="">{types.status === "loading" ? "Carregando tipos…" : "Sem tipo definido"}</option>
              {/* Posição fixa: a opção escolhida não sai do lugar quando a lista chega. */}
              {currentTypeId ? <option value={currentTypeId}>{currentTypeLabel}</option> : null}
              {otherTypes.map((type) => (
                <option key={type.id} value={type.id}>
                  {type.name}
                </option>
              ))}
            </select>
          </FormField>
          {types.status === "error" ? (
            <div className="mt-2 space-y-2">
              <p role="alert" className="text-sm text-destructive">
                {types.message}
              </p>
              <Button type="button" variant="outline" size="sm" onClick={types.onRetry}>
                Carregar tipos de novo
              </Button>
            </div>
          ) : null}
          {types.status === "ready" && activeTypes.length === 0 ? (
            <p role="status" className="mt-2 text-sm text-muted-foreground">
              Esta empresa não tem tipos de vistoria ativos. {currentTypeId ? "Você pode manter o tipo atual." : "Você pode continuar sem definir o tipo."}
            </p>
          ) : null}
        </div>
        {input("inspectionDate", "Data", { type: "date", ...INSPECTION_DATE_RANGE })}
        {input("inspectionTime", "Hora", { type: "time" })}
        {input("location", "Local")}
      </Section>

      <Section title="Cliente">
        {input("clientName", "Nome", {}, formGridFullWidthClass)}
        {input("clientDocument", "CPF/CNPJ")}
        {input("clientPhone", "Telefone", { type: "tel" })}
        {input("clientEmail", "E-mail", { type: "email" }, formGridFullWidthClass)}
      </Section>

      <Section title="Veículo">
        {input("plate", "Placa", { className: "uppercase" })}
        {input("chassis", "Chassi", { className: "uppercase" })}
        {input("renavam", "Renavam", digits)}
        {input("brand", "Marca", { list: `${id}-marcas` })}
        {input("model", "Modelo")}
        {input("version", "Versão")}
        {input("color", "Cor")}
        {input("fuel", "Combustível", { list: `${id}-combustiveis` })}
        {input("manufactureYear", "Ano de fabricação", digits)}
        {input("modelYear", "Ano do modelo", digits)}
        {input("mileage", "Quilometragem", digits)}
        <FormField label="Situação" error={errors.situation?.message}>
          <select className={selectInputClass} {...register("situation")}>
            <option value="">Não informada</option>
            {Object.entries(SITUATION_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </FormField>
      </Section>
      <Suggestions id={`${id}-marcas`} values={CAR_BRANDS} />
      <Suggestions id={`${id}-combustiveis`} values={FUELS} />
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="surface p-5 sm:p-6">
      <h2 id={titleId} className="mb-4 text-base font-bold text-foreground">
        {title}
      </h2>
      <div className={formGridClass}>{children}</div>
    </section>
  );
}

function Suggestions({ id, values }: { id: string; values: readonly string[] }) {
  return (
    <datalist id={id}>
      {values.map((value) => (
        <option key={value} value={value} />
      ))}
    </datalist>
  );
}
