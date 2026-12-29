import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlowPolicies } from '../server/flowPolicy';
import { ProjectPauses } from '../server/projectPause';
import { ensureWorktree } from '../server/staff/worktree';
import { onlyConflictResolvedSince } from '../server/taskCode';
import { TaskService, readTasks } from '../server/tasks';
import type { StaffProfile, Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// Card aprovado (ou aceito com trade-off no limite de revisões) que a mescla automática devolve por conflito e que volta com a entrega que só junta o principal (t-f3e82f): a mescla é retomada com a
// decisão de antes, sem revisão nem decisão de limite. Com mudança de código além do conflito, o caminho de sempre, com nota. Git, worktree e `npm test` de verdade; só as conversas são falsas.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-mergeresume-'));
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
const until = async (fn: () => Promise<unknown>, what: string, ms = 240_000) => {
  for (let i = 0; i * 50 < ms; i++) {
    if (await fn()) return;
    await sleep(50);
  }
  throw new Error(`a condição não chegou a tempo: ${what}`);
};
const notes = (t: Task) => t.history.map((h) => h.note ?? '');

/** Projeto git com testes que passam (`ok.txt`); Ana tem worktree, Rui revisa. Conclusão por IA escolhida (a aprovação pede a mescla automática). O principal anda depois de o card começar, mudando `app.txt`: conflito. */
async function proj(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  const test = "node -e \"process.exit(require('fs').readFileSync('ok.txt','utf8').trim()==='sim'?0:1)\"";
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test } }));
  await fs.writeFile(path.join(dir, 'ok.txt'), 'sim');
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');

  const policies = new FlowPolicies(path.join(root, `${name}-flow.json`), () => {});
  const pauses = new ProjectPauses(path.join(root, `${name}-pausas.json`), () => {});
  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana', true), 'rev-1': person('rev-1', 'Rui', false) };
  const texts = new Map<string, string>();
  const sent: Array<{ session: string; text: string }> = [];
  let n = 0;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async () => `s-${++n}`,
    sendTo: async (_p, session, _staffId, text) => {
      sent.push({ session, text });
      return session;
    },
    branchFor: async (_d, p) => `myco/${p.id}`,
    lastText: (session) => texts.get(session) ?? null,
    notify: async () => {},
    flow: policies,
    pauses,
  });
  await svc.setFlowPolicy('p', { mode: 'auto' }, true);

  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const patch = async (id: string, fields: Record<string, unknown>) => {
    const file = path.join(dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    Object.assign(all.find((t) => t.id === id)!, fields);
    await fs.writeFile(file, JSON.stringify(all));
  };
  let wt = '';
  /** Ana faz o card (mexe em `app.txt` depois de o principal mexer nele) e entrega; a revisão do Rui abre sozinha. */
  const deliver = async (title: string) => {
    wt = (await ensureWorktree(dir, 'ana-1')).path;
    const t = (await svc.create('p', { title, staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await svc.start('p', t.id);
    await sleep(1100); // a prova de "sem código" compara o mtime com a hora do início
    await fs.writeFile(path.join(dir, 'app.txt'), 'principal mudou\n');
    git(dir, 'commit', '-qam', 'o principal andou');
    const work = (await get(t.id)).sessionId!;
    await fs.writeFile(path.join(wt, 'app.txt'), 'a worktree mudou\n');
    await fs.writeFile(path.join(wt, 'a.txt'), 'do A\n');
    await svc.onTurnDone(work);
    await until(async () => (await get(t.id)).review?.sessionId, 'a revisão abrir');
    const card = await get(t.id);
    return { id: t.id, work, review: card.review!.sessionId };
  };
  /** A entrega no limite de revisões (o que `autoReview` grava): 3 revisões, a última reprovada, e o pedido de decisão aberto. */
  const atCap = async (id: string) => {
    const card = await get(id);
    await patch(id, {
      reviewRounds: 3,
      review: { ...card.review!, doneAt: new Date().toISOString(), verdict: 'rejected' },
      capWait: { since: new Date().toISOString(), deliveryAt: card.delivery?.at ?? null, sha: card.checkpoint?.sha ?? null, to: 'owner', items: [{ id: 'R1', where: 'a.txt:1', problem: 'estilo' }] },
    });
  };
  /** O Rui aprova e a mescla automática falha por conflito: o card volta a Ana com a decisão guardada (`mergeResume`). */
  const approveAndBounce = async (c: { id: string; review: string }) => {
    texts.set(c.review, 'APROVADO\n\nTudo conferido.');
    await svc.onTurnDone(c.review);
    await svc.mergesSettled();
    return bounced(c.id);
  };
  const bounced = async (id: string) => {
    await until(async () => (await get(id)).status === 'doing', 'o card voltar ao responsável');
    const card = await get(id);
    expect(card.mergeResume).toBeDefined();
    return card;
  };
  /** Ana junta o principal na worktree (conflito em `app.txt`), resolve e entrega de novo; `extra`: arquivo a mais no mesmo commit (mudança além do conflito). */
  const resolveAndDeliver = async (id: string, work: string, extra?: Record<string, string>) => {
    try {
      git(wt, 'merge', 'main', '--no-edit');
    } catch {
      // conflito esperado: o arquivo fica aberto até ela resolver
    }
    await fs.writeFile(path.join(wt, 'app.txt'), 'as duas mudanças\n');
    for (const [f, text] of Object.entries(extra ?? {})) await fs.writeFile(path.join(wt, f), text);
    git(wt, 'add', '-A');
    git(wt, 'commit', '-qm', 'junta o principal');
    const sha = git(wt, 'rev-parse', 'HEAD');
    await sleep(1100);
    await svc.onTurnDone(work);
    await until(async () => (await get(id)).checkpoint?.sha === sha && (await get(id)).status !== 'doing', 'a entrega nova');
    return sha;
  };
  return { dir, svc, get, deliver, atCap, approveAndBounce, bounced, resolveAndDeliver, sent };
}

describe('entrega que só resolve o conflito da mescla volta à mescla com a decisão de antes', () => {
  it('aprovada pelo revisor: sem nova revisão, a mescla é retomada com a aprovação e a nota diz em que commit e com a aprovação de quando', async () => {
    const p = await proj('aprovada');
    const a = await p.deliver('Tarefa A');
    const before = await p.approveAndBounce(a);
    expect(before.review).toMatchObject({ verdict: 'approved', overruled: { by: 'merge' } });
    expect(before.mergeResume).toMatchObject({ by: 'Rui', verdict: { sessionId: a.review } });

    const sha = await p.resolveAndDeliver(a.id, a.work);
    await until(async () => (await p.get(a.id)).status === 'done', 'a mescla retomada concluir');
    await p.svc.mergesSettled();

    const done = await p.get(a.id);
    expect(done).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1', base: 'main' }, reviewRounds: 1 });
    expect(done.review?.sessionId).toBe(a.review); // nenhuma revisão nova
    expect(done.mergeResume).toBeUndefined();
    expect(notes(done).some((n) => new RegExp(`^conflito resolvido em ${sha.slice(0, 7)}, mescla retomada com a aprovação de \\d{4}-\\d{2}-\\d{2}$`).test(n))).toBe(true);
    expect(notes(done).some((n) => /^limite de \d+ revisões automáticas;/.test(n))).toBe(false);
    expect(await fs.readFile(path.join(p.dir, 'app.txt'), 'utf8')).toBe('as duas mudanças\n');
    expect(git(p.dir, 'status', '--porcelain', '--', '.', ':(exclude).myco')).toBe('');
  });

  it('aceita com trade-off no limite de revisões: a mescla volta sem nova decisão de limite (o laço do t-cc0cce)', async () => {
    const p = await proj('aceita');
    const a = await p.deliver('Tarefa A');
    await p.atCap(a.id);
    await p.svc.decideCap('p', a.id, null, true, { decision: 'accept', justification: 'o estilo fica para a próxima' });
    await p.svc.mergesSettled();
    const before = await p.bounced(a.id);
    expect(before.mergeResume).toMatchObject({ capAccepted: { justification: 'o estilo fica para a próxima' } });

    const sha = await p.resolveAndDeliver(a.id, a.work);
    await until(async () => (await p.get(a.id)).status === 'done', 'a mescla retomada concluir');
    await p.svc.mergesSettled();

    const done = await p.get(a.id);
    expect(done).toMatchObject({ status: 'done', reviewRounds: 3, merged: { branch: 'myco/ana-1', base: 'main' } });
    expect(done.capWait).toBeUndefined();
    expect(done.capAccepted).toMatchObject({ justification: 'o estilo fica para a próxima', sha });
    expect(notes(done).some((n) => n.startsWith(`conflito resolvido em ${sha.slice(0, 7)}, mescla retomada com a aprovação de `))).toBe(true);
    expect(notes(done).some((n) => /^limite de \d+ revisões automáticas;/.test(n))).toBe(false);
  });

  it('aprovada, mas a entrega traz mudança de código além do conflito: caminho de sempre (nova revisão) e a nota diz que houve mudança além do conflito', async () => {
    const p = await proj('alem-aprovada');
    const a = await p.deliver('Tarefa A');
    await p.approveAndBounce(a);

    const sha = await p.resolveAndDeliver(a.id, a.work, { 'extra.txt': 'código novo\n' });
    await until(async () => (await p.get(a.id)).review?.sessionId !== a.review, 'a revisão nova abrir');

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'review', reviewRounds: 2 });
    expect(card.autoMerge).toBeUndefined();
    expect(card.mergeResume).toBeUndefined();
    expect(notes(card).some((n) => n.startsWith(`entrega ${sha.slice(0, 7)} com mudança além da resolução do conflito`))).toBe(true);
    expect(notes(card).some((n) => n.startsWith('conflito resolvido em'))).toBe(false);
  });

  it('aceita no limite, mas com mudança de código além do conflito: caminho de sempre (o limite volta a quem pediu decidir) e a nota diz que houve mudança além do conflito', async () => {
    const p = await proj('alem-aceita');
    const a = await p.deliver('Tarefa A');
    await p.atCap(a.id);
    await p.svc.decideCap('p', a.id, null, true, { decision: 'accept', justification: 'aceito' });
    await p.svc.mergesSettled();
    await p.bounced(a.id);

    const sha = await p.resolveAndDeliver(a.id, a.work, { 'extra.txt': 'código novo\n' });
    await until(async () => !!(await p.get(a.id)).capWait, 'o limite pedir decisão de novo');

    const card = await p.get(a.id);
    expect(card).toMatchObject({ status: 'review', reviewRounds: 3 });
    expect(card.autoMerge).toBeUndefined();
    expect(card.mergeResume).toBeUndefined();
    expect(notes(card).some((n) => n.startsWith(`entrega ${sha.slice(0, 7)} com mudança além da resolução do conflito`))).toBe(true);
  });
});

describe('onlyConflictResolvedSince', () => {
  it('só a resolução do conflito (merge ou rebase) passa; mudança em arquivo fora do conflito, não', async () => {
    const dir = path.join(root, 'git-puro');
    await fs.mkdir(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.name', 'Teste');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'início');
    git(dir, 'checkout', '-q', '-b', 'card');
    await fs.writeFile(path.join(dir, 'app.txt'), 'card\n');
    await fs.writeFile(path.join(dir, 'a.txt'), 'do card\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'card');
    const approved = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    await fs.writeFile(path.join(dir, 'app.txt'), 'principal\n');
    git(dir, 'commit', '-qam', 'principal');

    // merge com o conflito resolvido à mão: só app.txt mudou além da aprovada
    git(dir, 'checkout', '-q', '-b', 'merged', approved);
    try {
      git(dir, 'merge', 'main', '--no-edit');
    } catch {
      // conflito esperado
    }
    await fs.writeFile(path.join(dir, 'app.txt'), 'os dois\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'merge');
    const merged = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    expect(await onlyConflictResolvedSince(dir, approved, merged)).toBe(true);

    // rebase do card sobre o principal, conflito resolvido: commits novos, mesmo resultado fora do conflito
    git(dir, 'checkout', '-q', '-b', 'rebased', approved);
    try {
      git(dir, 'rebase', 'main');
    } catch {
      // conflito esperado
    }
    await fs.writeFile(path.join(dir, 'app.txt'), 'os dois\n');
    git(dir, 'add', '-A');
    git(dir, '-c', 'core.editor=true', 'rebase', '--continue');
    const rebased = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    expect(await onlyConflictResolvedSince(dir, approved, rebased)).toBe(true);

    // o mesmo merge com uma mudança a mais num arquivo que o principal não mexeu: mudança do card
    git(dir, 'checkout', '-q', 'merged');
    await fs.writeFile(path.join(dir, 'a.txt'), 'do card, mudado depois\n');
    git(dir, 'commit', '-qam', 'mexe em a.txt');
    const more = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    expect(await onlyConflictResolvedSince(dir, approved, more)).toBe(false);

    // commit que o git não acha: fail closed
    expect(await onlyConflictResolvedSince(dir, approved, 'a'.repeat(40))).toBe(false);
  });
});
