import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openBlockers } from '../client/src/tasks/TaskDeps';
import { awaitsMerge, satisfiesDependency, type StaffProfile, type Task } from '../shared/model';
import { ensureWorktree } from '../server/staff/worktree';
import { blockers, stuckDependencies, stuckState, TaskService } from '../server/tasks';
import { removeTemp } from './support/tmp';

// t-94bce0: `blockedBy` só libera quando a bloqueadora está pronta E, se o código dela vive numa worktree, já foi juntado ao projeto (`Task.merged`, ou o commit da entrega já no principal).
// Pura: `awaitsMerge`/`satisfiesDependency`/`blockers`/`stuckState`. Com git e worktree de verdade: a fila, a mescla do dono, a junção feita na mão e o projeto sem worktree.
vi.setConfig({ testTimeout: 30_000 });

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-blocked-merge-'));
});
afterAll(() => removeTemp(root));

/** A partida da dependente sai do `kick` solto (sem await) depois da junção: sob carga o git do teste passa de 1 s (o padrão do `waitFor`). */
const STARTS = { timeout: 20_000, interval: 50 };
const AT = '2026-11-25T12:00:00.000Z';
const card = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({ id, title: `Card ${id}`, status, blockedBy: [], history: [], createdAt: AT, updatedAt: AT, ...extra }) as unknown as Task;
const joined = { at: AT, sha: 'abc1234', branch: 'myco/ana-1', base: 'main' };
const checkpoint = { sha: 'abc1234', at: AT };

