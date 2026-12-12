import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CiSummary } from '../client/src/tasks/CiBadge';
import { createGitHubClient, GitHubError, GitHubRateLimited, type GitHubCiClient } from '../server/adapters/github/client';
import { CiService, PENDING_TTL_MS } from '../server/ciStatus';
import { parsePrUrl, summarizeChecks, type CiStatus } from '../shared/ci';
import { tempDirs } from './support/tmp';

// Status do CI do GitHub: o resumo das checagens, o serviço com cache (nada de consultar a cada leitura da tela) e o adaptador (token só na API).

const tmp = tempDirs();
const SHA = 'a'.repeat(40);
const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion, url: `https://github.com/d/r/runs/${name}` });

describe('resumo das checagens', () => {
  it('falha vence, depois rodando; neutra e pulada não reprovam; sem checagem é "sem CI"; a mesma checagem repetida vale a última', () => {
    expect(summarizeChecks([]).state).toBe('none');
    expect(summarizeChecks([run('test', 'completed', 'success'), run('lint', 'completed', 'skipped')]).state).toBe('success');
    expect(summarizeChecks([run('test', 'in_progress', null), run('lint', 'completed', 'success')]).state).toBe('pending');
    expect(summarizeChecks([run('test', 'in_progress', null), run('lint', 'completed', 'timed_out')]).state).toBe('failure');
    expect(summarizeChecks([run('test', 'completed', 'failure'), run('test', 'completed', 'success')]).state).toBe('success');
    // Link de fora do GitHub não vira link.
    expect(summarizeChecks([{ name: 'x', status: 'completed', conclusion: 'success', url: 'javascript:alert(1)' }]).checks[0]!.url).toBeNull();
  });

  it('link de PR: só https://github.com/dono/repo/pull/N', () => {
    expect(parsePrUrl('https://github.com/Dono/club/pull/12')).toEqual({ owner: 'Dono', repo: 'club', number: 12 });
    expect(parsePrUrl('https://gitlab.com/d/r/pull/1')).toBeNull();
    expect(parsePrUrl('https://github.com/d/r/issues/1')).toBeNull();
    expect(parsePrUrl(null)).toBeNull();
  });
});

function service(opts: { runs?: () => ReturnType<GitHubCiClient['checkRuns']>; pull?: GitHubCiClient['pull']; repo?: boolean; token?: string | null } = {}) {
  const h = { checks: 0, pulls: 0, tokens: 0, now: 1_000_000, tokenSeen: [] as Array<string | null> };
  const client: GitHubCiClient = {
    checkRuns: async (_o, _r, _sha, token) => {
      h.checks++;
      h.tokenSeen.push(token);
      return opts.runs ? opts.runs() : [run('test', 'completed', 'success')];
    },
    pull: opts.pull ?? (async () => (h.pulls++, { state: 'closed' as const, merged: true, headSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40) })),
  };
  const svc = new CiService({
    client,
    repoOf: async () => (opts.repo === false ? null : { owner: 'd', repo: 'r' }),
    token: async () => (h.tokens++, opts.token === undefined ? 'ghp_' + 'x'.repeat(36) : opts.token),
    now: () => h.now,
  });
  return { svc, h };
}

