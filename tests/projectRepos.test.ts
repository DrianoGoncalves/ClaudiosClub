import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { guard } from '../scripts/hooks/main-guard-lib.mjs';
import { cardWorktreeFor, CardWorktreeError, ensureCardWorktree, ensureRepoWorktree, removeCardWorktree, repoWorktreeFor } from '../server/cardWorktree';
import { MAX_REPOS, ProjectRepoError, ProjectRepos, ReposInput } from '../server/projectRepos';
import { secretDenyRules } from '../server/staff/ficha';
import { safeRepoRel } from '../server/staff/gitSafe';
import type { StaffProfile } from '../shared/model';
import { tempDirs } from './support/tmp';

// Projeto com mais de um repositório (t-b4149d): a lista que o dono declara (server/projectRepos.ts) e a worktree do repo extra dentro da worktree do card (server/cardWorktree.ts).
// Git de verdade em pasta temporária; cada teste cria worktrees e a máquina cheia passa dos 5 s.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const tmp = tempDirs();
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const EXTRA = '_refactor_app/ai-webapp';
const ORIGIN = 'https://github.com/systemsolutionsbr/ai-webapp.git';
let n = 0;

function initRepo(dir: string, files: Record<string, string>) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  return Promise.all(Object.entries(files).map(async ([f, text]) => fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true }).then(() => fs.writeFile(path.join(dir, f), text)))).then(() => {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'início');
  });
}

/** Projeto (repo legado na raiz, que ignora o clone) com o clone do app novo em `_refactor_app/ai-webapp`, com o origin do GitHub. */
async function project() {
  const base = await tmp('myco-repos-');
  const dir = path.join(base, `p${++n}`);
  await fs.mkdir(dir, { recursive: true });
  await initRepo(dir, { '.gitignore': '_refactor_app/\n.claude/\n', 'legado.txt': 'legado\n' });
  git(dir, 'remote', 'add', 'origin', 'https://github.com/acme/legado.git');
  const clone = path.join(dir, ...EXTRA.split('/'));
  await fs.mkdir(clone, { recursive: true });
  await initRepo(clone, { 'app.txt': 'app v1\n' });
  git(clone, 'remote', 'add', 'origin', ORIGIN);
  return { base, dir, clone, file: path.join(base, 'project-repos.json') };
}

const decl = (...paths: string[]) => ReposInput.parse({ repos: paths.map((p) => ({ path: p, description: `repo ${p}` })) });

describe('safeRepoRel', () => {
  it('forma canônica com "/"; recusa absoluto, "..", .git, unidade, controle, .claude e .myco', () => {
    expect(safeRepoRel('_refactor_app\\ai-webapp/')).toBe('_refactor_app/ai-webapp');
    expect(safeRepoRel('./a//b')).toBe('a/b');
    for (const bad of ['', '.', '/abs', 'C:/x', 'a/../b', '..', 'a/.git', '.GIT/x', 'a\0b', 'a\nb', '.claude/worktrees/x', '.myco/x', 'a/b.', 'a/b ', 'x'.repeat(201), 5, null]) {
      expect(safeRepoRel(bad), String(bad)).toBeNull();
    }
  });
});

describe('ReposInput', () => {
  it('estrito: sem campo a mais, até o máximo, descrição sem controle', () => {
    expect(ReposInput.safeParse({ repos: [] }).success).toBe(true);
    expect(ReposInput.safeParse({ repos: [{ path: 'a', origin: 'https://github.com/x/y' }] }).success).toBe(false);
    expect(ReposInput.safeParse({ repos: [], extra: 1 }).success).toBe(false);
    expect(ReposInput.safeParse({ repos: Array.from({ length: MAX_REPOS + 1 }, (_, i) => ({ path: `r${i}` })) }).success).toBe(false);
    expect(ReposInput.safeParse({ repos: [{ path: 'a', description: 'x\u0007' }] }).success).toBe(false);
  });
});

