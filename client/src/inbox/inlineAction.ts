import type { InboxItem, TaskQuestion } from '../../../shared/model';
import type { WithAsk } from '../../../shared/inboxAsk';
import { canAnswer } from '../tasks/doubtAnswer';
import { questionOf } from './taskAlerts';

// O que a caixa decide sem abrir a conversa: a dúvida de tarefa (a mesma rota `answer` do painel da tarefa) e o pedido de permissão
// (a mesma rota `chat/:id/permission` do cartão da conversa). Sem React, para testar.

/** A dúvida do item como `TaskQuestion` (é o que o `DoubtAnswer` do painel recebe), ou null quando a tela não sabe respondê-la (por opções sem nenhuma pergunta). */
export function doubtOf(item: Pick<InboxItem, 'kind' | 'question'>): TaskQuestion | null {
  const q = questionOf(item);
  if (!q) return null;
  const question: TaskQuestion = {
    id: q.questionId,
    source: q.source,
    status: 'escalated',
    askedAt: q.escalatedAt,
    escalatedAt: q.escalatedAt,
    ...(q.text && { text: q.text }),
    ...(q.questions && { questions: q.questions }),
  };
  return canAnswer(question) ? question : null;
}

/**
 * O pedido de permissão que a caixa aprova ou nega: o id que a rota espera (o do cartão sem o `p:`). Fica de fora a pergunta com opções
 * (`ask`): aprovar sem as respostas vale "não respondeu", então ela só abre a conversa. O plano é outro tipo de item.
 */
export function permissionRequestOf(item: Pick<InboxItem, 'kind' | 'itemId'> & WithAsk): string | null {
  if (item.kind !== 'permission' || item.ask || !item.itemId?.startsWith('p:')) return null;
  return item.itemId.slice(2) || null;
}
