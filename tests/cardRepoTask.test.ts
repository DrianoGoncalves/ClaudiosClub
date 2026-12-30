import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cardWorktreeFor } from '../server/cardWorktree';
import { FlowPolicies } from '../server/flowPolicy';
import type { DeclaredRepo } from '../server/projectRepos';
import { TaskService, readTasks } from '../server/tasks';
import type { StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// Card com repositório extra (t-b4149d): o `repo` do card só vale entre os declarados pelo dono, a partida cria a worktree do extra dentro da do card (e a conversa é avisada), repo que deixou de estar
// declarado segura o card em Aguardar, e cancelar guarda o trabalho do extra no branch do clone. Git de verdade; só as conversas são falsas.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT;

let root: string;
const homeBefore = process.env.MYCO_HOME;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-cardrepo-'));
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
const EXTRA = '_refactor_app/ai-webapp';
const ORIGIN = 'https://github.com/systemsolutionsbr/ai-webapp.git';

async function proj(name: string, withRepos = true) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }));
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.claude/\n_refactor_app/\n');
  const init = (d: string) => {
    git(d, 'init', '-q', '-b', 'main');
    git(d, 'config', 'user.name', 'Teste');
    git(d, 'config', 'user.email', 't@t');
    git(d, 'config', 'core.autocrlf', 'false');
    git(d, 'add', '.');
    git(d, 'commit', '-qm', 'início');
  };
  init(dir);
  const clone = path.join(dir, ...EXTRA.split('/'));
  await fs.mkdir(clone, { recursive: true });
  await fs.writeFile(path.join(clone, 'novo.txt'), 'app v1\n');
  init(clone);
  git(clone, 'remote', 'add', 'origin', ORIGIN);
  const declared: DeclaredRepo[] = withRepos ? [{ id: 'ai-webapp', path: EXTRA, description: 'app novo', origin: 'systemsolutionsbr/ai-webapp', at: new Date().toISOString() }] : [];
  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'rev-1': person('rev-1', 'Rui') };
  const sent: Array<{ text: string; place?: { path: string; branch: string } }> = [];
  let n = 0;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, _staffId, text, _force, _override, _reviewOnly, place, beforeFirstMessage) => {
      const sessionId = `s-${++n}`;
      await beforeFirstMessage?.(sessionId);
      sent.push({ text, ...(place && { place }) });
      return sessionId;
    },
    sendTo: async (_p, session) => session,
    branchFor: async (_d, p) => `myco/${p.id}`,
    lastText: () => null,
    notify: async () => {},
    flow: new FlowPolicies(path.join(root, `${name}-flow.json`), () => {}),
    repos: async () => declared,
  });
  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const create = (extra: Record<string, unknown> = {}) => svc.create('p', { acceptance: '1. ok', title: 'Card', staffId: 'ana-1', reviewerId: 'rev-1', start: false, ...extra });
  return { dir, clone, svc, sent, declared, get, create };
}

describe('criar o card: `repo` só entre os declarados', () => {
  it('guarda o id do repo declarado; id desconhecido, ou projeto sem lista, é recusado', async () => {
    const p = await proj('criar');
    const t = (await p.create({ repo: 'ai-webapp' }))!;
    expect(t.repo).toBe('ai-webapp');
    expect((await p.get(t.id)).repo).toBe('ai-webapp');
    await expect(p.create({ repo: 'outro' })).rejects.toThrow(/não é um repositório declarado/);
    await expect(p.create({ repo: '../x' })).rejects.toThrow(/repo:/);
    const semLista = await proj('criar-sem', false);
    await expect(semLista.create({ repo: 'ai-webapp' })).rejects.toThrow(/não é um repositório declarado/);
    const comum = (await semLista.create())!;
    expect(comum.repo).toBeUndefined();
  });

  it('o mesmo pedido com chave de idempotência e repo diferente é outro pedido (409)', async () => {
    const p = await proj('chave');
    const a = (await p.create({ repo: 'ai-webapp', idempotencyKey: 'chave-1234' }))!;
    expect((await p.create({ repo: 'ai-webapp', idempotencyKey: 'chave-1234' }))!.id).toBe(a.id);
    await expect(p.create({ idempotencyKey: 'chave-1234' })).rejects.toThrow();
  });
});

describe('começar o card com repo extra', () => {
  it('cria a worktree do extra dentro da do card, grava onde está e conta à conversa como publicar', async () => {
    const p = await proj('partida');
    const t = (await p.create({ repo: 'ai-webapp', start: true }))!;
    await p.svc.start('p', t.id);
    await until(async () => (await p.get(t.id)).sessionId);
    const done = await p.get(t.id);
    const wt = cardWorktreeFor(p.dir, t.id);
    const extra = path.join(wt.path, ...EXTRA.split('/'));
    expect(git(extra, 'remote', 'get-url', 'origin')).toBe(ORIGIN);
    expect(done.codeAt?.repo).toEqual({ id: 'ai-webapp', rel: EXTRA, path: extra, branch: wt.branch, base: git(p.clone, 'rev-parse', 'HEAD') });
    expect(p.sent[0]!.place).toEqual({ path: wt.path, branch: wt.branch });
    expect(p.sent[0]!.text).toContain(`\`${extra}\``);
    expect(p.sent[0]!.text).toContain('extra: "ai-webapp"');
    expect(p.sent[0]!.text).toContain('sem buscar o remoto');
    expect(git(wt.path, 'status', '--porcelain')).toBe('');
  });

  it('card sem repo: nada de worktree extra e o texto de partida não fala de repositório', async () => {
    const p = await proj('sem-repo');
    const t = (await p.create({ start: true }))!;
    await p.svc.start('p', t.id);
    await until(async () => (await p.get(t.id)).sessionId);
    expect((await p.get(t.id)).codeAt?.repo).toBeUndefined();
    expect(existsSync(path.join(cardWorktreeFor(p.dir, t.id).path, ...EXTRA.split('/')))).toBe(false);
    expect(p.sent[0]!.text).not.toContain('extra: "');
  });

  it('repo que o dono tirou da lista antes da partida: o card não começa, fica em Aguardar com o motivo', async () => {
    const p = await proj('tirado');
    const t = (await p.create({ repo: 'ai-webapp' }))!;
    p.declared.length = 0;
    await p.svc.start('p', t.id);
    await until(async () => (await p.get(t.id)).status === 'waiting' && (await p.get(t.id)).waitReason);
    expect((await p.get(t.id)).waitReason).toMatch(/não está mais declarado/);
    expect(p.sent).toHaveLength(0);
  });

  it('cancelar guarda o trabalho do extra no branch do clone antes de apagar a pasta do card', async () => {
    const p = await proj('cancelar');
    const t = (await p.create({ repo: 'ai-webapp', start: true }))!;
    await p.svc.start('p', t.id);
    await until(async () => (await p.get(t.id)).sessionId);
    const wt = cardWorktreeFor(p.dir, t.id);
    await fs.writeFile(path.join(wt.path, ...EXTRA.split('/'), 'meu.txt'), 'sem commit\n');
    await p.svc.cancel('p', t.id, { by: 'user', reason: 'desistiu' });
    await until(async () => !existsSync(wt.path));
    expect(git(p.clone, 'show', `${wt.branch}:meu.txt`)).toBe('sem commit');
    expect((await p.get(t.id)).codeAt?.cleanup).toBeUndefined();
  });
});
