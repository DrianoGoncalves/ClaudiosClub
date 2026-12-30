import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ChatManager } from '../server/chat/manager';
import { declareRepos, ProjectRepos } from '../server/projectRepos';
import { createGitMcp, readGitPolicy, TOOLS, updateGitPolicyAutonomy, updateGitPolicyRepos, writeGitPolicy, type GitPolicy, type PolicyRepo } from '../server/staff/gitMcp';
import { createSafeTools } from '../server/staff/gitSafe';
import { tempDirs } from './support/tmp';

// myco-git com repositório extra declarado (t-b4149d): o argumento `repo` só vale para o que o dono declarou (a política da conversa, gravada pelo Club), com o origin fixado e o `.git` do clone como
// pasta; cada repo passa pela conferência de config (LOCAL_OK). Git de verdade; o "GitHub" é um remoto local (bare) para onde o push é redirecionado.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const tmp = tempDirs();
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' }).toString().trim();
const fwd = (p: string) => p.replace(/\\/g, '/');
const ROOT_ORIGIN = 'https://github.com/acme/legado.git';
const APP_ORIGIN = 'https://github.com/acme/app.git';
const REL = 'ext/app';
const DECLARED: PolicyRepo = { id: 'app', rel: REL, origin: 'acme/app' };
const AUTO: GitPolicy = { engine: 'claude', access: 'free', autonomy: 'auto', review: false, repos: [DECLARED] };
let n = 0;

async function initRepo(dir: string, origin: string, ignore = '') {
  await fs.mkdir(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(dir, 'a.txt'), 'a\n');
  if (ignore) await fs.writeFile(path.join(dir, '.gitignore'), ignore);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'remote', 'add', 'origin', origin);
}

