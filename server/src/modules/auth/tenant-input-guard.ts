/**
 * Empresa nunca é entrada do cliente (P1.3.5.2; teste de arquitetura na P1.3.5.2.1).
 *
 * Em rotas de produto (`/api/v1/vistoria`, `/api/v1/consulta`), o tenant
 * efetivo vem só do principal validado (`tenantScopeOf`). Este módulo NÃO roda
 * na inicialização da API: é usado pelo teste de arquitetura
 * (tests/server/tenant-input-architecture.test.ts), que captura no `onRoute`
 * o schema real de cada rota registrada pela aplicação — inclusive rotas de
 * plugins, prefixos e schemas compartilhados — e falha se a API aceitar o
 * tenant como entrada:
 *
 * - parâmetro de URL (`/:tenantId`);
 * - propriedade (inclusive aninhada, em allOf/anyOf/oneOf/if/then/else,
 *   items, `content` por tipo de mídia, `required`, `patternProperties`,
 *   `dependentRequired`/`dependentSchemas`) em `params`, `querystring`/`query`,
 *   `body` e `headers`;
 * - `$ref` resolvido contra os schemas compartilhados (`addSchema`) ou o
 *   próprio schema; referência não resolvida ou schema que não seja JSON puro
 *   (ex.: objeto de outra biblioteca) vira um achado com rota e campo — o
 *   teste falha em vez de ignorar o que não consegue analisar.
 *
 * Nomes recusados: qualquer nome que, sem maiúsculas e sem separadores,
 * termine em `tenantid` (tenantId, tenant_id, x-tenant-id, activeTenantId...).
 * Schemas de RESPOSTA, `description`, `examples`, `default`, `enum` e `const`
 * não são entrada e não são analisados; tipos internos, principal, serviços e
 * repositórios não passam por aqui.
 *
 * Limite conhecido: `additionalProperties` permissivo não declara nomes; um
 * handler que leia `request.body.tenantId` não declarado não é detectável pelo
 * schema. Por isso o tenant DEVE vir de `tenantScopeOf`, nunca do request.
 */

const INPUT_LOCATIONS = ["params", "querystring", "query", "body", "headers"] as const;
/** Fastify aceita atalho (mapa de propriedades sem `type`) nestes locais. */
const SHORTHAND_LOCATIONS: ReadonlySet<string> = new Set(["params", "querystring", "query", "headers"]);
/** Valores de dados, não subschemas. */
const DATA_KEYWORDS: ReadonlySet<string> = new Set([
  "examples",
  "example",
  "default",
  "const",
  "enum",
  "description",
  "title",
  "$comment",
  "$id",
  "$schema",
  "$anchor",
]);
/** Mapas nome → subschema. */
const NAMED_SCHEMA_MAPS: ReadonlySet<string> = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"]);
/** Amostras usadas para testar padrões de `patternProperties`. */
const TENANT_NAME_SAMPLES = ["tenantId", "tenant_id", "tenant-id", "tenantid", "TenantId", "x-tenant-id"];

/** Nome que identifica a empresa (ex.: tenantId, tenant_id, x-tenant-id). */
export function isTenantFieldName(name: string): boolean {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "").endsWith("tenantid");
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
};

/** Nomes dos parâmetros de URL (`/:tenantId`, `/:id(^\\d+)`). */
export function routeParamNames(url: string): string[] {
  return [...url.matchAll(/:([A-Za-z0-9_$]+)/g)].map((match) => match[1]!);
}

