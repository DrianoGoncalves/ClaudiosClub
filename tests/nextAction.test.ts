import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { StaffProfile, Task } from '../shared/model';
import { nextActionOf } from '../client/src/tasks/nextAction';
import { shownBlockers } from '../client/src/tasks/TaskDeps';
import { TasksBoard } from '../client/src/tasks/TasksBoard';

// "Próxima ação" no topo do painel da tarefa: o que o card espera de você (`Task.inboxWait` do dono), o motivo, a recomendação e o botão.
// No caso `blocked` a ação é na bloqueadora (aqui, aprovada com a mescla automática parada).

const noop = () => {};
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const ANA = { id: 'ana-1', name: 'Ana', role: 'Dev', reportsTo: [], servers: [] } as unknown as StaffProfile;

const task = (over: Partial<Task> = {}): Task =>
  ({ id: 't-next01', title: 'Painel da tarefa', description: 'x', status: 'todo', staffId: 'ana-1', sessionId: null, plan: null, branch: null, pr: null, history: [], createdAt: ago(60), updatedAt: ago(3), ...over }) as Task;

const STOPPED = { detail: 'desisti depois de 5 tentativas: o projeto principal tem 9 arquivos alterados sem commit', at: ago(10) };
const blocker = (over: Partial<Task> = {}): Task =>
  task({ id: 't-973be5', title: 'Mescla do plano', status: 'review', review: { verdict: 'approved' } as Task['review'], autoMerge: { verdict: { sessionId: 's', deliveryAt: null }, sha: 'abc', by: 'Dave', since: ago(30), stopped: STOPPED }, ...over });
const wait = (kind: NonNullable<Task['inboxWait']>['kind'], over: Partial<NonNullable<Task['inboxWait']>> = {}): Task['inboxWait'] => ({ kind, by: 'owner', itemId: 'i1', since: ago(5), ...over });

/** O painel de verdade (SSR), do `<aside>` em diante; `others` entram no quadro (a bloqueadora). */
const detail = (t: Task, others: Task[] = [], props: Record<string, unknown> = {}) => {
  const html = renderToStaticMarkup(
    createElement(TasksBoard, { projectId: 'p', projectName: 'Projeto', staff: [ANA], costs: null, onClose: noop, onOpenStaff: noop, onChanged: noop, initialTasks: [t, ...others], initialTaskId: t.id, onOpenInbox: noop, ...props }),
  );
  const at = html.indexOf('<aside class="task-detail"');
  expect(at).toBeGreaterThan(0);
  return html.slice(at);
};
/** O corpo do painel até o fim da faixa de topo (a primeira coisa depois do cabeçalho). */
const body = (html: string) => html.slice(html.indexOf('<div class="task-detail-body"'));

describe('Próxima ação: bloqueada por tarefa com a mescla parada', () => {
  const t = task({ id: 't-e00efa', blockedBy: ['t-973be5'], inboxWait: wait('blocked', { blockerId: 't-973be5' }) });
  const html = body(detail(t, [blocker()]));

  it('abre o painel com o bloco no topo, antes do resto do corpo', () => {
    expect(html).toContain('class="task-asks tone-action"');
    expect(html.indexOf('Próxima ação')).toBeGreaterThan(0);
    expect(html.indexOf('Próxima ação')).toBeLessThan(html.indexOf('<section class="task-read"'));
  });

  it('nomeia a bloqueadora (título e id), traz o motivo da parada e a recomendação de mesclar', () => {
    expect(html).toContain('Destravar a tarefa t-973be5');
    expect(html).toContain('“Mescla do plano” (t-973be5)');
    expect(html).toContain('desisti depois de 5 tentativas');
    expect(html).toContain('Mesclar a tarefa t-973be5; se o motivo foi o principal sujo, confira antes se ele está limpo.');
  });

  it('o botão principal abre a bloqueadora', () => {
    expect(html).toMatch(/<button type="button" class="btn-primary task-next-go">Abrir a tarefa t-973be5<\/button>/);
  });

  it('sem a bloqueadora no quadro, o texto fica e o botão não (não há para onde levar)', () => {
    const lone = body(detail(t));
    expect(lone).toContain('Destravar a tarefa t-973be5');
    expect(lone).not.toContain('task-next-go');
  });

  it('aponta a espera do dono e, quando a bloqueadora também espera por ele, manda resolver lá', () => {
    const owner = blocker({ autoMerge: undefined, status: 'doing', review: null, inboxWait: wait('plan') });
    const out = nextActionOf({ task: t, tasks: [owner], asks: [], canOpenPermission: false, canOpenChat: false });
    expect(out?.advice).toContain('Resolva na tarefa t-973be5');
  });
});

describe('Próxima ação: os outros tipos de espera', () => {
  it('plan: o que fazer, motivo e recomendação, com o botão que abre a conversa', () => {
    const html = body(detail(task({ status: 'planning', sessionId: 'sess-1', inboxWait: wait('plan') })));
    expect(html).toContain('Aprovar o plano ou pedir ajuste');
    expect(html).toContain('não edita nada até você responder');
    expect(html).toContain('Leia o plano na conversa');
    expect(html).toContain('>Abrir a conversa</button>');
  });

  it('question: com a dúvida escalada a você, o botão leva ao cartão dela e a linha dela não repete na lista', () => {
    const q = task({ status: 'doing', sessionId: 'sess-1', inboxWait: wait('question'), question: { status: 'escalated', text: 'Qual banco?' } as unknown as Task['question'] });
    const html = body(detail(q));
    expect(html).toContain('Responder uma dúvida');
    expect(html).toContain('>Responder dúvida</button>');
    expect(html).not.toContain('Uma dúvida espera sua resposta');
    expect(html).not.toContain('Também espera você');
  });

  it('espera do gestor não é sua: sem o bloco', () => {
    expect(body(detail(task({ status: 'doing', sessionId: 'sess-1', inboxWait: wait('question', { by: 'manager' }) })))).not.toContain('Próxima ação');
  });
});

describe('Próxima ação: card sem inboxWait', () => {
  it('não mostra o bloco', () => {
    const html = body(detail(task({ status: 'doing', sessionId: 'sess-1' })));
    expect(html).not.toContain('Próxima ação');
    expect(html).not.toContain('task-next');
  });
});

describe('Selo "Esperando": bloqueadora aprovada', () => {
  it('some quando a mescla segue sozinha e volta quando a mescla automática parou', () => {
    const ok = blocker({ autoMerge: { ...blocker().autoMerge!, stopped: undefined } });
    expect(shownBlockers([ok])).toEqual([]);
    expect(shownBlockers([blocker()]).map((o) => o.id)).toEqual(['t-973be5']);
  });

  it('o cartão da dependente mostra o selo "Esperando" com a bloqueadora parada', () => {
    // Desde a t-e23fd5 (e67c0f3) o selo diz por que a dependência não liberou, e o motivo da junção vem do servidor em `Task.dependencies`.
    const dependencies = [{ id: 't-973be5', title: 'Mescla do plano', status: 'review' as const, merge: { state: 'stopped' as const, detail: STOPPED.detail, since: STOPPED.at } }];
    const t = task({ id: 't-e00efa', blockedBy: ['t-973be5'], dependencies });
    const html = renderToStaticMarkup(createElement(TasksBoard, { projectId: 'p', projectName: 'Projeto', staff: [ANA], costs: null, onClose: noop, onOpenStaff: noop, onChanged: noop, initialTasks: [t, blocker()], onOpenInbox: noop }));
    expect(html).toContain('Depende de “Mescla do plano” (t-973be5): aprovada, junção parada');
  });
});
