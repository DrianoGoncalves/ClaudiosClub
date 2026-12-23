import { execFileSync } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ToolAdapter } from '../server/adapters/types';
import { ensureCardWorktree } from '../server/cardWorktree';
import { NO_OWN_WORKTREE } from '../server/deliveryRules';
import { StaffService, type StaffServiceOptions } from '../server/staff/service';
import type { AccountUsage, Project } from '../shared/model';
import { editCopy, guard } from '../scripts/hooks/main-guard-lib.mjs';
import { removeTemp } from './support/tmp';

// t-2eacfc: quem trabalha numa cópia git do projeto (worktree do card ou da ficha) não edita a pasta principal. A regra (scripts/hooks/main-guard-lib.mjs) e o hook (main-guard.mjs) rodado de verdade,
// a entrada que o prepareRun põe no settings do Claude e o que o Codex recebe (sandbox só na pasta de trabalho + o texto com o caminho certo).

const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-mainguard-home-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

const { MAIN_GUARD_MATCHER, staffSettings } = await import('../server/staff/launch');

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const HOOK = path.join(fileURLToPath(new URL('../scripts/hooks', import.meta.url)), 'main-guard.mjs');

let root: string;
let main: string;
let wt: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-mainguard-'));
  main = path.join(root, 'proj');
  await fs.mkdir(path.join(main, '.myco', 'staff'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', main, ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Teste');
  git('config', 'user.email', 't@t');
  await fs.writeFile(path.join(main, 'a.txt'), 'a\n');
  await fs.writeFile(path.join(main, '.gitignore'), '.claude/\n');
  git('add', '.');
  git('commit', '-qm', 'início');
  wt = (await ensureCardWorktree(main, 't-guard')).path;
});
afterAll(() => removeTemp(root, home));

/** Roda o hook de verdade (como o Claude Code o chama): o que ele escreveu ('' = não respondeu). */
const run = (ev: unknown, project = main, cwd = wt) => execFileSync(process.execPath, [HOOK, project, cwd], { input: JSON.stringify(ev) }).toString();
const reasonOf = (out: string) => JSON.parse(out).hookSpecificOutput.permissionDecisionReason as string;
const decisionOf = (out: string) => (out === '' ? null : (JSON.parse(out).hookSpecificOutput.permissionDecision as string));
const write = (file: string) => ({ tool_name: 'Write', cwd: wt, tool_input: { file_path: file, content: 'x' } });

