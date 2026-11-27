import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import tasksMsgs from '../client/src/i18n/tasks';
import { contestOf, contestText, impasseDecider } from '../client/src/tasks/contest';
import { ContestBadge, ContestBlock } from '../client/src/tasks/TaskContest';
import { TasksBoard } from '../client/src/tasks/TasksBoard';
import type { Rejection, Task, TaskContest } from '../shared/model';

// Contestação da reprovação (`Task.contest`, tests/reviewContest.test.ts): na tela, o card em "fazendo" mostra a ampulheta (espera o revisor) e, no segundo impasse, o card em Aguardar mostra quem decide.

const AT = '2026-11-21T10:00:00Z';
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);
const noop = () => {};
const nameOf = (id: string | null) => ({ ana: 'Ana', dave: 'Dave' })[id ?? ''] ?? null;
const rejection = { round: 2, at: AT, deliveryAt: AT, reviewer: { staffId: 'dave', name: 'Dave', sessionId: 's-r' }, block: 'ok', blockers: [] } as Rejection;
const contest = (over: Partial<TaskContest> = {}): TaskContest => ({
  round: 2,
  at: AT,
  reply: 'Já está feito.',
  reviewer: { staffId: 'dave', name: 'Dave' },
  items: [
    { id: 'R1', where: 'client/src/a.ts:10', problem: 'falta o teste', answer: 'O teste existe em tests/a.test.ts' },
    { id: 'R2', where: 'client/src/b.ts:3', problem: 'x', answer: '', decision: 'keep', reason: 'ainda falta' },
  ],
  ...over,
});
const task = (over: Partial<Task> = {}): Task =>
  ({ id: 't-aaaaaa', title: 'Mapear as telas', description: 'd', status: 'doing', staffId: 'beto', sessionId: 'sess-w', requestedBy: 'ana', createdAt: AT, updatedAt: AT, history: [], plan: null, branch: null, pr: null, ...over }) as Task;
const contesting = (over: Partial<Task> = {}) => task({ contest: contest(), ...over });
const impasse = (over: Partial<Task> = {}) =>
  task({
    status: 'waiting',
    waitReason: 'segundo impasse no mesmo item: Dave manteve R2 e o responsável contestou de novo sem editar. R2: revisor “ainda falta”',
    rejections: [rejection],
    delivery: { at: AT } as Task['delivery'],
    ...over,
  });

describe('o estado de contestação', () => {
  it('contestando vale só com o card em "fazendo" (mover o card a desfaz)', () => {
    expect(contestOf(contesting())).toEqual({ stage: 'review', round: 2, reviewer: 'Dave' });
    expect(contestOf(contesting({ status: 'review' }))).toBeNull();
    expect(contestOf(task())).toBeNull();
  });

  it('segundo impasse: Aguardar com o motivo do servidor e a reprovação ainda em ajuste; quem pediu decide', () => {
    expect(contestOf(impasse())).toEqual({ stage: 'impasse', round: 2, reviewer: 'Dave', to: 'manager' });
    expect(contestOf(impasse({ requestedBy: undefined }))).toMatchObject({ to: 'owner' });
    expect(contestOf(impasse({ waitReason: 'contestação sem decisão de Dave (ninguém decidiu em 30 min). R1: x' }))).toMatchObject({ stage: 'impasse' });
  });

  it('Aguardar por outro motivo, ou sem a reprovação em ajuste, não é contestação', () => {
    expect(contestOf(impasse({ waitReason: 'esperando o deploy' }))).toBeNull();
    expect(contestOf(impasse({ waitReason: null }))).toBeNull();
    expect(contestOf(impasse({ rejections: undefined }))).toBeNull();
    expect(contestOf(impasse({ delivery: { at: '2026-11-22T00:00:00Z' } as Task['delivery'] }))).toBeNull();
  });

  it('o texto curto diz a rodada e quem decide: o revisor, o gestor que pediu (ou "o gestor" se saiu) ou você', () => {
    const review = contestOf(contesting())!;
    expect(contestText(review, null)).toBe('Contestando revisão (reprovação 2): o responsável respondeu sem editar e Dave confere cada item. Espera o revisor.');
    const manager = contestOf(impasse())!;
    expect(impasseDecider(manager, 'ana', nameOf)).toBe('Ana');
    expect(impasseDecider(manager, 'saiu', nameOf)).toBe('o gestor');
    expect(contestText(manager, 'Ana')).toBe('Impasse na revisão (reprovação 2): espera Ana, que pediu o card, decidir.');
    const owner = contestOf(impasse({ requestedBy: undefined }))!;
    expect(impasseDecider(owner, undefined, nameOf)).toBeNull();
    expect(contestText(owner, null)).toBe('Impasse na revisão (reprovação 2): espera você decidir.');
  });
});

