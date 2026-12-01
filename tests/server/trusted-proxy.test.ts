import { describe, expect, it } from "vitest";
import { createTrustedPeerMatcher } from "../../server/src/infra/http/trusted-proxy.ts";

describe("createTrustedPeerMatcher", () => {
  it("sem configuração, nenhum par é confiável", () => {
    const isTrusted = createTrustedPeerMatcher(false);
    expect(isTrusted("127.0.0.1")).toBe(false);
    expect(isTrusted("10.0.0.1")).toBe(false);
  });

  it("aceita IP exato, CIDR v4/v6 e IPv4 mapeado em IPv6", () => {
    const isTrusted = createTrustedPeerMatcher(["192.168.1.10", "10.0.0.0/8", "fd00::/8"]);
    expect(isTrusted("192.168.1.10")).toBe(true);
    expect(isTrusted("192.168.1.11")).toBe(false);
    expect(isTrusted("10.200.0.1")).toBe(true);
    expect(isTrusted("::ffff:10.200.0.1")).toBe(true);
    expect(isTrusted("fd12::1")).toBe(true);
    expect(isTrusted("2001:db8::1")).toBe(false);
  });

  it("entende faixas nomeadas", () => {
    const isTrusted = createTrustedPeerMatcher(["loopback", "uniquelocal"]);
    expect(isTrusted("127.0.0.1")).toBe(true);
    expect(isTrusted("::1")).toBe(true);
    expect(isTrusted("172.20.0.1")).toBe(true);
    expect(isTrusted("8.8.8.8")).toBe(false);
  });

  it("recusa endereço ausente ou inválido", () => {
    const isTrusted = createTrustedPeerMatcher(["loopback"]);
    expect(isTrusted(undefined)).toBe(false);
    expect(isTrusted("não-é-ip")).toBe(false);
  });
});