describe('main-guard: o hook que barra a pasta principal (Claude)', () => {
  it.each([
    ['Write', { file_path: () => path.join(main, 'src', 'app.ts'), content: 'x' }],
    ['Edit', { file_path: () => path.join(main, 'src', 'app.ts'), old_string: 'a', new_string: 'b' }],
    ['MultiEdit', { file_path: () => path.join(main, 'src', 'app.ts'), edits: [] }],
    ['NotebookEdit', { notebook_path: () => path.join(main, 'src', 'app.ts'), new_source: 'x' }],
  ])('%s num arquivo da principal: barrado, com o caminho equivalente na worktree e o aviso de não criar worktree própria', (tool, raw) => {
    const input = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'function' ? v() : v]));
    const out = run({ tool_name: tool, cwd: wt, tool_input: input });
    expect(decisionOf(out)).toBe('deny');
    const msg = reasonOf(out);
    expect(msg).toContain(path.join(wt, 'src', 'app.ts'));
    expect(msg).toContain('`src/app.ts`');
    expect(msg).toContain('Não crie worktree própria');
    expect(msg).toContain('dúvida');
  });

  it('caminho relativo que sai da worktree para a principal também é barrado; o relativo que fica dentro dela passa', () => {
    const up = path.relative(wt, path.join(main, 'a.txt'));
    expect(up.startsWith('..')).toBe(true);
    expect(decisionOf(run(write(up)))).toBe('deny');
    expect(run(write('a.txt'))).toBe('');
  });

  it('o que segue livre: a worktree, fora do projeto, memória e ficha em .myco/staff, outra worktree, outras ferramentas (Read) e conversa sem worktree', () => {
    expect(run(write(path.join(wt, 'src', 'app.ts')))).toBe('');
    expect(run(write(path.join(root, 'fora', 'x.txt')))).toBe('');
    expect(run(write(path.join(main, '.myco', 'staff', 'ana-1a2b.memory.md')))).toBe('');
    expect(run(write(path.join(main, '.myco', 'staff', 'ana-1a2b.md')))).toBe('');
    expect(run(write(path.join(main, '.claude', 'worktrees', 'myco-outra', 'a.txt')))).toBe('');
    expect(run({ tool_name: 'Read', cwd: wt, tool_input: { file_path: path.join(main, 'a.txt') } })).toBe('');
    expect(run({ tool_name: 'Bash', cwd: wt, tool_input: { command: `echo x > ${path.join(main, 'a.txt')}` } })).toBe('');
    // Sem worktree (cwd = o projeto) não há o que barrar: o hook nem é instalado, e se fosse, não responde.
    expect(run(write(path.join(main, 'a.txt')), main, main)).toBe('');
  });

  it('entrada ilegível ou sem caminho não bloqueia (higiene de fluxo, não segurança)', () => {
    expect(execFileSync(process.execPath, [HOOK, main, wt], { input: '{não é json' }).toString()).toBe('');
    expect(run({ tool_name: 'Write', cwd: wt, tool_input: {} })).toBe('');
    expect(guard({ tool_name: 'Write', tool_input: { file_path: 3 } }, main, wt)).toBeNull();
  });

  it('editCopy separa principal, outra worktree e o que é livre (a mesma regra do aviso da entrega)', () => {
    expect(editCopy(path.join(main, 'src', 'a.ts'), wt, main)).toEqual({ kind: 'main', rel: 'src/a.ts' });
    expect(editCopy(path.join(main, '.claude', 'worktrees', 'myco-x', 'src', 'a.ts'), wt, main)).toEqual({ kind: 'other', worktree: path.join(main, '.claude', 'worktrees', 'myco-x'), rel: 'src/a.ts' });
    expect(editCopy(path.join(main, '.claude', 'worktrees', 'myco-x'), wt, main)).toBeNull();
    expect(editCopy(path.join(wt, 'a.ts'), wt, main)).toBeNull();
    expect(editCopy(path.join(main, '.myco', 'tasks.json'), wt, main)).toBeNull();
    expect(editCopy(path.join(main, 'a.ts'), main, main)).toBeNull();
  });
});

describe('o hook entra no settings da conversa que trabalha numa cópia', () => {
  it('staffSettings: com `workCopy` há o hook (matcher de edição, projeto e cópia nos argumentos); sem ele, não', () => {
    const find = (s: ReturnType<typeof staffSettings>) => s.hooks.PreToolUse.find((h) => h.matcher === MAIN_GUARD_MATCHER);
    const withCopy = find(staffSettings(undefined, undefined, { projectPath: main, workCopy: wt, hooksDir: '/h' }));
    expect(withCopy?.hooks[0]).toMatchObject({ type: 'command', args: [path.join('/h', 'main-guard.mjs'), main, wt] });
    expect(MAIN_GUARD_MATCHER.split('|').sort()).toEqual(['Edit', 'MultiEdit', 'NotebookEdit', 'Write']);
    expect(find(staffSettings(undefined, undefined, { projectPath: main, hooksDir: '/h' }))).toBeUndefined();
  });
});

const project = (): Project => ({ id: 'proj-id', path: main, name: 'proj', exists: true, worktreeOf: null, hasClaudeMd: false, agentCount: 0, skillCount: 0, sessionCount: 0, lastActivityAt: null });
const adapter = { listProjects: async () => [project()] } as unknown as ToolAdapter;
const noUsage = async (): Promise<AccountUsage> => ({ tapInstalled: true, limits: [], updatedAt: null });
const service = (over: Partial<StaffServiceOptions> = {}) =>
  new StaffService(adapter, { runDir: path.join(root, 'run'), claudeConfigFile: path.join(root, 'claude.json'), mycoUrl: 'http://127.0.0.1:4848', readUsage: noUsage, codexEnabled: async () => true, ...over });
