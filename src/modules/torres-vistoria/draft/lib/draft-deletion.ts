/** Fotos que a exclusão do rascunho atinge, lidas do servidor e deste aparelho na hora do pedido. */
export interface DraftPhotos {
  /** Já enviadas: exatamente as que serão apagadas. */
  sentIds: string[];
  /** Só neste aparelho: impedem a exclusão. */
  pending: number;
}

const photosText = (count: number) => (count === 1 ? "1 foto" : `${count} fotos`);

/** O que dizer antes de excluir. `canDelete` falso: a exclusão não é oferecida. */
export function describeDraftDeletion({ sentIds, pending }: DraftPhotos): { title: string; description: string; canDelete: boolean } {
  const sent = sentIds.length;
  if (pending > 0) {
    const others = sent > 0 ? ` Já enviadas: ${photosText(sent)}.` : "";
    return {
      canDelete: false,
      title: "Este rascunho tem fotos que só existem neste aparelho",
      description: `${photosText(pending)} ainda não ${pending === 1 ? "foi enviada" : "foram enviadas"}.${others} Nada foi excluído. Continue a vistoria para enviar, ou use “Fotos no aparelho”, no topo da tela, para salvar os arquivos e remover as fotos antes de excluir o rascunho.`,
    };
  }
  if (sent === 0) return { canDelete: true, title: "Excluir este rascunho?", description: "Ele não tem nenhuma foto. Os dados preenchidos serão excluídos." };
  return {
    canDelete: true,
    title: `Excluir o rascunho e ${photosText(sent)}?`,
    description: `O rascunho e ${sent === 1 ? "a foto já enviada" : `as ${sent} fotos já enviadas`} serão excluídos do sistema, sem volta. Cópias que ainda estejam neste aparelho ficam em “Fotos no aparelho” só até a limpeza automática. Se quiser só começar outra vistoria, volte e escolha “Iniciar nova vistoria”: o rascunho é mantido.`,
  };
}
