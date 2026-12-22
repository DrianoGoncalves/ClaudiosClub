import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { StaffProfile } from '../shared/model';
import { ReviewerSelect } from '../client/src/tasks/ReviewerSelect';
import { REVIEWER_ROLE_MAX, reviewerOption } from '../client/src/tasks/reviewPick';

// Seletor de quem revisa (t-069408): opção "Nome | cargo", cargo cortado com reticências (nome nunca), texto inteiro no title/aria-label.

const person = (id: string, name: string, role: string): StaffProfile => ({ id, name, role, projectId: 'p1', reportsTo: [] }) as unknown as StaffProfile;
const LONG = 'Dev Back End do app novo (ai-webapp) com um cargo ainda maior';

describe('reviewerOption', () => {
  it('cargo curto: "Nome | cargo", sem corte', () => {
    expect(reviewerOption(person('a', 'Ada', 'Dev Back End'))).toEqual({ label: 'Ada | Dev Back End', full: 'Ada | Dev Back End' });
  });

  it('cargo no limite não corta', () => {
    const role = 'x'.repeat(REVIEWER_ROLE_MAX);
    expect(reviewerOption(person('a', 'Ada', role)).label).toBe(`Ada | ${role}`);
  });

  it('cargo acima do limite: corta com reticências e o texto inteiro vai em full', () => {
    const o = reviewerOption(person('a', 'Ada', LONG));
    expect(o.label.startsWith('Ada | Dev Back End do app novo')).toBe(true);
    expect(o.label.endsWith('…')).toBe(true);
    expect(o.label.length).toBe('Ada | '.length + REVIEWER_ROLE_MAX);
    expect(o.full).toBe(`Ada | ${LONG}`);
  });

  it('nome longo nunca é cortado, mesmo com cargo cortado', () => {
    const name = 'Maria Eduarda de Albuquerque Nogueira Figueiredo';
    expect(reviewerOption(person('a', name, LONG)).label.startsWith(`${name} | `)).toBe(true);
  });

  it('sem cargo: só o nome, sem pipe solto', () => {
    expect(reviewerOption(person('a', 'Ada', ''))).toEqual({ label: 'Ada', full: 'Ada' });
  });
});

describe('ReviewerSelect (SSR)', () => {
  const html = renderToStaticMarkup(createElement(ReviewerSelect, { reviewers: [person('a', 'Ada', LONG), person('b', 'Rui', 'Revisor')], value: 'a', onChange: () => {} }));

  it('opções em "Nome | cargo", sem travessão, com o cargo longo cortado', () => {
    expect(html).toContain('Ada | Dev Back End do app novo');
    expect(html).toContain('…</option>');
    expect(html).toContain('Rui | Revisor</option>');
    expect(html).not.toContain(' — ');
    expect(html).not.toContain(LONG + '</option>');
  });

  it('nome e cargo inteiros no title da opção e do seletor e no aria-label', () => {
    expect(html).toContain(`title="Ada | ${LONG}"`);
    expect(html.match(new RegExp(`title="Ada \\| ${LONG.replace(/[()]/g, '\\$&')}"`, 'g'))?.length).toBe(2);
    expect(html).toMatch(/aria-label="[^"]*: Ada \| Dev Back End do app novo/);
  });
});
