import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlowPolicies } from '../server/flowPolicy';
import { cleanTree, ledgerProbe } from '../server/taskCode';
import { TaskService, readTasks } from '../server/tasks';
import { findGreen, ledgerFile, recordLedger } from '../server/testLedger';
import type { DeliveryProofs, StaffProfile, Task, TestRun } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-6d6030: a junção do card reaproveita a execução verde que o Club registrou (mesma árvore, comando exato, dependências e ambiente) e roda os testes como sempre em qualquer diferença. Git e `npx vitest` de
// verdade (o vitest do projeto é falso e passa sem fazer nada); só as conversas são falsas. A "entrega" aqui é uma entrada no livro, gravada como o Club grava (`recordLedger`), a partir da árvore do card.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: ligado (ver tests/support/cardOff.ts)

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-reuse-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home');
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const person = (id: string, name: string) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [] }) as unknown as StaffProfile;
const until = async (fn: () => Promise<unknown>, ms = 240_000) => {
  for (let i = 0; i * 50 < ms; i++) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error('a condição não chegou a tempo');
};

/** O comando que a junção monta para o card que só mexeu em `src.ts` (ver `scopedTestCommand`). */
const CMD = 'npx vitest related src.ts --run --passWithNoTests --maxWorkers=2';
const green = (o: Partial<TestRun> = {}): TestRun => ({ command: CMD, ok: true, output: 'Test Files  2 passed (2)\n      Tests  7 passed (7)', ms: 5000, at: new Date().toISOString(), files: 2, counts: { passed: 7, failed: 0, total: 7 }, exitCode: 0, ...o });

