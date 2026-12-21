import type { WhenFreeOperation } from '../shared/model';

// O que o próprio Claudio’s Club está fazendo agora e um reinício cortaria no meio, fora das conversas: mesclar no checkout principal, rodar testes (da entrega, da revisão, da mescla),
// a fila de commits do projeto, publicar versão e despachar deploy. "Reiniciar ou atualizar quando todos ficarem livres" (server/applyWhenFree.ts) espera isto acabar, como espera as
// conversas: cortar uma mescla pode deixar o git no meio dela, e a pasta suja trava o Atualizar depois.
//
// Só o que dura (processo externo ou várias etapas): um `git` de milissegundos não entra. O deploy rodando no GitHub não conta: o reinício não o corta (o Club o retoma do disco); só o despacho dele.
// Tudo na memória: ler custa uma volta num Map.

export type ActivityKind = WhenFreeOperation;

export class ActivityLedger {
  private readonly open = new Map<number, ActivityKind>();
  private next = 0;

  /** Começa uma operação; o que volta a encerra (pode ser chamado mais de uma vez). */
  begin(kind: ActivityKind): () => void {
    const id = this.next++;
    this.open.set(id, kind);
    return () => void this.open.delete(id);
  }

  /** Roda `job` contando como operação aberta até ele terminar (com sucesso ou erro). */
  async track<T>(kind: ActivityKind, job: () => Promise<T>): Promise<T> {
    const end = this.begin(kind);
    try {
      return await job();
    } finally {
      end();
    }
  }

  /** Quantas operações abertas, de qualquer tipo. */
  count(): number {
    return this.open.size;
  }

  /** Os tipos das operações abertas, sem repetir. */
  kinds(): ActivityKind[] {
    return [...new Set(this.open.values())];
  }
}

/** O registro do servidor: quem começa uma operação do Club a conta aqui. */
export const activity = new ActivityLedger();
