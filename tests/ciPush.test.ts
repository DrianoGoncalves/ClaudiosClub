import { promises as fs } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CiStatus } from '../shared/ci';
import type { Task } from '../shared/model';
import { CiPusher, NO_CI_MS, PUSH_FALLBACK_MS, PUSH_WINDOW_MS, STUCK_MS, UNAVAILABLE_MS, withCiState, type CiPushDeps, type LocalProofResult } from '../server/ciPush';
import { resetBreaker } from '../server/staff/gitSafe';
import { tempDirs } from './support/tmp';

// Push depois da mescla e acompanhamento do CI (server/ciPush.ts), com o git, o adaptador do CI, o aviso e o relógio falsos: nada de rede nem de git de verdade.

const tmp = tempDirs();
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const MIN = 60_000;
const BASE = 'release/1.5.0';

beforeEach(() => resetBreaker());

type PushImpl = (n: number) => string | Error;

type Opts = Partial<CiPushDeps> & { on?: boolean; push?: PushImpl; defBranch?: string | null; remote?: boolean };

async function harness(opts: Opts = {}) {
  const { on, push, defBranch, remote, ...over } = opts;
  const stateDir = over.stateDir ?? (await tmp('myco-cipush-'));
  const clock = { t: Date.parse('2026-12-07T10:00:00Z') };
  const calls: string[][] = [];
  const pushes: string[][] = [];
  const notices: string[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const proofs: Array<{ ids: string[]; reason: string }> = [];
  const notes: Array<{ ids: string[]; note: string }> = [];
  const ci = { status: { state: 'none', sha: null, checks: [], checkedAt: '' } as CiStatus, asked: [] as string[] };
  const flags = {
    enabled: on ?? true,
    remote: remote ?? true,
    push,
    head: SHA,
    /** O que o `git diff … -- .github/workflows` do lote devolve. */
    workflowDiff: '',
    /** O remoto (ls-remote) tem o `<branch>` (ou o padrão) para comparar. */
    remoteRef: true,
    /** O ls-remote falha com este erro (remoto sem resposta). */
    lsRemoteError: null as Error | null,
    diag: { kind: 'test', reason: 'falha de teste' } as { kind: 'test' | 'not-run' | 'billing'; reason: string },
    private: true as boolean | null,
    proof: { ok: true, summary: 'passou' } as LocalProofResult,
  };
  const deps: CiPushDeps = {
    stateDir,
    enabled: async () => flags.enabled,
    projectPath: async () => '/proj',
    repoOf: async () => (flags.remote ? { owner: 'o', repo: 'r' } : null),
    defaultBranch: async () => (defBranch === undefined ? 'main' : defBranch),
    git: async (_cwd, args) => {
      calls.push(args);
      if (args[0] === 'config') return '';
      if (args[0] === 'remote') return 'https://github.com/o/r.git\n';
      if (args[0] === 'ls-remote') {
        if (flags.lsRemoteError) throw flags.lsRemoteError;
        return flags.remoteRef ? `${flags.head}\t${args.at(-1)}\n` : '';
      }
      if (args[0] === 'rev-parse') return `${flags.head}\n`;
      if (args[0] === 'diff') return flags.workflowDiff;
      if (args[0] === 'push') {
        pushes.push(args);
        const out = flags.push?.(pushes.length) ?? '';
        if (out instanceof Error) throw out;
        return out;
      }
      return '';
    },
    ci: async (_p, sha) => {
      ci.asked.push(sha);
      return ci.status;
    },
    diagnose: async () => flags.diag,
    isPrivate: async () => flags.private,
    localProof: async (_p, ids, reason) => {
      proofs.push({ ids, reason });
      return flags.proof;
    },
    noteCards: async (_p, ids, note) => {
      notes.push({ ids, note });
    },
    notify: async (_p, text) => {
      notices.push(text);
    },
    now: () => clock.t,
    retry: { sleep: async (ms) => void sleeps.push(ms), rand: () => 0.25, baseMs: 1000 },
    log: (l) => logs.push(l),
    ...over,
  };
  const make = (d: CiPushDeps = deps) => new CiPusher(d);
  const pusher = make();
  const advance = (ms: number) => void (clock.t += ms);
  const merge = (id: string | null, title = `Card ${id}`, base = BASE) => pusher.afterMerge('p', { base, sha: 'abc1234', taskId: id, title });
  /** A mescla no modo CI: nada rodou na máquina, o card entra no lote. */
  const mergeCi = (id: string, title = `Card ${id}`) => pusher.afterMerge('p', { base: BASE, sha: 'abc1234', taskId: id, title, ci: 'ficaram para o CI' });
  const status = (state: CiStatus['state'], checks: CiStatus['checks'] = []): CiStatus => ({ state, sha: SHA, checks, checkedAt: '' });
  /** A prova local roda em segundo plano: espera as promessas pendentes assentarem. */
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { stateDir, clock, calls, pushes, notices, logs, sleeps, proofs, notes, ci, flags, pusher, make, deps, advance, merge, mergeCi, status, settle };
}

describe('marca desligada', () => {
  it('sem a marca: nada de git, de aviso nem de estado gravado', async () => {
    const h = await harness({ on: false });
    await h.merge('t-1');
    await h.pusher.sweep();
    expect(h.calls).toEqual([]);
    expect(h.notices).toEqual([]);
    expect(await fs.readdir(h.stateDir)).toEqual([]);
  });

  it('desligada DEPOIS da mescla: o que estava pendente não sai', async () => {
    const h = await harness({ push: () => new Error('fatal: unable to access: Could not resolve host: github.com') });
    await h.merge('t-1'); // tenta (e a rede falha): fica pendente
    expect(h.pushes.length).toBeGreaterThan(0);
    const before = h.pushes.length;
    h.flags.enabled = false;
    h.advance(PUSH_WINDOW_MS + MIN);
    await h.pusher.sweep();
    expect(h.pushes.length).toBe(before);
    expect((await h.pusher.view('p')).pending).toBe(false);
  });
});

describe('o push', () => {
  it('a primeira mescla empurra na hora: origin <branch>:refs/heads/<branch>, sem force, sem hooks, e passa a acompanhar o CI', async () => {
    const h = await harness();
    await h.merge('t-1');
    expect(h.pushes).toEqual([['push', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', 'origin', `${BASE}:refs/heads/${BASE}`]]);
    const flat = h.pushes.flat().join(' ');
    expect(flat).not.toMatch(/--force|--force-with-lease|(^|\s)-f(\s|$)|:\+|\+refs|\+release/);
    expect(await h.pusher.view('p')).toMatchObject({ pending: false, watching: { sha: SHA, branch: BASE }, cardsSinceGreen: 1 });
    expect(h.notices).toEqual([]);
  });

  it('agrupa: várias mesclas na janela de 10 min viram UM push, que sai quando a janela acaba', async () => {
    const h = await harness();
    await h.merge('t-1');
    expect(h.pushes).toHaveLength(1);
    h.advance(2 * MIN);
    await h.merge('t-2');
    h.advance(3 * MIN);
    await h.merge('t-3');
    await h.pusher.sweep();
    expect(h.pushes).toHaveLength(1);
    expect((await h.pusher.view('p')).pending).toBe(true);
    h.advance(PUSH_WINDOW_MS - 5 * MIN - 1);
    await h.pusher.sweep();
    expect(h.pushes).toHaveLength(1);
    h.advance(2);
    await h.pusher.sweep();
    expect(h.pushes).toHaveLength(2);
    expect((await h.pusher.view('p')).pending).toBe(false);
    h.advance(PUSH_WINDOW_MS * 3);
    await h.pusher.sweep();
    expect(h.pushes).toHaveLength(2); // nada pendente: não empurra de novo
  });

  it.each(['main', 'master', 'MAIN', 'Master'])('nunca em %s: nenhum push, aviso ao dono e o pendente sai', async (base) => {
    const h = await harness();
    await h.merge('t-1', 'Card', base);
    expect(h.pushes).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('protegido');
    expect((await h.pusher.view('p')).pending).toBe(false);
  });

  it('nunca no branch padrão do origin, mesmo com outro nome', async () => {
    const h = await harness({ defBranch: 'develop' });
    await h.merge('t-1', 'Card', 'develop');
    expect(h.pushes).toEqual([]);
    expect(h.notices[0]).toContain('protegido');
    h.advance(PUSH_WINDOW_MS + MIN);
    await h.merge('t-2', 'Card', 'feature/x');
    expect(h.pushes).toHaveLength(1);
  });

  it.each(['--upload-pack=x', 'a b', 'refs/heads/x', '../x', ''])('nome de branch estranho (%j): recusa sem chamar o git de push', async (base) => {
    const h = await harness();
    await h.merge('t-1', 'Card', base);
    expect(h.pushes).toEqual([]);
    expect(h.notices).toHaveLength(1);
  });

  it('sem origin no GitHub: aviso, sem push', async () => {
    const h = await harness({ remote: false });
    await h.merge('t-1');
    expect(h.pushes).toEqual([]);
    expect(h.notices[0]).toContain('origin');
  });

  it('não é fast-forward: UMA tentativa (sem force, sem insistir), aviso ao dono, o pendente sai', async () => {
    const h = await harness({ push: () => new Error(' ! [rejected]        release/1.5.0 -> release/1.5.0 (non-fast-forward)\nerror: failed to push some refs') });
    await h.merge('t-1');
    expect(h.pushes).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/fast-forward/);
    expect(h.notices[0]).toMatch(/sem force|não usei force/);
    expect((await h.pusher.view('p')).pending).toBe(false);
    expect((await h.pusher.view('p')).watching).toBeNull();
  });

  it('o mesmo motivo não vira aviso de novo a cada mescla (6 h), mas o push é tentado de novo na janela', async () => {
    const h = await harness({ push: () => new Error('! [rejected] x (fetch first)') });
    await h.merge('t-1');
    h.advance(PUSH_WINDOW_MS + MIN);
    await h.merge('t-2');
    expect(h.pushes).toHaveLength(2);
    expect(h.notices).toHaveLength(1);
    h.advance(7 * 60 * MIN);
    await h.merge('t-3');
    expect(h.notices).toHaveLength(2);
  });

  it('sem credencial: não insiste e o aviso diz como entrar', async () => {
    const h = await harness({ push: () => new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled") });
    await h.merge('t-1');
    expect(h.pushes).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.notices[0]).toContain('gh auth login');
  });

  it('rede fora: tenta 3 vezes com espera exponencial e jitter, avisa e deixa pendente para a próxima janela, que empurra', async () => {
    let failing = true;
    const h = await harness({ push: () => (failing ? new Error('fatal: unable to access https://github.com/o/r.git/: Could not resolve host: github.com') : '') });
    await h.merge('t-1');
    expect(h.pushes).toHaveLength(3);
    // base 1 s, 2 s com o fator de jitter 0,8 + 0,25 × 0,4 = 0,9
    expect(h.sleeps).toEqual([900, 1800]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/sem rede|não respondeu/);
    expect((await h.pusher.view('p')).pending).toBe(true);

    failing = false;
    h.advance(PUSH_WINDOW_MS - MIN);
    await h.pusher.sweep();
    expect(h.pushes).toHaveLength(3); // ainda dentro da janela
    h.advance(2 * MIN);
    await h.pusher.sweep();
    expect(h.pushes).toHaveLength(4);
    expect((await h.pusher.view('p')).pending).toBe(false);
  });

  it('o jitter muda com o sorteio (0 → 800 ms, 1 → 1200 ms na primeira espera)', async () => {
    for (const [rand, first] of [[0, 800], [1, 1200]] as const) {
      resetBreaker();
      const sleeps: number[] = [];
      const h = await harness({ push: () => new Error('Could not resolve host: github.com'), retry: { sleep: async (ms) => void sleeps.push(ms), rand: () => rand, baseMs: 1000 } });
      await h.merge('t-1');
      expect(sleeps[0]).toBeCloseTo(first, 6);
    }
  });

  it('o .git travado por outro git: sem aviso, no log (sem a saída crua do git), pendente', async () => {
    const h = await harness({ push: () => new Error("fatal: Unable to create 'C:/Users/dono/proj/.git/index.lock': File exists.\nAnother git process seems to be running") });
    await h.merge('t-1');
    expect(h.pushes).toHaveLength(1);
    expect(h.notices).toEqual([]);
    expect(h.logs.join('\n')).toContain('travado');
    expect(h.logs.join('\n')).not.toContain('Another git process');
    expect((await h.pusher.view('p')).pending).toBe(true);
  });

  it('nenhuma credencial na URL, token nem saída crua em aviso ou log', async () => {
    const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4);
    const h = await harness({ push: () => new Error(`fatal: something odd with https://dono:${token}@github.com/o/r.git/ and ${token}`) });
    await h.merge('t-1');
    const all = [...h.notices, ...h.logs].join('\n');
    expect(all).not.toContain(token);
    expect(all).not.toContain('dono:');
    expect(h.notices).toHaveLength(1);
  });

  it('a config do repositório suspeita (git config com chave perigosa): não empurra', async () => {
    const h = await harness({
      git: async (_cwd, args) => {
        if (args[0] === 'config') return 'local\0credential.helper\nx\0';
        if (args[0] === 'push') throw new Error('não podia empurrar');
        return `${SHA}\n`;
      },
    });
    await h.merge('t-1');
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('credential.helper');
  });

  it('afterMerge nunca lança (git quebrado de um jeito inesperado)', async () => {
    const h = await harness({
      git: async () => {
        throw new Error('boom');
      },
    });
    await expect(h.merge('t-1')).resolves.toBeUndefined();
  });
});

describe('o CI do commit empurrado', () => {
  async function pushed() {
    const h = await harness();
    await h.merge('t-1', 'Corrige o login');
    return h;
  }

  it('verde: guarda o último verde e zera os cards, sem aviso', async () => {
    const h = await pushed();
    h.ci.status = h.status('success', [{ name: 'test', state: 'success', url: 'https://github.com/o/r/actions/runs/1' }]);
    await h.pusher.sweep();
    expect(h.notices).toEqual([]);
    expect(await h.pusher.view('p')).toMatchObject({ lastGreen: SHA, watching: null, cardsSinceGreen: 0 });
  });

  it('vermelho: UM aviso com o link da checagem que falhou e os cards mesclados desde o último verde', async () => {
    const h = await harness();
    h.ci.status = h.status('pending', [{ name: 'test', state: 'pending', url: null }]); // o CI do primeiro push roda
    await h.merge('t-1', 'Corrige o login');
    h.advance(PUSH_WINDOW_MS + MIN);
    await h.merge('t-2', 'Troca o botão');
    h.ci.status = h.status('failure', [
      { name: 'lint', state: 'success', url: 'https://github.com/o/r/actions/runs/1/job/1' },
      { name: 'test', state: 'failure', url: 'https://github.com/o/r/actions/runs/1/job/2' },
    ]);
    await h.pusher.sweep();
    expect(h.notices).toHaveLength(1);
    const text = h.notices[0]!;
    expect(text).toContain('CI vermelho');
    expect(text).toContain(BASE);
    expect(text).toContain('test');
    expect(text).toContain('https://github.com/o/r/actions/runs/1/job/2');
    expect(text).not.toContain('job/1');
    expect(text).toContain('Corrige o login');
    expect(text).toContain('Troca o botão');
    expect(text).toContain('t-1');
    expect(text).toContain('t-2');
    // Já avisou e parou de acompanhar este commit: outra rodada não repete.
    await h.pusher.sweep();
    expect(h.notices).toHaveLength(1);
    expect((await h.pusher.view('p')).lastGreen).toBeNull();
  });

  it('só os cards desde o último verde entram no aviso do vermelho seguinte', async () => {
    const h = await pushed();
    h.ci.status = h.status('success');
    await h.pusher.sweep();
    h.advance(PUSH_WINDOW_MS + MIN);
    h.flags.head = SHA2;
    h.ci.status = h.status('pending'); // o CI do commit novo ainda não terminou
    await h.merge('t-2', 'Troca o botão');
    h.ci.status = { ...h.status('failure', [{ name: 'test', state: 'failure', url: 'https://github.com/o/r/actions/runs/9' }]), sha: SHA2 };
    await h.pusher.sweep();
    expect(h.ci.asked.at(-1)).toBe(SHA2);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('Troca o botão');
    expect(h.notices[0]).not.toContain('Corrige o login');
  });

  it('o aviso cabe nos 500 caracteres da Caixa mesmo com muitos cards compridos, e diz quantos ficaram de fora', async () => {
    const h = await harness();
    h.ci.status = h.status('pending', [{ name: 'test', state: 'pending', url: null }]); // cada push tem o seu CI rodando
    for (let i = 0; i < 30; i++) {
      h.advance(PUSH_WINDOW_MS + MIN);
      await h.merge(`t-${i}`, `Um título bem comprido de card número ${i} ${'x'.repeat(150)}`);
    }
    h.ci.status = h.status('failure', [{ name: 'test', state: 'failure', url: 'https://github.com/o/r/actions/runs/9' }]);
    await h.pusher.sweep();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]!.length).toBeLessThanOrEqual(500);
    expect(h.notices[0]).toMatch(/e mais \d+/);
  });

  it('sem nenhuma checagem em 10 min: aviso de "sem CI para este branch", uma vez só; antes disso, espera', async () => {
    const h = await pushed();
    h.advance(NO_CI_MS - MIN);
    await h.pusher.sweep();
    expect(h.notices).toEqual([]);
    expect((await h.pusher.view('p')).watching).not.toBeNull();
    h.advance(2 * MIN);
    await h.pusher.sweep();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/nenhuma checagem/);
    expect((await h.pusher.view('p')).watching).toBeNull();
    await h.pusher.sweep();
    expect(h.notices).toHaveLength(1);
  });

  it('checagem que existe e não termina: espera até 30 min e então avisa (não confunde com "sem CI")', async () => {
    const h = await pushed();
    h.ci.status = h.status('pending', [{ name: 'test', state: 'pending', url: null }]);
    h.advance(NO_CI_MS + 5 * MIN);
    await h.pusher.sweep();
    expect(h.notices).toEqual([]);
    expect((await h.pusher.view('p')).watching).not.toBeNull();
    h.advance(STUCK_MS);
    await h.pusher.sweep();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/não terminou/);
    expect((await h.pusher.view('p')).watching).toBeNull();
  });

  it('sem acesso ao GitHub (adaptador indisponível): espera 10 min (pode ser passageiro) e então avisa que não dá para acompanhar, com o motivo', async () => {
    const h = await pushed();
    h.ci.status = { ...h.status('unavailable'), reason: 'sem acesso ao repositório no GitHub (o gh está logado nesta máquina?)' };
    await h.pusher.sweep();
    expect(h.notices).toEqual([]);
    expect((await h.pusher.view('p')).watching).not.toBeNull();
    h.advance(UNAVAILABLE_MS);
    await h.pusher.sweep();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/Não dá para acompanhar/);
    expect(h.notices[0]).toContain('o gh está logado');
    expect((await h.pusher.view('p')).watching).toBeNull();
  });
});

