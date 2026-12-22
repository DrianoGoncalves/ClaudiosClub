import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GuideGitAlert } from '../client/src/detail/ProjectGuide';

// Aviso "o SPEC.md vai para o git": só a palavra `.gitignore` vira botão (abre o do projeto no editor de Arquivos).

const html = (onOpenGitignore?: () => void) => renderToStaticMarkup(createElement(GuideGitAlert, { path: 'SPEC.md', onOpenGitignore }));

describe('aviso do SPEC.md: link para o .gitignore', () => {
  it('com .gitignore: a palavra vira botão (type=button, className link, title) e o resto do texto fica igual', () => {
    const out = html(() => {});
    expect(out).toMatch(/<button type="button" class="link" title="[^"]+">\.gitignore<\/button>/);
    expect(out.match(/<button/g)).toHaveLength(1);
    // O texto sem o botão é o da mensagem: a frase continua inteira.
    expect(out.replace(/<[^>]+>/g, '')).toBe(
      'O SPEC.md vai para o git (e para o GitHub, se o repositório for público). Se tiver informação privada, adicione SPEC.md ao .gitignore.',
    );
    // O aviso continua uma nota para leitor de tela.
    expect(out).toContain('role="note"');
  });

  it('sem .gitignore (ou sem como abrir arquivo): só texto, sem botão', () => {
    const out = html();
    expect(out).not.toContain('<button');
    expect(out).toContain('adicione SPEC.md ao .gitignore.');
  });
});