describe('a regra pura: pronta só satisfaz com o código juntado', () => {
  it('pronta com o código numa worktree e sem `merged` aguarda a junção; juntada, no projeto principal ou sem `codeAt` (anterior ao campo) satisfaz', () => {
    const unmerged = card('t-un', 'done', { codeAt: { where: 'worktree', branch: 'myco/ana-1' }, checkpoint });
    expect(awaitsMerge(unmerged)).toBe(true);
    expect(satisfiesDependency(unmerged)).toBe(false);

    for (const ok of [
      card('t-merged', 'done', { codeAt: { where: 'worktree', branch: 'myco/ana-1' }, merged: joined }),
      card('t-project', 'done', { codeAt: { where: 'project', branch: 'main' } }),
      card('t-legacy', 'done'),
    ]) {
      expect(awaitsMerge(ok)).toBe(false);
      expect(satisfiesDependency(ok)).toBe(true);
    }
  });

  it('a worktree por card (`codeAt.card`) entra na mesma regra: pronta sem `merged` aguarda; com `merged` satisfaz', () => {
    const codeAt = { where: 'worktree' as const, branch: 'myco-card/t-x', path: 'C:/p/.claude/worktrees/myco-card-t-x', card: true as const };
    expect(satisfiesDependency(card('t-card', 'done', { codeAt, checkpoint }))).toBe(false);
    expect(satisfiesDependency(card('t-card', 'done', { codeAt, checkpoint, merged: { ...joined, branch: 'myco-card/t-x' } }))).toBe(true);
  });

  it('pronta em worktree sem nada a juntar (t-eed87a): sem checkpoint e sem `changedFiles` satisfaz; com `changedFiles` sem checkpoint, ou com checkpoint sem `merged`, aguarda', () => {
    const codeAt = { where: 'worktree' as const, branch: 'myco/ana-1' };
    const empty = card('t-empty', 'done', { codeAt, changedFiles: [], checkpoint: null });
    expect(awaitsMerge(empty)).toBe(false);
    expect(satisfiesDependency(empty)).toBe(true);
    expect(satisfiesDependency(card('t-empty', 'done', { codeAt }))).toBe(true);
    expect(stuckState(empty)).toBeNull(); // sem "espera ser juntada": nada a juntar

    const failedCommit = card('t-failed', 'done', { codeAt, changedFiles: ['server/a.ts'] }); // o commit da entrega falhou: há código só no branch
    expect(satisfiesDependency(failedCommit)).toBe(false);
    expect(stuckState(failedCommit)).toMatchObject({ humanAction: 'decide' });
    expect(satisfiesDependency(card('t-ck', 'done', { codeAt, checkpoint }))).toBe(false);
    expect(satisfiesDependency(card('t-ck', 'done', { codeAt, checkpoint, merged: joined }))).toBe(true);
    expect(openBlockers({ blockedBy: ['t-empty', 't-failed'] }, [empty, failedCommit]).map((o) => o.id)).toEqual(['t-failed']);
  });

  it('aprovada em revisão, a fazer, cancelada: seguem sem satisfazer (a regra de antes), com ou sem worktree', () => {
    for (const status of ['review', 'doing', 'todo', 'cancelled'] as const) {
      expect(satisfiesDependency(card('t-x', status))).toBe(false);
      expect(satisfiesDependency(card('t-x', status, { codeAt: { where: 'worktree', branch: 'b' } }))).toBe(false);
    }
    expect(awaitsMerge(card('t-x', 'review', { codeAt: { where: 'worktree', branch: 'b' } }))).toBe(false); // "aguarda a junção" é só da pronta; a em revisão já segura por não estar pronta
  });

  it('`blockers` lista só a bloqueadora por juntar; a juntada, a do projeto principal e a sem `codeAt` saem da espera', () => {
    const dep = card('t-dep', 'todo', { blockedBy: ['t-un', 't-merged', 't-project', 't-legacy', 't-gone'] });
    const board = [
      dep,
      card('t-un', 'done', { codeAt: { where: 'worktree', branch: 'myco/ana-1' }, checkpoint }),
      card('t-merged', 'done', { codeAt: { where: 'worktree', branch: 'myco/ana-1' }, merged: joined }),
      card('t-project', 'done', { codeAt: { where: 'project', branch: 'main' } }),
      card('t-legacy', 'done'),
    ];
    expect(blockers(dep, board)).toEqual(['t-un']); // 't-gone' não existe mais no quadro: não bloqueia (regra de antes)
    expect(blockers(dep, board.map((t) => (t.id === 't-un' ? { ...t, merged: joined } : t)))).toEqual([]);
  });

  it('o motivo da espera diz quem espera ser juntada; aparece para o dono (`stuckDependencies`) só enquanto a junção falta', () => {
    const un = card('t-un', 'done', { codeAt: { where: 'worktree', branch: 'myco/ana-1' }, checkpoint });
    const dep = card('t-dep', 'todo', { blockedBy: ['t-un'] });
    expect(stuckState(un)).toMatchObject({ reason: expect.stringContaining('espera t-un ser juntada ao projeto'), selfHeals: false, humanAction: 'decide' });
    expect(stuckDependencies([dep, un])).toMatchObject([{ task: { id: 't-dep' }, blocker: { id: 't-un' }, reason: expect.stringContaining('espera t-un ser juntada ao projeto'), humanAction: 'decide' }]);

    const ok = { ...un, merged: joined };
    expect(stuckState(ok)).toBeNull();
    expect(stuckDependencies([dep, ok])).toEqual([]);
    expect(stuckState(card('t-plain', 'done'))).toBeNull(); // pronta comum não é parada
  });

  it('a tela usa a mesma regra: `openBlockers` mantém a pronta por juntar e solta a juntada', () => {
    const un = card('t-un', 'done', { codeAt: { where: 'worktree', branch: 'myco/ana-1' }, checkpoint });
    const dep = { blockedBy: ['t-un'] };
    expect(openBlockers(dep, [un]).map((o) => o.id)).toEqual(['t-un']);
    expect(openBlockers(dep, [{ ...un, merged: joined }])).toEqual([]);
  });
});

