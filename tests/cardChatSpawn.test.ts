import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ToolAdapter } from '../server/adapters/types';
import { cardWorktreeFor, ensureCardWorktree } from '../server/cardWorktree';
import { buildCodexArgs } from '../server/chat/codexArgs';
import { REVIEW_DENIED, REVIEW_TERMINAL_DENIED } from '../server/staff/ficha';
import { StaffService, type StaffServiceOptions } from '../server/staff/service';
import { readProfile } from '../server/staff/store';
import type { AccountUsage, Project } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-250de1: a conversa NOVA de trabalho do card abre na worktree do card, nos DOIS motores (Claude e Codex), pelo mesmo `chatSpawn(place)`; a pasta fica gravada na sessão (reabrir, retomar e o
// reinício seguem nela); a conversa de revisão e a conversa sem card seguem onde sempre abriram.

const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-card-spawn-home-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let root: string;
let projectPath: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-card-spawn-'));
  projectPath = path.join(root, 'proj');
  await fs.mkdir(path.join(projectPath, '.myco'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', projectPath, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Teste');
  git('config', 'user.email', 't@t');
  await fs.writeFile(path.join(projectPath, 'a.txt'), 'a\n');
  await fs.writeFile(path.join(projectPath, '.gitignore'), '.claude/\n');
  git('add', '.');
  git('commit', '-qm', 'início');
});
afterAll(() => removeTemp(root, home));

const project = (): Project => ({ id: 'proj-id', path: projectPath, name: 'proj', exists: true, worktreeOf: null, hasClaudeMd: false, agentCount: 0, skillCount: 0, sessionCount: 0, lastActivityAt: null });
const adapter = { listProjects: async () => [project()] } as unknown as ToolAdapter;
const noUsage = async (): Promise<AccountUsage> => ({ tapInstalled: true, limits: [], updatedAt: null });
const service = (over: Partial<StaffServiceOptions> = {}) =>
  new StaffService(adapter, { runDir: path.join(root, 'run'), claudeConfigFile: path.join(root, 'claude.json'), mycoUrl: 'http://127.0.0.1:4848', readUsage: noUsage, codexEnabled: async () => true, ...over });
const base = { role: 'Dev', mission: 'Implementar', autonomy: 'acceptEdits', launch: false };

describe('a conversa do card abre na worktree do card (Claude e Codex)', () => {
  it.each([
    ['Claude', undefined, 'Carla'],
    ['Codex', 'codex' as const, 'Cris'],
  ])('%s: cwd = a pasta do card, gravado na sessão; reabrir segue nela; sem `place` abre onde sempre abriu', async (_motor, engine, name) => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name, ...(engine && { engine }) }, true))!.profile;
    const card = await ensureCardWorktree(projectPath, `t-spawn-${name.toLowerCase()}`);
    const place = { path: card.path, branch: card.branch };

    const spawn = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, false, undefined, place))!;
    expect(spawn.cwd).toBe(card.path);
    if (engine === 'codex') {
      expect(spawn.engine).toBe('codex');
      expect(spawn.codex).toBeTruthy();
    } else {
      expect(spawn.engine).toBeUndefined();
      expect(spawn.args).toContain(spawn.sessionId);
    }
    // A pasta fica na entrada da sessão: é o que `sessionCwd` devolve ao reabrir, retomar e reiniciar.
    const saved = (await readProfile(projectPath, p.id))!.sessions.find((s) => s.id === spawn.sessionId);
    expect(saved?.cwd).toBe(card.path);
    const reopened = (await svc.chatSpawn('proj-id', spawn.sessionId, p.id))!;
    expect(reopened.sessionId).toBe(spawn.sessionId);
    expect(reopened.cwd).toBe(card.path);

    // Sem `place` (conversa direta, sem card): a pasta do projeto, como sempre (a ficha não pede worktree própria).
    const direct = (await svc.chatSpawn('proj-id', null, p.id))!;
    expect(direct.cwd).toBe(projectPath);
    // A worktree própria da ficha não foi criada para a conversa do card.
    await expect(fs.stat(path.join(projectPath, '.claude', 'worktrees', `myco-${p.id}`))).rejects.toThrow();
  });

  it('conversa de revisão (só leitura) com `place`: não vai para a worktree do card (revisor lê pelo caminho que o pedido cita)', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Rita' }, true))!.profile;
    const place = cardWorktreeFor(projectPath, 't-spawn-rita');
    const spawn = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, true, undefined, place))!;
    expect(spawn.cwd).toBe(projectPath);
  });
});

