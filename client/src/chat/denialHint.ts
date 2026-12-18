import type { ChatItem, DenialInfo, InboxItem } from '../../../shared/model';
import { deniedNoticeFor } from './secretAlerts';

export type DenialHint = NonNullable<DenialInfo['hint']>;

/** O aviso é de uma ferramenta negada que tem dica (`denial.hint`). */
export function denialHintOf(item: ChatItem): DenialHint | null {
  return item.kind === 'notice' ? (item.denial?.hint ?? null) : null;
}

/**
 * Ids dos avisos de negação que ainda pedem ação: sem mensagem de usuário depois deles.
 * Quem já escreveu (ou mandou "tente de novo") seguiu em frente, e o botão de um aviso antigo só confundiria.
 */
export function actionableDenials(items: readonly ChatItem[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'user') break;
    if (denialHintOf(item)) ids.add(item.id);
  }
  return ids;
}

/** Onde fica o "Ignorar" da ação barrada: o item da caixa que ele dispensa e o aviso do chat que o leva (`noticeId`; null = a conversa não tem aviso, e o balão sai da caixa). */
export interface DenialIgnoreTarget {
  item: InboxItem;
  noticeId: string | null;
}

/**
 * O "Ignorar" vale enquanto a caixa tem o aviso de ação barrada desta conversa (dispensado, some dos dois lados). Vai no último aviso de negação da conversa:
 * o servidor guarda só o do turno mais recente, e um botão em cada aviso antigo dispensaria sempre o mesmo item. Com ou sem dica, o botão é o mesmo.
 */
export function denialIgnoreTarget(items: readonly ChatItem[], inbox: readonly InboxItem[] | undefined, sessionId: string | null): DenialIgnoreTarget | null {
  const item = deniedNoticeFor(inbox, sessionId);
  if (!item) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'notice' && it.denial) return { item, noticeId: it.id };
  }
  return { item, noticeId: null };
}
