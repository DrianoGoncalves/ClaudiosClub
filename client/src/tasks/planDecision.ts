import type { Task, TaskPlanWait } from '../../../shared/model';

// Plano primeiro: o card entregou o plano (`Task.planWait`) e quem pediu decide pela rota `POST .../tasks/<id>/plan`. Aqui só a regra de quando os botões existem e o corpo da decisão;
// a regra que vale (quem pode, o que o servidor aceita) é a do servidor (`PlanDecisionBody` em server/tasks.ts).

/** O teto da nota de aprovação e do motivo da recusa, o mesmo do servidor (`PLAN_NOTE_MAX`). */
export const PLAN_NOTE_MAX = 2000;

/** Quanto do plano vai no item da caixa (`PLAN_SUMMARY_MAX` em server/inboxItems.ts): com isso o plano pode estar cortado, e o card tem o inteiro. */
export const PLAN_PREVIEW_MAX = 1500;

/** O plano que o card entregou e espera decisão, se vale (só em "planejando": mover o card a desfaz). */
export const planWaitOf = (task: Pick<Task, 'planWait' | 'status'>): TaskPlanWait | null => (task.planWait && task.status === 'planning' ? task.planWait : null);

/** O plano que é decisão SUA: o do usuário (`to: 'owner'`) e não o da IA (`ai`: a conversa de decisão responde, o dono não entra). */
export const planOfOwner = (task: Pick<Task, 'planWait' | 'status'>): TaskPlanWait | null => {
  const p = planWaitOf(task);
  return p && p.to === 'owner' && !p.ai ? p : null;
};

/** O corpo da rota do plano. */
export type PlanDecisionBody = { decision: 'approve'; note?: string } | { decision: 'reject'; reason: string };

/**
 * Monta o corpo da decisão a partir do que se digitou. Recusar exige o motivo (o servidor devolve 400 sem ele): sem texto, null. Aprovar leva a nota só se houver. O que passa do teto é cortado.
 */
export function planDecisionBody(decision: 'approve' | 'reject', text: string): PlanDecisionBody | null {
  const typed = text.trim().slice(0, PLAN_NOTE_MAX);
  if (decision === 'reject') return typed ? { decision, reason: typed } : null;
  return typed ? { decision, note: typed } : { decision };
}
