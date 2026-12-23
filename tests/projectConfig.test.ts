import { promises as fs } from 'node:fs';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Project } from '../shared/model';
import type { ToolAdapter } from '../server/adapters/types';
import { ProjectConfigConflict } from '../server/staff/projectConfig';
import { savePersonMemory } from '../server/staff/personalMemory';
import { readConnections } from '../server/staff/servers';
import { ftpSecretId } from '../server/staff/ftp';
import { StaffBusyError, StaffError, StaffService } from '../server/staff/service';
import { createProfile, listProjectStaff, memoryDir, memoryFile, profileFile, saveProfile, StaffInputSchema } from '../server/staff/store';
import { removeTemp } from './support/tmp';

// A Global de cofre fica em MYCO_HOME (as memórias pessoais em people/): aponta para uma pasta temporária antes de os módulos carregarem.
const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-config-home-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

// Cofre em memória: a chave da memória pessoal e as senhas de FTP não dependem do Windows (DPAPI) nem do disco.
const vaultMem = vi.hoisted(() => new Map<string, string>());
vi.mock('../server/secretVault', async (importOriginal) => {
  const real = await importOriginal<typeof import('../server/secretVault')>();
  return {
    ...real,
    getSecret: async (id: string) => vaultMem.get(id) ?? null,
    setSecret: async (id: string, value: string) => {
      vaultMem.set(id, value);
      return { warning: undefined };
    },
    hasSecret: async (id: string) => vaultMem.has(id),
    deleteSecret: async (id: string) => vaultMem.delete(id),
  };
});

const MARCA = 'marca-interna-9x7';
const ANEXO = 'anexo-marca-4k2';
const SENHA = 'senha-ftp-marca-7q1';
// Padrão de chave de API (o detector de segredos pega): só para o teste de recusa.
const KEY = 'sk-ant-api03-q8Zr2LpX9vBn4TkW7mYc5sHd1FgJ'; //teste

let root: string;
let origin: string;
let dest: string;
let GLOBAL: string;
let anaId: string;

const project = (over: Partial<Project>): Project => ({
  id: 'x',
  path: '',
  name: 'x',
  exists: true,
  worktreeOf: null,
  hasClaudeMd: false,
  agentCount: 0,
  skillCount: 0,
  sessionCount: 0,
  lastActivityAt: null,
  ...over,
});

const adapter = () =>
  ({
    listProjects: async (): Promise<Project[]> => [project({ id: 'orig', path: origin, name: 'Loja' }), project({ id: 'dest', path: dest, name: 'Blog' })],
    getUserScope: async () => ({ agents: [], skills: [{ name: 'revisar-a11y', dirPath: path.join(GLOBAL, 'revisar-a11y') }] }),
    getProjectInventory: async () => ({ agents: [], skills: [] }),
  }) as unknown as ToolAdapter;

const service = (working = false) =>
  new StaffService(adapter(), {
    runDir: path.join(root, 'run'),
    claudeConfigFile: path.join(root, '.claude.json'),
    mycoUrl: 'x',
    globalSkillsDir: GLOBAL,
    isWorking: () => working,
  });

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

/** Todos os arquivos de uma pasta e o texto de cada um (para provar que nada mudou). */
async function snap(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string): Promise<void> => {
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [] as Dirent[]);
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(p);
      else out[p] = await fs.readFile(path.join(dir, p), 'utf8').catch(() => '<binário>');
    }
  };
  await walk('');
  return out;
}

