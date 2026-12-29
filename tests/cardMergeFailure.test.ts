import { execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FlowPolicies } from '../server/flowPolicy';
import { ensureWorktree } from '../server/staff/worktree';
import { CodeError, locateCode, mergeCode, unresolvedFiles } from '../server/taskCode';
import { TaskService, readTasks } from '../server/tasks';
import type { StaffProfile } from '../shared/model';
import { tempDirs } from './support/tmp';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });
delete process.env.MYCO_CARD_WORKTREE_DEFAULT; // padrão de produção: card em worktree própria (a bateria dos outros assuntos o desliga, ver tests/support/cardOff.ts)

// t-0a2a9e: conflito real ao trazer o principal para a worktree do card tem de virar `conflict` (volta ao responsável) mesmo quando o `git merge` não chega a gravar o conflito no índice (morto pelo tempo-limite de
// 60 s com a máquina cheia: sem saída nenhuma, caso t-94bce0). Falha de git sem conflito segue sem código (nova tentativa), agora com a linha de erro do git. Git de verdade; só o `merge` do tempo-limite é simulado.
const kill = vi.hoisted(() => ({ left: 0 }));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const execFile = (file: string, args: string[], opts: { timeout?: number }, cb: (err: Error | null, out: string, errOut: string) => void) => {
    // Só o `merge` de trazer o principal (tempo-limite padrão de 60 s); o refeito sem pressa e o resto passam ao git de verdade.
    if (kill.left !== 0 && file === 'git' && args[2] === 'merge' && args.includes('--no-edit') && opts.timeout === 60_000) {
      if (kill.left > 0) kill.left--;
      const err = Object.assign(new Error(`Command failed: git ${args.join(' ')}`), { killed: true, signal: 'SIGTERM', code: null });
      queueMicrotask(() => cb(err, '', ''));
      return {} as ChildProcess;
    }
    return (real.execFile as unknown as (...a: unknown[]) => ChildProcess)(file, args, opts, cb);
  };
  return { ...real, execFile };
});

const tmp = tempDirs();
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString().trim();
const write = (dir: string, file: string, text: string) => fs.writeFile(path.join(dir, file), text);
const refused = (run: Promise<unknown>) => run.then(() => null, (e: unknown) => e as CodeError);

