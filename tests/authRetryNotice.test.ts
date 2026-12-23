import { createElement, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SecretNotice, SecretNoticeView } from '../client/src/chat/SecretNotice';
import { isAuthErrorNotice } from '../client/src/chat/secretAlerts';
import { t } from '../client/src/i18n';
import { capText } from '../server/chat/turnCap';
import type { InboxItem } from '../shared/model';

const AUTH = capText({ kind: 'engine', why: 'auth', engine: 'claude', error: 'Failed to authenticate: OAuth session expired and could not be refreshed' });

const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: 'cap:s1',
  kind: 'error',
  projectId: 'p1',
  projectName: 'Projeto',
  sessionId: 's1',
  staffId: 'f1',
  name: 'Ana',
  summary: AUTH,
  at: '2026-12-02T10:00:00.000Z',
  ...over,
});

const buttons = (node: unknown, out: ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean }>[] = []) => {
  if (Array.isArray(node)) node.forEach((n) => buttons(n, out));
  else if (isValidElement(node)) {
    const el = node as ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean }>;
    if (el.type === 'button') out.push(el);
    buttons(el.props.children, out);
  }
  return out;
};

describe('"Tentar novamente" no aviso de erro de autenticação', () => {
  it('reconhece o aviso de login pela frase que o servidor escreve (Claude e Codex), e só ele', () => {
    expect(isAuthErrorNotice(item())).toBe(true);
    expect(isAuthErrorNotice(item({ summary: capText({ kind: 'engine', why: 'auth', engine: 'codex', error: 'not logged in' }) }))).toBe(true);
    expect(isAuthErrorNotice(item({ summary: capText({ kind: 'engine', why: 'error', engine: 'claude', error: 'boom' }) }))).toBe(false);
    expect(isAuthErrorNotice(item({ summary: capText({ kind: 'tools', limit: 40 }) }))).toBe(false);
    expect(isAuthErrorNotice(item({ id: 'error:s1' }))).toBe(false);
    expect(isAuthErrorNotice(item({ kind: 'secret' }))).toBe(false);
  });

  it('o campo `why` vale antes da frase: `auth` ganha o botão mesmo com outro texto; `error` não ganha mesmo com a frase de login', () => {
    expect(isAuthErrorNotice(item({ why: 'auth', summary: 'Sessão do motor recusada, entre de novo' }))).toBe(true);
    expect(isAuthErrorNotice(item({ why: 'error', summary: AUTH }))).toBe(false);
    expect(isAuthErrorNotice(item({ why: 'auth', id: 'error:s1' }))).toBe(false);
  });

  it('o balão traz os dois botões, Tentar novamente ao lado de Ignorar', () => {
    const html = renderToStaticMarkup(createElement(SecretNotice, { item: item(), onIgnore: async () => {}, onRetry: async () => true }));
    expect(html).toContain('>Tentar novamente<');
    expect(html).toContain('>Ignorar<');
    expect(html.indexOf('>Tentar novamente<')).toBeLessThan(html.indexOf('>Ignorar<'));
    expect(html).toContain('title="Depois de entrar de novo');
  });

  it('erro que não é de login não ganha o botão, e sem `onRetry` ele também não aparece', () => {
    const other = item({ id: 'error:s1', summary: 'não foi possível iniciar o claude: spawn ENOENT' });
    expect(renderToStaticMarkup(createElement(SecretNotice, { item: other, onIgnore: async () => {}, onRetry: async () => true }))).not.toContain('Tentar novamente');
    expect(renderToStaticMarkup(createElement(SecretNotice, { item: item(), onIgnore: async () => {} }))).not.toContain('Tentar novamente');
  });

  it('enquanto a mensagem vai, os dois botões ficam desligados (sem duplo envio)', () => {
    const idle = buttons(SecretNoticeView({ item: item(), busy: false, onIgnore: () => {}, onRetry: () => {} }));
    expect(idle.map((b) => b.props.disabled)).toEqual([false, false]);
    const sending = buttons(SecretNoticeView({ item: item(), busy: false, onIgnore: () => {}, onRetry: () => {}, retryBusy: true }));
    expect(sending.map((b) => b.props.disabled)).toEqual([true, true]);
  });

  it('o clique chama o `onRetry` do balão', () => {
    let retried = 0;
    const retry = buttons(SecretNoticeView({ item: item(), busy: false, onIgnore: () => {}, onRetry: () => void retried++ }))[0]!;
    expect(retry.props.children).toBe('Tentar novamente');
    retry.props.onClick!();
    expect(retried).toBe(1);
  });

  it('a mensagem de continuação é a pedida (pt-BR, o idioma de teste)', () => {
    expect(t('chat.authRetryText')).toBe('Continue de onde parou: o turno anterior não foi entregue por erro de login. Retome e responda o que ficou em aberto.');
    expect(t('chat.authRetry')).toBe('Tentar novamente');
  });
});
