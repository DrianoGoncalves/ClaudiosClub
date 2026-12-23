import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StaffProfile } from '../shared/model';
import { buildCodexArgs, CHROME_TOKEN_ENV, codexChromeMcpArgs, codexShellEnvArgs } from '../server/chat/codexArgs';
import { CodexProcess } from '../server/chat/codexProcess';
import { CHROME_TOKEN_SECRET, chromeTokenStatus, readChromeToken, removeChromeToken, saveChromeToken } from '../server/staff/chromeToken';
import { prepareCodexRun, type LaunchContext } from '../server/staff/launch';
import { StaffError } from '../server/staff/store';
import { secretFile } from '../server/secretVault';
import { clubBlockedOrigins } from '../server/clubAddress';
import { removeTemp } from './support/tmp';

// O token da extensão do Chrome (Playwright MCP em modo extensão): cofre, rota, args, ambiente do Codex e o aviso. O valor de teste não é de ninguém.

const TOKEN = 'SEGREDO-DE-TESTE-123';
let root: string;
let vault: { dir: string; platform: NodeJS.Platform };
let CLI: string;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-chrome-token-'));
  vault = { dir: path.join(root, 'secrets'), platform: 'linux' };
  CLI = path.join(root, 'mcp', 'cli.js');
  await fs.mkdir(path.dirname(CLI), { recursive: true });
  await fs.writeFile(CLI, '// cli de teste');
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => removeTemp(root));

const profile = () =>
  ({
    id: 'ana-1',
    projectId: 'proj-id',
    name: 'Ana',
    role: 'Pesquisa',
    mission: 'Pesquisar',
    firstTask: '',
    autonomy: 'acceptEdits',
    agents: [],
    skills: [],
    mcps: [],
    knowledge: [],
    rules: [],
    doneWhen: '',
    reportsTo: [],
    engine: 'codex',
    model: null,
    effort: null,
    canHire: false,
    playbook: null,
    worktree: false,
    servers: [],
    sshWrite: [],
    browser: true,
    portrait: null,
    sessions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }) as unknown as StaffProfile;

const launch = (projectPath: string, over: Partial<LaunchContext> = {}): LaunchContext => ({
  company: 'Co',
  projectName: 'proj',
  projectPath,
  managerNames: [],
  mycoUrl: 'http://127.0.0.2:1',
  runDir: path.join(root, 'mycohome', 'run'),
  claudeConfigFile: path.join(projectPath, 'claude.json'),
  codexBrowser: true,
  chromeMcpCli: CLI,
  chromeVault: vault,
  ...over,
});

const s = { command: 'C:/node.exe', args: ['C:/Club/cli.js', '--extension'], cwd: 'C:\\Club\\run\\s\\chrome' };

describe('cofre: salvar, apagar e ler o token', () => {
  it('sem token: configurado false; salvar com espaço no meio ou corpo ruim recusa, sem gravar', async () => {
    expect(await chromeTokenStatus(vault)).toEqual({ configured: false });
    for (const body of [{}, { token: '' }, { token: 'com espaco' }, { token: 'x'.repeat(513) }, { token: 42 }, null]) {
      await expect(saveChromeToken(body, true, vault)).rejects.toThrow(StaffError);
    }
    expect(await chromeTokenStatus(vault)).toEqual({ configured: false });
  });

  it('salvar só pelo navegador: sem fromBrowser, recusa e não grava', async () => {
    await expect(saveChromeToken({ token: TOKEN }, false, vault)).rejects.toThrow(StaffError);
    await expect(removeChromeToken(false, vault)).rejects.toThrow(StaffError);
    expect(await chromeTokenStatus(vault)).toEqual({ configured: false });
  });

  it('salvar: a resposta diz só configurado (sem o valor); a leitura do servidor devolve o valor; apagar desfaz', async () => {
    const res = await saveChromeToken({ token: `  ${TOKEN}  ` }, true, vault);
    expect(res).toEqual({ configured: true });
    expect(JSON.stringify(res)).not.toContain(TOKEN);
    expect(await chromeTokenStatus(vault)).toEqual({ configured: true });
    expect(await readChromeToken(vault)).toBe(TOKEN);
    expect(await removeChromeToken(true, vault)).toEqual({ configured: false });
    expect(await chromeTokenStatus(vault)).toEqual({ configured: false });
    expect(await readChromeToken(vault)).toBeNull();
  });

  it('cofre ilegível: a leitura devolve null, o aviso não traz o valor nem trecho dele', async () => {
    await saveChromeToken({ token: TOKEN }, true, vault);
    await fs.writeFile(secretFile(CHROME_TOKEN_SECRET, vault), 'conteudo corrompido');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await readChromeToken(vault)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    const texto = String(warn.mock.calls[0]?.[0]);
    expect(texto).toContain('o token da extensão do Chrome não abriu');
    for (const trecho of [TOKEN, TOKEN.slice(0, 8), TOKEN.slice(-8)]) expect(texto).not.toContain(trecho);
    await removeChromeToken(true, vault);
  });
});