describe('o lote e o resultado nos cards', () => {
  it('só o card mesclado sem teste na máquina entra no lote; o verde anota nos cards do lote', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.advance(MIN);
    await h.merge('t-2'); // testado na máquina: fica fora do lote
    h.ci.status = h.status('success');
    await h.pusher.sweep();
    expect(h.notes).toEqual([{ ids: ['t-1'], note: expect.stringContaining('verde') }]);
    expect(h.proofs).toEqual([]);
  });

  it('push novo na mesma ref antes do resultado (o GitHub cancela o run anterior): os cards do lote passam para o novo', async () => {
    const h = await harness();
    h.ci.status = h.status('pending', [{ name: 'test', state: 'pending', url: null }]);
    await h.mergeCi('t-1');
    h.advance(PUSH_WINDOW_MS + MIN);
    h.flags.head = SHA2;
    await h.mergeCi('t-2');
    expect(h.pushes).toHaveLength(2);
    h.ci.status = { ...h.status('success'), sha: SHA2 };
    await h.pusher.sweep();
    expect(h.notes.at(-1)).toEqual({ ids: ['t-1', 't-2'], note: expect.stringContaining('verde') });
  });

  it('vermelho por falha de teste: aviso com o link (como antes), nota nos cards do lote, e o projeto continua no CI', async () => {
    const h = await harness();
    await h.mergeCi('t-1', 'Corrige o login');
    h.ci.status = h.status('failure', [{ name: 'test', state: 'failure', url: 'https://github.com/o/r/actions/runs/7' }]);
    await h.pusher.sweep();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('CI vermelho');
    expect(h.notes).toEqual([{ ids: ['t-1'], note: expect.stringContaining('CI vermelho') }]);
    expect(await h.pusher.temporary('p')).toBeNull();
    expect(h.proofs).toEqual([]);
  });
});

