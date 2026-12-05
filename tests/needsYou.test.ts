import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { InboxItem, Task } from '../shared/model';
import { InboxMenu } from '../client/src/inbox/InboxMenu';
import { NeedsYouBadge } from '../client/src/inbox/NeedsYouBadge';
import { needsItemsOf, needsYouItems, needsYouText, projectNeeds, staffNeeds, type InboxFilter } from '../client/src/inbox/needsYou';
import type { InboxView } from '../client/src/inbox/useInbox';
import { footerPlan } from '../client/src/tasks/detailActions';
import { TasksBoard } from '../client/src/tasks/TasksBoard';

// O selo "precisa de você": a fonte é a caixa (pendente, tom `action`), nos três cartões (tarefa, funcionário, projeto), com o motivo no rótulo.

const item = (over: Partial<InboxItem>): InboxItem => ({ id: 'plan:s1', kind: 'plan', projectId: 'p', projectName: 'Projeto', sessionId: 's1', staffId: 'ana', name: 'Ana', summary: 'plano', at: null, ...over });
const stuck = (over: Partial<NonNullable<InboxItem['stuck']>> = {}): Partial<InboxItem> => ({
  id: 'stuck:t1', kind: 'stuck', sessionId: '', stuck: { taskId: 't1', taskTitle: 'T1', reason: 'r', selfHeals: false, humanAction: 'review', since: '2026-11-20T10:00:00.000Z', ...over },
});
const followUp = { id: 'fu:t1:a', kind: 'followUp', followUp: { taskId: 't1' } } as unknown as Partial<InboxItem>;

describe('needsYouItems: o que a caixa considera que espera o dono', () => {
  it('só o tom action: plano, permissão, resposta, dúvida, parada e follow-up; erro, rotina, bloqueio e uso não', () => {
    const kinds = ['plan', 'permission', 'waiting', 'question', 'stuck', 'followUp', 'error', 'routine', 'blocked', 'notStarted', 'usage', 'secret', 'orphan', 'denied'] as const;
    const got = needsYouItems(kinds.map((kind) => item({ id: kind, kind })));
    expect(got.map((i) => i.kind)).toEqual(['plan', 'permission', 'waiting', 'question', 'stuck', 'followUp']);
  });

  it('aviso resolvido e espera da troca de motor (sem ação do dono) ficam de fora', () => {
    expect(needsYouItems([item({ resolvedAt: '2026-11-20T10:00:00.000Z' })])).toEqual([]);
    expect(needsYouItems([item({ ...stuck({ humanAction: null }), id: 'stuck:t1:fallback' })])).toEqual([]);
  });
});

describe('staffNeeds / projectNeeds', () => {
  it('funcionário: pelo staffId ou pelas conversas; o fantasma só pelas conversas', () => {
    expect(staffNeeds([item({})], 'p', 'ana', [])).toMatchObject({ count: 1, reasons: ['plan'] });
    expect(staffNeeds([item({ staffId: null })], 'p', 'ana', ['s1'])?.count).toBe(1);
    expect(staffNeeds([item({})], 'p', 'bia', ['s9'])).toBeNull();
    expect(staffNeeds([item({})], 'p', null, ['s9'])).toBeNull();
    expect(staffNeeds([item({ staffId: null })], 'p', null, ['s1'])?.count).toBe(1);
  });

  it('projeto: tudo da sala, com o card sem código como motivo próprio', () => {
    expect(projectNeeds([], 'p')).toBeNull();
    expect(projectNeeds([item({}), item(stuck()), item({ projectId: 'q' })], 'p')?.count).toBe(2);
    expect(projectNeeds([item({ ...stuck({ noCode: { to: 'owner' } } as never) })], 'p')?.reasons).toEqual(['noCode']);
    expect(projectNeeds([item(followUp)], 'p')?.reasons).toEqual(['followUp']);
  });
});

