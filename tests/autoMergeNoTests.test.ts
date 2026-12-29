import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlowPolicies } from '../server/flowPolicy';
import { TaskService, ownAlerts, readTasks, stuckReason } from '../server/tasks';
import { mergeNoticeOf } from '../shared/mergeNotice';
import { FLOW_PRESETS, type StaffProfile, type Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-70bf0a + t-fd91d5: projeto sem comando de testes nem modo CI (server/ciMode.ts): a mescla automática nem é tentada; o card fica em mescla manual (`Task.mergeNotice`), sem parada nem alerta, e a parada
// antiga por falta de testes migra para isso no tick. Quando o projeto passa a ter comando de teste ou a deixar os testes para o CI do GitHub, a mescla é pedida de novo (uma vez). Sem nota repetida e sem olhar
// o projeto quando não há card nessa situação. Git, worktree de card e `npm test` de verdade; só as conversas são falsas. `detectTest` passa por uma sonda que conta as chamadas do `TaskService`.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: worktree por card ligada

const probe = vi.hoisted(() => ({ detect: 0, integrated: 0, read: 0 }));
vi.mock('../server/taskCode', async (original) => {
  const actual = await original<typeof import('../server/taskCode')>();
  return {
    ...actual,
    detectTest: ((...args: Parameters<typeof actual.detectTest>) => {
      probe.detect++;
      return actual.detectTest(...args);
    }) as typeof actual.detectTest,
    integratedSha: ((...args: Parameters<typeof actual.integratedSha>) => {
      probe.integrated++;
      return actual.integratedSha(...args);
    }) as typeof actual.integratedSha,
    readCode: ((...args: Parameters<typeof actual.readCode>) => {
      probe.read++;
      return actual.readCode(...args);
    }) as typeof actual.readCode,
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

/** `ci`: o projeto começa no modo CI (ver server/ciMode.ts). */
async function proj(name: string, opts: { ci?: boolean } = {}) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  await fs.writeFile(path.join(dir, 'ok.txt'), 'sim');
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'init', '-q', '-b', 'work');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');

  // `ci`: o que o modo CI do projeto (`resolveCiMode`, coberto em tests/ciMode.test.ts) responde agora; `asked`: quantas vezes o `TaskService` perguntou.
  const state = { ci: !!opts.ci, asked: 0 };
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
      state.asked++;
      return state.ci;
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
  /** O card entregue e aprovado pelo Rui, sem conferir o desfecho: com a conclusão por IA ligada (`on`), a aprovação já decide se pede a mescla. */
  const deliver = async (staffId: string, title: string, files: Record<string, string>) => {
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
    return get(t.id);
  };
  /** O card entregue e aprovado pelo Rui: fica em Revisão esperando a mescla, sem `autoMerge`. */
  const approved = async (staffId: string, title: string, files: Record<string, string>) => {
    const out = await deliver(staffId, title, files);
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
  return { dir, state, get, deliver, approved, ask, patch, setTests, stopWith, on, tick, sweep, notes };
}

describe('projeto sem testes: mescla manual, sem parada nem alerta (t-fd91d5, parte da t-70bf0a)', () => {
  it('aprovação com a conclusão por IA ligada e sem testes: não arma nem tenta a mescla; o card guarda o aviso de mescla manual e nada acende na caixa', async () => {
    const p = await proj('aprova-sem-testes');
    await p.setTests(false);
    await p.on();
    const a = await p.deliver('ana-1', 'A', { 'a.txt': 'do A\n' });
    expect(a).toMatchObject({ status: 'review', mergeNotice: { state: 'manual', code: 'no-tests', title: 'Mescla manual (projeto sem testes)', actions: ['merge-by-card'], deliveryAt: a.delivery!.at } });
    expect(a.autoMerge).toBeUndefined();
    expect(a.merged).toBeUndefined();
    expect(p.notes(a)).toContain('aprovada por Rui; mescla manual (projeto sem testes)');
    expect(stuckReason(a)).toBeNull();
    expect(ownAlerts([a])).toEqual([]);

    await p.tick();
    await p.tick();
    const t = await p.get(a.id);
    expect(t).toMatchObject({ status: 'review', mergeNotice: { code: 'no-tests' } });
    expect(t.autoMerge).toBeUndefined();
    expect(t.history.length).toBe(a.history.length); // sem nota repetida a cada tick
    await expect(fs.stat(path.join(p.dir, 'a.txt'))).rejects.toThrow(); // nada foi mesclado
  });

  it('card em mescla manual sem testes: os ticks seguintes só conferem os testes (uma leitura por rodada), sem git do card (merge-base, readCode) e sem gastar o teto do tick', async () => {
    const p = await proj('manual-sem-git');
    await p.setTests(false);
    await p.on();
    const a = await p.deliver('ana-1', 'A', { 'a.txt': 'do A\n' });
    const b = await p.deliver('bia-1', 'B', { 'b.txt': 'do B\n' });
    for (const c of [a, b]) expect(c).toMatchObject({ mergeNotice: { code: 'no-tests' } });
    const before = { ...probe };
    await p.tick();
    await p.tick();
    await p.tick();
    expect(probe.integrated).toBe(before.integrated);
    expect(probe.read).toBe(before.read);
    expect(probe.detect - before.detect).toBeLessThanOrEqual(3); // no máximo uma por rodada, não uma por card
    for (const c of [a, b]) expect(await p.get(c.id)).toMatchObject({ status: 'review', mergeNotice: { code: 'no-tests' } });
  });

  it('projeto com testes: a aprovação pede a mescla, os testes rodam e o card vai a pronto, sem aviso de mescla manual (comportamento de sempre)', async () => {
    const p = await proj('aprova-com-testes');
    await p.on();
    const a = await p.deliver('ana-1', 'A', { 'a.txt': 'do A\n' });
    await until(async () => (await p.get(a.id)).status === 'done');
    const t = await p.get(a.id);
    expect(t.merged).toBeTruthy();
    expect(t.mergeNotice).toBeUndefined();
    expect(p.notes(t).some((x) => x.includes('mescla manual'))).toBe(false);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('o card armado antes e a parada antiga por falta de testes viram mescla manual no tick (sem alerta); o projeto que ganha testes pede a mescla de novo, uma vez, sem aviso sobrando', async () => {
    const p = await proj('ganha-testes');
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    const b = await p.approved('bia-1', 'B', { 'b.txt': 'do B\n' });
    await p.setTests(false);
    await p.on();
    await p.patch(a.id, { autoMerge: p.ask(a) }); // armado antes de a aprovação conferir os testes
    await p.sweep();
    await p.stopWith(b, NO_TESTS_TEXT); // parada antiga: só o detail (caso do card parado com alerta aceso)
    expect(ownAlerts([await p.get(b.id)]).length).toBe(1);
    await p.tick();
    await p.tick();

    for (const c of [a, b]) {
      const t = await p.get(c.id);
      expect(t).toMatchObject({ status: 'review', mergeNotice: { state: 'manual', code: 'no-tests' } });
      expect(t.autoMerge).toBeUndefined();
      expect(stuckReason(t)).toBeNull();
      expect(ownAlerts([t])).toEqual([]);
      expect(p.notes(t).filter((x) => x === 'mescla automática não tentada: mescla manual (projeto sem testes)').length).toBe(1);
    }

    await p.setTests(true);
    await p.tick();
    await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');
    for (const c of [a, b]) {
      const t = await p.get(c.id);
      expect(t.merged).toBeTruthy();
      expect(t.mergeNotice).toBeUndefined();
      expect(p.notes(t).filter((x) => x.startsWith('mescla automática pedida')).length).toBe(1);
    }
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('sem card parado por falta de testes o tick não olha o projeto (nem detectTest nem o modo CI); parada por outro motivo não retoma nem vira mescla manual', async () => {
    const p = await proj('ocioso');
    const start = probe.detect; // a sonda é do arquivo todo: conta só o que este teste fez
    await p.tick();
    expect([probe.detect - start, p.state.asked]).toEqual([0, 0]);

    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    await p.on();
    await p.stopWith(a, CONFLICT_TEXT);
    const detects = probe.detect;
    await p.tick();
    expect(probe.detect).toBe(detects);
    expect(p.state.asked).toBe(0);
    expect(await p.get(a.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: CONFLICT_TEXT } } });
    expect((await p.get(a.id)).mergeNotice).toBeUndefined();

    // Com o card parado por falta de testes, aí sim a conferência roda.
    await p.stopWith(a, NO_TESTS_TEXT);
    await p.tick();
    expect(probe.detect).toBeGreaterThan(detects);
  });

  it('modo CI sem comando de teste: a mescla entra (não é mescla manual); sem o modo CI o card vira mescla manual, e quando o modo volta a ser CI a mescla é pedida de novo, sem nota a cada tick', async () => {
    const p = await proj('ci', { ci: true });
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    const b = await p.approved('bia-1', 'B', { 'b.txt': 'do B\n' });
    await p.setTests(false);
    await p.on();
    await p.patch(a.id, { autoMerge: p.ask(a) });
    await p.sweep();

    const done = await p.get(a.id);
    expect(done).toMatchObject({ status: 'done' });
    expect(done.merged).toBeTruthy();
    expect(done.mergeNotice).toBeUndefined();
    expect(p.notes(done).some((x) => /^mesclado em work \(\w+\); testes: ficaram para o CI do GitHub/.test(x))).toBe(true);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');

    p.state.ci = false; // modo local (sem workflow, testarLocal, branch protegido ou testes locais temporários): a mescla recusaria
    await p.stopWith(b, NO_TESTS_TEXT);
    await p.tick();
    const manual = await p.get(b.id);
    expect(manual).toMatchObject({ status: 'review', mergeNotice: { state: 'manual', code: 'no-tests' } });
    expect(manual.autoMerge).toBeUndefined();
    await p.tick();
    await p.tick();
    expect((await p.get(b.id)).history.length).toBe(manual.history.length);

    p.state.ci = true; // o modo voltou a ser CI
    await p.tick();
    await until(async () => (await p.get(b.id)).status === 'done');
    const t = await p.get(b.id);
    expect(t.mergeNotice).toBeUndefined();
    expect(p.notes(t).filter((x) => x.startsWith('mescla automática pedida')).length).toBe(1);
    expect(p.notes(t).some((x) => x.includes('testes: ficaram para o CI do GitHub'))).toBe(true);
  });

  it('modo local sem comando de teste: a mescla nem é tentada (o card vira mescla manual, com o código intacto no principal) e continua assim nos ticks', async () => {
    const p = await proj('local');
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    await p.setTests(false);
    await p.on();
    await p.patch(a.id, { autoMerge: p.ask(a) });
    await p.sweep();
    const first = await p.get(a.id);
    expect(first).toMatchObject({ status: 'review', mergeNotice: { state: 'manual', code: 'no-tests' } });
    expect(first.autoMerge).toBeUndefined();
    await p.tick();
    await p.tick();
    const t = await p.get(a.id);
    expect(t.history.length).toBe(first.history.length);
    expect(ownAlerts([t])).toEqual([]);
    await expect(fs.stat(path.join(p.dir, 'a.txt'))).rejects.toThrow();
  });

  it('a mescla automática que para por outro motivo grava o aviso com o motivo e as ações (stopped.code), e a caixa segue avisando', async () => {
    const p = await proj('para-politica');
    const a = await p.approved('ana-1', 'A', { 'a.txt': 'do A\n' });
    await p.patch(a.id, { autoMerge: p.ask(a) }); // a política não manda a IA concluir (não escolhida): `autoMergeOne` para por política
    await p.sweep();
    const t = await p.get(a.id);
    expect(t.autoMerge?.stopped).toMatchObject({ code: 'policy' });
    expect(t.mergeNotice).toMatchObject({ state: 'stopped', code: 'policy', actions: ['merge-by-card'], deliveryAt: t.delivery!.at, since: t.autoMerge!.stopped!.at, detail: expect.stringMatching(/^a política de fluxo/) });
    expect(mergeNoticeOf(t)).toEqual(t.mergeNotice);
    expect(ownAlerts([t]).length).toBe(1);
  });
});
