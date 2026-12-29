import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlowPolicies } from '../server/flowPolicy';
import { ProjectPauses } from '../server/projectPause';
import { ensureWorktree } from '../server/staff/worktree';
import { readFlaky } from '../server/flakyTests';
import { CodeError, locateCode, mergeCode, type TestExec } from '../server/taskCode';
import { TaskService, ownAlerts, readTasks } from '../server/tasks';
import { FLOW_PRESETS, type StaffProfile, type Task, type TestRun } from '../shared/model';
import { removeTemp } from './support/tmp';
import { BLOCK } from './support/reviewText';

// Mescla automática na aprovação (t-98d683): com a conclusão por IA ESCOLHIDA pelo dono, a aprovação mescla a worktree do funcionário até o commit da entrega, sem o clique, e leva a "pronto".
// Git, worktree e `npm test` de verdade; só as conversas são falsas. O `mergeCode` passa por uma sonda (conta quantas mesclas rodam ao mesmo tempo e quantas vezes é chamado).
// Cada teste começa cards (a worktree avança à base, git de verdade) e roda `npm test` na mescla: na máquina cheia passa de 3 min.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });

const probe = vi.hoisted(() => ({ active: 0, max: 0, calls: 0, integrated: 0, pause: 0, fail: null as Error | null, onRun: null as (() => void) | null, exec: null as import('../server/taskCode').TestExec | null }));
vi.mock('../server/taskCode', async (original) => {
  const actual = await original<typeof import('../server/taskCode')>();
  return {
    ...actual,
    // Conta as conferências "a entrega já está no principal" (o git que a reconciliação do tick faz por card).
    integratedSha: ((...args: Parameters<typeof actual.integratedSha>) => {
      probe.integrated++;
      return actual.integratedSha(...args);
    }) as typeof actual.integratedSha,
    mergeCode: (async (...args: Parameters<typeof actual.mergeCode>) => {
      probe.calls++;
      probe.active++;
      probe.max = Math.max(probe.max, probe.active);
      try {
        if (probe.pause) await new Promise((r) => setTimeout(r, probe.pause));
        probe.onRun?.();
        if (probe.fail) throw probe.fail;
        // Um runner falso de testes (a repetição de teste instável, t-49bd89), no lugar do `npm test` de verdade.
        const [dir, place, title, opts] = args;
        return await actual.mergeCode(dir, place, title, probe.exec ? { ...opts, exec: probe.exec } : opts);
      } finally {
        probe.active--;
      }
    }) as typeof actual.mergeCode,
  };
});

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-automerge-'));
  // A mescla roda `npm test` pelo runTests, que entra na fila de validação pesada da máquina (server/heavyQueue.ts): aqui, uma fila só deste arquivo.
  process.env.MYCO_HOME = path.join(root, 'myco-home');
});
afterAll(async () => {
  if (homeBefore === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = homeBefore;
  await removeTemp(root);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const person = (id: string, name: string, worktree: boolean) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree, servers: [] }) as unknown as StaffProfile;
const until = async (fn: () => Promise<unknown>, ms = 240_000) => {
  for (let i = 0; i * 50 < ms; i++) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error('a condição não chegou a tempo');
};

type Policy = 'auto' | 'unchosen' | 'none';

/** Projeto git com testes que passam ou falham conforme `ok.txt`; Ana e Bia têm worktree, Rui revisa. `policy`: 'auto' = preset Automático (conclusão por IA escolhida); 'unchosen' = só o commit mexido (conclusão 'ai' herdada); 'none' = sem política gravada. */
async function proj(name: string, opts: { policy?: Policy; tests?: boolean; vitest?: boolean } = {}) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  if (opts.tests !== false) {
    const test = "node -e \"process.exit(require('fs').readFileSync('ok.txt','utf8').trim()==='sim'?0:1)\"";
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test } }));
    await fs.writeFile(path.join(dir, 'ok.txt'), 'sim');
  }
  // Projeto "vitest" (o runner é falso: ver `probe.exec`): `npm test` é `vitest run` e o arquivo que falha existe.
  if (opts.vitest) {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'vitest run' } }));
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
    await fs.writeFile(path.join(dir, 'tests', 'a.test.ts'), "import { it } from 'vitest';\nit('a', () => {});\n");
  }
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');

  const policies = new FlowPolicies(path.join(root, `${name}-flow.json`), () => {});
  const pauses = new ProjectPauses(path.join(root, `${name}-pausas.json`), () => {});
  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana', true), 'bia-1': person('bia-1', 'Bia', true), 'rev-1': person('rev-1', 'Rui', false), 'gio-1': person('gio-1', 'Giovana', false) };
  const texts = new Map<string, string>();
  const sent: Array<{ staffId: string; session: string; text: string }> = [];
  const told: string[] = [];
  let n = 0;
  const mk = () =>
    new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async () => `s-${++n}`,
      sendTo: async (_p, session, staffId, text) => {
        if (sendRefused) throw new Error('conversa fechada (teste)');
        sent.push({ staffId, session, text });
        return session;
      },
      branchFor: async (_d, p) => `myco/${p.id}`,
      lastText: (session) => texts.get(session) ?? null,
      notify: async (_p, _s, text) => {
        told.push(text);
      },
      flow: policies,
      pauses,
    });
  const svc = mk();
  if (opts.policy === 'auto') await svc.setFlowPolicy('p', { mode: 'auto' }, true);
  if (opts.policy === 'unchosen') await svc.setFlowPolicy('p', { commit: true }, true);

  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const file = path.join(dir, '.myco', 'tasks.json');
  const patch = async (id: string, fields: Record<string, unknown>) => {
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    Object.assign(all.find((t) => t.id === id)!, fields);
    await fs.writeFile(file, JSON.stringify(all));
  };
  const wts = new Map<string, string>();
  /** O funcionário faz um card na worktree dele: escreve `files` e entrega; a revisão do Rui abre sozinha. */
  const deliver = async (staffId: string, title: string, files: Record<string, string>, afterStart?: () => Promise<void>) => {
    if (!wts.has(staffId)) wts.set(staffId, (await ensureWorktree(dir, staffId)).path);
    const t = (await svc.create('p', { acceptance: '1. ok', title, staffId, reviewerId: 'rev-1' }))!;
    await svc.start('p', t.id); // o começo do card avança a worktree ao HEAD do principal (ver `syncWorktree`)
    // A prova de "sem código" (`codeTouchedSince`) compara o mtime do arquivo com a hora do início: sem folga, o arquivo escrito poucos ms depois cai "antes" pela granularidade do relógio de arquivo no Windows.
    await sleep(1100);
    await afterStart?.(); // o que o principal faz depois disso
    const work = (await get(t.id)).sessionId!;
    for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(wts.get(staffId)!, f), text);
    await svc.onTurnDone(work);
    await until(async () => (await get(t.id)).review?.sessionId).catch(async (e: Error) => {
      const c = await get(t.id);
      throw new Error(`${e.message}: a revisão não abriu (card em ${c.status}): ${JSON.stringify(c.history.map((h) => `${h.status}: ${h.note ?? ''}`))}`);
    });
    const card = await get(t.id);
    return { id: t.id, work, review: card.review!.sessionId, sha: card.checkpoint?.sha ?? null };
  };
  /** O Rui responde APROVADO na conversa de revisão do card. */
  const approve = async (c: { review: string }, service: TaskService = svc) => {
    texts.set(c.review, 'APROVADO\n\nTudo conferido.');
    await service.onTurnDone(c.review);
  };
  const settle = async (service: TaskService = svc) => {
    await sleep(20);
    await service.mergesSettled();
  };
  const head = () => git(dir, 'rev-parse', 'HEAD');
  const merges = () => Number(git(dir, 'rev-list', '--merges', '--count', 'HEAD'));
  const clean = () => git(dir, 'status', '--porcelain', '--', '.', ':(exclude).myco');
  /** O que `tick`/aprovação fariam na hora `at` (o relógio do teste): varre as mesclas pendentes. */
  const sweep = async (at: Date) => {
    (svc as unknown as { mergeSoon(p: string, now: Date): void }).mergeSoon('p', at);
    await svc.mergesSettled();
  };
  return { dir, svc, mk, policies, pauses, texts, sent, told, get, patch, deliver, approve, settle, head, merges, clean, sweep, wts };
}

const notes = (t: Task) => t.history.map((h) => h.note ?? '');