describe('ProjectRepos: a declaração do dono', () => {
  it('grava o clone com o id da pasta e o origin lido dele, e o guarda entre reinícios; outro projeto não vê', async () => {
    const p = await project();
    const store = new ProjectRepos(p.file);
    const out = await store.set('proj-a', p.dir, decl(EXTRA));
    expect(out).toMatchObject([{ id: 'ai-webapp', path: EXTRA, description: `repo ${EXTRA}`, origin: 'systemsolutionsbr/ai-webapp' }]);
    expect(await new ProjectRepos(p.file).list('proj-a')).toEqual(out);
    expect(await store.list('proj-b')).toEqual([]);
    expect(await store.set('proj-a', p.dir, decl())).toEqual([]);
    expect(await new ProjectRepos(p.file).list('proj-a')).toEqual([]);
  });

  it('recusa o que não é clone próprio, dentro do projeto e seguro (nada é gravado)', async () => {
    const p = await project();
    const store = new ProjectRepos(p.file);
    const refuse = async (input: ReposInput, why: RegExp) => {
      await expect(store.set('proj-a', p.dir, input)).rejects.toThrow(why);
      expect(await store.list('proj-a')).toEqual([]);
    };
    await refuse(decl('nao-existe'), /não existe/);
    await refuse(decl('../fora'), /caminho inválido/);
    await refuse(decl(p.clone), /caminho inválido/); // absoluto
    await refuse(decl('.'), /caminho inválido/);
    await fs.mkdir(path.join(p.dir, 'sub'));
    await refuse(decl('sub'), /não é a raiz de um clone/); // subpasta do repo da raiz
    await refuse(decl(EXTRA, EXTRA), /repetido/);
    await refuse(decl('_refactor_app/AI WEBAPP/..x'), /caminho inválido|não existe/);

    // worktree (o `.git` é arquivo) não vale: é o que um agente forjaria
    const wt = path.join(p.dir, 'wt');
    git(p.clone, 'worktree', 'add', '-q', '-b', 'x', wt);
    await refuse(decl('wt'), /não é a raiz de um clone/);

    // link/junção no caminho
    await fs.symlink(p.clone, path.join(p.dir, 'atalho'), 'junction');
    await refuse(decl('atalho'), /link simbólico ou junção/);
  });

  it('recusa origin que não é do github.com, com usuário na URL ou ausente, e config local que roda código', async () => {
    const p = await project();
    const store = new ProjectRepos(p.file);
    git(p.clone, 'remote', 'set-url', 'origin', 'https://gitlab.com/x/y.git');
    await expect(store.set('p', p.dir, decl(EXTRA))).rejects.toThrow(/não é um repositório do github.com/);
    git(p.clone, 'remote', 'set-url', 'origin', 'https://user:senha@github.com/x/y.git');
    await expect(store.set('p', p.dir, decl(EXTRA))).rejects.toThrow(/github.com/);
    git(p.clone, 'remote', 'remove', 'origin');
    await expect(store.set('p', p.dir, decl(EXTRA))).rejects.toThrow(/não tem o remote/);
    git(p.clone, 'remote', 'add', 'origin', ORIGIN);
    git(p.clone, 'config', 'core.fsmonitor', 'nao-existe-fsmonitor');
    await expect(store.set('p', p.dir, decl(EXTRA))).rejects.toThrow(/core\.fsmonitor/);
    git(p.clone, 'config', '--unset', 'core.fsmonitor');
    await expect(store.set('p', p.dir, decl(EXTRA))).resolves.toHaveLength(1);
    expect(ProjectRepoError.name).toBe('ProjectRepoError');
  });

  it('arquivo estragado: nenhum repo declarado (falha fechada), a cópia vai para .bad e a próxima gravação conserta', async () => {
    const p = await project();
    await fs.writeFile(p.file, '{ isto não é json');
    const logs: string[] = [];
    const store = new ProjectRepos(p.file, undefined, (l) => logs.push(l));
    expect(await store.list('proj-a')).toEqual([]);
    expect(await fs.readFile(`${p.file}.bad`, 'utf8')).toContain('isto não é json');
    expect(logs.join('\n')).toMatch(/estragado/);
    await store.set('proj-a', p.dir, decl(EXTRA));
    expect(await new ProjectRepos(p.file).list('proj-a')).toHaveLength(1);
  });

  it('entrada inválida de um projeto (id repetido, caminho com "..") deixa só aquele sem repo', async () => {
    const p = await project();
    const ok = { id: 'ai-webapp', path: EXTRA, description: '', origin: 'a/b', at: 'x' };
    await fs.writeFile(p.file, JSON.stringify({ version: 1, projects: { bom: [ok], ruim: [{ ...ok, path: '../fora' }], dobro: [ok, ok] } }));
    const store = new ProjectRepos(p.file, undefined, () => {});
    expect(await store.list('bom')).toHaveLength(1);
    expect(await store.list('ruim')).toEqual([]);
    expect(await store.list('dobro')).toEqual([]);
  });
});

