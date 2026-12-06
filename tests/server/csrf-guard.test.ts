import { describe, expect, it } from "vitest";
import { evaluateCsrf, isMutatingMethod } from "../../server/src/modules/auth/http/csrf-guard.ts";

/** P1.3.3B / P1.3.3B.2 — regras CSRF (função pura). Testes pela aplicação em auth-plugin.test.ts. */

const ALLOWED = ["http://localhost:3000"];
const ok = {
  origin: "http://localhost:3000",
  "x-torres-request": "1",
  "content-type": "application/json",
};

const check = (headers: Record<string, string | string[] | undefined>, method = "POST") =>
  evaluateCsrf({ method, headers, allowedOrigins: ALLOWED });

describe("evaluateCsrf", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE", "post"])("%s com Origin permitido, cabeçalho e JSON → aceito", (method) => {
    expect(check(ok, method)).toEqual({ ok: true });
  });

  it.each(["GET", "HEAD", "OPTIONS", "get"])("%s não exige o controle", (method) => {
    expect(isMutatingMethod(method)).toBe(false);
    expect(check({}, method)).toEqual({ ok: true });
    expect(check({ origin: "https://atacante.test", "sec-fetch-site": "cross-site" }, method)).toEqual({ ok: true });
  });

  it.each(["QUERY", "TRACE", "LOCK", "UNLOCK", "COPY", "MOVE", "PROPPATCH", "PROPFIND", "MKCOL", "SEARCH", "PURGE", "lock"])(
    "%s (método extra) é mutável: exige o controle completo",
    (method) => {
      expect(isMutatingMethod(method)).toBe(true);
      expect(check({}, method)).toEqual({ ok: false, reason: "missing_origin" });
      expect(check({ ...ok, origin: "https://atacante.test" }, method)).toEqual({ ok: false, reason: "origin_not_allowed" });
      expect(check(ok, method)).toEqual({ ok: true });
    },
  );

  it("Origin fora da allowlist (ou 'null', ou variação de esquema/porta) → recusado", () => {
    for (const origin of ["https://atacante.test", "null", "https://localhost:3000", "http://localhost:3001", "http://localhost:3000/"]) {
      expect(check({ ...ok, origin }), origin).toEqual({ ok: false, reason: "origin_not_allowed" });
    }
  });

  it("Origin ausente: aceito só com Sec-Fetch-Site same-origin", () => {
    const { origin: _omit, ...withoutOrigin } = ok;
    expect(check({ ...withoutOrigin, "sec-fetch-site": "same-origin" })).toEqual({ ok: true });
    expect(check(withoutOrigin)).toEqual({ ok: false, reason: "missing_origin" });
    for (const site of ["same-site", "none"]) {
      expect(check({ ...withoutOrigin, "sec-fetch-site": site }), site).toEqual({ ok: false, reason: "missing_origin" });
    }
  });

  it("Sec-Fetch-Site cross-site é recusado mesmo com Origin permitido", () => {
    expect(check({ ...ok, "sec-fetch-site": "cross-site" })).toEqual({ ok: false, reason: "cross_site" });
  });

  it("cabeçalho X-Torres-Request ausente ou com outro valor → recusado", () => {
    for (const value of [undefined, "0", "true", "", " 1x"]) {
      expect(check({ ...ok, "x-torres-request": value }), String(value)).toEqual({ ok: false, reason: "missing_header" });
    }
  });

  it("X-Torres-Request repetido (lista ou valores juntados) → recusado como ambíguo", () => {
    for (const value of ["1, 1", "1,1", ["1", "1"]]) {
      expect(check({ ...ok, "x-torres-request": value }), String(value)).toEqual({ ok: false, reason: "ambiguous_header" });
    }
  });

  it("Content-Type: só application/json (com parâmetros); demais recusados", () => {
    expect(check({ ...ok, "content-type": "application/json; charset=utf-8" })).toEqual({ ok: true });
    expect(check({ ...ok, "content-type": "Application/JSON" })).toEqual({ ok: true });
    for (const type of [
      "text/plain",
      "text/plain; charset=utf-8",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
      "application/jsonx",
      "application/vnd.api+json",
      undefined,
    ]) {
      expect(check({ ...ok, "content-type": type }), String(type)).toEqual({ ok: false, reason: "content_type" });
    }
  });

  it("Origin repetido (lista ou valores juntados pelo Node) → recusado como ambíguo", () => {
    for (const origin of [["http://localhost:3000", "http://localhost:3000"], "http://localhost:3000, http://localhost:3000"]) {
      expect(check({ ...ok, origin }), String(origin)).toEqual({ ok: false, reason: "ambiguous_header" });
    }
  });

  it("Sec-Fetch-Site repetido ou combinado → ambíguo, nunca equivalente a um valor válido", () => {
    for (const site of [
      "cross-site, cross-site",
      "same-origin, same-origin",
      "same-origin, cross-site",
      ["cross-site", "cross-site"],
      ["same-origin", "same-origin"],
    ]) {
      expect(check({ ...ok, "sec-fetch-site": site }), String(site)).toEqual({ ok: false, reason: "ambiguous_header" });
      // Também sem Origin (onde same-origin seria aceito se fosse único).
      const { origin: _omit, ...withoutOrigin } = ok;
      expect(check({ ...withoutOrigin, "sec-fetch-site": site }), String(site)).toEqual({ ok: false, reason: "ambiguous_header" });
    }
  });

  it("Sec-Fetch-Site com valor fora da especificação (comparação estrita) → ambíguo", () => {
    for (const site of ["", "Same-Origin", "CROSS-SITE", "same_origin", "same-origin;x", "outro"]) {
      expect(check({ ...ok, "sec-fetch-site": site }), site).toEqual({ ok: false, reason: "ambiguous_header" });
    }
    // Valores válidos únicos continuam aceitos com Origin permitido.
    for (const site of ["same-origin", "same-site", "none"]) {
      expect(check({ ...ok, "sec-fetch-site": site }), site).toEqual({ ok: true });
    }
  });

  it("Content-Type repetido (lista) → ambíguo", () => {
    expect(check({ ...ok, "content-type": ["application/json", "application/json"] })).toEqual({
      ok: false,
      reason: "ambiguous_header",
    });
  });

  it("allowlist vazia: só same-origin sem Origin passa", () => {
    const { origin: _omit, ...withoutOrigin } = ok;
    expect(evaluateCsrf({ method: "POST", headers: ok, allowedOrigins: [] })).toEqual({
      ok: false,
      reason: "origin_not_allowed",
    });
    expect(
      evaluateCsrf({ method: "POST", headers: { ...withoutOrigin, "sec-fetch-site": "same-origin" }, allowedOrigins: [] }),
    ).toEqual({ ok: true });
  });
});
