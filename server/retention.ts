import type { StaffProfile, Task } from '../shared/model';
import { isClosed } from '../shared/model';

// Conversas que a retenção NUNCA arquiva, mesmo paradas além do prazo:
// - a última de cada ficha (o cartão do funcionário precisa de uma sessão para aparecer; ver layout.ts);
// - as ligadas a tarefa aberta (a conversa da execução, a da revisão, a do deploy e a do gestor numa dúvida). Pronta e cancelada não
//   protegem (decisão do Denzel: cancelada não é pendência); status desconhecido conta como aberto.
// - as com pendência na caixa (pergunta aberta ou permissão esperando você): ver `awaitingSessionIds`. Um pedido de cancelamento
//   ainda não decidido é tarefa aberta, então protege pela regra do card.

/** As conversas ligadas a um card. */
export function sessionIdsOf(t: Task): string[] {
  return [t.sessionId, t.review?.sessionId, t.deploy?.sessionId, t.question?.managerSession, t.fallback?.fromSession, t.requestedSession].filter(
    (id): id is string => !!id,
  );
}

/** Os ids de sessão que não podem sair da lista pela retenção (o conjunto de um projeto). */
export function retainedSessionIds(staff: ReadonlyArray<Pick<StaffProfile, 'sessions'>>, tasks: ReadonlyArray<Task>): Set<string> {
  const keep = new Set<string>();
  for (const s of staff) {
    // A ordem da ficha é cronológica (a última é a mais recente; ver chatSpawn e index.ts).
    const last = s.sessions.at(-1);
    if (last) keep.add(last.id);
  }
  // Status desconhecido conta como aberto (`isClosed` só pega pronta e cancelada).
  for (const id of openSessionIds(tasks)) keep.add(id);
  return keep;
}

/** Conversas que a caixa destaca como pendentes: pergunta aberta ou permissão esperando você (mesma fonte do destaque em server/index.ts). */
export function awaitingSessionIds(questions: ReadonlyArray<{ sessionId: string }>, attention: ReadonlyArray<{ sessionId: string; pending: ReadonlyArray<unknown> }>): Set<string> {
  const out = new Set(questions.map((q) => q.sessionId));
  for (const a of attention) if (a.pending.length > 0) out.add(a.sessionId);
  return out;
}

/** As conversas ligadas a card aberto (nem pronto nem cancelado). */
export function openSessionIds(tasks: ReadonlyArray<Task>): Set<string> {
  const out = new Set<string>();
  for (const t of tasks) if (!isClosed(t)) for (const id of sessionIdsOf(t)) out.add(id);
  return out;
}

/** O card aberto (nem pronto nem cancelado) ligado à conversa, se houver. */
export function openCardOf(tasks: ReadonlyArray<Task>, sessionId: string): Task | undefined {
  return tasks.find((t) => !isClosed(t) && sessionIdsOf(t).includes(sessionId));
}

/**
 * Por que a conversa não pode ser arquivada à mão (null = pode). Pendência na caixa ou card aberto ligado a ela recusa com o motivo:
 * a conversa tem de continuar visível para o destaque apontar para ela.
 */
export function archiveRefusal(sessionId: string, awaiting: ReadonlySet<string>, tasks: ReadonlyArray<Task>): string | null {
  const card = openCardOf(tasks, sessionId);
  if (card) return `conversa tem o card ${card.id} aberto`;
  if (awaiting.has(sessionId)) return 'conversa tem pendência na caixa (pergunta ou permissão esperando você)';
  return null;
}

/** As conversas arquivadas que têm pendência e precisam voltar à lista (o que está em `archived` e em `wanted`). */
export function awaitingArchives(
  archived: { sessions: ReadonlyArray<string>; conversations: Record<string, string> },
  wanted: ReadonlySet<string>,
): { sessions: string[]; conversations: string[] } {
  return {
    sessions: archived.sessions.filter((id) => wanted.has(id) && !id.startsWith('staff:')),
    conversations: Object.keys(archived.conversations).filter((id) => wanted.has(id)),
  };
}
