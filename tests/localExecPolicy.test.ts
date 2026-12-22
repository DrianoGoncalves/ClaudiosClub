import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyDenial, denialNotice } from '../server/chat/denial';
import { LocalExecPatchSchema, ProjectLocalExec, localExecOf, localExecWarningOf, localExecPromptLines } from '../server/localExecPolicy';
import { CODEX_WARNING, DEFAULT_COMMANDS, commandsError, policyOf } from '../scripts/hooks/local-exec-lib.mjs';
import { removeTempSync } from './support/tmp';

// A política por projeto (server/localExecPolicy.ts): gravação e leitura, validação da entrada, o aviso do Codex e a classificação do aviso no chat.

const P = 'proj-learnote';
let base: string | null = null;
afterEach(() => {
  if (base) removeTempSync(base);
  base = null;
});

function store(): { store: ProjectLocalExec; file: string } {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-local-exec-store-'));
  const file = path.join(base, 'local-exec-policies.json');
  return { store: new ProjectLocalExec(file), file };
}

describe('política por projeto: gravação e leitura', () => {
  it('sem arquivo, o projeto está desligado (a lista mostrada é a padrão)', async () => {
    const { store: s } = store();
    expect(await s.settings(P)).toEqual({ on: false, commands: DEFAULT_COMMANDS });
  });

  it('ligar sem lista grava a padrão', async () => {
    const { store: s, file } = store();
    expect(await s.update(P, { enabled: true })).toEqual({ on: true, commands: DEFAULT_COMMANDS });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.projects[P]).toEqual({ enabled: true, commands: DEFAULT_COMMANDS });
  });

  it('trocar a lista mantém o ligado; a lista vai minúscula para o arquivo', async () => {
    const { store: s } = store();
    await s.update(P, { enabled: true });
    expect(await s.update(P, { commands: ['Podman', 'kubectl'] })).toEqual({ on: true, commands: ['podman', 'kubectl'] });
  });

  it('desligar mantém a lista gravada', async () => {
    const { store: s } = store();
    await s.update(P, { enabled: true, commands: ['kubectl'] });
    expect(await s.update(P, { enabled: false })).toEqual({ on: false, commands: ['kubectl'] });
  });

  it('gravar um projeto não mexe no outro', async () => {
    const { store: s } = store();
    await s.update('outro', { enabled: true });
    await s.update(P, { enabled: true, commands: ['podman'] });
    expect((await s.settings('outro')).commands).toEqual(DEFAULT_COMMANDS);
    expect((await s.settings(P)).commands).toEqual(['podman']);
  });

  it('arquivo estragado: não regrava por cima (erro) e a leitura vira ligada com a padrão', async () => {
    const { store: s, file } = store();
    fs.writeFileSync(file, '{ não é json');
    await expect(s.update(P, { enabled: true })).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{ não é json');
    expect(await s.settings(P)).toEqual({ on: true, commands: DEFAULT_COMMANDS });
  });

  it('localExecOf: undefined quando desligada; a lista quando ligada (é o que a ficha e o lançamento leem)', async () => {
    const { store: s } = store();
    expect(await localExecOf(P, s)).toBeUndefined();
    await s.update(P, { enabled: true });
    expect(await localExecOf(P, s)).toEqual({ commands: DEFAULT_COMMANDS });
  });
});

describe('validação da entrada', () => {
  it.each([
    ['docker compose', 'com espaço'],
    ['../docker', 'com caminho'],
    ['C:\\docker.exe', 'com caminho'],
    ['', 'vazio'],
    ['docker;ls', 'com separador'],
  ])('nome inválido: %s (%s)', (name) => {
    expect(commandsError([name])).toContain('inválido');
  });

  it('lista vazia, repetida ou grande demais não vale', () => {
    expect(commandsError([])).toContain('não pode ser vazia');
    expect(commandsError(['docker', 'DOCKER'])).toContain('repetido');
    expect(commandsError(Array.from({ length: 21 }, (_, i) => `c${i}`))).toContain('no máximo');
  });

  it('a lista padrão e um nome válido passam', () => {
    expect(commandsError(DEFAULT_COMMANDS)).toBeNull();
    expect(commandsError(['kubectl.exe'])).toBeNull();
  });

  it('o corpo do POST é estrito: campo a mais e tipo errado são recusados', () => {
    expect(LocalExecPatchSchema.safeParse({ enabled: true, extra: 1 }).success).toBe(false);
    expect(LocalExecPatchSchema.safeParse({ enabled: 'sim' }).success).toBe(false);
    expect(LocalExecPatchSchema.safeParse({ commands: [1] }).success).toBe(false);
    expect(LocalExecPatchSchema.safeParse({ enabled: true, commands: ['docker'] }).success).toBe(true);
  });

  it('policyOf lê entrada inválida como ligada com a padrão (não afrouxa)', () => {
    expect(policyOf(JSON.stringify({ projects: { [P]: { enabled: 'x' } } }), P)).toEqual({ on: true, commands: DEFAULT_COMMANDS });
  });
});

describe('aviso do Codex e prompt', () => {
  it('o aviso sai só no Codex com a política ligada (é aviso, não erro)', () => {
    expect(localExecWarningOf({ on: true }, 'codex')).toBe(CODEX_WARNING);
    expect(localExecWarningOf({ on: true }, 'claude')).toBeNull();
    expect(localExecWarningOf({ on: false }, 'codex')).toBeNull();
  });

  it('a linha do prompt sai só com a política ligada, a mesma para os dois motores', () => {
    expect(localExecPromptLines(undefined)).toEqual([]);
    const [line] = localExecPromptLines(['docker', 'podman']);
    expect(line).toContain('`docker`, `podman`');
    expect(line).toContain('mcp__myco-ssh__ssh_*');
  });
});

describe('classificação do aviso no chat (server/chat/denial.ts)', () => {
  it('o bloqueio do --disallowedTools de docker vira o ramo local (não "arquivo protegido")', () => {
    const d = classifyDenial('Permission to use Bash with command docker run -it app has been denied');
    expect(d).toEqual({ layer: 'club', hint: 'local' });
    expect(denialNotice('Bash', d)).toContain('staging remoto');
    expect(denialNotice('Bash', d)).not.toContain('arquivo protegido');
  });

  it('o texto do hook (NOTICE) também é reconhecido', () => {
    const d = classifyDenial('[MyCo] O Claudio’s Club bloqueou o comando: o projeto roda no staging remoto e a máquina não sobe containers.');
    expect(d).toEqual({ layer: 'club', hint: 'local' });
  });

  it('ssh continua no ramo de servidores, sem mudar', () => {
    expect(classifyDenial('Permission to use Bash with command ssh vps has been denied')).toEqual({ layer: 'club', hint: 'servers' });
  });
});
