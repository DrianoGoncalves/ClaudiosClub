import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ActionsMeter, enablesMeter, INCLUDED_USD, SCOPE_COMMAND, type MeterProject } from '../server/actionsMeter';
import { createGitHubClient, GitHubError, type GitHubBillingClient, type GitHubViewer } from '../server/adapters/github/client';
import { readConfig } from '../server/config';

// O medidor com o GitHub simulado (cliente falso) e o `gh` simulado (processo falso, com saída e saída de fim controladas).
// Nenhuma rede, nenhum gh de verdade. O token de mentira não pode aparecer em nada que o medidor devolve ou grava.

const TOKEN = 'TESTTOKEN-nao-vaza-0123456789';
const T0 = Date.parse('2026-12-10T12:00:00Z');
const NEXT_MONTH = Date.parse('2027-01-03T12:00:00Z');
let dir = '';
let n = 0;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'actions-meter-'));
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

type Fake = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };
function fakeChild(): Fake {
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as Fake;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
async function waitUntil(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
}
/** Espera a gravação do estado com a leitura de `checkedAt` (a leitura acabou). */
async function saved(file: string, checkedAt: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const s = JSON.parse(await fs.readFile(file, 'utf8').catch(() => '{}')) as { checkedAt?: number };
    if (s.checkedAt === checkedAt) return;
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Opts {
  on?: boolean;
  viewer?: GitHubViewer | null;
  legacy?: { totalMinutes: number; includedMinutes: number; paidMinutes: number } | null | 'http404' | 'http410' | 'http403';
  usage?: Array<{ product: string; sku: string; repositoryName?: string | null; discountAmount: number; netAmount: number }>;
  projects?: Array<Omit<MeterProject, 'repo'> & { repo?: string | null }>;
  notifyFails?: boolean;
  child?: Fake;
}

function make(o: Opts = {}) {
  const notes: string[] = [];
  const spawn = vi.fn((_args: string[]) => (o.child ?? fakeChild()) as unknown as ChildProcess);
  const viewer = vi.fn(async (): Promise<GitHubViewer> => (o.viewer === undefined ? { login: 'ada', plan: 'pro', scopes: ['user'] } : o.viewer!));
  const legacy = vi.fn(async () => {
    if (o.legacy === 'http404' || o.legacy === 'http410') throw new GitHubError('o endpoint não existe', o.legacy === 'http404' ? 404 : 410);
    if (o.legacy === 'http403') throw new GitHubError('recusou', 403);
    return o.legacy === undefined ? null : o.legacy;
  });
  const usage = vi.fn(async () => (o.usage ?? []).map((r) => ({ repositoryName: null, ...r })));
  const client: GitHubBillingClient = { viewer, actionsBillingLegacy: legacy, usageItems: usage };
  let t = T0;
  let failNext = !!o.notifyFails;
  const m = new ActionsMeter({
    stateFile: path.join(dir, `meter-${++n}.json`),
    enabled: async () => o.on ?? true,
    client,
    token: async () => TOKEN,
    projects: async () => (o.projects ?? [{ id: 'app', owner: 'ada', isPrivate: true }]).map((p) => ({ ...p, repo: p.repo ?? p.id })),
    notify: async (projectId, text) => {
      if (failNext) {
        failNext = false;
        throw new Error('canal fora');
      }
      notes.push(`${projectId}|${text}`);
    },
    spawnGh: spawn,
    now: () => t,
    log: () => {},
  });
  return { m, notes, spawn, viewer, legacy, usage, advance: (ms: number) => (t += ms), setT: (v: number) => (t = v) };
}

describe('opção do medidor', () => {
  it('vem desligada por padrão', async () => {
    expect((await readConfig(path.join(dir, 'sem-config.json'))).actionsMeter).toBe(false);
  });

  it('desligada: nada consulta o GitHub e nada pede escopo; ligada com escopo faltando, pede uma vez', async () => {
    const off = make({ on: false, viewer: { login: 'ada', plan: 'pro', scopes: [] } });
    expect(await off.m.view()).toEqual({ state: 'desligado' });
    await off.m.onEnable();
    await off.m.refresh();
    expect(off.viewer).not.toHaveBeenCalled();
    expect(off.spawn).not.toHaveBeenCalled();

    const on = make({ viewer: { login: 'ada', plan: 'pro', scopes: [] } });
    await on.m.onEnable();
    expect(on.spawn).toHaveBeenCalledTimes(1);
    expect(on.spawn.mock.calls[0]![0]).toEqual(['auth', 'refresh', '-h', 'github.com', '-s', 'user']);
  });
});

describe('escopo user (gh auth refresh, uma vez)', () => {
  it('com o escopo já presente, não pede de novo', async () => {
    const r = make({ viewer: { login: 'ada', plan: 'pro', scopes: ['repo', 'user'] }, legacy: { totalMinutes: 1, includedMinutes: 10, paidMinutes: 0 } });
    await r.m.onEnable();
    expect(r.spawn).not.toHaveBeenCalled();
    expect(r.legacy).toHaveBeenCalled();
  });

  it('mostra código e URL, e não tem segunda execução enquanto a primeira vive', async () => {
    const child = fakeChild();
    const r = make({ viewer: { login: 'ada', plan: 'pro', scopes: [] }, child });
    await r.m.onEnable();
    child.stderr.emit('data', Buffer.from('! First copy your one-time code: ABCD-1234\nOpen this URL to continue: https://github.com/login/device\n'));
    expect(await r.m.view(true)).toEqual({ state: 'falta-autorizar', command: SCOPE_COMMAND, code: 'ABCD-1234', url: 'https://github.com/login/device' });
    expect(await r.m.view(false)).toEqual({ state: 'falta-autorizar', command: SCOPE_COMMAND, code: null, url: null });
    await r.m.onEnable();
    expect(r.spawn).toHaveBeenCalledTimes(1);
    child.emit('close', 1);
  });

  it('gh que sai sem código devolve só o comando', async () => {
    const child = fakeChild();
    const r = make({ viewer: { login: 'ada', plan: 'pro', scopes: [] }, child });
    await r.m.onEnable();
    child.emit('close', 1);
    expect(await r.m.view()).toEqual({ state: 'falta-autorizar', command: SCOPE_COMMAND, code: null, url: null });
  });

  it('sem código em 30 s, mata o processo', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const child = fakeChild();
      const r = make({ viewer: { login: 'ada', plan: 'pro', scopes: [] }, child });
      await r.m.onEnable();
      vi.advanceTimersByTime(29_000);
      expect(child.kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_000);
      expect(child.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('autorizado (saída 0): relê a conta', async () => {
    const child = fakeChild();
    const r = make({ child, legacy: { totalMinutes: 1, includedMinutes: 10, paidMinutes: 0 } });
    // A primeira consulta vê o escopo faltando; depois do gh, o padrão (com `user`) volta.
    r.viewer.mockResolvedValueOnce({ login: 'ada', plan: 'pro', scopes: [] });
    await r.m.onEnable();
    expect(r.spawn).toHaveBeenCalledTimes(1);
    const before = r.viewer.mock.calls.length;
    child.emit('close', 0);
    await waitUntil(() => r.viewer.mock.calls.length > before);
    expect(r.viewer.mock.calls.length).toBe(before + 1);
    expect(r.legacy).toHaveBeenCalled();
  });
});

describe('leitura do uso', () => {
  it('formato legado: percentual dos minutos incluídos', async () => {
    const r = make({ legacy: { totalMinutes: 1500, includedMinutes: 3000, paidMinutes: 0 } });
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'ok', percent: 50, used: 1500, included: 3000, unit: 'min' });
    expect(r.usage).not.toHaveBeenCalled();
  });

  it('formato novo: desconto da cota do plano em USD', async () => {
    const r = make({ legacy: 'http404', usage: [{ product: 'actions', sku: 'actions_linux', discountAmount: 9, netAmount: 0 }] });
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'ok', percent: Math.round((9 / INCLUDED_USD.pro!) * 100), used: 9, included: INCLUDED_USD.pro, unit: 'USD' });
  });

  it('valor cobrado de Actions acima de zero: 100%', async () => {
    const r = make({ legacy: 'http404', usage: [{ product: 'actions', sku: 'actions_windows', discountAmount: 18, netAmount: 2.5 }] });
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'ok', percent: 100, note: 'cota estourada: há valor cobrado' });
  });

  it('plano fora da tabela, ou relatório sem Actions: sem %', async () => {
    const odd = make({ viewer: { login: 'ada', plan: 'mystery', scopes: ['user'] }, legacy: 'http404', usage: [{ product: 'actions', sku: 'actions_linux', discountAmount: 1, netAmount: 0 }] });
    await odd.m.refresh();
    expect(await odd.m.view()).toMatchObject({ state: 'ok', percent: null, note: expect.stringContaining('fora da tabela') });
    const none = make({ legacy: 'http404', usage: [{ product: 'copilot', sku: 'copilot_premium', discountAmount: 0, netAmount: 0 }] });
    await none.m.refresh();
    expect(await none.m.view()).toMatchObject({ state: 'ok', percent: null, note: expect.stringContaining('sem %') });
  });

  it('repositório público é ignorado: nada a medir, nenhuma consulta de cobrança', async () => {
    const r = make({ projects: [{ id: 'lib', owner: 'ada', isPrivate: false }] });
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'ok', percent: null, note: expect.stringContaining('nada a medir') });
    expect(r.legacy).not.toHaveBeenCalled();
    expect(r.usage).not.toHaveBeenCalled();
  });

  it('repositório privado de organização: sem permissão, sem pedir escopo', async () => {
    const r = make({ projects: [{ id: 'org', owner: 'acme', isPrivate: true }] });
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'sem-permissao' });
    expect(r.legacy).not.toHaveBeenCalled();
    expect(r.spawn).not.toHaveBeenCalled();
  });

  it('403 da cobrança vira sem permissão; erro do GitHub vira erro', async () => {
    const denied = make({ legacy: 'http403' });
    await denied.m.refresh();
    expect(await denied.m.view()).toMatchObject({ state: 'sem-permissao' });
    const broken = make({ viewer: null });
    broken.m = new ActionsMeter({
      stateFile: path.join(dir, `meter-${++n}.json`),
      enabled: async () => true,
      client: { viewer: async () => { throw new GitHubError('o GitHub está falhando'); }, actionsBillingLegacy: async () => null, usageItems: async () => [] },
      token: async () => TOKEN,
      projects: async () => [],
      notify: async () => {},
      log: () => {},
    });
    await broken.m.refresh();
    expect(await broken.m.view()).toMatchObject({ state: 'erro', reason: 'o GitHub está falhando' });
  });

  it('o token não aparece na resposta da rota nem no arquivo gravado', async () => {
    const r = make({ legacy: { totalMinutes: 1, includedMinutes: 10, paidMinutes: 0 } });
    await r.m.refresh();
    expect(JSON.stringify(await r.m.view())).not.toContain(TOKEN);
    const stored = await fs.readFile(path.join(dir, `meter-${n}.json`), 'utf8');
    expect(stored).not.toContain(TOKEN);
  });
});

