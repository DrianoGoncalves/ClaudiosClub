import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlowPolicies } from '../server/flowPolicy';
import { CodeError, WORKTREE_CHANGED } from '../server/taskCode';
import { TaskService, readTasks } from '../server/tasks';
import { FLOW_PRESETS, type StaffProfile, type Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-240897: a mescla automática parada por um motivo que passa (política desligada que voltou; worktree do card que só recebeu merge da base depois da entrega) retoma sozinha no tick, uma vez por causa.
// O que não passa (commit próprio depois da entrega, parada de outro motivo) continua parado. Git, worktree de card e `npm test` de verdade; só as conversas são falsas, e o `mergeCode` passa por uma sonda
// que conta as chamadas e pode falhar com o erro que a retomada precisa rever (a causa que "volta" sem a worktree ter mudado).
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: worktree por card ligada

const probe = vi.hoisted(() => ({ calls: 0, fail: null as Error | null }));
vi.mock('../server/taskCode', async (original) => {
  const actual = await original<typeof import('../server/taskCode')>();
  return {
    ...actual,
    mergeCode: (async (...args: Parameters<typeof actual.mergeCode>) => {
      probe.calls++;
      if (probe.fail) throw probe.fail;
      return actual.mergeCode(...args);
    }) as typeof actual.mergeCode,
  };
});

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-resume-'));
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

const POLICY_TEXT = 'a política de fluxo do projeto não manda mais a IA concluir: a mescla fica com você';
const OTHER_TEXT = 'os testes ficaram vermelhos com a mescla; o responsável não tem conversa de trabalho para devolver'; // terminal: a retomada não a reavalia (a falta de testes é reavaliada, ver tests/autoMergeNoTests.test.ts)

/** Projeto com política que pede o clique (aprovar não mescla), três funcionários com card em worktree própria e o Rui de revisor. */
async function proj(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const test = "node -e \"process.exit(require('fs').readFileSync('ok.txt','utf8').trim()==='sim'?0:1)\"";
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test } }));
  await fs.writeFile(path.join(dir, 'ok.txt'), 'sim');
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');

  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'bia-1': person('bia-1', 'Bia'), 'caio-1': person('caio-1', 'Caio'), 'rev-1': person('rev-1', 'Rui') };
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
  });
  await svc.setFlowPolicy('p', { commit: true }, true); // conclusão 'ai' herdada, NÃO escolhida: aprova e espera o clique
  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const file = path.join(dir, '.myco', 'tasks.json');
  const patch = async (id: string, fields: Record<string, unknown>) => {
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    Object.assign(all.find((t) => t.id === id)!, fields);
    await fs.writeFile(file, JSON.stringify(all));
  };
  /** O card entregue (o checkpoint commita `files` na worktree do card) e aprovado pelo Rui: fica em Revisão esperando a mescla, sem `autoMerge`. */
  const approved = async (staffId: string, title: string, files: Record<string, string>) => {
    const t = (await svc.create('p', { acceptance: '1. ok', title, staffId, reviewerId: 'rev-1' }))!;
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
  /** O estado de antes: a mescla automática pedida para a entrega aprovada. */
  const ask = (card: Task) => ({ verdict: { sessionId: card.review!.sessionId, deliveryAt: card.delivery!.at }, sha: card.checkpoint!.sha, by: 'Rui', since: new Date().toISOString() });
  /** A parada gravada no card; `code` ausente = parada antiga. */
  const stopWith = async (card: Task, detail: string, code?: 'policy' | 'worktree') => patch(card.id, { autoMerge: { ...ask(card), stopped: { detail, at: new Date().toISOString(), ...(code ? { code } : {}) } } });
  /** O principal anda e o Club traz o principal para o card (como `mergeCard`): a ponta passa a ter só o merge de sincronização; devolve o sha dela. */
  const sync = async (card: Task, name = 'main.txt') => {
    await fs.writeFile(path.join(dir, name), `${name}\n`);
    git(dir, 'add', name);
    git(dir, 'commit', '-qm', `commit do dono em ${name}`);
    git(card.codeAt!.path!, 'merge', '--no-edit', '-m', `Merge main em ${card.codeAt!.branch}`, git(dir, 'rev-parse', 'HEAD'));
    return git(card.codeAt!.path!, 'rev-parse', 'HEAD');
  };
  const own = (card: Task) => {
    const wt = card.codeAt!.path!;
    return fs.writeFile(path.join(wt, 'extra.txt'), 'mexi depois da entrega\n').then(() => {
      git(wt, 'add', 'extra.txt');
      git(wt, 'commit', '-qm', 'mexi depois da entrega');
    });
  };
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
  return { dir, svc, get, approved, ask, patch, stopWith, sync, own, on, tick, sweep, notes, resumes };
}

