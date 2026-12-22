import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempSync } from './support/tmp';

// O hook de execução local (scripts/hooks/local-exec-guard.mjs) e a regra dele (local-exec-lib.mjs): a política lida do arquivo a cada chamada.
// Casamento por posição de comando: `git commit -m "docker"` passa; `wsl docker ps` e o Docker Desktop por Start-Process são negados.

const HOOK = path.join(__dirname, '../scripts/hooks/local-exec-guard.mjs');
const REMOTE = path.join(__dirname, '../scripts/hooks/remote-guard.mjs');
const PROJECT = 'proj-learnote';

let base: string | null = null;
function tmp(): string {
  base ??= fs.mkdtempSync(path.join(os.tmpdir(), 'myco-local-exec-'));
  return base;
}
afterEach(() => {
  if (base) removeTempSync(base);
  base = null;
});

/** Escreve a política do arquivo (`projects` com a entrada do projeto). */
function policyFile(entry: unknown, projectId = PROJECT): string {
  const file = path.join(tmp(), 'local-exec-policies.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, projects: { [projectId]: entry } }));
  return file;
}

/** Roda um hook com o evento; devolve a resposta (JSON) ou null quando não respondeu (passa). */
function run(hook: string, args: string[], event: unknown): { permissionDecision: string; reason: string } | null {
  const raw = typeof event === 'string' ? event : JSON.stringify(event);
  const stdout = execFileSync(process.execPath, [hook, ...args], { input: raw, encoding: 'utf8' });
  if (!stdout) return null;
  const hso = (JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
  return { permissionDecision: hso.permissionDecision, reason: hso.permissionDecisionReason };
}

const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });
const ps = (command: string) => ({ tool_name: 'PowerShell', tool_input: { command } });
const local = (file: string, event: unknown) => run(HOOK, [file, PROJECT], event);

describe('execução local: política ligada (lista padrão)', () => {
  const file = () => policyFile({ enabled: true });

  it.each([
    'docker run -it app',
    'docker compose up -d',
    'docker-compose up',
    'podman ps',
    'nerdctl run x',
    'wsl docker ps',
    'wsl -d Ubuntu docker ps',
    'sudo docker ps',
    'npx docker-compose up',
    'cmd /c docker ps',
    'echo ok; docker ps',
    'echo ok && docker ps',
    'Get-Date | docker ps',
    '$(docker ps)',
    'C:\\Tools\\docker.exe ps',
  ])('nega no Bash: %s', (command) => {
    const res = local(file(), bash(command));
    expect(res?.permissionDecision).toBe('deny');
    expect(res?.reason).toContain('staging remoto');
    expect(res?.reason).toContain('mcp__myco-ssh__ssh_*');
  });

  it.each([
    '& docker ps',
    'docker compose up -d',
  ])('nega no PowerShell: %s', (command) => {
    expect(local(file(), ps(command))?.permissionDecision).toBe('deny');
  });

  it('nega o Docker Desktop iniciado pelo Start-Process (nome com espaço)', () => {
    const cmd = 'Start-Process "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe"';
    expect(local(file(), ps(cmd))?.permissionDecision).toBe('deny');
  });

  it('nega o Docker Desktop pelo caminho direto e pelo start do cmd', () => {
    expect(local(file(), ps('"C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe"'))?.permissionDecision).toBe('deny');
    expect(local(file(), bash('start "" "Docker Desktop.exe"'))?.permissionDecision).toBe('deny');
  });

  it.each([
    'git commit -m "docker"',
    'grep docker Dockerfile',
    'grep -r docker src',
    'cat docker-compose.yml',
    'git status',
    'npm test -- docker',
    'echo "docker run" > notes.txt',
    'Start-Process notepad.exe',
  ])('libera (não está em posição de comando): %s', (command) => {
    expect(local(file(), bash(command))).toBeNull();
  });

  it('ferramenta que não é terminal não é do hook', () => {
    expect(local(file(), { tool_name: 'Read', tool_input: { file_path: 'x' } })).toBeNull();
  });
});

describe('execução local: desligada ou sem política', () => {
  it('enabled false libera docker', () => {
    expect(local(policyFile({ enabled: false }), bash('docker run app'))).toBeNull();
  });

  it('arquivo ausente libera docker (desligada)', () => {
    expect(local(path.join(tmp(), 'nao-existe.json'), bash('docker run app'))).toBeNull();
  });

  it('o projeto sem entrada no arquivo libera', () => {
    expect(local(policyFile({ enabled: true }, 'outro-projeto'), bash('docker run app'))).toBeNull();
  });
});

describe('execução local: lista do projeto e arquivo estragado', () => {
  it('lista própria: só os comandos dela são negados', () => {
    const file = policyFile({ enabled: true, commands: ['kubectl'] });
    expect(local(file, bash('kubectl apply -f x.yaml'))?.permissionDecision).toBe('deny');
    expect(local(file, bash('docker run app'))).toBeNull();
  });

  it('arquivo estragado: ligada com a lista padrão (nega docker)', () => {
    const file = path.join(tmp(), 'local-exec-policies.json');
    fs.writeFileSync(file, '{ não é json');
    expect(local(file, bash('docker run app'))?.permissionDecision).toBe('deny');
  });

  it('entrada inválida (enabled não é booleano): ligada com a padrão', () => {
    expect(local(policyFile({ enabled: 'sim' }), bash('docker run app'))?.permissionDecision).toBe('deny');
  });
});

describe('execução local: fail-closed', () => {
  it('entrada ilegível nega', () => {
    expect(local(policyFile({ enabled: false }), 'não é json')?.permissionDecision).toBe('deny');
  });

  it('evento sem nome de ferramenta nega', () => {
    expect(local(policyFile({ enabled: true }), { tool_input: { command: 'ls' } })?.permissionDecision).toBe('deny');
  });

  it('comando que não é texto nega (política ligada)', () => {
    expect(local(policyFile({ enabled: true }), { tool_name: 'Bash', tool_input: { command: 7 } })?.permissionDecision).toBe('deny');
  });
});

describe('ssh segue bloqueado pelo hook fixo, com ou sem a política', () => {
  it.each([
    ['sem política', () => path.join(tmp(), 'nao-existe.json')],
    ['política ligada', () => policyFile({ enabled: true, commands: ['kubectl'] })],
    ['política desligada', () => policyFile({ enabled: false })],
  ])('ssh negado pelo remote-guard (%s)', (_label, makeFile) => {
    const res = run(REMOTE, [], bash('ssh deploy@vps'));
    expect(res?.permissionDecision).toBe('deny');
    // E o hook de execução local não mexe nele: ssh não está na lista, então passa por ele.
    expect(local(makeFile(), bash('ssh deploy@vps'))).toBeNull();
  });
});
