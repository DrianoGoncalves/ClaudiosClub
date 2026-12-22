import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Item } from '../client/src/chat/ChatView';
import { MsgTime } from '../client/src/chat/MsgTime';
import type { ChatItem } from '../shared/model';

const renderItem = (item: ChatItem) =>
  renderToStaticMarkup(createElement(Item, { item, fallback: null, onAnswer: async () => {}, executeAs: 'manual', onChangesRequested: () => {}, denialAction: null }));
const at = '2026-11-10T12:30:00Z';

describe('nome de quem enviou no balão de outro funcionário', () => {
  it('mostra o nome antes do horário, com a dica de quem enviou', () => {
    const html = renderItem({ kind: 'user', id: 'u1', text: 'Revise o PR 12', at, fromStaff: true, fromStaffName: 'Tupac' });
    expect(html).toContain('msg-staff');
    expect(html).toMatch(/<span class="msg-sender" title="Enviada por Tupac">Tupac<\/span> · <time/);
  });
  it('escapa o nome (vem de ficha, não é HTML)', () => {
    const html = renderItem({ kind: 'user', id: 'u1', text: 'oi', at, fromStaff: true, fromStaffName: '<b>x</b>' });
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
  it('balão de outro funcionário sem nome (origem não verificada): só o horário', () => {
    const html = renderItem({ kind: 'user', id: 'u1', text: 'oi', at, fromStaff: true });
    expect(html).toContain('msg-staff');
    expect(html).not.toContain('msg-sender');
  });
  it('balão do usuário e do funcionário da conversa seguem só com o horário', () => {
    const user = renderItem({ kind: 'user', id: 'u2', text: 'oi', at });
    const staff = renderItem({ kind: 'assistant', id: 'a1', text: 'pronto', at });
    for (const html of [user, staff]) {
      expect(html).toContain('<time');
      expect(html).not.toContain('msg-sender');
    }
  });
  it('o nome do carimbo não vaza para o balão do usuário, mesmo se o item o trouxer', () => {
    const html = renderItem({ kind: 'user', id: 'u3', text: 'oi', at, fromStaffName: 'Tupac' });
    expect(html).not.toContain('msg-sender');
  });
});

describe('rodape da mensagem', () => {
  it('mostra o motor e o modelo depois do horario', () => {
    const html = renderToStaticMarkup(createElement(MsgTime, { at, fallback: { engine: 'codex', model: 'gpt-test' } }));
    expect(html).toMatch(/<time.*<\/time>.*secundário: Codex \(GPT\)/);
    expect(html).toContain('title="Modelo: gpt-test"');
  });
  it('mantem horario sem aviso para mensagens sem fallback e exibe aviso sem horario', () => {
    expect(renderToStaticMarkup(createElement(MsgTime, { at }))).not.toContain('secundário');
    const html = renderToStaticMarkup(createElement(MsgTime, { at: null, fallback: { engine: 'claude', model: 'sonnet' } }));
    expect(html).toContain('secundário: Claude');
    expect(html).not.toContain('<time');
  });
});