describe('o selo: render com e sem pendência', () => {
  it('sem pendência não desenha nada', () => {
    expect(renderToStaticMarkup(createElement(NeedsYouBadge, { needs: null }))).toBe('');
    expect(renderToStaticMarkup(createElement(NeedsYouBadge, { needs: undefined, compact: true }))).toBe('');
  });

  it('um item: texto "Precisa de você", tom action e o motivo no aria-label e no title', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouBadge, { needs: { count: 1, reasons: ['plan'] } }));
    expect(html).toContain('class="needs-badge tone-action"');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Precisa de você: plano para aprovar"');
    expect(html).toContain('title="Precisa de você: plano para aprovar"');
    expect(html).toContain('>Precisa de você<');
  });

  it('vários: a contagem e todos os motivos; compacto mostra só ponto e número', () => {
    const needs = { count: 3, reasons: ['plan', 'followUp'] as const };
    const full = renderToStaticMarkup(createElement(NeedsYouBadge, { needs: { count: 3, reasons: [...needs.reasons] } }));
    expect(full).toContain('3 precisam de você: plano para aprovar, follow-up para decidir');
    const compact = renderToStaticMarkup(createElement(NeedsYouBadge, { needs: { count: 3, reasons: [...needs.reasons] }, compact: true }));
    expect(compact).toContain('needs-badge tone-action is-compact');
    expect(compact).toContain('<span aria-hidden="true">3</span>');
    expect(compact).not.toContain('precisam de você</span>');
    expect(renderToStaticMarkup(createElement(NeedsYouBadge, { needs: { count: 1, reasons: ['stuck'] }, compact: true }))).not.toMatch(/<span aria-hidden="true">\d/);
  });

  it('en e es: as chaves existem nos três idiomas', () => {
    const src = readFileSync('client/src/i18n/staff.ts', 'utf8');
    for (const key of ['needs.badge', 'needs.badgeMany', 'needs.label', 'needs.reason.plan', 'needs.reason.permission', 'needs.reason.waiting', 'needs.reason.question', 'needs.reason.noCode', 'needs.reason.stuck', 'needs.reason.followUp', 'needs.reason.review', 'needs.reason.resend', 'needs.reason.blocked']) {
      expect(src.split(`'${key}':`).length - 1, key).toBe(3);
    }
    expect(needsYouText({ count: 2, reasons: ['plan'] }).text).toBe('2 precisam de você');
  });

  it('o CSS usa só tokens (nenhuma cor solta) e a cor vem do --tone', () => {
    const lines = readFileSync('client/src/styles.css', 'utf8').split('\n').filter((l) => /^\.needs-(badge|dot)/.test(l));
    expect(lines.length).toBe(6);
    for (const l of lines) expect(l).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    expect(lines.join('\n')).toContain('var(--tone)');
  });
});

describe('o selo como botão: abre a caixa filtrada', () => {
  const needs = { count: 2, reasons: ['plan' as const], scope: { projectId: 'p' } };

  it('com onOpen vira <button> (Enter e clique), com o motivo e a ação no rótulo; sem onOpen segue <span>', () => {
    const html = renderToStaticMarkup(createElement(NeedsYouBadge, { needs, onOpen: () => {} }));
    expect(html).toMatch(/^<button type="button" class="needs-badge tone-action is-button nodrag nokey"/);
    expect(html).toContain('aria-label="2 precisam de você: plano para aprovar. Abrir na caixa de entrada"');
    expect(html).toContain('2 precisam de você');
    expect(renderToStaticMarkup(createElement(NeedsYouBadge, { needs }))).toMatch(/^<span class="needs-badge tone-action" role="img"/);
    expect(renderToStaticMarkup(createElement(NeedsYouBadge, { needs, compact: true, onOpen: () => {} }))).toContain('is-compact is-button');
  });

  it('o recorte do selo viaja com a contagem (projeto: sem staff; funcionário: ficha e conversas)', () => {
    expect(projectNeeds([item({})], 'p')?.scope).toEqual({ projectId: 'p' });
    expect(staffNeeds([item({})], 'p', 'ana', ['s1'])?.scope).toEqual({ projectId: 'p', staff: { id: 'ana', sessionIds: ['s1'] } });
  });

  it('a lista do filtro tem exatamente os itens que o selo conta (projeto e funcionário)', () => {
    const items = [
      item({ id: 'plan:s1' }),
      item({ ...stuck(), staffId: 'bia' }),
      item(followUp),
      item({ id: 'plan:s2', projectId: 'q' }),
      item({ id: 'error:x', kind: 'error' }),
      item({ id: 'plan:s3', sessionId: 's3', staffId: null }),
      item({ id: 'plan:r', resolvedAt: '2026-11-20T10:00:00.000Z' }),
    ];
    const project = projectNeeds(items, 'p')!;
    expect(needsItemsOf(items, project.scope!)).toHaveLength(project.count);
    const ana = staffNeeds(items, 'p', 'ana', ['s3'])!;
    expect(needsItemsOf(items, ana.scope!).map((i) => i.id).sort()).toEqual(['fu:t1:a', 'plan:s1', 'plan:s3']);
    expect(needsItemsOf(items, ana.scope!)).toHaveLength(ana.count);
    const ghost = staffNeeds(items, 'p', null, ['s3'])!;
    expect(needsItemsOf(items, ghost.scope!).map((i) => i.id)).toEqual(['plan:s3']);
  });

  const inbox = (items: InboxItem[]): InboxView => ({ items, notify: false, canNotify: false, setNotify: async () => {}, dismiss: async () => {}, refresh: async () => {} });
  const menu = (items: InboxItem[], initialFilter: InboxFilter | null) =>
    renderToStaticMarkup(createElement(InboxMenu, { inbox: inbox(items), titleOf: new Map(), onOpen: () => {}, initialOpen: true, initialFilter }));

  it('a caixa filtrada lista só os itens do selo, mostra o número e o botão de limpar; sem filtro, lista tudo', () => {
    const items = [item({ id: 'plan:s1' }), item({ id: 'plan:s2', projectId: 'q', projectName: 'Outro', sessionId: 's2' }), item({ id: 'error:x', kind: 'error' })];
    const scope = projectNeeds(items, 'p')!.scope!;
    const html = menu(items, { scope, label: 'Projeto' });
    expect(html).toContain('Precisa de você: Projeto');
    expect(html).toContain('<span class="inbox-count" title="1 na lista filtrada (a mesma contagem do selo)">1</span>');
    expect(html).toContain('aria-label="Limpar filtro e ver tudo"');
    expect(html).toContain('plan');
    expect(html.match(/<li/g)).toHaveLength(1);
    expect(menu(items, null).match(/<li/g)).toHaveLength(3);
    expect(menu(items, null)).not.toContain('inbox-filter');
  });

  it('filtro sem itens: mensagem própria', () => {
    expect(menu([], { scope: { projectId: 'p' }, label: 'Projeto' })).toContain('Nada mais espera você aqui.');
  });

  it('en e es: as chaves novas existem nos três idiomas', () => {
    const src = readFileSync('client/src/i18n/staff.ts', 'utf8');
    for (const key of ['needs.openInbox', 'inbox.filterLabel', 'inbox.filterCountTitle', 'inbox.filterClear', 'inbox.filterEmpty']) expect(src.split(`'${key}':`).length - 1, key).toBe(3);
  });
});

