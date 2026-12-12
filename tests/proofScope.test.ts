import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DeliveryProofs, TestRun } from '../shared/model';
import { generateProofs, proofsBlock, testsPlan, type RunFn } from '../server/deliveryProofs';
import { CENTRAL_MIN, MINIMAL_MAX, REDUCED_MAX, batchOf, chooseBatch, impactOf, nextScope } from '../server/proofScope';
import { removeTemp } from './support/tmp';

// t-0c685a: o lote dos testes da prova. Arquivo central (os relacionados somam mais que CENTRAL_MIN) já começa reduzido; rodada cortada por tempo desce um degrau na tentativa seguinte, nunca repete o lote.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-scope-'));
});
afterAll(() => removeTemp(root));

const write = async (dir: string, file: string, text: string) => {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), text);
};
const tr = (over: Partial<TestRun> = {}): TestRun => ({ command: 'x', ok: true, output: '', ms: 1000, at: '2026-11-29T12:00:00Z', exitCode: 0, ...over });

const DIRECT = CENTRAL_MIN + 10;
const VIA_UTIL = 5;

/**
 * Um projeto com um arquivo central (`server/core.ts`: DIRECT testes o importam, um deles de nome `core`), um intermediário (`server/util.ts`, que importa o central: VIA_UTIL testes importam só ele, ou seja,
 * chegam ao central por dois níveis) e uma folha (`server/leaf.ts`, um teste só).
 */