const exportBody = async () => JSON.parse(JSON.stringify(await service().exportProject('orig', true))) as Record<string, any>;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-config-'));
  origin = path.join(root, 'origem');
  dest = path.join(root, 'destino');
  GLOBAL = path.join(root, 'global');
  await fs.mkdir(origin, { recursive: true });
  await fs.mkdir(dest, { recursive: true });

  // Skill Global: não sai do export e não é gravada no import.
  await write(path.join(GLOBAL, 'revisar-a11y', 'SKILL.md'), '---\nname: revisar-a11y\ndescription: Revisar acessibilidade\n---\n');

  // Origem: skill e agent do projeto, guia, quadro, conexões (com chave e senha) e o que fica fora (tarefas, anexos).
  await write(path.join(origin, '.claude', 'skills', 'revisar-local', 'SKILL.md'), '---\nname: revisar-local\ndescription: Local\n---\n1. Ler\n');
  await write(path.join(origin, '.claude', 'agents', 'explorador.md'), '# explorador\nBusca arquivos.\n');
  await write(path.join(origin, '.myco', 'guide.json'), JSON.stringify({ sha: 'abcdef1234567', at: '2026-12-01T00:00:00Z' }));
  await write(path.join(origin, '.myco', 'board.json'), JSON.stringify({ autoReview: false, reviewerId: null, autoCommit: true }));
  await write(path.join(origin, '.myco', 'tasks.json'), JSON.stringify({ tarefas: [{ titulo: MARCA }] }));
  await write(path.join(origin, '.myco', 'attachments', 'a.txt'), ANEXO);
  await write(
    path.join(origin, '.vps', 'config.json'),
    JSON.stringify({ default: 'srv-a', connections: { 'srv-a': { host: 'h.example.com', port: 22, user: 'deploy', identityFile: 'C:/Users/x/.ssh/id_ed25519', remoteRoot: '/var/www' } } }),
  );
  await write(path.join(origin, '.vps', 'ftp.json'), JSON.stringify({ connections: { 'ftp-x': { protocol: 'ftps', host: 'ftp.example.com', port: 21, user: 'ana', remoteRoot: '/public_html' } } }));
  vaultMem.set(ftpSecretId(origin, 'ftp-x'), SENHA);

  const ana = await createProfile(
    origin,
    'orig',
    StaffInputSchema.parse({
      name: 'Ana Souza',
      role: 'Revisora',
      mission: 'Revisar mudanças',
      rules: ['Não altere arquivos'],
      autonomy: 'plan',
      agents: ['explorador'],
      skills: ['global:revisar-a11y', 'project:revisar-local'],
      model: 'opus',
      effort: 'high',
    }),
    new Date('2026-10-02T00:00:00Z'),
  );
  anaId = ana.id;
  await saveProfile(origin, { ...ana, personId: 'pessoa-1', servers: ['srv-marca-9x7'], sessions: [{ id: '11111111-2222-4333-8444-555555555555', startedAt: '2026-10-01T00:00:00.000Z', cwd: `/x/${MARCA}` }] });
  await write(memoryFile(origin, anaId), '# Memória de Ana\n\nNota da Ana: prefere revisão em lote.\n');
  await write(path.join(memoryDir(origin, anaId), 'detalhe.md'), 'Detalhe da Ana.\n');
  await savePersonMemory('pessoa-1', { text: 'Prefere respostas curtas.\n' }, true);

  // Destino: a mesma ficha (mesmo id) com servidor local e nome antigo, para a importação sobrescrever.
  const antiga = await createProfile(dest, 'dest', StaffInputSchema.parse({ name: 'Ana antiga', role: 'Dev', mission: 'Missão antiga', servers: [] }), new Date('2026-09-01T00:00:00Z'));
  await saveProfile(dest, { ...antiga, id: anaId, name: 'Ana antiga', projectId: 'dest', servers: ['srv-local'] });
  await fs.rm(profileFile(dest, antiga.id), { force: true });
  await fs.rm(path.join(dest, '.myco', 'staff', `${antiga.id}.md`), { force: true });
});

afterAll(() => removeTemp(root, home));

describe('exportar a configuração do projeto', () => {
  it('R1: recusa o export sem fromBrowser (token de funcionário), sem ler nada', async () => {
    await expect(service().exportProject('orig', false)).rejects.toBeInstanceOf(StaffError);
  });

  it('leva a equipe, memórias, skills e agents do projeto, guia, quadro e conexões; nada de tarefas, anexos, cofre ou chave', async () => {
    const file = (await service().exportProject('orig', true))!;
    const json = JSON.stringify(file);
    // Controle positivo: o que deve sair, sai (senão a ausência abaixo não prova nada).
    expect(file.staff.map((s) => s.name)).toEqual(['Ana Souza']);
    expect(file.projectSkills.map((s) => s.name)).toEqual(['revisar-local']);
    expect(file.agents.map((a) => a.name)).toEqual(['explorador']);
    expect(file.guide?.sha).toBe('abcdef1234567');
    expect(file.board).toMatchObject({ autoCommit: true });
    expect(file.connections.ssh.map((c) => c.name)).toEqual(['srv-a']);
    expect(file.connections.ftp.map((c) => c.name)).toEqual(['ftp-x']);
    expect(file.personalMemories).toEqual([{ personId: 'pessoa-1', text: 'Prefere respostas curtas.\n' }]);
    expect(file.staff[0]!.memory?.text).toContain('Nota da Ana');
    expect(file.staff[0]!.memory?.dir.map((f) => f.path)).toEqual(['detalhe.md']);
    // Fora do arquivo: tarefas, anexos, skill Global, senha, caminho da chave e o id da ficha de origem.
    for (const bad of [MARCA, ANEXO, SENHA, 'identityFile', 'id_ed25519', 'name: revisar-a11y', '11111111-2222-4333-8444-555555555555', 'srv-marca-9x7']) {
      expect(json).not.toContain(bad);
    }
    expect(Object.keys(file.connections.ssh[0]!).sort()).toEqual(['host', 'name', 'port', 'remoteRoot', 'user']);
    expect(Object.keys(file.connections.ftp[0]!).sort()).toEqual(['host', 'name', 'port', 'protocol', 'remoteRoot', 'user']);
  });
});

