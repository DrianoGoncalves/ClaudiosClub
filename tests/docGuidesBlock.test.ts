import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DocGuides, GuideHead } from '../client/src/detail/DocGuides';
import detail from '../client/src/i18n/detail';

// Bloco "Guias do projeto": a cabeça de cada guia (nome, estado, caminho) e os textos nos três idiomas.

const head = (exists: boolean) => renderToStaticMarkup(createElement(GuideHead, { label: 'ADR', path: 'docs/adr', exists }));

describe('cabeça do guia', () => {
  it('guia achado: nome, selo "Encontrado" sem aviso e caminho', () => {
    const out = head(true);
    expect(out).toContain('<strong class="guide-name">ADR</strong>');
    expect(out).toContain('<span class="badge">Encontrado</span>');
    expect(out).toContain('docs/adr</code>');
  });

  it('guia ausente: selo "Não encontrado" em tom de aviso', () => {
    expect(head(false)).toContain('<span class="badge warn">Não encontrado</span>');
  });
});

describe('DocGuides', () => {
  it('antes de a lista chegar, só diz que carrega (sem campo nem interruptor)', () => {
    const out = renderToStaticMarkup(createElement(DocGuides, { projectId: 'p' }));
    expect(out).not.toContain('<input');
    expect(out).not.toContain('aria-pressed');
  });
});

describe('textos do bloco nos 3 idiomas', () => {
  it('toda chave nova existe em pt-BR, en e es', () => {
    const keys = Object.keys(detail['pt-BR']).filter((k) => k.startsWith('detail.docGuide') || k === 'detail.guideSpec');
    expect(keys.length).toBeGreaterThanOrEqual(15);
    for (const loc of ['en', 'es'] as const) {
      for (const k of keys) expect(Object.keys(detail[loc])).toContain(k);
    }
  });
});
