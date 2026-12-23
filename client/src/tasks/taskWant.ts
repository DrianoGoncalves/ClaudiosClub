import type { Task } from '../../../shared/model';

// O que a tela pede de `GET /api/projects/:id/tasks` (ver SPEC, Desempenho, regra 4): a lista leve, ou só as tarefas de que precisa. Nada daqui chama a rede.

/** `lite`: a lista do projeto com o texto das fechadas cortado. `ids` e `session`: só essas tarefas, inteiras (a da conversa e as de id conhecido). */
export interface TaskWant {
  lite?: true;
  ids?: readonly string[];
  session?: string | null;
}

/** A query do pedido (com o `?`, ou vazia). Sem `ids` nem `session`, `lite` vale; com algum deles, o servidor devolve só as pedidas. */
export function taskQuery(want?: TaskWant): string {
  const q = new URLSearchParams();
  if (want?.ids) q.set('ids', want.ids.join(','));
  if (want?.session) q.set('session', want.session);
  if (!q.toString() && want?.lite) q.set('lite', '1');
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** Um pedido por projeto: as tarefas de id conhecido e a conversa de que se quer a tarefa. */
export interface TaskWantOf {
  projectId: string;
  taskId?: string;
  session?: string | null;
}

/** Junta os pedidos por projeto (ids distintos e ordenados, para a chave do polling não mudar à toa). Pedido sem tarefa nem conversa não conta: quem não pede nada não lê nada. */
export function groupWants(wants: readonly TaskWantOf[]): Array<{ projectId: string; ids: string[]; session: string | null }> {
  const by = new Map<string, { ids: Set<string>; session: string | null }>();
  for (const w of wants) {
    if (!w.taskId && !w.session) continue;
    const g = by.get(w.projectId) ?? { ids: new Set<string>(), session: null };
    if (w.taskId) g.ids.add(w.taskId);
    if (w.session) g.session = w.session;
    by.set(w.projectId, g);
  }
  return [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([projectId, g]) => ({ projectId, ids: [...g.ids].sort(), session: g.session }));
}

/**
 * A tarefa que o painel do quadro mostra e deixa editar: a aberta, que a lista traz inteira, ou a fechada pelo detalhe (`?ids=`). A fechada da lista é uma prévia (`Task.lite`): enquanto o detalhe
 * não chega (ou é de outra tarefa), o painel não abre, para ninguém salvar por cima o texto cortado.
 */
export function panelTask(list: readonly Task[] | null, detail: Task | null, selected: string | null): Task | null {
  const listed = selected ? (list?.find((t) => t.id === selected) ?? null) : null;
  if (!listed) return null;
  if (!listed.lite) return listed;
  return detail && detail.id === selected && !detail.lite ? detail : null;
}