describe('avisos 75, 90 e 100%', () => {
  it('um aviso por limiar por ciclo, e sobe com o uso', async () => {
    const r = make({ legacy: { totalMinutes: 0, includedMinutes: 100, paidMinutes: 0 } });
    const set = (pct: number) => vi.mocked(r.legacy).mockResolvedValueOnce({ totalMinutes: pct, includedMinutes: 100, paidMinutes: 0 });
    set(80);
    await r.m.refresh();
    set(85);
    await r.m.refresh();
    set(92);
    await r.m.refresh();
    set(100);
    await r.m.refresh();
    set(100);
    await r.m.refresh();
    expect(r.notes).toHaveLength(3);
    expect(r.notes[0]).toContain('80%');
    expect(r.notes[1]).toContain('92%');
    expect(r.notes[2]).toContain('A cota acabou');
  });

  it('pulo de 50% para 100%: um aviso só, com o maior', async () => {
    const r = make({ legacy: { totalMinutes: 50, includedMinutes: 100, paidMinutes: 0 } });
    await r.m.refresh();
    vi.mocked(r.legacy).mockResolvedValueOnce({ totalMinutes: 100, includedMinutes: 100, paidMinutes: 0 });
    await r.m.refresh();
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain('100%');
  });

  it('aviso que não sai fica para a próxima leitura', async () => {
    const r = make({ legacy: { totalMinutes: 80, includedMinutes: 100, paidMinutes: 0 }, notifyFails: true });
    await r.m.refresh();
    expect(r.notes).toHaveLength(0);
    await r.m.refresh();
    expect(r.notes).toHaveLength(1);
  });

  it('ciclo novo zera os avisos', async () => {
    const r = make({ legacy: { totalMinutes: 80, includedMinutes: 100, paidMinutes: 0 } });
    await r.m.refresh();
    r.setT(NEXT_MONTH);
    await r.m.refresh();
    expect(r.notes).toHaveLength(2);
  });

  it('com vários projetos, o aviso vai ao primeiro por id', async () => {
    const r = make({
      legacy: { totalMinutes: 80, includedMinutes: 100, paidMinutes: 0 },
      projects: [
        { id: 'zeta', owner: 'ada', isPrivate: true },
        { id: 'alfa', owner: 'ada', isPrivate: true },
      ],
    });
    await r.m.refresh();
    expect(r.notes[0]!.startsWith('alfa|')).toBe(true);
  });
});