const base = { role: 'Dev', mission: 'Implementar', autonomy: 'acceptEdits', launch: false };

describe('conversa do card, nos dois motores', () => {
  it('Claude: o settings da conversa tem o hook, e o hook gravado barra a principal com o caminho do card', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Carla' }, true))!.profile;
    const card = await ensureCardWorktree(main, 't-guard-claude');
    const spawn = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, false, undefined, { path: card.path, branch: card.branch }))!;
    const file = spawn.args[spawn.args.indexOf('--settings') + 1]!;
    const settings = JSON.parse(readFileSync(file, 'utf8')) as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; args: string[] }> }> } };
    const h = settings.hooks.PreToolUse.find((x) => x.matcher === MAIN_GUARD_MATCHER)!.hooks[0]!;
    expect(h.args.slice(1)).toEqual([main, path.resolve(card.path)]);
    // O hook é a cópia da pasta da conversa (o agente não a edita): roda como o Claude Code o chamaria.
    const out = execFileSync(h.command, [...h.args], { input: JSON.stringify({ tool_name: 'Write', cwd: card.path, tool_input: { file_path: path.join(main, 'a.txt'), content: 'x' } }) }).toString();
    expect(decisionOf(out)).toBe('deny');
    expect(reasonOf(out)).toContain(path.join(card.path, 'a.txt'));
    // Sem worktree (conversa direta no projeto), o hook não é instalado.
    const direct = (await svc.chatSpawn('proj-id', null, p.id))!;
    const directFile = direct.args[direct.args.indexOf('--settings') + 1]!;
    expect(JSON.parse(readFileSync(directFile, 'utf8')).hooks.PreToolUse.some((x: { matcher: string }) => x.matcher === MAIN_GUARD_MATCHER)).toBe(false);
  });

  it('Codex: a sandbox escreve só na pasta do card (a principal fora das pastas com escrita) e o texto da ficha diz o caminho certo e que não se cria worktree própria', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Cris', engine: 'codex' }, true))!.profile;
    const card = await ensureCardWorktree(main, 't-guard-codex');
    const spawn = (await svc.chatSpawn('proj-id', null, p.id, undefined, undefined, false, undefined, { path: card.path, branch: card.branch }))!;
    expect(spawn.engine).toBe('codex');
    expect(spawn.cwd).toBe(card.path);
    const roots = (spawn.codex?.writableRoots ?? []).map((r) => path.resolve(r).toLowerCase());
    // Nenhuma pasta com escrita contém ou é a pasta principal do projeto (só a das fichas, `.myco/staff`).
    for (const r of roots) expect(path.resolve(main).toLowerCase().startsWith(r + path.sep) || r === path.resolve(main).toLowerCase()).toBe(false);
  });

  it.each([
    ['Claude', undefined, 'Dora'],
    ['Codex', 'codex' as const, 'Duda'],
  ])('%s com worktree própria na ficha: a ficha diz o caminho equivalente e que não se cria worktree própria', async (_motor, engine, name) => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name, worktree: true, ...(engine && { engine }) }, true))!.profile;
    const spawn = (await svc.chatSpawn('proj-id', null, p.id))!;
    const own = path.join(main, '.claude', 'worktrees', `myco-${p.id}`);
    expect(spawn.cwd).toBe(own);
    const text = engine === 'codex' ? (spawn.codex?.instructions ?? '') : readFileSync(spawn.args[spawn.args.indexOf('--append-system-prompt-file') + 1]!, 'utf8');
    expect(text).toContain(NO_OWN_WORKTREE);
    expect(text).toContain(`${own}/x`);
  });
});
