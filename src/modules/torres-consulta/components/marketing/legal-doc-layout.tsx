import { Link, useLocation } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { cn } from "@/shared/lib/utils";
import type { ReactNode } from "react";

export interface LegalSection {
  id: string;
  title: string;
}

interface LegalDocLayoutProps {
  sections: LegalSection[];
  children: ReactNode;
}

const LEGAL_NAV = [
  { label: "Privacidade", path: ROUTES.privacy },
  { label: "Termos de Uso", path: ROUTES.termos },
  { label: "LGPD", path: ROUTES.lgpd },
  { label: "Cookies", path: ROUTES.cookies },
] as const;

export function LegalDocLayout({ sections, children }: LegalDocLayoutProps) {
  const { pathname } = useLocation();

  return (
    <div className="grid gap-10 lg:grid-cols-[240px_1fr]">
      <aside className="lg:sticky lg:top-24 lg:self-start">
        <nav aria-label="Documentos legais" className="mb-6 space-y-1">
          <p className="mb-3 text-sm font-semibold text-foreground">Documentos</p>
          {LEGAL_NAV.map((doc) => (
            <Link
              key={doc.path}
              to={doc.path}
              className={cn(
                "flex min-h-11 items-center rounded-md px-3 text-sm font-medium lg:min-h-10 transition-colors",
                pathname === doc.path
                  ? "bg-ink text-white"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              {doc.label}
            </Link>
          ))}
        </nav>
        <nav
          aria-label="Índice do documento"
          className="hidden border-t border-border/60 pt-6 lg:block"
        >
          <p className="mb-3 text-sm font-semibold text-foreground">Nesta página</p>
          <ul className="space-y-1">
            {sections.map((section) => (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  className="block rounded-lg px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                >
                  {section.title}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </aside>
      <article className="min-w-0 max-w-3xl space-y-10 text-base leading-relaxed text-muted-foreground">
        {children}
      </article>
    </div>
  );
}

export function LegalSectionBlock({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-28">
      <h2 className="text-2xl font-semibold">{title}</h2>
      <div className="mt-3 space-y-3">{children}</div>
    </section>
  );
}
