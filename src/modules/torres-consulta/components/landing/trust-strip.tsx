const TRUST_ITEMS = [
  { title: "Bases oficiais", detail: "e parceiros do setor" },
  { title: "Resultado na hora", detail: "após a confirmação do pagamento" },
  { title: "Relatório em PDF", detail: "salvo na sua conta" },
  { title: "Dados protegidos", detail: "conforme a LGPD" },
] as const;

export function TrustStrip() {
  return (
    <section
      aria-label="Por que escolher a Torres Consulta"
      className="on-dark relative z-10 border-t border-white/10 bg-ink-deep"
    >
      <ul className="mx-auto grid max-w-7xl grid-cols-2 gap-x-6 gap-y-6 px-4 py-8 sm:px-6 lg:grid-cols-4 lg:px-8">
        {TRUST_ITEMS.map((item) => (
          <li key={item.title}>
            <p className="font-display text-lg font-medium leading-tight text-white">
              {item.title}
            </p>
            <p className="mt-1 text-sm text-ink-muted">{item.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
