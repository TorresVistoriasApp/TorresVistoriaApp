import net from "node:net";

/**
 * Proxy TCP local entre a API e o PostgreSQL de teste, para falhas reais de rede no COMMIT (Bloco 4A). Só sem TLS e
 * só nos testes: procura a mensagem simples `COMMIT` do protocolo.
 *
 * - `loseCommitReply`: o COMMIT chega ao servidor e é executado; a resposta se perde e a conexão cai;
 * - `loseCommit`: a conexão cai antes de o COMMIT chegar ao servidor;
 * - `down`: novas conexões são recusadas e as atuais caem (banco inacessível).
 */
export type CommitFault = "loseCommitReply" | "loseCommit";

const COMMIT = Buffer.concat([Buffer.from("Q"), Buffer.from([0, 0, 0, 11]), Buffer.from("COMMIT\0")]);

export async function startPostgresFaultProxy(target: { host: string; port: number }) {
  const sockets = new Set<net.Socket>();
  let fault: CommitFault | null = null;
  let skip = 0;
  let down = false;
  let onFault: (() => void) | null = null;

  const server = net.createServer((client) => {
    if (down) return void client.destroy();
    const upstream = net.connect(target);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        // A metade do servidor só fecha depois de receber o que já foi enviado.
        upstream.end();
      });
    }
    let muted = false;
    upstream.on("data", (chunk) => {
      if (!muted) client.write(chunk);
      else client.destroy(); // o servidor respondeu ao COMMIT: a resposta se perde aqui
    });
    client.on("data", (chunk) => {
      if (fault && chunk.includes(COMMIT)) {
        if (skip > 0) skip -= 1;
        else {
          const current = fault;
          fault = null;
          onFault?.();
          if (current === "loseCommit") return void (client.destroy(), upstream.destroy());
          muted = true;
        }
      }
      upstream.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: (server.address() as net.AddressInfo).port,
    /** Falha o COMMIT de número `after + 1` a partir de agora. `alsoDown`: o banco fica inacessível junto. */
    failCommit(kind: CommitFault, options: { after?: number; alsoDown?: boolean } = {}) {
      fault = kind;
      skip = options.after ?? 0;
      onFault = options.alsoDown ? () => void (down = true) : null;
    },
    setDown(value: boolean) {
      down = value;
      if (value) for (const socket of sockets) socket.destroy();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