async function proj(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.1.0' } }));
  await fs.mkdir(path.join(dir, 'node_modules', '.bin'), { recursive: true });
  // Executável (no Linux): sem o bit, o shell pula o falso e acha o vitest de verdade no PATH, que roda na worktree do card e deixa cache em node_modules/.vite (worktree suja).
  await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'vitest'), '#!/usr/bin/env node\n', { mode: 0o755 });
  await fs.writeFile(path.join(dir, 'node_modules', '.bin', 'vitest.cmd'), '@node "%~dp0vitest" %*\r\n');
  await fs.writeFile(path.join(dir, 'src.ts'), 'export const x = 1;\n');
  await fs.writeFile(path.join(dir, 'other.txt'), 'um\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');

  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'rev-1': person('rev-1', 'Rui') };
  const policies = new FlowPolicies(path.join(root, `${name}-flow.json`), () => {});
  let n = 0;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async () => `s-${++n}`,
    sendTo: async (_p, session) => session,
    branchFor: async (_d, p) => `myco/${p.id}`,
    lastText: () => null,
    notify: async () => {},
    flow: policies,
  });
  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  /** O card nasce, o funcionário escreve `src.ts` na worktree dele (gravação direta) e entrega: o checkpoint commita. */
  const delivered = async (files: Record<string, string> = { 'src.ts': 'export const x = 2;\n' }) => {
    const t = (await svc.create('p', { title: 'A', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await svc.start('p', t.id);
    const card = await get(t.id);
    await sleep(1100); // a prova de "sem código" compara o mtime com a hora do início
    for (const [f, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(card.codeAt!.path!, f)), { recursive: true });
      await fs.writeFile(path.join(card.codeAt!.path!, f), text);
    }
    await svc.onTurnDone(card.sessionId!);
    await until(async () => {
      const c = await get(t.id);
      return c.status === 'review' && !!c.checkpoint?.sha;
    });
    return get(t.id);
  };
  /** O Club registra uma rodada no livro como a entrega registra: pela árvore e o fingerprint da worktree do card. */
  const register = async (card: Task, run: TestRun, o: { command?: string } = {}) => {
    const tree = (await cleanTree(card.codeAt!.path!))!;
    expect(tree).toBeTruthy();
    await recordLedger(dir, await ledgerProbe(card.codeAt!.path!, o.command ?? CMD, tree), run, { source: 'delivery', taskId: card.id });
  };
  const approve = async (id: string) => {
    await svc.update('p', id, { status: 'done' }, true);
    await svc.mergesSettled();
    return get(id);
  };
  /** As provas REAIS da entrega (`deliveryProofs`: o plano, o `runTests` e a gravação no livro), com a lista `changedFiles` que o Club teria montado das edições do funcionário. */
  const prove = async (card: Task, changedFiles: string[]) =>
    (svc as unknown as { deliveryProofs(projectId: string, task: Task): Promise<{ proofs: DeliveryProofs; tests: TestRun | null } | null> }).deliveryProofs('p', { ...card, changedFiles });
  return { dir, get, delivered, register, approve, prove };
}

describe('o fluxo real: as provas da entrega e a mescla montam o MESMO comando', () => {
  it('changedFiles fora de ordem e um .md no diff: a prova da entrega roda, a mescla reaproveita (from: delivery)', async () => {
    const p = await proj('fluxo-real');
    // O card mexe em dois arquivos de código e num doc; o diff do git os lista em ordem alfabética (docs/…, lib/b.ts, src.ts), `changedFiles` na ordem das edições.
    const card = await p.delivered({ 'src.ts': 'export const x = 2;\n', 'lib/b.ts': 'export const b = 1;\n', 'docs/nota.md': '# nota\n' });
    const made = await p.prove(card, ['src.ts', 'docs/nota.md', 'lib/b.ts', 'src.ts']);

    const related = 'npx vitest related lib/b.ts src.ts --run --passWithNoTests --maxWorkers=2';
    expect(made?.proofs.tests).toMatchObject({ status: 'ran', command: related });
    expect(made?.tests).toMatchObject({ ok: true, command: related });

    const done = await p.approve(card.id);
    expect(done.status).toBe('done');
    expect(done.tests?.reused?.from).toBe('delivery');
    expect(done.tests).toMatchObject({ ok: true, ms: 0, command: related, reused: { taskId: card.id } });
    expect(done.tests!.notReusedWhy).toBeUndefined();
    expect(done.testMetrics!.merge).toMatchObject({ ran: false, reused: { from: 'delivery' } });
  });
});

describe('a mescla reaproveita a execução verde da entrega', () => {
  it('árvore, comando exato, lockfile e ambiente iguais: não roda de novo, e a prova diz de onde veio', async () => {
    const p = await proj('igual');
    const card = await p.delivered();
    await p.register(card, green());

    const done = await p.approve(card.id);
    expect(done.status).toBe('done');
    expect(done.tests).toMatchObject({ ok: true, ms: 0, waitMs: 0, command: CMD, files: 2, reused: { from: 'delivery', taskId: card.id, ms: 5000 } });
    expect(done.tests!.reused!.tree).toBe(git(p.dir, 'rev-parse', 'HEAD^{tree}'));
    expect(done.tests!.output).toMatch(/^\[reaproveitado: os testes NÃO rodaram de novo/);
    expect(done.tests!.output).toContain(done.tests!.reused!.runId);
    expect(done.tests!.notReusedWhy).toBeUndefined();
    expect(done.testMetrics!.merge).toMatchObject({ ran: false, waitMs: 0, ms: 5000, files: 2, tests: 7, reused: { runId: done.tests!.reused!.runId } });
    expect(done.history.some((h) => /^mesclado em main \(\w+\); testes reaproveitados da execução \w{8} da entrega \(árvore \w{12}, /.test(h.note ?? ''))).toBe(true);
    // O código entrou no principal.
    expect(git(p.dir, 'show', 'HEAD:src.ts')).toBe('export const x = 2;');
  });

  it('sem execução verde registrada (falha preexistente da entrega, prova indisponível): roda como hoje e diz por quê', async () => {
    const p = await proj('preexistente');
    const card = await p.delivered();
    // A entrega rodou, mas com uma falha que já existia na base: `ok` false. Nunca vale como verde.
    await p.register(card, green({ ok: false, exitCode: 1, counts: { passed: 6, failed: 1, total: 7 }, failureIds: ['tests/velho.test.ts > já quebrado'] }));
    // E uma prova indisponível (tempo esgotado) tampouco.
    await p.register(card, green({ ok: false, timedOut: true, limitMs: 600_000 }));

    const done = await p.approve(card.id);
    expect(done.status).toBe('done');
    expect(done.tests!.reused).toBeUndefined();
    expect(done.tests).toMatchObject({ ok: true, command: CMD });
    expect(typeof done.tests!.waitMs).toBe('number');
    expect(done.tests!.notReusedWhy).toMatch(/sem execução verde registrada/);
    expect(done.testMetrics!.merge).toMatchObject({ ran: true, ok: true, reusedWhy: expect.stringMatching(/sem execução verde/) });
    expect(done.history.some((h) => /testes rodaram \(espera .*duração .*\); não reaproveitou: sem execução verde/.test(h.note ?? ''))).toBe(true);
  });

  it('o principal avançou e mudou a árvore: roda de novo', async () => {
    const p = await proj('avancou');
    const card = await p.delivered();
    await p.register(card, green());
    await fs.writeFile(path.join(p.dir, 'other.txt'), 'dois\n');
    git(p.dir, 'commit', '-qam', 'o principal andou');

    const done = await p.approve(card.id);
    expect(done.status).toBe('done');
    expect(done.tests!.reused).toBeUndefined();
    expect(done.tests!.notReusedWhy).toMatch(/árvore diferente/);
    expect(done.testMetrics!.merge).toMatchObject({ ran: true });
  });

  it('o comando é outro (a entrega rodou menos arquivos que o diff da mescla): roda de novo', async () => {
    const p = await proj('comando');
    const card = await p.delivered();
    await p.register(card, green({ command: 'npx vitest related src.ts other.ts --run --passWithNoTests --maxWorkers=2' }), { command: 'npx vitest related src.ts other.ts --run --passWithNoTests --maxWorkers=2' });

    const done = await p.approve(card.id);
    expect(done.status).toBe('done');
    expect(done.tests!.reused).toBeUndefined();
    expect(done.tests!.notReusedWhy).toMatch(/comando diferente/);
  });

  it('as dependências mudaram (lockfile, no principal que o card compartilha): roda de novo', async () => {
    const p = await proj('lock');
    const card = await p.delivered();
    await p.register(card, green());
    // O lockfile do card muda DEPOIS do registro e entra na árvore também (principal avançou com ele): a chave não bate em nenhuma das duas partes.
    await fs.writeFile(path.join(p.dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
    git(p.dir, 'add', 'package-lock.json');
    git(p.dir, 'commit', '-qm', 'lockfile novo');

    const done = await p.approve(card.id);
    expect(done.status).toBe('done');
    expect(done.tests!.reused).toBeUndefined();
    expect(done.tests!.notReusedWhy).toMatch(/árvore diferente|dependências diferentes/);
  });

  it('entrada escrita à mão no projeto (forjada, com a chave certa) não reaproveita', async () => {
    const p = await proj('forjada');
    const card = await p.delivered();
    const tree = (await cleanTree(card.codeAt!.path!))!;
    const probe = await ledgerProbe(card.codeAt!.path!, CMD, tree);
    const forged = JSON.stringify({ v: 1, entries: [{ ...probe, id: 'forjada', at: new Date().toISOString(), source: 'delivery', taskId: card.id, ms: 1, output: 'verde (mentira)' }] });
    await fs.writeFile(path.join(p.dir, '.myco', 'test-ledger.json'), forged);
    await fs.mkdir(path.join(p.dir, '.myco', 'test-ledger'), { recursive: true });
    await fs.writeFile(path.join(p.dir, '.myco', 'test-ledger', 'forjada.json'), forged);
    // Nem o status do card (as provas gravadas no quadro) conta: só o livro do servidor.
    expect('hit' in (await findGreen(p.dir, probe, { taskId: card.id }))).toBe(false);

    const done = await p.approve(card.id);
    expect(done.status).toBe('done');
    expect(done.tests!.reused).toBeUndefined();
    expect(done.tests!.output).not.toContain('mentira');
    expect(done.tests!.notReusedWhy).toMatch(/sem execução verde/);
  });

  it('a rodada que passou na mescla entra no livro: a mesma árvore numa tentativa seguinte reaproveita', async () => {
    const p = await proj('tentativa');
    const card = await p.delivered();
    const done = await p.approve(card.id);
    expect(done.tests!.reused).toBeUndefined();
    // O branch do card foi para o principal; o livro tem a rodada da mescla, com a árvore que foi testada.
    const tree = git(p.dir, 'rev-parse', 'HEAD^{tree}');
    const ledger = JSON.parse(await fs.readFile(ledgerFile(p.dir), 'utf8')) as { entries: Array<{ tree: string; source: string; taskId: string }> };
    expect(ledger.entries.some((e) => e.source === 'merge' && e.taskId === card.id && e.tree === tree)).toBe(true);
  });
});
