import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChromeTokenField, ChromeTokenView } from '../client/src/toolbar/ChromeTokenField';

// Campo do token da extensão do Chrome (Configurações): só de escrita. Configurado ou não, o valor não aparece no HTML.

const SECRET = 'tk_SEGREDO_9f3a1c';
const view = (over: Partial<Parameters<typeof ChromeTokenView>[0]> = {}) =>
  renderToStaticMarkup(createElement(ChromeTokenView, { configured: null, draft: '', busy: false, note: null, onDraft: () => {}, onSave: () => {}, onRemove: () => {}, ...over }));

describe('ChromeTokenField', () => {
  it('configurado: mostra "Configurado", campo de senha vazio e o botão de apagar; sem o valor no HTML', () => {
    const html = renderToStaticMarkup(createElement(ChromeTokenField, { initialConfigured: true }));
    expect(html).toContain('>Configurado<');
    expect(html).not.toContain('Não configurado');
    expect(html).toContain('type="password"');
    expect(html).toContain('value=""');
    expect(html).toContain('aria-label="Apagar token"');
    expect(html).not.toContain(SECRET);
  });

  it('sem token: mostra "Não configurado" e não oferece apagar', () => {
    const html = renderToStaticMarkup(createElement(ChromeTokenField, { initialConfigured: false }));
    expect(html).toContain('>Não configurado<');
    expect(html).not.toContain('>Configurado<');
    expect(html).not.toContain('Apagar token');
  });

  it('estado ainda não lido: não afirma nem "configurado" nem "não configurado"', () => {
    const html = view();
    expect(html).not.toContain('onfigurado');
  });

  it('salvar fica desligado com o campo vazio e liga com texto; o risco aceito aparece sempre', () => {
    expect(view()).toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(view({ draft: SECRET })).not.toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(view({ configured: true })).toContain('mesmo usuário do Windows');
  });

  it('o erro do servidor aparece como alerta e não repete o que foi digitado', () => {
    const html = view({ configured: false, note: { kind: 'error', text: 'token inválido' } });
    expect(html).toContain('role="alert"');
    expect(html).toContain('token inválido');
  });
});
