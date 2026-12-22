import { createElement, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatItem, DenialInfo, InboxItem } from '../shared/model';
import { DenialNoticeView, type DenialAction } from '../client/src/chat/DenialNotice';
import { denialIgnoreTarget } from '../client/src/chat/denialHint';
import { dismissCall } from '../client/src/inbox/useInbox';

// "Ignorar" no aviso de ação barrada da conversa: o mesmo × do item da caixa (`kind: 'denied'`), com ou sem atalho.

type Notice = Extract<ChatItem, { kind: 'notice' }>;

const notice = (id = 'n1', denial?: DenialInfo): Notice => ({ kind: 'notice', id, text: 'Bash foi barrado', tone: 'warn', at: null, ...(denial && { denial }) });
const user = (id: string): ChatItem => ({ kind: 'user', id, text: 'oi', at: null });
const inboxItem = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: 'denied:s1:turn1',
  kind: 'denied',
  projectId: 'p1',
  projectName: 'Loja',
  sessionId: 's1',
  staffId: 'jinx',
  name: 'Jinx',
  summary: 'resumo do servidor',
  at: '2026-11-18T10:00:00.000Z',
  ...over,
});
const action: DenialAction = { label: 'Pedir para tentar de novo', run: () => {} };

/** Os `button` da árvore de elementos (sem montar no DOM: o vitest roda em node). */
function buttons(node: unknown, out: ReactElement<{ onClick?: () => void; disabled?: boolean; title?: string }>[] = []) {
  if (Array.isArray(node)) node.forEach((n) => buttons(n, out));
  else if (isValidElement(node)) {
    const el = node as ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean; title?: string }>;
    if (el.type === 'button') out.push(el);
    buttons(el.props.children, out);
  }
  return out;
}

describe('aviso de ação barrada na conversa: botão Ignorar', () => {
  it('com atalho: o Ignorar aparece ao lado do botão da dica', () => {
    const html = renderToStaticMarkup(createElement(DenialNoticeView, { item: notice(), action, onIgnore: () => {} }));
    expect(html).toContain('Pedir para tentar de novo');
    expect(html).toContain('>Ignorar<');
    expect(html).toContain('title="Ignorar: o aviso some');
  });

  it('sem atalho: o Ignorar aparece sozinho, com a mesma frase', () => {
    const html = renderToStaticMarkup(createElement(DenialNoticeView, { item: notice(), action: null, onIgnore: () => {} }));
    expect(html).toContain('Bash foi barrado');
    expect(html).toContain('>Ignorar<');
    expect(html).toContain('has-action');
  });

  it('sem `onIgnore` (caixa sem o aviso): sem Ignorar, e sem atalho o aviso segue só com o texto', () => {
    expect(renderToStaticMarkup(createElement(DenialNoticeView, { item: notice(), action, onIgnore: undefined }))).not.toContain('Ignorar');
    const plain = renderToStaticMarkup(createElement(DenialNoticeView, { item: notice(), action: null }));
    expect(plain).not.toContain('<button');
    expect(plain).not.toContain('has-action');
  });

  it('o botão chama o `onIgnore` e fica travado enquanto o servidor responde', () => {
    let clicked = 0;
    const [ignore] = buttons(DenialNoticeView({ item: notice(), action: null, onIgnore: () => void clicked++ }));
    ignore!.props.onClick!();
    expect(clicked).toBe(1);
    expect(ignore!.props.disabled).toBe(false);
    const [busy] = buttons(DenialNoticeView({ item: notice(), action: null, busy: true, onIgnore: () => {} }));
    expect(busy!.props.disabled).toBe(true);
  });
});

describe('onde o Ignorar fica', () => {
  const withDenial = notice('a', { layer: 'classifier', hint: 'autonomy' });

  it('no último aviso de negação da conversa (os antigos não ganham botão)', () => {
    const items = [notice('velho', { layer: 'club', hint: 'servers' }), user('u1'), withDenial, notice('sem-dica', { layer: 'safety', hint: null })];
    expect(denialIgnoreTarget(items, [inboxItem()], 's1')).toEqual({ item: inboxItem(), noticeId: 'sem-dica' });
  });

  it('sem aviso de negação na conversa, devolve o item sem aviso (vira balão com a frase da caixa)', () => {
    expect(denialIgnoreTarget([user('u1'), notice('wake')], [inboxItem()], 's1')).toEqual({ item: inboxItem(), noticeId: null });
  });

  it('sem item da caixa para esta conversa (dispensado, outra conversa, sem caixa), não há Ignorar', () => {
    expect(denialIgnoreTarget([withDenial], [], 's1')).toBeNull();
    expect(denialIgnoreTarget([withDenial], [inboxItem({ sessionId: 's2' })], 's1')).toBeNull();
    expect(denialIgnoreTarget([withDenial], [inboxItem({ kind: 'error', id: 'error:s1' })], 's1')).toBeNull();
    expect(denialIgnoreTarget([withDenial], undefined, 's1')).toBeNull();
    expect(denialIgnoreTarget([withDenial], [inboxItem()], null)).toBeNull();
  });
});

describe('Ignorar chama a mesma dispensa do × da caixa', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Roda `job` com o `fetch` trocado e devolve as chamadas (método, rota, corpo). */
  async function calls(job: () => Promise<unknown>) {
    const seen: { method?: string; url: string; body?: string }[] = [];
    vi.stubGlobal('window', { dispatchEvent: () => true }); // o `post` avisa o pareamento pela janela
    vi.stubGlobal('fetch', async (url: string, init?: { method?: string; body?: string }) => {
      seen.push({ url, method: init?.method, body: init?.body });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    await job();
    return seen;
  }

  it('o clique no balão e o × do item fazem o mesmo POST /api/denied/dismiss com o id inteiro', async () => {
    const target = denialIgnoreTarget([notice('a', { layer: 'classifier', hint: 'autonomy' })], [inboxItem()], 's1')!;
    const [ignore] = buttons(DenialNoticeView({ item: notice(), action: null, onIgnore: () => void dismissCall(target.item) }));
    // O × da caixa chama `dismissCall(item)` (useInbox.dismiss); o Ignorar do chat entra por `onDismissAlert` = `inbox.dismiss` = o mesmo.
    const chat = await calls(async () => {
      ignore!.props.onClick!();
      await new Promise((r) => setTimeout(r, 0));
    });
    const box = await calls(() => dismissCall(inboxItem()));
    expect(box).toHaveLength(1);
    expect(box[0]).toMatchObject({ method: 'POST', url: '/api/denied/dismiss', body: JSON.stringify({ id: 'denied:s1:turn1' }) });
    expect(chat).toEqual(box);
  });
});
