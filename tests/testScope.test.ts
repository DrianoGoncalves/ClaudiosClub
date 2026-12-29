import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateProofs, proofsBlock, type RunFn } from '../server/deliveryProofs';
import { FlowPolicies, FlowPolicyInput, applyFlowInput, legacyPolicy } from '../server/flowPolicy';
import { RELATED_MAX_CHARS } from '../server/taskCode';
import { TaskService, readTasks } from '../server/tasks';
import { decideScope, reductionText, scopeConfigOf } from '../server/testScope';
import type { FlowPolicy, StaffProfile, Task, TestRun } from '../shared/model';
import { removeTemp } from './support/tmp';

// Testes da entrega e da mescla em projeto que roda a suíte inteira no CI (t-17b9ec): acima do teto de arquivos de teste do `related`, só o tema do card; a suíte inteira fica no CI do PR.
// Sem a declaração (`FlowPolicy.testScope.suiteInCi`, só do dono): o comportamento de sempre. Tema vazio: a prova sai "indisponível", nunca verde.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT;

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-testscope-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home');
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const write = async (dir: string, file: string, text: string) => {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), text);
};
const DEFAULTS = { cap: 100, hubFanout: 40 };

/** Os arquivos que a t-cde62f alterou (a lista do card que parou na mescla por tempo-limite, com ~6273 testes no `related`). */
const CDE62F = ['shared/model.ts', 'server/tasks.ts', 'server/index.ts', 'server/apiPolicy.ts', 'tests/apiPolicy.test.ts', 'tests/reviewStall.test.ts', 'docs/uso/04-tarefas.md', 'client/public/manual.html'];

/**
 * O formato do repositório do Club em miniatura: `shared/model.ts` e `server/tasks.ts` importados direto por dezenas de testes (centrais), `server/apiPolicy.ts` por poucos, `server/index.ts` por nenhum.
 * `hubs` testes importam os dois centrais; `apiTests` importam `apiPolicy`.
 */
