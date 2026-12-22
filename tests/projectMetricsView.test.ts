import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProjectMetricsView, type ProjectMetricsViewProps } from '../client/src/detail/ProjectMetrics';
import type { ProjectMetrics, StaffSavings } from '../client/src/projectMetrics';

// Dados simulados: nenhum projeto real. Regras que importam: % sem base vira "—", economia sem sessão com preço
// some do cabeçalho, cada tabela vazia diz "Nada no período" e o nome vem de `nameOf` (nunca o id cru quando há ficha).

const metrics: ProjectMetrics = {
  done: 4,
  cancelled: 1,
  firstPass: 3,
  accuracy: 0.75,
  rework: 2,
  open: 5,
  executors: [
    { staffId: 'ana', done: 3, firstPass: 2, accuracy: 2 / 3, rework: 2 },
    { staffId: 'zed', done: 1, firstPass: 1, accuracy: 1, rework: 0 },
  ],
  reviewers: [{ staffId: 'bia', reviews: 2 }],
};

const savings: StaffSavings[] = [{ staffId: 'ana', savedUsd: 1.5, baseUsd: 3, savedPct: 0.5, runs: 2 }];

const nameOf = (id: string) => (id === 'ana' ? 'Ana' : id === 'bia' ? 'Bia' : id);

const view = (over: Partial<ProjectMetricsViewProps> = {}) =>
  renderToStaticMarkup(
    createElement(ProjectMetricsView, { metrics, savings, nameOf, period: '7', onPeriod: () => undefined, error: null, ...over }),
  );

describe('aba Métricas: números', () => {
  it('feitas, assertividade do projeto, reprovações, canceladas, abertas e economia', () => {
    const html = view();
    expect(html).toContain('<dd>4</dd>');
    expect(html).toContain('<dd>75%</dd>');
    expect(html).toContain('<dd>2</dd>');
    expect(html).toContain('<dd>1</dd>');
    expect(html).toContain('<dd>5</dd>');
    expect(html).toContain('<dd>US$ 1,50</dd>');
    expect(html).toContain('Economia da equipe');
  });

  it('assertividade por funcionário na tabela de execução, em %', () => {
    const html = view();
    expect(html).toContain('<td>67%</td>');
    expect(html).toContain('<td>100%</td>');
  });

  it('sem entrega no período, a assertividade é "—", não 0%', () => {
    const html = view({ metrics: { ...metrics, done: 0, firstPass: 0, accuracy: null, executors: [] } });
    expect(html).toMatch(/Assertividade<\/dt><dd>—<\/dd>/);
    expect(html).not.toContain('<dd>0%</dd>');
  });
});

describe('aba Métricas: nomes e tabelas', () => {
  it('nomes vêm de nameOf nas três tabelas; id sem ficha aparece como id', () => {
    const html = view({ nameOf: (id) => (id === 'ana' ? 'Ana' : id === 'bia' ? 'Bia' : `@${id}`) });
    expect(html).toContain('<td>Ana</td>');
    expect(html).toContain('<td>Bia</td>');
    expect(html).toContain('<td>@zed</td>');
  });

  it('as três tabelas com cabeçalho de coluna', () => {
    const html = view();
    for (const heading of ['Quem mais executou', 'Quem mais revisou', 'Quem mais economizou']) expect(html).toContain(`<h3>${heading}</h3>`);
    expect(html.match(/<th scope="col">/g)?.length).toBe(4 + 2 + 3);
    expect(html).toContain('<td>2</td>'); // revisões da Bia
  });

  it('cada tabela vazia diz "Nada no período"', () => {
    const html = view({ metrics: { ...metrics, executors: [], reviewers: [] }, savings: [] });
    expect(html.match(/Nada no período/g)?.length).toBe(3);
  });
});

describe('aba Métricas: economia', () => {
  it('sem economia no período, o número some e a tabela diz que não há nada', () => {
    const html = view({ savings: [] });
    expect(html).not.toContain('Economia da equipe');
    expect(html).toContain('Quem mais economizou');
    expect(html).toContain('Nada no período');
  });
});

describe('aba Métricas: carregando, erro e período', () => {
  it('carregando mostra "Calculando…" e nenhum número', () => {
    const html = view({ metrics: null, savings: null });
    expect(html).toContain('Calculando…');
    expect(html).not.toContain('<dd>');
  });

  it('erro aparece no lugar da tela', () => {
    const html = view({ metrics: null, savings: null, error: 'falhou' });
    expect(html).toContain('falhou');
    expect(html).not.toContain('Calculando…');
  });

  it('seletor com Hoje, 7 dias, 1 mês e Tudo, e o período atual marcado', () => {
    const html = view({ period: '30' });
    for (const label of ['Hoje', '7 dias', '1 mês', 'Tudo']) expect(html).toContain(`>${label}</option>`);
    expect(html).toMatch(/<option value="30"[^>]*selected/);
  });

  it('nota de assertividade e aviso de leitura em andamento', () => {
    expect(view()).toContain('tarefa aprovada na primeira revisão, sem nenhuma reprovação');
    expect(view({ scanning: true })).toContain('Ainda lendo os transcripts');
    expect(view()).not.toContain('Ainda lendo os transcripts');
  });
});