describe('a lista é do dono: o agente não a edita', () => {
  it('a ficha nega Edit e Write do arquivo', () => {
    const rules = secretDenyRules({ servers: [], autonomy: 'auto' } as unknown as StaffProfile);
    expect(rules.some((r) => /^Edit\(.*project-repos\.json\*\)$/.test(r))).toBe(true);
    expect(rules.some((r) => /^Write\(.*project-repos\.json\*\)$/.test(r))).toBe(true);
  });
});

describe('main-guard: o clone da principal continua barrado, com o espelho na worktree do card', () => {
  it('editar `<principal>/_refactor_app/ai-webapp/x` é negado e aponta o mesmo caminho dentro da worktree; o espelho passa', () => {
    const main = path.join(path.sep, 'proj');
    const card = path.join(main, '.claude', 'worktrees', 'myco-card-t-aaa111');
    const ev = (file: string) => ({ tool_name: 'Write', tool_input: { file_path: file } });
    const out = guard(ev(path.join(main, '_refactor_app', 'ai-webapp', 'src', 'x.ts')), main, card) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain(path.join(card, '_refactor_app', 'ai-webapp', 'src', 'x.ts'));
    expect(guard(ev(path.join(card, '_refactor_app', 'ai-webapp', 'src', 'x.ts')), main, card)).toBeNull();
  });
});