describe('args: o token entra pelo nome, nunca pelo valor', () => {
  it('com envVars: env_vars=["PLAYWRIGHT_MCP_EXTENSION_TOKEN"] no myco-chrome e o valor em nenhum arg', () => {
    const com = { ...s, envVars: [CHROME_TOKEN_ENV] };
    const args = codexChromeMcpArgs(com);
    expect(args).toContain(`mcp_servers.myco-chrome.env_vars=["PLAYWRIGHT_MCP_EXTENSION_TOKEN"]`);
    expect(args.join(' ')).not.toContain(TOKEN);
    const todos = buildCodexArgs({ cwd: '/proj', sandbox: 'workspace', secrets: { projectPath: '/proj', home: '/home/u', mycoHome: '/home/u/.myco' }, network: 'off', platform: 'linux', chromeMcp: com });
    expect(todos.join(' ')).not.toContain(TOKEN);
    expect(todos).toContain(`shell_environment_policy.exclude=["PLAYWRIGHT_MCP_EXTENSION_TOKEN"]`);
  });

  it('sem envVars (sem token): os args são os de hoje, sem env_vars nem exclusão do shell', () => {
    expect(codexChromeMcpArgs(s).join(' ')).not.toContain('env_vars');
    expect(codexShellEnvArgs(s)).toEqual([]);
    expect(codexShellEnvArgs(null)).toEqual([]);
    const args = buildCodexArgs({ cwd: '/proj', sandbox: 'workspace', secrets: { projectPath: '/proj', home: '/home/u', mycoHome: '/home/u/.myco' }, network: 'off', platform: 'linux', chromeMcp: s });
    expect(args.some((a) => a.includes('env_vars') || a.includes('shell_environment_policy'))).toBe(false);
  });
});