describe('mescla parada que o Club reavalia (t-240897)', () => {
  it('política desligada: a parada grava o motivo, e só com a política de volta a "ai" escolhida o tick a retoma e o card vai a Finalizado', async () => {
    const p = await proj('politica');
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    await p.patch(a.id, { autoMerge: p.ask(a) }); // a mescla foi pedida quando a política mandava a IA concluir...
    await p.sweep(); // ...e agora ela não manda mais: a varredura para o card
    const stopped = await p.get(a.id);
    expect(stopped.autoMerge?.stopped).toMatchObject({ detail: POLICY_TEXT, code: 'policy' });
    const calls = probe.calls;

    await p.tick(); // política ainda desligada: continua parado
    await p.tick();
    expect(await p.get(a.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { code: 'policy' } } });
    expect(probe.calls).toBe(calls);

    await p.on();
    await p.tick();
    await until(async () => (await p.get(a.id)).status === 'done');

    const done = await p.get(a.id);
    expect(done.merged).toBeTruthy();
    expect(p.notes(done)).toContain('mescla automática retomada: a parada por política desligada não vale mais');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('worktree que só recebeu merge da base depois da entrega retoma; com commit próprio depois da entrega (ou arquivo sujo) continua parada', async () => {
    const p = await proj('worktree');
    const a =await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    const b = await p.approved('bia-1', 'B', { 'b.txt': 'do B\n' });
    const c = await p.approved('caio-1', 'C', { 'c.txt': 'do C\n' });
    await p.sync(a, 'm1.txt'); // só o merge da base
    await p.sync(b, 'm2.txt');
    await p.own(b); // ...e um commit do funcionário
    await p.sync(c, 'm3.txt');
    await fs.writeFile(path.join(c.codeAt!.path!, 'solto.txt'), 'sem commit\n'); // ...e um arquivo sujo
    for (const card of [a, b, c]) await p.stopWith(card, WORKTREE_CHANGED, 'worktree');
    await p.on();
    const calls = probe.calls;

    await p.tick();
    await until(async () => (await p.get(a.id)).status === 'done');

    expect(p.notes(await p.get(a.id))).toContain('mescla automática retomada: a parada por worktree mudada (só recebeu merge da base depois da entrega) não vale mais');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    for (const card of [b, c]) expect(await p.get(card.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { code: 'worktree', detail: WORKTREE_CHANGED } } });
    expect(probe.calls).toBe(calls + 1); // só a mescla do A
    await p.tick();
    expect(probe.calls).toBe(calls + 1);
  });

  it('a recusa real do commit próprio grava o código da worktree e segue terminal', async () => {
    const p = await proj('worktree-real');
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    await p.sync(a);
    await p.own(a);
    await p.on();
    await p.patch(a.id, { autoMerge: p.ask(a) });
    await p.sweep();
    expect((await p.get(a.id)).autoMerge?.stopped).toMatchObject({ code: 'worktree', detail: WORKTREE_CHANGED });

    await p.tick();
    await p.tick();
    expect(await p.get(a.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { code: 'worktree' } } });
    expect(await p.get(a.id).then((t) => p.resumes(t))).toBe(0);
  });

  it('parada antiga, sem código, dos dois motivos é reconhecida pelo texto; outra parada antiga não retoma', async () => {
    const p = await proj('antigas');
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    const b = await p.approved('bia-1', 'B', { 'b.txt': 'do B\n' });
    const c = await p.approved('caio-1', 'C', { 'c.txt': 'do C\n' });
    await p.sync(a);
    await p.stopWith(a, 'a worktree do card mudou depois da entrega: entregue de novo antes de mesclar'); // sem `code`
    await p.stopWith(b, POLICY_TEXT);
    await p.stopWith(c, OTHER_TEXT);
    expect((await p.get(a.id)).autoMerge?.stopped?.code).toBeUndefined();
    await p.on();
    const calls = probe.calls;

    await p.tick();
    await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');

    expect(probe.calls).toBe(calls + 2);
    expect(p.notes(await p.get(a.id)).some((x) => x.startsWith('mescla automática retomada: a parada por worktree mudada'))).toBe(true);
    expect(p.notes(await p.get(b.id))).toContain('mescla automática retomada: a parada por política desligada não vale mais');
    expect(await p.get(c.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: OTHER_TEXT } } });
    await p.tick();
    expect((await p.get(c.id)).autoMerge?.stopped).toBeDefined();
  });

  it('teto: a mesma causa não retoma em laço (uma retomada por ponta da worktree); a causa que muda (a base entrou de novo) retoma outra vez', async () => {
    const p = await proj('teto');
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    await p.sync(a, 'm1.txt');
    await p.stopWith(a, WORKTREE_CHANGED, 'worktree');
    await p.on();
    probe.fail = new CodeError(WORKTREE_CHANGED, 'no-delivery'); // a mescla acha de novo "mudou" sem a worktree ter mudado
    const calls = probe.calls;
    try {
      await p.tick(); // retoma uma vez, a mescla volta a parar
      await until(async () => (await p.get(a.id)).autoMerge?.stopped?.code === 'worktree' && probe.calls === calls + 1);
      await p.svc.mergesSettled();
      for (let i = 0; i < 3; i++) await p.tick();

      const again = await p.get(a.id);
      expect(again).toMatchObject({ status: 'review', autoMerge: { stopped: { code: 'worktree' }, resumed: { code: 'worktree' } } });
      expect(p.resumes(again)).toBe(1);
      expect(probe.calls).toBe(calls + 1);

      // A base entrou de novo no card: outra ponta, outra causa.
      await p.sync(a, 'm2.txt');
      await p.tick();
      await until(async () => probe.calls === calls + 2);
      await p.svc.mergesSettled();
      expect(p.resumes(await p.get(a.id))).toBe(2);
    } finally {
      probe.fail = null;
    }
    await p.tick();
    expect(probe.calls).toBe(calls + 2);
  });
});
