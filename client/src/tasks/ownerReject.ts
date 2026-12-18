import type { Task } from '../../../shared/model';
import { ApiError } from '../api';
import type { MsgKey } from '../i18n';

// O dono reprova a entrega pelo painel (`POST .../tasks/<id>/owner-reject`, `OwnerRejectBody` em server/tasks.ts). Aqui só o que ajuda quem digita (o corpo, a chave de idempotência, o texto dos 409);
// a regra que vale (quem pode, entrega atual, revisão em curso) é a do servidor.

/** Os tetos do servidor (`CAP_TEXT_MAX`, `OWNER_ITEM_MAX`, `OWNER_REJECT_ITEMS_MAX`). */
export const OWNER_REASON_MAX = 2000;
export const OWNER_ITEM_PROBLEM_MAX = 600;
export const OWNER_ITEM_WHERE_MAX = 200;
export const OWNER_ITEMS_MAX = 10;

/** Um impedimento a mais, como se digita: o que está errado e, se quiser, onde. */
export interface RejectItemDraft {
  problem: string;
  where: string;
}

export interface RejectDraft {
  reason: string;
  items: RejectItemDraft[];
}

/** O corpo sem a chave: o que identifica o conteúdo do pedido (a chave é tirada dele, ver `nextRejectKey`). */
export interface OwnerRejectContent {
  deliveryAt: string | null;
  reason: string;
  items?: Array<{ problem: string; where?: string }>;
}

export type OwnerRejectBody = OwnerRejectContent & { key: string };

export type RejectCheck = { ok: true; content: OwnerRejectContent } | { ok: false; error: MsgKey };

/**
 * Monta o conteúdo da reprovação do que se digitou. O motivo é obrigatório; o impedimento em branco (sem texto e sem onde) é descartado; "onde" sem o problema é recusado (o servidor também
 * exige o problema). Sem prova nem arquivo:linha: o dono não precisa dar.
 */
export function checkRejectDraft(task: Pick<Task, 'delivery'>, draft: RejectDraft): RejectCheck {
  const reason = draft.reason.trim();
  if (!reason) return { ok: false, error: 'tasks.rejectReasonRequired' };
  if (reason.length > OWNER_REASON_MAX) return { ok: false, error: 'tasks.rejectTooLong' };
  const items: Array<{ problem: string; where?: string }> = [];
  for (const raw of draft.items) {
    const problem = raw.problem.trim();
    const where = raw.where.trim();
    if (!problem && !where) continue;
    if (!problem) return { ok: false, error: 'tasks.rejectItemNeedsProblem' };
    if (problem.length > OWNER_ITEM_PROBLEM_MAX || where.length > OWNER_ITEM_WHERE_MAX) return { ok: false, error: 'tasks.rejectTooLong' };
    items.push(where ? { problem, where } : { problem });
  }
  if (items.length > OWNER_ITEMS_MAX) return { ok: false, error: 'tasks.rejectTooMany' };
  return { ok: true, content: { deliveryAt: task.delivery?.at ?? null, reason, ...(items.length && { items }) } };
}

export interface RejectKey {
  /** O conteúdo a que a chave pertence. */
  sig: string;
  key: string;
}

/**
 * A chave de idempotência do clique. O mesmo conteúdo (repetido depois de uma resposta que se perdeu) reaproveita a chave, e o servidor não grava duas reprovações; conteúdo editado leva chave nova
 * (a mesma chave com outro conteúdo é 409 no servidor).
 */
export function nextRejectKey(prev: RejectKey | null, content: OwnerRejectContent, make: () => string): RejectKey {
  const sig = JSON.stringify(content);
  return prev && prev.sig === sig ? prev : { sig, key: make() };
}

/** Uma chave nova (8 a 100 caracteres: letras, números e `._:-`, o que o servidor aceita). */
export function newRejectKey(): string {
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `owner-reject-${id}`;
}

export type RejectSend =
  | { kind: 'invalid'; error: MsgKey }
  | { kind: 'sent'; key: RejectKey }
  /** Falhou: a chave segue guardada, para o mesmo conteúdo reenviado não gravar duas reprovações. */
  | { kind: 'failed'; key: RejectKey; failure: RejectFailure };

/**
 * Valida e envia a reprovação (`post` é a chamada da rota). Nunca lança: o resultado diz se o motivo faltou, se foi enviada ou o que o servidor recusou (409 com o texto do 409). Quem chama guarda a
 * chave devolvida e a passa de volta (`prev`) no próximo envio.
 */
export async function sendOwnerReject(a: { task: Pick<Task, 'delivery'>; draft: RejectDraft; prev: RejectKey | null; make?: () => string; post: (body: OwnerRejectBody) => Promise<unknown> }): Promise<RejectSend> {
  const check = checkRejectDraft(a.task, a.draft);
  if (!check.ok) return { kind: 'invalid', error: check.error };
  const key = nextRejectKey(a.prev, check.content, a.make ?? newRejectKey);
  try {
    await a.post({ ...check.content, key: key.key });
    return { kind: 'sent', key };
  } catch (e) {
    return { kind: 'failed', key, failure: rejectFailure(e) };
  }
}

export interface RejectFailure {
  /** O texto para a tela, no idioma dela quando o erro é um dos conhecidos. */
  key: MsgKey | null;
  /** A mensagem do servidor, quando não há texto próprio. */
  message: string;
  /** A entrega ou a coluna mudou: o card precisa ser relido para o dono ver a entrega atual. */
  reload: boolean;
}

/**
 * Os 409 da rota, pelo texto que o servidor manda: a entrega mudou (ou a tarefa já saiu de Revisão) pede reler o card; revisão automática em curso, veredito sendo aplicado ou mescla andando pede esperar.
 * Qualquer outro erro mostra a mensagem do servidor como veio.
 */
export function rejectFailure(e: unknown): RejectFailure {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof ApiError && e.status === 409) {
    if (/entrega mudou|não está em Revisão|tarefa mudou/.test(message)) return { key: 'tasks.rejectStale', message, reload: true };
    if (/revisão automática|mescla/.test(message)) return { key: 'tasks.rejectBusy', message, reload: false };
  }
  return { key: null, message, reload: false };
}
