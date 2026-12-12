import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureCardWorktree } from '../server/cardWorktree';
import { FLAKY_MAX, readFlaky, recordFlaky } from '../server/flakyTests';
import { ensureWorktree } from '../server/staff/worktree';
import { isAlive } from '../server/chat/registry';
import { CodeError, mergeCode, runMergeTests, singleVitestRun, type CodePlace, type TestExec } from '../server/taskCode';
import { ISOLATED_MAX, retryFailedOnce } from '../server/testFailures';
import type { TestRun } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-49bd89: teste vermelho na mescla roda de novo UMA vez só os arquivos que falharam, no mesmo checkout e na mesma vez da fila; passou: a mescla conclui e os ids vão para o card e para a lista
// de instáveis; falhou de novo ou sem lista de arquivos: a mescla devolve como sempre. O runner de testes é falso (`TestExec`); git e worktrees são de verdade.

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-flaky-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home'); // a mescla roda pela fila de validação pesada da máquina: uma só deste arquivo
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const IDS = ['tests/a.test.ts > grupo > primeiro', 'tests/a.test.ts > grupo > segundo'];
let seq = 0;

/** Projeto git com vitest e dois testes (`tests/a.test.ts`, `tests/b.test.ts`) sobre `src.ts`. */
async function repo(name: string, test = 'vitest run') {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test }, devDependencies: { vitest: '^5.1.0' } }));
  await fs.writeFile(path.join(dir, 'src.ts'), 'export const x = 1;\n');
  await fs.writeFile(path.join(dir, 'tests', 'a.test.ts'), "import { it } from 'vitest';\nit('a', () => {});\n");
  await fs.writeFile(path.join(dir, 'tests', 'b.test.ts'), "import { it } from 'vitest';\nit('b', () => {});\n");
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');
  return dir;
}

const run = (over: Partial<TestRun> = {}): TestRun => ({ command: 'npm test', ok: false, output: 'saída', ms: 10, at: '2026-11-26T12:00:00Z', ...over });
/** A rodada vermelha que o vitest daria: 2 testes de `tests/a.test.ts` (4 arquivos no total). */
const red = (over: Partial<TestRun> = {}): TestRun =>
  run({ exitCode: 1, files: 4, counts: { passed: 8, failed: 2, total: 10 }, failedFiles: [{ file: 'tests/a.test.ts', failed: 2 }], failureIds: IDS, ...over });
const green = (over: Partial<TestRun> = {}): TestRun => run({ ok: true, exitCode: 0, files: 1, counts: { passed: 2, failed: 0, total: 2 }, output: '', ...over });

/** Um `TestExec` falso: a chamada n (1, 2…) devolve `script(n, command)`; guarda o que foi pedido. */
function fakeExec(script: (n: number, command: string) => TestRun | Promise<TestRun>) {
  const calls: Array<{ dir: string; command: string; timeoutMs: number; held: string | null }> = [];
  const exec: TestExec = async (dir, command, timeoutMs, held) => {
    calls.push({ dir, command, timeoutMs, held });
    return { ...(await script(calls.length, command)), command };
  };
  return { exec, calls };
}