/** O projeto (repo legado, que ignora `ext/` e `.claude/`), o clone declarado em `ext/app` com o "GitHub" dele (um bare local), a worktree do card e a do extra dentro dela. */
async function fixture() {
  const base = await tmp('myco-mcprepos-');
  const proj = path.join(base, `p${++n}`);
  await initRepo(proj, ROOT_ORIGIN, 'ext/\n.claude/\n');
  const clone = path.join(proj, ...REL.split('/'));
  await initRepo(clone, APP_ORIGIN);
  const bare = path.join(base, `app${n}.git`);
  execFileSync('git', ['init', '--bare', '-q', bare]);
  git(clone, 'push', '-q', bare, 'HEAD:refs/heads/main');
  git(clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(clone, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const card = path.join(proj, '.claude', 'worktrees', 'myco-card-t-x');
  git(proj, 'worktree', 'add', '-q', '-b', 'myco-card/t-x', card);
  const extra = path.join(card, ...REL.split('/'));
  git(clone, 'worktree', 'add', '-q', '-b', 'feat/x', extra);
  await fs.writeFile(path.join(extra, 'feito.txt'), 'trabalho\n');
  git(extra, 'add', 'feito.txt');
  git(extra, 'commit', '-qm', 'feito');
  return { base, proj, clone, bare, card, extra };
}

async function server(f: Awaited<ReturnType<typeof fixture>>, policy: GitPolicy | null = AUTO, root = f.card) {
  const runDir = path.join(f.base, `run${++n}`);
  await fs.mkdir(path.join(runDir, 'nohooks'), { recursive: true });
  if (policy) await writeGitPolicy(runDir, policy);
  const safe = createSafeTools({ hooksDir: path.join(runDir, 'nohooks'), allowProtocols: 'file:https:ssh' });
  const calls: Array<{ cwd: string; args: string[] }> = [];
  const ghCalls: string[][] = [];
  const mcp = createGitMcp({
    projectPath: f.proj,
    root,
    runDir,
    sleep: async () => {},
    tools: {
      git: (cwd, args, opts) => {
        calls.push({ cwd, args });
        // O origin do clone cai no bare local: ls-remote e fetch (a trava de .github/) pelo insteadOf, o push pelo pushInsteadOf.
        const via = args[0] === 'push' ? 'pushInsteadOf' : args[0] === 'ls-remote' || args[0] === 'fetch' ? 'insteadOf' : null;
        return safe.git(cwd, [...(via ? ['-c', `url.${fwd(f.bare)}.${via}=${APP_ORIGIN}`] : []), ...args], opts);
      },
      gh: async (args) => {
        ghCalls.push(args);
        return 'https://github.com/acme/app/pull/9\n';
      },
    },
  });
  const call = async (name: string, args: unknown = {}) => {
    const r = await mcp.callTool(name as never, args);
    return { text: r.content[0]!.text, error: r.isError === true };
  };
  const pushes = () => calls.filter((c) => c.args[0] === 'push');
  return { call, calls, pushes, ghCalls, runDir };
}

describe('myco-git com `repo`: o repositório declarado', () => {
  it('publica no repo declarado: o HEAD da worktree do extra chega ao remoto dele, e a PR sai para o origin dele', async () => {
    const f = await fixture();
    const s = await server(f);
    const r = await s.call('git_push', { extra: 'app', branch: 'feat/x' });
    expect(r, r.text).toMatchObject({ error: false });
    expect(r.text).toMatch(/^push ok: origin\/feat\/x @ [0-9a-f]+/);
    expect(git(f.bare, 'rev-parse', 'refs/heads/feat/x')).toBe(git(f.extra, 'rev-parse', 'HEAD'));
    expect(s.pushes().map((p) => path.resolve(p.cwd))).toEqual([path.resolve(f.extra)]); // só o repo extra recebeu push
    const pr = await s.call('git_pr_criar', { extra: 'app', titulo: 'Teto de limite', branch: 'feat/x' });
    expect(pr.error, pr.text).toBe(false);
    expect(s.ghCalls[0]).toContain('-R');
    expect(s.ghCalls[0]).toContain('github.com/acme/app');
  });

  it('leitura e commit no repo extra; sem `repo` vale o repositório da pasta de trabalho, como sempre', async () => {
    const f = await fixture();
    const s = await server(f);
    expect((await s.call('git_status', { extra: 'app' })).text).toContain('## feat/x');
    expect((await s.call('git_status')).text).toContain('## myco-card/t-x');
    expect((await s.call('git_status', { extra: null })).text).toContain('## myco-card/t-x');
    await fs.writeFile(path.join(f.extra, 'outro.txt'), 'x\n');
    const c = await s.call('git_commit', { extra: 'app', mensagem: 'outro', caminhos: ['outro.txt'] });
    expect(c.error, c.text).toBe(false);
    expect(git(f.extra, 'log', '-1', '--format=%s')).toBe('outro');
    expect(git(f.card, 'log', '-1', '--format=%s')).toBe('base');
  });

  it('o clone sem worktree de card (conversa na pasta do projeto) também publica', async () => {
    const f = await fixture();
    git(f.clone, 'checkout', '-q', '-b', 'feat/y');
    const s = await server(f, AUTO, f.proj);
    const r = await s.call('git_push', { extra: 'app' });
    expect(r.text, r.text).toMatch(/^push ok: origin\/feat\/y/);
    expect(git(f.bare, 'rev-parse', 'refs/heads/feat/y')).toBe(git(f.clone, 'rev-parse', 'HEAD'));
  });

  it('repo que o dono não declarou é recusado, sem nenhum push: id desconhecido, política sem repos, tipo errado', async () => {
    const f = await fixture();
    for (const [policy, repo] of [[AUTO, 'outro'], [{ ...AUTO, repos: undefined }, 'app'], [AUTO, 5], [AUTO, ['app']], [AUTO, '../ext/app'], [AUTO, 'APP']] as const) {
      const s = await server(f, policy);
      const r = await s.call('git_push', { extra: repo, branch: 'feat/x' });
      expect(r.error, String(repo)).toBe(true);
      expect(r.text, String(repo)).toMatch(/não está declarado|precisa ser texto/);
      expect(s.pushes()).toEqual([]);
    }
    expect((await (await server(f, { ...AUTO, repos: undefined })).call('git_status', { extra: 'app' })).text).toContain('declarados: nenhum');
  });

  it('config do repo extra fora de LOCAL_OK recusa a chamada, citando a chave', async () => {
    const f = await fixture();
    git(f.clone, 'config', 'core.fsmonitor', 'nao-existe-fsmonitor');
    const s = await server(f);
    const r = await s.call('git_push', { extra: 'app', branch: 'feat/x' });
    expect(r.error).toBe(true);
    expect(r.text).toContain('core.fsmonitor');
    expect(s.pushes()).toEqual([]);
    expect(git(f.bare, 'branch', '--list', 'feat/x')).toBe('');
  });

  it('origin trocado depois da declaração (chave permitida na config) é recusado: push e PR', async () => {
    const f = await fixture();
    git(f.clone, 'remote', 'set-url', 'origin', 'https://github.com/acme/outro-repo-do-dono.git');
    const s = await server(f);
    const push = await s.call('git_push', { extra: 'app', branch: 'feat/x' });
    expect(push.error).toBe(true);
    expect(push.text).toMatch(/não é o que o dono declarou \(acme\/app\)/);
    const pr = await s.call('git_pr_criar', { extra: 'app', titulo: 'x', branch: 'feat/x' });
    expect(pr.error).toBe(true);
    expect(pr.text).toMatch(/não é o que o dono declarou/);
    expect(s.pushes()).toEqual([]);
    expect(s.ghCalls).toEqual([]);
  });

  it('`.git` forjado: worktree do extra apontando para outro repositório, ou declarado que nem tem o .git como pasta', async () => {
    const f = await fixture();
    // o agente reescreve o `.git` da worktree do extra para o repositório legado
    await fs.rm(path.join(f.extra, '.git'), { force: true });
    await fs.writeFile(path.join(f.extra, '.git'), `gitdir: ${fwd(path.join(f.proj, '.git'))}\n`);
    const s = await server(f);
    const r = await s.call('git_push', { extra: 'app', branch: 'feat/x' });
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/não é o do projeto|não é um repositório git/);
    expect(s.pushes()).toEqual([]);

    // declarado cujo "clone" é uma worktree (`.git` arquivo): sem pasta .git não há referência
    const f2 = await fixture();
    git(f2.clone, 'worktree', 'add', '-q', '-b', 'outra', path.join(f2.proj, 'ext', 'app-wt'));
    const s2 = await server(f2, { ...AUTO, repos: [{ id: 'app', rel: 'ext/app-wt', origin: 'acme/app' }] }, f2.proj);
    const r2 = await s2.call('git_status', { extra: 'app' });
    expect(r2.error).toBe(true);
    expect(r2.text).toMatch(/não tem o .git como pasta/);
  });

  it('as travas de autonomia valem no repo extra: só leitura não publica', async () => {
    const f = await fixture();
    const s = await server(f, { ...AUTO, access: 'readonly' });
    expect((await s.call('git_status', { extra: 'app' })).error).toBe(false);
    const r = await s.call('git_push', { extra: 'app', branch: 'feat/x' });
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/não é permitido agora/);
    expect(s.pushes()).toEqual([]);
  });
});

