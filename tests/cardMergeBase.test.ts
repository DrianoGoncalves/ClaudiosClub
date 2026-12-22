import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureWorktree } from '../server/staff/worktree';
import { CodeError, locateCode, mergeCode } from '../server/taskCode';
import { tempDirs } from './support/tmp';

// t-745966: a mescla do card tolera, depois da entrega, os merges da BASE que ela mesma fez (uma tentativa que trouxe o principal e estourou o tempo dos testes, caso t-ad6e01), e continua
// recusando qualquer mudança própria do card. Git de verdade em repositórios temporários; sem `package.json`, então `skipTests` dispensa os testes (o que se prova aqui é a conferência da entrega).

const tmp = tempDirs();
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const write = (dir: string, file: string, text: string) => fs.writeFile(path.join(dir, file), text);

/** Principal com app.txt; o card de Ana na worktree com a entrega (`a.txt`) commitada; DEPOIS o principal anda (`m.txt`). `place` é o do card (`card: true`: a junção por merge do HEAD do principal). */
async function repo() {
  const dir = await tmp('myco-cardbase-');
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  await write(dir, '.gitignore', '.claude/\n');
  await write(dir, 'app.txt', 'app\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');
  const wt = (await ensureWorktree(dir, 'ana-1')).path;
  await write(wt, 'a.txt', 'do card\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'entrega');
  const end = git(wt, 'rev-parse', 'HEAD');
  await write(dir, 'm.txt', 'do principal\n');
  git(dir, 'add', 'm.txt');
  git(dir, 'commit', '-qm', 'o principal andou');
  const place = { ...(await locateCode(dir, 'ana-1', true))!, card: true };
  /** O que a própria mescla deixa quando uma tentativa traz o principal (mesma mensagem de `mergeCard`) e os testes estouram o tempo. */
  const bringBase = () => git(wt, 'merge', '--no-edit', '-m', 'Merge main em myco/ana-1', 'main');
  return { dir, wt, place, end, bringBase };
}

const refused = (run: Promise<unknown>) => run.then(() => null, (e: unknown) => e as CodeError);
const merge = (r: Awaited<ReturnType<typeof repo>>) => mergeCode(r.dir, r.place, 'Card', { upTo: r.end, skipTests: true });
const stays = (r: Awaited<ReturnType<typeof repo>>, before: string) => {
  expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(before);
};

describe('mergeCard: a worktree depois da entrega', () => {
  it('só recebeu o merge da base (o que uma tentativa anterior da própria mescla deixa): mescla, e o principal fica com o card e com o que já tinha', async () => {
    const r = await repo();
    r.bringBase();
    expect(git(r.wt, 'rev-parse', 'HEAD')).not.toBe(r.end);

    const out = await merge(r);

    expect(out).toMatchObject({ base: 'main', branch: 'myco/ana-1' });
    expect(await fs.readFile(path.join(r.dir, 'a.txt'), 'utf8')).toBe('do card\n');
    expect(await fs.readFile(path.join(r.dir, 'm.txt'), 'utf8')).toBe('do principal\n');
    expect(git(r.dir, 'rev-parse', 'HEAD^2')).toBe(git(r.wt, 'rev-parse', 'HEAD'));
  });

  it('a base entrou duas vezes (dois merges em cadeia depois da entrega): mescla', async () => {
    const r = await repo();
    r.bringBase();
    await write(r.dir, 'n.txt', 'outro do principal\n');
    git(r.dir, 'add', 'n.txt');
    git(r.dir, 'commit', '-qm', 'o principal andou de novo');
    git(r.wt, 'merge', '--no-edit', '-m', 'Merge main em myco/ana-1', 'main');

    await merge(r);

    expect(await fs.readFile(path.join(r.dir, 'n.txt'), 'utf8')).toBe('outro do principal\n');
    expect(await fs.readFile(path.join(r.dir, 'a.txt'), 'utf8')).toBe('do card\n');
  });

  it('na entrega mesmo (nada depois): segue mesclando', async () => {
    const r = await repo();
    await merge(r);
    expect(await fs.readFile(path.join(r.dir, 'a.txt'), 'utf8')).toBe('do card\n');
  });

  it('commit próprio DEPOIS do merge da base: recusa (no-delivery) e o principal não é tocado', async () => {
    const r = await repo();
    r.bringBase();
    await write(r.wt, 'c.txt', 'mexeu depois da entrega\n');
    git(r.wt, 'add', '-A');
    git(r.wt, 'commit', '-qm', 'mudança própria');
    const before = git(r.dir, 'rev-parse', 'HEAD');

    const err = await refused(merge(r));

    expect(err).toMatchObject({ code: 'no-delivery' });
    expect((err as CodeError).message).toContain('mudou depois da entrega');
    stays(r, before);
  });

  it('commit próprio ANTES do merge da base (a base não esconde a mudança): recusa', async () => {
    const r = await repo();
    await write(r.wt, 'c.txt', 'mexeu depois da entrega\n');
    git(r.wt, 'add', '-A');
    git(r.wt, 'commit', '-qm', 'mudança própria');
    r.bringBase();
    const before = git(r.dir, 'rev-parse', 'HEAD');

    expect(await refused(merge(r))).toMatchObject({ code: 'no-delivery' });
    stays(r, before);
  });

  it('merge com mudança escondida (arquivo a mais no commit do merge): não é só a base, recusa', async () => {
    const r = await repo();
    git(r.wt, 'merge', '--no-commit', '--no-ff', 'main');
    await write(r.wt, 'escondido.txt', 'veio no merge\n');
    git(r.wt, 'add', '-A');
    git(r.wt, 'commit', '-qm', 'Merge main em myco/ana-1');
    const before = git(r.dir, 'rev-parse', 'HEAD');

    expect(await refused(merge(r))).toMatchObject({ code: 'no-delivery' });
    stays(r, before);
  });

  it('merge de um branch que o principal NÃO tem (não é a base): recusa', async () => {
    const r = await repo();
    const other = (await ensureWorktree(r.dir, 'bia-1')).path;
    await write(other, 'b.txt', 'de outro\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-qm', 'de outro');
    git(r.wt, 'merge', '--no-edit', '-m', 'Merge de outro', 'myco/bia-1');
    const before = git(r.dir, 'rev-parse', 'HEAD');

    expect(await refused(merge(r))).toMatchObject({ code: 'no-delivery' });
    stays(r, before);
  });

  it('merge da base e arquivo ainda sem commit na worktree: recusa (a worktree suja continua mudando o card)', async () => {
    const r = await repo();
    r.bringBase();
    await write(r.wt, 'solto.txt', 'sem commit\n');
    const before = git(r.dir, 'rev-parse', 'HEAD');

    expect(await refused(merge(r))).toMatchObject({ code: 'no-delivery' });
    stays(r, before);
  });
});
