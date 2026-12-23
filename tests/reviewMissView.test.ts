import { describe, expect, it } from 'vitest';
import type { InboxItem, Task } from '../shared/model';
import { stuckInboxItem } from '../server/inboxItems';
import { stuckState } from '../server/tasks';
import { stuckText } from '../client/src/inbox/taskAlerts';
import type { Tr } from '../client/src/inbox/secretText';
import staffMessages from '../client/src/i18n/staff';

// t-d0bc17: o item da caixa do "revisor não achou o código" (`Task.reviewMiss`, SEM ENTREGA) diz que a falha é do Club, e não "o revisor não começou".

const AT = '2026-12-22T12:00:00.000Z';
const NOW = Date.parse(AT) + 60_000;
const task = (extra: Partial<Task> = {}): Task =>
  ({ id: 't-1', title: 'Tela', status: 'review', blockedBy: [], history: [], createdAt: AT, updatedAt: AT, delivery: { at: AT }, ...extra }) as unknown as Task;
const miss = (over: Partial<NonNullable<Task['reviewMiss']>> = {}): NonNullable<Task['reviewMiss']> => ({ deliveryAt: AT, times: 2, at: AT, said: 'o commit não existe', refOk: false, ...over });
const place = { projectId: 'p', projectName: 'P', sessionId: 's', staffId: 'ana-1', name: 'Ana' };
const itemOf = (t: Task): InboxItem => {
  const state = stuckState(t, NOW)!;
  return stuckInboxItem({ task: t, state: state as never }, place as never);
};
const tr = (locale: 'pt-BR' | 'en' | 'es'): Tr => (key, vars) => {
  const text = (staffMessages[locale] as Record<string, string>)[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (vars && name in vars ? String(vars[name]) : m));
};

describe('item da caixa: revisor que não achou o código', () => {
  it('2ª vez (parada do dono): `stuck.reviewMiss` e a frase de falha do Club, nos 3 idiomas', () => {
    const item = itemOf(task({ reviewMiss: miss() }));
    expect(item.stuck).toMatchObject({ humanAction: 'review', reviewMiss: true });
    expect(stuckText(item, tr('pt-BR'))).toContain('falha do Claudio’s Club: o revisor não achou o código da entrega');
    expect(stuckText(item, tr('en'))).toContain('Claudio’s Club failure');
    expect(stuckText(item, tr('es'))).toContain('fallo de Claudio’s Club');
  });

  it('pedido repetido que não saiu em 30 min: também é o aviso de falha do Club', () => {
    const late = new Date(Date.parse(AT) - 31 * 60_000).toISOString();
    const item = itemOf(task({ reviewMiss: miss({ times: 1, at: late, retryPending: true }) }));
    expect(item.stuck).toMatchObject({ humanAction: 'review', reviewMiss: true });
  });

  it('revisão que não começou, com um SEM ENTREGA antigo de outra entrega: segue a frase de sempre', () => {
    const rr = { firstAt: '2026-12-22T10:00:00.000Z', expired: true, lastError: 'sem vaga' };
    const item = itemOf(task({ reviewRetry: rr as never, reviewMiss: miss({ deliveryAt: '2026-12-21T00:00:00.000Z', at: '2026-12-21T00:00:00.000Z' }) }));
    expect(item.stuck?.humanAction).toBe('review');
    expect(item.stuck?.reviewMiss).toBeUndefined();
    expect(stuckText(item, tr('pt-BR'))).toBe('“Tela” está sem revisão: o revisor não começou ou não deu o veredito');
  });
});
