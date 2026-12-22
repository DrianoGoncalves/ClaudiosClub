import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Task, TaskOwnerChecks } from '../shared/model';
import { OwnerCheckBadge, OwnerChecksBlock } from '../client/src/tasks/OwnerChecks';
import { ownerCheckPending, ownerCheckView } from '../client/src/tasks/ownerCheckRules';

// Conferência do dono no card aprovado (t-20c8dd): o painel lista o que conferir, o cartão do quadro leva um selo enquanto houver item pendente, e a marca "conferido" vem de `ownerChecks.checked`
// (rota `owner-check`, ver tests/reviewBase.test.ts no servidor). Vitest roda sem DOM: tudo por renderToStaticMarkup.

const AT = '2026-12-12T10:00:00.000Z';

const checks = (over: Partial<TaskOwnerChecks> = {}): TaskOwnerChecks => ({
  at: AT,
  deliveryAt: AT,
  reviewer: { staffId: 'rui-1', name: 'Rui' },
  items: [
    { id: 'R3', where: 'deploy.yml:1', problem: 'staging logado mostra o card', proof: 'abrir o staging com login de tenant', base: 'dono' },
    { id: 'R4', where: 'deploy.yml:9', problem: 'o deploy <b>em produção</b> sobe', proof: '', base: 'dono' },
  ],
  ...over,
});

const task = (over: Partial<Task> = {}): Task =>
  ({ id: 't-own001', title: 'Tela', description: 'd', status: 'done', staffId: 'ana-1', plan: null, branch: null, pr: null, history: [], createdAt: AT, updatedAt: AT, ownerChecks: checks(), ...over }) as Task;

const block = (t: Task) => renderToStaticMarkup(createElement(OwnerChecksBlock, { projectId: 'p', task: t, onChanged: () => {}, onNoMatch: () => {} }));
const badge = (t: Task) => renderToStaticMarkup(createElement(OwnerCheckBadge, { task: t }));

describe('ownerCheckView', () => {
  it('conta os pendentes e lê a marca de cada item', () => {
    const view = ownerCheckView(task({ ownerChecks: checks({ checked: { R3: AT } }) }))!;
    expect(view.pending).toBe(1);
    expect(view.reviewer).toBe('Rui');
    expect(view.items.map((i) => [i.id, i.checkedAt])).toEqual([
      ['R3', AT],
      ['R4', null],
    ]);
  });

  it('só vale com a revisão aprovada (Revisão ou Concluído) e com itens', () => {
    expect(ownerCheckView(task({ status: 'review' }))).not.toBeNull();
    for (const status of ['todo', 'doing', 'waiting', 'cancelled'] as const) expect(ownerCheckView(task({ status }))).toBeNull();
    expect(ownerCheckView(task({ ownerChecks: undefined }))).toBeNull();
    expect(ownerCheckView(task({ ownerChecks: checks({ items: [] }) }))).toBeNull();
  });
});

describe('painel do card: lista da conferência do dono', () => {
  it('mostra o texto de cada item, como conferir e o botão "Não bateu" só com ícone e dica', () => {
    const html = block(task());
    expect(html).toContain('Para você conferir');
    expect(html).toContain('R3');
    expect(html).toContain('staging logado mostra o card');
    expect(html).toContain('Como conferir: abrir o staging com login de tenant');
    expect(html).toContain('0 de 2 conferidos');
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html).not.toContain(' checked');
    expect(html).toMatch(/<button[^>]*title="Não bateu: voltar para A fazer"[^>]*aria-label="Não bateu: voltar para A fazer"/);
  });

  it('item conferido sai marcado e o contador acompanha', () => {
    const html = block(task({ ownerChecks: checks({ checked: { R3: AT } }) }));
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toContain('is-done');
    expect(html).toContain('1 de 2 conferidos');
  });

  it('texto do revisor entra como texto puro (sem HTML)', () => {
    const html = block(task());
    expect(html).not.toContain('<b>em produção</b>');
    expect(html).toContain('&lt;b&gt;em produção&lt;/b&gt;');
  });

  it('sem conferência não desenha nada', () => {
    expect(block(task({ ownerChecks: undefined }))).toBe('');
    expect(block(task({ status: 'doing' }))).toBe('');
  });
});

describe('selo no cartão do quadro', () => {
  it('aparece com a contagem de itens pendentes', () => {
    const html = badge(task());
    expect(html).toContain('task-owner-check');
    expect(html).toContain('2 itens esperando a sua conferência');
    expect(badge(task({ status: 'review', ownerChecks: checks({ checked: { R3: AT } }) }))).toContain('1 item esperando a sua conferência');
  });

  it('some quando todos foram conferidos, e sem conferência', () => {
    expect(badge(task({ ownerChecks: checks({ checked: { R3: AT, R4: AT } }) }))).toBe('');
    expect(ownerCheckPending(task({ ownerChecks: checks({ checked: { R3: AT, R4: AT } }) }))).toBe(0);
    expect(badge(task({ ownerChecks: undefined }))).toBe('');
  });
});
