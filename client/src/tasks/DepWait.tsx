import type { Task, TaskDependencyRef, TaskStatus } from '../../../shared/model';
import { formatAgo } from '../format';
import { t } from '../i18n';
import { openBlockers, shownBlockers } from './TaskDeps';
import { waitClass } from './waitTone';

// Card bloqueado por dependência: em vez de um "bloqueado" genérico, uma linha por dependência com o título, o id, a coluna dela e, se ela foi
// aprovada e a junção ao projeto não aconteceu, o motivo (o `detail` vem do servidor em pt-BR e não é traduzido) e há quanto tempo.

/** Uma dependência que ainda segura o card: o que a tela lê de `Task.dependencies` (ou só id, título e coluna, quando o servidor não manda). */
export type DepRow = Pick<TaskDependencyRef, 'id' | 'title' | 'status' | 'merge'>;

/**
 * As dependências que o cartão mostra: as que ainda seguram (mesma regra do servidor), na ordem de `blockedBy`. A aprovada que só falta mesclar entra quando o servidor
 * diz o porquê (`merge`: junção esperando ou parada); sem isso ela sai (ver `shownBlockers`), e sobra só a posição na fila.
 */
export function dependencyRows(task: Pick<Task, 'blockedBy' | 'dependencies'>, tasks: Parameters<typeof openBlockers>[1]): DepRow[] {
  const server = new Map((task.dependencies ?? []).map((d) => [d.id, d]));
  const shown = new Set(shownBlockers(openBlockers(task, tasks)).map((o) => o.id));
  return openBlockers(task, tasks).flatMap((o) => {
    const merge = server.get(o.id)?.merge;
    return merge || shown.has(o.id) ? [{ id: o.id, title: o.title, status: o.status, ...(merge && { merge }) }] : [];
  });
}

/** " há 2d" (com o espaço na frente), ou nada se a data não vale. */
function agoOf(since: string, now: number): string {
  const at = Date.parse(since);
  return Number.isFinite(at) ? ` ${formatAgo(Math.max(0, now - at))}` : '';
}

/** A linha da dependência: "Depende de “Título” (t-xxxx): aprovada, junção parada há 2d: arquivo X sem commit no principal"; em andamento, só o título e a coluna. */
export function depText(dep: DepRow, now: number, labels: Record<TaskStatus, string>): string {
  const base = { name: `“${dep.title}”`, id: dep.id };
  if (dep.merge) return t(dep.merge.state === 'stopped' ? 'tasks.depStopped' : 'tasks.depWaiting', { ...base, ago: agoOf(dep.merge.since, now), detail: dep.merge.detail });
  if (dep.status === 'cancelled') return t('tasks.depCancelled', base);
  return t('tasks.depOpen', { ...base, col: labels[dep.status] });
}

/** Quem precisa agir e como: o dono (junção parada, ou arquivo sujo no principal), outro card (aberto no caminho), ninguém (o Club tenta sozinho), ou só esperar a dependência ficar pronta. */
export function depAction(dep: DepRow): string {
  if (!dep.merge) return t('tasks.depActPlain');
  if (dep.merge.state === 'stopped') return t('tasks.depActStopped');
  if (dep.merge.why === 'main-dirty') return t('tasks.depActMainDirty');
  return t(dep.merge.why === 'open-card' ? 'tasks.depActOpenCard' : 'tasks.depActRetry');
}

/** Link "Abrir t-xxxx" no cartão. O cartão é um `<button>`: o link é um `span role="link"` (botão dentro de botão é HTML inválido), e o clique e Enter/Espaço não chegam ao cartão. */
function OpenLink({ id, onOpen }: { id: string; onOpen: (id: string) => void }) {
  return (
    <span
      role="link"
      tabIndex={0}
      className="task-slot-open"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(id);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        onOpen(id);
      }}
    >
      {t('tasks.slotWaitOpen', { id })}
    </span>
  );
}

/** Selo do cartão: uma linha por dependência (duas à mostra, o resto vira "+N"); o title traz todas, com o que fazer. */
export function DepWaitBadge({
  rows,
  now,
  warm,
  labels,
  onOpen,
}: {
  rows: DepRow[];
  now: number;
  warm?: boolean;
  labels: Record<TaskStatus, string>;
  onOpen?: (id: string) => void;
}) {
  if (!rows.length) return null;
  const more = rows.length - 2;
  return (
    <span className={`task-queue task-blocked${waitClass(warm)} small`} title={rows.map((d) => `${depText(d, now, labels)}. ${depAction(d)}`).join('\n')}>
      {rows.slice(0, 2).map((d, i) => (
        <span key={d.id}>
          {i > 0 && <br />}
          {depText(d, now, labels)}
          {onOpen && <OpenLink id={d.id} onOpen={onOpen} />}
        </span>
      ))}
      {more > 0 && ` +${more}`}
    </span>
  );
}