/** Projeto git com um commit; Ana faz o card (na worktree ou no principal), Rui revisa e Ben é quem depende dele. Só as conversas são falsas. */
async function flow(name: string, opts: { worktree: boolean }) {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');
  const sent: Array<{ staffId: string; session: string }> = [];
  const texts = new Map<string, string>();
  let n = 0;
  const profile = (id: string, name: string, worktree: boolean) => ({ id, name, autonomy: 'acceptEdits', worktree, servers: [] }) as unknown as StaffProfile;
  const people: Record<string, StaffProfile> = { 'ana-1': profile('ana-1', 'Ana', opts.worktree), 'rev-1': profile('rev-1', 'Rui', false), 'ben-1': profile('ben-1', 'Ben', false) };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId) => {
      const session = `s-${++n}`;
      sent.push({ staffId, session });
      return session;
    },
    branchFor: async (_d, p) => (p.worktree ? `myco/${p.id}` : 'main'),
    lastText: (sessionId) => texts.get(sessionId) ?? null,
    sendTo: async (_p, sessionId) => sessionId,
  });
  const wt = opts.worktree ? await ensureWorktree(dir, 'ana-1') : null;
  const where = wt?.path ?? dir;
  const get = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
  /** O card da Ana mexe em código, entrega e o Rui aprova (s-1 é a conversa dela, s-2 a do revisor). */
  const blocker = async () => {
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Tipos novos', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await svc.start('p', t.id);
    // No Windows o mtime do arquivo pode ficar até ~15 ms atrás do relógio do Node: escrito logo após o início, o card pareceria "sem código" (ver `codeTouchedSince`). O agente real leva segundos.
    await new Promise((r) => setTimeout(r, 100));
    await fs.writeFile(path.join(where, 'feito-pelo-card.txt'), 'mudança do card\n');
    await svc.onTurnDone('s-1');
    for (let i = 0; i < 400 && (await get(t.id)).review?.sessionId !== 's-2'; i++) await new Promise((r) => setTimeout(r, 25));
    texts.set('s-2', 'APROVADO\n\nok');
    await svc.onTurnDone('s-2');
    return t.id;
  };
  /** O card do Ben espera `blockerId`: entra na fila e só começa quando a bloqueadora satisfizer. */
  const dependent = async (blockerId: string) => {
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Usa os tipos', staffId: 'ben-1', blockedBy: [blockerId], start: false }))!;
    await svc.start('p', t.id);
    return t.id;
  };
  const benSessions = () => sent.filter((s) => s.staffId === 'ben-1');
  const benQueue = async () => (await svc.queueStates('p'))!.find((q) => q.staffId === 'ben-1');
  return { dir, git, svc, get, blocker, dependent, benSessions, benQueue };
}

