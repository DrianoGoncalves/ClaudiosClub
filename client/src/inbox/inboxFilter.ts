import type { InboxFilter } from './needsYou';

// Pedido de "abrir a caixa já filtrada" (o clique no selo "precisa de você" do organograma). Os nós do quadro e o botão da caixa não
// compartilham pai próximo, então o pedido passa por aqui; quem abre e lista é a própria caixa (`InboxMenu`), sem tela paralela.

type Listener = (filter: InboxFilter) => void;

const listeners = new Set<Listener>();

/** A caixa assina o pedido; devolve a função que cancela. */
export function onInboxFilter(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Pede à caixa que abra filtrada por este recorte. Sem caixa montada, não faz nada. */
export function requestInboxFilter(filter: InboxFilter): void {
  for (const l of listeners) l(filter);
}