// t-ad0859: o revisor não achava o código da entrega porque a worktree dela não era uma pasta que a conversa dele lesse. Ela entra por `--add-dir` (só leitura): a revisão segue sem as ferramentas de edição.
describe('revisão de card: a worktree da entrega entra só para ler', () => {
  const after = (args: string[], flag: string) => {
    const at = args.indexOf(flag);
    const out: string[] = [];
    for (let i = at + 1; at >= 0 && i < args.length && !args[i]!.startsWith('--'); i++) out.push(args[i]!);
    return out;
  };

  it('Claude: --add-dir leva a pasta; Edit, Write, MultiEdit e NotebookEdit seguem negados nela e em toda pasta; fica na sessão e vale ao reabrir', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Rosa' }, true))!.profile;
    const card = await ensureCardWorktree(projectPath, 't-spawn-ro');
    const spawn = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, true, undefined, { path: card.path, branch: card.branch }))!;

    expect(spawn.cwd).toBe(projectPath); // a revisão não abre na pasta do card
    expect(after(spawn.args, '--add-dir')).toContain(card.path);
    const denied = after(spawn.args, '--disallowedTools')[0]!.split(',');
    for (const tool of REVIEW_DENIED) expect(denied).toContain(tool); // sem escrita: o revisor não edita o trabalho do responsável
    const allowed = after(spawn.args, '--allowedTools').flatMap((a) => a.split(','));
    for (const tool of REVIEW_DENIED) expect(allowed).not.toContain(tool);
    const saved = (await readProfile(projectPath, p.id))!.sessions.find((s) => s.id === spawn.sessionId);
    expect(saved).toMatchObject({ readOnly: true, readDirs: [card.path] });

    // Reabrir (a conversa de revisão que o Club re-pede ou retoma) mantém a leitura e a negação de edição, sem `place`.
    const reopened = (await svc.chatSpawn('proj-id', spawn.sessionId, p.id))!;
    expect(after(reopened.args, '--add-dir')).toContain(card.path);
    for (const tool of REVIEW_DENIED) expect(after(reopened.args, '--disallowedTools')[0]!.split(',')).toContain(tool);
  });

  it('só pasta de worktree do projeto entra: caminho de fora de `.claude/worktrees` (ou a própria raiz do projeto) é ignorado', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Rafa' }, true))!.profile;
    for (const outside of [root, projectPath, path.join(projectPath, '.claude', 'worktrees', 'a', 'b'), path.join(projectPath, '.claude', 'worktrees', '..', '..', '..')]) {
      const spawn = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, true, undefined, { path: outside, branch: 'x' }))!;
      expect(after(spawn.args, '--add-dir')).not.toContain(outside);
      expect((await readProfile(projectPath, p.id))!.sessions.find((s) => s.id === spawn.sessionId)?.readDirs).toBeUndefined();
    }
  });

  it('Claude: o terminal da revisão não tem os comandos que escrevem (o `acceptEdits` os aprovaria dentro do `--add-dir`); a conversa de trabalho segue com eles', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Rui' }, true))!.profile;
    const card = await ensureCardWorktree(projectPath, 't-spawn-term');
    const review = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, true, undefined, { path: card.path, branch: card.branch }))!;
    const denied = after(review.args, '--disallowedTools')[0]!.split(',');
    for (const rule of ['PowerShell(Set-Content:*)', 'PowerShell(New-Item:*)', 'Bash(touch:*)', 'Bash(rm:*)', 'Bash(git checkout:*)']) expect(denied).toContain(rule);
    for (const rule of REVIEW_TERMINAL_DENIED) expect(denied).toContain(rule);
    // Leitura continua livre: git diff/show/log e afins não estão na lista.
    expect(denied.filter((r) => /^(Bash|PowerShell)\((git (diff|show|log|status)|Get-Content|cat|ls)/.test(r))).toEqual([]);
    const work = (await svc.chatSpawn('proj-id', null, p.id))!;
    expect(after(work.args, '--disallowedTools')[0]!.split(',')).not.toContain('PowerShell(Set-Content:*)');
  });

  it('Codex: a revisão não precisa de raiz de leitura extra: o perfil é `:read-only` (lê o disco, escreve em nada), sem negar a worktree, e a pasta fica gravada na sessão', async () => {
    const name = 'Cleo';
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name, engine: 'codex' }, true))!.profile;
    const card = await ensureCardWorktree(projectPath, `t-spawn-${name.toLowerCase()}`);
    const spawn = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, true, undefined, { path: card.path, branch: card.branch }))!;
    expect(spawn.engine).toBe('codex');
    expect(spawn.cwd).toBe(projectPath);
    expect(spawn.codex).toMatchObject({ readOnly: true, writableRoots: [] });

    const args = buildCodexArgs({ cwd: spawn.cwd, sandbox: 'read-only', network: 'off', secrets: spawn.codex!.secrets, writableRoots: spawn.codex!.writableRoots, readOnlyPaths: spawn.codex!.readOnlyPaths });
    expect(args).toContain('permissions.mycodeny.extends=":read-only"');
    const filesystem = args.find((a) => a.startsWith('permissions.mycodeny.filesystem='))!;
    expect(filesystem).not.toContain('worktrees'); // nenhuma negação (nem escrita) cobre a pasta da entrega
    expect(filesystem).not.toContain('"write"');
    expect((await readProfile(projectPath, p.id))!.sessions.find((s) => s.id === spawn.sessionId)).toMatchObject({ readOnly: true, readDirs: [card.path] });
  });

  it('conversa de trabalho (não é revisão) não ganha `readDirs`', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Rute' }, true))!.profile;
    const card = await ensureCardWorktree(projectPath, 't-spawn-rw');
    const spawn = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, false, undefined, { path: card.path, branch: card.branch }))!;
    expect((await readProfile(projectPath, p.id))!.sessions.find((s) => s.id === spawn.sessionId)?.readDirs).toBeUndefined();
  });
});
