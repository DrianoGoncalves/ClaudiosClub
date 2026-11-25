import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TaskOpenedNotice, taskOfSession } from '../client/src/chat/TaskOpenedNotice';
import type { Task } from '../shared/model';

const task = (id: string, over: Partial<Task> = {}): Task => ({ id, title: `Título de ${id}`, status: 'doing', staffId: 'ana', sessionId: null, createdAt: '2026-11-20T09:00:00Z', ...over }) as Task;
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

describe('a tarefa a que a conversa pertence', () => {
  const work = task('t-aaaaaa', { sessionId: 's-work', sessions: [{ id: 's-work', role: 'work', staffId: 'ana', engine: 'claude', at: '2026-11-20T09:01:00Z' }, { id: 's-rev', role: 'review', staffId: 'dave', engine: 'claude', at: '2026-11-20T10:00:00Z' }] });

  it('acha pela lista de conversas da tarefa: trabalho, revisão e dúvida', () => {
    const q = task('t-bbbbbb', { sessions: [{ id: 's-q', role: 'question', staffId: 'ana', engine: 'claude', at: '2026-11-20T11:00:00Z' }] });
    expect(taskOfSession([work, q], 's-work')?.id).toBe('t-aaaaaa');
    expect(taskOfSession([work, q], 's-rev')?.id).toBe('t-aaaaaa');
    expect(taskOfSession([work, q], 's-q')?.id).toBe('t-bbbbbb');
  });

  it('tarefa antiga só com sessionId também conta', () => {
    expect(taskOfSession([task('t-old000', { sessionId: 's-old' })], 's-old')?.id).toBe('t-old000');
  });

  it('conversa que passou por duas tarefas fica com a que a pegou por último', () => {
    const first = task('t-first0', { sessions: [{ id: 's-x', role: 'work', staffId: 'ana', engine: 'claude', at: '2026-11-20T09:00:00Z' }] });
    const second = task('t-second', { sessions: [{ id: 's-x', role: 'work', staffId: 'ana', engine: 'codex', at: '2026-11-21T09:00:00Z' }] });
    expect(taskOfSession([second, first], 's-x')?.id).toBe('t-second');
    expect(taskOfSession([first, second], 's-x')?.id).toBe('t-second');
  });

  it('conversa sem tarefa, sem id ou com a lista ainda não lida: null', () => {
    expect(taskOfSession([work], 's-livre')).toBeNull();
    expect(taskOfSession([work], null)).toBeNull();
    expect(taskOfSession([work], undefined)).toBeNull();
    expect(taskOfSession(undefined, 's-work')).toBeNull();
    expect(taskOfSession([], 's-work')).toBeNull();
  });
});

describe('o balão "Aberta pela tarefa"', () => {
  it('mostra o id (botão que abre o card) e o título', () => {
    const out = html(createElement(TaskOpenedNotice, { task: { id: 't-09add7', title: 'Balão automático' }, onOpen: () => {} }));
    expect(out).toContain('Aberta pela tarefa');
    expect(out).toContain('msg-system');
    expect(out).toMatch(/<button[^>]*class="link task-id"[^>]*>t-09add7<\/button>/);
    expect(out).toContain('Balão automático');
  });

  it('sem onOpen o id é só texto', () => {
    const out = html(createElement(TaskOpenedNotice, { task: { id: 't-09add7', title: 'x' } }));
    expect(out).not.toContain('<button');
    expect(out).toContain('t-09add7');
  });

  it('título de outra pessoa é texto puro (sem HTML)', () => {
    const out = html(createElement(TaskOpenedNotice, { task: { id: 't-1', title: '<img src=x onerror=alert(1)>' } }));
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img');
  });

  it('conversa sem tarefa não renderiza balão: o ChatView só o monta com a tarefa achada', () => {
    const none = taskOfSession([task('t-aaaaaa', { sessionId: 's-1' })], 's-livre');
    expect(none ? html(createElement(TaskOpenedNotice, { task: none })) : '').toBe('');
  });
});
