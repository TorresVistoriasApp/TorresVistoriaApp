// Healthcheck do container da API: 0 só se ela atende E consegue usar o PostgreSQL. Não imprime detalhes.
const response = await fetch(`http://127.0.0.1:${process.env.API_PORT ?? 3333}/health/ready`, { signal: AbortSignal.timeout(4_000) }).catch(() => null);
process.exit(response?.ok ? 0 : 1);
