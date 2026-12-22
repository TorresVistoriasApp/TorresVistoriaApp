import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createTorresAppActions, toAppContexts, type TorresAppSession } from "@/app/torres/torres-app-contexts";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { TorresElevationProvider } from "@/app/torres/torres-elevation-provider";
import { TorresInspectionsViewProvider } from "@/app/torres/torres-inspections-view";
import { createSingleFlight } from "@/app/torres/torres-forms";
import { readTorresLocalWork } from "@/app/torres/torres-local-data";
import { confirmSignOut, describeSignOutPrompt, type SignOutPrompt } from "@/app/torres/torres-sign-out";
import { confirmDiscard } from "@/app/torres/torres-unsaved-changes";
import { AuthContext } from "@/core/auth/auth-context";
import { PrincipalContext } from "@/core/auth/principal-context";
import { SessionContext } from "@/core/auth/session-context";
import { UserContext } from "@/core/auth/user-context";
import { PermissionProvider } from "@/core/rbac/permission-context";
import { TenantContext } from "@/core/tenant/tenant-context";
import { ConfirmDialog } from "@/shared/components/confirm-dialog";
import { useToast } from "@/shared/hooks/use-toast";
import { currentStorageContext } from "@/shared/lib/session-storage";

/** Publica a sessão Torres nos contextos do aplicativo (regras em torres-app-contexts.ts). */
export function TorresAppSessionProviders({ current, children }: { current: TorresAppSession | null; children: ReactNode }) {
  const { login, logout, revalidate, listTenants } = useTorresAuth();
  const { toast } = useToast();
  const [prompt, setPrompt] = useState<{ content: SignOutPrompt; names: ReadonlyMap<string, string> } | null>(null);
  const answerPrompt = useRef<((proceed: boolean) => void) | null>(null);
  const answer = (proceed: boolean) => {
    answerPrompt.current?.(proceed);
    answerPrompt.current = null;
    setPrompt(null);
  };
  // A sessão acabou ou mudou com a pergunta aberta: não há mais o que confirmar.
  useEffect(() => () => answerPrompt.current?.(false), []);

  const confirm = useCallback(async () => {
    const { isCurrent } = currentStorageContext();
    if (!isCurrent()) {
      // Espaço bloqueado (a sessão mudou em outra aba): sem poder ver o que seria apagado, não se sai.
      void revalidate();
      toast({ title: "Sua sessão está sendo verificada. Tente sair de novo em instantes.", type: "error" });
      return false;
    }
    // Formulário preenchido e não salvo: pergunta a tela que o mostra.
    if (!(await confirmDiscard())) return false;
    return confirmSignOut({
      readWork: readTorresLocalWork,
      isCurrent,
      ask: async (content) => {
        const tenants = content.kind === "discard" ? await listTenants().catch(() => []) : [];
        const names = new Map(tenants.flatMap((tenant) => (tenant.displayName ? [[tenant.tenantId, tenant.displayName] as const] : [])));
        return new Promise<boolean>((resolve) => {
          answerPrompt.current = resolve;
          setPrompt({ content, names });
        });
      },
    });
  }, [listTenants, revalidate, toast]);

  const actions = useMemo(() => {
    const create = createTorresAppActions({ login, logout, revalidate }, (message) => toast({ title: message, type: "error" }), confirm);
    const flight = createSingleFlight(() => create.signOut());
    // Cliques repetidos: uma pergunta e uma saída só.
    return { ...create, signOut: async () => void (await flight.run()) };
  }, [login, logout, revalidate, toast, confirm]);
  const contexts = useMemo(() => toAppContexts(current, actions), [current, actions]);

  return (
    <SessionContext.Provider value={contexts.session}>
      <PrincipalContext.Provider value={contexts.principal}>
        <AuthContext.Provider value={contexts.auth}>
          <UserContext.Provider value={contexts.user}>
            <TenantContext.Provider value={contexts.tenant}>
              <PermissionProvider>
                <TorresElevationProvider>
                  <TorresInspectionsViewProvider>{children}</TorresInspectionsViewProvider>
                </TorresElevationProvider>
              </PermissionProvider>
              <ConfirmDialog
                open={prompt !== null}
                onOpenChange={(open) => {
                  if (!open) answer(false);
                }}
                {...describeSignOutPrompt(prompt?.content ?? { kind: "unverified" }, (tenantId) => prompt?.names.get(tenantId) ?? null)}
                cancelLabel="Continuar conectado"
                onConfirm={() => answer(true)}
              />
            </TenantContext.Provider>
          </UserContext.Provider>
        </AuthContext.Provider>
      </PrincipalContext.Provider>
    </SessionContext.Provider>
  );
}