describe('CiService', () => {
  it('verde fica guardado para sempre (o commit não muda): a segunda leitura não vai ao GitHub', async () => {
    const { svc, h } = service();
    expect((await svc.commit('p', SHA)).state).toBe('success');
    h.now += 24 * 60 * 60_000;
    expect((await svc.commit('p', SHA)).state).toBe('success');
    expect(h.checks).toBe(1);
  });

  it('rodando: no máximo uma consulta por minuto por commit, por mais que a tela peça', async () => {
    let state = 'in_progress';
    const { svc, h } = service({ runs: async () => [run('test', state, state === 'completed' ? 'success' : null)] });
    expect((await svc.commit('p', SHA)).state).toBe('pending');
    await svc.commit('p', SHA);
    h.now += PENDING_TTL_MS - 1;
    await svc.commit('p', SHA);
    expect(h.checks).toBe(1);
    state = 'completed';
    h.now += 1;
    expect((await svc.commit('p', SHA)).state).toBe('success');
    expect(h.checks).toBe(2);
  });

  it('sem GitHub, sem acesso, limite da API ou sem rede: "indisponível" com o motivo, nunca erro; e tenta de novo depois de um minuto', async () => {
    const none = service({ repo: false });
    expect(await none.svc.commit('p', SHA)).toMatchObject({ state: 'unavailable', reason: expect.stringMatching(/não é um repositório do GitHub/) });
    const denied = service({ runs: async () => Promise.reject(new GitHubError('x', 404)) });
    expect(await denied.svc.commit('p', SHA)).toMatchObject({ state: 'unavailable', reason: expect.stringMatching(/gh está logado/) });
    const limited = service({ runs: async () => Promise.reject(new GitHubRateLimited(new Date(0).toISOString())) });
    expect((await limited.svc.commit('p', SHA)).reason).toMatch(/limite de consultas/);
    const net = service({ runs: async () => Promise.reject(new Error('ECONNRESET')) });
    await net.svc.commit('p', SHA);
    await net.svc.commit('p', SHA);
    expect(net.h.checks).toBe(1);
    net.h.now += PENDING_TTL_MS;
    await net.svc.commit('p', SHA);
    expect(net.h.checks).toBe(2);
    expect((await service().svc.commit('p', 'nao-e-sha')).state).toBe('unavailable');
  });

  it('"sem checagem" não fica guardado de vez: logo depois do push o GitHub ainda não criou as checagens, e um minuto depois elas aparecem', async () => {
    let runs: ReturnType<typeof run>[] = [];
    const { svc, h } = service({ runs: async () => runs });
    expect((await svc.commit('p', SHA)).state).toBe('none');
    runs = [run('test', 'completed', 'success')];
    h.now += PENDING_TTL_MS;
    expect((await svc.commit('p', SHA)).state).toBe('success');
    expect(h.checks).toBe(2);
  });

  it('o token do gh é pedido uma vez a cada 10 min e vai ao cliente; sem login, a consulta vai sem token', async () => {
    const { svc, h } = service();
    await svc.commit('p', SHA);
    await svc.commit('p', 'd'.repeat(40));
    expect(h.tokens).toBe(1);
    expect(h.tokenSeen[0]).toMatch(/^ghp_/);
    const anon = service({ token: null });
    await anon.svc.commit('p', SHA);
    expect(anon.h.tokenSeen).toEqual([null]);
  });

  it('PR mesclado: o estado do PR, o CI do último commit e o do commit da mescla; fechado fica guardado', async () => {
    const { svc, h } = service();
    const pr = await svc.pull('p', 9);
    expect(pr).toMatchObject({ pr: { number: 9, state: 'merged', mergeSha: 'c'.repeat(40) }, head: { state: 'success', sha: 'b'.repeat(40) }, merge: { state: 'success', sha: 'c'.repeat(40) } });
    h.now += 10 * 60_000;
    await svc.pull('p', 9);
    expect(h.pulls).toBe(1);
  });
});

describe('CiService.diagnose e isPrivate (por que o CI ficou vermelho, e se a cota conta)', () => {
  const fail = (conclusion: string, id: number | null = 7) => ({ name: 'test', state: 'failure' as const, url: null, id, conclusion });
  const st = (checks: CiStatus['checks']): CiStatus => ({ state: 'failure', sha: SHA, checks, checkedAt: '' });

  function diag(notes: Array<{ path: string; message: string; level: string }> | Error, priv: boolean | Error = true) {
    const asked: number[] = [];
    let repoCalls = 0;
    const client: GitHubCiClient = {
      checkRuns: async () => [],
      pull: async () => ({ state: 'open', merged: false, headSha: SHA, mergeSha: null }),
      annotations: async (_o, _r, id) => {
        asked.push(id);
        if (notes instanceof Error) throw notes;
        return notes;
      },
      repoPrivate: async () => {
        repoCalls++;
        if (priv instanceof Error) throw priv;
        return priv;
      },
    };
    const h = { now: 1_000_000 };
    const svc = new CiService({ client, repoOf: async () => ({ owner: 'd', repo: 'r' }), token: async () => null, now: () => h.now });
    return { svc, asked, h, repoCalls: () => repoCalls };
  }

  it('cancelado, tempo esgotado ou ação pedida: "não rodou", sem ler anotação', async () => {
    const { svc, asked } = diag([]);
    expect(await svc.diagnose('p', st([fail('cancelled'), fail('timed_out')]))).toMatchObject({ kind: 'not-run', reason: expect.stringContaining('cancelled') });
    expect(await svc.diagnose('p', st([fail('action_required')]))).toMatchObject({ kind: 'not-run' });
    expect(asked).toEqual([]);
  });

  it('falha com a anotação de cobrança do GitHub: "billing"; outra anotação: falha de teste', async () => {
    const billing = diag([{ path: '.github', message: 'The job was not started because recent account payments have failed or your spending limit needs to be increased.', level: 'failure' }]);
    expect((await billing.svc.diagnose('p', st([fail('failure')]))).kind).toBe('billing');
    const real = diag([{ path: 'tests/a.test.ts', message: 'AssertionError: expected 1 to be 2', level: 'failure' }]);
    expect(await real.svc.diagnose('p', st([fail('failure')]))).toEqual({ kind: 'test', reason: 'falha de teste' });
    // Teste que fala de cobrança na mensagem: é falha de teste (só a anotação do GitHub, em `.github`, conta).
    const lookalike = diag([{ path: 'tests/billing.test.ts', message: 'expected account payments have failed banner; spending limit needs to be increased', level: 'failure' }]);
    expect((await lookalike.svc.diagnose('p', st([fail('failure')]))).kind).toBe('test');
    // Falha de teste junto com um cancelado: é falha de teste (não "não rodou").
    expect((await real.svc.diagnose('p', st([fail('failure'), fail('cancelled', 8)]))).kind).toBe('test');
  });

  it('anotações ilegíveis: falha de teste (o vermelho segue como antes), nunca erro', async () => {
    const { svc } = diag(new GitHubError('x', 500));
    expect((await svc.diagnose('p', st([fail('failure')]))).kind).toBe('test');
  });

  it('privado ou público, guardado 24 h; não deu para saber: null', async () => {
    const d = diag([], false);
    expect(await d.svc.isPrivate('p')).toBe(false);
    expect(await d.svc.isPrivate('p')).toBe(false);
    expect(d.repoCalls()).toBe(1);
    d.h.now += 24 * 60 * 60_000;
    await d.svc.isPrivate('p');
    expect(d.repoCalls()).toBe(2);
    expect(await diag([], new GitHubError('x', 404)).svc.isPrivate('p')).toBeNull();
  });
});

