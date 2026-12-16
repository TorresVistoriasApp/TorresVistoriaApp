import { Construction } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/shared/ui/button";

/** Aviso dos módulos ainda não integrados à API Torres. Não carrega nem simula dados. */
export function TorresUnavailablePage({ title, backTo }: { title: string; backTo?: { to: string; label: string } }) {
  return (
    <section className="surface mx-auto my-6 w-full max-w-xl space-y-4 p-8 text-center" data-testid="torres-unavailable">
      <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        <Construction className="h-6 w-6" aria-hidden />
      </span>
      <h1 className="text-xl font-bold text-foreground">{title}</h1>
      <p className="text-sm font-semibold text-foreground">Ainda não disponível no modo Torres</p>
      <p className="text-sm text-muted-foreground">
        Esta área ainda não foi integrada à API Torres. Nenhum dado é carregado ou salvo aqui.
      </p>
      {backTo ? (
        <Button asChild variant="outline">
          <Link to={backTo.to}>{backTo.label}</Link>
        </Button>
      ) : null}
    </section>
  );
}

/** Cadastro do autenticador: fica para depois da P1.5.3.6 (login e elevação). Só permite sair; nunca libera o acesso. */
export function TorresMfaEnrollUnavailableScreen({ onCancel }: { onCancel: () => Promise<void> | void }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-canvas px-4">
      <div className="surface w-full max-w-md space-y-4 p-6">
        <h1 className="text-lg font-bold text-foreground">Verificação em duas etapas</h1>
        <p className="text-sm text-muted-foreground">
          Esta conta precisa de um autenticador, e o cadastro ainda não está disponível no modo Torres.
        </p>
        <Button type="button" variant="outline" className="w-full" onClick={() => void onCancel()}>
          Sair
        </Button>
      </div>
    </div>
  );
}
