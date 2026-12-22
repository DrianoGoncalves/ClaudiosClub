import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestRun } from '../shared/model';
import { LEDGER_MAX, LEDGER_TTL_MS, findGreen, fingerprint, isGreen, ledgerDir, ledgerFile, metricOf, recordLedger, reusedRun, testsNote, type LedgerProbe } from '../server/testLedger';
import { removeTemp } from './support/tmp';

// t-6d6030: o livro das execuções verdes que o Club mesmo rodou (a fonte do reaproveitamento na mescla). O livro mora no MYCO_HOME, nunca na pasta do projeto, e só a rodada verde de verdade entra.
let root: string;
let project: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-ledger-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home');
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});
let n = 0;
beforeEach(async () => {
  project = path.join(root, `proj-${++n}`);
  await fs.mkdir(path.join(project, '.myco'), { recursive: true });
});

const CMD = 'npx vitest related src/a.ts --run --passWithNoTests --maxWorkers=2';
const probe = (o: Partial<LedgerProbe> = {}): LedgerProbe => ({ tree: 'a'.repeat(40), command: CMD, lock: 'L1', installed: 'I1', env: 'E1', ...o });
const run = (o: Partial<TestRun> = {}): TestRun => ({
  command: CMD,
  ok: true,
  output: 'Test Files  3 passed (3)\n      Tests  10 passed (10)',
  ms: 4321,
  at: '2026-11-27T10:00:00.000Z',
  files: 3,
  counts: { passed: 10, failed: 0, total: 10 },
  exitCode: 0,
  ...o,
});
const find = (p: LedgerProbe, o: { taskId?: string; now?: number } = {}) => findGreen(project, p, o);