async function project(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const dir = path.join(root, name);
  await write(dir, 'package.json', JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run' }, ...extra }));
  await write(dir, 'server/core.ts', 'export const core = 1;\n');
  await write(dir, 'server/util.ts', "import { core } from './core';\nexport const util = core;\n");
  await write(dir, 'server/leaf.ts', 'export const leaf = 1;\n');
  for (let i = 0; i < DIRECT - 1; i++) await write(dir, `tests/c${i}.test.ts`, "import { core } from '../server/core';\n");
  await write(dir, 'tests/core.test.ts', "import { core } from '../server/core';\n");
  for (let i = 0; i < VIA_UTIL; i++) await write(dir, `tests/u${i}.test.ts`, "import { util } from '../server/util';\n");
  await write(dir, 'tests/leaf.test.ts', "import { leaf } from '../server/leaf';\n");
  return dir;
}

describe('impactOf: quantos testes cada arquivo alcança', () => {
  it('direto (importa o arquivo), relacionados (inclui os de dois níveis) e os de mesmo nome', async () => {
    const dir = await project('impacto');
    const core = (await impactOf(dir, ['server/core.ts']))!;
    expect(core.direct).toHaveLength(DIRECT);
    expect(core.related).toBe(DIRECT + VIA_UTIL);
    expect(core.named).toEqual(['tests/core.test.ts']);
    expect(core.changedTests).toEqual([]);
    const leaf = (await impactOf(dir, ['server/leaf.ts']))!;
    expect(leaf).toMatchObject({ related: 1, direct: ['tests/leaf.test.ts'], named: ['tests/leaf.test.ts'] });
  });

  it('o teste alterado pela tarefa conta como seu e fica entre os diretos; pasta sem testes: zero, sem erro', async () => {
    const dir = await project('impacto-teste');
    const im = (await impactOf(dir, ['server/leaf.ts', 'tests/c3.test.ts']))!;
    expect(im.changedTests).toEqual(['tests/c3.test.ts']);
    expect(im.direct).toContain('tests/c3.test.ts');
    const empty = path.join(root, 'vazia');
    await fs.mkdir(empty, { recursive: true });
    expect(await impactOf(empty, ['a.ts'])).toMatchObject({ related: 0, direct: [] });
  });
});

describe('o lote: o que entra, a ordem e o teto', () => {
  it('reduzido: os alterados primeiro (sempre inteiros, mesmo acima do teto), depois os de mesmo nome, depois o resto, até REDUCED_MAX; mínimo: só alterados e de mesmo nome', async () => {
    const dir = await project('lote');
    const im = (await impactOf(dir, ['server/core.ts', 'tests/c7.test.ts', 'tests/c9.test.ts']))!;
    const reduced = batchOf('reduced', im);
    expect(reduced).toHaveLength(REDUCED_MAX);
    expect(reduced.slice(0, 3)).toEqual(['tests/c7.test.ts', 'tests/c9.test.ts', 'tests/core.test.ts']);
    expect(new Set(reduced).size).toBe(reduced.length);
    expect(batchOf('minimal', im)).toEqual(['tests/c7.test.ts', 'tests/c9.test.ts', 'tests/core.test.ts']);
    // Mais testes alterados que o teto: nenhum é cortado.
    const many = { related: 999, direct: [], named: [], changedTests: Array.from({ length: MINIMAL_MAX + 5 }, (_, i) => `tests/m${i}.test.ts`) };
    expect(batchOf('minimal', many)).toHaveLength(MINIMAL_MAX + 5);
  });

  it('`chooseBatch`: central começa reduzido (com o motivo e a estimativa); folha roda os relacionados; o degrau pedido só vale se for MENOR que os relacionados', async () => {
    const dir = await project('escolha');
    const core = (await impactOf(dir, ['server/core.ts']))!;
    const auto = chooseBatch(undefined, core);
    expect(auto).toMatchObject({ kind: 'reduced', level: 'reduced', of: DIRECT + VIA_UTIL });
    if (auto.kind !== 'reduced') throw new Error('esperava lote reduzido');
    expect(auto.files.length).toBeLessThanOrEqual(REDUCED_MAX);
    expect(auto.why).toContain(`arquivo central: os testes relacionados somariam ~${DIRECT + VIA_UTIL}`);

    const leaf = (await impactOf(dir, ['server/leaf.ts']))!;
    expect(chooseBatch(undefined, leaf)).toEqual({ kind: 'related' });
    // A retentativa da folha: os importadores diretos SÃO os relacionados (1 de 1), e o mínimo também: não há lote menor, em vez de repetir o mesmo.
    expect(chooseBatch('reduced', leaf)).toEqual({ kind: 'none' });
    expect(chooseBatch('minimal', leaf)).toEqual({ kind: 'none' });

    // A retentativa do central: o degrau pedido e o motivo diz que a rodada anterior foi cortada.
    const retry = chooseBatch('minimal', core);
    expect(retry).toMatchObject({ kind: 'reduced', level: 'minimal' });
    if (retry.kind === 'reduced') expect(retry.why).toContain('foi cortada por tempo e o mesmo lote não se repete');
    // Nenhum teste importa direto (só por dois níveis): sem lote menor.
    const viaUtilOnly = { related: 6, direct: [], named: [], changedTests: [] };
    expect(chooseBatch('reduced', viaUtilOnly)).toEqual({ kind: 'none' });
    // Central sem importador direto: não inventa lote vazio (`none`; sem retentativa o plano segue nos relacionados, ver `testsPlan`).
    expect(chooseBatch(undefined, { ...viaUtilOnly, related: CENTRAL_MIN + 1 })).toEqual({ kind: 'none' });
  });

  it('`nextScope`: related → reduced → minimal → nada', () => {
    expect(nextScope('related')).toBe('reduced');
    expect(nextScope('reduced')).toBe('minimal');
    expect(nextScope('minimal')).toBeNull();
  });
});

describe('o plano dos testes com o lote', () => {
  it('critério 2: arquivo central já começa pelo lote reduzido, com o motivo; a folha segue nos relacionados', async () => {
    const dir = await project('plano-central');
    const core = await testsPlan(dir, ['server/core.ts'], {});
    expect(core.plan.kind).toBe('run');
    const command = (core.plan as { command: string }).command;
    expect(command).toMatch(/^npx vitest run tests\/\S+\.test\.ts/);
    expect(command).not.toContain('related');
    expect(command).toContain('--passWithNoTests --maxWorkers=2');
    expect(command.match(/tests\/\S+\.test\.ts/g)!.length).toBeLessThanOrEqual(REDUCED_MAX);
    expect(core.scope).toMatchObject({ level: 'reduced', of: DIRECT + VIA_UTIL });
    expect(core.scope!.run).toBeLessThanOrEqual(REDUCED_MAX);
    expect(core.scope!.why).toContain('arquivo central');
    expect(core.onlyFiles).not.toBeNull(); // a base segue podendo rodar só os arquivos que falharam

    const leaf = await testsPlan(dir, ['server/leaf.ts'], {});
    expect(leaf.plan).toEqual({ kind: 'run', command: 'npx vitest related server/leaf.ts --run --passWithNoTests --maxWorkers=2' });
    expect(leaf.scope).toBeUndefined();
  });

  it('critério 1: o degrau pedido (a retentativa) troca o comando e encolhe o lote; sem lote menor a prova sai indisponível e NÃO segura o card', async () => {
    const dir = await project('plano-retry');
    const reduced = await testsPlan(dir, ['server/core.ts'], {}, 'reduced');
    const minimal = await testsPlan(dir, ['server/core.ts'], {}, 'minimal');
    const cmd = (p: Awaited<ReturnType<typeof testsPlan>>) => (p.plan as { command: string }).command;
    expect(cmd(minimal)).not.toBe(cmd(reduced));
    expect(minimal.scope).toMatchObject({ level: 'minimal' });
    expect(minimal.scope!.run).toBeLessThan(reduced.scope!.run);
    expect(minimal.scope!.why).toContain('foi cortada por tempo');

    const leaf = await testsPlan(dir, ['server/leaf.ts'], {}, 'reduced');
    expect(leaf.plan).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('não há lote menor') });
    expect((leaf.plan as { transient?: string }).transient).toBeUndefined();

    // Comando de testes próprio do projeto: não se reduz (roda como o dono pediu), então a retentativa também não tem lote menor.
    const cfg = { tests: 'node meu-teste.js {files}' };
    expect((await testsPlan(dir, ['server/core.ts'], cfg)).plan).toEqual({ kind: 'run', command: 'node meu-teste.js server/core.ts' });
    expect((await testsPlan(dir, ['server/core.ts'], cfg, 'reduced')).plan.kind).toBe('unavailable');
  });
});

