// Quem pode usar uma conversa pela API com o token de outra conversa do mesmo projeto. O token alcança a própria conversa; o resto depende de uma
// relação que o servidor prova pelos próprios registros (ficha, tarefa, carimbo entregue), nunca pelo corpo do pedido. A tela (sem token) não passa
// por aqui: ela já manda o projeto certo e tem o cookie do pareamento (ver server/index.ts `checkReach`).

import { isClosed, type TaskStatus } from '../../shared/model';

/**
 * O que cada rota por sessão exige do token. `own`: só a própria conversa. `reach`: a própria, a linha direta (gestor ↔ subordinado direto), a tarefa
 * que liga as duas conversas, ou quem mandou mensagem a esta conversa com o carimbo (a resposta ao remetente).
 */
export const SESSION_ROUTES = {
  'chat/send': 'reach',
  'chat/wake': 'own',
  'chat/wake/cancel': 'own',
  'chat/get': 'own',
  'chat/changes': 'own',
  'chat/mcp': 'own',
} as const;

export type SessionRoute = keyof typeof SESSION_ROUTES;

/** Recusa por tipo de relação (o texto volta ao funcionário pela API). */
export const SESSION_REFUSAL: Record<'own' | 'reach', string> = {
  own: 'o token da sua conversa só age nela: esta rota não alcança outra conversa do projeto. Se precisa de outra, peça a quem é dela',
  reach:
    'essa conversa não é sua, nem de quem está na sua linha (gestor ou subordinado direto), nem de uma tarefa que liga vocês, nem de quem te mandou mensagem com o carimbo: só responda a quem te mandou',
};

/** Quem chama: a conversa do token e a ficha dela (`staffId` null: conversa sem ficha). */
export interface ReachCaller {
  sessionId: string;
  staffId: string | null;
}

/** A conversa (e/ou a pessoa) que a rota quer usar. */
export interface ReachTarget {
  sessionId: string | null;
  staffId: string | null;
}

/** Uma ficha do projeto, só com o que a relação usa: quem reporta a quem e as conversas dela. */
export interface ReachStaff {
  id: string;
  reportsTo: string[];
  sessions: string[];
}

/** Uma tarefa, só com quem pediu, quem faz, as duas conversas (a de trabalho e a de quem pediu) e o que o prazo de vínculo usa. */
export interface ReachTask {
  requestedBy?: string | null;
  requestedSession?: string | null;
  staffId?: string | null;
  sessionId?: string | null;
  status: TaskStatus;
  updatedAt: string;
}

/** Os dados da relação, lidos do disco só quando a regra precisa deles. */
export interface ReachSource {
  staff(): Promise<ReachStaff[]>;
  tasks(): Promise<ReachTask[]>;
}

/** Prazo em que o carimbo de quem mandou ainda permite a resposta (7 dias). */
export const REPLY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Remetentes guardados por conversa que recebeu: os mais antigos saem primeiro. */
export const REPLY_LIMIT = 100;

/**
 * Quem mandou a uma conversa com o carimbo verificado do Claudio’s Club. A conversa que recebeu pode responder a esse remetente, qualquer que seja a
 * relação. Só na memória do servidor: some ao reiniciar, e aí a resposta volta a depender da relação.
 */
export class ReplyLedger {
  /** Chave: projeto e conversa que recebeu. Dentro: conversa de quem mandou → ficha e quando. */
  private readonly received = new Map<string, Map<string, { staffId: string; at: number }>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** A entrega deu certo: `recipient` recebeu de `sender` (a conversa e a ficha do carimbo). */
  remember(projectId: string, recipient: string, sender: string, staffId: string): void {
    const key = `${projectId}\n${recipient}`;
    const senders = this.received.get(key) ?? new Map<string, { staffId: string; at: number }>();
    const at = this.now();
    senders.delete(sender);
    senders.set(sender, { staffId, at });
    for (const [id, entry] of senders) {
      if (at - entry.at > REPLY_TTL_MS) senders.delete(id);
    }
    while (senders.size > REPLY_LIMIT) {
      const oldest = senders.keys().next();
      if (oldest.done) break;
      senders.delete(oldest.value);
    }
    this.received.set(key, senders);
  }

