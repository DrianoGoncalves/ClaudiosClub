import { execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ensureWorktree } from '../server/staff/worktree';
import { CodeError, locateCode, mergeCode, readCode } from '../server/taskCode';
import { tempDirs } from './support/tmp';

// t-9bcd2c: o principal sujo só trava a mescla nos arquivos que ELA altera (modificado, no índice ou novo sem rastreio), nunca pela contagem de sujos. Git de verdade em repositórios temporários; a única
// coisa falsa é o `git` que falha de propósito (fail closed). Sem `package.json`: não há testes a rodar, e `skipTests` os dispensa (o gate vem antes deles).

const fail = vi.hoisted(() => ({ when: null as ((args: string[]) => boolean) | null }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return {
    ...actual,
    // Com `fail.when`, o `git` cujos argumentos ele aceita falha como um git quebrado; o resto segue de verdade.
    execFile: ((file: string, args: string[], ...rest: unknown[]) => {
      const cb = rest.at(-1) as (err: Error | null, out: string, errText: string) => void;
      if (fail.when && file === 'git' && fail.when(args)) {
        queueMicrotask(() => cb(new Error('git quebrou'), '', 'fatal: git quebrou de propósito'));
        return {} as ChildProcess;
      }
      return (actual.execFile as (...a: unknown[]) => ChildProcess)(file, args, ...rest);
    }) as typeof actual.execFile,
  };
});

const tmp = tempDirs();
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const write = (dir: string, file: string, text: string) => fs.writeFile(path.join(dir, file), text);
/** O `git status --porcelain` como vem (sem `trim`: o espaço do começo de " M" é o código). */
const status = (dir: string) => execFileSync('git', ['-C', dir, 'status', '--porcelain', '--', '.', ':(exclude).myco'], { stdio: 'pipe' }).toString();

