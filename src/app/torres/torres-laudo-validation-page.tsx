import { useQuery } from "@tanstack/react-query";
import { CheckCircle, RefreshCw, ShieldAlert, ShieldCheck, ShieldX, XCircle } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import {
  laudoValidationFields,
  laudoValidationQueryOptions,
  laudoValidationScreen,
  type FoundLaudo,
  type LaudoValidationScreen,
} from "@/app/torres/torres-laudo-validation";
import { ROUTES } from "@/config/routes";
import { createTorresLaudoVerificationApi } from "@/infra/torres-api";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { cn } from "@/shared/lib/utils";
import { Button } from "@/shared/ui/button";
import { Card, CardContent } from "@/shared/ui/card";

/**
 * Validação pública do laudo no modo Torres (P1.7.4): `/validar/:codigo`, sem sessão. Mesma identidade visual da
 * página do legado (cartão com faixa de status, campos e aviso sobre a conferência), sem importar a implementação
 * dele nem falar com o Supabase. Sem Turnstile nesta etapa (o backend Torres limita por IP).
 */
export function TorresLaudoValidationPage() {
  const { codigo = "" } = useParams<{ codigo: string }>();
  const [api] = useState(() => createTorresLaudoVerificationApi());
  const query = useQuery(laudoValidationQueryOptions(api, codigo));
  return (
    <TorresLaudoValidationView
      code={codigo}
      screen={laudoValidationScreen(query)}
      retrying={query.isFetching}
      onRetry={() => void query.refetch()}
    />
  );
}

function ValidationField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5 border-b border-border py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="text-sm font-semibold text-foreground sm:text-right">{value}</span>
    </div>
  );
}

function RetryButton({ onRetry, retrying, label = "Tentar novamente" }: { onRetry: () => void; retrying: boolean; label?: string }) {
  return (
    <Button type="button" variant="outline" className="touch-target" onClick={onRetry} disabled={retrying}>
      <RefreshCw className={cn("mr-2 h-4 w-4", retrying && "animate-spin")} aria-hidden />
      {retrying ? "Verificando…" : label}
    </Button>
  );
}

const SystemLink = () => (
  <Button asChild variant="outline" className="mt-6 w-full touch-target">
    <Link to={ROUTES.login}>Acessar sistema Torres Vistoria</Link>
  </Button>
);

const BANNERS = {
  valid: {
    tone: "border-success-border bg-success-subtle",
    text: "text-success",
    Icon: CheckCircle,
    title: "LAUDO VÁLIDO",
    lead: "Verificação oficial Torres Vistoria",
  },
  tampered: {
    tone: "border-destructive/30 bg-destructive/10",
    text: "text-destructive",
    Icon: ShieldX,
    title: "FALHA DE INTEGRIDADE",
    lead: "O laudo está registrado, mas o arquivo guardado não corresponde ao emitido. Não confie em cópias deste documento e procure a empresa emissora.",
  },
  unverifiable: {
    tone: "border-warning-border bg-warning-subtle",
    text: "text-warning",
    Icon: ShieldAlert,
    title: "LAUDO REGISTRADO",
    lead: "O laudo está registrado, mas o arquivo não pôde ser conferido agora. Tente novamente em instantes.",
  },
} as const;

/** Contêiner de cada tela, com o estado exposto aos testes (o `Card` compartilhado não repassa atributos). */
function Screen({ state, children }: { state: string; children: ReactNode }) {
  return (
    <section data-testid="laudo-validation" data-state={state} aria-live="polite">
      {children}
    </section>
  );
}

function FoundLaudoCard({ kind, laudo, retrying, onRetry }: { kind: keyof typeof BANNERS; laudo: FoundLaudo; retrying: boolean; onRetry: () => void }) {
  const banner = BANNERS[kind];
  return (
    <Screen state={kind}>
      <Card className="overflow-hidden">
        <div className={cn("border-b px-6 py-10 text-center", banner.tone)}>
          <banner.Icon className={cn("mx-auto mb-3 h-14 w-14", banner.text)} strokeWidth={1.75} aria-hidden />
          <h1 className={cn("text-2xl font-bold tracking-wide", banner.text)}>{banner.title}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{banner.lead}</p>
        </div>
        <CardContent className="px-6 pb-8 pt-2">
          <div className="rounded-lg border border-border bg-muted px-4">
            {laudoValidationFields(laudo).map((field) => (
              <ValidationField key={field.label} label={field.label} value={field.value} />
            ))}
          </div>
          {kind === "unverifiable" ? (
            <div className="mt-6 flex justify-center">
              <RetryButton onRetry={onRetry} retrying={retrying} label="Conferir novamente" />
            </div>
          ) : null}
          <div className="mt-6 flex items-start gap-2 rounded-lg border border-success-border bg-success-subtle p-4 text-xs text-muted-foreground">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
            <p>
              A integridade do documento é verificada comparando o hash SHA-256 do arquivo PDF armazenado com o registro
              feito no momento da emissão do laudo.
            </p>
          </div>
          <SystemLink />
        </CardContent>
      </Card>
    </Screen>
  );
}

export interface TorresLaudoValidationViewProps {
  code: string;
  screen: LaudoValidationScreen;
  retrying: boolean;
  onRetry: () => void;
}

export function TorresLaudoValidationView({ code, screen, retrying, onRetry }: TorresLaudoValidationViewProps) {
  switch (screen.kind) {
    case "loading":
      return (
        <Screen state="loading">
          <LoadingSpinner label="Verificando laudo..." />
        </Screen>
      );
    case "error":
      return (
        <Screen state="error">
          <Card>
            <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
              <ShieldAlert className="h-10 w-10 text-destructive" aria-hidden />
              <h1 className="text-lg font-semibold text-foreground">Não foi possível validar o laudo</h1>
              <p className="text-sm text-destructive" role="alert">
                {screen.message}
              </p>
              <RetryButton onRetry={onRetry} retrying={retrying} />
            </CardContent>
          </Card>
        </Screen>
      );
    case "not_found":
      return (
        <Screen state="not_found">
          <Card className="overflow-hidden border-destructive/30">
            <div className="bg-destructive/10 px-6 py-8 text-center">
              <XCircle className="mx-auto mb-3 h-12 w-12 text-destructive" aria-hidden />
              <h1 className="text-xl font-bold tracking-wide text-destructive">LAUDO NÃO ENCONTRADO</h1>
              <p className="mt-2 text-sm text-muted-foreground">Código inválido ou laudo inexistente. Confira o código impresso no laudo.</p>
            </div>
            <CardContent className="py-6 text-center">
              <p className="text-xs text-muted-foreground">
                Código informado: <span className="break-all font-mono">{code}</span>
              </p>
            </CardContent>
          </Card>
        </Screen>
      );
    default:
      return <FoundLaudoCard kind={screen.kind} laudo={screen.laudo} retrying={retrying} onRetry={onRetry} />;
  }
}
