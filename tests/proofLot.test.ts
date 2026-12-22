import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestRun } from '../shared/model';
import { generateProofs, proofsBlock, testsPlan, type RunFn } from '../server/deliveryProofs';
import { DIRECT_TESTS_MAX } from '../server/taskCode';
import { reductionText, shrinkTheme, themeCommand, themeOf } from '../server/testScope';
import { removeTemp } from './support/tmp';

// t-0c685a: o lote de testes da prova da entrega de um card que mexe em arquivo central. Acima do teto de testes diretos a prova já começa reduzida (o `reduced` de sempre, `TestReduction`); rodada cortada por
// tempo repete com a metade dos testes (`Task.proofWait.lot`), nunca com o mesmo lote. O comando é sempre o canônico (`themeCommand`), o mesmo que a entrega e a mescla montam.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-lot-'));
});
afterAll(() => removeTemp(root));

const write = async (dir: string, file: string, text: string) => {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), text);
};
const tr = (over: Partial<TestRun> = {}): TestRun => ({ command: 'x', ok: true, output: '', ms: 1000, at: '2026-12-14T12:00:00Z', exitCode: 0, ...over });
const testsOf = (command: string) => themeOf(command)!;

/** Um projeto com `server/core.ts` importado direto por `direct` testes (um deles `tests/core.test.ts`, de mesmo nome) e `server/leaf.ts`, importado por um só. */
async function project(name: string, direct: number): Promise<string> {
  const dir = path.join(root, name);
  await write(dir, 'package.json', JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run' } }));
  await write(dir, 'server/core.ts', 'export const core = 1;\n');
  await write(dir, 'server/leaf.ts', 'export const leaf = 1;\n');
  await write(dir, 'tests/core.test.ts', "import { core } from '../server/core';\n");
  for (let i = 0; i < direct - 1; i++) await write(dir, `tests/t${String(i).padStart(3, '0')}.test.ts`, "import { core } from '../server/core';\n");
  await write(dir, 'tests/leaf.test.ts', "import { leaf } from '../server/leaf';\n");
  return dir;
}

describe('o lote do tema: `themeCommand`, `themeOf` e `shrinkTheme`', () => {
  it('`themeOf` lê o comando canônico de volta e recusa qualquer outro (related, suíte, comando do projeto)', () => {
    const tests = ['tests/a.test.ts', 'tests/b.test.ts'];
    expect(themeCommand(tests)).toBe('npx vitest run tests/a.test.ts tests/b.test.ts --passWithNoTests --maxWorkers=2');
    expect(themeOf(themeCommand(tests))).toEqual(tests);
    expect(themeOf('npx vitest related server/a.ts --run --passWithNoTests --maxWorkers=2')).toBeNull();
    expect(themeOf('npm test')).toBeNull();
    expect(themeOf('node meu-teste.js tests/a.test.ts')).toBeNull();
    expect(themeOf('npx vitest run tests/a.test.ts; rm -rf x --passWithNoTests --maxWorkers=2')).toBeNull(); // nome que o shell interpretaria
    expect(themeOf(undefined)).toBeNull();
  });

  it('os mais ligados ao card primeiro: os que ele alterou, os de mesmo nome do arquivo alterado, o resto em ordem; nunca vazio, nunca repete', () => {
    const all = ['tests/z.test.ts', 'tests/a.test.ts', 'tests/tasks.test.ts', 'tests/mine.test.ts', 'tests/tasksRetry.test.ts', 'tests/m.test.ts'];
    const changed = ['server/tasks.ts', 'tests/mine.test.ts'];
    expect(shrinkTheme(all, changed, 3)).toEqual(['tests/mine.test.ts', 'tests/tasks.test.ts', 'tests/tasksRetry.test.ts']);
    expect(shrinkTheme(all, changed, 99)).toHaveLength(all.length);
    expect(shrinkTheme(all, changed, 0)).toHaveLength(1);
    expect(shrinkTheme([...all, ...all], changed, 99)).toHaveLength(all.length);
  });

  it('`reductionText`: o lote de arquivo central conta os testes diretos e o de retentativa diz que a rodada anterior foi cortada; o texto de sempre não muda', () => {
    expect(reductionText({ related: 300, ran: 12, cap: 100, central: [] })).not.toContain('cortada por tempo');
    const direct = reductionText({ related: 258, ran: 15, cap: 15, central: [], basis: 'direct' });
    expect(direct).toContain('REDUZIDA ao tema do card: os testes diretos do card eram 258 (teto 15) e rodaram 15; a suíte inteira fica no CI do PR.');
    expect(reductionText({ related: 258, ran: 8, cap: 15, central: [], basis: 'direct', afterCut: true })).toContain('A rodada anterior foi cortada por tempo e este lote é menor que o dela.');
  });
});

describe('critério 2: arquivo central começa pelo lote reduzido, com o motivo na prova', () => {
  it('mais testes diretos que o teto: roda os DIRECT_TESTS_MAX mais ligados, no comando canônico, e a prova leva o `reduced` (basis direct)', async () => {
    const dir = await project('central', 30);
    const plan = await testsPlan(dir, ['server/core.ts', 'tests/t003.test.ts'], {});
    expect(plan.plan.kind).toBe('run');
    const tests = testsOf((plan.plan as { command: string }).command);
    expect(tests).toHaveLength(DIRECT_TESTS_MAX);
    expect(tests.slice(0, 2)).toEqual(['tests/t003.test.ts', 'tests/core.test.ts']); // o alterado, depois o de mesmo nome
    expect(plan.plan).toMatchObject({ reduced: { related: 30, ran: DIRECT_TESTS_MAX, cap: DIRECT_TESTS_MAX, central: [], basis: 'direct' } });

    // O corte "linha de comando grande demais" (o `scopedTests` devolve a suíte inteira) não impede o lote: 400 testes diretos viram 15.
    const huge = await project('central-enorme', 400);
    const big = await testsPlan(huge, ['server/core.ts'], {});
    expect(testsOf((big.plan as { command: string }).command)).toHaveLength(DIRECT_TESTS_MAX);
    expect(big.plan).toMatchObject({ reduced: { related: 400, ran: DIRECT_TESTS_MAX } });
  }, 60_000);

  it('dentro do teto (ou arquivo folha) o lote é o de sempre, sem `reduced`', async () => {
    const dir = await project('folha', 30);
    const leaf = await testsPlan(dir, ['server/leaf.ts'], {});
    expect(leaf.plan).toEqual({ kind: 'run', command: 'npx vitest run tests/leaf.test.ts --passWithNoTests --maxWorkers=2' });
    const few = await project('poucos', DIRECT_TESTS_MAX);
    const plan = await testsPlan(few, ['server/core.ts'], {});
    expect((plan.plan as { reduced?: unknown }).reduced).toBeUndefined();
    expect(testsOf((plan.plan as { command: string }).command)).toHaveLength(DIRECT_TESTS_MAX);
  }, 60_000);

  it('`MYCO_FULL_TESTS=1` não reduz (força a suíte inteira, como sempre)', async () => {
    const dir = await project('full', 30);
    process.env.MYCO_FULL_TESTS = '1';
    try {
      expect((await testsPlan(dir, ['server/core.ts'], {})).plan).toEqual({ kind: 'run', command: 'npm test' });
    } finally {
      delete process.env.MYCO_FULL_TESTS;
    }
  }, 60_000);
});

describe('critério 1: rodada cortada por tempo não se repete com o mesmo lote', () => {
  it('`lot` encolhe o comando canônico do plano (`afterCut`), sempre menor que o cortado, os mais ligados ao card ficam', async () => {
    const dir = await project('retry', 30);
    const first = testsOf(((await testsPlan(dir, ['server/core.ts'], {})).plan as { command: string }).command);
    const lot = Math.ceil(first.length / 2);
    const second = await testsPlan(dir, ['server/core.ts'], {}, false, null, lot);
    const retry = testsOf((second.plan as { command: string }).command);
    expect(retry).toHaveLength(lot);
    expect(retry.length).toBeLessThan(first.length);
    expect(retry[0]).toBe(first[0]);
    expect(second.plan).toMatchObject({ reduced: { related: 30, ran: lot, afterCut: true, basis: 'direct' } });
    // Mesmo com um `lot` maior que o lote do plano, o lote não cresce nem se repete.
    expect(testsOf(((await testsPlan(dir, ['server/core.ts'], {}, false, null, 999)).plan as { command: string }).command).length).toBeLessThan(first.length);
  }, 60_000);

  it('sem lista de testes para encolher (related, um teste só): indisponível, sem `transient`; nunca o mesmo comando', async () => {
    const dir = path.join(root, 'sem-lote');
    await write(dir, 'package.json', JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run' } }));
    await write(dir, 'server/solto.ts', 'export {};\n');
    const plan = await testsPlan(dir, ['server/solto.ts'], {}, false, null, 4); // nenhum teste cita o arquivo: `vitest related`
    expect(plan.plan).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('não há lote menor') });
    expect((plan.plan as { transient?: string }).transient).toBeUndefined();
    const one = await project('um-teste', 2); // core.test.ts + t000 → e leaf: só o leaf importa um arquivo
    expect((await testsPlan(one, ['server/leaf.ts'], {}, false, null, 1)).plan.kind).toBe('unavailable');
  }, 60_000);

  it('o ciclo inteiro em `generateProofs`: o lote cortado vira indisponível+retido, a repetição roda a METADE, e o último (um teste só) não segura mais o card', async () => {
    const dir = await project('ciclo', 30);
    const ran: string[] = [];
    const cut: RunFn = async (_c, command) => {
      ran.push(command);
      return tr({ ok: false, exitCode: undefined, timedOut: true, limitMs: 600_000, ms: 600_000, command });
    };
    const input = { projectDir: dir, cwd: dir, changed: ['server/core.ts'], baseSha: null };
    let lot: number | undefined;
    const sizes: number[] = [];
    for (let i = 0; i < 6; i++) {
      const { proofs } = await generateProofs({ ...input, lot }, { run: cut });
      const n = testsOf(ran.at(-1)!).length;
      sizes.push(n);
      if (n < 2) {
        // Cortado num teste só: não há mais o que encolher; a prova não segura o card nem se repete.
        expect(proofs.tests.transient).toBeUndefined();
        expect(proofs.tests.reason).toContain('não tem como encolher');
        break;
      }
      expect(proofs.tests).toMatchObject({ status: 'unavailable', transient: 'timeout' });
      lot = Math.ceil(n / 2);
    }
    expect(sizes).toEqual([15, 8, 4, 2, 1]);
    expect(new Set(ran).size).toBe(ran.length); // nenhum comando se repetiu
  }, 90_000);

  it('critério 3: a prova reduzida que passou diz REDUZIDA, o quanto rodou e que a retentativa é menor', async () => {
    const dir = await project('texto', 30);
    const green: RunFn = async (_c, command) => tr({ command, files: testsOf(command).length, counts: { passed: 20, failed: 0, total: 20 } });
    const { proofs } = await generateProofs({ projectDir: dir, cwd: dir, changed: ['server/core.ts'], baseSha: null, lot: 6 }, { run: green });
    expect(proofs.tests).toMatchObject({ status: 'ran', reduced: { related: 30, ran: 6, afterCut: true } });
    const text = proofsBlock(proofs, (s) => s);
    expect(text).toContain('REDUZIDA ao tema do card: os testes diretos do card eram 30 (teto 15) e rodaram 6; a suíte inteira fica no CI do PR.');
    expect(text).toContain('A rodada anterior foi cortada por tempo e este lote é menor que o dela.');
  }, 60_000);
});