describe('retryFailedOnce: só com prova, uma vez', () => {
  it('passou na repetição (leu exatamente os arquivos pedidos): devolve a repetição e os ids da 1ª rodada; o comando é só os arquivos', async () => {
    const dir = await repo('r-passa');
    const asked: string[] = [];
    const out = await retryFailedOnce(dir, red(), async (c) => (asked.push(c), green()));
    expect(asked).toEqual(['npm test -- tests/a.test.ts']);
    expect(out?.ids).toEqual(IDS);
    expect(out?.run.ok).toBe(true);
  });

  it('a rodada dos relacionados (`vitest related`) repete com `vitest run <arquivos>`, nunca com o related nem a suíte inteira', async () => {
    const dir = await repo('r-related');
    const asked: string[] = [];
    await retryFailedOnce(dir, red({ command: 'npx vitest related src.ts --run --passWithNoTests --maxWorkers=2' }), async (c) => (asked.push(c), green()));
    expect(asked).toEqual(['npx vitest run tests/a.test.ts --maxWorkers=2']);
  });

  it('sem id lido de um arquivo (lista cortada no teto), o arquivo vira o id', async () => {
    const dir = await repo('r-sem-id');
    const out = await retryFailedOnce(dir, red({ failureIds: undefined }), async () => green());
    expect(out?.ids).toEqual(['tests/a.test.ts']);
  });

  it.each([
    ['falhou de novo', () => red({ files: 1 }), 1],
    ['a repetição leu outro número de arquivos (filtro casou mais de um)', () => green({ files: 2 }), 1],
    ['a repetição não imprimiu "Test Files" (saída ilegível)', () => green({ files: undefined }), 1],
    ['a repetição cortada no tempo', () => red({ timedOut: true, limitMs: 1000 }), 1],
  ])('%s: null (a mescla devolve como sempre)', async (_why, again, calls) => {
    const dir = await repo(`r-nao-${++seq}`);
    let n = 0;
    expect(await retryFailedOnce(dir, red(), async () => (n++, again()))).toBeNull();
    expect(n).toBe(calls);
  });

  it.each([
    ['sem lista de arquivos (outro executor, saída que não é do vitest)', () => red({ failedFiles: undefined, counts: undefined, files: undefined })],
    ['mais falhas do que a lista conta (erro fora de teste)', () => red({ counts: { passed: 8, failed: 3, total: 11 } })],
    ['sem contagem de testes', () => red({ counts: undefined })],
    ['rodada cortada no tempo', () => red({ timedOut: true, limitMs: 1000 })],
    ['rodada cancelada', () => red({ aborted: true })],
    ['o comando não abriu', () => red({ spawnFailed: true })],
    ['arquivo que falhou não existe mais', () => red({ failedFiles: [{ file: 'tests/sumiu.test.ts', failed: 2 }] })],
    ['comando que não é vitest (composer)', () => red({ command: 'composer test' })],
    ['a rodada já passou', () => green()],
  ])('%s: nem roda a repetição', async (_why, first) => {
    const dir = await repo(`n-${++seq}`);
    let n = 0;
    expect(await retryFailedOnce(dir, first(), async () => (n++, green()))).toBeNull();
    expect(n).toBe(0);
  });

  it(`passou de ${ISOLATED_MAX} arquivos com falha: não repete (viraria a suíte)`, async () => {
    const dir = await repo('r-muitos');
    const failedFiles = Array.from({ length: ISOLATED_MAX + 1 }, (_, i) => ({ file: `tests/a${i}.test.ts`, failed: 1 }));
    for (const f of failedFiles) await fs.writeFile(path.join(dir, f.file), 'export {};\n');
    let n = 0;
    expect(await retryFailedOnce(dir, red({ failedFiles, counts: { passed: 1, failed: failedFiles.length, total: 20 } }), async () => (n++, green()))).toBeNull();
    expect(n).toBe(0);
  });

  it('o `test` do projeto que não é vitest simples (`npm test` com outro script): não dá para rodar só os arquivos', async () => {
    const dir = await repo('r-script', 'node tools/test.js');
    let n = 0;
    expect(await retryFailedOnce(dir, red(), async () => (n++, green()))).toBeNull();
    expect(n).toBe(0);
  });

  it('a repetição que lança: null', async () => {
    const dir = await repo('r-lanca');
    expect(await retryFailedOnce(dir, red(), async () => Promise.reject(new Error('caiu')))).toBeNull();
  });
});

describe('runMergeTests: a repetição na mesma vez da fila', () => {
  it('as duas rodadas levam a MESMA chave da trava (a trava não solta entre elas); a repetição usa o prazo curto; `retry: false` não repete', async () => {
    const dir = await repo('q-mesma-vez');
    const a = fakeExec((n) => (n === 1 ? red() : green()));
    const out = await runMergeTests(dir, 'npm test', { exec: a.exec });
    expect(out).toMatchObject({ flaky: IDS, retried: true, run: { ok: true, flaky: IDS } });
    expect(a.calls).toHaveLength(2);
    expect(a.calls[0]!.held).toBeTruthy();
    expect(a.calls[1]!.held).toBe(a.calls[0]!.held);
    expect(a.calls[1]!.timeoutMs).toBeLessThan(a.calls[0]!.timeoutMs);

    const b = fakeExec(() => red());
    expect(await runMergeTests(dir, 'npm test', { exec: b.exec, retry: false })).toMatchObject({ flaky: [], retried: false, run: { ok: false } });
    expect(b.calls).toHaveLength(1);
  });
});

