import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import messages from '../client/src/i18n/tasks';
import { DepWaitBadge, depAction, depText, dependencyRows } from '../client/src/tasks/DepWait';
import { TasksBoard } from '../client/src/tasks/TasksBoard';
import type { TaskDependencyRef, TaskStatus } from '../shared/model';

// t-e23fd5: o card bloqueado diz o que segura a fila: por dependência, título, id e coluna; se ela foi aprovada e a junção não saiu, o motivo, há quanto tempo e quem age.

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const TWO_DAYS = new Date(NOW - 2 * 86_400_000).toISOString();
const FIVE_MIN = new Date(NOW - 5 * 60_000).toISOString();
const LABEL = { waiting: 'Aguardar', todo: 'A fazer', planning: 'Planejando', doing: 'Fazendo', review: 'Revisão', done: 'Pronto', cancelled: 'Cancelada' } as Record<TaskStatus, string>;

const stopped: TaskDependencyRef = { id: 't-dep001', title: 'API de login', status: 'review', merge: { state: 'stopped', detail: 'arquivo server/auth.ts sem commit no principal', since: TWO_DAYS } };
const waiting = (why: 'open-card' | 'main-dirty' | 'retry'): TaskDependencyRef => ({ ...stopped, merge: { state: 'waiting', why, detail: 'o principal tem mudança em server/auth.ts', since: FIVE_MIN } });
const running: TaskDependencyRef = { id: 't-dep002', title: 'Tela de perfil', status: 'doing' };

describe('texto da dependência', () => {
  it('junção parada: aprovada, há quanto tempo e o motivo do servidor', () => {
    expect(depText(stopped, NOW, LABEL)).toBe('Depende de “API de login” (t-dep001): aprovada, junção parada há 2d: arquivo server/auth.ts sem commit no principal');
  });
  it('junção esperando: mesmo formato, com "esperando"', () => {
    expect(depText(waiting('main-dirty'), NOW, LABEL)).toBe('Depende de “API de login” (t-dep001): aprovada, junção esperando há 5min: o principal tem mudança em server/auth.ts');
  });
  it('dependência em andamento: só o título e a coluna', () => {
    expect(depText(running, NOW, LABEL)).toBe('Depende de “Tela de perfil” (t-dep002): em Fazendo');
    expect(depText({ ...running, status: 'cancelled' }, NOW, LABEL)).toBe('Depende de “Tela de perfil” (t-dep002): cancelada');
  });
  it('data da junção inválida: sem o tempo, sem quebrar a frase', () => {
    const bad: TaskDependencyRef = { ...stopped, merge: { state: 'stopped', detail: 'x', since: 'não é data' } };
    expect(depText(bad, NOW, LABEL)).toBe('Depende de “API de login” (t-dep001): aprovada, junção parada: x');
  });
  it('quem age: o dono (parada, arquivo sujo), o card no caminho, ninguém (retry), ou só esperar', () => {
    expect(depAction(stopped)).toContain('você, mesclando');
    expect(depAction(waiting('main-dirty'))).toContain('você, guardando');
    expect(depAction(waiting('open-card'))).toContain('card aberto no caminho');
    expect(depAction(waiting('retry'))).toContain('ninguém');
    expect(depAction(running)).toBe('Esta tarefa começa quando ela ficar pronta.');
  });
});

describe('dependencyRows', () => {
  const task = (id: string, status: TaskStatus, extra: object = {}) => ({ id, title: `Tarefa ${id}`, status, ...extra });
  const approved = task('t-ap', 'review', { review: { verdict: 'approved' as const } });

  it('a aprovada só entra quando o servidor diz o motivo da junção; sem ele, sai (sobra a posição na fila)', () => {
    const tasks = [approved, task('t-run', 'doing')];
    expect(dependencyRows({ blockedBy: ['t-ap', 't-run'] }, tasks).map((r) => r.id)).toEqual(['t-run']);
    const merge = { state: 'stopped' as const, detail: 'd', since: TWO_DAYS };
    const rows = dependencyRows({ blockedBy: ['t-ap', 't-run'], dependencies: [{ id: 't-ap', title: 'x', status: 'review', merge }] }, tasks);
    expect(rows).toEqual([
      { id: 't-ap', title: 'Tarefa t-ap', status: 'review', merge },
      { id: 't-run', title: 'Tarefa t-run', status: 'doing' },
    ]);
  });
  it('dependência já pronta ou inexistente não entra', () => {
    expect(dependencyRows({ blockedBy: ['t-ok', 't-x'] }, [task('t-ok', 'done')])).toEqual([]);
  });
});