describe('adaptador de cobrança do GitHub', () => {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  function adapter(handler: (url: string) => Response | Promise<Response>) {
    const calls: string[] = [];
    const c = createGitHubClient({
      fetch: (async (input: string | URL | Request) => {
        calls.push(String(input));
        return handler(String(input));
      }) as typeof fetch,
      sleep: async () => {},
      random: () => 0,
      now: () => T0,
      cacheDir: path.join(dir, `cache-${++n}`),
    });
    return { c, calls };
  }

  it('lê a conta, o plano e os escopos do cabeçalho', async () => {
    const { c } = adapter(() => json({ login: 'ada', plan: { name: 'pro' } }, 200, { 'x-oauth-scopes': 'repo, user, workflow' }));
    expect(await c.viewer(TOKEN)).toEqual({ login: 'ada', plan: 'pro', scopes: ['repo', 'user', 'workflow'] });
  });

  it('sem cabeçalho de escopos, scopes é null', async () => {
    const { c } = adapter(() => json({ login: 'ada', plan: null }));
    expect((await c.viewer(TOKEN)).scopes).toBeNull();
  });

  it('legado: 200 com minutos; 404 e 403 chegam com o status', async () => {
    const ok = adapter(() => json({ total_minutes_used: 12, total_paid_minutes_used: 0, included_minutes: 2000 }));
    expect(await ok.c.actionsBillingLegacy('ada', TOKEN)).toEqual({ totalMinutes: 12, includedMinutes: 2000, paidMinutes: 0 });
    const nf = adapter(() => json({ message: 'Not Found' }, 404));
    await expect(nf.c.actionsBillingLegacy('ada', TOKEN)).rejects.toMatchObject({ status: 404 });
    const denied = adapter(() => json({ message: 'Forbidden' }, 403));
    await expect(denied.c.actionsBillingLegacy('ada', TOKEN)).rejects.toMatchObject({ status: 403 });
  });

  it('relatório novo: as linhas com desconto e valor líquido', async () => {
    const { c, calls } = adapter(() =>
      json({ usageItems: [{ product: 'actions', sku: 'actions_linux', repositoryName: 'ada/app', quantity: 10, discountAmount: 0.06, netAmount: 0, grossAmount: 0.06 }] }),
    );
    expect(await c.usageItems('ada', TOKEN, 2026, 12)).toEqual([
      { product: 'actions', sku: 'actions_linux', repositoryName: 'ada/app', discountAmount: 0.06, netAmount: 0 },
    ]);
    expect(calls[0]).toContain('/users/ada/settings/billing/usage?year=2026&month=12');
  });

  it('erro de rede: após falhas seguidas, o circuito abre e a API não é chamada', async () => {
    const { c, calls } = adapter(() => {
      throw new TypeError('fetch failed');
    });
    for (let i = 0; i < 5; i++) await expect(c.viewer(TOKEN)).rejects.toBeInstanceOf(GitHubError);
    const before = calls.length;
    await expect(c.viewer(TOKEN)).rejects.toThrow('o GitHub está falhando');
    expect(calls.length).toBe(before);
  });
});