  /** `recipient` pode responder a `sender`? Só se `sender` mandou a ela com carimbo, dentro do prazo, e da ficha `staffId` (se o pedido a traz). */
  allows(projectId: string, recipient: string, sender: string, staffId: string | null): boolean {
    const entry = this.received.get(`${projectId}\n${recipient}`)?.get(sender);
    if (!entry || this.now() - entry.at > REPLY_TTL_MS) return false;
    return !staffId || entry.staffId === staffId;
  }
}

/** A linha direta: gestor e subordinado direto, nos dois sentidos (a resposta do carimbo sobe ao gestor). Conversa sem ficha não tem linha. */
function inDirectLine(caller: ReachCaller, target: ReachTarget, staff: ReachStaff[]): boolean {
  const me = caller.staffId ? staff.find((s) => s.id === caller.staffId) : undefined;
  if (!me) return false;
  const line = (other: ReachStaff) => other.reportsTo.includes(me.id) || me.reportsTo.includes(other.id);
  if (target.sessionId) {
    const sessionId = target.sessionId;
    const owner = staff.find((s) => s.sessions.includes(sessionId));
    return !!owner && (!target.staffId || target.staffId === owner.id) && line(owner);
  }
  const person = target.staffId ? staff.find((s) => s.id === target.staffId) : undefined;
  return !!person && line(person);
}

/** Prazo em que uma tarefa fechada ainda liga as conversas: o mesmo em que o quadro arquiva o Pronto (7 dias sem mudança). */
export const TASK_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** A tarefa ainda liga as conversas: aberta, ou fechada com mudança dentro do prazo. Data inválida não liga. */
function linksSessions(task: ReachTask, now: number): boolean {
  return !isClosed(task) || now - Date.parse(task.updatedAt) <= TASK_LINK_TTL_MS;
}

/**
 * A tarefa liga as duas conversas: quem pediu com a conversa de quem faz, e quem faz com a de quem pediu (a dúvida ao solicitante). Vale mesmo
 * que as fichas não estejam em linha direta (o pedido já foi feito com essa relação), e só enquanto a tarefa está aberta ou fechada há pouco:
 * tarefa antiga não dá acesso permanente.
 */
function onTaskWith(caller: ReachCaller, target: ReachTarget, tasks: ReachTask[]): boolean {
  const sessionId = target.sessionId;
  if (!caller.staffId || !sessionId) return false;
  const now = Date.now();
  return tasks.some(
    (t) =>
      linksSessions(t, now) &&
      ((t.sessionId === sessionId && t.requestedBy === caller.staffId && (!target.staffId || target.staffId === t.staffId)) ||
        (t.requestedSession === sessionId && t.staffId === caller.staffId && (!target.staffId || target.staffId === t.requestedBy))),
  );
}

/**
 * O token de `caller` pode usar `target` pela rota `route` do projeto `projectId`? Ver SESSION_ROUTES para a relação de cada rota.
 */
export async function mayUseSession(
  route: SessionRoute,
  caller: ReachCaller,
  target: ReachTarget,
  projectId: string,
  replies: ReplyLedger,
  source: ReachSource,
): Promise<boolean> {
  const own = target.sessionId !== null && target.sessionId === caller.sessionId;
  if (SESSION_ROUTES[route] === 'own') return own;
  if (own) return !target.staffId || target.staffId === caller.staffId;
  if (target.sessionId && replies.allows(projectId, caller.sessionId, target.sessionId, target.staffId)) return true;
  if (inDirectLine(caller, target, await source.staff())) return true;
  return onTaskWith(caller, target, await source.tasks());
}
