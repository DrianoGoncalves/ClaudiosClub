import type { Task } from '../../../shared/model';

// A conferência do dono no card aprovado (`Task.ownerChecks`, gravada pelo servidor a partir da revisão): o que só o dono consegue provar (login, deploy, produção). Aqui só a leitura que a tela precisa;
// marcar o item é `POST .../owner-check` (`OwnerCheckBody` em server/tasks.ts), e a regra que vale é a do servidor.

type Marked = Pick<Task, 'ownerChecks' | 'status'>;

export interface OwnerCheckItem {
  id: string;
  /** O que conferir. */
  problem: string;
  /** Como conferir (pode vir vazio). */
  proof: string;
  where: string;
  /** Quando o dono marcou como conferido; null = pendente. */
  checkedAt: string | null;
}

export interface OwnerCheckView {
  items: OwnerCheckItem[];
  /** Quantos itens ainda esperam o dono. */
  pending: number;
  reviewer: string;
}

/**
 * O que mostrar do card: só quando a revisão aprovou (Revisão, esperando o "Aprovar", ou Concluído) e deixou itens para o dono. Em Fazendo e A fazer a entrega ainda vai mudar, então a
 * pendência fica quieta. Sem item, null.
 */
export function ownerCheckView(task: Marked): OwnerCheckView | null {
  const oc = task.ownerChecks;
  if (!oc?.items.length || (task.status !== 'review' && task.status !== 'done')) return null;
  const items = oc.items.map((i) => ({ id: i.id, problem: i.problem, proof: i.proof, where: i.where, checkedAt: oc.checked?.[i.id] ?? null }));
  return { items, pending: items.filter((i) => !i.checkedAt).length, reviewer: oc.reviewer.name };
}

/** Quantos itens ainda esperam o dono (0 some o selo do cartão). */
export const ownerCheckPending = (task: Marked): number => ownerCheckView(task)?.pending ?? 0;