describe('a fila: a dependente só começa com o trabalho da bloqueadora no projeto', () => {
  it('aprovada e ainda em revisão ("falta mesclar"): não começa, e o motivo está na fila do funcionário; a mescla do dono a solta e ela começa sozinha', async () => {
    const f = await flow('revisao', { worktree: true });
    const a = await f.blocker();
    const waiting = await f.get(a);
    expect(waiting).toMatchObject({ status: 'review', codeAt: { where: 'worktree' } });
    expect(waiting.history.at(-1)?.note).toBe('aprovada por Rui; falta mesclar');

    const d = await f.dependent(a);
    await f.svc.tick(new Date(), 'p');
    expect(f.benSessions()).toEqual([]);
    expect(await f.get(d)).toMatchObject({ status: 'todo', sessionId: null });
    expect((await f.benQueue())?.detail).toContain(`a fila dele espera o card ${a} "Tipos novos" (de Ana, aprovado: espera ser juntado ao projeto)`);

    expect(await f.svc.merge('p', a, true)).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1' } });
    await vi.waitFor(async () => expect(await f.get(d)).toMatchObject({ status: 'doing' }), STARTS);
    expect(f.benSessions()).toHaveLength(1);
  });

  it('pronta sem juntar (o dono a levou a "Pronto" à mão): segue esperando, com o motivo para o dono; juntar pelo card a solta', async () => {
    const f = await flow('pronta-sem-juntar', { worktree: true });
    const a = await f.blocker();
    const d = await f.dependent(a);

    const done = (await f.svc.update('p', a, { status: 'done' }, true))!;
    expect(done).toMatchObject({ status: 'done' });
    expect(done.merged).toBeUndefined();
    await f.svc.tick(new Date(), 'p');
    expect(f.benSessions()).toEqual([]);
    expect(await f.get(d)).toMatchObject({ status: 'todo', sessionId: null });

    const board = (await f.svc.list('p'))!;
    expect(blockers(board.find((t) => t.id === d)!, board)).toEqual([a]);
    expect(stuckDependencies(board)).toMatchObject([{ task: { id: d }, blocker: { id: a }, reason: expect.stringContaining(`espera ${a} ser juntada ao projeto`), humanAction: 'decide' }]);
    expect((await f.benQueue())?.detail).toContain('(de Ana, pronto: espera ser juntado ao projeto)');

    await f.svc.merge('p', a, true);
    await vi.waitFor(() => expect(f.benSessions()).toHaveLength(1), STARTS);
    expect(stuckDependencies((await f.svc.list('p'))!)).toEqual([]);
  });

  it('pronta SEM código (o dono a levou a "Pronto" sem edição), como já está gravada no quadro (t-eed87a): o tick acorda a dependente sozinho; com `changedFiles` e sem checkpoint, não', async () => {
    const f = await flow('pronta-sem-codigo', { worktree: true });
    const a = (await f.svc.create('p', { acceptance: '1. ok', title: 'Só análise', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await f.svc.start('p', a.id);
    const d = await f.dependent(a.id);
    expect(await f.get(d)).toMatchObject({ status: 'todo' });

    // O estado de antes da correção, direto no disco: pronta, `codeAt` na worktree, sem `merged`, sem checkpoint, sem `changedFiles` e a worktree já apagada.
    const file = path.join(f.dir, '.myco', 'tasks.json');
    const setBlocker = async (extra: Partial<Task>) => {
      const board = JSON.parse(await fs.readFile(file, 'utf8')) as Task[];
      await fs.writeFile(file, JSON.stringify(board.map((t) => (t.id === a.id ? { ...t, status: 'done', checkpoint: null, changedFiles: undefined, ...extra } : t))));
    };
    await setBlocker({ changedFiles: ['server/a.ts'] });
    await f.svc.tick(new Date(), 'p');
    expect(f.benSessions()).toEqual([]); // há código sem checkpoint: segue esperando a junção
    expect(await f.get(d)).toMatchObject({ status: 'todo', sessionId: null });

    await setBlocker({});
    expect(awaitsMerge(await f.get(a.id))).toBe(false);
    await f.svc.tick(new Date(), 'p');
    await vi.waitFor(async () => expect(await f.get(d)).toMatchObject({ status: 'doing' }), STARTS);
    expect(f.benSessions()).toHaveLength(1);
    expect(stuckDependencies((await f.svc.list('p'))!)).toEqual([]);
  });

  it('juntada na mão (git merge, fora do Club): o tick reconhece o commit da entrega no principal, grava `merged` e a dependente começa sozinha', async () => {
    const f = await flow('juntada-na-mao', { worktree: true });
    const a = await f.blocker();
    const d = await f.dependent(a);
    await f.svc.update('p', a, { status: 'done' }, true);
    await f.svc.tick(new Date(), 'p');
    expect(f.benSessions()).toEqual([]); // o commit da entrega ainda não está no principal: nada a reconhecer
    expect((await f.get(a)).merged).toBeUndefined();

    f.git(f.dir, 'merge', '--no-ff', '-m', 'junta o card', 'myco/ana-1');
    await f.svc.tick(new Date(), 'p');
    await vi.waitFor(async () => expect(await f.get(d)).toMatchObject({ status: 'doing' }), STARTS);
    expect(f.benSessions()).toHaveLength(1);
    const after = await f.get(a);
    expect(after).toMatchObject({ status: 'done', merged: { branch: 'myco/ana-1', base: 'main' } });
    expect(after.history.at(-1)?.note).toMatch(/^junção reconhecida: o commit da entrega já está em main \(/);
  });

  it('bloqueadora feita no projeto principal (sem worktree): pronta libera a dependente como antes, sem esperar junção', async () => {
    const f = await flow('principal', { worktree: false });
    const a = await f.blocker();
    expect(await f.get(a)).toMatchObject({ status: 'done', codeAt: { where: 'project' } });
    expect((await f.get(a)).merged).toBeUndefined(); // não há o que juntar: o código já está no principal

    await f.dependent(a);
    await vi.waitFor(async () => expect(await f.benQueue()).toMatchObject({ column: 'doing' }), STARTS);
    expect(f.benSessions()).toHaveLength(1);
  });

  it('a regra vale também ao mudar o `blockedBy` depois: a dependente criada livre e ligada à pronta por juntar passa a esperar', async () => {
    const f = await flow('liga-depois', { worktree: true });
    const a = await f.blocker();
    await f.svc.update('p', a, { status: 'done' }, true);
    const free = (await f.svc.create('p', { acceptance: '1. ok', title: 'Livre', staffId: 'ben-1', start: false }))!;
    await f.svc.update('p', free.id, { blockedBy: [a] });
    await f.svc.start('p', free.id);
    await f.svc.tick(new Date(), 'p');
    expect(f.benSessions()).toEqual([]);
    expect(await f.get(free.id)).toMatchObject({ status: 'todo', blockedBy: [a] });
  });
});