describe('o livro das execuções verdes', () => {
  it('a rodada verde entra e a MESMA chave a reaproveita (com a origem: id, árvore, hora)', async () => {
    await recordLedger(project, probe(), run(), { source: 'delivery', taskId: 't-1' });
    const got = await find(probe(), { taskId: 't-1' });
    expect('hit' in got).toBe(true);
    if (!('hit' in got)) return;
    expect(got.hit).toMatchObject({ source: 'delivery', taskId: 't-1', tree: 'a'.repeat(40), command: CMD, files: 3, ms: 4321 });
    const reused = reusedRun(got.hit);
    expect(reused).toMatchObject({ ok: true, ms: 0, waitMs: 0, files: 3, counts: { total: 10 }, command: CMD });
    expect(reused.reused).toMatchObject({ runId: got.hit.id, tree: 'a'.repeat(40), from: 'delivery', taskId: 't-1', ms: 4321 });
    expect(reused.output).toContain('[reaproveitado');
    expect(reused.output).toContain(got.hit.id);
    expect(reused.output).toContain('a'.repeat(12));
    expect(reused.output).toContain('Tests  10 passed');
  });

  it.each([
    ['árvore', { tree: 'b'.repeat(40) }, /árvore diferente/],
    ['comando', { command: 'npx vitest related src/b.ts --run --passWithNoTests --maxWorkers=2' }, /comando diferente/],
    ['lockfile', { lock: 'L2' }, /dependências diferentes/],
    ['node_modules instalado', { installed: 'I2' }, /dependências diferentes/],
    ['ambiente', { env: 'E2' }, /ambiente diferente/],
  ] as const)('%s diferente: não reaproveita, e o motivo vem da execução do card', async (_n, change, reason) => {
    await recordLedger(project, probe(), run(), { source: 'delivery', taskId: 't-1' });
    const got = await find(probe(change), { taskId: 't-1' });
    expect('miss' in got && got.miss).toMatch(reason);
  });

  it('o comando é o EXATO que rodou: a mesma lista de arquivos em outra ordem não é a mesma chave', async () => {
    await recordLedger(project, probe({ command: 'npx vitest related a.ts b.ts --run' }), run(), { source: 'delivery', taskId: 't-1' });
    const got = await find(probe({ command: 'npx vitest related b.ts a.ts --run' }), { taskId: 't-1' });
    expect('miss' in got && got.miss).toMatch(/comando diferente/);
  });

  it('sem execução registrada do card: "sem execução verde registrada"', async () => {
    expect('miss' in (await find(probe(), { taskId: 't-1' })) && ((await find(probe(), { taskId: 't-1' })) as { miss: string }).miss).toMatch(/sem execução verde/);
    await recordLedger(project, probe(), run(), { source: 'delivery', taskId: 't-outro' });
    // outra chave e outro card: nada a diagnosticar
    expect(((await find(probe({ tree: 'c'.repeat(40) }), { taskId: 't-1' })) as { miss: string }).miss).toMatch(/sem execução verde/);
  });

  it('vence com o tempo: passou de 24 h, roda de novo', async () => {
    await recordLedger(project, probe(), run(), { source: 'delivery', taskId: 't-1' });
    const dentro = await find(probe(), { now: Date.now() + LEDGER_TTL_MS - 60_000 });
    expect('hit' in dentro).toBe(true);
    const fora = await find(probe(), { taskId: 't-1', now: Date.now() + LEDGER_TTL_MS + 60_000 });
    expect('miss' in fora && fora.miss).toMatch(/mais de 24 h/);
  });

  describe('só a verde de verdade entra', () => {
    it.each([
      ['com falha (mesmo a que já falhava na base)', run({ ok: false, exitCode: 1, counts: { passed: 9, failed: 1, total: 10 }, failureIds: ['tests/velho.test.ts > quebrado'] })],
      ['ok com falha lida (vitest que saiu 0 com falhas)', run({ counts: { passed: 9, failed: 1, total: 10 } })],
      ['ok com id de falha', run({ failureIds: ['tests/x.test.ts > y'] })],
      ['cortada no tempo-limite', run({ ok: false, timedOut: true, limitMs: 1800000 })],
      ['cancelada pelo orçamento', run({ ok: false, aborted: true })],
      ['que nem abriu', run({ ok: false, spawnFailed: true })],
    ])('%s', async (_n, bad) => {
      await recordLedger(project, probe(), bad, { source: 'delivery', taskId: 't-1' });
      const got = await find(probe(), { taskId: 't-1' });
      expect('hit' in got).toBe(false);
      expect(isGreen(bad)).toBe(false);
    });

    it('a rodada que a mescla reaproveitou não vira origem de outra (uma cópia não gera cópia)', async () => {
      await recordLedger(project, probe(), run(), { source: 'delivery', taskId: 't-1' });
      const first = (await find(probe())) as { hit: Parameters<typeof reusedRun>[0] };
      const copy = reusedRun(first.hit);
      expect(isGreen(copy)).toBe(false);
      await recordLedger(project, probe({ tree: 'd'.repeat(40) }), copy, { source: 'merge', taskId: 't-1' });
      expect('hit' in (await find(probe({ tree: 'd'.repeat(40) })))).toBe(false);
    });

    it('uma rodada vermelha de verdade na mesma chave apaga a verde (teste instável); tempo esgotado não mexe', async () => {
      await recordLedger(project, probe(), run(), { source: 'delivery', taskId: 't-1' });
      await recordLedger(project, probe(), run({ ok: false, timedOut: true }), { source: 'merge', taskId: 't-1' });
      expect('hit' in (await find(probe()))).toBe(true);
      await recordLedger(project, probe(), run({ ok: false, exitCode: 1, counts: { passed: 8, failed: 2, total: 10 }, failureIds: ['a > b', 'c > d'] }), { source: 'merge', taskId: 't-1' });
      expect('hit' in (await find(probe()))).toBe(false);
    });
  });

  describe('a fonte é só o servidor: uma entrada escrita à mão no projeto não reaproveita', () => {
    const forged = (p: LedgerProbe) => ({ v: 1, entries: [{ ...p, id: 'forjada', at: new Date().toISOString(), source: 'delivery', ms: 1, output: 'tudo verde (mentira)' }] });

    it('o livro fica no MYCO_HOME, fora da pasta do projeto', () => {
      expect(ledgerDir().startsWith(path.join(root, 'myco-home'))).toBe(true);
      expect(path.relative(project, ledgerFile(project)).startsWith('..')).toBe(true);
    });

    it('arquivos forjados na pasta do projeto (`.myco/`, na raiz) com a chave certa: não valem', async () => {
      for (const where of [path.join(project, '.myco', 'test-ledger.json'), path.join(project, '.myco', 'test-ledger', 'ledger.json'), path.join(project, 'test-ledger.json')]) {
        await fs.mkdir(path.dirname(where), { recursive: true });
        await fs.writeFile(where, JSON.stringify(forged(probe())));
      }
      const got = await find(probe(), { taskId: 't-1' });
      expect('hit' in got).toBe(false);
    });

    it('o arquivo do livro corrompido, torto ou de outra versão: nada a reaproveitar (e a próxima gravação o refaz)', async () => {
      await fs.mkdir(ledgerDir(), { recursive: true });
      for (const text of ['{ não é json', JSON.stringify({ v: 2, entries: [] }), JSON.stringify({ v: 1, entries: [{ tree: 'x' }] }), JSON.stringify({ v: 1, entries: [{ ...forged(probe({ tree: 'não é hash' })).entries[0] }] })]) {
        await fs.writeFile(ledgerFile(project), text);
        expect('hit' in (await find(probe()))).toBe(false);
      }
      await recordLedger(project, probe(), run(), { source: 'delivery' });
      expect('hit' in (await find(probe()))).toBe(true);
    });
  });

  it('um livro por projeto: a execução de um projeto não vale em outro', async () => {
    const outro = path.join(root, 'outro-projeto');
    await recordLedger(outro, probe(), run(), { source: 'delivery' });
    expect('hit' in (await find(probe()))).toBe(false);
    expect('hit' in (await findGreen(outro, probe()))).toBe(true);
  });

  it('guarda só as mais recentes (LEDGER_MAX)', async () => {
    for (let i = 0; i < LEDGER_MAX + 3; i++) await recordLedger(project, probe({ tree: i.toString(16).padStart(40, '0') }), run(), { source: 'merge' });
    const saved = JSON.parse(await fs.readFile(ledgerFile(project), 'utf8')) as { entries: unknown[] };
    expect(saved.entries).toHaveLength(LEDGER_MAX);
  });
});

