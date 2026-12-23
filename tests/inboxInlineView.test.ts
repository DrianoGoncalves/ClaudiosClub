import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import staffMsgs from '../client/src/i18n/staff';
import { doubtOf, permissionRequestOf } from '../client/src/inbox/inlineAction';
import { InboxMenu } from '../client/src/inbox/InboxMenu';
import { PermissionDecide } from '../client/src/inbox/PermissionDecide';
import { permissionInboxItem } from '../server/inboxItems';
import type { WithAsk } from '../shared/inboxAsk';
import type { ChatItem, InboxItem } from '../shared/model';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Dúvida de tarefa e permissão decididas na caixa: a dúvida pela rota `answer` da tarefa, a permissão pela rota do cartão da conversa.

const AT = '2026-12-05T10:00:00Z';
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);
const noop = () => {};
const base = { projectId: 'p-1', projectName: 'MyCo', sessionId: 'sess-w', staffId: 'beto', name: 'Beto', at: AT };

const doubt = (over: Partial<NonNullable<InboxItem['question']>> = {}): InboxItem => ({
  ...base,
  id: 'doubt:t-aaaaaa:q-1',
  kind: 'question',
  summary: '“Tela nova” tem uma dúvida esperando você',
  question: { taskId: 't-aaaaaa', taskTitle: 'Tela nova', questionId: 'q-1', source: 'text', text: 'Qual banco uso?\n<img src=x onerror=alert(1)>', escalatedAt: AT, ...over },
});
const perm = (over: Partial<InboxItem> & WithAsk = {}): InboxItem & WithAsk => ({ ...base, id: 'perm:p:r1', kind: 'permission', summary: 'Bash npm test', itemId: 'p:r1', ...over });
const menu = (items: InboxItem[]) =>
  html(createElement(InboxMenu, { inbox: { items, notify: false, canNotify: false, setNotify: async () => {}, dismiss: async () => {}, refresh: async () => {} }, titleOf: new Map(), onOpen: noop, initialOpen: true }));

describe('item de dúvida de tarefa', () => {
  it('mostra o texto da dúvida (puro) e o campo de resposta, só com ícone: o texto vai no title', () => {
    const out = menu([doubt()]);
    expect(out).toContain('inbox-doubt-text');
    expect(out).toContain('Qual banco uso?');
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(out).not.toContain('<img');
    expect(out).toContain('<textarea');
    expect(out).toContain('aria-label="Responder"');
    expect(out).toContain('title="Responder"');
    expect(out).not.toContain('>Responder<');
    // O "Responder" que só abre o card sai: a resposta é aqui.
    expect(out).not.toContain('inbox-act');
  });

  it('dúvida por opções: as opções viram escolha e o botão espera uma marcada', () => {
    const out = menu([doubt({ source: 'ask', text: undefined, questions: [{ question: 'Qual banco?', options: ['Postgres', 'SQLite'] }] })]);
    expect(out).toContain('Qual banco?');
    expect(out).toContain('aria-pressed="false"');
    expect(out).toContain('Postgres');
    expect(out).not.toContain('inbox-doubt-text');
    expect(out).toMatch(/aria-label="Responder"[^>]*disabled=""|disabled=""[^>]*aria-label="Responder"/);
  });

  it('por opções sem nenhuma pergunta não dá para responder aqui: sem campo, e o link que abre o card fica', () => {
    const item = doubt({ source: 'ask', text: undefined, questions: [] });
    expect(doubtOf(item)).toBeNull();
    const out = menu([item]);
    expect(out).not.toContain('inbox-doubt');
    expect(out).toContain('>Responder<');
  });

  it('o corpo vira a `TaskQuestion` que o painel da tarefa usa, "com você"', () => {
    expect(doubtOf(doubt())).toMatchObject({ id: 'q-1', source: 'text', status: 'escalated', text: expect.stringContaining('Qual banco') });
    expect(doubtOf(perm())).toBeNull();
  });

  it('a resposta sai pela rota `answer` da tarefa', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true, task: null }), { status: 200 })));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const { api } = await import('../client/src/api');
    await api.answerTaskQuestion('p-1', 't-aaaaaa', { questionId: 'q-1', text: 'Postgres' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/projects/p-1/tasks/t-aaaaaa/answer');
    expect(JSON.parse(init.body as string)).toEqual({ questionId: 'q-1', text: 'Postgres' });
  });
});

