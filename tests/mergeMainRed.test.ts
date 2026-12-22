import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { withBase } from '../server/baseCheckout';
import { ensureCardWorktree } from '../server/cardWorktree';
import { withHeavyLock } from '../server/heavyQueue';
import { runGit } from '../server/staff/worktree';
import { CodeError, mergeCode, runMergeTests, type CodePlace, type TestExec } from '../server/taskCode';
import { failingOnBase, rerunPlan } from '../server/testFailures';
import type { TestRun } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-e7a5a6: a mescla confere, antes de devolver o card por teste vermelho, se os testes que falharam também falham no principal SEM o card (um checkout destacado do HEAD, na mesma vez da fila).
// Falham lá também: `main-red` (a falha não é do card). Só com o card (ou sem prova): `tests-failed`, como sempre. O runner de testes é falso (`TestExec`); git e worktrees são de verdade.

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-mainred-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home');
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const IDS = ['tests/a.test.ts > grupo > primeiro', 'tests/a.test.ts > grupo > segundo'];

async function repo(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.1.0' } }));
  await fs.writeFile(path.join(dir, 'src.ts'), 'export const x = 1;\n');
  await fs.writeFile(path.join(dir, 'tests', 'a.test.ts'), "import { it } from 'vitest';\nit('a', () => {});\n");
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');
  return dir;
}

const run = (over: Partial<TestRun> = {}): TestRun => ({ command: 'npm test', ok: false, output: 'saída', ms: 10, at: '2026-11-29T12:00:00Z', ...over });
const red = (over: Partial<TestRun> = {}): TestRun =>
  run({ exitCode: 1, files: 4, counts: { passed: 8, failed: 2, total: 10 }, failedFiles: [{ file: 'tests/a.test.ts', failed: 2 }], failureIds: IDS, ...over });
/** A rodada só do arquivo que falhou (1 arquivo lido), vermelha com os mesmos testes. */
const redOnly = (over: Partial<TestRun> = {}): TestRun => red({ files: 1, counts: { passed: 0, failed: 2, total: 2 }, ...over });
const green = (over: Partial<TestRun> = {}): TestRun => run({ ok: true, exitCode: 0, files: 1, counts: { passed: 2, failed: 0, total: 2 }, output: '', ...over });

function fakeExec(script: (n: number, command: string) => TestRun) {
  const calls: Array<{ dir: string; command: string; timeoutMs: number; held: string | null }> = [];
  const exec: TestExec = async (dir, command, timeoutMs, held) => {
    calls.push({ dir, command, timeoutMs, held });
    return { ...script(calls.length, command), command };
  };
  return { exec, calls };
}

describe('failingOnBase: só com prova', () => {
  it('a rodada da base leu os mesmos arquivos, vermelha, com os mesmos testes: os arquivos falham na base', () => {
    expect(failingOnBase(red(), ['tests/a.test.ts'], redOnly())).toEqual(['tests/a.test.ts']);
  });

  it('sem a lista de testes de um dos lados vale o arquivo', () => {
    expect(failingOnBase(red({ failureIds: undefined }), ['tests/a.test.ts'], redOnly())).toEqual(['tests/a.test.ts']);
    expect(failingOnBase(red(), ['tests/a.test.ts'], redOnly({ failureIds: undefined }))).toEqual(['tests/a.test.ts']);
  });

  it.each([
    ['a base passa', () => green()],
    ['um teste só falha com o card (a base falha em outro do mesmo arquivo)', () => redOnly({ failureIds: [IDS[0]!] })],
    ['o arquivo não existe na base (a rodada não leu nenhum arquivo)', () => redOnly({ files: undefined, failedFiles: undefined })],
    ['a base leu mais arquivos do que o pedido', () => redOnly({ files: 2 })],
    ['rodada da base cortada no tempo', () => redOnly({ timedOut: true, limitMs: 1000 })],
    ['rodada da base cancelada', () => redOnly({ aborted: true })],
    ['o comando da base nem abriu', () => redOnly({ spawnFailed: true })],
  ])('%s: a falha é do card (null)', (_why, base) => {
    expect(failingOnBase(red(), ['tests/a.test.ts'], base())).toBeNull();
  });

  it('rerunPlan: o mesmo comando da repetição, só os arquivos; sem prova (sem lista, mais falhas que a lista) não há plano', async () => {
    const dir = await repo('plano');
    expect(await rerunPlan(dir, red())).toEqual({ command: 'npm test -- tests/a.test.ts', files: ['tests/a.test.ts'] });
    expect(await rerunPlan(dir, red({ failedFiles: undefined }))).toBeNull();
    expect(await rerunPlan(dir, red({ counts: { passed: 8, failed: 3, total: 11 } }))).toBeNull();
    expect(await rerunPlan(dir, green())).toBeNull();
  });
});

