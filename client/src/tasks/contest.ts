import type { Rejection, Task, TaskContest } from '../../../shared/model';
import { t } from '../i18n';
import type { Tr } from '../inbox/secretText';

// Contestação da reprovação (`Task.contest`, ver shared/model.ts): o card reprovado foi reentregue SEM edição e o revisor que reprovou mantém ou retira cada 🔴. Fica em "fazendo" e a espera é
// do REVISOR, não do executor. O segundo impasse no mesmo item (ou o revisor que não decide) leva o card a Aguardar, para quem pediu decidir: o servidor apaga `contest` nesse salto, então a tela o
// reconhece pelo motivo da espera (as duas frases abaixo, as mesmas de `impasseReason` em server/tasks.ts) mais a reprovação ainda em ajuste.

/** Como o servidor abre o motivo de Aguardar nos dois impasses (segundo impasse no mesmo item; contestação que o revisor não decidiu). */
const IMPASSE_REASON = /^(segundo impasse no mesmo item|contestação sem decisão de)/;

export type ContestView =
  /** Em "fazendo": o revisor decide. */
  | { stage: 'review'; round: number; reviewer: string }
  /** Em Aguardar, depois do impasse: quem pediu decide (`to: 'owner'` = o dono, quando ninguém mais pediu). */
  | { stage: 'impasse'; round: number; reviewer: string; to: 'owner' | 'manager' };

/** A reprovação que está em ajuste: a última, da entrega que o card ainda carrega (o mesmo critério de `reworking` no servidor). */
const reworkingOf = (task: Pick<Task, 'rejections' | 'delivery'>): Rejection | undefined => {
  const last = task.rejections?.at(-1);
  return last && task.delivery && last.deliveryAt === task.delivery.at ? last : undefined;
};

const contestIn = (c: TaskContest): ContestView => ({ stage: 'review', round: c.round, reviewer: c.reviewer.name });

/** O estado de contestação do card, se vale: contestando (só em "fazendo") ou no impasse (só em Aguardar). Mover o card o desfaz. */
export function contestOf(task: Pick<Task, 'contest' | 'status' | 'rejections' | 'delivery' | 'waitReason' | 'requestedBy'>): ContestView | null {
  if (task.contest && task.status === 'doing') return contestIn(task.contest);
  if (task.status !== 'waiting' || !IMPASSE_REASON.test(task.waitReason ?? '')) return null;
  const rej = reworkingOf(task);
  if (!rej) return null;
  return { stage: 'impasse', round: rej.round, reviewer: rej.reviewer.name, to: task.requestedBy ? 'manager' : 'owner' };
}

/** Quem decide o impasse: o nome de quem pediu o card (o gestor que saiu do projeto vira "o gestor"); `null` quando é o dono. */
export const impasseDecider = (view: ContestView, requestedBy: string | null | undefined, nameOf: (id: string | null) => string | null, tr: Tr = t): string | null =>
  view.stage === 'impasse' && view.to === 'manager' ? ((requestedBy && nameOf(requestedBy)) || tr('tasks.fuManagerFallback')) : null;

/** O texto curto do estado (dica do selo e frase do detalhe): a rodada e quem decide. */
export function contestText(view: ContestView, decider: string | null, tr: Tr = t): string {
  if (view.stage === 'review') return tr('tasks.contestText', { round: view.round, reviewer: view.reviewer });
  return decider ? tr('tasks.impasseManager', { round: view.round, name: decider }) : tr('tasks.impasseOwner', { round: view.round });
}
