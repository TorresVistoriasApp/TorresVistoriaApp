/**
 * Entrega um arquivo ao aparelho. O navegador nunca confirma onde ele foi salvo, nem se foi:
 * o resultado diz só o que de fato aconteceu, e quem chama não pode apagar nada com base nele.
 */
export type SaveFileResult =
  /** O menu do sistema recebeu o arquivo; o destino foi escolha do usuário. */
  | "shared"
  | "download_started"
  | "cancelled";

/** iPadOS se identifica como Mac; a tela de toque o distingue. */
function isAppleMobile(): boolean {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Mac/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

function download(file: File): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // O download lê o endereço depois do clique: revogar na hora o cancelaria.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Chame direto no toque do usuário, sem `await` antes: o menu do sistema exige isso.
 * No iPhone usa o menu Compartilhar ("Salvar imagem", Arquivos), porque o download não
 * funciona bem no aplicativo instalado. Nos demais, download comum.
 */
export async function saveFileToDevice(file: File): Promise<SaveFileResult> {
  if (isAppleMobile() && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return "shared";
    } catch (error) {
      if ((error as Error | null)?.name === "AbortError") return "cancelled";
      // Menu recusado pelo sistema: tenta o download.
    }
  }
  download(file);
  return "download_started";
}