describe('runMergeTests com o exec de verdade: a folga pós-resumo vale só para UMA chamada do vitest (como o `runTests`)', () => {
  const GREEN = ['" Test Files  3 passed (3)"', '"      Tests  40 passed (40)"', '"   Start at  10:00:00"', '"   Duration  1.5s"'].join(' ');
  const node = `"${process.execPath}"`;
  const bin = process.platform === 'win32' ? 'node_modules\\.bin\\vitest.cmd' : './node_modules/.bin/vitest';
  let dir: string;
  beforeAll(async () => {
    dir = path.join(root, 'grace');
    await fs.mkdir(path.join(dir, 'node_modules', '.bin'), { recursive: true });
    // Um "vitest" que imprime o resumo verde (o que vem em argv) e fica vivo, como o vitest com handle aberto; o `.cmd` e o script de Unix chamam o mesmo arquivo.
    await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'vitest.js'), "console.log(process.pid); for (const l of process.argv.slice(2)) console.log(l); setInterval(() => {}, 1000);\n");
    await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'vitest.cmd'), '@node "%~dp0vitest.js" %*\r\n');
    await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexec node "$(dirname "$0")/vitest.js" "$@"\n', { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'resumo-ok.js'), 'for (const l of process.argv.slice(2)) console.log(l);\n');
    await fs.writeFile(path.join(dir, 'silencio.js'), "require('fs').writeFileSync('silencio.pid', String(process.pid)); setInterval(() => {}, 1000);\n");
  });

  it('uma chamada do vitest que imprime o resumo verde e não sai: encerrada pela folga e vale pelo resumo (ok)', async () => {
    const out = await runMergeTests(dir, `${bin} run ${GREEN}`, { timeoutMs: 60_000, graceMs: 500, retry: false });
    expect(out.run).toMatchObject({ ok: true, endedAfterSummary: true, files: 3, counts: { passed: 40, failed: 0, total: 40 } });
    expect(out.run.timedOut).toBeUndefined();
  }, 60_000);

  it('comando encadeado (`vitest … && outra etapa`): sem folga. O resumo verde não vale, e a 2ª etapa viva é cortada no limite como tempo esgotado, nunca como ok', async () => {
    const pidFile = path.join(dir, 'silencio.pid');
    await fs.rm(pidFile, { force: true });
    const out = await runMergeTests(dir, `${node} resumo-ok.js ${GREEN} && ${node} silencio.js`, { timeoutMs: 4000, graceMs: 500, retry: false });
    expect(out.run).toMatchObject({ ok: false, timedOut: true, limitMs: 4000 });
    expect(out.run.endedAfterSummary).toBeUndefined();
    const pid = Number(await fs.readFile(pidFile, 'utf8'));
    try {
      for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
      expect(isAlive(pid), 'o corte no limite devia ter levado a 2ª etapa').toBe(false);
    } finally {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 60_000);

  it('`npm test` com `posttest` no package.json: sem folga (o npm roda a etapa depois do vitest)', async () => {
    const d = path.join(root, 'grace-posttest');
    await fs.mkdir(d, { recursive: true });
    await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run', posttest: 'node x.js' } }));
    expect(await singleVitestRun(d, 'npm test')).toBe(false);
    await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    expect(await singleVitestRun(d, 'npm test')).toBe(true);
    expect(await singleVitestRun(d, 'npx vitest related src.ts --run --passWithNoTests --maxWorkers=2')).toBe(true);
    expect(await singleVitestRun(d, 'npx vitest run && npx tsc --noEmit')).toBe(false);
  });
});