describe('item de permissão', () => {
  it('mostra o que foi pedido e os botões Aprovar e Negar, só ícones (texto no title e no aria-label)', () => {
    const out = menu([perm()]);
    expect(out).toContain('Bash npm test');
    expect(out).toContain('aria-label="Aprovar"');
    expect(out).toContain('aria-label="Negar"');
    expect(out).toContain('title="Aprovar o pedido');
    expect(out).toContain('title="Negar o pedido');
    expect(out).not.toContain('>Aprovar<');
    expect(out).not.toContain('>Negar<');
    expect(out).not.toContain('role="alert"');
  });

  it('o id da rota é o do cartão sem o `p:`', () => {
    expect(permissionRequestOf(perm())).toBe('r1');
    expect(permissionRequestOf(perm({ itemId: undefined }))).toBeNull();
    expect(permissionRequestOf(perm({ itemId: 'a:m1' }))).toBeNull();
  });

  it('pergunta com opções e plano não se decidem aqui (sem as respostas, aprovar vale "não respondeu")', () => {
    const asking = perm({ ask: true });
    expect(permissionRequestOf(asking)).toBeNull();
    expect(menu([asking])).not.toContain('aria-label="Aprovar"');
    expect(permissionRequestOf({ ...perm(), kind: 'plan' })).toBeNull();
  });

  it('o servidor marca `ask` na pergunta e não na permissão comum', () => {
    const card = (over: Partial<Extract<ChatItem, { kind: 'permission' }>>): Extract<ChatItem, { kind: 'permission' }> => ({
      kind: 'permission', id: 'p:r1', tool: 'Bash', summary: 'npm test', description: null, input: '{}', status: 'pending', at: AT, ...over,
    });
    const place = { projectId: 'p-1', projectName: 'MyCo', sessionId: 'sess-w', staffId: 'beto', name: 'Beto' };
    expect(permissionInboxItem(card({}), place)).not.toHaveProperty('ask');
    expect(permissionInboxItem(card({ tool: 'AskUserQuestion', summary: 'Qual banco?' }), place)).toHaveProperty('ask', true);
    expect(permissionInboxItem(card({ id: 'p:r2', tool: 'ExitPlanMode', plan: '# Plano' }), place)).not.toHaveProperty('ask');
  });

  it('decisão em andamento: os botões ficam parados; o erro aparece como alerta, no item', () => {
    const out = html(createElement(PermissionDecide, { onDecide: noop, busy: true, error: 'sem permissão para responder' }));
    expect(out.match(/disabled=""/g)).toHaveLength(2);
    expect(out).toContain('role="alert"');
    expect(out).toContain('sem permissão para responder');
  });

  it('a resposta sai pela rota de permissão da conversa, com `allow`', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const { api } = await import('../client/src/api');
    await api.chatPermission('sess-w', 'r1', false);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/chat/sess-w/permission');
    expect(JSON.parse(init.body as string)).toEqual({ requestId: 'r1', allow: false });
  });
});

describe('textos nos 3 idiomas', () => {
  it('en e es têm as dicas de aprovar e negar', () => {
    const pt = staffMsgs['pt-BR'] as Record<string, string>;
    for (const key of ['inbox.perm.approveHint', 'inbox.perm.denyHint']) {
      expect(pt[key]).toBeTruthy();
      for (const locale of ['en', 'es'] as const) expect((staffMsgs[locale] as Record<string, string>)[key], `${locale} ${key}`).toBeTruthy();
    }
  });
});
