import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Board, StaffProfile } from '../shared/model';
import { BrowserSitesField, parseBrowserSites } from '../client/src/staff/BrowserSitesField';
import { StaffForm } from '../client/src/staff/HireForm';

const board = {
  projects: [{ id: 'p1', name: 'Loja', path: '/loja', exists: true }],
  inventories: { p1: { agents: [], skills: [] } },
  user: { agents: [], skills: [] },
  staff: [],
} as unknown as Board;

const open = (extra: Partial<StaffProfile>) => {
  const profile = { id: 's1', projectId: 'p1', name: 'Jinx', role: 'Front-end', mission: 'm', autonomy: 'manual', skills: [], agents: [], servers: [], reportsTo: [], rules: [], knowledge: [], browser: true, ...extra } as unknown as StaffProfile;
  return renderToStaticMarkup(createElement(StaffForm, { board, projectId: 'p1', mode: { kind: 'edit', profile }, onClose: () => {}, onHired: () => {}, onSaved: () => {} }));
};

describe('campo Sites liberados', () => {
  it('aparece no Codex com navegador, com a lista da ficha', () => {
    const html = open({ engine: 'codex', browserSites: ['exemplo.com', '*.cdn.exemplo.com'] });
    expect(html).toContain('browser-sites');
    expect(html).toContain('exemplo.com\n*.cdn.exemplo.com');
    expect(html).not.toContain('browser-sites-error');
  });
  it('não aparece no Claude nem com o navegador desligado', () => {
    expect(open({})).not.toContain('browser-sites');
    expect(open({ engine: 'codex', browser: false })).not.toContain('browser-sites');
  });
  it('mostra o erro de domínio inválido', () => {
    const html = open({ engine: 'codex', browserSites: ['https://exemplo.com'] });
    expect(html).toContain('browser-sites-error');
    expect(html).toContain('aria-invalid="true"');
  });
  it('valida com a regra compartilhada e normaliza', () => {
    expect(parseBrowserSites('Exemplo.com\n\n*.exemplo.org\nexemplo.com')).toEqual({ ok: true, sites: ['exemplo.com', '*.exemplo.org'] });
    for (const bad of ['*', '*.com', '127.0.0.1', 'localhost', 'a.com/x']) expect(parseBrowserSites(bad).ok, bad).toBe(false);
    expect(parseBrowserSites(Array.from({ length: 31 }, (_, i) => `s${i}.com`).join('\n')).ok).toBe(false);
  });
  it('o texto de ajuda traz as cinco regras', () => {
    const html = renderToStaticMarkup(createElement(BrowserSitesField, { value: '', onChange: () => {} }));
    expect((html.match(/<li>/g) ?? []).length).toBe(5);
  });
});
