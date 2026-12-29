import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { cn } from "@/shared/lib/utils";

export interface AuthPanelProps {
  title: string;
  /** Contexto da etapa, acima do título (ex.: verificação em duas etapas). */
  meta?: string;
  description?: ReactNode;
  children: ReactNode;
  /** Bloco abaixo do formulário (ex.: criar conta). */
  cta?: ReactNode;
  /** Saída para o outro produto. */
  footer?: ReactNode;
  className?: string;
}

/** Cabeçalho, formulário e saídas das telas de acesso dos dois produtos. */
export function AuthPanel({
  title,
  meta,
  description,
  children,
  cta,
  footer,
  className,
}: AuthPanelProps) {
  return (
    <div className={cn("flex w-full flex-col", className)}>
      <header className="mb-7">
        {meta ? <p className="mb-2 text-sm font-medium text-muted-foreground">{meta}</p> : null}
        <h1 className="text-balance text-[2rem] font-semibold leading-tight">{title}</h1>
        {description ? (
          <p className="mt-2 text-base leading-relaxed text-muted-foreground">{description}</p>
        ) : null}
      </header>

      <div>{children}</div>

      {cta ? <div className="mt-8 border-t border-border pt-6">{cta}</div> : null}
      {footer ? <div className={cta ? "mt-1" : "mt-6"}>{footer}</div> : null}
    </div>
  );
}

/** Convite para criar conta, abaixo do formulário de login. */
export function AuthRegisterCta({
  to,
  question,
  label,
  description,
}: {
  to: string;
  question: string;
  label: string;
  description: string;
}) {
  return (
    <Link
      to={to}
      className="group flex items-center justify-between gap-4 rounded-md border border-border-strong px-4 py-3.5 transition-colors duration-150 hover:border-foreground/40 hover:bg-muted"
    >
      <span className="min-w-0">
        <span className="block text-sm text-muted-foreground">{question}</span>
        <span className="block font-semibold text-foreground">{label}</span>
        <span className="mt-0.5 block text-[13px] leading-snug text-muted-foreground">
          {description}
        </span>
      </span>
      <ArrowRight
        className="h-5 w-5 shrink-0 text-primary transition-transform duration-150 group-hover:translate-x-0.5"
        aria-hidden
      />
    </Link>
  );
}

/** Atalho para o outro produto Torres. */
export function AuthProductLink({
  to,
  question,
  label,
}: {
  to: string;
  question: string;
  label: string;
}) {
  return (
    <Link
      to={to}
      className="flex min-h-11 items-center justify-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
    >
      {question} <span className="font-semibold text-foreground underline underline-offset-4">{label}</span>
    </Link>
  );
}