describe('testes locais temporários (o CI não pôde rodar)', () => {
  it('nenhuma checagem em 10 min: temporário com o motivo, aviso uma vez e a prova local dos cards do lote', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.advance(NO_CI_MS);
    await h.pusher.sweep();
    await h.settle();
    expect(await h.pusher.temporary('p')).toMatchObject({ reason: expect.stringContaining('nenhuma checagem') });
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('testa na máquina');
    expect(h.proofs).toEqual([{ ids: ['t-1'], reason: expect.stringContaining('nenhuma checagem') }]);
    expect((await h.pusher.view('p')).temporary).not.toBeNull();
  });

  it('o prazo do commit empurrado é conferido antes do push seguinte: o push novo não apaga a falta de checagem do anterior', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    await h.mergeCi('t-2'); // na mesma janela: vai no próximo push, que sai junto com o prazo vencido do primeiro
    h.advance(NO_CI_MS);
    await h.pusher.sweep();
    await h.settle();
    expect(h.pushes).toHaveLength(2);
    expect(await h.pusher.temporary('p')).toMatchObject({ reason: expect.stringContaining('nenhuma checagem') });
    expect(h.proofs).toEqual([{ ids: ['t-1'], reason: expect.stringContaining('nenhuma checagem') }]);
    expect((await h.pusher.view('p')).watching).not.toBeNull(); // o t-2 segue no acompanhamento do commit novo
  });

  it('o primeiro resultado de verdade tira o temporário (aviso de volta), sem sondagem a mais: o push do lote seguinte é a sonda', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.advance(NO_CI_MS);
    await h.pusher.sweep();
    expect(await h.pusher.temporary('p')).not.toBeNull();
    h.advance(PUSH_WINDOW_MS);
    await h.merge('t-2'); // no temporário a mescla testou na máquina, e o push continua
    expect(h.pushes).toHaveLength(2);
    h.ci.status = h.status('success');
    await h.pusher.sweep();
    expect(await h.pusher.temporary('p')).toBeNull();
    expect(h.notices.at(-1)).toContain('voltou');
  });

  it('checagem que não termina em 30 min: temporário e prova local', async () => {
    const h = await harness();
    h.ci.status = h.status('pending', [{ name: 'test', state: 'pending', url: null }]);
    await h.mergeCi('t-1');
    h.advance(STUCK_MS);
    await h.pusher.sweep();
    await h.settle();
    expect(await h.pusher.temporary('p')).toMatchObject({ reason: expect.stringContaining('não terminou') });
    expect(h.proofs.map((p) => p.ids)).toEqual([['t-1']]);
  });

  it('CI que não rodou até o fim (cancelado, tempo esgotado): temporário, prova local, e NÃO é aviso de vermelho', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.flags.diag = { kind: 'not-run', reason: 'o CI não rodou até o fim (timed_out)' };
    h.ci.status = h.status('failure', [{ name: 'test', state: 'failure', url: null, conclusion: 'timed_out' }]);
    await h.pusher.sweep();
    await h.settle();
    expect(h.notices.join('\n')).not.toContain('CI vermelho');
    expect(await h.pusher.temporary('p')).toMatchObject({ reason: expect.stringContaining('timed_out') });
    expect(h.proofs.map((p) => p.ids)).toEqual([['t-1']]);
  });

  it('cobrança do GitHub Actions: o projeto e os repositórios PRIVADOS da mesma conta testam local; o público não; o resultado de um privado tira a conta', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.flags.diag = { kind: 'billing', reason: 'o GitHub não rodou o CI por cobrança' };
    h.ci.status = h.status('failure', [{ name: 'test', state: 'failure', url: null, conclusion: 'failure' }]);
    await h.pusher.sweep();
    expect(await h.pusher.temporary('p')).toMatchObject({ reason: expect.stringContaining('cobrança') });
    // Outro projeto da mesma conta (o repoOf falso é o mesmo `o/r`), sem estado próprio.
    expect(await h.pusher.temporary('q')).toMatchObject({ reason: expect.stringContaining('conta o') });
    h.flags.private = false;
    expect(await h.pusher.temporary('q')).toBeNull();
    h.flags.private = true;
    // Sobrevive ao reinício.
    expect(await h.make().temporary('q')).not.toBeNull();

    h.advance(PUSH_WINDOW_MS);
    h.ci.status = h.status('success');
    await h.merge('t-2'); // o push sai e o CI do commit novo já responde
    expect(await h.pusher.temporary('p')).toBeNull();
    expect(await h.pusher.temporary('q')).toBeNull();
  });

  it('CI ilegível por 10 min: temporário e prova local', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.ci.status = { ...h.status('unavailable'), reason: 'não consegui falar com o GitHub' };
    h.advance(UNAVAILABLE_MS);
    await h.pusher.sweep();
    await h.settle();
    expect(await h.pusher.temporary('p')).toMatchObject({ reason: expect.stringContaining('não consegui falar com o GitHub') });
    expect(h.proofs.map((p) => p.ids)).toEqual([['t-1']]);
  });

  it('push recusado (sem credencial): UM aviso só (com o temporário), e o lote recebe a prova local', async () => {
    const h = await harness({ push: () => new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled") });
    await h.mergeCi('t-1');
    await h.settle();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('gh auth login');
    expect(h.notices[0]).toContain('testa na máquina');
    expect(await h.pusher.temporary('p')).not.toBeNull();
    expect(h.proofs.map((p) => p.ids)).toEqual([['t-1']]);
  });

  it('sem rede por mais de 20 min: o lote recebe a prova local e o projeto testa local; o push segue tentando', async () => {
    const h = await harness({ push: () => new Error('fatal: unable to access https://github.com/o/r.git/: Could not resolve host: github.com') });
    await h.mergeCi('t-1');
    expect(await h.pusher.temporary('p')).toBeNull();
    h.advance(PUSH_WINDOW_MS);
    await h.pusher.sweep();
    expect(await h.pusher.temporary('p')).toBeNull();
    h.advance(PUSH_FALLBACK_MS - PUSH_WINDOW_MS);
    await h.pusher.sweep();
    await h.settle();
    expect(await h.pusher.temporary('p')).toMatchObject({ reason: expect.stringContaining('20 minutos') });
    expect(h.proofs.map((p) => p.ids)).toEqual([['t-1']]);
    expect((await h.pusher.view('p')).pending).toBe(true);
  });

  it('prova local vermelha: aviso ao dono com os cards', async () => {
    const h = await harness();
    h.flags.proof = { ok: false, summary: 'FALHOU (`npx vitest run tests/a.test.ts`)' };
    await h.mergeCi('t-1');
    h.advance(NO_CI_MS);
    await h.pusher.sweep();
    await h.settle();
    expect(h.notices.at(-1)).toContain('Prova local VERMELHA');
    expect(h.notices.at(-1)).toContain('t-1');
  });

  it('a mescla decidiu pelo CI mas o push deixou de valer antes de chegar aqui: o card recebe a prova local (nunca fica sem teste)', async () => {
    const h = await harness({ on: false });
    await h.mergeCi('t-1');
    await h.merge('t-2'); // testado na máquina: nada a provar
    await h.settle();
    expect(h.pushes).toEqual([]);
    expect(h.proofs).toEqual([{ ids: ['t-1'], reason: expect.stringContaining('deixou de usar o CI') }]);
  });

  it('troca de branch com lote não empurrado: os cards do branch anterior recebem a prova local, e o verde do novo não é anotado neles', async () => {
    const h = await harness();
    h.ci.status = h.status('pending', [{ name: 'test', state: 'pending', url: null }]);
    await h.mergeCi('t-1'); // empurra release/1.5.0 e acompanha
    await h.mergeCi('t-2'); // fica no lote (janela)
    await h.pusher.afterMerge('p', { base: 'feature-b', sha: 'abc1234', taskId: 't-3', title: 'Card t-3', ci: 'ficaram para o CI' });
    await h.settle();
    expect(h.proofs).toEqual([{ ids: ['t-2'], reason: expect.stringContaining('o branch mudou') }]);
    h.advance(PUSH_WINDOW_MS);
    await h.pusher.sweep(); // empurra feature-b: o acompanhamento de release/1.5.0 (t-1) se perde, e o t-1 recebe a prova local
    await h.settle();
    expect(h.pushes.at(-1)).toContain('feature-b:refs/heads/feature-b');
    expect(h.proofs.at(-1)).toEqual({ ids: ['t-1'], reason: expect.stringContaining('o branch mudou') });
    h.ci.status = h.status('success');
    await h.pusher.sweep();
    expect(h.notes.at(-1)).toEqual({ ids: ['t-3'], note: expect.stringContaining('verde') });
  });

  it('branch padrão do origin desconhecido: não empurra (segunda trava, além do server/ciMode.ts)', async () => {
    const h = await harness({ defBranch: null });
    await h.mergeCi('t-1');
    expect(h.pushes).toEqual([]);
    expect(h.notices[0]).toContain('git remote set-head origin --auto');
  });

  it('o projeto passou a testar local (testarLocal) com o lote pendente: o push não sai e o lote recebe a prova local', async () => {
    const h = await harness();
    h.ci.status = h.status('pending', [{ name: 'test', state: 'pending', url: null }]); // o CI do primeiro lote ainda roda
    await h.mergeCi('t-1');
    h.advance(MIN);
    await h.mergeCi('t-2');
    h.flags.enabled = false;
    h.advance(PUSH_WINDOW_MS);
    await h.pusher.sweep();
    await h.settle();
    expect(h.pushes).toHaveLength(1);
    expect(h.proofs).toEqual([{ ids: ['t-2'], reason: expect.stringContaining('cancelado') }]);
  });
});

