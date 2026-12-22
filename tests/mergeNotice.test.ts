import { describe, expect, it } from 'vitest';
import { buildMergeNotice, mergeNoticeOf, stopNoticeCode } from '../shared/mergeNotice';
import type { Task } from '../shared/model';

// t-fd91d5: a tabela do aviso de mescla do card (`Task.mergeNotice`) que a tela lê. Função pura, sem disco.

describe('buildMergeNotice', () => {
  it('cada motivo tem frase de usuário e ações, e o mesmo motivo dá o mesmo estado', () => {
    const at = '2026-12-22T10:00:00.000Z';
    expect(buildMergeNotice('no-tests', 'x', at, 'd1')).toEqual({ state: 'manual', code: 'no-tests', title: 'Mescla manual (projeto sem testes)', detail: 'x', actions: ['merge-by-card'], since: at, deliveryAt: 'd1' });
    for (const code of ['policy', 'worktree-changed', 'no-delivery', 'other'] as const) {
      const n = buildMergeNotice(code, 'y', at, null);
      expect(n).toMatchObject({ state: 'stopped', code, deliveryAt: null });
      expect(n.title.length).toBeGreaterThan(10);
      expect(n.actions.length).toBeGreaterThan(0);
    }
    expect(buildMergeNotice('no-delivery', '', at, null).actions).toEqual(['redeliver']);
  });

  it('as ações saem copiadas: mexer num aviso não muda a tabela', () => {
    const a = buildMergeNotice('other', '', 't', null);
    a.actions.push('redeliver');
    expect(buildMergeNotice('other', '', 't', null).actions).toEqual(['merge-by-card']);
  });
});

describe('stopNoticeCode', () => {
  it('o código da parada vira o motivo do aviso; sem código, "sem commit de entrega" ou "outro"', () => {
    expect(stopNoticeCode('policy', false)).toBe('policy');
    expect(stopNoticeCode('worktree', false)).toBe('worktree-changed');
    expect(stopNoticeCode('no-tests', false)).toBe('no-tests');
    expect(stopNoticeCode(undefined, true)).toBe('no-delivery');
    expect(stopNoticeCode(undefined, false)).toBe('other');
  });
});

describe('mergeNoticeOf', () => {
  const notice = buildMergeNotice('no-tests', 'x', 't', 'd1');
  const card = (over: Partial<Pick<Task, 'status' | 'delivery'>>) => ({ status: 'review' as Task['status'], delivery: { at: 'd1' } as Task['delivery'], mergeNotice: notice, ...over });

  it('só vale em "revisão" e para a entrega a que pertence', () => {
    expect(mergeNoticeOf(card({}))).toBe(notice);
    expect(mergeNoticeOf(card({ status: 'doing' }))).toBeNull();
    expect(mergeNoticeOf(card({ delivery: { at: 'd2' } as Task['delivery'] }))).toBeNull();
    expect(mergeNoticeOf({ status: 'review', delivery: undefined, mergeNotice: undefined })).toBeNull();
  });
});
