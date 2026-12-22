import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writeAtomic } from './atomicWrite';
import { MYCO_HOME } from './config';
import { COMMANDS_MAX, CODEX_WARNING, DEFAULT_COMMANDS, PROMPT_LINE, policyOf } from '../scripts/hooks/local-exec-lib.mjs';

// Execução local por projeto (ver SECURITY.md, "Execução local"): o projeto roda no staging remoto e o terminal do funcionário não sobe containers
// no PC. Ligada/desligada e a lista ficam por projeto em ~/.myco/local-exec-policies.json, fora do projeto (o funcionário não grava nele: ver
// secretDenyRules). A regra do hook (scripts/hooks/local-exec-lib.mjs) lê este mesmo arquivo. Sem entrada = desligada.

export const LOCAL_EXEC_FILE = path.join(MYCO_HOME, 'local-exec-policies.json');
export { commandsError } from '../scripts/hooks/local-exec-lib.mjs';

/** O corpo de `POST /api/projects/:id/local-exec`: `enabled` e/ou `commands` (a lista inteira, nunca vazia). Nenhum campo a mais. */
export const LocalExecPatchSchema = z
  .object({
    enabled: z.boolean({ message: 'enabled: use true ou false' }).optional(),
    commands: z.array(z.string({ message: 'commands: use nomes de programa' }).max(40)).max(COMMANDS_MAX, { message: `no máximo ${COMMANDS_MAX} comandos` }).optional(),
  })
  .strict();
export type LocalExecPatch = z.infer<typeof LocalExecPatchSchema>;

/** A política do projeto como a tela e a ficha a leem: ligada e a lista (a gravada, ou a padrão). */
export interface LocalExecSettings {
  on: boolean;
  commands: string[];
}

/** O aviso da tela (não erro): no Codex a regra é só instrução. Null quando não vale. */
export function localExecWarningOf(s: Pick<LocalExecSettings, 'on'>, engine: string | undefined): string | null {
  return s.on && engine === 'codex' ? CODEX_WARNING : null;
}

/** A linha do prompt de sistema (Claude e Codex, a mesma): só quando a política vale; senão, nenhuma. */
export function localExecPromptLines(commands: string[] | undefined): string[] {
  return commands?.length ? [PROMPT_LINE(commands)] : [];
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** O mapa de projetos do arquivo. Estragado: erro (não se regrava por cima: as outras políticas estariam perdidas). */
function projectsOf(text: string | null): Record<string, { enabled?: unknown; commands?: unknown }> {
  if (text === null) return {};
  const data = JSON.parse(text.replace(/^﻿/, '')) as { projects?: unknown };
  if (!data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)) throw new Error(`${LOCAL_EXEC_FILE}: falta o mapa "projects"`);
  return data.projects as Record<string, { enabled?: unknown; commands?: unknown }>;
}

/** Política por projeto, gravada em fila (uma por vez), como ProjectGuides. */
export class ProjectLocalExec {
  private saving: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string = LOCAL_EXEC_FILE) {}

  /** A política vigente do projeto (ver policyOf: ausente = desligada; estragado = ligada com a padrão). */
  async settings(projectId: string): Promise<LocalExecSettings> {
    const p = policyOf(await readText(this.file), projectId);
    return { on: p.on, commands: p.commands };
  }

  /** Aplica o pedido (só o que veio) sobre a política gravada e devolve a já gravada. Ligar sem lista grava a padrão. */
  update(projectId: string, patch: LocalExecPatch): Promise<LocalExecSettings> {
    const run = this.saving.then(async () => {
      const text = await readText(this.file);
      const projects = projectsOf(text);
      const cur = policyOf(text, projectId);
      const next = {
        enabled: patch.enabled ?? cur.on,
        commands: (patch.commands ?? cur.commands).map((c) => c.toLowerCase()),
      };
      await writeAtomic(this.file, JSON.stringify({ version: 1, projects: { ...projects, [projectId]: next } }, null, 2) + '\n');
      return { on: next.enabled, commands: next.commands };
    });
    this.saving = run.catch(() => undefined);
    return run;
  }
}

/** A instância do Club (o arquivo em MYCO_HOME). Os testes passam outro arquivo ao construtor. */
export const projectLocalExec = new ProjectLocalExec();

/** Para a ficha e o lançamento: os comandos proibidos, se a política vale no projeto; undefined = desligada. */
export async function localExecOf(projectId: string, store: ProjectLocalExec = projectLocalExec): Promise<{ commands: string[] } | undefined> {
  const s = await store.settings(projectId);
  return s.on ? { commands: s.commands } : undefined;
}

/** A lista padrão, para a tela mostrar o que a ligação grava. */
export const LOCAL_EXEC_DEFAULTS: readonly string[] = DEFAULT_COMMANDS;
