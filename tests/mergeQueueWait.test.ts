import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { acquire, release } from '../scripts/hooks/heavy-lock.mjs';
import { FlowPolicies } from '../server/flowPolicy';
import { heavyLockDir } from '../server/heavyQueue';
import { CodeError, MERGE_QUEUE_WAIT_MS, MERGING_STALE_MS, TEST_TIMEOUT_MS, mergeCode, type CodePlace } from '../server/taskCode';
import { TaskService, readTasks } from '../server/tasks';
import { withNow } from '../server/taskNow';
import { FLOW_PRESETS, type StaffProfile, type Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-37668a: a mescla que espera a fila de validação da máquina tem prazo. Teto da espera (`queue-wait`, sem deixar `MERGE_HEAD` no principal), marca `merging` sem desfecho abortada pelo prazo (volta como
// nova tentativa, uma nota só, sem teto de tentativas) e o motivo da espera no estado "agora" (`merge-wait-machine`). Git e `npm test` de verdade; a trava da fila é a de verdade, segurada pelo teste.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: worktree por card ligada

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-queuewait-'));
  process.env.MYCO_HOME = path.join(root, 'myco-home'); // a fila de validação pesada desta suíte é só dela
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const person = (id: string, name: string) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [] }) as unknown as StaffProfile;
const until = async (fn: () => Promise<unknown>, ms = 120_000) => {
  for (let i = 0; i * 50 < ms; i++) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error('a condição não chegou a tempo');
};
const TEST = "node -e \"process.exit(require('fs').readFileSync('ok.txt','utf8').trim()==='sim'?0:1)\"";

async function repo(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: TEST } }));
  await fs.writeFile(path.join(dir, 'ok.txt'), 'sim');
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');
  return dir;
}

/** Segura a vaga da fila de validação da máquina (a deste arquivo) como uma prova longa faria. */
const hold = (label = 'testes de myco-card-t-zzz') => acquire({ dir: heavyLockDir(), key: `segura-${label}`, pid: process.pid, label, leaseMs: 3_600_000, maxWaitMs: Infinity });
const unhold = (label = 'testes de myco-card-t-zzz') => release(heavyLockDir(), `segura-${label}`);

describe('prazos da mescla (constantes)', () => {
  it('o teto da fila é 45 min, e o corte da marca é derivado: teto + testes + 15 min, nunca menor que a soma', () => {
    expect(MERGE_QUEUE_WAIT_MS).toBe(45 * 60_000);
    expect(MERGING_STALE_MS).toBe(MERGE_QUEUE_WAIT_MS + TEST_TIMEOUT_MS + 15 * 60_000);
    expect(MERGING_STALE_MS).toBe(90 * 60_000);
  });
});