describe('o fingerprint das dependências e do ambiente', () => {
  it('muda com o lockfile, com o node_modules instalado e com um .env; igual quando nada muda', async () => {
    const dir = path.join(root, 'fp');
    await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(dir, 'package-lock.json'), '{"a":1}');
    await fs.writeFile(path.join(dir, 'node_modules', '.package-lock.json'), '{"i":1}');
    const a = await fingerprint(dir);
    expect(await fingerprint(dir)).toEqual(a);

    await fs.writeFile(path.join(dir, 'package-lock.json'), '{"a":2}');
    const b = await fingerprint(dir);
    expect(b.lock).not.toBe(a.lock);
    expect(b.installed).toBe(a.installed);

    await fs.writeFile(path.join(dir, 'node_modules', '.package-lock.json'), '{"i":2}');
    const c = await fingerprint(dir);
    expect(c.installed).not.toBe(b.installed);

    await fs.writeFile(path.join(dir, '.env.local'), 'X=1');
    const d = await fingerprint(dir);
    expect(d.env).not.toBe(c.env);

    const before = process.env.MYCO_FULL_TESTS;
    process.env.MYCO_FULL_TESTS = '1';
    try {
      expect((await fingerprint(dir)).env).not.toBe(d.env);
    } finally {
      if (before === undefined) delete process.env.MYCO_FULL_TESTS;
      else process.env.MYCO_FULL_TESTS = before;
    }
  });
});

describe('a medida e o texto do histórico', () => {
  it('rodou: espera, duração, arquivos selecionados e testes; o motivo de não reaproveitar entra', () => {
    const r = run({ waitMs: 90_000, ms: 600_000, notReusedWhy: 'árvore diferente da testada na entrega (o principal avançou ou o card mudou)' });
    expect(metricOf(r)).toMatchObject({ waitMs: 90_000, ms: 600_000, files: 3, tests: 10, command: CMD, ran: true, ok: true, reusedWhy: expect.stringContaining('árvore diferente') });
    expect(testsNote(r)).toMatch(/testes rodaram \(espera 2 min, duração 10 min, 3 arquivos de teste\); não reaproveitou: árvore diferente/);
  });

  it('reaproveitou: ran false, a duração é a da execução de origem e a nota diz de onde veio', async () => {
    await recordLedger(project, probe(), run(), { source: 'delivery', taskId: 't-1' });
    const hit = ((await find(probe())) as { hit: Parameters<typeof reusedRun>[0] }).hit;
    const r = reusedRun(hit);
    const m = metricOf(r);
    expect(m).toMatchObject({ ran: false, waitMs: 0, ms: 4321, files: 3, tests: 10, reused: { runId: hit.id, from: 'delivery' } });
    expect(m.ok).toBeUndefined();
    expect(testsNote(r)).toContain(`execução ${hit.id.slice(0, 8)} da entrega`);
    expect(testsNote(r)).toContain(hit.tree.slice(0, 12));
  });
});
