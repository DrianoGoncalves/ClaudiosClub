import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../client/src/api';
import staffMsgs from '../client/src/i18n/staff';
import { capContinueOf, isMinutesCap } from '../client/src/inbox/capContinue';
import { InboxMenu } from '../client/src/inbox/InboxMenu';
import { capText } from '../server/chat/turnCap';
import { TURN_CONTINUE_MAX, type InboxItem, type Task } from '../shared/model';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// "Continuar" no aviso do teto de minutos do turno: aparece só nesse aviso, com a tarefa em Aguardar; desligado, com o motivo, quando as continuações acabaram.

const AT = '2026-12-17T10:00:00Z';
const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: 'cap:sess-1',
  kind: 'error',
  projectId: 'p-1',
  projectName: 'MyCo',
  sessionId: 'sess-1',
  staffId: 'beto',
  name: 'Beto',
  summary: capText({ kind: 'minutes', limit: 180 }),
  at: AT,
  ...over,
});
const task = (over: Partial<Task> = {}): Task => ({ id: 't-aaaaaa', sessionId: 'sess-1', status: 'waiting', ...over }) as Task;
const menu = (items: InboxItem[], tasks: Task[] = [task()]) =>
  renderToStaticMarkup(
    createElement(InboxMenu, {
      inbox: { items, notify: false, canNotify: false, setNotify: async () => {}, dismiss: async () => {}, refresh: async () => {} },
      titleOf: new Map(),
      onOpen: () => {},
      initialOpen: true,
      initialTasks: new Map([['p-1', tasks]]),
    }),
  );

describe('aviso do teto de minutos', () => {
  it('só o aviso de minutos pendente vale (a frase é a do servidor)', () => {
    expect(isMinutesCap(item())).toBe(true);
    expect(isMinutesCap(item({ summary: capText({ kind: 'tools', limit: 200 }) }))).toBe(false);
    expect(isMinutesCap(item({ summary: capText({ kind: 'engine', why: 'error', engine: 'claude', error: 'x' }) }))).toBe(false);
    expect(isMinutesCap(item({ id: 'error:sess-1' }))).toBe(false);
    expect(isMinutesCap(item({ resolvedAt: AT }))).toBe(false);
  });

  it('com `cap` do servidor, o tipo vem do campo e a frase não conta', () => {
    expect(isMinutesCap(item({ summary: 'texto que mudou', cap: { kind: 'minutes', taskId: 't-aaaaaa' } }))).toBe(true);
    expect(isMinutesCap(item({ cap: { kind: 'tools' } }))).toBe(false);
    expect(isMinutesCap(item({ cap: { kind: 'minutes' }, resolvedAt: AT }))).toBe(false);
    expect(isMinutesCap(item({ cap: { kind: 'minutes' }, id: 'error:sess-1' }))).toBe(false);
  });

  it('com `cap.taskId`, a tarefa vem pelo id (mesmo com a conversa trocada)', () => {
    const cap = { kind: 'minutes', taskId: 't-bbbbbb' } as const;
    expect(capContinueOf(item({ cap }), [task(), task({ id: 't-bbbbbb', sessionId: 'outra' })])?.taskId).toBe('t-bbbbbb');
    expect(capContinueOf(item({ cap }), [task()])).toBeNull();
  });

  it('acha a tarefa pela conversa e conta o que sobra; fora de Aguardar ou sem a tarefa, nada', () => {
    expect(capContinueOf(item(), [task()])).toEqual({ taskId: 't-aaaaaa', left: TURN_CONTINUE_MAX });
    expect(capContinueOf(item(), [task({ capContinues: 1 })])).toEqual({ taskId: 't-aaaaaa', left: 1 });
    expect(capContinueOf(item(), [task({ capContinues: TURN_CONTINUE_MAX })])?.left).toBe(0);
    expect(capContinueOf(item(), [task({ status: 'todo' })])).toBeNull();
    expect(capContinueOf(item(), [task({ sessionId: 'outra' })])).toBeNull();
    expect(capContinueOf(item(), undefined)).toBeNull();
  });
});

describe('InboxMenu: botão Continuar', () => {
  it('no aviso de minutos, botão de ícone com o texto no title, ligado', () => {
    const out = menu([item()]);
    expect(out).toContain('inbox-cap-continue');
    expect(out).toContain('aria-label="Continuar"');
    expect(out).toContain(`restam ${TURN_CONTINUE_MAX} de ${TURN_CONTINUE_MAX} continuações`);
    expect(out).not.toMatch(/inbox-cap-continue[^>]*disabled=""/);
    expect(out).not.toContain('inbox-cap-spent');
    // O Ignorar (×) segue ao lado.
    expect(out).toContain('inbox-x');
  });

  it('teto de continuações atingido: desligado, com o motivo no title e na linha', () => {
    const out = menu([item()], [task({ capContinues: TURN_CONTINUE_MAX })]);
    expect(out).toMatch(/disabled=""[^>]*inbox-cap-continue|inbox-cap-continue[^>]*disabled=""/);
    expect(out).toContain('inbox-cap-spent');
    expect(out).toContain(`As ${TURN_CONTINUE_MAX} continuações por este botão já foram usadas`);
    expect(out).toContain('inbox-x');
  });

  it('sem botão no teto de ferramentas, com a tarefa fora de Aguardar ou sem a tarefa lida', () => {
    expect(menu([item({ summary: capText({ kind: 'tools', limit: 200 }) })])).not.toContain('inbox-cap-continue');
    expect(menu([item()], [task({ status: 'doing' })])).not.toContain('inbox-cap-continue');
    expect(menu([item()], [])).not.toContain('inbox-cap-continue');
  });
});

describe('rota e textos', () => {
  it('chama POST /continue da tarefa, sem corpo', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 't-aaaaaa' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    // O `api` avisa a tela do pareamento por `window`, que o ambiente node não tem.
    vi.stubGlobal('window', { dispatchEvent: () => true });
    await api.continueCapped('p-1', 't-aaaaaa');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/projects/p-1/tasks/t-aaaaaa/continue');
    expect(init.method).toBe('POST');
  });

  it('pt-BR, en e es têm as mesmas chaves novas, com os mesmos {parâmetros}', () => {
    const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    const msgs = staffMsgs as unknown as Record<string, Record<string, string>>;
    const keys = Object.keys(msgs['pt-BR']!).filter((k) => k.startsWith('inbox.cap.'));
    expect(keys).toHaveLength(3);
    for (const locale of ['en', 'es']) for (const k of keys) expect(vars(msgs[locale]![k]!), `${locale} ${k}`).toEqual(vars(msgs['pt-BR']![k]!));
  });
});
