import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ExtraReposView, type ExtraReposViewProps } from '../client/src/office/ExtraRepos';
import { MAX_REPOS, cleanRepoPath, repoDraftError, repoOptionLabel, withRepo, withoutRepo, type ProjectRepo } from '../client/src/office/extraRepoRules';
import { RepoField } from '../client/src/tasks/RepoField';

const AI: ProjectRepo = { id: 'ai-webapp', path: '_refactor_app/ai-webapp', description: 'app novo', origin: 'acme/ai-webapp', at: '2026-12-29T10:00:00.000Z' };
const API: ProjectRepo = { id: 'api', path: 'services/api', description: '', origin: 'acme/api', at: '2026-12-29T10:00:00.000Z' };
const noop = () => undefined;

function view(over: Partial<ExtraReposViewProps> = {}): string {
  const props: ExtraReposViewProps = { repos: [AI], path: '', description: '', busy: false, error: null, onPath: noop, onDescription: noop, onAdd: noop, onRemove: noop, ...over };
  return renderToStaticMarkup(createElement(ExtraReposView, props));
}

describe('seção Repositórios git extras', () => {
  it('lista o caminho, a descrição e o owner/repo do origin, com o botão de tirar por ícone e texto no title', () => {
    const html = view();
    expect(html).toContain('_refactor_app/ai-webapp');
    expect(html).toContain('app novo');
    expect(html).toContain('acme/ai-webapp');
    expect(html).toMatch(/<button[^>]*title="Tirar _refactor_app\/ai-webapp da lista"[^>]*aria-label="Tirar _refactor_app\/ai-webapp da lista"/);
    expect(html).toMatch(/<button[^>]*title="Declarar repositório"/);
  });

  it('sem repo declarado, avisa que os cards ficam só na raiz e ainda oferece o formulário', () => {
    const html = view({ repos: [] });
    expect(html).toContain('Nenhum repositório extra');
    expect(html).not.toContain('extra-repo-list');
    expect(html).toContain('Pasta do clone');
  });

  it('o erro da rota aparece como texto, ligado ao campo do caminho', () => {
    const html = view({ path: 'nao/existe', error: 'Não deu para gravar: nao/existe: a pasta não existe' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('nao/existe: a pasta não existe');
    expect(html).toContain('aria-invalid="true"');
  });

  it('o botão de adicionar espera o caminho e trava ocupado', () => {
    expect(view({ path: '' })).toMatch(/<button[^>]*disabled=""[^>]*title="Declarar repositório"/);
    expect(view({ path: 'x/y' })).not.toMatch(/<button[^>]*disabled=""[^>]*title="Declarar repositório"/);
    expect(view({ path: 'x/y', busy: true })).toMatch(/<button[^>]*disabled=""[^>]*title="Declarar repositório"/);
  });
});

describe('seletor Repositório do criar card', () => {
  it('projeto sem extras: o seletor não aparece', () => {
    expect(renderToStaticMarkup(createElement(RepoField, { repos: [], value: '', onChange: noop }))).toBe('');
  });

  it('com extras: a raiz (padrão, valor vazio) e um item por repo, com a descrição ou o owner/repo', () => {
    const html = renderToStaticMarkup(createElement(RepoField, { repos: [AI, API], value: 'api', onChange: noop }));
    expect(html).toContain('>Repositório');
    expect(html).toContain('<option value="">Raiz do projeto (padrão)</option>');
    expect(html).toContain('<option value="ai-webapp">ai-webapp — app novo</option>');
    expect(html).toContain('<option value="api" selected="">api — acme/api</option>');
  });
});

describe('regras da lista de repos extras', () => {
  it('cleanRepoPath: barras da direita, sem ./ nem barra no fim', () => {
    expect(cleanRepoPath('  .\\_refactor_app\\ai-webapp\\ ')).toBe('_refactor_app/ai-webapp');
    expect(cleanRepoPath('./a/b//')).toBe('a/b');
  });

  it('repoDraftError: vazio, absoluto, repetido (sem olhar caixa) e lista cheia', () => {
    expect(repoDraftError([], '  ')).toBe('office.reposErrPath');
    expect(repoDraftError([], 'C:\\repos\\x')).toBe('office.reposErrAbsolute');
    expect(repoDraftError([], '/srv/x')).toBe('office.reposErrAbsolute');
    expect(repoDraftError([AI], '_Refactor_App/AI-webapp/')).toBe('office.reposErrDup');
    expect(repoDraftError(Array.from({ length: MAX_REPOS }, (_, i) => ({ ...AI, id: `r${i}`, path: `r${i}` })), 'novo')).toBe('office.reposErrMax');
    expect(repoDraftError([AI], 'services/api')).toBeNull();
  });

  it('withRepo e withoutRepo montam a lista INTEIRA que a rota espera, só com path e description', () => {
    expect(withRepo([AI], ' services\\api ', ' a API ')).toEqual([
      { path: '_refactor_app/ai-webapp', description: 'app novo' },
      { path: 'services/api', description: 'a API' },
    ]);
    expect(withoutRepo([AI, API], 'ai-webapp')).toEqual([{ path: 'services/api', description: '' }]);
    expect(withoutRepo([AI], 'ai-webapp')).toEqual([]);
  });

  it('repoOptionLabel cai no owner/repo quando não há descrição', () => {
    expect(repoOptionLabel(API)).toBe('api — acme/api');
  });
});
