import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { cn } from "@/shared/lib/utils";

type QueryMode = "plate" | "chassis";

const MODES = [
  { id: "plate" as const, label: "Placa" },
  { id: "chassis" as const, label: "Chassi" },
] as const;

/** Busca do hero. No modo placa, o campo tem o desenho da própria placa Mercosul. */
export function HeroConsultaForm() {
  const navigate = useNavigate();
  const [mode, setMode] = useState<QueryMode>("plate");
  const [value, setValue] = useState("");
  const isPlate = mode === "plate";

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    const params = new URLSearchParams();
    if (isPlate) {
      params.set("placa", value.trim().toUpperCase());
    } else {
      params.set("chassi", value.trim().toUpperCase());
    }
    navigate(`${ROUTES.consultaRegister}?${params.toString()}`);
  };

  return (
    <form
      id="consultar"
      onSubmit={handleSubmit}
      className="w-full max-w-[34rem] scroll-mt-40"
      aria-label="Formulário de consulta veicular"
    >
      <fieldset className="mb-3">
        <legend className="sr-only">Tipo de consulta</legend>
        <div className="flex gap-1">
          {MODES.map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => {
                setMode(option.id);
                setValue("");
              }}
              aria-pressed={mode === option.id}
              className={cn(
                "rounded-md px-4 text-[15px] font-medium transition-colors duration-150",
                mode === option.id
                  ? "bg-white/15 text-white"
                  : "text-ink-muted hover:bg-white/5 hover:text-white",
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      </fieldset>

      <div className="flex flex-col gap-3 sm:flex-row">
        <label
          htmlFor="vehicle-identifier"
          className={cn(
            "plate min-w-0 flex-1 cursor-text rounded-lg border-0 ring-0 transition-shadow duration-150",
            "focus-within:ring-4 focus-within:ring-primary",
          )}
        >
          <span
            className={cn("plate-band h-6 px-3 text-xs", !isPlate && "justify-start bg-ink-border")}
          >
            <span className="sr-only">{isPlate ? "Placa do veículo" : "Chassi do veículo"}</span>
            <span aria-hidden>{isPlate ? "BRASIL" : "Número do chassi"}</span>
            {isPlate && <span aria-hidden>BR</span>}
          </span>
          <input
            id="vehicle-identifier"
            value={value}
            onChange={(e) => setValue(e.target.value.toUpperCase())}
            placeholder={isPlate ? "ABC1D23" : "17 caracteres"}
            maxLength={isPlate ? 7 : 17}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            aria-describedby="consulta-hint"
            className={cn(
              "plate-code h-14 w-full bg-transparent px-3 text-center text-ink outline-none placeholder:text-[#8d9097] sm:h-[3.75rem]",
              isPlate
                ? "text-[2rem] tracking-[0.12em] sm:text-[2.25rem]"
                : "text-lg placeholder:normal-case placeholder:tracking-normal",
            )}
          />
        </label>

        <button
          type="submit"
          className="inline-flex h-14 shrink-0 items-center justify-center gap-2 rounded-lg bg-primary px-7 text-base font-semibold text-primary-foreground transition-colors duration-150 hover:bg-primary-hover sm:h-auto"
        >
          Consultar agora
          <ArrowRight className="h-5 w-5" aria-hidden />
        </button>
      </div>

      <p id="consulta-hint" className="mt-3 text-sm text-ink-muted">
        {isPlate
          ? "Aceita placa antiga e Mercosul. Cadastro grátis para começar."
          : "Informe os 17 caracteres do chassi. Cadastro grátis para começar."}
      </p>
    </form>
  );
}
