/**
 * Espera `run` por no máximo `ms`. O IndexedDB pode travar sem erro (outra aba,
 * disco), e sem prazo a espera seria infinita. `expired()` deixa a tentativa
 * abandonada saber que não pode mais gravar nada.
 */
export async function withDeadline<T>(
  ms: number,
  run: (expired: () => boolean) => Promise<T>,
  message = "Prazo do armazenamento local esgotado.",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new Error(message));
    }, ms);
  });
  try {
    return await Promise.race([run(() => expired), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
