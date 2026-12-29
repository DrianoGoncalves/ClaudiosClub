import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlowPolicies } from '../server/flowPolicy';
import { addOffCopy, offCopyLines } from '../server/offCopy';
import { TaskService, readTasks } from '../server/tasks';
import type { StaffProfile, Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-2eacfc: o trabalho do executor FORA da cópia do card (a pasta principal, ou outra worktree que ele criou por conta) aparece como aviso no pedido de revisão e na conversa dele, e a outra worktree
// trava a mescla automática (o `codeAt` do card seguiria o branch errado). Git de verdade; só as conversas são falsas.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: worktree por card ligada

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-offcopy-'));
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

async function proj(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco', 'staff'), { recursive: true });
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

  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'rev-1': person('rev-1', 'Rui') };
  const policies = new FlowPolicies(path.join(root, `${name}-flow.json`), () => {});
  const texts = new Map<string, string>();
  const sent: Array<{ staffId: string; text: string }> = [];
  const notices: Array<{ session: string; text: string }> = [];
  let n = 0;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text, _force, _override, _reviewOnly, _place, beforeFirstMessage) => {
      const sessionId = `s-${++n}`;
      await beforeFirstMessage?.(sessionId);
      sent.push({ staffId, text });
      return sessionId;
    },
    sendTo: async (_p, session) => session,
    sendNotice: async (_p, session, _staff, text) => {
      notices.push({ session, text });
      return session;
    },
    branchFor: async (_d, p) => `myco/${p.id}`,
    lastText: (session) => texts.get(session) ?? null,
    notify: async () => {},
    flow: policies,
  });
  await svc.setFlowPolicy('p', { mode: 'auto' }, true);
  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const start = async (staffId: string, title: string) => {
    const t = (await svc.create('p', { acceptance: '1. ok', title, staffId, reviewerId: 'rev-1' }))!;
    await svc.start('p', t.id);
    return get(t.id);
  };
  /** O que a ferramenta de edição do motor reportaria: `files` escritos por `card` (a conversa roda na worktree do card). */
  const edited = (card: Task, files: string[]) => svc.onCodeEdit({ sessionId: card.sessionId!, projectId: 'p', staffId: card.staffId!, engine: 'claude', cwd: card.codeAt!.path!, files, request: null });
  const deliver = async (card: Task, files: Record<string, string>) => {
    await sleep(1100); // a prova de "sem código" compara o mtime com a hora do início
    for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(card.codeAt!.path!, f), text);
    await svc.onTurnDone((await get(card.id)).sessionId!);
    await until(async () => {
      const c = await get(card.id);
      return c.status === 'review' && c.checkpoint?.sha;
    });
    return get(card.id);
  };
  const sweep = async (at: Date) => {
    (svc as unknown as { mergeSoon(p: string, now: Date): void }).mergeSoon('p', at);
    await svc.mergesSettled();
  };
  return { dir, svc, sent, notices, texts, get, start, edited, deliver, sweep };
}

