import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountUsage, Project, TurnCapHit } from '../shared/model';
import type { ToolAdapter } from '../server/adapters/types';
import { capText } from '../server/chat/turnCap';
import { recordSession } from '../server/sessionsRegistry';
import { StaffService, type StaffServiceOptions } from '../server/staff/service';
import { removeTemp } from './support/tmp';

// Retomada de uma sessão depois de a ficha trocar de motor: a conversa segue no motor em que abriu (o registro de sessões), não no da ficha.
// Sem isso, o `--resume` ia ao motor novo, que não acha a sessão, e a tarefa parava em Aguardar com "sem detalhe".

// A trava de consumo lê a config (`readConfig`, de MYCO_HOME): uma pasta temporária, como em tests/engineOverride.test.ts.
const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-resume-home-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

let root: string;
let projectPath: string;
let sessionsFile: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-resume-'));
  projectPath = path.join(root, 'proj');
  await fs.mkdir(projectPath, { recursive: true });
  sessionsFile = path.join(root, 'sessions.json');
});
afterAll(() => removeTemp(root, home));

const project = (): Project => ({
  id: 'proj-id',
  path: projectPath,
  name: 'proj',
  exists: true,
  worktreeOf: null,
  hasClaudeMd: false,
  agentCount: 0,
  skillCount: 0,
  sessionCount: 0,
  lastActivityAt: null,
});
const adapter = { listProjects: async () => [project()] } as unknown as ToolAdapter;
const noUsage = async (): Promise<AccountUsage> => ({ tapInstalled: true, limits: [], updatedAt: null });
const service = (over: Partial<StaffServiceOptions> = {}) =>
  new StaffService(adapter, {
    runDir: path.join(root, 'run'),
    claudeConfigFile: path.join(root, 'claude.json'),
    mycoUrl: 'http://127.0.0.1:4848',
    readUsage: noUsage,
    codexEnabled: async () => true,
    sessionsFile,
    ...over,
  });

const base = { role: 'Dev', mission: 'Implementar', autonomy: 'acceptEdits', launch: false };
const optionOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

/** Abre uma sessão no registro, como o Club faz ao lançar uma conversa nova. */
const registerSession = (engine: 'claude' | 'codex', staffId: string) => {
  const sessionId = randomUUID();
  return recordSession({ sessionId, engine, projectPath, cwd: projectPath, staffId }, sessionsFile).then(() => sessionId);
};

describe('retomada no motor em que a sessão abriu', () => {
  it('ficha trocou para Claude com a sessão do Codex: a retomada sai no Codex, não no Claude', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Resume Codex Sessao', model: 'sonnet' }, true))!.profile;
    const sid = await registerSession('codex', p.id);
    const spawn = (await svc.chatSpawn('proj-id', sid, p.id))!;
    expect(spawn.engine).toBe('codex');
    expect(spawn.args).toEqual([]);
    expect(spawn.codex?.threadId).toBeNull();
    expect(spawn.sessionId).toBe(sid);
  });

  it('ficha trocou para Codex com a sessão do Claude: a retomada sai no Claude, com --resume da sessão', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Resume Claude Sessao', engine: 'codex', model: 'gpt-6-sol' }, true))!.profile;
    const sid = await registerSession('claude', p.id);
    const spawn = (await svc.chatSpawn('proj-id', sid, p.id))!;
    expect(spawn.engine).toBeUndefined();
    expect(optionOf(spawn.args, '--resume')).toBe(sid);
    expect(spawn.args).not.toContain('--model');
    expect(spawn.args).toContain('--permission-mode');
  });

  it('mesmo motor da ficha: a retomada segue a ficha como antes (Claude com o modelo dela)', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Resume Mesmo Motor', model: 'sonnet' }, true))!.profile;
    const sid = await registerSession('claude', p.id);
    const spawn = (await svc.chatSpawn('proj-id', sid, p.id))!;
    expect(spawn.engine).toBeUndefined();
    expect(optionOf(spawn.args, '--resume')).toBe(sid);
    expect(optionOf(spawn.args, '--model')).toBe('sonnet');
  });
});

