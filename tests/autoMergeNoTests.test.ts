import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveCiMode } from '../server/ciMode';
import { FlowPolicies } from '../server/flowPolicy';
import { hasGithubCi } from '../server/taskCode';
import { TaskService, readTasks } from '../server/tasks';
import { FLOW_PRESETS, type StaffProfile, type Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-70bf0a: a mescla automática parada por falta de testes (`no-tests`) retoma sozinha no tick quando o projeto passa a ter comando de teste ou a deixar os testes para o CI do GitHub
// (modo CI, server/ciMode.ts), uma vez por parada. Sem testes e sem o modo CI, continua parada, sem nota repetida e sem olhar o projeto quando não há card parado assim. Git, worktree de card e `npm test`
// de verdade; só as conversas são falsas. `detectTest` passa por uma sonda que conta as chamadas do `TaskService`.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: worktree por card ligada

const probe = vi.hoisted(() => ({ detect: 0 }));
vi.mock('../server/taskCode', async (original) => {
  const actual = await original<typeof import('../server/taskCode')>();
  return {
    ...actual,
    detectTest: ((...args: Parameters<typeof actual.detectTest>) => {
      probe.detect++;
      return actual.detectTest(...args);
    }) as typeof actual.detectTest,
  };
});

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-notests-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home'); // `npm test` entra na fila de validação pesada: uma só deste arquivo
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

const NO_TESTS_TEXT = 'não achei testes neste projeto (npm test, composer test ou phpunit) (a mescla automática exige testes verdes e nunca os pula)';
const CONFLICT_TEXT = 'o commit de card cancelado está no meio do caminho: mescle pelo card ou resolva antes';
const TEST = "node -e \"process.exit(require('fs').readFileSync('ok.txt','utf8').trim()==='sim'?0:1)\"";

/** `mark`: o projeto NÃO pediu testes locais (a marca "Usar o CI do GitHub", `!testarLocal`, ver server/ciMode.ts); `workflow`: tem `.github/workflows/ci.yml`. O modo CI é o `resolveCiMode` de verdade, com `hasGithubCi` de verdade. */
async function proj(name: string, opts: { mark?: boolean; workflow?: boolean } = {}) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  await fs.writeFile(path.join(dir, 'ok.txt'), 'sim');
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  if (opts.workflow) {
    await fs.mkdir(path.join(dir, '.github', 'workflows'), { recursive: true });
    await fs.writeFile(path.join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  }
  git(dir, 'init', '-q', '-b', 'work');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');

  const state = { mark: !!opts.mark, ci: 0 };
  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'bia-1': person('bia-1', 'Bia'), 'rev-1': person('rev-1', 'Rui') };
  const policies = new FlowPolicies(path.join(root, `${name}-flow.json`), () => {});
  const texts = new Map<string, string>();
  let n = 0;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async () => `s-${++n}`,
    sendTo: async (_p, session) => session,
    branchFor: async (_d, p) => `myco/${p.id}`,
    lastText: (session) => texts.get(session) ?? null,
    notify: async () => {},
    flow: policies,
    githubCi: async () => {
      state.ci++;
      const mode = await resolveCiMode('p', {
        testarLocal: async () => !state.mark,
        projectPath: async () => dir,
        repoOf: async () => ({ owner: 'o', repo: 'r' }),
        hasWorkflow: hasGithubCi,
        currentBranch: async () => 'work',
        defaultBranch: async () => 'trunk',
        temporary: async () => null,
      });
      return mode.mode === 'ci';
    },
  });
  await svc.setFlowPolicy('p', { commit: true }, true); // conclusão 'ai' herdada, NÃO escolhida: aprova e espera o clique
  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const file = path.join(dir, '.myco', 'tasks.json');
  const patch = async (id: string, fields: Record<string, unknown>) => {
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    Object.assign(all.find((t) => t.id === id)!, fields);
    await fs.writeFile(file, JSON.stringify(all));
  };
  /** O projeto tem (ou não) o script `npm test`, commitado no principal (o card o traz para a worktree antes de testar). */
  const setTests = async (on: boolean) => {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(on ? { name: 'x', scripts: { test: TEST } } : { name: 'x' }));
    git(dir, 'add', 'package.json');
    git(dir, 'commit', '-qm', on ? 'ganha testes' : 'sem testes');
  };
  await setTests(true); // o card é entregue e revisado como num projeto com testes; os testes saem depois
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início', '--allow-empty');
  /** O card entregue e aprovado pelo Rui: fica em Revisão esperando a mescla, sem `autoMerge`. */
  const approved = async (staffId: string, title: string, files: Record<string, string>) => {
    const t = (await svc.create('p', { title, staffId, reviewerId: 'rev-1' }))!;
    await svc.start('p', t.id);
    const card = await get(t.id);
    await sleep(1100); // a prova de "sem código" compara o mtime com a hora do início
    for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(card.codeAt!.path!, f), text);
    await svc.onTurnDone(card.sessionId!);
    await until(async () => (await get(t.id)).review?.sessionId);
    const review = (await get(t.id)).review!.sessionId;
    texts.set(review, 'APROVADO\n\nTudo conferido.');
    await svc.onTurnDone(review);
    await svc.mergesSettled();
    const out = await get(t.id);
    expect(out).toMatchObject({ status: 'review' });
    expect(out.autoMerge).toBeUndefined();
    return out;
  };
  const ask = (card: Task) => ({ verdict: { sessionId: card.review!.sessionId, deliveryAt: card.delivery!.at }, sha: card.checkpoint!.sha, by: 'Rui', since: new Date().toISOString() });
  /** A parada gravada no card; `code` ausente = parada antiga. */
  const stopWith = async (card: Task, detail: string, code?: 'no-tests') => patch(card.id, { autoMerge: { ...ask(card), stopped: { detail, at: new Date().toISOString(), ...(code ? { code } : {}) } } });
  const on = () => policies.set('p', { mode: 'auto', ...FLOW_PRESETS.auto, completionChosen: true });
  const tick = async () => {
    await svc.tick(new Date());
    await svc.mergesSettled();
  };
  const sweep = async () => {
    (svc as unknown as { mergeSoon(p: string, now: Date): void }).mergeSoon('p', new Date());
    await svc.mergesSettled();
  };
  const notes = (t: Task) => t.history.map((h) => h.note ?? '');
  const resumes = (t: Task) => notes(t).filter((x) => x.startsWith('mescla automática retomada')).length;
  return { dir, state, get, approved, ask, patch, setTests, stopWith, on, tick, sweep, notes, resumes };
}