/** Principal com app.txt, b.txt e old.txt; a worktree da Ana com `files` (escritos) commitados e `rename` (old.txt → new.txt). Devolve o commit da entrega. */
async function repo(files: Record<string, string>, opts: { rename?: boolean } = {}) {
  const dir = await tmp('myco-mergegate-');
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  await write(dir, '.gitignore', '.claude/\n');
  for (const f of ['app.txt', 'b.txt', 'old.txt']) await write(dir, f, `${f}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');
  const wt = (await ensureWorktree(dir, 'ana-1')).path;
  for (const [f, text] of Object.entries(files)) await write(wt, f, text);
  if (opts.rename) git(wt, 'mv', 'old.txt', 'new.txt');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'entrega');
  const place = (await locateCode(dir, 'ana-1', true))!;
  return { dir, wt, place, sha: git(wt, 'rev-parse', 'HEAD') };
}

const refused = (run: Promise<unknown>) => run.then(() => null, (e: unknown) => e as CodeError);

describe('mergeCode: o gate é a colisão com os arquivos da mescla', () => {
  it('sujo em arquivo que a mescla não toca (modificado, novo sem rastreio): mescla e os sujos ficam como estavam', async () => {
    const r = await repo({ 'a.txt': 'do A\n' });
    await write(r.dir, 'app.txt', 'o dono mexeu\n');
    await write(r.dir, 'novo.txt', 'do dono\n');
    const before = git(r.dir, 'rev-parse', 'HEAD');

    const out = await mergeCode(r.dir, r.place, 'Tarefa A', { upTo: r.sha, skipTests: true });

    expect(out).toMatchObject({ base: 'main', branch: 'myco/ana-1' });
    expect(git(r.dir, 'rev-parse', 'HEAD')).not.toBe(before);
    expect(git(r.dir, 'rev-list', '--merges', '--count', 'HEAD')).toBe('1');
    expect(await fs.readFile(path.join(r.dir, 'a.txt'), 'utf8')).toBe('do A\n');
    // O que era do dono continua exatamente sujo, e fora do commit da mescla.
    expect(status(r.dir).split(/\r?\n/).filter(Boolean).sort()).toEqual([' M app.txt', '?? novo.txt']);
    expect(await fs.readFile(path.join(r.dir, 'app.txt'), 'utf8')).toBe('o dono mexeu\n');
    expect(git(r.dir, 'show', '--name-only', '--format=', 'HEAD')).not.toMatch(/app\.txt|novo\.txt/);
  });

  it('sujo no índice, mesmo fora dos arquivos dela: o git recusa a mescla, e a recusa vira espera (main-dirty) com o arquivo, sem deixar mescla pela metade', async () => {
    const r = await repo({ 'a.txt': 'do A\n' });
    await write(r.dir, 'app.txt', 'no índice\n');
    git(r.dir, 'add', 'app.txt');
    const before = git(r.dir, 'rev-parse', 'HEAD');

    const err = await refused(mergeCode(r.dir, r.place, 'Tarefa A', { upTo: r.sha, skipTests: true }));

    expect(err).toBeInstanceOf(CodeError);
    expect(err).toMatchObject({ code: 'main-dirty', files: ['app.txt'] });
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(before);
    expect(existsSync(path.join(r.dir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(existsSync(path.join(r.dir, 'a.txt'))).toBe(false);
    // O dono guarda o índice: a mesma mescla passa.
    git(r.dir, 'restore', '--staged', 'app.txt');
    await mergeCode(r.dir, r.place, 'Tarefa A', { upTo: r.sha, skipTests: true });
    expect(await fs.readFile(path.join(r.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });

  it('sujo em arquivo da mescla: recusa listando SÓ os que colidem (novo sem rastreio, modificado, no índice), com o principal intocado', async () => {
    const r = await repo({ 'a.txt': 'do A\n', 'b.txt': 'b do A\n', 'c.txt': 'do A\n' });
    await write(r.dir, 'a.txt', 'do dono\n'); // sem rastreio no principal, e a mescla o cria
    await write(r.dir, 'b.txt', 'b do dono\n'); // modificado
    await write(r.dir, 'c.txt', 'c do dono\n');
    git(r.dir, 'add', 'c.txt'); // no índice
    await write(r.dir, 'fora.txt', 'não é da mescla\n');
    await write(r.dir, 'app.txt', 'não é da mescla\n');
    const before = git(r.dir, 'rev-parse', 'HEAD');
    const dirty = status(r.dir);

    const err = await refused(mergeCode(r.dir, r.place, 'Tarefa A', { upTo: r.sha, skipTests: true }));

    expect(err).toBeInstanceOf(CodeError);
    expect(err).toMatchObject({ code: 'main-dirty' });
    expect((err as CodeError).files.slice().sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
    expect((err as CodeError).message).toContain('a.txt, b.txt, c.txt');
    expect((err as CodeError).message).not.toMatch(/fora\.txt|app\.txt/);
    expect((err as CodeError).message).not.toMatch(/arquivos alterados sem commit/); // a contagem de antes saiu
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(before);
    expect(status(r.dir)).toBe(dirty);
    expect(await fs.readFile(path.join(r.dir, 'a.txt'), 'utf8')).toBe('do dono\n');
  });

  it('a mescla renomeia: o nome velho que o dono tem sujo também colide (sem a detecção de renomeação, só o nome novo apareceria)', async () => {
    const r = await repo({ 'x.txt': 'x\n' }, { rename: true });
    await write(r.dir, 'old.txt', 'o dono mexeu no nome velho\n');

    const err = await refused(mergeCode(r.dir, r.place, 'Tarefa A', { upTo: r.sha, skipTests: true }));

    expect(err).toMatchObject({ code: 'main-dirty', files: ['old.txt'] });
    expect(existsSync(path.join(r.dir, 'new.txt'))).toBe(false);
  });

  it('mescla em andamento do dono no principal: espera (main-dirty) e NÃO a desfaz', async () => {
    const r = await repo({ 'a.txt': 'do A\n' });
    // O dono mescla outro branch (um arquivo que a mescla do card não toca) à mão e ainda não concluiu.
    git(r.dir, 'checkout', '-q', '-b', 'do-dono');
    await write(r.dir, 'x.txt', 'x\n');
    git(r.dir, 'add', 'x.txt');
    git(r.dir, 'commit', '-qm', 'x');
    git(r.dir, 'checkout', '-q', 'main');
    git(r.dir, 'merge', '--no-ff', '--no-commit', 'do-dono');
    const head = git(r.dir, 'rev-parse', 'MERGE_HEAD');

    const err = await refused(mergeCode(r.dir, r.place, 'Tarefa A', { upTo: r.sha, skipTests: true }));

    expect(err).toMatchObject({ code: 'main-dirty', files: [] });
    expect((err as CodeError).message).toMatch(/mescla em andamento/);
    expect(git(r.dir, 'rev-parse', 'MERGE_HEAD')).toBe(head); // a do dono segue lá
    git(r.dir, 'merge', '--abort');
  });

  it('a pasta de trabalho inteira (sem commit de entrega): o que ainda não foi commitado na worktree também entra no gate', async () => {
    const r = await repo({ 'a.txt': 'do A\n' });
    await write(r.wt, 'u.txt', 'ainda sem commit\n');
    await write(r.dir, 'u.txt', 'do dono\n');

    const err = await refused(mergeCode(r.dir, r.place, 'Pasta', { wholeBranch: true, skipTests: true }));

    expect(err).toMatchObject({ code: 'main-dirty', files: ['u.txt'] });
    expect(existsSync(path.join(r.dir, 'a.txt'))).toBe(false);
    // O dono limpa o dele: a pasta inteira entra, com o que não estava commitado.
    await fs.rm(path.join(r.dir, 'u.txt'));
    await mergeCode(r.dir, r.place, 'Pasta', { wholeBranch: true, skipTests: true });
    expect(await fs.readFile(path.join(r.dir, 'u.txt'), 'utf8')).toBe('ainda sem commit\n');
  });
});

describe('mergeCode: não dá para calcular os arquivos da mescla → recusa (fail closed)', () => {
  it.each([
    ['status', (a: string[]) => a.includes('status'), /não deu para conferir o que o principal tem sem commit/],
    ['diff --name-only', (a: string[]) => a.includes('--name-only'), /não deu para calcular os arquivos da mescla/],
    ['merge-base da mescla', (a: string[]) => a.includes('merge-base') && !a.includes('--is-ancestor'), /não deu para achar a base da mescla/],
  ])('o git falha em %s: recusa com o motivo e não mescla nada', async (_what, when, message) => {
    const r = await repo({ 'a.txt': 'do A\n' });
    const before = git(r.dir, 'rev-parse', 'HEAD');
    fail.when = when;
    let err: CodeError | null;
    try {
      err = await refused(mergeCode(r.dir, r.place, 'Tarefa A', { upTo: r.sha, skipTests: true }));
    } finally {
      fail.when = null;
    }
    expect(err).toBeInstanceOf(CodeError);
    expect(err!.message).toMatch(message);
    expect(err!.code).toBeNull(); // passageiro: a retentativa refaz, e não é "principal sujo"
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(before);
    expect(existsSync(path.join(r.dir, 'a.txt'))).toBe(false);
    expect(existsSync(path.join(r.dir, '.git', 'MERGE_HEAD'))).toBe(false);
    // Sem a falha, a mesma mescla entra.
    await mergeCode(r.dir, r.place, 'Tarefa A', { upTo: r.sha, skipTests: true });
    expect(await fs.readFile(path.join(r.dir, 'a.txt'), 'utf8')).toBe('do A\n');
  });
});

describe('readCode (o que a tela mostra): a mesma regra', () => {
  it('com sujo fora dos arquivos da mescla pode mesclar; com sujo nos arquivos dela diz quais, e sem poder conferir não promete', async () => {
    const r = await repo({ 'a.txt': 'do A\n' });
    await write(r.dir, 'app.txt', 'do dono\n');
    expect(await readCode(r.dir, r.place, r.sha)).toMatchObject({ canMerge: true, whyNot: null });

    await write(r.dir, 'a.txt', 'do dono\n');
    const blocked = await readCode(r.dir, r.place, r.sha);
    expect(blocked.canMerge).toBe(false);
    expect(blocked.whyNot).toMatch(/arquivo que a mescla altera: a\.txt\./);

    fail.when = (a) => a.includes('status');
    try {
      const unknown = await readCode(r.dir, r.place, r.sha);
      expect(unknown.canMerge).toBe(false);
      expect(unknown.whyNot).toMatch(/não deu para conferir/);
    } finally {
      fail.when = null;
    }
  });
});
