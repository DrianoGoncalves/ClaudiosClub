import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TaskService } from '../server/tasks';
import type { StaffProfile, Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-ea23a2: `Task.dependencies` na listagem, derivado do quadro já lido: o que ainda segura cada card com `blockedBy` pendente (coluna e, se aprovada e não mesclada, o motivo da mescla).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-depstate-'));
});
afterAll(() => removeTemp(root));
afterEach(() => vi.restoreAllMocks());

const AT = '2026-12-02T10:00:00.000Z';
const DELIVERY = '2026-11-30T12:00:00.000Z';
const verdict = { sessionId: 'rev-s', deliveryAt: DELIVERY };

/** Projeto com o quadro já gravado e o TaskService mínimo (só leitura da listagem). */
async function project(dirName: string, tasks: Array<Partial<Task> & { id: string }>) {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const full = tasks.map((t) => ({ title: `Card ${t.id}`, description: '', status: 'todo', staffId: 'ana-1', sessionId: null, plan: null, branch: null, pr: null, createdAt: AT, updatedAt: AT, history: [], ...t }));
  await fs.writeFile(path.join(dir, '.myco', 'tasks.json'), JSON.stringify(full));
  const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as StaffProfile;
  const svc = new TaskService({
    projectPath: async (id) => (id === 'p' ? dir : null),
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
    send: async () => 'sess-novo',
    branchFor: async () => 'main',
  });
  const list = async () => (await svc.list('p'))!;
  const get = async (id: string) => (await list()).find((t) => t.id === id)!;
  return { dir, list, get };
}

/** A dependência aprovada, em "revisão", com a entrega e a mescla automática pedida. */
const approved = (id: string, autoMerge: Record<string, unknown>): Partial<Task> & { id: string } => ({
  id,
  status: 'review',
  delivery: { at: DELIVERY },
  autoMerge: { verdict, sha: 'abc1234', by: 'Rui', since: AT, ...autoMerge },
} as unknown as Partial<Task> & { id: string });