describe('addOffCopy: o registro puro', () => {
  const main = path.join(os.tmpdir(), 'proj');
  const wt = path.join(main, '.claude', 'worktrees', 'myco-card-t-1');

  it('só entra o que caiu fora da cópia: a principal e outra worktree; a própria cópia, .myco e fora do projeto não; repetido não duplica', () => {
    const files = [path.join(wt, 'a.ts'), path.join(main, 'src', 'b.ts'), path.join(main, '.myco', 'staff', 'x.memory.md'), path.join(os.tmpdir(), 'fora.txt'), path.join(main, '.claude', 'worktrees', 'myco-outra', 'c.ts')];
    const got = addOffCopy(undefined, files, wt, main)!;
    expect(got.main).toEqual(['src/b.ts']);
    expect(got.other).toEqual([{ path: path.join(main, '.claude', 'worktrees', 'myco-outra'), files: ['c.ts'] }]);
    expect(addOffCopy(got, files, wt, main)).toBe(got);
    expect(addOffCopy(undefined, [path.join(wt, 'a.ts')], wt, main)).toBeUndefined();
    // A pasta do código do card (`codeAt.path`) nunca é "outra".
    expect(addOffCopy(undefined, [path.join(main, '.claude', 'worktrees', 'myco-outra', 'c.ts')], wt, main, path.join(main, '.claude', 'worktrees', 'myco-outra'))).toBeUndefined();
  });

  it('o texto do aviso cita o caminho, o branch e que a mescla fica travada; nome com crase ou aspas não entra', () => {
    const lines = offCopyLines(
      { codeAt: { where: 'worktree', branch: 'myco-card/t-1', path: wt, card: true }, offCopy: { main: ['src/b.ts', 'x`y.ts'], other: [{ path: '/p/.claude/worktrees/myco-x', files: ['c.ts'], branch: 'myco/x', head: 'abc1234', ahead: true }] } },
      main,
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('`src/b.ts`');
    expect(lines[0]).not.toContain('x`y.ts');
    expect(lines[1]).toContain('myco/x');
    expect(lines[1]).toContain('travada');
    expect(offCopyLines({ codeAt: undefined, offCopy: undefined }, main)).toEqual([]);
  });
});

describe('na entrega', () => {
  it('edição na pasta principal durante o card: o pedido de revisão e o executor recebem o aviso', async () => {
    const p = await proj('principal-editada');
    const a = await p.start('ana-1', 'A');
    expect(a.codeAt?.card).toBe(true);
    await p.edited(a, [path.join(p.dir, 'app.txt')]);
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    expect(ra.offCopy?.main).toEqual(['app.txt']);
    expect(ra.offCopy?.other).toBeUndefined();

    await until(async () => (await p.get(a.id)).offCopy?.told);
    expect(p.notices).toHaveLength(1);
    expect(p.notices[0]!.session).toBe(a.sessionId);
    expect(p.notices[0]!.text).toContain('Trabalho fora da cópia do card');
    expect(p.notices[0]!.text).toContain('`app.txt`');
    expect(p.notices[0]!.text).toContain('Não crie worktree própria');
    expect((await p.get(a.id)).history.some((h) => (h.note ?? '').startsWith('trabalho fora da cópia do card: 1 arquivo(s) na pasta principal'))).toBe(true);

    await until(async () => p.sent.some((s) => s.staffId === 'rev-1'));
    const review = p.sent.find((s) => s.staffId === 'rev-1')!.text;
    expect(review).toContain('Aviso do Club: Edição na pasta principal do projeto');
    expect(review).toContain('`app.txt`');
    expect(review).toContain('não entra na mescla');
  });

  it('edição só na cópia do card, e a memória dele em .myco: nada a avisar (sem registro, sem aviso, sem aviso no pedido de revisão)', async () => {
    const p = await proj('so-na-copia');
    const a = await p.start('ana-1', 'A');
    await p.edited(a, [path.join(a.codeAt!.path!, 'a.txt'), path.join(p.dir, '.myco', 'staff', 'ana-1.memory.md')]);
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    expect(ra.offCopy).toBeUndefined();
    await until(async () => p.sent.some((s) => s.staffId === 'rev-1'));
    expect(p.sent.find((s) => s.staffId === 'rev-1')!.text).not.toContain('Aviso do Club');
    expect(p.notices).toHaveLength(0);
  });

  it('commit em OUTRA worktree (o `codeAt` fica no branch do card): avisa a revisão e a mescla automática não roda, o principal fica como estava', async () => {
    const p = await proj('outra-worktree');
    const a = await p.start('ana-1', 'A');
    const other = path.join(p.dir, '.claude', 'worktrees', 'myco-ana-1-t4a745f');
    git(p.dir, 'worktree', 'add', '-q', '-b', 'myco/ana-1-t4a745f', other);
    await fs.writeFile(path.join(other, 'a.txt'), 'do A, na worktree errada\n');
    git(other, 'add', '.');
    git(other, 'commit', '-qm', 'trabalho da tarefa no branch errado');
    await p.edited(a, [path.join(other, 'a.txt')]);
    const ra = await p.deliver(a, { 'b.txt': 'x\n' });
    await until(async () => (await p.get(a.id)).offCopy?.other?.[0]?.head);
    const found = (await p.get(a.id)).offCopy!.other![0]!;
    expect(found).toMatchObject({ path: other, files: ['a.txt'], branch: 'myco/ana-1-t4a745f', ahead: true });
    expect(ra.codeAt?.branch).not.toBe('myco/ana-1-t4a745f');

    await until(async () => p.sent.some((s) => s.staffId === 'rev-1'));
    const review = p.sent.find((s) => s.staffId === 'rev-1')!.text;
    expect(review).toContain('Aviso do Club: Trabalho em outra worktree');
    expect(review).toContain('myco/ana-1-t4a745f');
    expect(review).toContain('travada até o dono decidir');
    await until(async () => (await p.get(a.id)).offCopy?.told);
    expect(p.notices[0]!.text).toContain('myco/ana-1-t4a745f');

    // O revisor aprova; a mescla automática (conclusão por IA) NÃO leva o branch do card.
    const head = git(p.dir, 'rev-parse', 'HEAD');
    await until(async () => (await p.get(a.id)).review?.sessionId);
    const reviewSession = (await p.get(a.id)).review!.sessionId;
    p.texts.set(reviewSession, 'APROVADO\n\nTudo conferido.');
    await p.svc.onTurnDone(reviewSession);
    await p.svc.mergesSettled();
    await p.sweep(new Date(Date.now() + 60_000));
    const stopped = await p.get(a.id);
    expect(stopped.status).toBe('review');
    expect(stopped.autoMerge?.stopped?.detail).toContain('outra worktree');
    expect(stopped.autoMerge?.stopped?.detail).toContain('myco/ana-1-t4a745f');
    expect(stopped.merged).toBeUndefined();
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
  });
});
