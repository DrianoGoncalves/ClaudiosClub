import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DirectoryPerson } from '../client/src/api';
import messages from '../client/src/i18n/staff';
import { CopyFromCompany } from '../client/src/staff/CopyFromCompany';

const person: DirectoryPerson = {
  projectId: 'outro',
  projectName: 'Outro',
  staffId: 'ana',
  name: 'Ana',
  role: 'Back-end',
  mission: '',
  hasPortrait: false,
  updatedAt: '2026-11-25T00:00:00.000Z',
};

const confirm = () =>
  renderToStaticMarkup(
    createElement(CopyFromCompany, {
      projectId: 'este',
      projectName: 'Este',
      initial: person,
      managers: [],
      onClose: () => {},
      onCopied: () => {},
    }),
  );

describe('CopyFromCompany: aviso da memória pessoal', () => {
  it('a confirmação traz o aviso, sem desabilitar o botão de copiar', () => {
    const html = confirm();
    expect(html).toContain(messages['pt-BR']['staff.copyPersonalNote']);
    expect(html).toMatch(/<button[^>]*class="btn-primary"(?![^>]*disabled)/);
  });

  it('o aviso existe nos três idiomas', () => {
    for (const lang of ['pt-BR', 'en', 'es'] as const) expect(messages[lang]['staff.copyPersonalNote']).toBeTruthy();
  });
});