describe('mergeCode: teste instável na mescla', () => {
  /** A worktree do funcionário com uma mudança em `src.ts` (os testes da mescla serão os `related`). */
  async function worktreePlace(name: string) {
    const dir = await repo(name);
    const wt = await ensureWorktree(dir, 'ana-1');
    await fs.writeFile(path.join(wt.path, 'src.ts'), 'export const x = 2;\n');
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: 'myco/ana-1' };
    return { dir, place };
  }

  it('falha que passa na repetição: a mescla conclui e devolve os testes instáveis; a repetição roda uma vez, só o arquivo que falhou, na pasta da mescla', async () => {
    const { dir, place } = await worktreePlace('m-passa');
    const fake = fakeExec((n) => (n === 1 ? red() : green()));
    const merged = await mergeCode(dir, place, 'Tarefa', { wholeBranch: true, exec: fake.exec });
    expect(merged.flaky).toEqual(IDS);
    expect(merged.tests).toMatchObject({ ok: true, flaky: IDS });
    expect(fake.calls.map((c) => c.command)).toEqual(['npx vitest related src.ts --run --passWithNoTests --maxWorkers=2', 'npx vitest run tests/a.test.ts --maxWorkers=2']);
    expect(new Set(fake.calls.map((c) => path.resolve(c.dir))).size).toBe(1);
    expect(path.resolve(fake.calls[0]!.dir)).toBe(path.resolve(dir));
    expect(await fs.readFile(path.join(dir, 'src.ts'), 'utf8')).toBe('export const x = 2;\n');
    expect(git(dir, 'log', '-1', '--format=%s')).toBe('Merge myco/ana-1: Tarefa');
  });

  it('sem falha: nenhuma repetição e `flaky` ausente', async () => {
    const { dir, place } = await worktreePlace('m-verde');
    const fake = fakeExec(() => green());
    const merged = await mergeCode(dir, place, 'Tarefa', { wholeBranch: true, exec: fake.exec });
    expect(merged.flaky).toBeUndefined();
    expect(fake.calls).toHaveLength(1);
  });

  it('falha que repete: nada é mesclado, o erro leva a saída da 1ª rodada (como hoje) e a repetição foi uma só', async () => {
    const { dir, place } = await worktreePlace('m-repete');
    const before = git(dir, 'rev-parse', 'HEAD');
    // 1ª rodada, repetição e a conferência no principal sem o card (t-e7a5a6): passa lá, então a falha é do card.
    const fake = fakeExec((n) => (n === 1 ? red({ output: 'saída da 1ª rodada' }) : n === 2 ? red({ files: 1, output: 'saída da repetição' }) : green()));
    const err = await mergeCode(dir, place, 'Tarefa', { wholeBranch: true, exec: fake.exec }).catch((e: CodeError) => e);
    expect(err).toBeInstanceOf(CodeError);
    expect((err as CodeError).code).toBe('tests-failed');
    expect((err as CodeError).tests).toMatchObject({ ok: false, output: 'saída da 1ª rodada' });
    expect((err as CodeError).tests?.flaky).toBeUndefined();
    expect(fake.calls).toHaveLength(3);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(dir, 'status', '--porcelain', '--', '.', ':(exclude).myco')).toBe('');
  });

  it('saída sem lista de arquivos: devolve como hoje, sem repetição', async () => {
    const { dir, place } = await worktreePlace('m-sem-lista');
    const fake = fakeExec(() => red({ failedFiles: undefined, failureIds: undefined, counts: undefined, files: undefined, output: 'Error: algo quebrou' }));
    const err = await mergeCode(dir, place, 'Tarefa', { wholeBranch: true, exec: fake.exec }).catch((e: CodeError) => e);
    expect((err as CodeError).code).toBe('tests-failed');
    expect((err as CodeError).tests?.output).toBe('Error: algo quebrou');
    expect(fake.calls).toHaveLength(1);
    expect(git(dir, 'status', '--porcelain', '--', '.', ':(exclude).myco')).toBe('');
  });
});

