import type { Task } from './model';

// O servidor não grava um campo "quem aprovou": a aprovação do dono fica só no histórico do card. Esta regra lê esse rastro, para a tela dizer "Aprovada por você" sobre a reprovação de antes.

/** A nota do histórico que o "Aprovar entrega" deixa num card com worktree própria (a junção vem depois; ver `approveCardByOwner`). */
export const OWNER_APPROVED_NOTE = 'aprovada pelo dono; a junção do código vem a seguir';

/** Quando o dono aprovou por último: o "pronto" que ele mesmo deu (`by: 'you'`) ou a nota do card com worktree. Sem aprovação dele, null. */
export function ownerApprovedAt(task: Partial<Pick<Task, 'history'>>): string | null {
  const last = [...(task.history ?? [])].reverse().find((h) => (h.status === 'done' && h.by === 'you') || h.note === OWNER_APPROVED_NOTE);
  return last?.at ?? null;
}

/** O dono aprovou DEPOIS da reprovação do revisor: o selo e o resumo mostram a aprovação dele, não a reprovação de antes. Reprovação nova (depois da aprovação) volta a valer. */
export function ownerOverrulesRejection(task: Partial<Pick<Task, 'review' | 'history'>>): boolean {
  const r = task.review;
  if (!r || r.verdict !== 'rejected' || !r.doneAt) return false;
  const approved = ownerApprovedAt(task);
  return !!approved && Date.parse(approved) > Date.parse(r.doneAt);
}
