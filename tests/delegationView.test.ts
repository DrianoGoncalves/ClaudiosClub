import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { StaffUsage, UsageCalls, UsageOrigin, UsageTotals } from '../shared/staffUsage';
import { formatTokens } from '../client/src/costReview';
import { DelegationView } from '../client/src/staff/DelegationBlock';
import { agentKinds, countsOf, perSession } from '../client/src/staff/delegation';

const calls: UsageCalls = {
  tools: { Read: 10, Grep: 4, Glob: 2, Edit: 3, Write: 1, Bash: 5, mcp__x__y: 2 },
  agents: { 'pesquisador|haiku': 3, 'executor|sonnet': 2, 'executor|opus': 1 },
  screenshots: 4,
};

const onlyMain = <T>(v: T | null): UsageOrigin<T> => ({ main: v, subagents: null });

const totals = (over: Partial<UsageTotals> = {}): UsageTotals => ({
  sessions: 4,
  withData: 2,
  tokens: { input: 10, cacheRead: 20, cacheWrite: 5, output: 12_000 },
  calls,
  tokensBy: onlyMain({ input: 10, cacheRead: 20, cacheWrite: 5, output: 12_000 }),
  callsBy: onlyMain(calls),
  average: { output: 6000, cacheRead: 10, toolCalls: 13.5, agentCalls: 3, screenshots: 2 },
  missing: [],
  missingCodes: [],
  ...over,
});

const usage = (over: Partial<StaffUsage> = {}): StaffUsage => ({
  projectId: 'p',
  staffId: 's',
  name: 'Ana',
  scanning: false,
  generatedAt: '2026-11-28T10:00:00.000Z',
  total: totals(),
  sessions: [],
  tasks: [
    {
      taskId: 't-1',
      title: 'Tela A',
      sessions: 1,
      tokens: { input: 1, cacheRead: 1, cacheWrite: 1, output: 500 },
      calls: { tools: { Read: 2 }, agents: { 'revisor|opus': 1 }, screenshots: 0 },
      tokensBy: onlyMain({ input: 1, cacheRead: 1, cacheWrite: 1, output: 500 }),
      callsBy: onlyMain({ tools: { Read: 2 }, agents: { 'revisor|opus': 1 }, screenshots: 0 }),
    },
    {
      taskId: 't-2',
      title: 'Tela <b>B</b>',
      sessions: 2,
      tokens: null,
      calls: { tools: { Edit: 7 }, agents: { 'pesquisador|haiku': 4 }, screenshots: null },
      tokensBy: { main: null, subagents: null },
      callsBy: onlyMain({ tools: { Edit: 7 }, agents: { 'pesquisador|haiku': 4 }, screenshots: null }),
    },
  ],
  ...over,
});

const html = (props: Parameters<typeof DelegationView>[0]) => renderToStaticMarkup(createElement(DelegationView, props));

describe('delegation (contas)', () => {
  it('agrupa buscas, leituras, edições e o resto das ferramentas', () => {
    expect(countsOf(calls)).toEqual({ agents: 6, searches: 6, reads: 10, edits: 4, others: 7, screenshots: 4 });
    expect(countsOf(null)).toBeNull();
    expect(countsOf({ tools: {}, agents: {}, screenshots: null })?.screenshots).toBeNull();
  });
  it('agrupa subagents pelo tipo, do mais chamado ao menos, com os modelos', () => {
    // Empate em 3: o nome desempata.
    expect(agentKinds(calls)).toEqual([
      { type: 'executor', count: 3, models: ['sonnet', 'opus'] },
      { type: 'pesquisador', count: 3, models: ['haiku'] },
    ]);
    expect(agentKinds({ tools: {}, agents: { 'a|x': 1, 'b|x': 5 }, screenshots: 0 }).map((k) => k.type)).toEqual(['b', 'a']);
    expect(agentKinds(null)).toEqual([]);
  });
  it('média por conversa: 1 casa, nula sem dado', () => {
    expect(perSession(7, 2)).toBe(3.5);
    expect(perSession(10, 3)).toBe(3.3);
    expect(perSession(null, 2)).toBeNull();
    expect(perSession(5, 0)).toBeNull();
  });
});

describe('DelegationView', () => {
  it('mostra os números da rota: total e média por conversa, com o nome no hover', () => {
    const out = html({ usage: usage(), error: null });
    expect(out).toContain('title="Chamadas a subagents"');
    expect(out).toContain('title="Buscas (Grep, Glob, web)"');
    expect(out).toContain('title="Tokens de saída"');
    expect(out).toContain('3 por conversa'); // subagents (média da rota) e buscas (6 / 2)
    expect(out).toContain('5 por conversa'); // leituras: 10 / 2
    expect(out).toContain(`${formatTokens(6000)} por conversa`); // tokens de saída (média da rota)
    expect(out).toContain('Conversas lidas: 2 de 4');
  });
  it('lista subagents por tipo e as tarefas, sem HTML vindo do título', () => {
    const out = html({ usage: usage(), error: null });
    expect(out).toContain('pesquisador');
    expect(out).toContain('haiku');
    expect(out).toContain('Por tarefa (2)');
    expect(out).toContain('Tela A');
    expect(out).not.toContain('<b>B</b>');
    expect(out).toContain('&lt;b&gt;B&lt;/b&gt;');
  });
  it('tarefa com mais subagents vem primeiro', () => {
    const out = html({ usage: usage(), error: null });
    expect(out.indexOf('Tela &lt;b&gt;B')).toBeLessThan(out.indexOf('Tela A'));
  });
  it('estado vazio: sem conversa com dado', () => {
    const out = html({ usage: usage({ total: totals({ sessions: 2, withData: 0, tokens: null, calls: null, average: null }) }), error: null });
    expect(out).toContain('Sem conversas lidas');
    expect(out).not.toContain('delegation-stats');
  });
  it('sem subagent chamado: diz isso em vez de lista vazia', () => {
    const out = html({ usage: usage({ total: totals({ calls: { tools: { Read: 1 }, agents: {}, screenshots: 0 } }) }), error: null });
    expect(out).toContain('Não chamou nenhum subagent.');
  });
  it('lendo ainda: avisa que os números podem crescer', () => {
    expect(html({ usage: usage({ scanning: true }), error: null })).toContain('Ainda lendo as conversas');
  });
  it('carregando: mensagem curta', () => {
    expect(html({ usage: null, error: null })).toContain('Lendo as conversas…');
  });
  it('erro: mostra o motivo e o botão de tentar de novo', () => {
    const out = html({ usage: null, error: 'HTTP 500', onRetry: () => undefined });
    expect(out).toContain('Não deu para ler a delegação: HTTP 500');
    expect(out).toContain('Tentar de novo');
  });
  it('screenshot não contado (Codex) vira traço, não zero', () => {
    const out = html({ usage: usage({ total: totals({ calls: { tools: {}, agents: {}, screenshots: null }, average: { output: 1, cacheRead: 1, toolCalls: 0, agentCalls: 0, screenshots: null } }) }), error: null });
    expect(out).toContain('Screenshots: não contado neste motor');
  });
  it('ausências da rota aparecem como nota', () => {
    const out = html({ usage: usage({ total: totals({ missing: ['screenshots não contados no Codex'] }) }), error: null });
    expect(out).toContain('screenshots não contados no Codex');
  });
});
