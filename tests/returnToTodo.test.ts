import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../shared/model';
import { api } from '../client/src/api';
import { ReturnDialogBody } from '../client/src/tasks/TaskReturnDialog';
import { RETURN_REASON_MAX, asksReturnReason, checkReturnReason, reopensReviewCap, returnPatch } from '../client/src/tasks/returnToTodo';

// Levar o card de Revisão para A fazer pela tela: pede o motivo (opcional) antes de mover, e ele vai no mesmo pedido de mudança de status (`reason`, ver tests/reviewBack.test.ts no servidor).

const task = (over: Partial<Task> = {}): Task =>
  ({ id: 't-ret001', title: 'Exportar em CSV', description: 'd', status: 'review', staffId: 'ana-1', sessionId: 'sess-1', plan: null, branch: null, pr: null, history: [], createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T11:00:00Z', ...over }) as Task;

const render = (t: Pick<Task, 'title' | 'reviewRounds'>) => renderToStaticMarkup(createElement(ReturnDialogBody, { task: t, onConfirm: () => {}, onClose: () => {} }));

describe('quando pede o motivo', () => {
  it('só na volta de Revisão para A fazer; as outras mudanças de coluna seguem direto', () => {
    expect(asksReturnReason(task({ status: 'review' }), 'todo')).toBe(true);
    for (const to of ['doing', 'done', 'waiting', 'review'] as const) expect(asksReturnReason(task({ status: 'review' }), to), to).toBe(false);
    for (const from of ['todo', 'doing', 'done', 'waiting', 'planning'] as const) expect(asksReturnReason(task({ status: from }), 'todo'), from).toBe(false);
  });
});

describe('o diálogo do motivo', () => {
  it('abre com o título da tarefa, o motivo opcional com limite de tamanho e os botões Voltar e Voltar para A fazer', () => {
    const html = render({ title: 'Exportar em CSV' });
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('Exportar em CSV');
    expect(html).toContain('O que ajustar (opcional)');
    expect(html).toMatch(/<textarea[^>]* maxLength="1000"/);
    expect(html).not.toMatch(/<textarea[^>]* required/);
    expect(html).toContain('>Voltar</button>');
    expect(html).toMatch(/<button type="button" class="btn-secondary">Voltar para A fazer<\/button>/);
  });

  it('o botão de confirmar nasce ligado (o motivo é opcional)', () => {
    expect(render({ title: 'x' })).not.toMatch(/disabled=""/);
  });
});

describe('o motivo digitado', () => {
  it('vazio ou só espaços = sem motivo; o texto é aparado', () => {
    expect(checkReturnReason('')).toEqual({ ok: true, reason: null });
    expect(checkReturnReason('  \n ')).toEqual({ ok: true, reason: null });
    expect(checkReturnReason('  refaça o filtro  ')).toEqual({ ok: true, reason: 'refaça o filtro' });
  });

  it('o teto é o do servidor (1000): no limite vale, acima é recusado', () => {
    expect(RETURN_REASON_MAX).toBe(1000);
    expect(checkReturnReason('x'.repeat(1000))).toMatchObject({ ok: true });
    expect(checkReturnReason('x'.repeat(1001))).toEqual({ ok: false, error: 'tasks.returnTooLong' });
  });
});

describe('o pedido de mudança de status', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('o motivo vai junto do status; sem motivo, o pedido é só o status', () => {
    expect(returnPatch('refaça o filtro')).toEqual({ status: 'todo', reason: 'refaça o filtro' });
    expect(returnPatch(null)).toEqual({ status: 'todo' });
  });

  it('o corpo que chega ao servidor leva `status` e `reason` na mesma chamada', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    // Sem DOM: o cliente avisa o pareamento pelo `window`.
    vi.stubGlobal('window', { dispatchEvent: () => true });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? 'null')) });
      return new Response(JSON.stringify({ id: 't-ret001' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    await api.updateTask('proj', 't-ret001', returnPatch('refaça o filtro'));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain('/api/projects/proj/tasks/t-ret001');
    expect(calls[0]!.body).toEqual({ status: 'todo', reason: 'refaça o filtro' });
  });
});

describe('o card no limite de revisões', () => {
  it('só com as rodadas no limite (3) o aviso de reabertura aparece', () => {
    expect(reopensReviewCap({ reviewRounds: 3 })).toBe(true);
    expect(reopensReviewCap({ reviewRounds: 4 })).toBe(true);
    expect(reopensReviewCap({ reviewRounds: 2 })).toBe(false);
    expect(reopensReviewCap({})).toBe(false);
    expect(render({ title: 'x', reviewRounds: 3 })).toContain('reabre o card com mais uma revisão automática');
    expect(render({ title: 'x', reviewRounds: 1 })).not.toContain('reabre o card com mais uma revisão automática');
  });
});