/** Resolve um ponteiro JSON (`/properties/x`) dentro de um schema. */
function resolvePointer(root: unknown, pointer: string): unknown {
  if (pointer === "" || pointer === "/") return root;
  let node: unknown = root;
  for (const raw of pointer.replace(/^\//, "").split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isPlainObject(node) && !Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

export interface RouteInputShape {
  url: string;
  schema?: unknown;
}

/**
 * Lista os pontos em que a rota aceita o tenant como entrada do cliente
 * (vazia = nenhum). `sharedSchemas` são os schemas de `addSchema`, por `$id`.
 */
export function findClientTenantInputs(route: RouteInputShape, sharedSchemas: Readonly<Record<string, unknown>> = {}): string[] {
  const findings: string[] = [];
  for (const name of routeParamNames(route.url)) {
    if (isTenantFieldName(name)) findings.push(`url :${name}`);
  }
  const schema = route.schema;
  if (schema === undefined || schema === null) return findings;
  if (!isPlainObject(schema)) return [...findings, "schema: não é um objeto JSON verificável"];

  const checkName = (name: string, path: string) => {
    if (isTenantFieldName(name)) findings.push(`${path}.${name}`);
  };

  const walk = (node: unknown, path: string, root: unknown, seen: ReadonlySet<string>): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`, root, seen));
      return;
    }
    if (typeof node !== "object" || node === null) return;
    if (!isPlainObject(node)) {
      findings.push(`${path}: não é um schema JSON verificável`);
      return;
    }

    if (typeof node.$ref === "string") {
      const ref = node.$ref;
      const hash = ref.indexOf("#");
      const id = hash === -1 ? ref : ref.slice(0, hash);
      const pointer = hash === -1 ? "" : ref.slice(hash + 1);
      const base = id === "" ? root : sharedSchemas[id];
      const target = base === undefined ? undefined : resolvePointer(base, pointer);
      const key = `${id === "" ? "<local>" : id}#${pointer}`;
      if (target === undefined) findings.push(`${path}.$ref "${ref}": referência não resolvida`);
      else if (!seen.has(key)) walk(target, `${path}→${ref}`, id === "" ? root : base, new Set([...seen, key]));
    }

    for (const [keyword, value] of Object.entries(node)) {
      if (keyword === "$ref" || DATA_KEYWORDS.has(keyword)) continue;
      if (NAMED_SCHEMA_MAPS.has(keyword)) {
        if (!isPlainObject(value)) continue;
        for (const [name, subschema] of Object.entries(value)) {
          if (keyword === "patternProperties") {
            let pattern: RegExp | null = null;
            try {
              pattern = new RegExp(name, "u");
            } catch {
              findings.push(`${path}.patternProperties "${name}": padrão inválido`);
            }
            if (pattern && TENANT_NAME_SAMPLES.some((sample) => pattern.test(sample))) findings.push(`${path}.patternProperties "${name}"`);
          } else if (keyword === "properties" || keyword === "dependentSchemas") {
            checkName(name, `${path}.${keyword}`);
          }
          walk(subschema, `${path}.${keyword}.${name}`, root, seen);
        }
        continue;
      }
      if (keyword === "required" && Array.isArray(value)) {
        for (const name of value) if (typeof name === "string") checkName(name, `${path}.required`);
        continue;
      }
      if ((keyword === "dependentRequired" || keyword === "dependencies") && isPlainObject(value)) {
        for (const [name, dependency] of Object.entries(value)) {
          checkName(name, `${path}.${keyword}`);
          if (Array.isArray(dependency)) {
            for (const item of dependency) {
              if (typeof item === "string") checkName(item, `${path}.${keyword}.${name}`);
            }
          } else {
            walk(dependency, `${path}.${keyword}.${name}`, root, seen);
          }
        }
        continue;
      }
      walk(value, `${path}.${keyword}`, root, seen);
    }
  };

  for (const location of INPUT_LOCATIONS) {
    const value = schema[location];
    if (value === undefined || value === null) continue;
    // Atalho do Fastify: mapa de propriedades direto, sem `type`/`properties`/`$ref`.
    if (
      SHORTHAND_LOCATIONS.has(location) &&
      isPlainObject(value) &&
      value.type === undefined &&
      value.properties === undefined &&
      value.$ref === undefined
    ) {
      for (const [name, subschema] of Object.entries(value)) {
        checkName(name, location);
        walk(subschema, `${location}.${name}`, value, new Set());
      }
      continue;
    }
    walk(value, location, value, new Set());
  }
  return findings;
}