describe('regras de cobrança (cota de minutos, legado, escopos)', () => {
  const PRO = INCLUDED_USD.pro!;

  it('linha de armazenamento (actions_storage) fica fora do %', async () => {
    const r = make({
      legacy: 'http404',
      usage: [
        { product: 'actions', sku: 'actions_linux', discountAmount: 9, netAmount: 0 },
        { product: 'actions', sku: 'actions_storage', discountAmount: 9, netAmount: 0 },
      ],
    });
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'ok', used: 9, percent: Math.round((9 / PRO) * 100) });
  });

  it('linha de repositório público fica fora do %', async () => {
    const r = make({
      legacy: 'http404',
      projects: [{ id: 'app', owner: 'ada', isPrivate: true, repo: 'app' }],
      usage: [
        { product: 'actions', sku: 'actions_linux', repositoryName: 'ada/app', discountAmount: 9, netAmount: 0 },
        { product: 'actions', sku: 'actions_linux', repositoryName: 'ada/lib', discountAmount: 9, netAmount: 0 },
      ],
    });
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'ok', used: 9, percent: Math.round((9 / PRO) * 100) });
  });

  it.each(['http404', 'http410'] as const)('endpoint legado respondendo %s cai no relatório novo, sem ficar preso em erro', async (legacy) => {
    const r = make({ legacy, usage: [{ product: 'actions', sku: 'actions_linux', discountAmount: 9, netAmount: 0 }] });
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'ok', percent: Math.round((9 / PRO) * 100), unit: 'USD' });
  });

  it('token com escopos null (sem cabeçalho) não dispara gh auth refresh', async () => {
    const r = make({ viewer: { login: 'ada', plan: 'pro', scopes: null }, legacy: { totalMinutes: 1, includedMinutes: 10, paidMinutes: 0 } });
    await r.m.onEnable();
    expect(r.spawn).not.toHaveBeenCalled();
    expect(await r.m.view()).toMatchObject({ state: 'ok', percent: 10 });
  });

  it('falta-autorizar relê o escopo antes das 3 h (no máximo a cada minuto) e sai do estado quando o escopo aparece', async () => {
    const r = make({ viewer: { login: 'ada', plan: 'pro', scopes: [] } });
    const file = path.join(dir, `meter-${n}.json`);
    await r.m.refresh();
    expect(await r.m.view()).toMatchObject({ state: 'falta-autorizar' });
    r.advance(59_000);
    await r.m.view();
    await flush();
    expect(r.viewer).toHaveBeenCalledTimes(1);
    r.advance(1_000);
    await r.m.view();
    await waitUntil(() => r.viewer.mock.calls.length === 2);
    await saved(file, T0 + 60_000);
    r.advance(30_000);
    await r.m.view();
    await flush();
    expect(r.viewer).toHaveBeenCalledTimes(2);
    r.viewer.mockResolvedValue({ login: 'ada', plan: 'pro', scopes: ['user'] });
    r.advance(30_000);
    await r.m.view();
    await waitUntil(() => r.viewer.mock.calls.length === 3);
    await saved(file, T0 + 120_000);
    expect(await r.m.view()).toMatchObject({ state: 'ok' });
  });
});