describe('prévia e importação', () => {
  it('a prévia não grava nada e marca a memória pessoal como global', async () => {
    const file = await exportBody();
    const before = await snap(dest);
    const preview = await service().previewProjectImport('dest', file, true);
    expect(await snap(dest)).toEqual(before);
    expect(preview!.blocked).toBe(false);
    const ana = preview!.items.find((i) => i.kind === 'ficha')!;
    expect(ana).toMatchObject({ action: 'sobrescreve', key: anaId });
    expect(ana.flags.some((f) => f.startsWith('mantém 1 servidor'))).toBe(true);
    const mem = preview!.items.find((i) => i.kind === 'memoria-pessoal')!;
    expect(mem).toMatchObject({ action: 'sobrescreve', global: true });
    expect(mem.flags[0]).toMatch(/global: vale em todos os projetos/);
  });

  it('importa: sobrescreve o mesmo id, guarda a cópia antes e a restauração devolve o original', async () => {
    const file = await exportBody();
    const prev = await service().previewProjectImport('dest', file, true);
    const oldJson = await fs.readFile(profileFile(dest, anaId));
    const globalBefore = await snap(GLOBAL);
    const res = await service().importProject('dest', { file, planHash: prev!.planHash }, true);

    expect((await listProjectStaff(dest, 'dest')).find((p) => p.id === anaId)).toMatchObject({ name: 'Ana Souza', servers: ['srv-local'] });
    expect(await fs.readFile(path.join(dest, '.claude', 'skills', 'revisar-local', 'SKILL.md'), 'utf8')).toContain('name: revisar-local');
    expect(await fs.readFile(path.join(dest, '.claude', 'agents', 'explorador.md'), 'utf8')).toContain('Busca arquivos');
    expect(JSON.parse(await fs.readFile(path.join(dest, '.myco', 'board.json'), 'utf8'))).toMatchObject({ autoCommit: true });
    expect(await snap(GLOBAL)).toEqual(globalBefore);

    // Cópia de segurança: o que existia, com o manifesto para restaurar à mão.
    expect(res!.backup).toMatch(/^\.myco\/config-backups\//);
    const manifest = JSON.parse(await fs.readFile(path.join(dest, res!.backup, 'manifest.json'), 'utf8'));
    const entry = manifest.arquivos.find((a: { caminho: string }) => a.caminho === `.myco/staff/${anaId}.json`);
    expect(entry.copia).toBeTruthy();
    expect(await fs.readFile(path.join(dest, res!.backup, entry.copia))).toEqual(oldJson);

    // Restaurar pela rota: importar o backup.json devolve o nome antigo.
    const backup = JSON.parse(await fs.readFile(path.join(dest, res!.backup, 'backup.json'), 'utf8'));
    expect(backup.staff.map((s: { id: string }) => s.id)).toEqual([anaId]);
    const restorePreview = await service().previewProjectImport('dest', backup, true);
    await service().importProject('dest', { file: backup, planHash: restorePreview!.planHash }, true);
    expect((await listProjectStaff(dest, 'dest')).find((p) => p.id === anaId)!.name).toBe('Ana antiga');
  });

  it('conexão importada sai sem chave nem senha, marcada para recadastrar', async () => {
    const file = await exportBody();
    const prev = await service().previewProjectImport('dest', file, true);
    expect(prev!.recadastrar).toEqual(expect.arrayContaining(['srv-a (chave SSH)', 'ftp-x (senha FTP)']));
    await service().importProject('dest', { file, planHash: prev!.planHash }, true);

    const ssh = (await readConnections(dest)).find((c) => c.name === 'srv-a')!;
    expect(ssh).toMatchObject({ complete: false, keyFound: false });
    expect(ssh.identityFile).toBeFalsy();
    expect(await fs.readFile(path.join(dest, '.vps', 'config.json'), 'utf8')).not.toContain('identityFile');
    const ftp = (await service().listConnections('dest'))!.find((c) => c.name === 'ftp-x')!;
    expect(ftp).toMatchObject({ hasPassword: false });
    expect(vaultMem.has(ftpSecretId(dest, 'ftp-x'))).toBe(false);
  });

  it('409 se o projeto mudou depois da prévia: nada é gravado', async () => {
    const file = await exportBody();
    const prev = await service().previewProjectImport('dest', file, true);
    await write(path.join(dest, '.myco', 'guide.json'), JSON.stringify({ sha: '1234567', at: '2026-12-02T00:00:00Z' }));
    const before = await snap(dest);
    await expect(service().importProject('dest', { file, planHash: prev!.planHash }, true)).rejects.toBeInstanceOf(ProjectConfigConflict);
    expect(await snap(dest)).toEqual(before);
  });

  it('ficha que seria sobrescrita e está trabalhando: 409, nada gravado', async () => {
    const file = await exportBody();
    const prev = await service().previewProjectImport('dest', file, true);
    const before = await snap(dest);
    await expect(service(true).importProject('dest', { file, planHash: prev!.planHash }, true)).rejects.toBeInstanceOf(StaffBusyError);
    expect(await snap(dest)).toEqual(before);
  });

  it('guarda só as 10 cópias mais novas', async () => {
    const dir = path.join(dest, '.myco', 'config-backups');
    for (let i = 1; i <= 12; i++) await fs.mkdir(path.join(dir, `2000-01-${String(i).padStart(2, '0')}T00-00-00-000Z`), { recursive: true });
    const file = await exportBody();
    const prev = await service().previewProjectImport('dest', file, true);
    await service().importProject('dest', { file, planHash: prev!.planHash }, true);
    const names = await fs.readdir(dir);
    expect(names).toHaveLength(10);
    expect(names).not.toContain('2000-01-01T00-00-00-000Z');
  });
});

describe('entradas maliciosas: recusadas, nada gravado', () => {
  type Mutate = (f: Record<string, any>) => void;
  const cases: Array<[string, Mutate, RegExp]> = [
    ['caminho com .. numa skill', (f) => f.projectSkills[0].files.push({ path: '../../pwned.md', content: 'x' }), /caminho recusado/],
    ['caminho absoluto numa skill', (f) => f.projectSkills[0].files.push({ path: '/etc/passwd', content: 'x' }), /caminho recusado/],
    ['caminho com drive numa skill', (f) => f.projectSkills[0].files.push({ path: 'C:\\pwned.txt', content: 'x' }), /caminho recusado/],
    ['id de ficha com barra', (f) => (f.staff[0].id = '../../evil'), /id inválido/],
    ['id de ficha com 41 caracteres', (f) => (f.staff[0].id = 'a'.repeat(41)), /máximo 40/],
    ['nome de agent com barra', (f) => (f.agents[0].name = '../x'), /nome de agent inválido/],
    ['id de pessoa inválido', (f) => f.personalMemories.push({ personId: '../x', text: 'oi\n' }), /id de pessoa inválido/],
    ['segredo num agent', (f) => (f.agents[0].content += `\n${KEY}\n`), /no texto/],
  ];
  for (const [name, mutate, motivo] of cases) {
    it(`recusa ${name}`, async () => {
      const f = await exportBody();
      mutate(f);
      const before = await snap(dest);
      const prev = await service().previewProjectImport('dest', f, true);
      expect(prev!.blocked).toBe(true);
      expect(prev!.items.some((i) => i.action === 'recusado' && motivo.test(i.motivo ?? ''))).toBe(true);
      await expect(service().importProject('dest', { file: f, planHash: prev!.planHash }, true)).rejects.toBeInstanceOf(StaffError);
      expect(await snap(dest)).toEqual(before);
    });
  }

  it('recusa arquivo acima de 4 MB e versão desconhecida, sem gravar', async () => {
    const before = await snap(dest);
    const grande = await exportBody();
    grande.lixo = 'x'.repeat(4 * 1024 * 1024);
    await expect(service().previewProjectImport('dest', grande, true)).rejects.toThrow(/grande demais/);
    const versao = await exportBody();
    versao.version = 2;
    await expect(service().previewProjectImport('dest', versao, true)).rejects.toThrow(/versão do arquivo não suportada/);
    const formato = await exportBody();
    formato.format = 'outro';
    await expect(service().previewProjectImport('dest', formato, true)).rejects.toThrow(/não é um arquivo de projeto/);
    expect(await snap(dest)).toEqual(before);
  });
});
