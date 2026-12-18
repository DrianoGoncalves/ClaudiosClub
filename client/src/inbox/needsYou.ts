import type { InboxItem, Task } from '../../../shared/model';
import type { Tr } from './secretText';
import { t } from '../i18n';
import { INBOX_TONE } from './alertTone';
import { pendingOf } from './resolved';
import { isFallbackWait, stuckNoCodeOf } from './taskAlerts';

// O selo "precisa de você" dos cartões (tarefa, funcionário, projeto). A fonte é a caixa "precisa de mim", sem regra própria: o que espera
// o dono é o pendente cujo tom é `action` (INBOX_TONE: plano, permissão, resposta, dúvida, tarefa parada, follow-up). Fica de fora a espera
// da troca de motor (`stuck` sem `humanAction`): some sozinha e não há o que decidir.

/** O motivo de um item, na ordem em que aparece no rótulo. `noCode` é o `stuck` do card que terminou sem código. */
export type NeedReason = 'plan' | 'permission' | 'waiting' | 'question' | 'noCode' | 'stuck' | 'followUp' | 'review' | 'resend' | 'blocked';

const ORDER: NeedReason[] = ['plan', 'permission', 'waiting', 'question', 'noCode', 'stuck', 'followUp', 'review', 'resend', 'blocked'];

/** O recorte da caixa que um selo conta: a sala inteira (`staff` ausente) ou um funcionário (`staff`: a ficha, ou null no fantasma, mais as conversas dele). */
export interface NeedsScope {
  projectId: string;
  staff?: { id: string | null; sessionIds: ReadonlyArray<string> };
}

/** O que a caixa mostra quando o selo é clicado: o recorte e o nome de quem é (rótulo do filtro). */
export interface InboxFilter {
  scope: NeedsScope;
  label: string;
}

export interface NeedsYou {
  /** Quantos itens esperam o dono. */
  count: number;
  /** Os motivos distintos (um por tipo de item), na ordem de `ORDER`. */
  reasons: NeedReason[];
  /** O recorte que gerou a contagem: o filtro da caixa abre com o mesmo (ver `needsItemsOf`). */
  scope?: NeedsScope;
}

/** Os itens da caixa que esperam uma decisão do dono. */
export const needsYouItems = (items: ReadonlyArray<InboxItem>): InboxItem[] =>
  pendingOf(items).filter((i) => INBOX_TONE[i.kind] === 'action' && !isFallbackWait(i));

/** Os itens que o selo do recorte conta; a caixa filtrada lista exatamente estes, então o número do selo é o da lista. */
export function needsItemsOf(items: ReadonlyArray<InboxItem>, scope: NeedsScope): InboxItem[] {
  const { projectId, staff } = scope;
  const sessions = new Set(staff?.sessionIds);
  return needsYouItems(items).filter(
    (i) => i.projectId === projectId && (!staff || (staff.id !== null && i.staffId === staff.id) || (i.sessionId !== '' && sessions.has(i.sessionId))),
  );
}

const reasonOf = (item: InboxItem): NeedReason => (stuckNoCodeOf(item) ? 'noCode' : (item.kind as NeedReason));

function summarize(items: InboxItem[], scope: NeedsScope): NeedsYou | null {
  if (!items.length) return null;
  const seen = new Set(items.map(reasonOf));
  return { count: items.length, reasons: ORDER.filter((r) => seen.has(r)), scope };
}

/** Card do quadro: o que o servidor marcou em `Task.inboxWait` (sem recalcular). Só a ação do dono vira selo; a do gestor não é sua. */
export function taskWaitNeeds(task: Pick<Task, 'inboxWait'>): NeedsYou | null {
  const w = task.inboxWait;
  return w && w.by === 'owner' ? { count: 1, reasons: [w.kind] } : null;
}

/** Funcionário: os itens dele (`staffId`) ou das conversas dele; o fantasma (sem ficha) só pelas conversas. */
export function staffNeeds(items: ReadonlyArray<InboxItem>, projectId: string, staffId: string | null, sessionIds: ReadonlyArray<string>): NeedsYou | null {
  const scope: NeedsScope = { projectId, staff: { id: staffId, sessionIds: [...sessionIds] } };
  return summarize(needsItemsOf(items, scope), scope);
}

/** Projeto: tudo da sala que espera o dono. */
export function projectNeeds(items: ReadonlyArray<InboxItem>, projectId: string): NeedsYou | null {
  const scope: NeedsScope = { projectId };
  return summarize(needsItemsOf(items, scope), scope);
}

/** O texto do selo e o rótulo acessível (o motivo, e a contagem quando passa de um). */
export function needsYouText(needs: NeedsYou, tr: Tr = t): { text: string; label: string } {
  const why = needs.reasons.map((r) => tr(`needs.reason.${r}`)).join(', ');
  const text = needs.count > 1 ? tr('needs.badgeMany', { n: needs.count }) : tr('needs.badge');
  return { text, label: tr('needs.label', { text, why }) };
}