describe('relógio de fundo e passagem de ligar', () => {
  const H3 = 3 * 60 * 60_000;
  const legacy = { totalMinutes: 1, includedMinutes: 10, paidMinutes: 0 };

  it('ligada: relê 3 h depois, sem nenhum GET da tela', async () => {
    const r = make({ legacy });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      r.m.start();
      vi.advanceTimersByTime(H3 - 1);
      await flush();
      expect(r.legacy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      await waitUntil(() => r.legacy.mock.calls.length > 0);
      expect(r.legacy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('desligada: nenhuma leitura periódica', async () => {
    const r = make({ on: false, legacy });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      r.m.start();
      vi.advanceTimersByTime(5 * H3);
      await flush();
      expect(r.viewer).not.toHaveBeenCalled();
      expect(r.legacy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('só a passagem de desligado para ligado pede o escopo', () => {
    expect(enablesMeter(false, { actionsMeter: true })).toBe(true);
    expect(enablesMeter(true, { actionsMeter: true })).toBe(false);
    expect(enablesMeter(true, { actionsMeter: false })).toBe(false);
    expect(enablesMeter(false, {})).toBe(false);
  });

  // ponytail: a rota fica em server/index.ts, que não sobe num teste; confere-se o texto da ligação, como faz tests/callers.test.ts.
  it('a rota de config usa a passagem, e a de leitura repassa o navegador', async () => {
    const index = await fs.readFile(path.resolve('server', 'index.ts'), 'utf8');
    expect(index).toContain('if (enablesMeter(wasOn, patch.data))');
    expect(index).toContain('actionsMeter.response(fromBrowser)');
  });
});

describe('projetos de repositório privado na resposta (o selo só aparece neles)', () => {
  const mixed: Array<{ id: string; owner: string; isPrivate: boolean | null }> = [
    { id: 'zeta', owner: 'ada', isPrivate: true },
    { id: 'aberto', owner: 'ada', isPrivate: false },
    { id: 'incerto', owner: 'ada', isPrivate: null },
    { id: 'alfa', owner: 'ada', isPrivate: true },
  ];

  it('lista só os privados (ordenados); público e privacidade desconhecida ficam de fora', async () => {
    const r = make({ projects: mixed });
    await r.m.refresh();
    expect(await r.m.response()).toMatchObject({ state: 'ok', privateProjectIds: ['alfa', 'zeta'] });
  });

  it('a lista vale também com o escopo faltando e com erro de leitura (o selo de aviso precisa saber quem é privado)', async () => {
    const auth = make({ projects: mixed, viewer: { login: 'ada', plan: 'pro', scopes: [] } });
    await auth.m.refresh();
    expect(await auth.m.response()).toMatchObject({ state: 'falta-autorizar', privateProjectIds: ['alfa', 'zeta'] });
    const off = make({ projects: mixed, viewer: null });
    await off.m.refresh();
    expect(await off.m.response()).toMatchObject({ state: 'erro', privateProjectIds: ['alfa', 'zeta'] });
  });

  it('só público: lista vazia; desligado: lista vazia e nenhuma leitura', async () => {
    const pub = make({ projects: [{ id: 'lib', owner: 'ada', isPrivate: false }] });
    await pub.m.refresh();
    expect(await pub.m.response()).toMatchObject({ state: 'ok', percent: null, privateProjectIds: [] });
    const off = make({ on: false, projects: mixed });
    expect(await off.m.response()).toEqual({ state: 'desligado', privateProjectIds: [] });
    expect(off.viewer).not.toHaveBeenCalled();
  });

  it('a leitura da tela não chama o GitHub nem a lista de projetos: só o que está guardado', async () => {
    const calls = { projects: 0 };
    const r = make({ projects: mixed });
    const inner = (r.m as unknown as { deps: { projects: () => Promise<unknown> } }).deps;
    const original = inner.projects;
    inner.projects = async () => (calls.projects++, original());
    await r.m.refresh();
    const afterRead = { projects: calls.projects, viewer: r.viewer.mock.calls.length };
    await r.m.response();
    await r.m.response();
    expect(calls.projects).toBe(afterRead.projects);
    expect(r.viewer.mock.calls.length).toBe(afterRead.viewer);
  });

  it('a lista fica guardada: outro processo com o mesmo arquivo a devolve sem reler', async () => {
    const r = make({ projects: mixed });
    await r.m.refresh();
    const file = (r.m as unknown as { deps: { stateFile: string } }).deps.stateFile;
    const again = make({ projects: [] });
    (again.m as unknown as { deps: { stateFile: string } }).deps.stateFile = file;
    expect(await again.m.response()).toMatchObject({ privateProjectIds: ['alfa', 'zeta'] });
  });

  it('estado guardado antes da lista (sem privateIds): relê por trás para preencher, em vez de esconder o selo por 3 h', async () => {
    const r = make({ projects: mixed });
    const file = (r.m as unknown as { deps: { stateFile: string } }).deps.stateFile;
    await fs.writeFile(file, JSON.stringify({ v: 1, cycle: '2026-12', sent: [], checkedAt: T0, last: { state: 'ok', percent: 50, used: 1, included: 2, unit: 'min', note: null, readAt: null } }));
    expect(await r.m.response()).toMatchObject({ state: 'ok', percent: 50 });
    await r.m.refresh();
    expect(await r.m.response()).toMatchObject({ privateProjectIds: ['alfa', 'zeta'] });
  });
});