describe('registro ilegível na retomada', () => {
  // Antes: a leitura que falhava (ex.: EPERM no Windows, enquanto o Club grava) virava "sem registro" e a retomada ia no motor da ficha: `--resume` de uma sessão do Codex no Claude.
  it('registro com conteúdo inválido: a retomada segue a ficha, como antes do registro, e avisa no log', async () => {
    const broken = path.join(root, 'sessions-broken.json');
    await fs.writeFile(broken, '{ não é json');
    const logs: string[] = [];
    const svc = service({ sessionsFile: broken, log: (line: string) => logs.push(line) });
    const p = (await svc.hire('proj-id', { ...base, name: 'Resume Registro Invalido', model: 'sonnet' }, true))!.profile;
    const sid = randomUUID();
    const spawn = (await svc.chatSpawn('proj-id', sid, p.id))!;
    expect(spawn.engine).toBeUndefined();
    expect(optionOf(spawn.args, '--resume')).toBe(sid);
    expect(logs.some((l) => l.includes('conteúdo inválido'))).toBe(true);
  });

  it('registro bloqueado (aqui, um diretório no lugar do arquivo): a retomada erra e não troca de motor', async () => {
    const blocked = path.join(root, 'sessions-dir');
    await fs.mkdir(blocked, { recursive: true });
    const svc = service({ sessionsFile: blocked });
    const p = (await svc.hire('proj-id', { ...base, name: 'Resume Registro Bloqueado', model: 'sonnet' }, true))!.profile;
    await expect(svc.chatSpawn('proj-id', randomUUID(), p.id)).rejects.toThrow('registro de conversas');
  });

  it('conversa sem entrada no registro (anterior ao registro) segue a ficha, como antes', async () => {
    const svc = service();
    const p = (await svc.hire('proj-id', { ...base, name: 'Resume Sem Registro', model: 'sonnet' }, true))!.profile;
    const sid = randomUUID();
    const spawn = (await svc.chatSpawn('proj-id', sid, p.id))!;
    expect(spawn.engine).toBeUndefined();
    expect(optionOf(spawn.args, '--resume')).toBe(sid);
  });
});

describe('aviso de parada do motor', () => {
  it('cita o motor da sessão que falhou (Codex ou Claude), não o da ficha', () => {
    const codex: TurnCapHit = { kind: 'engine', why: 'error', engine: 'codex', error: 'sessão não encontrada' };
    const claude: TurnCapHit = { kind: 'engine', why: 'error', engine: 'claude', error: 'sessão não encontrada' };
    expect(capText(codex)).toContain('O Codex terminou o turno com erro');
    expect(capText(codex)).not.toContain('Claude');
    expect(capText(claude)).toContain('O Claude terminou o turno com erro');
  });
});

describe('Codex desligado com a conversa dele numa ficha que agora é do Claude', () => {
  it('a recusa fala desta conversa (abriu no Codex) e do que fazer; numa ficha do Codex segue o aviso de antes', async () => {
    const on = service();
    const off = service({ codexEnabled: async () => false });
    const claude = (await on.hire('proj-id', { ...base, name: 'Ficha Claude Codex Off', model: 'sonnet' }, true))!.profile;
    const sid = await registerSession('codex', claude.id);
    const err = await off.chatSpawn('proj-id', sid, claude.id).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'Esta conversa abriu no Codex, que está desligado nas configurações. A ficha agora usa o Claude: abra uma conversa nova (ela sai no Claude) ou ligue "Usar o Codex (GPT)".',
    );
    const codex = (await on.hire('proj-id', { ...base, name: 'Ficha Codex Codex Off', engine: 'codex', model: 'gpt-6-sol' }, true))!.profile;
    const sidCodex = await registerSession('codex', codex.id);
    const errCodex = await off.chatSpawn('proj-id', sidCodex, codex.id).catch((e: unknown) => e);
    expect((errCodex as Error).message).toBe(
      'O Codex está desligado nas configurações: ligue "Usar o Codex (GPT)" para abrir conversas de quem roda no Codex (ou troque o motor da ficha para o Claude).',
    );
  });

  it('codexBlocked: o motivo com o Codex desligado, null com ele ligado', async () => {
    expect(await service({ codexEnabled: async () => false }).codexBlocked()).toContain('desligado nas configurações');
    expect(await service().codexBlocked()).toBeNull();
  });
});
