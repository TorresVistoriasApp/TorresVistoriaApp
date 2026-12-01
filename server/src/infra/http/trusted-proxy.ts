import { BlockList, isIP } from "node:net";
import type { TrustProxySetting } from "../../config/env.ts";

/** Mesmas faixas nomeadas aceitas pelo `trustProxy` do Fastify. */
const NAMED_RANGES: Record<string, string[]> = {
  loopback: ["127.0.0.1/8", "::1/128"],
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};

function normalize(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped?.[1] ?? address;
}

/**
 * Verifica se o par imediato da conexão (socket) é um proxy confiável.
 * Usado para decidir se cabeçalhos definidos pelo proxy (ex.: x-request-id)
 * podem ser aceitos — um cliente que fale direto com a API nunca passa.
 */
export function createTrustedPeerMatcher(setting: TrustProxySetting): (address: string | undefined) => boolean {
  if (setting === false) return () => false;

  const list = new BlockList();
  for (const entry of setting.flatMap((item) => NAMED_RANGES[item] ?? [item])) {
    const [address, prefix] = entry.split("/");
    const family = isIP(address) === 6 ? "ipv6" : "ipv4";
    if (prefix === undefined) list.addAddress(address, family);
    else list.addSubnet(address, Number(prefix), family);
  }

  return (address) => {
    if (!address) return false;
    const normalized = normalize(address);
    const family = isIP(normalized);
    if (family === 0) return false;
    return list.check(normalized, family === 6 ? "ipv6" : "ipv4");
  };
}