describe('Task.dependencies: o que segura o card bloqueado', () => {
  it('aprovada com a mescla em espera: devolve id, título, coluna e o motivo estruturado (why, detail, since)', async () => {
    const wait = { why: 'main-dirty', detail: 'o projeto principal tem alterações em client/src/format.ts', since: '2026-11-30T13:00:00.000Z' };
    const p = await project('espera', [approved('t-d90edd', { wait }), { id: 't-4a8fd5', blockedBy: ['t-d90edd'] }]);
    expect((await p.get('t-4a8fd5')).dependencies).toEqual([{ id: 't-d90edd', title: 'Card t-d90edd', status: 'review', merge: { state: 'waiting', ...wait } }]);
  });

  it('aprovada com a mescla parada: devolve "stopped" com o detalhe e a hora, e a parada vale mais que a espera', async () => {
    const stopped = { detail: 'sem commit de entrega', at: '2026-12-01T08:00:00.000Z' };
    const wait = { why: 'retry', detail: 'testes cortados', since: AT };
    const p = await project('parada', [approved('t-dep', { stopped, wait }), { id: 't-x', blockedBy: ['t-dep'] }]);
    expect((await p.get('t-x')).dependencies).toEqual([{ id: 't-dep', title: 'Card t-dep', status: 'review', merge: { state: 'stopped', detail: stopped.detail, since: stopped.at } }]);
  });

  it('dependência em andamento: só id, título e coluna (sem `merge`)', async () => {
    const p = await project('andamento', [{ id: 't-doing', status: 'doing' }, { id: 't-todo', status: 'todo' }, { id: 't-x', blockedBy: ['t-doing', 't-todo'] }]);
    const deps = (await p.get('t-x')).dependencies!;
    expect(deps).toEqual([
      { id: 't-doing', title: 'Card t-doing', status: 'doing' },
      { id: 't-todo', title: 'Card t-todo', status: 'todo' },
    ]);
    expect(Object.keys(deps[0]!).sort()).toEqual(['id', 'status', 'title']);
  });

  it('a mescla de uma entrega antiga (verdict de outra `delivery.at`) ou já feita (`merged`) não entra', async () => {
    const wait = { why: 'open-card', detail: 'card aberto no caminho', since: AT };
    const merged = { at: AT, sha: 'abc1234', branch: 'myco/ana-1', base: 'main' };
    const p = await project('velha', [
      { ...approved('t-old', { wait }), delivery: { at: '2026-12-01T00:00:00.000Z' } } as Partial<Task> & { id: string },
      { ...approved('t-merged', { wait }), merged } as Partial<Task> & { id: string },
      { id: 't-x', blockedBy: ['t-old', 't-merged'] },
    ]);
    expect((await p.get('t-x')).dependencies).toEqual([
      { id: 't-old', title: 'Card t-old', status: 'review' },
      { id: 't-merged', title: 'Card t-merged', status: 'review' },
    ]);
  });

  it('só as que ainda seguram: a pronta e juntada, a sem worktree e o id que não existe mais ficam de fora; sem pendência, sem o campo', async () => {
    const worktree = { where: 'worktree', branch: 'myco/ana-1' };
    const merged = { at: AT, sha: 'abc1234', branch: 'myco/ana-1', base: 'main' };
    const p = await project('so-pendentes', [
      { id: 't-done', status: 'done' },
      { id: 't-joined', status: 'done', codeAt: worktree, merged } as Partial<Task> & { id: string },
      // Com o commit da entrega (há código por juntar): sem ele, a pronta não segura ninguém (cf105bf, t-eed87a).
      { id: 't-unjoined', status: 'done', codeAt: worktree, checkpoint: { sha: 'def5678', at: AT } } as Partial<Task> & { id: string },
      { id: 't-x', blockedBy: ['t-done', 't-joined', 't-gone', 't-unjoined'] },
      { id: 't-y', blockedBy: ['t-done', 't-joined'] },
      { id: 't-z' },
    ]);
    expect((await p.get('t-x')).dependencies).toEqual([{ id: 't-unjoined', title: 'Card t-unjoined', status: 'done' }]);
    expect('dependencies' in (await p.get('t-y'))).toBe(false);
    expect('dependencies' in (await p.get('t-z'))).toBe(false);
  });

  it('card encerrado não leva o campo, e o campo derivado não vai para o arquivo', async () => {
    const p = await project('encerrado', [{ id: 't-dep', status: 'doing' }, { id: 't-x', status: 'cancelled', blockedBy: ['t-dep'] }]);
    expect('dependencies' in (await p.get('t-x'))).toBe(false);
    const stored = JSON.parse(await fs.readFile(path.join(p.dir, '.myco', 'tasks.json'), 'utf8')) as Array<Record<string, unknown>>;
    expect(stored.some((t) => 'dependencies' in t)).toBe(false);
  });

  it('sem leitura extra do quadro por card: ler o quadro com 1 ou com 40 cards bloqueados custa as mesmas leituras de arquivo', async () => {
    const board = (n: number) => [{ id: 't-dep', status: 'doing' } as Partial<Task> & { id: string }, ...Array.from({ length: n }, (_, i) => ({ id: `t-b${i}`, blockedBy: ['t-dep'] }))];
    const reads = async (dirName: string, n: number) => {
      const p = await project(dirName, board(n));
      const spy = vi.spyOn(fs, 'readFile');
      const out = await p.list();
      const count = spy.mock.calls.filter(([f]) => path.resolve(String(f)).startsWith(path.join(p.dir, '.myco'))).length;
      spy.mockRestore();
      expect(out.filter((t) => t.dependencies?.length === 1)).toHaveLength(n);
      return count;
    };
    const one = await reads('leituras-1', 1);
    const many = await reads('leituras-40', 40);
    expect(one).toBeGreaterThan(0);
    expect(many).toBe(one);
  });
});
