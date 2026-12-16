import { useCallback, useEffect, useState } from "react";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { discardTorresLocalWork, readTorresLocalWork, type TorresLocalWork } from "@/app/torres/torres-local-data";
import { describeWork, workNeedingAttention } from "@/app/torres/torres-local-work";
import { useUser } from "@/core/auth/user-context";
import { useTenantContext } from "@/core/tenant/tenant-context";
import { RETENTION_DAYS } from "@/modules/torres-vistoria/draft/lib/local-retention";
import { ConfirmDialog } from "@/shared/components/confirm-dialog";
import { useToast } from "@/shared/hooks/use-toast";
import { Button } from "@/shared/ui/button";

const formatDay = (date: Date) => date.toLocaleDateString("pt-BR");

/** Aviso de retenção do trabalho local da conta (P1.5.3.5). As telas que o criam ainda não existem no modo Torres. */
export function TorresLocalWorkNotice() {
  const { userId } = useUser();
  const { tenantId, company } = useTenantContext();
  const { toast } = useToast();
  const [work, setWork] = useState<readonly TorresLocalWork[]>([]);

  const refresh = useCallback(async () => {
    // Sem conseguir ler, o aviso fica para a próxima: nada depende dele.
    const report = await readTorresLocalWork().catch(() => null);
    setWork(report?.status === "found" ? report.work : []);
  }, []);
  useEffect(() => {
    if (userId) void refresh();
  }, [userId, refresh]);

  const discard = async (item: TorresLocalWork) => {
    const done = await discardTorresLocalWork(item).catch(() => null);
    if (done === true) toast("Trabalho local descartado.");
    else toast({ title: done === false ? "O trabalho mudou desde o aviso. Nada foi apagado." : "Não foi possível descartar. Nada foi apagado.", type: "error" });
    await refresh();
  };

  return <TorresLocalWorkNoticeView work={work} tenantId={tenantId} companyName={company?.trade_name ?? null} onDiscard={discard} />;
}

export function TorresLocalWorkNoticeView({
  work,
  tenantId,
  companyName,
  onDiscard,
  now,
}: {
  work: readonly TorresLocalWork[];
  tenantId: string | null;
  companyName: string | null;
  onDiscard: (item: TorresLocalWork) => Promise<void>;
  now?: Date;
}) {
  const { listTenants } = useTorresAuth();
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [confirming, setConfirming] = useState<TorresLocalWork | null>(null);
  const items = workNeedingAttention(work, now);
  const others = items.some(({ item }) => item.tenantId !== tenantId);

  useEffect(() => {
    if (!others) return;
    let active = true;
    listTenants().then(
      (tenants) => active && setNames(new Map(tenants.flatMap((tenant) => (tenant.displayName ? [[tenant.tenantId, tenant.displayName]] : [])))),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [others, listTenants]);

  if (items.length === 0) return null;
  return (
    <section role="status" aria-label="Trabalho guardado neste aparelho" className="relative z-40 space-y-2 border-b border-warning-border bg-warning-subtle px-4 py-3 text-sm text-foreground">
      {items.map(({ item, status, lastActivityAt, deadline }) => {
        const current = item.tenantId === tenantId;
        const name = current ? (companyName ?? "Empresa atual") : (names.get(item.tenantId) ?? "Outra empresa desta conta");
        return (
          <div key={item.tenantId} className="flex flex-wrap items-center gap-3">
            <p>
              <strong>{name}</strong>: {describeWork(item)} ainda neste aparelho. Última atividade em {formatDay(lastActivityAt)};{" "}
              {status === "overdue" ? `o prazo de ${RETENTION_DAYS} dias terminou em ${formatDay(deadline)}` : `o prazo termina em ${formatDay(deadline)}`}. Nada é apagado sem a sua confirmação.
            </p>
            {status === "overdue" &&
              (current ? (
                <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(item)}>
                  Descartar…
                </Button>
              ) : (
                <span className="text-muted-foreground">Entre nessa empresa para decidir.</span>
              ))}
          </div>
        );
      })}
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title="Descartar o trabalho guardado?"
        description={confirming ? `${describeWork(confirming)} de ${companyName ?? "esta empresa"} serão apagados deste aparelho e não será possível recuperar.` : undefined}
        confirmLabel="Descartar"
        cancelLabel="Manter"
        destructive
        onConfirm={async () => {
          const item = confirming;
          setConfirming(null);
          if (item) await onDiscard(item);
        }}
      />
    </section>
  );
}