describe('as provas geradas: o lote vai marcado, e a rodada cortada não se repete', () => {
  it('central cortado: a prova diz tempo esgotado + lote reduzido; a retentativa (degrau mínimo) roda OUTRO comando, menor, e o texto da revisão diz REDUZIDA', async () => {
    const dir = await project('geradas');
    const commands: string[] = [];
    const cutRun: RunFn = async (_c, command) => {
      commands.push(command);
      return command === 'npm run typecheck' ? tr() : tr({ ok: false, exitCode: undefined, timedOut: true, limitMs: 25 * 60_000, ms: 25 * 60_000, command });
    };
    await write(dir, 'tsconfig.json', '{}');
    await write(dir, 'package.json', JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' } }));
    const input = { projectDir: dir, cwd: dir, changed: ['server/core.ts'], baseSha: null };

    const first = (await generateProofs(input, { run: cutRun })).proofs;
    expect(first.tests).toMatchObject({ status: 'unavailable', transient: 'timeout', scope: 'reduced', scopeCount: { of: DIRECT + VIA_UTIL } });
    expect(first.tests.reason).toContain('tempo esgotado');
    expect(first.tests.scopeWhy).toContain('arquivo central');

    const retry = (await generateProofs({ ...input, scope: 'minimal' }, { run: cutRun })).proofs;
    expect(retry.tests).toMatchObject({ status: 'unavailable', transient: 'timeout', scope: 'minimal' });
    const [a, b] = commands.filter((c) => c.startsWith('npx vitest'));
    expect(b).not.toBe(a);
    expect(b!.length).toBeLessThan(a!.length);
    expect(retry.tests.scopeWhy).toContain('foi cortada por tempo');
  });

  it('critério 3: prova reduzida que passou aparece como REDUZIDA (N de ~M, o motivo e o que vale), e a que não é reduzida não ganha o aviso', async () => {
    const dir = await project('texto');
    await write(dir, 'package.json', JSON.stringify({ devDependencies: { vitest: '^5.1.0' }, scripts: { test: 'vitest run' } }));
    const green: RunFn = async (_c, command) => tr({ command, counts: { passed: 40, failed: 0, total: 40 } });
    const { proofs } = await generateProofs({ projectDir: dir, cwd: dir, changed: ['server/core.ts'], baseSha: null }, { run: green });
    expect(proofs.tests).toMatchObject({ status: 'ran', scope: 'reduced' });
    const text = proofsBlock(proofs, (s) => s);
    expect(text).toContain('prova REDUZIDA (lote reduzido: ');
    expect(text).toContain(`de ~${DIRECT + VIA_UTIL} testes relacionados`);
    expect(text).toContain('arquivo central');
    expect(text).toContain('vale como passada só para os testes que rodou');
    expect(text).toContain('fica para o CI do PR e a junção');

    const leaf = (await generateProofs({ projectDir: dir, cwd: dir, changed: ['server/leaf.ts'], baseSha: null }, { run: green })).proofs;
    expect(leaf.tests.scope).toBeUndefined();
    expect(proofsBlock(leaf, (s) => s)).not.toContain('REDUZIDA');
  });

  it('proofsBlock com o lote mínimo e sem contagem (prova gravada por outra versão): não quebra', () => {
    const p: DeliveryProofs = {
      at: 'x',
      typecheck: { status: 'na', reason: 'sem tsc' },
      tests: { status: 'unavailable', command: 'npx vitest run tests/a.test.ts', reason: 'tempo esgotado', transient: 'timeout', scope: 'minimal' },
    };
    expect(proofsBlock(p, (s) => s)).toContain('prova REDUZIDA (lote mínimo: parte dos testes relacionados; sem motivo)');
  });
});
