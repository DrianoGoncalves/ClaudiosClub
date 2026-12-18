import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ALLOCATION_FIELDS, PERSON_FIELDS, PERSON_PORTRAIT } from '../shared/person';
import { PersonAlert, ScopeTag, KnowledgeHint, MentionNote } from '../client/src/staff/PersonScope';
import { fieldScope, projectMentions, type ProjectRef } from '../client/src/staff/scopeFields';

const projects: ProjectRef[] = [
  { id: 'a', name: 'Loja Azul', path: 'C:\\Users\\ana\\www\\loja-azul' },
  { id: 'b', name: 'Painel', path: '/home/ana/painel-interno' },
  { id: 'c', name: 'UI', path: '/srv/ui' },
];

describe('ficha com cópias: de quem é cada campo (vem de shared/person.ts)', () => {
  it('cada campo da pessoa e do projeto tem a marca que o shared diz', () => {
    for (const f of PERSON_FIELDS) expect(fieldScope(f)).toBe('person');
    expect(fieldScope(PERSON_PORTRAIT)).toBe('person');
    for (const f of ALLOCATION_FIELDS) expect(fieldScope(f)).toBe('project');
  });

  it('o que não é de nenhum lado fica sem marca', () => {
    expect(fieldScope('id')).toBeNull();
    expect(fieldScope('updatedAt')).toBeNull();
  });
});

describe('ficha com cópias: citação de projeto no texto da pessoa', () => {
  it('acha o nome do projeto, sem acento nem caixa, só como palavra', () => {
    const m = projectMentions({ mission: 'Cuida da LOJA azul e do checkout.' }, projects);
    expect(m).toEqual([{ field: 'mission', projectId: 'a', kind: 'name', term: 'Loja Azul' }]);
    expect(projectMentions({ mission: 'Faz o painelzinho e o contra-painéis' }, projects)).toEqual([]);
  });

  it('acha o caminho da pasta (barra ou contrabarra, caixa qualquer)', () => {
    const m = projectMentions({ rules: ['Nunca mexer em c:/users/ana/www/loja-azul/.env'] }, projects);
    expect(m).toEqual([{ field: 'rules', projectId: 'a', kind: 'path', term: 'C:\\Users\\ana\\www\\loja-azul' }]);
    const w = projectMentions({ doneWhen: 'Testar em /home/ana/painel-interno/src' }, projects);
    expect(w).toEqual([{ field: 'doneWhen', projectId: 'b', kind: 'path', term: '/home/ana/painel-interno' }]);
  });

  it('acha pelo nome da pasta quando o nome do projeto é outro', () => {
    const m = projectMentions({ role: 'Dev do loja-azul' }, projects);
    expect(m).toEqual([{ field: 'role', projectId: 'a', kind: 'name', term: 'loja-azul' }]);
  });

  it('nome curto demais (menos de 3 letras) não conta', () => {
    expect(projectMentions({ mission: 'Cuida da UI do produto' }, projects)).toEqual([]);
  });

  it('um projeto por campo: caminho e nome juntos viram só o caminho', () => {
    const m = projectMentions({ mission: 'Loja Azul fica em C:\\Users\\ana\\www\\loja-azul' }, projects);
    expect(m.map((x) => x.kind)).toEqual(['path']);
  });

  it('texto limpo, vazio ou sem projetos não avisa', () => {
    expect(projectMentions({ mission: 'Escreve testes e revisa PRs.', rules: ['Nunca dar push'], doneWhen: '', role: null }, projects)).toEqual([]);
    expect(projectMentions({ mission: 'Loja Azul' }, [])).toEqual([]);
    expect(projectMentions({ mission: 'qualquer coisa' }, [{ id: 'x', name: 'X', path: '' }])).toEqual([]);
  });

  it('lista as citações por campo, na ordem da ficha', () => {
    const m = projectMentions({ rules: ['Painel só leitura'], mission: 'Loja Azul' }, projects);
    expect(m.map((x) => x.field)).toEqual(['mission', 'rules']);
  });
});

describe('ficha com cópias: o que a tela mostra', () => {
  it('o alerta lista os projetos e explica as duas marcas', () => {
    const html = renderToStaticMarkup(createElement(PersonAlert, { projects: ['Loja Azul', 'Painel'] }));
    expect(html).toContain('Loja Azul');
    expect(html).toContain('Painel');
    expect(html).toContain('2 projetos');
    expect(html).toContain('Pessoa · todos os projetos');
    expect(html).toContain('Só este projeto');
  });

  it('a marca sai só com a ficha em mais de um projeto, e pela divisão do shared', () => {
    expect(renderToStaticMarkup(createElement(ScopeTag, { field: 'mission', on: true }))).toContain('Pessoa · todos os projetos');
    expect(renderToStaticMarkup(createElement(ScopeTag, { field: 'knowledge', on: true }))).toContain('Só este projeto');
    expect(renderToStaticMarkup(createElement(ScopeTag, { field: 'mission', on: false }))).toBe('');
    expect(renderToStaticMarkup(createElement(KnowledgeHint, { on: false }))).toBe('');
    expect(renderToStaticMarkup(createElement(KnowledgeHint, { on: true }))).toContain('Conhecimento');
  });

  it('o aviso de citação nomeia o campo e o projeto; sem citação, nada', () => {
    expect(renderToStaticMarkup(createElement(MentionNote, { items: [] }))).toBe('');
    const html = renderToStaticMarkup(
      createElement(MentionNote, { items: [{ field: 'Missão', project: 'Loja Azul', term: 'Loja Azul', kind: 'name' }] }),
    );
    expect(html).toContain('Missão');
    expect(html).toContain('Loja Azul');
  });
});
