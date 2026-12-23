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

  // P1.4.4.3: a regra única "todo SQL contém tenant_id = $1" não descreve um INSERT. Ela foi
  // separada em regras por tipo de instrução, sem exceção por tabela: SELECT/UPDATE/DELETE
  // continuam exigindo o filtro; INSERT exige a empresa como primeira coluna ligada a $1; e
  // o $1 de toda chamada é a empresa do escopo (teste seguinte).
  const statements = () => vistoriaFiles.flatMap((file) => businessSql(file).map((sql) => ({ file: rel(file), sql: sql.replace(/\s+/g, " ") })));
  const isInsert = (sql: string) => /^[`"]\s*INSERT\b/i.test(sql);

  it("SELECT/UPDATE/DELETE em tabela de empresa filtram tenant_id = $1 (o RLS é só a segunda barreira)", () => {
    const reads = statements().filter(({ sql }) => !isInsert(sql));
    expect(reads.length).toBeGreaterThan(0);
    for (const { file, sql } of reads) {
      expect(sql, `${file}: ${sql}`).toMatch(/^[`"]\s*(SELECT|UPDATE|DELETE|WITH)\b/i);
      expect(sql, `${file}: ${sql}`).toMatch(/\bWHERE tenant_id = \$1\b/);
    }
  });

  it("INSERT em tabela de empresa: tenant_id é a PRIMEIRA coluna e $1 o primeiro valor; sem INSERT…SELECT; ON CONFLICT só pela empresa", () => {
    const inserts = statements().filter(({ sql }) => isInsert(sql));
    expect(inserts.length).toBeGreaterThan(0);
    for (const { file, sql } of inserts) {
      expect(sql, `${file}: ${sql}`).toMatch(/^[`"]\s*INSERT INTO vistoria\.\w+ \(\s*tenant_id\s*,/);
      expect(sql, `${file}: ${sql}`).toMatch(/\bVALUES \(\s*\$1\s*,/);
      expect(sql, `${file}: ${sql}`).not.toMatch(/\bSELECT\b/i);
      if (/\bON CONFLICT\b/i.test(sql)) expect(sql, `${file}: ${sql}`).toMatch(/\bON CONFLICT \(tenant_id\)/);
    }
  });

  it("toda chamada tx.query usa SQL constante e passa a empresa DO ESCOPO como $1", () => {
    let calls = 0;
    for (const file of vistoriaFiles.filter((name) => name.endsWith("-repository.ts"))) {
      const text = code(file).replace(/\s+/g, " ");
      // `tenantId` solto só vale se vier do escopo nesta mesma função/arquivo.
      const tenantFromScope = /\btenantId = tx\.scope\.tenantId\b|\{ tenantId[^}]*\} = tx\.scope\b/.test(text);
      const found = [...text.matchAll(/tx\.query(?:<[^>(]*>)?\(\s*([^,]+?)\s*,\s*(\[\s*[\w.]+)/g)];
      expect(found.length, `${rel(file)}: chamadas analisadas = chamadas existentes`).toBe(text.split("tx.query").length - 1);
      for (const [, sqlArg, firstParam] of found) {
        calls += 1;
        expect(sqlArg, `${rel(file)}: SQL inline em tx.query`).toMatch(/^[A-Z][A-Z0-9_]*(\[[\w.]+\])?$/);
        const first = firstParam!.replace(/^\[\s*/, "");
        const ok = first === "tx.scope.tenantId" || (first === "tenantId" && tenantFromScope);
        expect(ok, `${rel(file)}: ${sqlArg} recebe ${first} como $1`).toBe(true);
      }
    }
    expect(calls).toBeGreaterThan(0);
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
    const outsideSession = app.routeAuthInventory.filter(
      (route) => route.url.startsWith("/api/v1/vistoria/") && !/^\/api\/v1\/vistoria\/(auth|session)(\/|$)/.test(route.url),
    );
    // ÚNICA rota pública de negócio do Vistoria (P1.7.4): validação do laudo pelo código, fora de modules/vistoria (sem empresa).
    const publicRoutes = outsideSession.filter((route) => route.access === "public");
    expect(publicRoutes.map((route) => `${route.method} ${route.url}`)).toEqual(["GET /api/v1/vistoria/public/laudos/:code"]);
    const business = outsideSession.filter((route) => !publicRoutes.includes(route));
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

describe("migration create-vistoria-inspections (texto do SQL, sem banco)", () => {
  const NAME = "create-vistoria-inspections";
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

  it("existe uma única vez e vem depois do catálogo de tipos e das migrations de identidade", async () => {
    const { files, file } = await parts();
    expect(files.filter((name) => name.endsWith(`_${NAME}`))).toEqual([file]);
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    for (const previous of ["create-tenancy-memberships-platform-admins", "create-vistoria-inspection-types"]) {
      expect(index(NAME), previous).toBeGreaterThan(index(previous));
    }
  });

  it("FKs compostas amarram a empresa: tipo (tenant_id, id) e contas (account_id, tenant_id) em iam.memberships", async () => {
    const { up } = await parts();
    expect(up).toMatch(/ALTER TABLE vistoria\.inspection_types ADD CONSTRAINT inspection_types_tenant_id_id_key UNIQUE \(tenant_id, id\);/);
    expect(up).toMatch(/FOREIGN KEY \(tenant_id, inspection_type_id\) REFERENCES vistoria\.inspection_types \(tenant_id, id\) ON DELETE RESTRICT/);
    for (const column of ["responsible_account_id", "created_by_account_id", "deleted_by_account_id"]) {
      expect(up, column).toContain(`FOREIGN KEY (${column}, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT`);
    }
    expect(up).toMatch(/CONSTRAINT inspections_tenant_id_id_key UNIQUE \(tenant_id, id\)/);
    expect(up).toMatch(/CONSTRAINT inspections_tenant_number_key UNIQUE \(tenant_id, number\)/);
    expect(up).toMatch(/FOREIGN KEY \(tenant_id, inspection_id\) REFERENCES vistoria\.inspections \(tenant_id, id\) ON DELETE RESTRICT/);
    expect(up).toMatch(/FOREIGN KEY \(account_id\) REFERENCES iam\.accounts \(id\) ON DELETE SET NULL/);
    // Responsável e criador obrigatórios; nenhuma FK simples para contas ou tipos (que ignoraria a empresa).
    expect(up).toMatch(/responsible_account_id uuid NOT NULL/);
    expect(up).toMatch(/created_by_account_id uuid NOT NULL/);
    expect(up).not.toMatch(/REFERENCES iam\.memberships \(id\)|REFERENCES vistoria\.inspection_types \(id\)|REFERENCES vistoria\.inspections \(id\)/);
  });

  it("status, arquivamento, exclusão e completude por CHECK; sem placeholders, sem dados, sem MAX+1", async () => {
    const { up } = await parts();
    expect(up).toMatch(/CHECK \(status IN \('DRAFT', 'COMPLETED', 'ARCHIVED'\)\)/);
    expect(up).toMatch(/inspections_archive_check CHECK/);
    expect(up).toMatch(/inspections_delete_check CHECK \( deleted_at IS NULL OR status = 'DRAFT' OR \(status = 'ARCHIVED' AND status_before_archive = 'DRAFT'\) \)/);
    expect(up).toMatch(/inspections_completed_fields_check CHECK/);
    expect(up).toMatch(/RAISE EXCEPTION 'Vistoria nasce como rascunho/);
    expect(up).toMatch(/RAISE EXCEPTION 'Conclusão só pela emissão oficial do laudo\.'/);
    expect(up).not.toMatch(/\bMAX\s*\(/i);
    expect(up).not.toMatch(/\bINSERT INTO\b|\bUPDATE\s+(vistoria|tenancy|iam)\.|\bDELETE FROM\b|\bTRUNCATE\b|\bCOPY\b/i);
    expect(up).not.toMatch(/DEFAULT '(A definir|Pendente|Rascunho)/i);
  });

  it("RLS ENABLE + FORCE nas três tabelas; eventos só com SELECT e INSERT (sem UPDATE/DELETE/ALL)", async () => {
    const { up } = await parts();
    for (const table of ["inspection_counters", "inspections", "inspection_events"]) {
      expect(up, table).toContain(`ALTER TABLE vistoria.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(up, table).toContain(`ALTER TABLE vistoria.${table} FORCE ROW LEVEL SECURITY;`);
    }
    const tenant = "tenant_id = (SELECT vistoria.current_tenant_id())";
    for (const [policy, table] of [["inspection_counters_tenant_isolation", "inspection_counters"], ["inspections_tenant_isolation", "inspections"]]) {
      expect(up, policy).toContain(`CREATE POLICY ${policy} ON vistoria.${table} FOR ALL USING (${tenant}) WITH CHECK (${tenant});`);
    }
    expect(up).toContain(`CREATE POLICY inspection_events_tenant_select ON vistoria.inspection_events FOR SELECT USING (${tenant});`);
    expect(up).toContain(`CREATE POLICY inspection_events_tenant_insert ON vistoria.inspection_events FOR INSERT WITH CHECK (${tenant});`);
    const eventPolicies = [...up.matchAll(/CREATE POLICY \w+ ON vistoria\.inspection_events FOR (\w+)/g)].map((match) => match[1]);
    expect(eventPolicies.sort()).toEqual(["INSERT", "SELECT"]);
    expect(up.match(/CREATE POLICY/g)).toHaveLength(4);
    expect(up).not.toMatch(/USING \(true\)|BYPASSRLS|SECURITY DEFINER/i);
  });

  it("Down: desliga FORCE, recusa com dados, remove na ordem e devolve o catálogo ao estado anterior; sem CASCADE", async () => {
    const { down } = await parts();
    const guard = down.indexOf("IF EXISTS (SELECT 1 FROM vistoria.inspection_events)");
    for (const table of ["inspection_events", "inspections", "inspection_counters"]) {
      const noForce = down.indexOf(`ALTER TABLE vistoria.${table} NO FORCE ROW LEVEL SECURITY`);
      expect(noForce, table).toBeGreaterThanOrEqual(0);
      expect(guard, table).toBeGreaterThan(noForce);
    }
    const dropEvents = down.indexOf("DROP TABLE vistoria.inspection_events");
    const dropInspections = down.indexOf("DROP TABLE vistoria.inspections;");
    expect(dropEvents).toBeGreaterThan(guard);
    expect(dropInspections).toBeGreaterThan(dropEvents);
    expect(down.indexOf("ALTER TABLE vistoria.inspection_types DROP CONSTRAINT inspection_types_tenant_id_id_key")).toBeGreaterThan(dropInspections);
    expect(down).not.toMatch(/CASCADE/i);
  });
});