describe('o lote que muda .github/ (workflows, actions)', () => {
  it('não é empurrado sozinho (rodaria no GitHub com os segredos do repositório): aviso, temporário e prova local', async () => {
    const h = await harness();
    h.flags.workflowDiff = '.github/workflows/deploy.yml\n.github/actions/setup/action.yml\n';
    await h.mergeCi('t-1');
    await h.settle();
    expect(h.pushes).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain('.github/workflows/deploy.yml');
    expect(h.notices[0]).toMatch(/segredos/);
    expect(await h.pusher.temporary('p')).not.toBeNull();
    expect(h.proofs.map((p) => p.ids)).toEqual([['t-1']]);
    // A conferência é contra o remoto, com três pontos (só o que é daqui).
    expect(h.notices[0]).toContain('.github/actions/setup/action.yml');
    expect(h.calls.find((c) => c[0] === 'diff')).toEqual(['diff', '--name-only', `${SHA}...refs/heads/${BASE}`, '--', '.github']);
  });

  it('sem referência no remoto para comparar: não empurra (fail closed)', async () => {
    const h = await harness();
    h.flags.remoteRef = false;
    await h.mergeCi('t-1');
    expect(h.pushes).toEqual([]);
    expect(h.notices[0]).toContain('Empurre à mão');
  });

  it('a base vem do ls-remote na URL de push do origin, não do tracking local', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    expect(h.calls.find((c) => c[0] === 'ls-remote')).toEqual(['ls-remote', '--', 'https://github.com/o/r.git', `refs/heads/${BASE}`]);
    expect(h.calls.some((c) => c[0] === 'rev-parse' && c.some((a) => a.startsWith('refs/remotes/')))).toBe(false);
  });

  it('remoto sem resposta na conferência: não empurra e o lote fica para a próxima janela (sem prova local)', async () => {
    const h = await harness();
    h.flags.lsRemoteError = new Error('fatal: unable to access: Could not resolve host: github.com');
    await h.mergeCi('t-1');
    await h.settle();
    expect(h.pushes).toEqual([]);
    expect(h.proofs).toEqual([]);
    expect((await h.pusher.view('p')).pending).toBe(true);
  });
});

