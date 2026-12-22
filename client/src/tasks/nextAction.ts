import type { InboxWaitKind, Task } from '../../../shared/model';
import { t, type MsgKey } from '../i18n';
import type { AskCard, OwnerAsk } from './detailActions';

// A "Próxima ação" do painel da tarefa: o que o card espera de VOCÊ (`Task.inboxWait` com `by: 'owner'`), em linguagem leiga, com o motivo, a
// recomendação e para onde o botão leva. O servidor já diz o tipo da espera; aqui só se escreve o texto e se escolhe o destino.

/** Para onde o botão leva: um cartão do painel, o pedido de permissão, a conversa do responsável ou o painel de outra tarefa. */
export type NextGo = { to: 'card'; card: AskCard } | { to: 'permission' } | { to: 'chat' } | { to: 'task'; id: string };

export interface NextAction {
  kind: InboxWaitKind;
  /** O que se espera de você, em uma frase. */
  what: string;
  /** Por que o card parou. */
  why: string;
  /** O que fazer e por quê, em uma frase. */
  advice: string;
  /** O botão (null: não há como abrir daqui; o texto ainda diz o que fazer). */
  go: { label: string; target: NextGo } | null;
}

/** A tarefa que segura outra, só com o que o texto precisa. */
type Blocker = Pick<Task, 'id' | 'title'> & Partial<Pick<Task, 'autoMerge' | 'inboxWait'>>;

interface Input {
  task: Pick<Task, 'inboxWait' | 'question'>;
  /** As tarefas do projeto (onde achar a bloqueadora). */
  tasks: ReadonlyArray<Blocker>;
  /** Os pedidos do dono que o painel já mostra com cartão (de `ownerAsks`): o botão só leva a cartão que existe. */
  asks: ReadonlyArray<OwnerAsk>;
  canOpenPermission: boolean;
  canOpenChat: boolean;
}

/** A chave de texto de cada tipo de espera que tem frase fixa (o `blocked` monta a dele, com a bloqueadora). */
const COPY: Record<Exclude<InboxWaitKind, 'blocked'>, { what: MsgKey; why: MsgKey; advice: MsgKey }> = {
  plan: { what: 'tasks.nextPlanWhat', why: 'tasks.nextPlanWhy', advice: 'tasks.nextPlanAdvice' },
  permission: { what: 'tasks.nextPermissionWhat', why: 'tasks.nextPermissionWhy', advice: 'tasks.nextPermissionAdvice' },
  question: { what: 'tasks.nextQuestionWhat', why: 'tasks.nextQuestionWhy', advice: 'tasks.nextQuestionAdvice' },
  review: { what: 'tasks.nextReviewWhat', why: 'tasks.nextReviewWhy', advice: 'tasks.nextReviewAdvice' },
  resend: { what: 'tasks.nextResendWhat', why: 'tasks.nextResendWhy', advice: 'tasks.nextResendAdvice' },
  noCode: { what: 'tasks.nextNoCodeWhat', why: 'tasks.nextNoCodeWhy', advice: 'tasks.nextNoCodeAdvice' },
};

/** `blocked`: a ação é na bloqueadora, então o texto a nomeia e, com a mescla parada, traz o motivo que o servidor gravou. */
function blocked(blockerId: string | undefined, tasks: Input['tasks']): Pick<NextAction, 'what' | 'why' | 'advice'> & { go: NextAction['go'] } {
  const blocker = blockerId ? tasks.find((o) => o.id === blockerId) : undefined;
  const id = blockerId ?? '?';
  const title = blocker?.title ?? id;
  const stopped = blocker?.autoMerge?.stopped;
  return {
    what: t('tasks.nextBlockedWhat', { id }),
    why: stopped ? t('tasks.nextBlockedWhyMerge', { title, id, detail: stopped.detail }) : t('tasks.nextBlockedWhy', { title, id }),
    advice: t(stopped ? 'tasks.nextBlockedAdviceMerge' : blocker?.inboxWait?.by === 'owner' ? 'tasks.nextBlockedAdviceOwner' : 'tasks.nextBlockedAdvice', { id }),
    go: blocker ? { label: t('tasks.nextBlockedGo', { id }), target: { to: 'task', id } } : null,
  };
}

/** O bloco "Próxima ação" do card, ou null quando nada espera o dono (a espera do gestor não é sua). */
export function nextActionOf({ task, tasks, asks, canOpenPermission, canOpenChat }: Input): NextAction | null {
  const w = task.inboxWait;
  if (!w || w.by !== 'owner') return null;
  if (w.kind === 'blocked') return { kind: w.kind, ...blocked(w.blockerId, tasks) };
  const has = (card: AskCard) => asks.some((a) => a.card === card);
  const chat = canOpenChat ? { label: t('tasks.nextOpenChat'), target: { to: 'chat' } as const } : null;
  const copy = COPY[w.kind];
  let go: NextAction['go'];
  switch (w.kind) {
    case 'permission':
      go = canOpenPermission ? { label: t('tasks.permOpen'), target: { to: 'permission' } } : chat;
      break;
    case 'question':
      go = has('doubt') ? { label: t('tasks.footGoDoubt'), target: { to: 'card', card: 'doubt' } } : chat;
      break;
    case 'review':
      go = has('review') ? { label: t('tasks.nextGoReview'), target: { to: 'card', card: 'review' } } : chat;
      break;
    case 'noCode':
      go = has('nocode') ? { label: t('tasks.nextGoNoCode'), target: { to: 'card', card: 'nocode' } } : chat;
      break;
    default:
      go = chat;
  }
  return { kind: w.kind, what: t(copy.what), why: t(copy.why), advice: t(copy.advice), go };
}

/** Os pedidos da faixa que o botão da próxima ação já cobre: não repetem na lista "Também espera você". */
export const coveredCard = (next: NextAction | null): AskCard | null => (next?.go?.target.to === 'card' ? next.go.target.card : next?.go?.target.to === 'permission' ? 'permission' : null);