describe('mescla parada por falta de testes (t-70bf0a)', () => {
  it('o projeto ganha comando de teste: a parada (gravada ou antiga, só com o texto) retoma uma vez no tick, sem nota repetida antes disso', async () => {
    const p = await proj('ganha-testes');
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    const b = await p.approved('bia-1', 'B', { 'b.txt': 'do B\n' });
    await p.setTests(false);
    await p.on();
    await p.patch(a.id, { autoMerge: p.ask(a) });
    await p.sweep(); // a recusa real do `mergeCode`: grava o código
    expect((await p.get(a.id)).autoMerge?.stopped).toMatchObject({ code: 'no-tests', detail: expect.stringMatching(/^não achei testes neste projeto/) });
    await p.stopWith(b, NO_TESTS_TEXT); // parada antiga: só o detail

    await p.tick(); // continua sem testes e sem CI: parado, sem nota nova
    await p.tick();
    for (const c of [a, b]) {
      const t = await p.get(c.id);
      expect(t).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: expect.stringMatching(/^não achei testes/) } } });
      expect(p.resumes(t)).toBe(0);
    }
    expect(p.notes(await p.get(a.id)).filter((x) => x.startsWith('mescla automática parou')).length).toBe(1);

    await p.setTests(true);
    await p.tick();
    await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');

    for (const c of [a, b]) {
      const t = await p.get(c.id);
      expect(t.merged).toBeTruthy();
      expect(p.notes(t)).toContain('mescla automática retomada: o projeto passou a ter comando de testes (a mescla segue exigindo testes verdes)');
      expect(p.resumes(t)).toBe(1);
    }
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('sem card parado por falta de testes o tick não olha o projeto (nem detectTest nem o modo CI); parada por outro motivo não retoma', async () => {
    const p = await proj('ocioso');
    const start = probe.detect; // a sonda é do arquivo todo: conta só o que este teste fez
    await p.tick();
    expect([probe.detect - start, p.state.ci]).toEqual([0, 0]);

    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    await p.on();
    await p.stopWith(a, CONFLICT_TEXT);
    const detects = probe.detect;
    await p.tick();
    expect(probe.detect).toBe(detects);
    expect(p.state.ci).toBe(0);
    expect(await p.get(a.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: CONFLICT_TEXT } } });

    // Com o card parado por falta de testes e o projeto COM testes, aí sim a conferência roda (uma vez por tick, não por card).
    await p.stopWith(a, NO_TESTS_TEXT);
    await p.tick();
    expect(probe.detect).toBeGreaterThan(detects);
  });

  it('sem comando de teste, com a marca do CI e workflow: a mescla entra e o card diz que os testes ficaram para o CI; a parada antiga retoma quando a marca liga', async () => {
    const p = await proj('ci', { mark: true, workflow: true });
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    const b = await p.approved('bia-1', 'B', { 'b.txt': 'do B\n' });
    await p.setTests(false);
    await p.on();
    await p.patch(a.id, { autoMerge: p.ask(a) });
    await p.sweep();

    const done = await p.get(a.id);
    expect(done).toMatchObject({ status: 'done' });
    expect(done.merged).toBeTruthy();
    expect(p.notes(done).some((x) => /^mesclado em work \(\w+\); testes: ficaram para o CI do GitHub/.test(x))).toBe(true);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');

    p.state.mark = false; // sem a marca: o projeto pede os testes na máquina, e ele não os tem
    await p.stopWith(b, NO_TESTS_TEXT);
    await p.tick();
    expect((await p.get(b.id)).autoMerge?.stopped).toBeDefined();
    p.state.mark = true;
    await p.tick();
    await until(async () => (await p.get(b.id)).status === 'done');
    const t = await p.get(b.id);
    expect(p.notes(t)).toContain('mescla automática retomada: o projeto passou a deixar os testes para o CI do GitHub (modo CI do projeto)');
    expect(p.notes(t).some((x) => x.includes('testes: ficaram para o CI do GitHub'))).toBe(true);
  });

  it('marca ligada sem workflow, ou workflow sem a marca: para por falta de testes como antes, e continua parado nos ticks', async () => {
    const semWorkflow = await proj('marca-sem-workflow', { mark: true });
    const semMarca = await proj('workflow-sem-marca', { workflow: true });
    for (const p of [semWorkflow, semMarca]) {
      const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
      await p.setTests(false);
      await p.on();
      await p.patch(a.id, { autoMerge: p.ask(a) });
      await p.sweep();
      expect((await p.get(a.id)).autoMerge?.stopped).toMatchObject({ code: 'no-tests' });
      await p.tick();
      await p.tick();
      const t = await p.get(a.id);
      expect(t).toMatchObject({ status: 'review', autoMerge: { stopped: { code: 'no-tests' } } });
      expect(p.resumes(t)).toBe(0);
      await expect(fs.stat(path.join(p.dir, 'a.txt'))).rejects.toThrow();
    }
  });
});