describe('selo do cartão', () => {
  const html = (rows: TaskDependencyRef[], onOpen?: (id: string) => void) => renderToStaticMarkup(createElement(DepWaitBadge, { rows, now: NOW, labels: LABEL, onOpen }) as ReactElement);

  it('junção parada: motivo, há quanto tempo e o link para a dependência', () => {
    const out = html([stopped], () => {});
    expect(out).toContain('junção parada há 2d: arquivo server/auth.ts sem commit no principal');
    expect(out).toContain('role="link"');
    expect(out).toContain('Abrir t-dep001');
    expect(out).toContain('Quem age: você, mesclando pelo card dela.'); // no title
  });
  it('em andamento: título e coluna', () => {
    expect(html([running])).toContain('Depende de “Tela de perfil” (t-dep002): em Fazendo');
  });
  it('sem onOpen, sem link; sem linhas, nada; a terceira em diante vira "+N"', () => {
    expect(html([stopped])).not.toContain('role="link"');
    expect(html([])).toBe('');
    expect(html([stopped, running, { ...running, id: 't-dep003' }])).toContain(' +1');
  });
});

describe('no quadro', () => {
  const base = { description: 'x', history: [], createdAt: TWO_DAYS, updatedAt: TWO_DAYS };
  const tasks = [
    { ...base, id: 't-dep001', title: 'API de login', status: 'review', staffId: 'ana-1', sessionId: 's', review: { verdict: 'approved' } },
    { ...base, id: 't-me0001', title: 'Tela de login', status: 'todo', staffId: 'rui-1', blockedBy: ['t-dep001'], dependencies: [stopped] },
  ] as never;
  const render = (initialTaskId?: string) =>
    renderToStaticMarkup(createElement(TasksBoard, { projectId: 'p', projectName: 'P', staff: [], costs: null, onClose() {}, onOpenStaff() {}, onChanged() {}, initialTasks: tasks, initialTaskId }));

  it('o cartão da tarefa bloqueada mostra a junção parada, com o link', () => {
    const out = render();
    expect(out).toContain('Depende de “API de login” (t-dep001): aprovada, junção parada');
    expect(out).toContain('Abrir t-dep001');
  });
  it('o painel dela mostra a linha, quem age e o botão para abrir a dependência', () => {
    const out = render('t-me0001');
    expect(out).toContain('Quem age: você, mesclando pelo card dela.');
    expect(out.match(/Abrir t-dep001/g)!.length).toBe(2);
  });
});

describe('i18n', () => {
  const KEYS = ['tasks.depOpen', 'tasks.depCancelled', 'tasks.depStopped', 'tasks.depWaiting', 'tasks.depActPlain', 'tasks.depActStopped', 'tasks.depActMainDirty', 'tasks.depActOpenCard', 'tasks.depActRetry'];
  const all = messages as unknown as Record<string, Record<string, string>>;
  it('as chaves existem em pt-BR, en e es, com os mesmos marcadores', () => {
    const marks = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
    for (const key of KEYS) {
      expect(all['pt-BR']![key], `pt-BR ${key}`).toBeTruthy();
      for (const lang of ['en', 'es']) {
        expect(all[lang]![key], `${lang} ${key}`).toBeTruthy();
        expect(marks(all[lang]![key]!), `${lang} ${key}`).toBe(marks(all['pt-BR']![key]!));
      }
    }
  });
  it('en e es dizem "Depends on"/"Depende de" e não repetem o texto em português', () => {
    expect(all.en!['tasks.depStopped']).toContain('Depends on');
    expect(all.en!['tasks.depStopped']).toContain('merge stopped');
    expect(all.es!['tasks.depStopped']).toContain('fusión detenida');
    expect(all.en!['tasks.depActStopped']).not.toBe(all['pt-BR']!['tasks.depActStopped']);
    expect(all.es!['tasks.depActStopped']).not.toBe(all['pt-BR']!['tasks.depActStopped']);
  });
});