describe('selo do cartão', () => {
  const badge = (t: Task) => html(createElement(ContestBadge, { task: t, nameOf }));

  it('contestando: ampulheta, rótulo curto e o texto do estado (também no title, para hover e foco), sem botão', () => {
    const out = badge(contesting());
    expect(out).toContain('<svg');
    expect(out).toContain('task-contest-short">Contestando<');
    expect(out).toContain('task-contest-full">Contestando revisão (reprovação 2)');
    expect(out).toContain('title="Contestando revisão (reprovação 2)');
    expect(out).not.toContain('<button');
    expect(out).not.toContain('tone-');
  });

  it('impasse em Aguardar: diz quem decide; amarelo só quando é você', () => {
    const manager = badge(impasse());
    expect(manager).toContain('>Impasse<');
    expect(manager).toContain('espera Ana, que pediu o card, decidir');
    expect(manager).not.toContain('tone-action');
    const owner = badge(impasse({ requestedBy: undefined }));
    expect(owner).toContain('espera você decidir');
    expect(owner).toContain('tone-action');
  });

  it('sem contestação, nada', () => {
    expect(badge(task())).toBe('');
    expect(badge(contesting({ status: 'done' }))).toBe('');
  });
});

describe('bloco do detalhe', () => {
  const block = (t: Task) => html(createElement(ContestBlock, { task: t, nameOf }));

  it('mostra o mesmo estado e os itens, com a decisão do revisor quando houve', () => {
    const out = block(contesting());
    expect(out).toContain('Contestação da revisão');
    expect(out).toContain('Espera o revisor.');
    expect(out).toContain('O teste existe em tests/a.test.ts');
    expect(out).toContain('R2');
    expect(out).toContain('mantido');
    expect(out).toContain('sem linha própria na resposta');
  });

  it('a resposta do responsável é texto puro', () => {
    const out = block(contesting({ contest: contest({ items: [{ id: 'R1', where: '', problem: 'p', answer: '<img src=x onerror=alert(1)>' }] }) }));
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('impasse: só quem decide (a contestação já saiu do card); sem estado, nada', () => {
    const out = block(impasse());
    expect(out).toContain('espera Ana, que pediu o card, decidir');
    expect(out).not.toContain('O que o responsável respondeu');
    expect(block(task())).toBe('');
  });
});

describe('no quadro', () => {
  const render = (t: Task) => {
    const out = html(createElement(TasksBoard, { projectId: 'p-1', projectName: 'Projeto', staff: [], costs: null, onClose: noop, onOpenStaff: noop, onChanged: noop, initialTasks: [t], initialTaskId: t.id }));
    const at = out.indexOf('<aside class="task-detail">');
    expect(at).toBeGreaterThan(0);
    return { card: out.slice(0, at), detail: out.slice(at) };
  };

  it('o cartão leva o selo e o painel o bloco; o card normal em "fazendo" não leva nenhum', () => {
    const { card, detail } = render(contesting());
    expect(card).toContain('task-contest');
    expect(card).toContain('Contestando');
    expect(detail).toContain('task-contest-box');
    const plain = render(task());
    expect(plain.card).not.toContain('task-contest');
    expect(plain.detail).not.toContain('task-contest-box');
  });

  it('o card em impasse (Aguardar) mostra quem decide no cartão e no painel', () => {
    const { card, detail } = render(impasse());
    expect(card).toContain('Impasse');
    expect(detail).toContain('task-contest-box');
    // Sem equipe carregada o nome de quem pediu não resolve: cai em "o gestor".
    expect(detail).toContain('espera o gestor, que pediu o card, decidir');
  });
});

describe('textos nos 3 idiomas', () => {
  const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  it('en e es têm as chaves da contestação, com os mesmos {parâmetros}', () => {
    const pt = tasksMsgs['pt-BR'] as Record<string, string>;
    const keys = Object.keys(pt).filter((k) => /^tasks\.(contest|impasse)/.test(k));
    expect(keys).toHaveLength(10);
    for (const locale of ['en', 'es'] as const) {
      for (const key of keys) {
        const text = (tasksMsgs[locale] as Record<string, string>)[key];
        expect(text, `${locale} ${key}`).toBeTruthy();
        expect(vars(text!), `${locale} ${key}`).toEqual(vars(pt[key]!));
      }
    }
  });
});