describe('worktree do repo extra dentro da do card', () => {
  it('nasce do clone: o origin da worktree é o do repo extra, no mesmo caminho relativo e no branch do card', async () => {
    const p = await project();
    const card = await ensureCardWorktree(p.dir, 't-aaa111');
    const repo = await ensureRepoWorktree(p.dir, EXTRA, 't-aaa111');
    expect(repo.path).toBe(path.join(card.path, ...EXTRA.split('/')));
    expect(repo.branch).toBe('myco-card/t-aaa111');
    expect(repo.clone).toBe(p.clone);
    expect(git(repo.path, 'remote', 'get-url', 'origin')).toBe(ORIGIN);
    expect(git(card.path, 'remote', 'get-url', 'origin')).toBe('https://github.com/acme/legado.git');
    expect(git(repo.path, 'rev-parse', 'HEAD')).toBe(git(p.clone, 'rev-parse', 'HEAD'));
    expect(repo.base).toBe(git(p.clone, 'rev-parse', 'HEAD'));
    expect(await fs.readFile(path.join(repo.path, 'app.txt'), 'utf8')).toBe('app v1\n');
    expect(git(p.clone, 'branch', '--list', 'myco-card/t-aaa111')).toContain('myco-card/t-aaa111');
    // a worktree do repo da raiz continua limpa: o clone é ignorado e a do extra não vira mudança do card
    expect(git(card.path, 'status', '--porcelain')).toBe('');
  });

  it('idempotente (reinício e retomada reencontram a mesma) e exige a worktree do card', async () => {
    const p = await project();
    await expect(ensureRepoWorktree(p.dir, EXTRA, 't-bbb222')).rejects.toThrow(/ainda não existe/);
    await ensureCardWorktree(p.dir, 't-bbb222');
    const first = await ensureRepoWorktree(p.dir, EXTRA, 't-bbb222');
    await fs.writeFile(path.join(first.path, 'feito.txt'), 'meu trabalho\n');
    const again = await ensureRepoWorktree(p.dir, EXTRA, 't-bbb222');
    expect(again.path).toBe(first.path);
    expect(await fs.readFile(path.join(again.path, 'feito.txt'), 'utf8')).toBe('meu trabalho\n');
  });

  it('caminho inválido não vira pasta; pasta com conteúdo alheio no lugar não é apagada', async () => {
    const p = await project();
    const card = await ensureCardWorktree(p.dir, 't-ccc333');
    expect(() => repoWorktreeFor(p.dir, '../x', 't-ccc333')).toThrow(CardWorktreeError);
    expect(() => ensureRepoWorktree(p.dir, '/abs', 't-ccc333')).toThrow(CardWorktreeError);
    const stray = path.join(card.path, ...EXTRA.split('/'), 'alheio.txt');
    await fs.mkdir(path.dirname(stray), { recursive: true });
    await fs.writeFile(stray, 'do card\n');
    await expect(ensureRepoWorktree(p.dir, EXTRA, 't-ccc333')).rejects.toThrow(/já existe na worktree do card/);
    expect(await fs.readFile(stray, 'utf8')).toBe('do card\n');
  });

  it('a limpeza guarda o trabalho do extra no branch do clone antes de apagar a pasta do card; o branch fica', async () => {
    const p = await project();
    const card = await ensureCardWorktree(p.dir, 't-ddd444');
    const repo = await ensureRepoWorktree(p.dir, EXTRA, 't-ddd444');
    await fs.writeFile(path.join(repo.path, 'novo.txt'), 'não commitado\n');
    const out = await removeCardWorktree(p.dir, 't-ddd444', { repos: [EXTRA] });
    expect(out.removed).toBe(true);
    await expect(fs.stat(card.path)).rejects.toThrow();
    expect(git(p.clone, 'show', 'myco-card/t-ddd444:novo.txt')).toBe('não commitado');
    expect(git(p.clone, 'worktree', 'list', '--porcelain')).not.toContain('t-ddd444');
    expect(git(p.dir, 'branch', '--list', 'myco-card/t-ddd444')).toBe(''); // o branch do repo da raiz sai como sempre
  });

  it('sem conseguir guardar o trabalho do extra, nada é apagado e o motivo volta', async () => {
    const p = await project();
    const card = await ensureCardWorktree(p.dir, 't-eee555');
    const repo = await ensureRepoWorktree(p.dir, EXTRA, 't-eee555');
    await fs.writeFile(path.join(repo.path, 'novo.txt'), 'x\n');
    await fs.rename(path.join(p.clone, '.git'), path.join(p.clone, '.git-fora'));
    try {
      const out = await removeCardWorktree(p.dir, 't-eee555', { repos: [EXTRA] });
      expect(out.removed).toBe(false);
      expect(out.reason).toMatch(/não existe mais/);
      expect(await fs.readFile(path.join(repo.path, 'novo.txt'), 'utf8')).toBe('x\n');
    } finally {
      await fs.rename(path.join(p.clone, '.git-fora'), path.join(p.clone, '.git'));
    }
    expect((await removeCardWorktree(p.dir, 't-eee555', { repos: [EXTRA] })).removed).toBe(true);
    await expect(fs.stat(card.path)).rejects.toThrow();
  });

  it('card sem repo extra: criação e limpeza como sempre', async () => {
    const p = await project();
    const card = await ensureCardWorktree(p.dir, 't-fff666');
    expect(card.path).toBe(cardWorktreeFor(p.dir, 't-fff666').path);
    expect((await removeCardWorktree(p.dir, 't-fff666')).removed).toBe(true);
    expect(git(p.clone, 'worktree', 'list')).not.toContain('t-fff666');
  });
});