describe('o dono tira o repo com a conversa aberta (t-a8212c)', () => {
  it('declarar e tirar pela rota: a conversa já aberta (política gerada) recusa o git_push no extra sem reabrir; pôr de volta libera; outro projeto não é tocado', async () => {
    const f = await fixture();
    const s = await server(f); // política da abertura: o app declarado
    const outroRun = path.join(f.base, 'run-outro');
    await writeGitPolicy(outroRun, AUTO);
    const m = new ChatManager({ transcriptsDir: f.base, usageFile: path.join(f.base, 'usage.json'), runDir: f.base, listLive: async () => [], resolve: async () => null });
    const open = (m as unknown as { chats: Map<string, { projectId: string }> }).chats;
    open.set(path.basename(s.runDir), { projectId: 'p' });
    open.set('run-outro', { projectId: 'outro' });
    const repos = new ProjectRepos(path.join(f.base, 'project-repos.json'), createSafeTools({ hooksDir: path.join(f.base, 'nohooks') }).git, () => {}, (id, list) => m.reposChanged(id, list));
    const declare = (list: Array<{ path: string }>) => declareRepos(repos, { fromBrowser: true, projectId: 'p', dir: f.proj, body: { repos: list } });

    await declare([{ path: REL }]);
    const before = await s.call('git_push', { extra: 'app', branch: 'feat/x' });
    expect(before, before.text).toMatchObject({ error: false }); // controle: declarado, publica
    expect(s.pushes()).toHaveLength(1);

    await declare([]); // o dono tira o repo
    const after = await s.call('git_push', { extra: 'app', branch: 'feat/y' });
    expect(after.error).toBe(true);
    expect(after.text).toMatch(/não está declarado/);
    expect(s.pushes()).toHaveLength(1); // nenhum push novo
    expect(git(f.bare, 'branch', '--list', 'feat/y')).toBe('');
    expect(await readGitPolicy(s.runDir)).toEqual({ engine: 'claude', access: 'free', autonomy: 'auto', review: false });
    expect((await readGitPolicy(outroRun))!.repos).toEqual([DECLARED]); // conversa de outro projeto

    await declare([{ path: REL }]); // pôr de volta
    expect((await readGitPolicy(s.runDir))!.repos).toMatchObject([{ id: 'app', rel: REL, origin: 'acme/app' }]);
    expect((await s.call('git_push', { extra: 'app', branch: 'feat/y' })).error).toBe(false);
  });

  it('a retirada não perde a troca de autonomia que chega junto (política lida e regravada em fila)', async () => {
    const f = await fixture();
    const s = await server(f);
    await Promise.all([updateGitPolicyAutonomy(s.runDir, 'plan'), updateGitPolicyRepos(s.runDir, []), updateGitPolicyAutonomy(s.runDir, 'manual')]);
    expect(await readGitPolicy(s.runDir)).toEqual({ engine: 'claude', access: 'free', autonomy: 'manual', review: false });
    await Promise.all([updateGitPolicyRepos(s.runDir, [DECLARED]), updateGitPolicyAutonomy(s.runDir, 'auto')]);
    expect(await readGitPolicy(s.runDir)).toMatchObject({ autonomy: 'auto', repos: [DECLARED] });
    await updateGitPolicyRepos(path.join(f.base, 'sem-politica'), []); // conversa sem o MCP de git: nada, e não cria arquivo
    await expect(fs.access(path.join(f.base, 'sem-politica', 'git-policy.json'))).rejects.toThrow();
  });
});

