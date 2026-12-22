import { AUTO_REVIEW_ROUNDS, type Task, type TaskStatus } from '../../../shared/model';
import type { MsgKey } from '../i18n';

// Levar o card de Revisão para A fazer pela tela (arrasto ou "Mover para"): pede o motivo (opcional) antes de mover, e ele vai no mesmo pedido de mudança de status (`reason` em `TaskPatch`,
// server/tasks.ts). O que a retomada faz com ele (motivo, 🔴 abertos, código da entrega) é do servidor; aqui só o que ajuda quem digita.

/** O teto do servidor (`RETURN_REASON_MAX`). */
export const RETURN_REASON_MAX = 1000;

/** Só a volta de Revisão para A fazer pede o motivo; qualquer outra mudança de coluna segue direto. */
export function asksReturnReason(task: Pick<Task, 'status'>, to: TaskStatus): boolean {
  return task.status === 'review' && to === 'todo';
}

/** As revisões automáticas estavam no limite: a volta conta como reabertura e a próxima entrega tem UMA revisão (a mesma conta do servidor). */
export function reopensReviewCap(task: Pick<Task, 'reviewRounds'>): boolean {
  return (task.reviewRounds ?? 0) >= AUTO_REVIEW_ROUNDS;
}

/** O motivo é opcional; só o tamanho é conferido (o servidor apara o texto e corta a volta que passa do teto, sem cortar em silêncio). */
export function checkReturnReason(reason: string): { ok: true; reason: string | null } | { ok: false; error: MsgKey } {
  const text = reason.trim();
  if (text.length > RETURN_REASON_MAX) return { ok: false, error: 'tasks.returnTooLong' };
  return { ok: true, reason: text || null };
}

/** O pedido de mudança de status: o motivo só vai quando foi escrito. */
export function returnPatch(reason: string | null): { status: 'todo'; reason?: string } {
  return reason ? { status: 'todo', reason } : { status: 'todo' };
}
