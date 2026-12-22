import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ProjectImportPreview } from '../shared/projectConfig';
import { ImportDone, ImportPreview, projectFileName, sortedItems } from '../client/src/detail/ProjectFile';

const preview = (over: Partial<ProjectImportPreview> = {}): ProjectImportPreview => ({
  items: [
    { kind: 'ficha', key: 'ana-1a2b', action: 'entra', flags: [] },
    { kind: 'ficha', key: 'bia-3c4d', action: 'sobrescreve', flags: ['autonomia: auto'] },
    { kind: 'conexao', key: 'staging', action: 'entra', flags: [] },
    { kind: 'memoria-pessoal', key: 'pessoa-9', action: 'sobrescreve', flags: [], global: true },
  ],
  blocked: false,
  planHash: 'a'.repeat(64),
  recadastrar: ['staging'],
  warnings: [],
  counts: { entra: 2, sobrescreve: 2, recusado: 0 },
  ...over,
});

const render = (p: ProjectImportPreview, extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(ImportPreview, { preview: p, fileName: 'projeto.json', onConfirm: () => {}, onCancel: () => {}, ...extra }));

describe('projectFileName', () => {
  it('prefixo projeto, sem acento nem caractere de caminho, com a data', () => {
    expect(projectFileName('Clínica São João / Loja', new Date('2026-12-18T10:00:00.000Z'))).toBe('projeto-clinica-sao-joao-loja-2026-12-18.json');
  });
});

describe('ImportPreview', () => {
  it('mostra a contagem e cada item com a ação (entra, sobrescreve)', () => {
    const html = render(preview());
    expect(html).toContain('2 entram · 2 sobrescrevem · 0 recusados');
    expect(html).toContain('ana-1a2b');
    expect(html).toContain('Sobrescreve');
    expect(html).toContain('Entra');
    expect(html).toContain('autonomia: auto');
    expect(html).toContain('Arquivo: projeto.json');
  });

  it('avisa que memória pessoal é global e que conexão chega sem credencial', () => {
    const html = render(preview());
    expect(html).toContain('Memória pessoal é global');
    expect(html).toContain('proj-global');
    expect(html).toContain('Conexões SSH/FTP chegam sem credencial');
    expect(html).toContain('staging');
  });

  it('sem memória pessoal nem conexão, nenhum dos dois avisos aparece', () => {
    const html = render(preview({ items: [{ kind: 'ficha', key: 'ana', action: 'entra', flags: [] }], recadastrar: [], counts: { entra: 1, sobrescreve: 0, recusado: 0 } }));
    expect(html).not.toContain('Memória pessoal é global');
    expect(html).not.toContain('sem credencial');
  });

  it('item recusado vem primeiro, com o motivo, e trava a confirmação', () => {
    const p = preview({
      items: [
        { kind: 'ficha', key: 'ana', action: 'entra', flags: [] },
        { kind: 'skill', key: 'revisao', action: 'recusado', motivo: 'caminho fora da pasta do projeto', flags: [] },
      ],
      blocked: true,
      counts: { entra: 1, sobrescreve: 0, recusado: 1 },
    });
    const html = render(p);
    expect(html.indexOf('revisao')).toBeLessThan(html.indexOf('ana'));
    expect(html).toContain('caminho fora da pasta do projeto');
    expect(html).toContain('nada será gravado');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^]*?Confirmar importação/);
  });

  it('sem recusa, o Confirmar fica ativo e o Cancelar existe (só ícone, com o texto no title)', () => {
    const html = render(preview());
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>[^]*?Confirmar importação/);
    expect(html).toContain('Confirmar importação');
    expect(html).toContain('title="Cancelar importação (nada é gravado)"');
    expect(html).toContain('Nada foi gravado até você confirmar');
  });

  it('ocupado desativa Confirmar e Cancelar', () => {
    const html = render(preview(), { busy: true });
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });

  it('arquivo sem itens avisa que não há o que importar e não deixa confirmar', () => {
    const html = render(preview({ items: [], recadastrar: [], counts: { entra: 0, sobrescreve: 0, recusado: 0 } }));
    expect(html).toContain('O arquivo não traz nada para importar.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^]*?Confirmar importação/);
  });

  it('lista os avisos do servidor e não interpreta marcação', () => {
    const html = render(preview({ warnings: ['<img src=x onerror=alert(1)>'], items: [{ kind: 'ficha', key: '<b>x</b>', action: 'entra', flags: [] }] }));
    expect(html).toContain('Avisos (1)');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;img');
  });

  it('sem os callbacks (só leitura), não mostra os botões', () => {
    const html = renderToStaticMarkup(createElement(ImportPreview, { preview: preview(), fileName: 'p.json' }));
    expect(html).not.toContain('<button');
  });
});

describe('sortedItems', () => {
  it('recusado, sobrescreve, entra; a ordem de origem vale dentro do grupo', () => {
    const keys = sortedItems(preview().items).map((i) => i.key);
    expect(keys).toEqual(['bia-3c4d', 'pessoa-9', 'ana-1a2b', 'staging']);
  });
});

describe('ImportDone', () => {
  it('conta novos e sobrescritos, a pasta da cópia e as conexões a recadastrar', () => {
    const html = renderToStaticMarkup(createElement(ImportDone, { result: { backup: '.myco/config-backups/2026-12-18', created: ['a', 'b'], overwritten: ['c'], recadastrar: ['staging'] } }));
    expect(html).toContain('Importado: 2 novos, 1 sobrescritos.');
    expect(html).toContain('.myco/config-backups/2026-12-18');
    expect(html).toContain('Recadastre a credencial destas conexões: staging.');
  });
});