describe('política com `repos` e esquema das ferramentas', () => {
  it('a política só guarda repo com forma válida; sem nenhum válido, volta ao formato de antes', async () => {
    const dir = await tmp('myco-pol-');
    await writeGitPolicy(dir, {
      ...AUTO,
      repos: [DECLARED, { id: 'A b', rel: 'x', origin: 'a/b' }, { id: 'fora', rel: '../fora', origin: 'a/b' }, { id: 'abs', rel: '/abs', origin: 'a/b' }, { id: 'sem', rel: 'x/y', origin: 'sem-barra' }, null as never],
    });
    expect((await readGitPolicy(dir))!.repos).toEqual([DECLARED]);
    await writeGitPolicy(dir, { ...AUTO, repos: [{ id: 'fora', rel: '../fora', origin: 'a/b' }] });
    expect(await readGitPolicy(dir)).toEqual({ engine: 'claude', access: 'free', autonomy: 'auto', review: false });
  });

  it('toda ferramenta aceita o `repo` opcional (texto)', () => {
    for (const t of TOOLS) expect((t.inputSchema.properties as Record<string, { type: string }>).extra, t.name).toMatchObject({ type: 'string' });
    for (const t of TOOLS) expect((t.inputSchema as { required?: string[] }).required ?? [], t.name).not.toContain('repo');
  });
});
