import { isClosed, type Task } from '../shared/model';

// As formas de responder `GET /api/projects/:id/tasks` sem mandar ao navegador o que a tela não mostra (SPEC, Desempenho, regra 4). Só leitura: a tarefa lida nunca é alterada no lugar (o quadro guardado é
// compartilhado), quem muda ganha uma cópia. O quadro em si (leitura, gravação, arquivo morto) não passa por aqui.

/** Tamanho da prévia dos textos longos na listagem leve. */
export const LITE_TEXT = 200;
/** Quantas entradas do histórico a listagem leve mantém (as mais novas). */
export const LITE_HISTORY = 10;
/** Quantos ids uma leitura por id aceita. */
export const IDS_MAX = 50;

const cut = (s: string | null | undefined): string | null | undefined => (s && s.length > LITE_TEXT ? s.slice(0, LITE_TEXT) : s);

/**
 * A tarefa para a listagem leve (`?lite=1`). Aberta sai como está (a revisão, a aprovação e a fila leem os campos dela, e são poucas). Fechada (pronta ou cancelada) sai com a mesma forma e o texto
 * pesado cortado, marcada com `lite`: a saída de teste, as notas do histórico, o resumo e as notas da entrega, os textos longos e o texto dos follow-ups. Quem precisa do inteiro pede `?ids=`.
 */
export function liteTask(t: Task): Task {
  if (!isClosed(t)) return t;
  const out: Task = { ...t, lite: true, description: cut(t.description) ?? '' };
  if (t.history.length) out.history = t.history.slice(-LITE_HISTORY).map(({ note: _note, ...h }) => h);
  if (t.tests) out.tests = { ...t.tests, output: '' };
  if (t.delivery) out.delivery = { at: t.delivery.at, summary: '', ...(t.delivery.lastEdit && { lastEdit: t.delivery.lastEdit }) };
  if (t.rejections && t.rejections.length > 1) out.rejections = t.rejections.slice(-1);
  if (t.followUps) out.followUps = t.followUps.map((f) => ({ ...f, text: cut(f.text) ?? '' }));
  for (const k of ['plan', 'acceptance', 'goal'] as const) if (typeof t[k] === 'string' && t[k]!.length > LITE_TEXT) out[k] = cut(t[k]) as string;
  return out;
}

/** O parâmetro `ids` (`a,b,c`): os ids válidos e distintos, no máximo `IDS_MAX`. Id fora do formato é erro de quem pediu (`null`). */
export function parseIds(raw: string | null, valid: RegExp): string[] | null {
  if (raw === null) return [];
  const ids = [...new Set(raw.split(',').filter(Boolean))];
  return ids.length <= IDS_MAX && ids.every((id) => valid.test(id)) ? ids : null;
}

/** As tarefas pedidas por id ou pela conversa (`Task.sessions` e `Task.sessionId`), inteiras, na ordem da lista. Sem nenhum dos dois, nenhuma: quem não pede nada não paga nada. */
export function pickTasks(list: readonly Task[], want: { ids?: readonly string[]; session?: string | null }): Task[] {
  const ids = new Set(want.ids ?? []);
  const session = want.session || null;
  return list.filter((t) => ids.has(t.id) || (!!session && (t.sessionId === session || !!t.sessions?.some((s) => s.id === session))));
}