async function club(name: string, { hubs = 120, apiTests = 24 } = {}): Promise<string> {
  const dir = path.join(root, name);
  await write(dir, 'package.json', JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.1.0' } }));
  await write(dir, 'shared/model.ts', 'export const model = 1;\n');
  await write(dir, 'server/tasks.ts', "import { model } from '../shared/model';\nexport const tasks = model;\n");
  await write(dir, 'server/apiPolicy.ts', "import { model } from '../shared/model';\nexport const policy = model;\n");
  await write(dir, 'server/index.ts', "import { tasks } from './tasks';\nimport { policy } from './apiPolicy';\nexport const main = tasks + policy;\n");
  for (let i = 0; i < hubs; i++) await write(dir, `tests/hub${i}.test.ts`, "import { model } from '../shared/model';\nimport { tasks } from '../server/tasks';\nexport const x = model + tasks;\n");
  for (let i = 0; i < apiTests; i++) await write(dir, `tests/api${i}.test.ts`, "import { policy } from '../server/apiPolicy';\nexport const x = policy;\n");
  await write(dir, 'tests/apiPolicy.test.ts', "import { policy } from '../server/apiPolicy';\nexport const x = policy;\n");
  await write(dir, 'tests/reviewStall.test.ts', "import { tasks } from '../server/tasks';\nexport const x = tasks;\n");
  await write(dir, 'docs/uso/04-tarefas.md', '# tarefas\n');
  await write(dir, 'client/public/manual.html', '<html></html>\n');
  return dir;
}

describe('a declaração do projeto (política de fluxo)', () => {
  const stored = (testScope?: FlowPolicy['testScope']): FlowPolicy => ({ ...legacyPolicy(false), source: 'stored', ...(testScope && { testScope }) });

  it('sem a declaração, ou com `suiteInCi: false`: desligado; ligado, o teto e o limite têm padrão (100 e 40) e aceitam troca', () => {
    expect(scopeConfigOf(null)).toBeNull();
    expect(scopeConfigOf(legacyPolicy(true))).toBeNull();
    expect(scopeConfigOf(stored({ suiteInCi: false, cap: 50 }))).toBeNull();
    expect(scopeConfigOf(stored({ suiteInCi: true }))).toEqual(DEFAULTS);
    expect(scopeConfigOf(stored({ suiteInCi: true, cap: 60, hubFanout: 10 }))).toEqual({ cap: 60, hubFanout: 10 });
  });

  it('o corpo do `flow-policy` aceita `testScope` (sozinho, mesclando campo a campo) e recusa valor fora do limite e campo a mais', () => {
    expect(FlowPolicyInput.safeParse({ testScope: { suiteInCi: true } }).success).toBe(true);
    expect(FlowPolicyInput.safeParse({ testScope: { cap: 100 } }).success).toBe(true);
    for (const bad of [{ testScope: {} }, { testScope: { cap: 5 } }, { testScope: { cap: 5000 } }, { testScope: { hubFanout: 1 } }, { testScope: { suiteInCi: 'sim' } }, { testScope: { outro: 1 } }, { mode: 'auto', plan: 'ai', testScope: { suiteInCi: true } }]) {
      expect(FlowPolicyInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const on = applyFlowInput(legacyPolicy(false), { testScope: { suiteInCi: true } });
    expect(on.testScope).toEqual({ suiteInCi: true });
    expect(applyFlowInput({ ...on, source: 'stored' }, { testScope: { cap: 80 } }).testScope).toEqual({ suiteInCi: true, cap: 80 });
    // Escolher um preset depois não apaga a declaração do dono.
    expect(applyFlowInput({ ...on, source: 'stored' }, { mode: 'auto' }).testScope).toEqual({ suiteInCi: true });
  });

  it('grava em `~/.myco`, volta na leitura, e só o dono pela tela grava (sem `fromBrowser`: 403, nada muda)', async () => {
    const file = path.join(root, 'flow-declaracao.json');
    const policies = new FlowPolicies(file, () => {});
    const svc = new TaskService({
      projectPath: async () => root,
      projectIds: async () => ['p'],
      readProfile: async () => null,
      send: async () => 's-1',
      sendTo: async () => 's-1',
      branchFor: async (_d, p) => `myco/${p.id}`,
      lastText: () => null,
      notify: async () => {},
      flow: policies,
    });
    await expect(svc.setFlowPolicy('p', { testScope: { suiteInCi: true } }, false)).rejects.toThrow(/só é alterada pelo Claudio/);
    expect(await policies.get('p')).toBeNull();
    const set = await svc.setFlowPolicy('p', { testScope: { suiteInCi: true, cap: 80 } }, true);
    expect(set?.testScope).toEqual({ suiteInCi: true, cap: 80 });
    expect((await new FlowPolicies(file, () => {}).get('p'))?.testScope).toEqual({ suiteInCi: true, cap: 80 });
    expect((await svc.flowPolicy('p'))?.testScope).toEqual({ suiteInCi: true, cap: 80 });
  });
});

describe('o tema do card (decideScope)', () => {
  it('t-cde62f: shared/model.ts e server/tasks.ts são centrais; o tema são os 2 testes do card e os 24 importadores de apiPolicy, bem abaixo do teto, e o comando cabe na linha', async () => {
    const dir = await club('cde62f');
    const d = await decideScope(dir, CDE62F, DEFAULTS);
    expect(d.kind).toBe('theme');
    if (d.kind !== 'theme') return;
    // O `related` pediria os 120 testes dos centrais + os 24 do apiPolicy + os 2 do card: acima do teto.
    expect(d.reduced.related).toBe(146);
    expect(d.reduced.related).toBeGreaterThan(DEFAULTS.cap);
    expect(d.reduced).toMatchObject({ ran: 26, cap: 100, central: ['server/tasks.ts', 'shared/model.ts'] });
    expect(d.reduced.ran).toBeLessThan(DEFAULTS.cap);
    expect(d.command.startsWith('npx vitest run tests/api0.test.ts ')).toBe(true);
    expect(d.command.endsWith(' --passWithNoTests --maxWorkers=2')).toBe(true);
    expect(d.command).toContain('tests/apiPolicy.test.ts');
    expect(d.command).toContain('tests/reviewStall.test.ts');
    expect(d.command).not.toContain('tests/hub');
    expect(d.command.length).toBeLessThan(RELATED_MAX_CHARS);
    expect(d.command.split(' ').filter((a) => a.endsWith('.test.ts'))).toHaveLength(26);
  });

  it('dentro do teto: nada é reduzido (o `related` de sempre)', async () => {
    const dir = await club('dentro', { hubs: 30, apiTests: 5 });
    expect((await decideScope(dir, CDE62F, DEFAULTS)).kind).toBe('full');
    // O mesmo card com o teto mais baixo (que o dono pode declarar) reduz.
    expect((await decideScope(dir, CDE62F, { cap: 20, hubFanout: 40 })).kind).toBe('theme');
  });

  it('só arquivo central e nenhum teste do card: tema vazio, com o motivo e os centrais (nunca um comando)', async () => {
    const dir = await club('vazio');
    const d = await decideScope(dir, ['shared/model.ts', 'server/tasks.ts', 'server/index.ts', 'docs/uso/04-tarefas.md'], DEFAULTS);
    expect(d.kind).toBe('empty');
    if (d.kind !== 'empty') return;
    expect(d.reduced).toMatchObject({ ran: 0, cap: 100, central: ['server/tasks.ts', 'shared/model.ts'] });
    expect(d.reason).toContain('tema vazio');
    expect(d.reason).toContain('server/tasks.ts, shared/model.ts');
    expect(d.reason).toContain('CI do PR');
    expect('command' in d).toBe(false);
  });

  it('não reduz o que não tem tema: mudança de configuração, nome estranho, só doc ou código que nem existe', async () => {
    const dir = await club('semtema');
    for (const files of [['package.json', 'shared/model.ts'], ['tsconfig.json', 'shared/model.ts'], ['shared/model.ts', 'a b.ts'], ['shared/model.ts', '../fora.ts'], ['docs/uso/04-tarefas.md'], ['server/removido.ts'], []]) {
      expect((await decideScope(dir, files, DEFAULTS)).kind, files.join(',')).toBe('full');
    }
  });

  it('tema que não cabe na linha de comando: indisponível, não um comando cortado', async () => {
    const dir = await club('longo', { hubs: 5, apiTests: 0 });
    for (let i = 0; i < 160; i++) await write(dir, `tests/${'x'.repeat(30)}${i}.test.ts`, "import { policy } from '../server/apiPolicy';\nexport const x = policy;\n");
    const d = await decideScope(dir, ['server/apiPolicy.ts'], { cap: 3, hubFanout: 200 });
    expect(d.kind).toBe('empty');
    if (d.kind === 'empty') expect(d.reason).toContain('não cabe na linha de comando');
  });

  it('no repositório do Club de verdade: a lista da t-cde62f dá um tema abaixo do teto, com shared/model.ts e server/tasks.ts como centrais', async () => {
    const d = await decideScope(path.resolve(__dirname, '..'), CDE62F, DEFAULTS);
    expect(d.kind).toBe('theme');
    if (d.kind !== 'theme') return;
    expect(d.reduced.related).toBeGreaterThan(DEFAULTS.cap);
    expect(d.reduced.ran).toBeLessThan(DEFAULTS.cap);
    expect(d.reduced.central).toEqual(expect.arrayContaining(['server/tasks.ts', 'shared/model.ts']));
    expect(d.command.length).toBeLessThan(RELATED_MAX_CHARS);
  });
});

describe('a prova da entrega', () => {
  const ok = (over: Partial<TestRun> = {}): TestRun => ({ command: 'x', ok: true, output: '', ms: 3000, at: '2026-12-08T12:00:00Z', exitCode: 0, ...over });
  const input = (dir: string, scope: ReturnType<typeof scopeConfigOf>, changed = CDE62F) => ({ projectDir: dir, cwd: dir, changed, baseSha: null, scope });

  it('com a declaração e o `related` acima do teto: roda só o tema e a prova diz "reduzida", quantos pedia, quantos rodaram, os centrais e que a suíte fica no CI', async () => {
    const dir = await club('prova-reduzida');
    const run = vi.fn<RunFn>(async () => ok({ files: 26, counts: { passed: 140, failed: 0, total: 140 } }));
    const { proofs, testRun } = await generateProofs(input(dir, DEFAULTS), { run });
    expect(run).toHaveBeenCalledTimes(1);
    const command = run.mock.calls[0]![1];
    expect(command.startsWith('npx vitest run tests/api0.test.ts')).toBe(true);
    expect(proofs.tests).toMatchObject({ status: 'ran', command, reduced: { related: 146, ran: 26, cap: 100, central: ['server/tasks.ts', 'shared/model.ts'] } });
    expect(testRun?.reduced).toEqual(proofs.tests.reduced);
    const text = proofsBlock(proofs, (t) => t);
    expect(text).toContain('REDUZIDA ao tema do card: o related pedia ~146 arquivos de teste (teto 100) e rodaram 26; a suíte inteira fica no CI do PR.');
    expect(text).toContain('Tratados como centrais (não puxaram importadores): server/tasks.ts, shared/model.ts.');
    expect(text).toContain('Reduzida não é falha.');
  });

  it('o "rodaram" é o que o vitest contou, quando ele contou', async () => {
    const dir = await club('prova-contada');
    const { proofs } = await generateProofs(input(dir, DEFAULTS), { run: async () => ok({ files: 24 }) });
    expect(proofs.tests.reduced?.ran).toBe(24);
  });

  it('a rodada reduzida que falha reprova como qualquer outra: a falha de teste do tema continua lida', async () => {
    const dir = await club('prova-falha');
    const failing = ok({ ok: false, exitCode: 1, failureIds: ['tests/apiPolicy.test.ts > nega'], failedFiles: [{ file: 'tests/apiPolicy.test.ts', failed: 1 }], counts: { passed: 9, failed: 1, total: 10 } });
    const { proofs } = await generateProofs(input(dir, DEFAULTS), { run: async () => failing });
    expect(proofs.tests.status).toBe('ran');
    expect(proofs.tests.failuresTotal).toBe(1);
    expect(proofs.tests.failures?.[0]).toMatchObject({ id: 'tests/apiPolicy.test.ts > nega', touches: 'tests/apiPolicy.test.ts' });
    expect(proofs.tests.reduced).toBeTruthy();
  });

  it('sem a declaração (política sem `testScope`): o `related` de sempre, nada reduzido', async () => {
    const dir = await club('prova-sem');
    for (const scope of [undefined, null, scopeConfigOf(legacyPolicy(false))]) {
      const run = vi.fn<RunFn>(async () => ok());
      const { proofs } = await generateProofs({ projectDir: dir, cwd: dir, changed: CDE62F, baseSha: null, ...(scope !== undefined && { scope }) }, { run });
      expect(run.mock.calls[0]![1]).toMatch(/^npx vitest run tests\//); // sem a declaração vale o que o principal já fazia: os testes diretos (itest run), sem teto
      // Até o teto de testes diretos (t-0c685a): arquivo central começa pelo lote reduzido (`basis: direct`), não pelo tema declarado (sem `central`).
      expect(proofs.tests.reduced).toMatchObject({ basis: 'direct', ran: 15, cap: 15, central: [] });
    }
  });

  it('com a declaração mas dentro do teto do `related`: não é o tema declarado, só o lote de arquivo central (testes diretos acima de 15)', async () => {
    const dir = await club('prova-dentro', { hubs: 30, apiTests: 5 });
    const run = vi.fn<RunFn>(async () => ok());
    const { proofs } = await generateProofs(input(dir, DEFAULTS), { run });
    expect(run.mock.calls[0]![1]).toMatch(/^npx vitest run tests\//);
    expect(proofs.tests.reduced).toMatchObject({ basis: 'direct', ran: 15, cap: 15, central: [] });
    expect(proofsBlock(proofs, (t) => t)).toContain('os testes diretos do card eram');
    expect(proofsBlock(proofs, (t) => t)).not.toContain('o related pedia');
  });

  it('tema vazio: a prova sai "indisponível" com o motivo e os centrais, sem comando e nunca verde; o card não fica preso (causa estrutural)', async () => {
    const dir = await club('prova-vazia');
    const run = vi.fn<RunFn>(async () => ok());
    const { proofs, testRun } = await generateProofs(input(dir, DEFAULTS, ['shared/model.ts', 'server/tasks.ts']), { run });
    expect(run).not.toHaveBeenCalled();
    expect(testRun).toBeNull();
    expect(proofs.tests.status).toBe('unavailable');
    expect(proofs.tests.status).not.toBe('ran');
    expect(proofs.tests.transient).toBeUndefined();
    expect(proofs.tests.reason).toContain('tema vazio');
    expect(proofs.tests.reason).toContain('server/tasks.ts, shared/model.ts');
    expect(proofs.tests.reduced).toMatchObject({ ran: 0 });
    const text = proofsBlock(proofs, (t) => t);
    expect(text).toContain('Testes relacionados aos arquivos alterados: INDISPONÍVEL');
    expect(text).toContain('NÃO vale como prova passada');
  });

  it('o texto de `reductionText` sem centrais não inventa a frase deles', () => {
    expect(reductionText({ related: 300, ran: 12, cap: 100, central: [] })).toBe('REDUZIDA ao tema do card: o related pedia ~300 arquivos de teste (teto 100) e rodaram 12; a suíte inteira fica no CI do PR. Reduzida não é falha.');
  });
});

// A junção do card, com git de verdade e o `vitest` falso do projeto (passa sem fazer nada): o comando que ela rodou fica em `Task.tests`.
describe('a mescla do card', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const person = (id: string, name: string) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [] }) as unknown as StaffProfile;
  const until = async (fn: () => Promise<unknown>, ms = 240_000) => {
    for (let i = 0; i * 50 < ms; i++) {
      if (await fn()) return;
      await sleep(50);
    }
    throw new Error('a condição não chegou a tempo');
  };

  /** Projeto com 25 testes que importam `src.ts` (acima do teto 20 do `related` do card que o muda). */
  async function proj(name: string, declare: 'sim' | 'nao') {
    const dir = path.join(root, name);
    await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
    await write(dir, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.1.0' } }));
    await write(dir, 'node_modules/.bin/vitest', '#!/usr/bin/env node\n');
    await write(dir, 'node_modules/.bin/vitest.cmd', '@node "%~dp0vitest" %*\r\n');
    await write(dir, 'src.ts', 'export const x = 1;\n');
    for (let i = 0; i < 25; i++) await write(dir, `tests/h${i}.test.ts`, "import { x } from '../src';\nexport const y = x;\n");
    await write(dir, '.gitignore', '.claude/\n');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.name', 'Teste');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'core.autocrlf', 'false');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'início');
    const policies = new FlowPolicies(path.join(root, `${name}-flow.json`), () => {});
    const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'rev-1': person('rev-1', 'Rui') };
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
    if (declare === 'sim') await svc.setFlowPolicy('p', { testScope: { suiteInCi: true, cap: 20, hubFanout: 5 } }, true);
    const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
    const merge = async (files: Record<string, string>): Promise<Task> => {
      const created = (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
      await svc.start('p', created.id);
      const card = await get(created.id);
      await sleep(1100);
      for (const [f, text] of Object.entries(files)) await write(card.codeAt!.path!, f, text);
      await svc.onTurnDone(card.sessionId!);
      await until(async () => {
        const c = await get(card.id);
        return c.status === 'review' && !!c.checkpoint?.sha;
      });
      await svc.update('p', card.id, { status: 'done' }, true);
      await svc.mergesSettled();
      return get(card.id);
    };
    return { dir, merge };
  }

  it('com a declaração e o `related` acima do teto: a junção roda só o tema, e o histórico diz que foi reduzida', async () => {
    const p = await proj('merge-reduzida', 'sim');
    const done = await p.merge({ 'src.ts': 'export const x = 2;\n', 'tests/novo.test.ts': "import { x } from '../src';\nexport const z = x;\n" });
    expect(done.status).toBe('done');
    expect(done.tests).toMatchObject({ ok: true, command: 'npx vitest run tests/novo.test.ts --passWithNoTests --maxWorkers=2', reduced: { related: 26, ran: 1, cap: 20, central: ['src.ts'] } });
    expect(done.history.map((h) => h.note ?? '').join('\n')).toMatch(/mesclado em main \(\w+\)\. REDUZIDA ao tema do card: o related pedia ~26 arquivos de teste \(teto 20\) e rodaram 1; a suíte inteira fica no CI do PR\./);
  });

  it('sem a declaração: o `related` de sempre, com os dois arquivos, nada reduzido', async () => {
    const p = await proj('merge-sem', 'nao');
    const done = await p.merge({ 'src.ts': 'export const x = 2;\n', 'tests/novo.test.ts': "import { x } from '../src';\nexport const z = x;\n" });
    expect(done.status).toBe('done');
    expect(done.tests?.command).toMatch(/^npx vitest run tests\/h0\.test\.ts .*tests\/novo\.test\.ts /); // os 26 testes diretos, sem teto sem a declaração
    expect(done.tests?.reduced).toBeUndefined();
    expect(done.history.map((h) => h.note ?? '').join('\n')).not.toContain('REDUZIDA');
  });

  it('tema vazio (só o arquivo central, sem teste do card): a mescla segue, sem teste rodado, e o histórico diz "indisponíveis" e que a suíte fica no CI', async () => {
    const p = await proj('merge-vazia', 'sim');
    const head = git(p.dir, 'rev-parse', 'HEAD');
    const done = await p.merge({ 'src.ts': 'export const x = 3;\n' });
    expect(done.status).toBe('done');
    expect(git(p.dir, 'rev-parse', 'HEAD')).not.toBe(head);
    expect(await fs.readFile(path.join(p.dir, 'src.ts'), 'utf8')).toBe('export const x = 3;\n');
    // Nenhuma rodada de testes verde foi gravada para a mescla.
    expect(done.tests?.ok ?? null).not.toBe(true);
    const notes = done.history.map((h) => h.note ?? '').join('\n');
    expect(notes).toContain('; testes: tema vazio: ');
    expect(notes).toContain('src.ts');
    expect(notes).toContain('a suíte inteira fica no CI do PR');
  });
});