/** Principal com app.txt; o card de Ana na worktree entregou (commitado) e DEPOIS o principal andou: no mesmo trecho de `app.txt` (`conflict`) ou em outro arquivo. */
async function repo(conflict: boolean) {
  const dir = await tmp('myco-cardfail-');
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'core.autocrlf', 'false');
  await write(dir, '.gitignore', '.claude/\n');
  await write(dir, 'app.txt', 'l1\nl2\nl3\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'início');
  const wt = (await ensureWorktree(dir, 'ana-1')).path;
  await write(wt, 'app.txt', 'l1\ndo card\nl3\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'entrega');
  const end = git(wt, 'rev-parse', 'HEAD');
  if (conflict) await write(dir, 'app.txt', 'l1\ndo principal\nl3\n');
  else await write(dir, 'm.txt', 'do principal\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'o principal andou');
  const place = { ...(await locateCode(dir, 'ana-1', true))!, card: true };
  const merge = () => mergeCode(dir, place, 'Card', { upTo: end, skipTests: true });
  return { dir, wt, merge };
}

describe('trazer o principal para a worktree do card', () => {
  it('conflito de conteúdo: `conflict` com os arquivos e os marcadores na worktree (o caminho de sempre)', async () => {
    kill.left = 0;
    const r = await repo(true);
    const head = git(r.dir, 'rev-parse', 'HEAD');

    const err = await refused(r.merge());

    expect(err).toBeInstanceOf(CodeError);
    expect(err).toMatchObject({ code: 'conflict', files: ['app.txt'] });
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(await unresolvedFiles(r.wt)).toEqual(['app.txt']);
  });

  it('o git morre pelo tempo-limite antes de gravar o conflito: o merge-tree acusa, o merge é refeito e volta `conflict` com os arquivos e os marcadores', async () => {
    const r = await repo(true);
    const head = git(r.dir, 'rev-parse', 'HEAD');
    kill.left = 1;

    const err = await refused(r.merge());

    expect(kill.left).toBe(0); // o merge de 60 s foi o morto
    expect(err).toBeInstanceOf(CodeError);
    expect(err).toMatchObject({ code: 'conflict', files: ['app.txt'] });
    expect(err!.message).toContain('app.txt');
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(head); // o principal não foi tocado
    expect(await fs.readFile(path.join(r.wt, 'app.txt'), 'utf8')).toContain('<<<<<<<'); // o responsável resolve na worktree
    expect(await unresolvedFiles(r.wt)).toEqual(['app.txt']);
  });

  it('o git morre pelo tempo-limite SEM conflito: segue falha de git (sem código, nova tentativa), a mensagem diz o tempo-limite e a worktree fica limpa', async () => {
    const r = await repo(false);
    kill.left = -1;

    const err = await refused(r.merge());
    kill.left = 0;

    expect(err).toBeInstanceOf(CodeError);
    expect(err!.code).toBeNull();
    expect(err!.message).toContain('não deu para trazer o principal para a worktree do card');
    expect(err!.message).toContain('git passou de 60 s e foi encerrado');
    expect(err!.message).not.toContain('Command failed');
    expect(git(r.wt, 'status', '--porcelain')).toBe('');
    expect(existsSync(path.join(git(r.wt, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'))).toBe(false);
  });

  it('falha de git com mensagem própria (índice travado) sem conflito: sem código, e a mensagem traz a linha de erro do git, não só o comando', async () => {
    kill.left = 0;
    const r = await repo(false);
    await fs.writeFile(path.join(git(r.wt, 'rev-parse', '--absolute-git-dir'), 'index.lock'), '');

    const err = await refused(r.merge());

    expect(err).toBeInstanceOf(CodeError);
    expect(err!.code).toBeNull();
    expect(err!.message).toMatch(/index\.lock/);
    expect(err!.message).not.toMatch(/Command failed/);
  });

  it('sem conflito e sem falha o merge segue: o principal ganha o card (só o `merge` simulado é interceptado)', async () => {
    kill.left = 0;
    const r = await repo(false);

    await r.merge();

    expect(await fs.readFile(path.join(r.dir, 'app.txt'), 'utf8')).toBe('l1\ndo card\nl3\n');
    expect(await fs.readFile(path.join(r.dir, 'm.txt'), 'utf8')).toBe('do principal\n');
  });
});

// O mesmo, pelo serviço de tarefas (git de verdade, só as conversas são falsas): o que o responsável e o quadro veem.
describe('a junção automática do card quando o git morre ao trazer o principal', () => {
  const homeBefore = process.env.MYCO_HOME;
  beforeAll(async () => {
    process.env.MYCO_HOME = await tmp('myco-cardfail-home-'); // `npm test` entra na fila de validação pesada: uma só deste arquivo
  });
  afterAll(() => {
    if (homeBefore === undefined) delete process.env.MYCO_HOME;
    else process.env.MYCO_HOME = homeBefore;
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn: () => Promise<unknown>, ms = 90_000) => {
    for (let i = 0; i * 50 < ms; i++) {
      if (await fn()) return;
      await sleep(50);
    }
    throw new Error('a condição não chegou a tempo');
  };
  const person = (id: string, name: string) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [] }) as unknown as StaffProfile;

  async function proj(name: string) {
    const dir = await tmp(`myco-cardfail-${name}-`);
    await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
    const test = "node -e \"process.exit(0)\"";
    await write(dir, 'package.json', JSON.stringify({ name: 'x', scripts: { test } }));
    await write(dir, 'app.txt', 'l1\nl2\nl3\n');
    await write(dir, '.gitignore', '.claude/\n');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.name', 'Teste');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'core.autocrlf', 'false');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'início');
    const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'bia-1': person('bia-1', 'Bia'), 'rev-1': person('rev-1', 'Rui') };
    const adjusts: Array<{ staffId: string; text: string }> = [];
    let n = 0;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async () => `s-${++n}`,
      sendTo: async (_p, session, staffId, text) => {
        adjusts.push({ staffId, text });
        return session;
      },
      branchFor: async (_d, p) => `myco/${p.id}`,
      lastText: () => null,
      notify: async () => {},
      flow: new FlowPolicies(path.join(dir, '.myco', 'flow.json'), () => {}),
    });
    const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
    const start = async (staffId: string, title: string) => {
      const t = (await svc.create('p', { acceptance: '1. ok', title, staffId, reviewerId: 'rev-1' }))!;
      await svc.start('p', t.id);
      return get(t.id);
    };
    const deliver = async (card: Awaited<ReturnType<typeof get>>, files: Record<string, string>) => {
      await sleep(1100); // a prova de "sem código" compara o mtime com a hora do início
      for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(card.codeAt!.path!, f), text);
      await svc.onTurnDone((await get(card.id)).sessionId!);
      await until(async () => {
        const c = await get(card.id);
        return c.status === 'review' && Boolean(c.checkpoint?.sha);
      });
      return get(card.id);
    };
    const approveByOwner = async (id: string) => {
      await svc.update('p', id, { status: 'done' }, true);
      await svc.mergesSettled();
      return get(id);
    };
    const sweep = async (at: Date) => {
      (svc as unknown as { mergeSoon(p: string, now: Date): void }).mergeSoon('p', at);
      await svc.mergesSettled();
    };
    return { dir, adjusts, get, start, deliver, approveByOwner, sweep, notes: (t: Awaited<ReturnType<typeof get>>) => t.history.map((h) => h.note ?? '') };
  }

  it('conflito real + git morto pelo tempo-limite: o card volta ao responsável na hora (Fazendo), com os arquivos, sem ficar em nova tentativa', async () => {
    kill.left = 0;
    const p = await proj('conflito');
    const a = await p.start('ana-1', 'A');
    const b = await p.start('bia-1', 'B');
    const ra = await p.deliver(a, { 'app.txt': 'l1\nversão do A\nl3\n' });
    const rb = await p.deliver(b, { 'app.txt': 'l1\nversão do B\nl3\n' });
    await p.approveByOwner(ra.id);
    const head = git(p.dir, 'rev-parse', 'HEAD');
    kill.left = 1; // o merge de trazer o principal do B morre sem escrever nada

    const out = await p.approveByOwner(rb.id);

    expect(out.status).toBe('doing');
    expect(git(p.dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(p.adjusts.at(-1)).toMatchObject({ staffId: 'bia-1' });
    expect(p.adjusts.at(-1)!.text).toContain('`app.txt`');
    expect(p.notes(out).some((x) => x.includes('conflito com o principal em app.txt') && x.includes('devolvida ao responsável'))).toBe(true);
    expect(p.notes(out).some((x) => x.includes('nova tentativa'))).toBe(false);
    expect(await unresolvedFiles(rb.codeAt!.path!)).toEqual(['app.txt']);
  });

  it('git morto SEM conflito: o card fica em Revisão em nova tentativa, com a causa do git na nota, e junta quando o git volta', async () => {
    kill.left = 0;
    const p = await proj('sem-conflito');
    const a = await p.start('ana-1', 'A');
    const b = await p.start('bia-1', 'B');
    const ra = await p.deliver(a, { 'a.txt': 'do A\n' });
    const rb = await p.deliver(b, { 'b.txt': 'do B\n' });
    await p.approveByOwner(ra.id);
    kill.left = -1;

    const out = await p.approveByOwner(rb.id);

    expect(out.status).toBe('review');
    const note = p.notes(out).find((x) => x.includes('mescla automática em espera (nova tentativa em instantes)'));
    expect(note).toContain('não deu para trazer o principal para a worktree do card');
    expect(note).toContain('git passou de 60 s e foi encerrado');
    expect(note).not.toContain('Command failed');
    expect(out.autoMerge?.stopped).toBeUndefined();

    kill.left = 0;
    await p.sweep(new Date(Date.now() + 60 * 60_000));
    expect((await p.get(rb.id)).status).toBe('done');
    expect(await fs.readFile(path.join(p.dir, 'b.txt'), 'utf8')).toBe('do B\n');
  });
});