describe('estado e tela', () => {
  it('sobrevive ao reinício: o pendente sai e o commit em acompanhamento continua com o servidor novo', async () => {
    const h = await harness({ push: () => new Error('Could not resolve host: github.com') });
    await h.merge('t-1', 'Card um');
    expect((await h.pusher.view('p')).pending).toBe(true);

    h.flags.push = undefined;
    const second = h.make();
    h.advance(PUSH_WINDOW_MS + MIN);
    await second.sweep();
    expect(h.pushes).toHaveLength(4);
    expect(await second.view('p')).toMatchObject({ pending: false, watching: { sha: SHA, branch: BASE }, cardsSinceGreen: 1 });

    const third = h.make();
    h.ci.status = h.status('failure', [{ name: 'test', state: 'failure', url: 'https://github.com/o/r/actions/runs/3' }]);
    await third.sweep();
    expect(h.notices.at(-1)).toContain('Card um');
  });

  it('estado ilegível no disco: recomeça sem lançar', async () => {
    const h = await harness();
    await fs.writeFile(path.join(h.stateDir, 'p.json'), '{ quebrado');
    await h.merge('t-1');
    expect(h.pushes).toHaveLength(1);
  });

  it('a tela: marca, origin no GitHub e workflows', async () => {
    const dir = await tmp('myco-cipush-proj-');
    await fs.mkdir(path.join(dir, '.github', 'workflows'), { recursive: true });
    await fs.writeFile(path.join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\n');
    const h = await harness({ projectPath: async () => dir });
    expect(await h.pusher.view('p')).toMatchObject({ enabled: true, github: true, workflows: true, pending: false, lastPushAt: null, lastGreen: null, watching: null, cardsSinceGreen: 0 });
    h.flags.remote = false;
    h.flags.enabled = false;
    expect(await h.pusher.view('p')).toMatchObject({ enabled: false, github: false });
  });
});

describe('o CI por card no quadro (cardStates e withCiState)', () => {
  const RUN = 'https://github.com/o/r/actions/runs/7';
  const task = (id: string): Task => ({ id, title: id }) as Task;

  it('aguardando push: mesclado dentro da janela do push anterior; o card do push anterior está rodando', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.advance(MIN);
    await h.mergeCi('t-2');
    expect(h.pushes).toHaveLength(1);
    const s = await h.pusher.cardStates('p');
    expect(s.get('t-2')).toEqual({ state: 'queued', at: expect.any(String) });
    expect(s.get('t-1')).toMatchObject({ state: 'running', sha: SHA });
  });

  it('rodando: empurrado e sem resultado, com o link da checagem que o acompanhamento já leu', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    expect((await h.pusher.cardStates('p')).get('t-1')).toEqual({ state: 'running', sha: SHA, at: expect.any(String) }); // o GitHub ainda não mostrou checagem
    h.ci.status = h.status('pending', [{ name: 'test', state: 'pending', url: RUN }]);
    await h.pusher.sweep();
    expect((await h.pusher.cardStates('p')).get('t-1')).toEqual({ state: 'running', sha: SHA, url: RUN, at: expect.any(String) });
  });

  it('verde: o resultado fica no card depois que o acompanhamento termina', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.ci.status = h.status('success', [{ name: 'test', state: 'success', url: RUN }]);
    await h.pusher.sweep();
    expect((await h.pusher.view('p')).watching).toBeNull();
    expect((await h.pusher.cardStates('p')).get('t-1')).toEqual({ state: 'success', sha: SHA, url: RUN, at: expect.any(String) });
  });

  it('vermelho por falha de teste: o link é o da checagem que falhou; o CI que não rodou (cancelado) vira infra', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.ci.status = h.status('failure', [
      { name: 'lint', state: 'success', url: 'https://github.com/o/r/actions/runs/7/job/1' },
      { name: 'test', state: 'failure', url: 'https://github.com/o/r/actions/runs/7/job/2' },
    ]);
    await h.pusher.sweep();
    expect((await h.pusher.cardStates('p')).get('t-1')).toMatchObject({ state: 'failure', url: 'https://github.com/o/r/actions/runs/7/job/2' });

    h.advance(PUSH_WINDOW_MS + MIN);
    h.flags.head = SHA2;
    h.flags.diag = { kind: 'not-run', reason: 'o run foi cancelado' };
    await h.mergeCi('t-2');
    h.ci.status = { ...h.status('failure', [{ name: 'test', state: 'failure', url: RUN }]), sha: SHA2 };
    await h.pusher.sweep();
    const s = await h.pusher.cardStates('p');
    expect(s.get('t-2')).toMatchObject({ state: 'infra', sha: SHA2 });
    expect(s.get('t-1')).toMatchObject({ state: 'failure' }); // o resultado do card anterior não muda
  });

  it('CI que não respondeu a tempo (sem checagem em 10 min) também vira infra', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.advance(NO_CI_MS);
    await h.pusher.sweep();
    expect((await h.pusher.cardStates('p')).get('t-1')).toMatchObject({ state: 'infra' });
  });

  it('card sem CI (testado na máquina, desconhecido ou lote que caiu na prova local): sem campo; a lista sem estado sai igual', async () => {
    const h = await harness();
    await h.merge('t-local');
    h.ci.status = h.status('success');
    await h.pusher.sweep();
    const s = await h.pusher.cardStates('p');
    expect(s.size).toBe(0);
    const list = [task('t-local'), task('t-x')];
    expect(withCiState(list, s)).toBe(list);
    expect(withCiState(null, s)).toBeNull();
    // O lote que não vai ao CI (o push foi cancelado) recebe a prova local e não fica com estado.
    h.flags.enabled = false;
    await h.mergeCi('t-2');
    expect((await h.pusher.cardStates('p')).has('t-2')).toBe(false);
    const withState = withCiState(list, new Map([['t-x', { state: 'queued' as const, at: 'agora' }]]))!;
    expect(withState[0]).toBe(list[0]);
    expect(withState[1]).toEqual({ id: 't-x', title: 't-x', ci: { state: 'queued', at: 'agora' } });
    expect('ci' in list[1]!).toBe(false); // o card lido não é alterado no lugar
  });

  it('o card mesclado de novo: o resultado do run anterior sai e ele volta a aguardar o push', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.ci.status = h.status('success');
    await h.pusher.sweep();
    expect((await h.pusher.cardStates('p')).get('t-1')?.state).toBe('success');
    h.advance(MIN);
    await h.mergeCi('t-1');
    expect((await h.pusher.cardStates('p')).get('t-1')).toEqual({ state: 'queued', at: expect.any(String) });
  });

  it('o resultado sobrevive ao reinício (o estado vem do arquivo do projeto)', async () => {
    const h = await harness();
    await h.mergeCi('t-1');
    h.ci.status = h.status('failure', [{ name: 'test', state: 'failure', url: RUN }]);
    await h.pusher.sweep();
    const again = h.make();
    expect((await again.cardStates('p')).get('t-1')).toMatchObject({ state: 'failure', sha: SHA, url: RUN });
  });

  it('ler o estado não chama o GitHub, o git nem o repoOf (só a memória do acompanhamento)', async () => {
    let repoCalls = 0;
    const h = await harness({ repoOf: async () => (repoCalls++, { owner: 'o', repo: 'r' }) });
    await h.mergeCi('t-1');
    const calls = h.calls.length;
    const asked = h.ci.asked.length;
    const repo = repoCalls;
    for (let i = 0; i < 5; i++) await h.pusher.cardStates('p');
    expect(h.calls).toHaveLength(calls);
    expect(h.ci.asked).toHaveLength(asked);
    expect(repoCalls).toBe(repo);
  });
});