describe('mergeCode da worktree de um card: a junção', () => {
  /** O card `t-flaky1` com uma mudança em `src.ts` já commitada na worktree dele. */
  async function cardPlace(name: string) {
    const dir = await repo(name);
    const wt = await ensureCardWorktree(dir, 't-flaky1');
    await fs.writeFile(path.join(wt.path, 'src.ts'), 'export const x = 2;\n');
    git(wt.path, 'add', 'src.ts');
    git(wt.path, 'commit', '-qm', 'entrega');
    const place: CodePlace = { where: 'worktree', path: wt.path, branch: wt.branch, card: true };
    return { dir, place, sha: git(wt.path, 'rev-parse', 'HEAD') };
  }

  it('falha que passa na repetição: junta o card, devolve os instáveis, repete uma vez na worktree do card', async () => {
    const { dir, place, sha } = await cardPlace('c-passa');
    const fake = fakeExec((n) => (n === 1 ? red() : green()));
    const merged = await mergeCode(dir, place, 'Card', { upTo: sha, exec: fake.exec });
    expect(merged.flaky).toEqual(IDS);
    expect(fake.calls).toHaveLength(2);
    expect(new Set(fake.calls.map((c) => path.resolve(c.dir)))).toEqual(new Set([path.resolve(place.path)]));
    expect(await fs.readFile(path.join(dir, 'src.ts'), 'utf8')).toBe('export const x = 2;\n');
  });

  it('falha que repete: devolve como hoje e o principal não muda', async () => {
    const { dir, place, sha } = await cardPlace('c-repete');
    const before = git(dir, 'rev-parse', 'HEAD');
    const fake = fakeExec((n) => (n === 1 ? red() : n === 2 ? red({ files: 1 }) : green())); // a 3ª: o principal sem o card passa (a falha é do card)
    await expect(mergeCode(dir, place, 'Card', { upTo: sha, exec: fake.exec })).rejects.toMatchObject({ code: 'tests-failed' });
    expect(fake.calls).toHaveLength(3);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('o principal anda durante os testes: a nova rodada NÃO ganha outra repetição (uma por mescla)', async () => {
    const { dir, place, sha } = await cardPlace('c-uma-so');
    const fake = fakeExec(async (n) => {
      // Dentro da rodada 1 (depois da repetição) o dono commita no principal: a junção refaz a atualização e os testes.
      if (n === 2) {
        await fs.writeFile(path.join(dir, 'outro.txt'), 'x\n');
        git(dir, 'add', 'outro.txt');
        git(dir, 'commit', '-qm', 'o dono commitou');
        return green();
      }
      return red();
    });
    await expect(mergeCode(dir, place, 'Card', { upTo: sha, exec: fake.exec })).rejects.toMatchObject({ code: 'tests-failed' });
    // rodada 1: vermelho + repetição (passa); o principal anda; rodada 2: vermelho, sem segunda repetição, e a conferência no principal (não conclusiva: a saída padrão do `red()` leu 4 arquivos).
    expect(fake.calls).toHaveLength(4);
  });
});

describe('a lista de testes instáveis do projeto', () => {
  it('registra o teste, conta as vezes, sobe o repetido para o fim e lê de volta; só em projeto com .myco', async () => {
    const dir = await repo('l-lista');
    await recordFlaky(dir, IDS, 't-1');
    await recordFlaky(dir, [IDS[0]!, 'tests/b.test.ts'], 't-2');
    const list = await readFlaky(dir);
    expect(list.map((e) => [e.id, e.file, e.count, e.task])).toEqual([
      [IDS[1], 'tests/a.test.ts', 1, 't-1'],
      [IDS[0], 'tests/a.test.ts', 2, 't-2'],
      ['tests/b.test.ts', 'tests/b.test.ts', 1, 't-2'],
    ]);
    expect(list[1]!.first <= list[1]!.last).toBe(true);

    const plain = path.join(root, 'l-sem-myco');
    await fs.mkdir(plain, { recursive: true });
    await recordFlaky(plain, IDS);
    expect(await readFlaky(plain)).toEqual([]);
  });

  it(`guarda só os ${FLAKY_MAX} mais recentes; arquivo torto vira lista vazia e a gravação refaz`, async () => {
    const dir = await repo('l-teto');
    await recordFlaky(dir, Array.from({ length: FLAKY_MAX + 5 }, (_, i) => `tests/t${i}.test.ts > x`));
    const list = await readFlaky(dir);
    expect(list).toHaveLength(FLAKY_MAX);
    expect(list.at(-1)!.id).toBe(`tests/t${FLAKY_MAX + 4}.test.ts > x`);
    await fs.writeFile(path.join(dir, '.myco', 'flaky-tests.json'), '{ torto');
    expect(await readFlaky(dir)).toEqual([]);
    await recordFlaky(dir, IDS);
    expect(await readFlaky(dir)).toHaveLength(2);
  });
});