describe('o adaptador do GitHub (check runs)', () => {
  const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

  it('o token vai só no cabeçalho do pedido à API; sem token, sem cabeçalho; resposta lida em check runs', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const client = createGitHubClient({
      cacheDir: await tmp('myco-gh-ci-'),
      sleep: async () => {},
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push({ url, auth: (init?.headers as Record<string, string>).authorization ?? null });
        return reply({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', html_url: 'https://github.com/d/r/runs/1' }] });
      }) as typeof fetch,
    });
    expect(await client.checkRuns('d', 'r', SHA, 'tok_' + 'y'.repeat(30))).toEqual([{ name: 'test', status: 'completed', conclusion: 'success', url: 'https://github.com/d/r/runs/1', id: null }]);
    await client.checkRuns('d', 'r', 'e'.repeat(40), null);
    expect(seen.map((s) => new URL(s.url).hostname)).toEqual(['api.github.com', 'api.github.com']);
    expect(seen[0]!.auth).toBe(`Bearer tok_${'y'.repeat(30)}`);
    expect(seen[1]!.auth).toBeNull();
  });

  it('PR: estado, último commit e commit da mescla (só se mesclado); 404 vira GitHubError', async () => {
    let status = 200;
    const client = createGitHubClient({
      cacheDir: await tmp('myco-gh-pr-'),
      sleep: async () => {},
      fetch: (async () =>
        status === 200 ? reply({ state: 'closed', merged: true, merge_commit_sha: 'c'.repeat(40), head: { sha: 'b'.repeat(40) } }) : reply({ message: 'Not Found' }, 404)) as unknown as typeof fetch,
    });
    expect(await client.pull('d', 'r', 3, null)).toEqual({ state: 'closed', merged: true, headSha: 'b'.repeat(40), mergeSha: 'c'.repeat(40) });
    status = 404;
    await expect(client.pull('d', 'r', 4, null)).rejects.toBeInstanceOf(GitHubError);
  });
});

describe('a tela do CI', () => {
  const s = (state: CiStatus['state'], extra: Partial<CiStatus> = {}): CiStatus => ({ state, sha: SHA, checks: [], checkedAt: '', ...extra });
  it('PR com o CI do PR e o da mescla, com as checagens; indisponível diz isso; sem PR não mostra nada', () => {
    const html = renderToStaticMarkup(
      createElement(CiSummary, { data: { pr: { number: 1, state: 'merged', mergeSha: SHA }, head: s('success', { checks: [{ name: 'test', state: 'success', url: 'https://github.com/d/r/runs/1' }] }), merge: s('pending') } }),
    );
    expect(html).toContain('CI do PR: <b>verde</b>');
    expect(html).toContain('CI da mescla: <b>rodando</b>');
    expect(html).toContain('Checagens (1)');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(renderToStaticMarkup(createElement(CiSummary, { data: s('unavailable', { reason: 'sem rede' }) }))).toContain('status do CI indisponível');
    expect(renderToStaticMarkup(createElement(CiSummary, { data: null }))).toContain('status do CI indisponível');
    expect(renderToStaticMarkup(createElement(CiSummary, { data: { pr: null, head: null, merge: null } }))).toBe('');
  });
});
