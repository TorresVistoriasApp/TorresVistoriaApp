import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.4.4.2 — testes de ARQUITETURA dos dados de negócio. Impedem que um módulo
 * novo de empresa (esquema `vistoria`) fuja do padrão:
 * - repositório sem TenantTransaction (empresa por argumento solto);
 * - consulta a tabela de empresa sem `tenant_id = $1`;
 * - serviço que fale com o banco fora de `withTenantTransaction`;
 * - rota de negócio sem `requirePrincipal` ou sem `tenantScopeOf`;
 * - Supabase no backend ou no cliente Torres;
 * - tabela de negócio sem RLS (ENABLE + FORCE) por `app.tenant_id`.
 * O comportamento no PostgreSQL real está em inspection-types.integration.test.ts.
 */

const ROOT = path.resolve(__dirname, "../..");
const VISTORIA_MODULE = path.join(ROOT, "server/src/modules/vistoria");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : full.endsWith(".ts") ? [full] : [];
  });
}

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");
const source = (file: string) => readFileSync(file, "utf8");
/** Sem comentários (o texto explicativo cita nomes proibidos). */
const code = (file: string) => source(file).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
const vistoriaFiles = filesUnder(VISTORIA_MODULE);

/** Literais de string/template do arquivo que contêm SQL de tabelas de empresa. */
function businessSql(file: string): string[] {
  const literals = [...code(file).matchAll(/`[^`]*`|"(?:[^"\\]|\\.)*"/g)].map((match) => match[0]);
  return literals.filter((text) => /\b(FROM|JOIN|INTO|UPDATE)\s+vistoria\./i.test(text));
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("módulos de negócio (server/src/modules/vistoria)", () => {
  it("existem repositório, serviço e rotas do catálogo (o teste não passa vazio)", () => {
    const names = vistoriaFiles.map(rel);
    expect(names.filter((name) => name.endsWith("-repository.ts")).length).toBeGreaterThanOrEqual(1);
    expect(names.filter((name) => name.endsWith(".routes.ts")).length).toBeGreaterThanOrEqual(1);
    expect(names.filter((name) => name.endsWith("-service.ts")).length).toBeGreaterThanOrEqual(1);
  });

  it("repositórios: toda função exportada recebe TenantTransaction e a valida; nada de Database/pool", () => {
    for (const file of vistoriaFiles.filter((name) => name.endsWith("-repository.ts"))) {
      const text = code(file);
      const functions = [...text.matchAll(/export\s+async\s+function\s+(\w+)\s*\(([^)]*)\)[^{]*\{([\s\S]*?)\n\}/g)];
      expect(functions.length, rel(file)).toBeGreaterThan(0);
      for (const [, name, params, body] of functions) {
        expect(params!.trim(), `${rel(file)}: ${name}`).toMatch(/^tx:\s*TenantTransaction\b/);
        expect(body, `${rel(file)}: ${name}`).toMatch(/assertTenantTransaction\(tx\)/);
      }
      expect(text, rel(file)).not.toMatch(/\bDatabase\b|\bdb\.(query|transaction)\b|tenantId\s*:\s*string/);
    }
  });

  it("toda consulta a tabela de empresa filtra tenant_id = $1 (o RLS é só a segunda barreira)", () => {
    const all = vistoriaFiles.flatMap((file) => businessSql(file).map((sql) => ({ file: rel(file), sql })));
    expect(all.length).toBeGreaterThan(0);
    for (const { file, sql } of all) expect(sql, `${file}: ${sql}`).toMatch(/\btenant_id = \$1\b/);
  });

  it("serviços: banco só por withTenantTransaction", () => {
    for (const file of vistoriaFiles.filter((name) => name.endsWith("-service.ts"))) {
      const text = code(file);
      expect(text, rel(file)).toMatch(/withTenantTransaction\(/);
      expect(text, rel(file)).not.toMatch(/\.db\.query|options\.db\.query|\bdb\.query\(|\.transaction\(/);
    }
  });

  it("rotas: requirePrincipal declarado, empresa só por tenantScopeOf(request), nada lido de body/query/params como tenant", () => {
    for (const file of vistoriaFiles.filter((name) => name.endsWith(".routes.ts"))) {
      const text = code(file);
      expect(text, rel(file)).toMatch(/requirePrincipal:/);
      expect(text, rel(file)).toMatch(/tenantScopeOf\(request\)/);
      expect(text, rel(file)).not.toMatch(/request\.(body|query|params|headers)[^;\n]*tenant/i);
      expect(text, rel(file)).not.toMatch(/requireSession:|public:\s*\{/);
    }
  });

  it("nenhum Supabase no backend de negócio nem no cliente Torres", () => {
    const files = [...vistoriaFiles, path.join(ROOT, "server/src/modules/auth/tenant-transaction.ts"), path.join(ROOT, "src/infra/torres-api/vistoria-api.ts")];
    for (const file of files) expect(source(file), rel(file)).not.toMatch(/supabase/i);
  });
});

describe("aplicação real: rotas de negócio do Vistoria exigem identidade", () => {
  it("toda rota /api/v1/vistoria fora de auth/sessão é requirePrincipal com papéis (TENANT_MEMBER) ou só PLATFORM_ADMIN", async () => {
    const app = await buildApp({
      config: loadConfig({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: "http://localhost:3000", AUTH_CONSULTA_ORIGINS: "http://localhost:3001" }),
      logDestination: { write: () => undefined },
    });
    apps.push(app);
    await app.ready();
    const business = app.routeAuthInventory.filter(
      (route) => route.url.startsWith("/api/v1/vistoria/") && !/^\/api\/v1\/vistoria\/(auth|session)(\/|$)/.test(route.url),
    );
    expect(business.map((route) => `${route.method} ${route.url}`)).toContain("GET /api/v1/vistoria/inspection-types");
    for (const route of business) {
      expect(route.access, `${route.method} ${route.url}`).toBe("principal");
      const tenantRoute = route.allow?.length === 1 && route.allow[0] === "TENANT_MEMBER" && (route.roles?.length ?? 0) > 0;
      const platformRoute = route.allow?.length === 1 && route.allow[0] === "PLATFORM_ADMIN" && route.roles === null;
      expect(tenantRoute || platformRoute, `${route.method} ${route.url}`).toBe(true);
    }
  });
});

describe("migration create-vistoria-inspection-types (texto do SQL, sem banco)", () => {
  const NAME = "create-vistoria-inspection-types";
  const executable = (sql: string) =>
    sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .replace(/\s+/g, " ");

  async function parts() {
    const files = await listMigrationFiles();
    const file = files.find((name) => name.endsWith(`_${NAME}`));
    expect(file).toBeDefined();
    const sql = readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
    const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
    return { files, file: file!, up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
  }

  // Não precisa ser a última (novas migrations virão depois); a ordem relativa é o que importa.
  it("existe uma única vez e vem depois de todas as migrations de identidade e empresas de que depende", async () => {
    const { files, file } = await parts();
    expect(files.filter((name) => name.endsWith(`_${NAME}`))).toEqual([file]);
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    for (const previous of [
      "create-iam-schema",
      "add-session-family",
      "create-tenancy-memberships-platform-admins",
      "add-tenant-switch-audit",
      "add-tenant-display-name",
    ]) {
      expect(index(previous), previous).toBeGreaterThanOrEqual(0);
      expect(index(NAME), previous).toBeGreaterThan(index(previous));
    }
  });

  it("tabela de empresa: tenant_id obrigatório com FK para tenancy.tenants; sem tipos globais; sem dados", async () => {
    const { up } = await parts();
    expect(up).toMatch(/tenant_id uuid NOT NULL/);
    expect(up).toMatch(/FOREIGN KEY \(tenant_id\) REFERENCES tenancy\.tenants \(id\) ON DELETE RESTRICT/);
    expect(up).toMatch(/CREATE UNIQUE INDEX inspection_types_tenant_name_key ON vistoria\.inspection_types \(tenant_id, lower\(name\)\)/);
    // Nenhum comando de dados (cláusulas como ON DELETE RESTRICT e BEFORE UPDATE ON não contam).
    expect(up).not.toMatch(/\bINSERT INTO\b|\bUPDATE\s+(vistoria|tenancy|iam)\.|\bDELETE FROM\b|\bTRUNCATE\b|\bCOPY\b/i);
    expect(up).not.toMatch(/tenant_id IS NULL|is_global|scope text/i);
  });

  it("RLS: ENABLE + FORCE; leitura e escrita só na empresa do contexto app.tenant_id", async () => {
    const { up } = await parts();
    expect(up).toMatch(/ALTER TABLE vistoria\.inspection_types ENABLE ROW LEVEL SECURITY;/);
    expect(up).toMatch(/ALTER TABLE vistoria\.inspection_types FORCE ROW LEVEL SECURITY;/);
    expect(up).toMatch(
      /CREATE POLICY inspection_types_tenant_isolation ON vistoria\.inspection_types FOR ALL USING \(tenant_id = \(SELECT vistoria\.current_tenant_id\(\)\)\) WITH CHECK \(tenant_id = \(SELECT vistoria\.current_tenant_id\(\)\)\);/,
    );
    expect(up).toMatch(/NULLIF\(current_setting\('app\.tenant_id', true\), ''\)::uuid/);
    // Nenhuma política permissiva extra (ex.: USING (true)).
    expect(up.match(/CREATE POLICY/g)).toHaveLength(1);
    expect(up).not.toMatch(/USING \(true\)|BYPASSRLS|SECURITY DEFINER/i);
  });

  it("Down: recusa com dados, desliga FORCE antes de verificar (senão o dono não veria as linhas), sem CASCADE", async () => {
    const { down } = await parts();
    const noForce = down.indexOf("NO FORCE ROW LEVEL SECURITY");
    const guard = down.indexOf("IF EXISTS (SELECT 1 FROM vistoria.inspection_types)");
    expect(noForce).toBeGreaterThanOrEqual(0);
    expect(guard).toBeGreaterThan(noForce);
    expect(down.indexOf("DROP TABLE vistoria.inspection_types")).toBeGreaterThan(guard);
    expect(down).toMatch(/DROP SCHEMA vistoria;/);
    expect(down).not.toMatch(/CASCADE/i);
  });
});