describe('runMergeTests com a base: na mesma vez da fila, num checkout do principal sem o card', () => {
  it('vermelha na 1ª rodada e na repetição, e também na base: `mainRed`; a base roda só o arquivo, FORA da pasta da mescla, com a MESMA chave da trava e o prazo curto; o checkout sai depois', async () => {
    const dir = await repo('base-vermelha');
    const head = git(dir, 'rev-parse', 'HEAD');
    const fake = fakeExec((n) => (n === 1 ? red() : redOnly()));
    const out = await runMergeTests(dir, 'npm test', { exec: fake.exec, base: { projectDir: dir, sha: head } });
    expect(out.mainRed).toEqual(['tests/a.test.ts']);
    expect(out.run.ok).toBe(false);
    expect(fake.calls.map((c) => c.command)).toEqual(['npm test', 'npm test -- tests/a.test.ts', 'npm test -- tests/a.test.ts']);
    expect(path.resolve(fake.calls[2]!.dir)).toBe(path.resolve(dir, '.claude', 'worktrees', `myco-mergebase-${head.slice(0, 12)}`));
    expect(fake.calls[2]!.held).toBeTruthy();
    expect(new Set(fake.calls.map((c) => c.held)).size).toBe(1);
    expect(fake.calls[2]!.timeoutMs).toBeLessThan(fake.calls[0]!.timeoutMs);
    await expect(fs.stat(fake.calls[2]!.dir)).rejects.toThrow();
    expect(git(dir, 'worktree', 'list')).not.toMatch(/myco-(merge)?base-/);
  });

  it('R1: as provas seguram o checkout da base do MESMO commit e esperam a fila enquanto a mescla confere a base: as duas terminam, sem esperar o prazo da trava', async () => {
    const dir = await repo('base-sem-travar');
    const head = git(dir, 'rev-parse', 'HEAD');
    // Sem a conversa dona da trava no ambiente (quem roda a suíte pelo Club): senão a espera das provas pela fila é "aninhada" e não espera nada, e o teste não prova o que diz.
    const saved = { session: process.env.MYCO_SESSION_ID, held: process.env.MYCO_HEAVY_HELD };
    delete process.env.MYCO_SESSION_ID;
    delete process.env.MYCO_HEAVY_HELD;
    onTestFinished(() => {
      if (saved.session !== undefined) process.env.MYCO_SESSION_ID = saved.session;
      if (saved.held !== undefined) process.env.MYCO_HEAVY_HELD = saved.held;
    });
    let proofInside!: () => void;
    const proofIsIn = new Promise<void>((r) => (proofInside = r));
    let proof!: Promise<string>;
    const fake = fakeExec((n) => {
      // Dentro da 1ª rodada da mescla (que já segura a trava da fila), as provas entram no checkout da base do mesmo commit e pedem a fila, como `compareWithBase`.
      if (n === 1) {
        proof = withBase(dir, head, runGit, 60_000, async () => {
          proofInside();
          return withHeavyLock('npm test', async () => 'provas', { label: 'provas', leaseMs: 60_000 });
        });
      }
      return n === 1 ? red() : redOnly();
    });
    // O exec da 1ª rodada é síncrono no script; espera as provas estarem dentro do checkout antes de a mescla seguir para a repetição e a base.
    const slow: TestExec = async (d, c, t, h, s) => {
      const out = await fake.exec(d, c, t, h, s);
      if (fake.calls.length === 1) await proofIsIn;
      return out;
    };
    const done = Promise.all([runMergeTests(dir, 'npm test', { exec: slow, base: { projectDir: dir, sha: head } }), proofIsIn.then(() => proof)]);
    const out = await Promise.race([done, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('travou: mescla e provas esperam uma pela outra')), 30_000))]);
    expect(out[0].mainRed).toEqual(['tests/a.test.ts']);
    expect(out[1]).toBe('provas');
    expect(path.resolve(fake.calls[2]!.dir)).toBe(path.resolve(dir, '.claude', 'worktrees', `myco-mergebase-${head.slice(0, 12)}`));
  }, 60_000);

  it('passa na base: sem `mainRed` (a falha é do card)', async () => {
    const dir = await repo('base-verde');
    const fake = fakeExec((n) => (n === 1 ? red() : n === 2 ? redOnly() : green()));
    const out = await runMergeTests(dir, 'npm test', { exec: fake.exec, base: { projectDir: dir, sha: git(dir, 'rev-parse', 'HEAD') } });
    expect(out.mainRed).toBeUndefined();
    expect(fake.calls).toHaveLength(3);
  });

  it('a repetição passa (instável): nem confere a base', async () => {
    const dir = await repo('base-instavel');
    const fake = fakeExec((n) => (n === 1 ? red() : green()));
    const out = await runMergeTests(dir, 'npm test', { exec: fake.exec, base: { projectDir: dir, sha: git(dir, 'rev-parse', 'HEAD') } });
    expect(out.mainRed).toBeUndefined();
    expect(out.flaky).toEqual(IDS);
    expect(fake.calls).toHaveLength(2);
  });

  it('sem `base` (quem chama não pediu) ou sem lista de arquivos: não confere', async () => {
    const dir = await repo('base-sem');
    const a = fakeExec((n) => (n === 1 ? red() : redOnly()));
    expect((await runMergeTests(dir, 'npm test', { exec: a.exec })).mainRed).toBeUndefined();
    expect(a.calls).toHaveLength(2);
    const b = fakeExec(() => red({ failedFiles: undefined, failureIds: undefined, counts: undefined, files: undefined }));
    expect((await runMergeTests(dir, 'npm test', { exec: b.exec, base: { projectDir: dir, sha: git(dir, 'rev-parse', 'HEAD') } })).mainRed).toBeUndefined();
    expect(b.calls).toHaveLength(1);
  });

  it('checkout da base indisponível (commit que não existe): a falha segue sendo do card, sem lançar', async () => {
    const dir = await repo('base-indisponivel');
    const fake = fakeExec((n) => (n === 1 ? red() : redOnly()));
    const out = await runMergeTests(dir, 'npm test', { exec: fake.exec, base: { projectDir: dir, sha: '0'.repeat(40) } });
    expect(out.mainRed).toBeUndefined();
    expect(fake.calls).toHaveLength(2);
  });
});

