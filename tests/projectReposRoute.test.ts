import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { declareRepos, ProjectRepoDenied, ProjectRepoError, ProjectRepos } from '../server/projectRepos';
import { createSafeTools } from '../server/staff/gitSafe';
import { tempDirs } from './support/tmp';

// `POST /api/projects/:id/repos` (t-a8212c): só a tela do dono declara repo extra (declarar libera o push nele com as credenciais do dono). Token de funcionário ou de ferramenta: 403 e o
// project-repos.json fica como estava. A lógica da rota é `declareRepos` (server/index.ts só a chama e traduz o erro em 403/400); git de verdade num clone com origin no github.com.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const tmp = tempDirs();
const BODY = { repos: [{ path: 'ext/app', description: 'o app' }] };

async function fixture() {
  const base = await tmp('myco-reposroute-');
  const proj = path.join(base, 'proj');
  const clone = path.join(proj, 'ext', 'app');
  await fs.mkdir(clone, { recursive: true });
  execFileSync('git', ['-C', clone, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', 'https://github.com/acme/app.git']);
  const file = path.join(base, 'project-repos.json');
  const repos = new ProjectRepos(file, createSafeTools({ hooksDir: path.join(base, 'nohooks') }).git, () => {});
  const call = (fromBrowser: boolean, body: unknown = BODY, dir: string | null = proj) => declareRepos(repos, { fromBrowser, projectId: 'p', dir, body });
  const raw = () => fs.readFile(file, 'utf8').catch(() => null);
  return { repos, call, raw, file };
}

describe('declarar repo extra: só a tela', () => {
  it('sem fromBrowser (token de funcionário ou de ferramenta): 403 e o arquivo não é criado nem tocado', async () => {
    const f = await fixture();
    await expect(f.call(false)).rejects.toBeInstanceOf(ProjectRepoDenied);
    expect(await f.raw()).toBeNull(); // nada gravado
    expect(await f.repos.list('p')).toEqual([]);

    // com uma lista já declarada, uma lista vazia pedida por quem não é a tela também não apaga nada
    await f.call(true);
    const before = await f.raw();
    await expect(f.call(false, { repos: [] })).rejects.toBeInstanceOf(ProjectRepoDenied);
    await expect(f.call(false, { repos: [{ path: 'ext/app', description: 'trocada' }] })).rejects.toBeInstanceOf(ProjectRepoDenied);
    expect(await f.raw()).toBe(before);
  });

  it('o 403 vem antes da validação: corpo inválido de quem não é a tela também é 403, e de projeto inexistente', async () => {
    const f = await fixture();
    await expect(f.call(false, { lixo: 1 })).rejects.toBeInstanceOf(ProjectRepoDenied);
    await expect(f.call(false, BODY, null)).rejects.toBeInstanceOf(ProjectRepoDenied);
    expect(await f.raw()).toBeNull();
  });

  it('com fromBrowser grava a lista, com o origin lido do clone', async () => {
    const f = await fixture();
    const out = await f.call(true);
    expect(out).toMatchObject([{ id: 'app', path: 'ext/app', description: 'o app', origin: 'acme/app' }]);
    expect(JSON.parse((await f.raw())!).projects.p).toMatchObject([{ id: 'app', origin: 'acme/app' }]);
    expect(await f.repos.list('p')).toMatchObject([{ id: 'app' }]);
  });

  it('pela tela, corpo inválido e projeto inexistente são 400 (ProjectRepoError, não o 403), sem gravar', async () => {
    const f = await fixture();
    const cases = [() => f.call(true, { repos: 'x' }), () => f.call(true, BODY, null), () => f.call(true, { repos: [{ path: '../fora' }] })];
    for (const run of cases) {
      const err = await run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProjectRepoError);
      expect(err).not.toBeInstanceOf(ProjectRepoDenied);
    }
    expect(await f.raw()).toBeNull();
  });
});

describe('a rota em server/index.ts', () => {
  it('chama declareRepos, traduz ProjectRepoDenied em 403, e a lista nova chega às conversas abertas', async () => {
    const index = await fs.readFile(path.join(__dirname, '..', 'server', 'index.ts'), 'utf8');
    const route = /\/repos\$`\),\s*\n\s*async \(\{ params: \[id\], body, fromBrowser \}\) => \{\s*\n\s*try \{\s*\n\s*return \{ repos: await declareRepos\(projectRepos, \{ fromBrowser,[^\n]*\n\s*\} catch \(err\) \{\s*\n\s*throw err instanceof ProjectRepoDenied \? new Forbidden/.exec(index);
    expect(route).not.toBeNull();
    expect(index).toMatch(/new ProjectRepos\([^\n]*chats\.reposChanged\(projectId, repos\)\)/);
    const policy = await fs.readFile(path.join(__dirname, '..', 'server', 'apiPolicy.ts'), 'utf8');
    expect(policy).not.toMatch(/\/repos/); // o funcionário nem tem este POST na lista
  });
});