describe('os três cartões', () => {
  const task = (over: Partial<Task> = {}): Task =>
    ({ id: 't1', title: 'Exportar em CSV', description: 'x', status: 'doing', staffId: 'ana', sessionId: 's1', plan: null, branch: null, pr: null, history: [], createdAt: '2026-11-20T09:00:00.000Z', updatedAt: new Date().toISOString(), ...over }) as Task;
  const board = (over: Partial<Task> = {}) =>
    renderToStaticMarkup(createElement(TasksBoard, { projectId: 'p', projectName: 'Projeto', staff: [], costs: null, onClose: () => {}, onOpenStaff: () => {}, onChanged: () => {}, initialTasks: [task(over)] }));
  const wait = (by: 'owner' | 'manager', kind: 'plan' | 'review' = 'plan') => ({ inboxWait: { kind, by, itemId: 'plan:s1', since: '2026-11-20T10:00:00.000Z' } });

  it('tarefa: o selo vem de Task.inboxWait (dono); sem o campo ou com ação do gestor não aparece', () => {
    expect(board()).not.toContain('needs-badge');
    expect(board(wait('manager'))).not.toContain('needs-badge');
    const html = board(wait('owner'));
    expect(html).toContain('needs-badge tone-action');
    expect(html).toContain('aria-label="Precisa de você: plano para aprovar"');
    expect(board(wait('owner', 'review'))).toContain('aria-label="Precisa de você: revisão que não andou"');
  });
});

describe('o rodapé do painel: a ação principal aponta para a pendência', () => {
  const base = { task: { id: 't1', status: 'planning', sessionId: 's1', staffId: 'ana', history: [] } as unknown as Task, asks: [], queuePos: 0, canOpenPermission: false, hasChat: true };

  it('plano esperando: a principal abre a conversa; sem plano, segue a regra de antes', () => {
    expect(footerPlan({ ...base, planWaiting: true }).primary).toBe('openChat');
    const review = { ...base, task: { ...base.task, status: 'review' } as Task };
    expect(footerPlan({ ...review, planWaiting: false }).primary).toBe('approve');
    expect(footerPlan({ ...review, planWaiting: true }).primary).toBe('openChat');
    expect(footerPlan({ ...review, planWaiting: true }).secondary).toContain('approve');
  });
});
