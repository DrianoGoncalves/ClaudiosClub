import type { ReviewStageResult, ReviewStages, Task, TaskHandoff } from '../shared/model';
import { failureWeight } from './deliveryProofs';

// As etapas da Revisão de um card (provas → revisor → mescla automática) e se ele está aprovado de verdade. Derivado do que o quadro já guarda; nada novo é gravado por aqui (ver `Task.reviewStage`).

/** O veredito do revisor vale como aprovação do card? Aprovado, e não superado por uma etapa seguinte que falhou (`TaskHandoff.overruled`). `live`: a revisão desta entrega (ver `liveReview`). */
export const reviewerApproves = (live: TaskHandoff | null | undefined): boolean => live?.verdict === 'approved' && !live.overruled;

/** As provas da entrega, se são desta entrega (gravadas depois dela). */
const freshProofs = (t: Task) => (t.proofs && (!t.delivery || t.proofs.at >= t.delivery.at) ? t.proofs : null);

function proofsOf(t: Task): ReviewStageResult {
  if (t.proofWait) return 'waiting';
  const p = freshProofs(t);
  if (!p) return t.status === 'review' && t.delivery && !t.review ? 'pending' : 'na';
  return [...(p.typecheck.failures ?? []), ...(p.tests.failures ?? [])].some((f) => failureWeight(f) === 'counts') ? 'fail' : 'pass';
}

function reviewerOf(t: Task, live: TaskHandoff | null | undefined): ReviewStageResult {
  if (live?.verdict === 'approved') return live.overruled ? 'overruled' : 'pass';
  if (live?.verdict === 'rejected') return 'fail';
  // Pronto sem veredito desta entrega (concluído pelo dono, sem revisor): a conclusão já foi dada. Em revisão, a desta entrega ainda não veio (ou o Club a superou ao entregar de novo).
  return t.status === 'done' ? 'pass' : 'pending';
}

function mergeOf(t: Task, live: TaskHandoff | null | undefined, mergeAuto: boolean): { result: ReviewStageResult; wait?: ReviewStages['mergeWait'] } {
  if (t.status === 'done') return { result: t.merged ? 'pass' : 'na' };
  const am = t.autoMerge;
  if (!am && !mergeAuto) return { result: 'na' };
  if (live?.overruled || t.held?.some((m) => m.mergeBounce)) return { result: 'fail' };
  if (am?.stopped) return { result: 'waiting', wait: 'stopped' };
  if (am?.wait) return { result: 'waiting', wait: am.wait.why };
  return { result: 'pending' };
}

/**
 * Onde o card está na Revisão. `live`: a revisão desta entrega (`liveReview`, que fica em tasks.ts); `mergeAuto`: o projeto escolheu a conclusão por IA (a mescla automática é uma etapa da revisão).
 * Só para card em revisão ou pronto; outro estado: undefined.
 */
export function reviewStageOf(t: Task, live: TaskHandoff | null | undefined, mergeAuto: boolean): ReviewStages | undefined {
  if (t.status !== 'review' && t.status !== 'done') return undefined;
  if (t.status === 'done' && !t.review && !t.merged && !t.proofs) return undefined;
  const proofs = proofsOf(t);
  const reviewer = reviewerOf(t, live);
  const { result: merge, wait } = mergeOf(t, live, mergeAuto);
  const green = (r: ReviewStageResult) => r === 'pass' || r === 'na';
  // Pronto é pronto: o dono pode ter concluído por cima de uma prova vermelha, e as etapas ficam como estavam, para o histórico.
  const stage: ReviewStages['stage'] = t.status === 'done' ? 'done' : !green(proofs) ? 'proofs' : !green(reviewer) ? 'reviewer' : !green(merge) ? 'merge' : 'done';
  return { stage, proofs, reviewer, merge, approved: stage === 'done', ...(wait && { mergeWait: wait }) };
}