describe('mescla automática na aprovação', () => {
  it('conclusão por IA escolhida: a aprovação mescla sozinha até o commit da entrega (sem levar o que a próxima já começou) e vai a Finalizado', async () => {
    const p = await proj('ai-escolhida', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    // A próxima tarefa dele já começou na mesma worktree, sem commit: não pode entrar.
    await fs.writeFile(path.join(p.wts.get('ana-1')!, 'meio-da-b.txt'), 'meio\n');
    const before = p.head();

    await p.approve(a);
    await p.settle();

    const done = await p.get(a.id);
    expect(done).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1', base: 'main' }, tests: { ok: true } });
    expect(done.autoMerge).toBeUndefined();
    expect(notes(done)).toContain('aprovada por Rui; a mescla automática vem a seguir');
    expect(done.history.some((h) => /^mesclado em main \(/.test(h.note ?? ''))).toBe(true);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(existsSync(path.join(p.dir, 'meio-da-b.txt'))).toBe(false);
    expect(p.head()).not.toBe(before);
    expect(p.merges()).toBe(1);
    expect(p.clean()).toBe('');
    expect(probe.max).toBe(1);
  });

  it('projeto pausado: "Pausar" mescla o aprovado e o leva a Finalizado; "Parar agora" não mescla, e ao retomar a mescla sai', async () => {
    const p = await proj('pausa-mescla', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const b = await p.deliver('ana-1', 'Tarefa B', { 'b.txt': 'do B\n' });
    await p.svc.setPaused('p', true, true);
    await p.approve(a);
    await p.settle();
    expect(await p.get(a.id)).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1', base: 'main' } });
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(p.merges()).toBe(1);

    await p.svc.setPaused('p', true, true, { mode: 'stop' }); // Pausar -> Parar agora: o freio
    await p.approve(b);
    await p.settle();
    await p.svc.tick();
    await p.settle();
    expect(await p.get(b.id)).toMatchObject({ status: 'review', autoMerge: expect.objectContaining({ since: expect.any(String) }) });
    expect(existsSync(path.join(p.dir, 'b.txt'))).toBe(false);
    expect(p.merges()).toBe(1);

    await p.svc.setPaused('p', false, true);
    await until(async () => (await p.get(b.id)).status === 'done');
    await p.settle();
    expect(await fs.readFile(path.join(p.dir, 'b.txt'), 'utf8')).toBe('do B\n');
    expect(p.merges()).toBe(2);
  });

  it('impasse de revisão decidido por quem pediu ("accept"): o card volta a Revisão aprovado, pede a mescla automática (testes obrigatórios) e vai a Finalizado, sem o dono', async () => {
    const p = await proj('impasse-aceito', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    p.texts.set(a.review, ['REPROVADO', '', '🔴 a.txt:1 falta', '', '[BLOQUEADORES]', 'R1 | a.txt:1 | falta | conferir a.txt | bug', '[/BLOQUEADORES]'].join('\n'));
    await p.svc.onTurnDone(a.review);
    const rejected = await p.get(a.id);
    expect(rejected).toMatchObject({ status: 'doing', rejections: [{ round: 1 }] });
    // O que `holdContest` grava no segundo impasse: Aguardar, com os dois lados em `impasse`; o pedido foi da Giovana.
    const at = new Date().toISOString();
    await p.patch(a.id, {
      requestedBy: 'gio-1',
      status: 'waiting',
      waitReason: 'segundo impasse no mesmo item (teste)',
      impasse: { at, round: 1, why: 'repeated', reviewer: { staffId: 'rev-1', name: 'Rui' }, items: [{ id: 'R1', where: 'a.txt:1', problem: 'falta', answer: 'R1: feito — está em a.txt', decision: 'keep', reason: 'ainda falta' }] },
    });
    const before = p.head();
    const calls = probe.calls;

    const out = await p.svc.decideImpasse('p', a.id, { staffId: 'gio-1', projectId: 'p', sessionId: 'c-gio-1', engine: 'claude', sandbox: false }, false, { decision: 'accept', reason: 'a.txt já tem o que o revisor pediu' });
    expect(out).toMatchObject({ status: 'review', autoMerge: { by: 'Giovana', verdict: { sessionId: a.review } }, review: { verdict: 'approved' } });
    expect(out!.impasse).toBeUndefined();
    expect(notes(out!)).toContain('impasse: Giovana decidiu que o responsável tem razão (R1): a.txt já tem o que o revisor pediu; a aprovação segue');
    expect(notes(out!)).toContain('aprovada por Giovana; a mescla automática vem a seguir');

    await p.settle();
    const done = await p.get(a.id);
    expect(done).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1', base: 'main' }, tests: { ok: true } });
    expect(done.autoMerge).toBeUndefined();
    expect(probe.calls).toBe(calls + 1);
    expect(p.head()).not.toBe(before);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(p.clean()).toBe('');
  });

  it.each(['unchosen', 'none'] as const)('sem escolha explícita (política %s): a aprovação continua pedindo o clique e nada é mesclado', async (policy) => {
    const p = await proj(`sem-escolha-${policy}`, { policy });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const before = p.head();
    const calls = probe.calls;
    await p.approve(a);
    await p.settle();
    const card = await p.get(a.id);
    expect(card.status).toBe('review');
    expect(card.autoMerge).toBeUndefined();
    expect(card.history.at(-1)?.note).toBe('aprovada por Rui; falta mesclar');
    expect(p.head()).toBe(before);
    expect(probe.calls).toBe(calls);
    // O clique do dono segue funcionando (a mescla do dono, com testes).
    expect(await p.svc.merge('p', a.id, false)).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1' } });
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('entrega sem SHA, ou com SHA que não é desta worktree: recusa e nunca mescla o branch inteiro (mergeCode, mescla do dono e mescla automática)', async () => {
    const p = await proj('sha-recusa', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const before = p.head();
    const place = (await locateCode(p.dir, 'ana-1', true))!;
    // Um commit que existe mas não é desta worktree (de outro branch).
    git(p.dir, 'checkout', '-q', '-b', 'outro');
    await fs.writeFile(path.join(p.dir, 'outro.txt'), 'x\n');
    git(p.dir, 'add', 'outro.txt');
    git(p.dir, 'commit', '-qm', 'outro');
    const foreign = git(p.dir, 'rev-parse', 'HEAD');
    git(p.dir, 'checkout', '-q', 'main');

    for (const upTo of [undefined, null, 'f'.repeat(40), foreign]) {
      const err = await mergeCode(p.dir, place, 'x', { upTo }).catch((e: CodeError) => e);
      expect(err).toBeInstanceOf(CodeError);
      expect(err).toMatchObject({ code: 'no-delivery' });
    }
    expect(p.head()).toBe(before);
    expect(existsSync(path.join(p.dir, 'a.txt'))).toBe(false);

    // A mescla do dono (clique): o card sem commit de entrega recusa, em vez de levar o branch todo.
    await p.patch(a.id, { checkpoint: null });
    await expect(p.svc.merge('p', a.id, true, true)).rejects.toMatchObject({ code: 'no-delivery' });
    expect(p.head()).toBe(before);
    expect((await p.get(a.id)).status).toBe('review');

    // A automática: a aprovação sem SHA para na hora, vai para a caixa do dono e não toca o principal.
    await p.approve(a);
    await p.settle();
    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'review', autoMerge: { sha: null, stopped: { detail: expect.stringMatching(/não tem commit gravado/) } } });
    const alert = ownAlerts((await p.svc.list('p'))!).find((x) => x.task.id === a.id);
    expect(alert?.state).toMatchObject({ humanAction: 'decide', selfHeals: false, reason: expect.stringMatching(/mescla automática parou/) });
    expect(p.head()).toBe(before);
    expect(existsSync(path.join(p.dir, 'a.txt'))).toBe(false);
  });

  it('SHA da entrega que não é desta worktree na aprovação automática: para, sem mesclar', async () => {
    const p = await proj('sha-estranho', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const before = p.head();
    await p.patch(a.id, { checkpoint: { sha: 'f'.repeat(40), at: new Date().toISOString() } });
    await p.approve(a);
    await p.settle();
    expect(await p.get(a.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: expect.stringMatching(/não é desta worktree/) } } });
    expect(p.head()).toBe(before);
    expect(existsSync(path.join(p.dir, 'a.txt'))).toBe(false);
  });

  it('commit de card ainda aberto no meio: não mescla, espera com nota (sem contar tentativa) e mescla depois que o anterior é aprovado', async () => {
    const p = await proj('card-aberto', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const b = await p.deliver('ana-1', 'Tarefa B', { 'b.txt': 'do B\n' });
    const before = p.head();

    // A B é aprovada primeiro, e o commit da A (ainda em revisão) está no caminho dela.
    await p.approve(b);
    await p.settle();
    let card = await p.get(b.id);
    expect(card).toMatchObject({ status: 'review', autoMerge: { wait: { why: 'open-card' } } });
    expect(card.autoMerge?.retry).toBeUndefined();
    expect(card.history.at(-1)?.note).toMatch(new RegExp(`mescla automática em espera: espera o card ainda não aprovado.*${a.id}`));
    expect(p.head()).toBe(before);
    expect(existsSync(path.join(p.dir, 'b.txt'))).toBe(false);

    // Conferir de novo (o tick) não repete a nota nem gasta tentativa.
    await p.sweep(new Date(Date.now() + 3_600_000));
    card = await p.get(b.id);
    expect(card.history.filter((h) => /em espera/.test(h.note ?? ''))).toHaveLength(1);
    expect(card.autoMerge?.retry).toBeUndefined();
    expect(p.head()).toBe(before);

    // A A é aprovada: as duas entram e vão a Finalizado.
    await p.approve(a);
    await p.settle();
    await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(await fs.readFile(path.join(p.dir, 'b.txt'), 'utf8')).toBe('do B\n');
    expect(p.clean()).toBe('');
  });

  it('card do meio reprovado que entrega de novo depois do seguinte: o commit da entrega reprovada não vai sem a correção, e o seguinte espera o card ser aprovado', async () => {
    const p = await proj('reprovado-reentrega', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A, versão reprovada\n' });
    const b = await p.deliver('ana-1', 'Tarefa B', { 'b.txt': 'do B\n' });
    const before = p.head();

    // O B é aprovado primeiro e espera: o commit do A (em revisão) está no caminho dele.
    await p.approve(b);
    await p.settle();
    expect(await p.get(b.id)).toMatchObject({ status: 'review', autoMerge: { wait: { why: 'open-card' } } });

    // O A é reprovado, volta ao trabalho e entrega de novo DEPOIS do B (o `checkpoint` dele passa a ser o commit novo, fora do caminho do B).
    p.texts.set(a.review, 'REPROVADO\n\n🔴 R1 · a.txt — a versão tem erro\n  Como provar: ler a.txt' + BLOCK);
    await p.svc.onTurnDone(a.review);
    await until(async () => (await p.get(a.id)).status === 'doing');
    await fs.writeFile(path.join(p.wts.get('ana-1')!, 'a.txt'), 'do A, corrigido\n');
    await p.svc.onTurnDone(a.work);
    await until(async () => {
      const t = await p.get(a.id);
      return t.status === 'review' && t.review?.sessionId !== a.review;
    });
    const again = await p.get(a.id);
    expect(again.checkpoint?.sha).not.toBe(a.sha);
    expect(again.checkpoints).toEqual([a.sha, again.checkpoint!.sha]);

    // Com o A reprovado/sem aprovação da entrega nova, o B segue esperando: o commit reprovado do A não entra no principal.
    await p.sweep(new Date(Date.now() + 3_600_000));
    const waiting = await p.get(b.id);
    expect(waiting).toMatchObject({ status: 'review', autoMerge: { wait: { why: 'open-card' } } });
    expect(waiting.autoMerge?.retry).toBeUndefined();
    expect(p.head()).toBe(before);
    expect(existsSync(path.join(p.dir, 'a.txt'))).toBe(false);
    expect(existsSync(path.join(p.dir, 'b.txt'))).toBe(false);

    // O A é aprovado (a entrega nova): a mescla dele leva os commits do meio e o B, aprovado, fecha junto. O que entra do A é a versão corrigida.
    p.texts.set(again.review!.sessionId, 'APROVADO\n\nCorrigido.');
    await p.svc.onTurnDone(again.review!.sessionId);
    await p.settle();
    await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A, corrigido\n');
    expect(await fs.readFile(path.join(p.dir, 'b.txt'), 'utf8')).toBe('do B\n');
    expect(p.clean()).toBe('');
  });

  // t-9da820: entrega da rodada 2 cujo commit o git recusou não herda o checkpoint da rodada 1 (o `deliveredAt` o devolvia à mescla, que levava o código velho e dava "pronto" sem o trabalho novo).
  it('rodada 2 com o commit recusado (hook): o checkpoint da rodada 1 cai, a mescla (clique e automática) recusa e o card não vai a pronto', async () => {
    const p = await proj('rodada2-sem-commit', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A, rodada 1\n' });
    expect(a.sha).toBeTruthy();

    p.texts.set(a.review, 'REPROVADO\n\n🔴 R1 · a.txt — falta tratar o caso vazio\n  Como provar: ler a.txt' + BLOCK);
    await p.svc.onTurnDone(a.review);
    await until(async () => (await p.get(a.id)).status === 'doing');

    const hook = path.join(p.dir, '.git', 'hooks', 'pre-commit');
    await fs.mkdir(path.dirname(hook), { recursive: true });
    await fs.writeFile(hook, '#!/bin/sh\necho "bloqueado pelo hook do teste" >&2\nexit 1\n');
    try {
      await sleep(1100); // folga do mtime (ver `deliver`): sem ela o arquivo cai "antes" do começo da rodada e a entrega vira "sem código"
      await fs.writeFile(path.join(p.wts.get('ana-1')!, 'a.txt'), 'do A, rodada 2 (sem commit)\n');
      await p.svc.onTurnDone(a.work);
      await until(async () => {
        const t = await p.get(a.id);
        return t.status === 'review' && t.review?.sessionId !== a.review;
      });
    } finally {
      await fs.rm(hook, { force: true });
    }
    const before = p.head();
    const second = await p.get(a.id);
    expect(second.checkpoint ?? null).toBeNull(); // o commit da rodada 1 não é a entrega da rodada 2
    expect(second.checkpoints).toEqual([a.sha]); // segue na lista: o commit velho está no branch
    expect(second.history.map((h) => h.note ?? '').join('\n')).toMatch(/entrega anterior \(commit \w{7}\) deixou de valer/);

    // O clique do dono: recusa, sem levar o commit velho.
    await expect(p.svc.merge('p', a.id, true, true)).rejects.toMatchObject({ code: 'no-delivery' });
    // A aprovação automática: para na hora, sem mesclar nada.
    p.texts.set(second.review!.sessionId, 'APROVADO\n\nTudo conferido.');
    await p.svc.onTurnDone(second.review!.sessionId);
    await p.settle();
    expect(await p.get(a.id)).toMatchObject({ status: 'review', autoMerge: { sha: null, stopped: { detail: expect.stringMatching(/não tem commit gravado/) } } });
    expect(p.head()).toBe(before);
    expect(existsSync(path.join(p.dir, 'a.txt'))).toBe(false);
    // Nem a conferência periódica leva o card a pronto.
    await p.sweep(new Date(Date.now() + 3_600_000));
    expect((await p.get(a.id)).status).toBe('review');
    expect(p.head()).toBe(before);
  });

  it('o card do meio do caminho foi cancelado: fail closed, a mescla para para o dono decidir (esperar não resolveria)', async () => {
    const p = await proj('card-cancelado', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const b = await p.deliver('ana-1', 'Tarefa B', { 'b.txt': 'do B\n' });
    await p.patch(a.id, { status: 'cancelled' });
    const before = p.head();
    await p.approve(b);
    await p.settle();
    expect(await p.get(b.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: expect.stringMatching(/card cancelado.*cancelada/) } } });
    expect(p.head()).toBe(before);
  });

  it('conflito: merge --abort, o principal fica limpo e o card volta ao responsável com os arquivos em conflito', async () => {
    const p = await proj('conflito', { policy: 'auto' });
    // O principal anda DEPOIS de o card começar (o começo já avançou a worktree à base de então): os dois mudam app.txt a partir da mesma base.
    const a = await p.deliver('ana-1', 'Tarefa A', { 'app.txt': 'a worktree mudou\n' }, async () => {
      await fs.writeFile(path.join(p.dir, 'app.txt'), 'principal mudou\n');
      git(p.dir, 'commit', '-qam', 'o principal andou');
    });
    const before = p.head();

    await p.approve(a);
    await p.settle();

    const card = await p.get(a.id);
    expect(card.status).toBe('doing');
    expect(card.autoMerge).toBeUndefined();
    expect(notes(card).at(-1)).toMatch(/^mescla automática falhou: conflito com o principal em app\.txt; devolvida ao responsável/);
    const msg = p.sent.find((s) => s.session === a.work && /conflito/.test(s.text));
    expect(msg?.text).toContain('app.txt');
    expect(p.head()).toBe(before);
    expect(p.clean()).toBe('');
    expect(existsSync(path.join(p.dir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(await fs.readFile(path.join(p.dir, 'app.txt'), 'utf8')).toBe('principal mudou\n');
  });

  it('teste vermelho: a mescla é desfeita e o card volta ao responsável com a saída', async () => {
    const p = await proj('vermelho', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'ok.txt': 'nao' });
    const before = p.head();

    await p.approve(a);
    await p.settle();

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'doing', tests: { ok: false } });
    expect(card.autoMerge).toBeUndefined();
    expect(notes(card).at(-1)).toMatch(/^mescla automática falhou: os testes ficaram vermelhos com a mescla; devolvida ao responsável/);
    expect(p.sent.some((s) => s.session === a.work && /testes ficaram vermelhos/.test(s.text))).toBe(true);
    expect(p.head()).toBe(before);
    expect(p.clean()).toBe('');
    expect(await fs.readFile(path.join(p.dir, 'ok.txt'), 'utf8')).toBe('sim');
    // t-e7a5a6: o revisor aprovou, e a mescla (etapa seguinte) falhou por culpa do card: o veredito fica gravado, marcado como superado, e o histórico diz.
    expect(card.review).toMatchObject({ verdict: 'approved', overruled: { by: 'merge' } });
    expect(notes(card).some((n) => /a aprovação do revisor, Rui, foi superada por esta entrega/.test(n))).toBe(true);
  });

  it('teste vermelho com o ajuste guardado (o responsável não recebe agora): o card fica em revisão SEM estado de aprovado, e a aprovação do revisor não o põe na mescla de novo (t-e7a5a6)', async () => {
    const p = await proj('vermelho-guardado', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'ok.txt': 'nao' });
    sendRefused = true;
    try {
      await p.approve(a);
      await p.settle();
    } finally {
      sendRefused = false;
    }

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'review', held: [expect.objectContaining({ mergeBounce: true })] });
    expect(card.review).toMatchObject({ verdict: 'approved', overruled: { by: 'merge' } });
    const stage = ((await p.svc.withReviewStage('p', [card])) ?? [])[0]!.reviewStage;
    expect(stage).toMatchObject({ reviewer: 'overruled', merge: 'fail', approved: false });
    // O tick não trata como aprovado parado (sem loop de suíte de 25 min).
    const calls = probe.calls;
    await p.sweep(new Date(Date.now() + 3_600_000));
    expect(probe.calls).toBe(calls);
    expect((await p.get(a.id)).autoMerge).toBeUndefined();
  });

  /**
   * Um runner de testes falso: a 1ª rodada falha (2 testes de `tests/a.test.ts`), a repetição devolve `again` e a 3ª rodada (os mesmos arquivos no principal sem o card, t-e7a5a6) devolve `onBase`
   * (padrão: passa, ou seja, a falha é só do card).
   */
  const flakyExec = (again: Partial<TestRun>, onBase: Partial<TestRun> = {}) => {
    const calls: Array<{ dir: string; command: string }> = [];
    const exec: TestExec = async (dir, command) => {
      calls.push({ dir, command });
      const base = { command, output: calls.length === 1 ? 'FAIL tests/a.test.ts' : '', ms: 10, at: '2026-11-26T12:00:00Z' };
      if (calls.length > 2) return { ...base, ok: true, files: 1, counts: { passed: 2, failed: 0, total: 2 }, ...onBase };
      if (calls.length > 1) return { ...base, ok: true, files: 1, counts: { passed: 2, failed: 0, total: 2 }, ...again };
      return {
        ...base,
        ok: false,
        exitCode: 1,
        files: 4,
        counts: { passed: 8, failed: 2, total: 10 },
        failedFiles: [{ file: 'tests/a.test.ts', failed: 2 }],
        failureIds: ['tests/a.test.ts > grupo > primeiro', 'tests/a.test.ts > grupo > segundo'],
      };
    };
    return { exec, calls };
  };

  it('teste instável: falha na mescla e passa na repetição (uma vez, mesma pasta): a mescla conclui, o card ganha a nota com o teste e o projeto registra na lista de instáveis', async () => {
    const p = await proj('instavel', { policy: 'auto', vitest: true });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const fake = flakyExec({});
    probe.exec = fake.exec;
    try {
      await p.approve(a);
      await p.settle();
    } finally {
      probe.exec = null;
    }

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1', base: 'main' }, tests: { ok: true, flaky: ['tests/a.test.ts > grupo > primeiro', 'tests/a.test.ts > grupo > segundo'] } });
    expect(notes(card).some((n) => /^teste instável: tests\/a\.test\.ts > grupo > primeiro; tests\/a\.test\.ts > grupo > segundo \(falhou na mescla e passou na repetição\)$/.test(n))).toBe(true);
    // Uma repetição só, só o arquivo que falhou, na mesma pasta (a mescla do principal).
    expect(fake.calls.map((c) => c.command)).toEqual(['npm test', 'npm test -- tests/a.test.ts']);
    expect(new Set(fake.calls.map((c) => path.resolve(c.dir))).size).toBe(1);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(p.merges()).toBe(1);
    const list = await readFlaky(p.dir);
    expect(list.map((e) => [e.id, e.file, e.count, e.task])).toEqual([
      ['tests/a.test.ts > grupo > primeiro', 'tests/a.test.ts', 1, a.id],
      ['tests/a.test.ts > grupo > segundo', 'tests/a.test.ts', 1, a.id],
    ]);
  });

  it('teste que falha de novo na repetição: nada é mesclado e o card volta ao responsável com a saída da 1ª rodada, como sempre (e nada vai à lista de instáveis)', async () => {
    const p = await proj('instavel-repete', { policy: 'auto', vitest: true });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const before = p.head();
    const fake = flakyExec({ ok: false, exitCode: 1, counts: { passed: 1, failed: 1, total: 2 }, failedFiles: [{ file: 'tests/a.test.ts', failed: 1 }] });
    probe.exec = fake.exec;
    try {
      await p.approve(a);
      await p.settle();
    } finally {
      probe.exec = null;
    }

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'doing', tests: { ok: false } });
    expect(card.tests?.flaky).toBeUndefined();
    expect(notes(card).at(-1)).toMatch(/^mescla automática falhou: os testes ficaram vermelhos com a mescla; .*devolvida ao responsável/);
    // 1ª rodada, repetição e, como o arquivo ainda falha, a conferência no principal sem o card (passa lá: a falha é do card, então devolve).
    expect(fake.calls).toHaveLength(3);
    expect(path.resolve(fake.calls[2]!.dir)).not.toBe(path.resolve(fake.calls[0]!.dir));
    expect(p.head()).toBe(before);
    expect(p.clean()).toBe('');
    expect(await readFlaky(p.dir)).toEqual([]);
  });

  const BOTH = ['tests/a.test.ts > grupo > primeiro', 'tests/a.test.ts > grupo > segundo'];
  /** A repetição falha de novo (1 arquivo, os mesmos 2 testes). */
  const stillRed = { ok: false, exitCode: 1, counts: { passed: 0, failed: 2, total: 2 }, failedFiles: [{ file: 'tests/a.test.ts', failed: 2 }], failureIds: BOTH } as Partial<TestRun>;

  it('teste que falha também no principal sem o card (t-e7a5a6): não devolve, não gasta rodada, o aprovado segue aprovado em revisão (etapa mescla) e quem pediu recebe os testes e o último commit; o principal não muda', async () => {
    const p = await proj('principal-vermelho', { policy: 'auto', vitest: true });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    await p.patch(a.id, { requestedBy: 'gestor-1', requestedSession: 's-gestor' });
    const before = p.head();
    const roundsBefore = (await p.get(a.id)).reviewRounds ?? 0;
    const fake = flakyExec(stillRed, stillRed);
    probe.exec = fake.exec;
    try {
      await p.approve(a);
      await p.settle();
    } finally {
      probe.exec = null;
    }

    const card = await p.get(a.id);
    expect(card.status).toBe('review');
    expect(card.reviewRounds ?? 0).toBe(roundsBefore); // a falha não é do card: não gasta rodada
    expect(card.autoMerge).toMatchObject({ wait: { why: 'main-red' }, red: { sha: before.slice(0, 12), files: [{ file: 'tests/a.test.ts', commit: expect.stringContaining('início') }] } });
    expect(card.autoMerge?.stopped).toBeUndefined();
    expect(card.review).toMatchObject({ verdict: 'approved' });
    expect(card.review?.overruled).toBeUndefined();
    expect(card.held ?? []).toEqual([]);
    expect(p.sent.some((s) => s.session === a.work)).toBe(false); // nada foi devolvido ao responsável
    expect(notes(card).at(-1)).toMatch(/^mescla em espera: o principal \(.{12}\) já está vermelho nestes testes/);
    const told = p.told.filter((t) => /o principal está vermelho/.test(t));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('tests/a.test.ts');
    expect(told[0]).toContain('início');
    expect(card.autoMerge?.red?.notified).toBe(card.autoMerge?.red?.key);
    expect(fake.calls).toHaveLength(3);
    expect(p.head()).toBe(before);
    expect(p.clean()).toBe('');
    const stage = ((await p.svc.withReviewStage('p', [card])) ?? [])[0]!.reviewStage;
    expect(stage).toMatchObject({ stage: 'merge', proofs: expect.anything(), reviewer: 'pass', merge: 'waiting', approved: false, mergeWait: 'main-red' });

    // Principal igual: o tick não gasta a suíte de novo nem repete o aviso.
    await p.sweep(new Date(Date.now() + 3_600_000));
    expect(fake.calls).toHaveLength(3);
    expect(p.told.filter((t) => /o principal está vermelho/.test(t))).toHaveLength(1);
  });

  it('principal volta a ficar verde (alguém commita a correção): a mescla do card retoma sozinha, sem ação manual, e vai a Finalizado', async () => {
    const p = await proj('principal-verde', { policy: 'auto', vitest: true });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    probe.exec = flakyExec(stillRed, stillRed).exec;
    try {
      await p.approve(a);
      await p.settle();
      expect((await p.get(a.id)).autoMerge?.wait?.why).toBe('main-red');

      await fs.writeFile(path.join(p.dir, 'correcao.txt'), 'x\n'); // o dono commita a correção do principal
      git(p.dir, 'add', 'correcao.txt');
      git(p.dir, 'commit', '-qm', 'corrige o principal');
      probe.exec = flakyExec({}).exec; // agora a suíte passa de primeira
      await p.sweep(new Date(Date.now() + 60_000));
    } finally {
      probe.exec = null;
    }

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1', base: 'main' } });
    expect(card.autoMerge).toBeUndefined();
    expect(p.merges()).toBe(1);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('só alguns dos testes que falham já falham no principal (os outros só com o card): devolve como hoje', async () => {
    const p = await proj('principal-metade', { policy: 'auto', vitest: true });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const fake = flakyExec(stillRed, { ok: false, exitCode: 1, counts: { passed: 1, failed: 1, total: 2 }, failedFiles: [{ file: 'tests/a.test.ts', failed: 1 }], failureIds: [BOTH[0]!] });
    probe.exec = fake.exec;
    try {
      await p.approve(a);
      await p.settle();
    } finally {
      probe.exec = null;
    }
    expect(await p.get(a.id)).toMatchObject({ status: 'doing' });
    expect(fake.calls).toHaveLength(3);
  });

  it('principal sujo num arquivo da mescla: espera sem contar tentativa nem teto, sem tocar o principal nem o quadro, e retoma sozinha no tick quando o dono limpa', async () => {
    const p = await proj('sujo', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    await fs.writeFile(path.join(p.dir, 'a.txt'), 'alguém mexeu\n'); // sem rastreio no principal, e a mescla o cria
    const before = p.head();
    const calls = probe.calls;

    await p.approve(a);
    await p.settle();
    let card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'review', autoMerge: { wait: { why: 'main-dirty' } } });
    expect(card.autoMerge?.retry).toBeUndefined();
    expect(card.autoMerge?.merging).toBeUndefined();
    expect(notes(card).at(-1)).toMatch(/^junção em espera: o principal tem mudança não commitada em arquivo que a mescla altera: `a\.txt` \(edição fora de card no principal\)/);
    expect(await p.svc.list('p').then((l) => ownAlerts(l!))).toEqual([]);

    // Muitas rodadas, bem além das 5 tentativas de antes: nada para, nada é gasto, e o quadro nem é regravado (a espera só grava quando o motivo muda).
    const stamp = card.updatedAt;
    for (let i = 1; i <= 8; i++) await p.sweep(new Date(Date.now() + i * 3_600_000));
    card = await p.get(a.id);
    expect(card.autoMerge).toMatchObject({ wait: { why: 'main-dirty' } });
    expect(card.autoMerge?.retry).toBeUndefined();
    expect(card.autoMerge?.stopped).toBeUndefined();
    expect(card.updatedAt).toBe(stamp);
    expect(card.history.filter((h) => /em espera/.test(h.note ?? ''))).toHaveLength(1);
    expect(probe.calls).toBe(calls); // a conferência vem antes do `mergeCode`
    expect(p.head()).toBe(before);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('alguém mexeu\n');

    // A causa sai (o dono guarda o arquivo): o tick que já roda retoma, sem polling novo, e a mescla entra.
    await fs.rm(path.join(p.dir, 'a.txt'));
    await p.svc.tick(new Date(Date.now() + 9 * 3_600_000));
    await p.settle();
    await until(async () => (await p.get(a.id)).status === 'done');
    card = await p.get(a.id);
    expect(card.autoMerge).toBeUndefined();
    expect(probe.calls).toBe(calls + 1);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(p.clean()).toBe('');
  });

  it('principal sujo só em arquivo que a mescla não toca: a mescla automática conclui e os sujos ficam intactos', async () => {
    const p = await proj('sujo-fora', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    // O dono (e cards que editam direto no projeto) deixam sujo: um tracked modificado, um novo sem rastreio, uma pasta nova.
    await fs.writeFile(path.join(p.dir, 'app.txt'), 'v1 mexido pelo dono\n');
    await fs.writeFile(path.join(p.dir, 'doc-em-revisao.md'), 'doc de outro card\n');
    await fs.mkdir(path.join(p.dir, 'docs'), { recursive: true });
    await fs.writeFile(path.join(p.dir, 'docs', 'novo.md'), 'outro doc\n');
    const dirty = git(p.dir, 'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).myco');

    await p.approve(a);
    await p.settle();
    await until(async () => (await p.get(a.id)).status === 'done');

    expect(await p.get(a.id)).toMatchObject({ status: 'done', merged: { base: 'main', branch: 'myco/ana-1' }, tests: { ok: true } });
    expect(p.merges()).toBe(1);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    // Os sujos seguem exatamente como o dono deixou, e fora do commit da mescla.
    expect(await fs.readFile(path.join(p.dir, 'app.txt'), 'utf8')).toBe('v1 mexido pelo dono\n');
    expect(await fs.readFile(path.join(p.dir, 'docs', 'novo.md'), 'utf8')).toBe('outro doc\n');
    expect(git(p.dir, 'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).myco')).toBe(dirty);
    expect(git(p.dir, 'diff', '--name-only', 'HEAD^1', 'HEAD')).toBe('a.txt'); // o commit de merge só traz o que a mescla altera
  });

  it('sujo em arquivo da mescla: a espera lista só os colidentes e o card aberto dono de cada um (changedFiles); o clique do dono recusa com o mesmo gate', async () => {
    const p = await proj('sujo-dono', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n', 'b.txt': 'do A\n' });
    // Um card aberto de outra pessoa que edita `a.txt` direto no projeto (o caso dos docs em revisão); `b.txt` é do dono, sem card.
    const other = (await p.svc.create('p', { acceptance: '1. ok', title: 'Docs do Belchior', staffId: 'bia-1' }))!;
    await p.patch(other.id, { changedFiles: ['a.txt'] });
    await fs.writeFile(path.join(p.dir, 'a.txt'), 'do Belchior\n');
    await fs.writeFile(path.join(p.dir, 'b.txt'), 'do dono\n');
    await fs.writeFile(path.join(p.dir, 'fora.txt'), 'não é da mescla\n');
    const before = p.head();

    await p.approve(a);
    await p.settle();

    const card = await p.get(a.id);
    const detail = card.autoMerge?.wait?.detail ?? '';
    expect(card.autoMerge?.wait?.why).toBe('main-dirty');
    expect(detail).toMatch(/em arquivos que a mescla altera: /);
    expect(detail).toContain(`\`a.txt\` (card “Docs do Belchior”, id ${other.id})`);
    expect(detail).toContain('`b.txt` (edição fora de card no principal)');
    expect(detail).not.toContain('fora.txt'); // o que a mescla não toca nem entra na conta
    expect(detail).not.toMatch(/arquivos? alterados? sem commit/);
    expect(p.head()).toBe(before);

    // A mescla do dono pelo botão passa pelo mesmo gate: recusa com os mesmos arquivos e os donos.
    const err = await p.svc.merge('p', a.id, false, true).then(() => null, (e: unknown) => e as CodeError);
    expect(err).toBeInstanceOf(CodeError);
    expect(err).toMatchObject({ code: 'main-dirty', files: ['a.txt', 'b.txt'] });
    expect(err!.message).toContain(`card “Docs do Belchior”, id ${other.id}`);
    expect(p.head()).toBe(before);
  });

  it('dono do arquivo sujo: nunca o card que espera, nem card com o arquivo só na própria cópia (do card ou da ficha); sem dono, "edição fora de card no principal"', async () => {
    const p = await proj('sujo-dono-certo', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    // O próprio card que espera lista o arquivo no changedFiles (a worktree dele) e não é dono.
    await p.patch(a.id, { changedFiles: ['a.txt'] });
    // Um card com worktree de card (`codeAt.card`) tem o arquivo só na cópia dele.
    const copy = (await p.svc.create('p', { acceptance: '1. ok', title: 'Card em cópia', staffId: 'gio-1' }))!;
    await p.patch(copy.id, { changedFiles: ['a.txt'], codeAt: { where: 'worktree', branch: 'myco-card/x', card: true } });
    // Um card da Bia, com worktree própria na ficha (a pasta existe), também só mexeu na cópia dela.
    await ensureWorktree(p.dir, 'bia-1');
    const own = (await p.svc.create('p', { acceptance: '1. ok', title: 'Card da worktree da Bia', staffId: 'bia-1' }))!;
    await p.patch(own.id, { changedFiles: ['a.txt'] });
    await fs.writeFile(path.join(p.dir, 'a.txt'), 'edição solta\n');
    const before = p.head();

    await p.approve(a);
    await p.settle();

    const detail = (await p.get(a.id)).autoMerge?.wait?.detail ?? '';
    expect(detail).toContain('`a.txt` (edição fora de card no principal)');
    expect(detail).not.toContain(a.id);
    expect(detail).not.toContain(copy.id);
    expect(detail).not.toContain(own.id);
    expect(p.head()).toBe(before);
  });

  it('git que falha ao conferir os arquivos: recusa (fail closed), conta tentativa com backoff e não mescla nada', async () => {
    const p = await proj('falha-git', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const before = p.head();
    const calls = probe.calls;
    // O gate é do `mergeCode`: uma falha ao calcular os arquivos sai dele como CodeError sem código (passageiro), e a mescla automática a trata como falha de git.
    probe.fail = new CodeError('não deu para conferir o que o principal tem sem commit: git quebrou');

    await p.approve(a);
    await p.settle();
    probe.fail = null;

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'review', autoMerge: { retry: { attempts: 1 }, wait: { why: 'retry', detail: expect.stringMatching(/não deu para conferir/) } } });
    expect(card.autoMerge?.stopped).toBeUndefined();
    expect(probe.calls).toBe(calls + 1);
    expect(p.head()).toBe(before);
    expect(existsSync(path.join(p.dir, 'a.txt'))).toBe(false);
  });

  it('tempo-limite na mescla: a próxima tentativa conta do FIM da tentativa, não do começo (o `now` da varredura é de antes da fila e dos testes e nascia vencida)', async () => {
    const p = await proj('backoff-fim', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const timeout = new CodeError('os testes passaram do tempo-limite de 30 min com a mescla: nada foi mesclado', 'tests-timeout');
    vi.useFakeTimers({ toFake: ['Date'] }); // só o relógio: a tentativa "dura" 40 min sem esperar nada
    try {
      probe.fail = timeout;
      probe.onRun = () => vi.setSystemTime(Date.now() + 40 * 60_000);
      await p.approve(a);
      await p.settle();
      const end = Date.now(); // o fim da tentativa
      const card = await p.get(a.id);
      expect(card.autoMerge).toMatchObject({ retry: { attempts: 1 }, wait: { why: 'retry', detail: expect.stringMatching(/passaram do tempo-limite/) } });
      const next = Date.parse(card.autoMerge!.retry!.nextAt);
      // O backoff da 1ª falha é de 1 min × 0,8 a 1,2: a partir do fim, e nunca já vencida (a partir do começo, a conta dava ~39 min no passado).
      expect(next).toBeGreaterThanOrEqual(end + 0.8 * 60_000 - 1000);
      expect(next).toBeLessThanOrEqual(end + 1.2 * 60_000 + 1000);
      expect(Date.parse(card.autoMerge!.wait!.since)).toBeGreaterThanOrEqual(end - 1000);
    } finally {
      probe.fail = null;
      probe.onRun = null;
      vi.useRealTimers();
    }
  });

  it('projeto sem testes: a mescla automática nunca pula os testes, para na hora e o dono decide', async () => {
    const p = await proj('sem-testes', { policy: 'auto', tests: false });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const before = p.head();
    await p.approve(a);
    await p.settle();
    expect(await p.get(a.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: expect.stringMatching(/nunca os pula/) } } });
    expect(p.head()).toBe(before);
  });

  it('a aprovação vale para a mesma entrega: entrega nova invalida a marca e nada é mesclado', async () => {
    const p = await proj('entrega-nova', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    await fs.writeFile(path.join(p.dir, 'a.txt'), 'x\n'); // segura a mescla na espera (colide com o arquivo dela)
    await p.approve(a);
    await p.settle();
    expect((await p.get(a.id)).autoMerge).toBeDefined();
    const before = p.head();

    // A entrega mudou desde a aprovação (outro `delivery.at`): a marca é descartada, mesmo com o principal limpo depois.
    await p.patch(a.id, { delivery: { at: new Date().toISOString(), summary: 'entrega nova' } });
    await fs.rm(path.join(p.dir, 'a.txt'));
    await p.sweep(new Date(Date.now() + 3_600_000));
    const card = await p.get(a.id);
    expect(card.status).toBe('review');
    expect(card.autoMerge).toBeUndefined();
    expect(notes(card).at(-1)).toBe('mescla automática descartada: a entrega mudou desde a aprovação');
    expect(p.head()).toBe(before);

    // Sair de "revisão" também a desfaz.
    const b = await p.deliver('ana-1', 'Tarefa B', { 'b.txt': 'do B\n' });
    await fs.writeFile(path.join(p.dir, 'b.txt'), 'x\n');
    await p.approve(b);
    await p.settle();
    expect((await p.get(b.id)).autoMerge).toBeDefined();
    expect((await p.svc.update('p', b.id, { status: 'doing' }))?.status).toBe('doing');
    expect((await p.get(b.id)).autoMerge).toBeUndefined();
  });

  it('duas aprovações ao mesmo tempo: mesclam uma por vez (uma escrita no principal por vez)', async () => {
    const p = await proj('simultaneas', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const b = await p.deliver('bia-1', 'Tarefa B', { 'b.txt': 'do B\n' });
    probe.pause = 400; // sem a fila, as duas estariam dentro do mergeCode juntas
    probe.max = 0;
    try {
      await Promise.all([p.approve(a), p.approve(b)]);
      await p.settle();
      await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');
    } finally {
      probe.pause = 0;
    }
    expect(probe.max).toBe(1);
    expect(p.merges()).toBe(2);
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(await fs.readFile(path.join(p.dir, 'b.txt'), 'utf8')).toBe('do B\n');
    expect(p.clean()).toBe('');
  });

  it('reinício depois de commitar a mescla e antes de gravar o card: só finaliza, não mescla de novo', async () => {
    const p = await proj('reinicio-commitou', { policy: 'unchosen' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    await p.approve(a);
    await p.settle();
    const approved = await p.get(a.id);
    expect(approved.status).toBe('review');
    // O processo mesclou e caiu antes de gravar: a mescla está no principal, o card segue em revisão com a marca e o marcador de "mesclando".
    git(p.dir, 'merge', '--no-ff', '-q', '-m', 'Merge myco/ana-1: Tarefa A', a.sha!);
    await p.patch(a.id, { autoMerge: { verdict: { sessionId: approved.review!.sessionId, deliveryAt: approved.delivery!.at }, sha: a.sha, by: 'Rui', since: new Date().toISOString(), merging: new Date().toISOString() } });
    await p.svc.setFlowPolicy('p', { mode: 'auto' }, true);
    const merged = p.head();
    const calls = probe.calls;

    const restarted = p.mk();
    await restarted.tick(new Date());
    await restarted.mergesSettled();
    await until(async () => (await p.get(a.id)).status === 'done');

    expect(await p.get(a.id)).toMatchObject({ status: 'done', merged: { base: 'main', branch: 'myco/ana-1' } });
    expect((await p.get(a.id)).autoMerge).toBeUndefined();
    expect(p.head()).toBe(merged);
    expect(p.merges()).toBe(1);
    expect(probe.calls).toBe(calls);
    // Outro tick não faz nada de novo.
    await restarted.tick(new Date());
    await restarted.mergesSettled();
    expect(p.merges()).toBe(1);
  });

  it('reinício no meio da mescla (merge --no-commit e testes): o resto é desfeito e a mescla acontece uma vez só', async () => {
    const p = await proj('reinicio-meio', { policy: 'unchosen' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    await p.approve(a);
    await p.settle();
    const approved = await p.get(a.id);
    const before = p.head();
    // O Club caiu com o principal no meio da mescla: MERGE_HEAD aponta para o commit da entrega, e o card tem o marcador.
    git(p.dir, 'merge', '--no-ff', '--no-commit', a.sha!);
    expect(existsSync(path.join(p.dir, '.git', 'MERGE_HEAD'))).toBe(true);
    await p.patch(a.id, { autoMerge: { verdict: { sessionId: approved.review!.sessionId, deliveryAt: approved.delivery!.at }, sha: a.sha, by: 'Rui', since: new Date().toISOString(), merging: new Date().toISOString() } });
    await p.svc.setFlowPolicy('p', { mode: 'auto' }, true);
    const calls = probe.calls;

    const restarted = p.mk();
    await restarted.tick(new Date());
    await restarted.mergesSettled();
    await until(async () => (await p.get(a.id)).status === 'done');

    expect(existsSync(path.join(p.dir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(p.merges()).toBe(1);
    expect(p.head()).not.toBe(before);
    expect(probe.calls).toBe(calls + 1);
    expect(p.clean()).toBe('');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('uma mescla em andamento do dono (MERGE_HEAD de outro commit) não é desfeita pelo reinício', async () => {
    const p = await proj('merge-alheio', { policy: 'unchosen' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    // Outro commit do mesmo branch, que não é o da entrega: o dono mescla à mão.
    await fs.writeFile(path.join(p.wts.get('ana-1')!, 'x.txt'), 'x\n');
    git(p.wts.get('ana-1')!, 'add', 'x.txt');
    git(p.wts.get('ana-1')!, 'commit', '-qm', 'x');
    const other = git(p.wts.get('ana-1')!, 'rev-parse', 'HEAD');
    git(p.dir, 'merge', '--no-ff', '--no-commit', other);
    const { abortStaleMerge } = await import('../server/taskCode');
    expect(await abortStaleMerge(p.dir, a.sha!)).toBe(false);
    expect(existsSync(path.join(p.dir, '.git', 'MERGE_HEAD'))).toBe(true);
    git(p.dir, 'merge', '--abort');
  });
});

/** Com `true`, o envio à conversa falha: o ajuste guardado (a devolução da mescla) fica guardado, como com o responsável ocupado. */
let sendRefused = false;
/** Dois cards aprovados com a política que pede o clique (nenhum tem `autoMerge`): o estado de antes de a conclusão por IA ser ligada. */
async function approvedBefore(name: string) {
  const p = await proj(name, { policy: 'unchosen' });
  const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
  const b = await p.deliver('bia-1', 'Tarefa B', { 'b.txt': 'do B\n' });
  await p.approve(a);
  await p.approve(b);
  await p.settle();
  for (const c of [a, b]) {
    const card = await p.get(c.id);
    expect(card.status).toBe('review');
    expect(card.autoMerge).toBeUndefined();
    expect(notes(card).at(-1)).toBe('aprovada por Rui; falta mesclar');
  }
  return { p, a, b };
}
/** A política Automático gravada SEM passar pelo serviço (como se tivesse sido ligada em outra execução): só o boot a vê. */
const turnOnBehindTheBack = (p: Awaited<ReturnType<typeof proj>>) => p.policies.set('p', { mode: 'auto', ...FLOW_PRESETS.auto, completionChosen: true });

describe('aprovados que ficaram parados voltam sozinhos (t-9bcd2c)', () => {
  it('aprovados ANTES de a conclusão por IA ser ligada: ao ligar a política entram na mescla automática, com testes e uma por vez, mesmo com o principal sujo por outros cards', async () => {
    const { p, a, b } = await approvedBefore('antes-ligar');
    await fs.writeFile(path.join(p.dir, 'doc-de-outro-card.md'), 'em revisão\n'); // trabalho de outro card no principal: não trava
    const before = p.head();
    const calls = probe.calls;
    probe.max = 0;

    await p.svc.setFlowPolicy('p', { mode: 'auto' }, true);
    await p.settle();
    await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');

    for (const c of [a, b]) {
      const card = await p.get(c.id);
      expect(card).toMatchObject({ status: 'done', merged: { base: 'main' }, tests: { ok: true } });
      expect(notes(card)).toContain('mescla automática pedida: aprovada antes de a conclusão por IA ser ligada');
    }
    expect(p.head()).not.toBe(before);
    expect(p.merges()).toBe(2);
    expect(probe.calls).toBe(calls + 2); // cada uma uma vez, com os testes do mergeCode
    expect(probe.max).toBe(1); // na fila do projeto
    expect(await fs.readFile(path.join(p.dir, 'doc-de-outro-card.md'), 'utf8')).toBe('em revisão\n');
    expect(git(p.dir, 'status', '--porcelain', '--', '.', ':(exclude).myco')).toBe('?? doc-de-outro-card.md');

    // Ligar de novo, ou desligar e ligar sem nada aprovado esperando, não refaz nada.
    await p.svc.setFlowPolicy('p', { mode: 'auto' }, true);
    await p.settle();
    expect(probe.calls).toBe(calls + 2);
  });

  it('a conclusão reservada ao dono, ou sem escolha explícita, não puxa nada: o card que espera a aprovação dele continua esperando', async () => {
    const p = await proj('antes-dono', { policy: 'none' });
    await p.svc.setFlowPolicy('p', { mode: 'manual' }, true);
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    await p.approve(a);
    await p.settle();
    const waiting = await p.get(a.id);
    expect(waiting).toMatchObject({ status: 'review', ownerGate: { why: 'approved' } });
    const calls = probe.calls;

    // Preset que continua pedindo a aprovação do dono: nada entra.
    await p.svc.setFlowPolicy('p', { mode: 'supervised' }, true);
    await p.settle();
    // Ligar a IA: o card que já esperava o dono continua esperando (a política vale daqui para a frente, ver `setFlowPolicy`).
    await p.svc.setFlowPolicy('p', { mode: 'auto' }, true);
    await p.settle();
    const card = await p.get(a.id);
    expect(card.status).toBe('review');
    expect(card.autoMerge).toBeUndefined();
    expect(card.ownerGate).toBeDefined();
    expect(probe.calls).toBe(calls);
  });

  it('no boot: o aprovado de antes entra na mescla automática, e o que aparece depois também entra no tick seguinte (sem reinício), sem repetir o que já entrou', async () => {
    const { p, a, b } = await approvedBefore('antes-boot');
    await turnOnBehindTheBack(p);
    const calls = probe.calls;

    const boot = p.mk();
    await boot.tick(new Date()); // o primeiro tick do processo
    await boot.mergesSettled();
    await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');
    expect(probe.calls).toBe(calls + 2);
    expect(p.merges()).toBe(2);

    // Outro aprovado sem mescla aparece (a política estava sem a escolha na hora de aprovar): enquanto a política não manda a IA concluir, o tick o deixa como está.
    await p.policies.set('p', { mode: 'custom', plan: 'owner', completion: 'ai', commit: true, completionChosen: false });
    const c = await p.deliver('ana-1', 'Tarefa C', { 'c.txt': 'do C\n' });
    await p.approve(c);
    await p.settle();
    expect(await p.get(c.id)).toMatchObject({ status: 'review' });
    await boot.tick(new Date(Date.now() + 3_600_000));
    await boot.mergesSettled();
    expect((await p.get(c.id)).autoMerge).toBeUndefined();
    expect(probe.calls).toBe(calls + 2);

    // A política passa a mandar a IA concluir (por fora do serviço): o MESMO processo, no tick seguinte, o encontra, uma vez.
    await turnOnBehindTheBack(p);
    await boot.tick(new Date(Date.now() + 7_200_000));
    await boot.mergesSettled();
    await until(async () => (await p.get(c.id)).status === 'done');
    expect(probe.calls).toBe(calls + 3);
    await boot.tick(new Date(Date.now() + 10_800_000));
    await boot.mergesSettled();
    expect(probe.calls).toBe(calls + 3);
  });

  it('a mescla que parou pelo gate antigo (principal sujo, 5 tentativas) é reaberta no boot e entra; parada por outra causa segue parada', async () => {
    const { p, a, b } = await approvedBefore('parada-antiga');
    for (const f of ['x1.md', 'x2.md', 'x3.md']) await fs.writeFile(path.join(p.dir, f), 'sujo do dono\n'); // o que travava: contagem de sujos que a mescla nem toca
    const stop = async (id: string, detail: string) => {
      const card = await p.get(id);
      const at = new Date().toISOString();
      await p.patch(id, {
        autoMerge: { verdict: { sessionId: card.review!.sessionId, deliveryAt: card.delivery!.at }, sha: card.checkpoint!.sha, by: 'Rui', since: at, retry: { attempts: 5, nextAt: at, firstAt: at, lastError: detail }, stopped: { detail, at } },
      });
    };
    await stop(a.id, 'desisti depois de 5 tentativas: o projeto principal tem 18 arquivos alterados sem commit: commite ou guarde antes de mesclar');
    await stop(b.id, 'os testes ficaram vermelhos com a mescla; a tarefa não tem conversa de trabalho para devolver'); // falta de testes é reavaliada (t-70bf0a), esta não
    await turnOnBehindTheBack(p);
    const calls = probe.calls;

    const boot = p.mk();
    await boot.tick(new Date());
    await boot.mergesSettled();
    await until(async () => (await p.get(a.id)).status === 'done');

    const done = await p.get(a.id);
    expect(done).toMatchObject({ status: 'done', merged: { base: 'main' } });
    expect(notes(done)).toContain('mescla automática retomada: o principal sujo só trava a mescla nos arquivos dela');
    expect(await fs.readFile(path.join(p.dir, 'x1.md'), 'utf8')).toBe('sujo do dono\n');
    // A outra parou por causa que esperar não resolve: continua parada, para o dono.
    expect(await p.get(b.id)).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: expect.stringMatching(/testes ficaram vermelhos/) } } });
    expect(probe.calls).toBe(calls + 1);
  });

  // t-f616e9 (t-4ce360: a suíte inteira cortada em 30 min, 5 vezes seguidas).
  const timedOut = (command: string) =>
    new CodeError('os testes passaram do tempo-limite de 30 min no worktree do card: nada foi mesclado (não é falha de teste)', 'tests-timeout', {
      command,
      ok: false,
      output: '',
      ms: 1,
      at: new Date().toISOString(),
      timedOut: true,
      limitMs: 1_800_000,
    });

  it('suíte inteira cortada no tempo: para na hora, com o motivo, e nenhuma nova tentativa', async () => {
    const p = await proj('tempo-suite', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const before = p.head();
    const calls = probe.calls;
    try {
      probe.fail = timedOut('npm test');
      await p.approve(a);
      await p.settle();
      for (let i = 1; i <= 3; i++) await p.sweep(new Date(Date.now() + i * 3_600_000));
    } finally {
      probe.fail = null;
    }
    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'review', autoMerge: { stopped: { detail: expect.stringMatching(/suíte inteira \(`npm test`\) passou do tempo-limite de 30 min: tentar de novo sairia igual/) } } });
    expect(card.autoMerge?.retry).toBeUndefined();
    expect(probe.calls).toBe(calls + 1);
    expect(p.head()).toBe(before);
  });

  it('testes escopados cortados no tempo: uma nova tentativa, só uma, e para dizendo por quê', async () => {
    const p = await proj('tempo-escopo', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const calls = probe.calls;
    try {
      probe.fail = timedOut('npx vitest run tests/a.test.ts --passWithNoTests --maxWorkers=2');
      await p.approve(a);
      await p.settle();
      let card = await p.get(a.id);
      expect(card.autoMerge).toMatchObject({ retry: { attempts: 1 }, wait: { why: 'retry' } });
      expect(card.autoMerge?.stopped).toBeUndefined();

      for (let i = 1; i <= 4; i++) await p.sweep(new Date(Date.now() + i * 3_600_000));
      card = await p.get(a.id);
      expect(card.autoMerge).toMatchObject({ retry: { attempts: 2 }, stopped: { detail: expect.stringMatching(/passaram do tempo-limite de 30 min em 2 tentativas seguidas, então não tento mais/) } });
      expect(probe.calls).toBe(calls + 2);
    } finally {
      probe.fail = null;
    }
  });

  it('a mescla que parou com 5 tentativas de tempo esgotado (t-4ce360) é reaberta no tick e entra', async () => {
    const { p, a } = await approvedBefore('parada-tempo');
    const card = await p.get(a.id);
    const at = new Date().toISOString();
    const detail = 'desisti depois de 5 tentativas: os testes passaram do tempo-limite de 30 min no worktree do card: nada foi mesclado (não é falha de teste: confira se a máquina está cheia e tente de novo)';
    await p.patch(a.id, { autoMerge: { verdict: { sessionId: card.review!.sessionId, deliveryAt: card.delivery!.at }, sha: card.checkpoint!.sha, by: 'Rui', since: at, retry: { attempts: 5, nextAt: at, firstAt: at, lastError: detail }, stopped: { detail, at } } });
    await turnOnBehindTheBack(p);

    const boot = p.mk();
    await boot.tick(new Date());
    await boot.mergesSettled();
    await until(async () => (await p.get(a.id)).status === 'done');
    expect(notes(await p.get(a.id))).toContain('mescla automática retomada: acima do teto de testes diretos a mescla local roda o tsc e os testes diretos até o teto, e o resto fica para o CI do PR');
  });
});

// t-8f2a96: aprovado que ficou parado em "revisão" volta sozinho no tick, sem reinício e sem varrer git à toa.
describe('aprovados parados: o tick os leva adiante (t-8f2a96)', () => {
  const tick = async (p: Awaited<ReturnType<typeof proj>>, service: TaskService = p.svc) => {
    await service.tick(new Date());
    await service.mergesSettled();
  };

  it('a entrega já está no principal (mescla feita por fora): vai a Finalizado no tick, com o sha em `merged`, sem mesclar de novo; o que ainda não está no principal segue esperando', async () => {
    const { p, a, b } = await approvedBefore('ja-no-principal');
    git(p.dir, 'merge', '--no-ff', '-m', 'mescla do dono', a.sha!);
    const mergeSha = git(p.dir, 'rev-parse', '--short', 'HEAD');
    const calls = probe.calls;

    await tick(p); // o mesmo serviço, sem reinício e sem clique

    const done = await p.get(a.id);
    expect(done).toMatchObject({ status: 'done', merged: { sha: mergeSha, base: 'main', branch: 'myco/ana-1' } });
    expect(notes(done).some((n) => n.startsWith('mesclado em main ('))).toBe(true);
    expect(await p.get(b.id)).toMatchObject({ status: 'review' }); // o código do B não está no principal: nada de finalizar sem mesclar
    expect((await p.get(b.id)).autoMerge).toBeUndefined();
    expect(probe.calls).toBe(calls); // nenhuma mescla, nenhum teste
    expect(p.merges()).toBe(1);
  });

  // t-ad6eef (visto em 26/11: t-745966 e t-8f2a96, já mesclados à mão, ficaram em Revisão atrás da mescla de 30 min de t-322330).
  it('card aprovado com o commit já no principal vai a Finalizado na rodada seguinte do tick, mesmo com outra mescla rodando testes na vez do projeto', async () => {
    const p = await proj('integrado-na-frente', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const b = await p.deliver('bia-1', 'Tarefa B', { 'b.txt': 'do B\n' });
    probe.pause = 20_000; // a mescla de A "roda os testes" por 20 s, segurando a vez do projeto
    try {
      await p.approve(a);
      await until(async () => probe.active === 1);
      await p.approve(b); // B entra na fila do projeto, atrás de A
      git(p.dir, 'merge', '--no-ff', '-m', 'mescla do dono', b.sha!); // o dono mescla o B à mão
      const mergeSha = git(p.dir, 'rev-parse', '--short', 'HEAD');
      const t0 = Date.now();

      await p.svc.tick(new Date()); // não espera a mescla: roda em segundo plano
      await until(async () => (await p.get(b.id)).status === 'done');

      expect(Date.now() - t0).toBeLessThan(15_000); // antes de a mescla de A acabar (20 s): sem a conferência fora da fila, B esperava a vez
      expect((await p.get(a.id)).status).toBe('review'); // A ainda está na vez do projeto
      expect(probe.active).toBe(1);
      expect(await p.get(b.id)).toMatchObject({ status: 'done', merged: { sha: mergeSha, base: 'main', branch: 'myco/bia-1' } });
      expect((await p.get(b.id)).autoMerge).toBeUndefined();
    } finally {
      probe.pause = 0;
    }
    await p.svc.mergesSettled();
    expect(await p.get(a.id)).toMatchObject({ status: 'done' });
    expect(notes(await p.get(b.id)).filter((n) => n.startsWith('mesclado em main ('))).toHaveLength(1); // a tentativa que estava na fila não regrava nem avisa de novo
    expect(p.merges()).toBe(2); // a do dono e a de A; nenhuma segunda mescla de B
  });

  it('aprovado antes de ligar a conclusão por IA, com o código na worktree: o tick o põe na mescla automática, sem reinício', async () => {
    const { p, a, b } = await approvedBefore('ligou-sem-reinicio');
    const calls = probe.calls;
    await tick(p); // política ainda pede o clique: nada muda
    expect((await p.get(a.id)).autoMerge).toBeUndefined();

    await turnOnBehindTheBack(p);
    await tick(p);
    await until(async () => (await p.get(a.id)).status === 'done' && (await p.get(b.id)).status === 'done');

    expect(probe.calls).toBe(calls + 2);
    expect(notes(await p.get(a.id))).toContain('mescla automática pedida: aprovada antes de a conclusão por IA ser ligada');
    expect(p.merges()).toBe(2);
  });

  it('card aprovado com devolução da mescla guardada (held mergeBounce): o tick não pede a mescla de novo, a devolução segue guardada (sem loop)', async () => {
    const { p, a, b } = await approvedBefore('devolucao-guardada');
    const bounce = { id: 'mb1', at: new Date().toISOString(), text: 'testes vermelhos', reason: 'aguardando o responsável', mergeBounce: true };
    await p.patch(a.id, { held: [bounce] });
    const calls = probe.calls;

    await turnOnBehindTheBack(p);
    sendRefused = true; // o responsável não recebe a devolução: ela segue guardada
    try {
      await tick(p);
      await tick(p);
    } finally {
      sendRefused = false;
    }

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'review', held: [expect.objectContaining({ id: 'mb1', mergeBounce: true })] });
    expect(card.autoMerge).toBeUndefined();
    expect((await p.get(b.id)).status).toBe('done'); // o outro aprovado, sem devolução, segue a mescla normal
    expect(probe.calls).toBe(calls + 1); // só a suíte de B: a de A não roda
  });

  it('esperando o dono (ownerGate) ou a decisão do limite (capWait): continua esperando, mesmo com o código já no principal', async () => {
    const p = await proj('espera-dono', { policy: 'none' });
    await p.svc.setFlowPolicy('p', { mode: 'manual' }, true);
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const b = await p.deliver('bia-1', 'Tarefa B', { 'b.txt': 'do B\n' });
    await p.approve(a);
    await p.settle();
    expect(await p.get(a.id)).toMatchObject({ status: 'review', ownerGate: { why: 'approved' } });
    // O B também aprovado, mas esperando a decisão do limite de revisões.
    await p.policies.set('p', { mode: 'custom', plan: 'owner', completion: 'ai', commit: true, completionChosen: false });
    await p.approve(b);
    await p.settle();
    const cardB = await p.get(b.id);
    await p.patch(b.id, { capWait: { since: new Date().toISOString(), deliveryAt: cardB.delivery?.at ?? null, sha: b.sha, to: 'owner' } });
    git(p.dir, 'merge', '--no-ff', '-m', 'mescla do dono A', a.sha!);
    git(p.dir, 'merge', '--no-ff', '-m', 'mescla do dono B', b.sha!);
    await turnOnBehindTheBack(p);

    await tick(p);

    expect(await p.get(a.id)).toMatchObject({ status: 'review', ownerGate: { why: 'approved' } });
    expect(await p.get(b.id)).toMatchObject({ status: 'review', capWait: { to: 'owner' } });
    expect((await p.get(a.id)).merged).toBeUndefined();
    expect((await p.get(b.id)).merged).toBeUndefined();
  });

  it('custo: só confere o git do que mudou (o HEAD do principal, a entrega, o veredito ou a política), e com teto por rodada', async () => {
    const { p } = await approvedBefore('custo-tick');
    const first = probe.integrated;

    await tick(p);
    expect(probe.integrated).toBe(first + 2); // os dois aprovados, uma conferência cada
    for (let i = 0; i < 3; i++) await tick(p);
    expect(probe.integrated).toBe(first + 2); // nada mudou: nenhuma conferência nova

    git(p.dir, 'commit', '-q', '--allow-empty', '-m', 'o dono commita');
    await tick(p);
    expect(probe.integrated).toBe(first + 4); // o principal andou: confere de novo, uma vez cada
    await tick(p);
    expect(probe.integrated).toBe(first + 4);
  });
});

/** A entrega no limite de revisões (o que `autoReview` grava, ver `Task.capWait`): 3 revisões reprovadas e o pedido de decisão aberto, com o commit da entrega. */
async function atCap(p: Awaited<ReturnType<typeof proj>>, a: { id: string }) {
  const card = await p.get(a.id);
  await p.patch(a.id, {
    reviewRounds: 3,
    review: { ...card.review!, doneAt: new Date().toISOString(), verdict: 'rejected' },
    capWait: { since: new Date().toISOString(), deliveryAt: card.delivery?.at ?? null, sha: card.checkpoint?.sha ?? null, to: 'owner', items: [{ id: 'R1', where: 'a.txt:1', problem: 'estilo' }] },
  });
  return (await p.get(a.id)).capWait!;
}

describe('aceitar o limite de revisões com trade-off (t-e0fae2): o mesmo caminho da aprovação, sem atalho', () => {
  it('conclusão por IA e card de worktree: o trade-off fica gravado (🔴, justificativa e commit) e a mescla automática roda COM os testes até o commit da entrega', async () => {
    const p = await proj('cap-aceita', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    const cap = await atCap(p, a);
    const calls = probe.calls;

    const out = await p.svc.decideCap('p', a.id, null, true, { decision: 'accept', justification: 'o estilo fica para a próxima' });
    expect(out).toMatchObject({ status: 'review', autoMerge: { sha: a.sha, by: 'o usuário' } }); // pediu a mescla automática, ainda não mesclou
    expect(out!.capWait).toBeUndefined();
    await p.settle();

    const done = await p.get(a.id);
    expect(done).toMatchObject({
      status: 'done',
      merged: { branch: 'myco/ana-1', base: 'main' },
      tests: { ok: true },
      capAccepted: { by: 'o usuário', justification: 'o estilo fica para a próxima', sha: a.sha, deliveryAt: cap.deliveryAt, items: [{ id: 'R1', where: 'a.txt:1', problem: 'estilo' }] },
    });
    expect(notes(done)).toContain('aceita com trade-off por o usuário; a mescla automática vem a seguir');
    expect(await fs.readFile(path.join(p.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    expect(probe.calls).toBe(calls + 1);
    expect(p.merges()).toBe(1);
    expect(p.clean()).toBe('');
  });

  it('os testes seguem obrigatórios: vermelho barra a mescla e devolve ao responsável (nada entra no principal), mesmo com o trade-off aceito', async () => {
    const p = await proj('cap-vermelho', { policy: 'auto' });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'ok.txt': 'nao' });
    await atCap(p, a);
    const before = p.head();
    await p.svc.decideCap('p', a.id, null, true, { decision: 'accept', justification: 'aceito' });
    await p.settle();
    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'doing', tests: { ok: false } });
    expect(card.merged).toBeUndefined();
    expect(notes(card).at(-1)).toMatch(/^mescla automática falhou: os testes ficaram vermelhos com a mescla; devolvida ao responsável/);
    expect(p.head()).toBe(before);
    expect(await fs.readFile(path.join(p.dir, 'ok.txt'), 'utf8')).toBe('sim');
  });

  it('projeto sem testes: aceitar não dispensa os testes (a mescla para e o dono decide)', async () => {
    const p = await proj('cap-sem-testes', { policy: 'auto', tests: false });
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    await atCap(p, a);
    const before = p.head();
    await p.svc.decideCap('p', a.id, null, true, { decision: 'accept', justification: 'aceito' });
    await p.settle();
    expect(await p.get(a.id)).toMatchObject({ status: 'review', capAccepted: { by: 'o usuário' }, autoMerge: { stopped: { detail: expect.stringMatching(/nunca os pula/) } } });
    expect(p.head()).toBe(before);
  });

  it('conclusão reservada ao dono (preset manual): aceitar não mescla nem conclui, espera a aprovação dele', async () => {
    const p = await proj('cap-dono', { policy: 'none' });
    await p.svc.setFlowPolicy('p', { mode: 'manual' }, true);
    const a = await p.deliver('ana-1', 'Tarefa A', { 'a.txt': 'do A\n' });
    await atCap(p, a);
    const before = p.head();
    const calls = probe.calls;
    const out = await p.svc.decideCap('p', a.id, null, true, { decision: 'accept', justification: 'aceito' });
    await p.settle();
    expect(out).toMatchObject({ status: 'review', capAccepted: { by: 'o usuário' }, ownerGate: { why: 'approved', by: 'o usuário (trade-off)' } });
    expect(out!.autoMerge).toBeUndefined();
    expect(probe.calls).toBe(calls);
    expect(p.head()).toBe(before);
    expect(ownAlerts(await readTasks(p.dir)).map((x) => [x.task.id, x.state.humanAction])).toEqual([[a.id, 'decide']]);
  });
});