describe('prepareCodexRun: o token só quando o Chrome entra', () => {
  it('token salvo e Chrome na conversa: o MCP leva o nome, a execução leva o valor; nem o MCP nem a ficha o trazem', async () => {
    await saveChromeToken({ token: TOKEN }, true, vault);
    const proj = path.join(root, 'proj-tok');
    await fs.mkdir(proj, { recursive: true });
    const run = await prepareCodexRun(profile(), launch(proj), 'sess-tok', proj);
    expect(run.chromeMcp?.envVars).toEqual([CHROME_TOKEN_ENV]);
    expect(run.chromeToken).toBe(TOKEN);
    expect(run.chromeMcp).toEqual({ command: process.execPath, args: [CLI, '--extension', '--output-dir', path.join(root, 'mycohome', 'run', 'sess-tok', 'chrome'), '--blocked-origins', clubBlockedOrigins()], cwd: path.join(root, 'mycohome', 'run', 'sess-tok', 'chrome'), envVars: [CHROME_TOKEN_ENV] });
    expect(JSON.stringify(run.chromeMcp)).not.toContain(TOKEN);
    expect(await fs.readFile(path.join(proj, '.myco', 'staff', 'ana-1.md'), 'utf8')).not.toContain(TOKEN);
    await removeChromeToken(true, vault);
  });

  it('sem token salvo: o MCP sai como hoje (sem envVars) e não há token', async () => {
    const proj = path.join(root, 'proj-sem-tok');
    await fs.mkdir(proj, { recursive: true });
    const run = await prepareCodexRun(profile(), launch(proj), 'sess-sem', proj);
    expect(run.chromeMcp).not.toBeNull();
    expect(run.chromeMcp).not.toHaveProperty('envVars');
    expect(run.chromeToken).toBeNull();
  });

  it('token salvo mas Chrome fora da conversa (config desligada): nada do token sai', async () => {
    await saveChromeToken({ token: TOKEN }, true, vault);
    const proj = path.join(root, 'proj-off-tok');
    await fs.mkdir(proj, { recursive: true });
    const run = await prepareCodexRun(profile(), launch(proj, { codexBrowser: false }), 'sess-off', proj);
    expect(run.chromeMcp).toBeNull();
    expect(run.chromeToken).toBeNull();
    await removeChromeToken(true, vault);
  });
});

describe('o processo do Codex: o token no ambiente da execução, não no shell', () => {
  const spawns = (runs: Array<{ args: string[]; env: NodeJS.ProcessEnv }>) => (_cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    runs.push({ args, env: opts.env });
    return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 99 }) as never;
  };
  const processo = (runs: Array<{ args: string[]; env: NodeJS.ProcessEnv }>, over: Record<string, unknown>) => {
    const proj = path.join(root, 'proc');
    const chat = new CodexProcess({
      sessionId: 'cp-1',
      cwd: proj,
      permissionMode: 'bypassPermissions',
      secrets: { projectPath: proj, home: root, mycoHome: path.join(root, 'mycohome') },
      env: async () => ({ error: null, version: '0.169.0', networkProxy: true, multiAgent: true, notice: null }),
      spawnImpl: spawns(runs),
      ...over,
    } as never);
    chat.start();
    chat.send('pergunta');
    return new Promise((r) => setTimeout(r, 20));
  };

  it('com o MCP que leva o nome e o token: o valor vai ao ambiente do Codex, nunca aos args', async () => {
    const runs: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    await processo(runs, { chromeMcp: { ...s, envVars: [CHROME_TOKEN_ENV] }, chromeToken: TOKEN });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.env[CHROME_TOKEN_ENV]).toBe(TOKEN);
    expect(runs[0]!.args.join(' ')).not.toContain(TOKEN);
    expect(runs[0]!.args).toContain(`shell_environment_policy.exclude=["PLAYWRIGHT_MCP_EXTENSION_TOKEN"]`);
  });

  it('sem o MCP que leva o nome: o token não vai ao ambiente, mesmo que o cofre tenha entregue', async () => {
    const runs: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    await processo(runs, { chromeMcp: s, chromeToken: TOKEN });
    expect(runs[0]!.env).not.toHaveProperty(CHROME_TOKEN_ENV);
  });

  it('um PLAYWRIGHT_MCP_EXTENSION_TOKEN herdado do processo do Club não chega ao Codex sem o token do cofre', async () => {
    const antes = process.env[CHROME_TOKEN_ENV];
    process.env[CHROME_TOKEN_ENV] = 'HERDADO-DO-PROCESSO';
    try {
      const runs: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
      await processo(runs, { chromeMcp: { ...s, envVars: [CHROME_TOKEN_ENV] }, chromeToken: null });
      expect(runs[0]!.env).not.toHaveProperty(CHROME_TOKEN_ENV);
    } finally {
      if (antes === undefined) delete process.env[CHROME_TOKEN_ENV];
      else process.env[CHROME_TOKEN_ENV] = antes;
    }
  });
});