describe('mergeCode da worktree de um card com o principal vermelho', () => {
  async function cardPlace(name: string) {
    const dir = await repo(name);
    const wt = await ensureCardWorktree(dir, 't-red001');
    await fs.writeFile(path.join(wt.path, 'src.ts'), 'export const x = 2;\n');
    git(wt.path, 'add', 'src.ts');
    git(wt.path, 'commit', '-qm', 'entrega');
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: wt.branch, card: true };
    return { dir, place, sha: git(wt.path, 'rev-parse', 'HEAD') };
  }

  it('o teste que falha também falha no principal: `main-red` com o arquivo, o commit do principal e o último commit que tocou o teste; nada é mesclado', async () => {
    const { dir, place, sha } = await cardPlace('card-vermelho');
    const before = git(dir, 'rev-parse', 'HEAD');
    const fake = fakeExec((n) => (n === 1 ? red() : redOnly()));
    const err = await mergeCode(dir, place, 'Card', { upTo: sha, exec: fake.exec }).catch((e: CodeError) => e);
    expect(err).toBeInstanceOf(CodeError);
    const e = err as CodeError;
    expect(e.code).toBe('main-red');
    expect(e.files).toEqual(['tests/a.test.ts']);
    expect(e.red).toEqual({ sha: before.slice(0, 12), files: [{ file: 'tests/a.test.ts', commit: expect.stringMatching(/^[0-9a-f]+ início$/) }] });
    expect(e.tests).toMatchObject({ ok: false });
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(before);
    expect(await fs.readFile(path.join(dir, 'src.ts'), 'utf8')).toBe('export const x = 1;\n');
    // A base é o principal ANTES do card: o checkout dela não tem a mudança do card.
    expect(path.resolve(fake.calls[2]!.dir)).toContain('myco-mergebase-');
  });

  it('passa na base: `tests-failed` como sempre', async () => {
    const { dir, place, sha } = await cardPlace('card-so-dele');
    const fake = fakeExec((n) => (n === 1 ? red() : n === 2 ? redOnly() : green()));
    await expect(mergeCode(dir, place, 'Card', { upTo: sha, exec: fake.exec })).rejects.toMatchObject({ code: 'tests-failed' });
  });
});
