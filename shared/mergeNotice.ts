import type { MergeNoticeAction, MergeNoticeCode, Task, TaskMergeNotice } from './model';

// O aviso de mescla do card (`Task.mergeNotice`): a tabela motivo -> frase e ações da faixa da tela. Server e client leem a mesma tabela.

const TABLE: Record<MergeNoticeCode, { state: TaskMergeNotice['state']; title: string; actions: MergeNoticeAction[] }> = {
  'no-tests': { state: 'manual', title: 'Mescla manual (projeto sem testes)', actions: ['merge-by-card'] },
  policy: { state: 'stopped', title: 'A mescla automática parou: o projeto não manda mais a IA concluir', actions: ['merge-by-card'] },
  'worktree-changed': { state: 'stopped', title: 'A mescla automática parou: a pasta do card mudou depois da entrega', actions: ['merge-by-card'] },
  'no-delivery': { state: 'stopped', title: 'A mescla automática parou: a entrega não tem commit gravado', actions: ['redeliver'] },
  other: { state: 'stopped', title: 'A mescla automática parou', actions: ['merge-by-card'] },
};

/** O aviso de um motivo: `title`, `state` e `actions` vêm da tabela; `detail` é o texto por extenso. */
export function buildMergeNotice(code: MergeNoticeCode, detail: string, since: string, deliveryAt: string | null): TaskMergeNotice {
  const row = TABLE[code];
  return { state: row.state, code, title: row.title, detail, actions: [...row.actions], since, deliveryAt };
}

/** O motivo do aviso para uma parada da mescla automática (`TaskAutoMerge.stopped.code`; sem código, `other`, ou `no-delivery` quando a parada é por falta do commit da entrega). */
export function stopNoticeCode(stoppedCode: 'policy' | 'worktree' | 'no-tests' | undefined, noSha: boolean): MergeNoticeCode {
  if (stoppedCode === 'policy') return 'policy';
  if (stoppedCode === 'worktree') return 'worktree-changed';
  // 'no-tests' não tem linha de parada: sem testes o card vai a mescla manual (`manualNoTests`), nunca a `autoMerge.stopped`.
  return noSha ? 'no-delivery' : 'other';
}

/** O aviso que vale agora: só em "revisão" e só para a entrega atual (aviso de entrega que já passou não aparece). */
export function mergeNoticeOf(t: Pick<Task, 'status' | 'delivery' | 'mergeNotice'>): TaskMergeNotice | null {
  const n = t.mergeNotice;
  if (!n || t.status !== 'review') return null;
  return n.deliveryAt === (t.delivery?.at ?? null) ? n : null;
}