describe('o teto da espera pela fila da máquina (mergeCode)', () => {
  it('vencido o teto: `queue-wait`, nada mesclado e o merge --no-commit do principal desfeito (sem MERGE_HEAD)', async () => {
    const dir = await repo('teto');
    const wt = path.join(root, 'teto-wt');
    git(dir, 'worktree', 'add', '-q', '-b', 'feat', wt);
    await fs.writeFile(path.join(wt, 'a.txt'), 'do A\n');
    git(wt, 'add', 'a.txt');
    git(wt, 'commit', '-qm', 'A');
    const place: CodePlace = { where: 'worktree', path: wt, branch: 'feat' };
    await hold();
    try {
      const err = await mergeCode(dir, place, 'A', { upTo: git(wt, 'rev-parse', 'HEAD'), queueWaitMaxMs: 400 }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(CodeError);
      expect(err).toMatchObject({ code: 'queue-wait' });
      expect(() => git(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow(); // o principal não ficou no meio da mescla
      expect(git(dir, 'status', '--porcelain', '--', '.', ':!.myco')).toBe('');
      expect(git(dir, 'log', '--oneline')).not.toMatch(/Merge feat/);
    } finally {
      await unhold();
    }
  });
});

describe('a marca merging sem desfecho (serviço, git e fila de verdade)', () => {
  it('a espera aparece em Task.now; passado o prazo a tentativa é abortada e volta como retry (uma nota, sem teto); liberada a fila, a mescla entra', async () => {
    const dir = await repo('marca');
    const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'rev-1': person('rev-1', 'Rui') };
    const policies = new FlowPolicies(path.join(root, 'marca-flow.json'), () => {});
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
    });
    await svc.setFlowPolicy('p', { commit: true }, true);
    const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
    const patch = async (id: string, fields: Record<string, unknown>) => {
      const file = path.join(dir, '.myco', 'tasks.json');
      const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
      Object.assign(all.find((t) => t.id === id)!, fields);
      await fs.writeFile(file, JSON.stringify(all));
    };
    const created = (await svc.create('p', { acceptance: '1. ok', title: 'A', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await svc.start('p', created.id);
    const card = await get(created.id);
    await sleep(1100); // a prova de "sem código" compara o mtime com a hora do início
    await fs.writeFile(path.join(card.codeAt!.path!, 'a.txt'), 'do A\n');
    await svc.onTurnDone(card.sessionId!);
    await until(async () => (await get(created.id)).review?.sessionId);
    const review = (await get(created.id)).review!.sessionId;
    texts.set(review, 'APROVADO\n\nTudo conferido.');
    await svc.onTurnDone(review);
    await svc.mergesSettled();
    const out = await get(created.id);
    expect(out).toMatchObject({ status: 'review' });
    const ask = { verdict: { sessionId: out.review!.sessionId, deliveryAt: out.delivery!.at }, sha: out.checkpoint!.sha, by: 'Rui', since: new Date().toISOString() };
    await policies.set('p', { mode: 'auto', ...FLOW_PRESETS.auto, completionChosen: true });
    const sweep = (now: Date) => (svc as unknown as { mergeSoon(p: string, now: Date): void }).mergeSoon('p', now);
    const nowOf = async (id: string) => {
      const list = (await svc.list('p'))!;
      return withNow(list, await svc.nowInputs('p', list)).find((t) => t.id === id)!.now;
    };
    const waits = (t: Task) => t.history.map((h) => h.note ?? '').filter((x) => x.startsWith('mescla automática em espera (nova tentativa'));

    await hold();
    await patch(created.id, { autoMerge: ask });
    for (const attempt of [1, 2]) {
      sweep(new Date(Date.now() + 3_600_000)); // a espera atrás da trava segurada (na 2ª volta, a nova tentativa já venceu)
      await until(async () => (await nowOf(created.id))?.code === 'merge-wait-machine');
      expect(await nowOf(created.id)).toMatchObject({ code: 'merge-wait-machine', actor: 'system', holder: 'testes de myco-card-t-zzz', next: { event: 'heavy-queue' } });
      expect((await get(created.id)).autoMerge?.merging).toBeTruthy();

      sweep(new Date(Date.now() + MERGING_STALE_MS + 60_000)); // a marca passou do prazo: a tentativa em curso é abortada
      await until(async () => !(await get(created.id)).autoMerge?.merging);
      const retried = await get(created.id);
      expect(retried.autoMerge).toMatchObject({ retry: { attempts: attempt }, wait: { why: 'retry' } });
      expect(retried.autoMerge?.stopped).toBeUndefined(); // sem teto de tentativas, nunca para por esperar a máquina
      expect(waits(retried)).toHaveLength(1); // a nota é uma só, não uma por volta
      await svc.mergesSettled();
      expect((await nowOf(created.id))?.code).toBe('merge-retry');
    }

    await unhold();
    sweep(new Date(Date.now() + 3_600_000)); // a fila andou: a nova tentativa pega a vez e a mescla entra
    await until(async () => (await get(created.id)).status === 'done');
    expect((await get(created.id)).merged).toBeTruthy();
    expect(git(dir, 'log', '--oneline')).toMatch(/Merge myco/);
    await svc.mergesSettled();
  });
});
