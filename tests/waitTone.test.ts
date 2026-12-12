import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TASK_STATUSES, type TaskQuestion } from '../shared/model';
import { ResourceWaitBadge } from '../client/src/tasks/ResourceWait';
import { DepWaitBadge } from '../client/src/tasks/DepWait';
import { DoubtBadge } from '../client/src/tasks/TaskDoubt';
import { waitClass, waitWarm } from '../client/src/tasks/waitTone';

// O laranja de espera é só da coluna A fazer: nas outras colunas (Aguardar, Fazendo, Revisão…) os selos ficam neutros.

const blocker = { id: 't-1', title: 'Base', status: 'doing' as const };
const labels = Object.fromEntries(TASK_STATUSES.map((s) => [s, s])) as Record<(typeof TASK_STATUSES)[number], string>;
const wait = { reason: 'RAM disponível 1,2 GB', since: '2026-11-16T10:00:00.000Z' };
const question = { id: 'q1', status: 'open' } as TaskQuestion;
const nameOf = () => 'Gestor';

describe('waitWarm', () => {
  it('só A fazer é laranja', () => {
    expect(TASK_STATUSES.filter(waitWarm)).toEqual(['todo']);
  });
  it('waitClass só põe a classe quando é laranja', () => {
    expect(waitClass(true)).toBe(' tone-wait');
    expect(waitClass(false)).toBe('');
    expect(waitClass(undefined)).toBe('');
  });
});

describe('selos de espera do cartão', () => {
  it.each([
    ['Depende de …', (warm: boolean) => createElement(DepWaitBadge, { rows: [blocker], now: 0, labels, warm })],
    ['Aguardando recursos', (warm: boolean) => createElement(ResourceWaitBadge, { wait, now: Date.parse(wait.since), warm })],
    ['Dúvida com o gestor', (warm: boolean) => createElement(DoubtBadge, { question, requestedBy: 'g', nameOf, warm })],
  ])('%s: laranja com warm, neutro sem', (_nome, render) => {
    expect(renderToStaticMarkup(render(true))).toContain('tone-wait');
    expect(renderToStaticMarkup(render(false))).not.toContain('tone-wait');
  });

  it('sem a prop warm o selo fica neutro', () => {
    expect(renderToStaticMarkup(createElement(DepWaitBadge, { rows: [blocker], now: 0, labels }))).not.toContain('tone-wait');
  });

  it('dúvida que está com você segue amarela, em qualquer coluna', () => {
    const mine = { id: 'q1', status: 'escalated' } as TaskQuestion;
    for (const warm of [true, false]) {
      const html = renderToStaticMarkup(createElement(DoubtBadge, { question: mine, requestedBy: 'g', nameOf, warm }));
      expect(html).toContain('tone-action');
      expect(html).not.toContain('tone-wait');
    }
  });
});
