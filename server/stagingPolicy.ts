import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writeAtomic } from './atomicWrite';
import { MYCO_HOME } from './config';

// Staging remoto por projeto (ver SECURITY.md, "Staging remoto"): a conexão, o script de deploy no VPS, a URL e a checagem de saúde. O `deployScript` e o
// `health.command` rodam no servidor, então quem edita este arquivo ganha shell lá: ele fica em ~/.myco/staging.json, fora do projeto (o funcionário não
// grava nele: ver secretDenyRules), no molde de localExecPolicy.ts. Sem entrada = sem staging. O MCP de SSH (staff/sshMcp.ts) lê este mesmo arquivo.

export const STAGING_FILE = path.join(MYCO_HOME, 'staging.json');

/** O nome da conexão, como em staff/servers.ts (não se importa de lá: servers → store → ficha → este arquivo é um ciclo). */
const CONNECTION_NAME = /^[A-Za-z0-9][\w.-]{0,39}$/;
/** Script no VPS: caminho absoluto, só os caracteres de REMOTE_DIR (vai entre aspas simples, sem escape). */
const SCRIPT = /^\/[\w.@+/-]{1,300}$/;
const CTRL = /[\u0000-\u001f\u007f]/;
/** URL de http(s) sem nada que feche aspas ou abra outro comando no shell do VPS. */
const URL_OK = /^https?:\/\/[^\s'"`\\$;&|<>(){}]{1,280}$/i;

export const StagingInput = z
  .object({
    connection: z.string().trim().regex(CONNECTION_NAME, 'connection: nome da conexão SSH do projeto'),
    deployScript: z
      .string()
      .trim()
      .regex(SCRIPT, 'deployScript: caminho absoluto no servidor (/srv/app/deploy.sh), só letras, números e _ . @ + / -')
      .refine((v) => !v.includes('..') && !v.includes('//'), 'deployScript: sem .. nem //'),
    url: z.string().trim().regex(URL_OK, 'url: endereço http ou https, sem espaço nem aspas'),
    health: z.union([
      z.object({ url: z.string().trim().regex(URL_OK, 'health.url: endereço http ou https, sem espaço nem aspas') }).strict(),
      z
        .object({
          command: z
            .string()
            .trim()
            .min(1, 'health.command: vazio')
            .max(500, 'health.command: máx. 500 caracteres')
            .refine((v) => !CTRL.test(v), 'health.command: sem quebra de linha nem caractere de controle'),
        })
        .strict(),
    ]),
    timeoutSec: z.number().int('timeoutSec: número inteiro').min(30, 'timeoutSec: de 30 a 1800').max(1800, 'timeoutSec: de 30 a 1800').default(600),
    healthRetries: z.number().int('healthRetries: número inteiro').min(1, 'healthRetries: de 1 a 20').max(20, 'healthRetries: de 1 a 20').default(6),
  })
  .strict();
export type StagingConfig = z.infer<typeof StagingInput>;

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** O mapa de projetos do arquivo. Estragado: erro (não se regrava por cima: as outras entradas estariam perdidas). */
function projectsOf(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  const data = JSON.parse(text.replace(/^﻿/, '')) as { projects?: unknown };
  if (!data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)) throw new Error(`${STAGING_FILE}: falta o mapa "projects"`);
  return data.projects as Record<string, unknown>;
}

/** O staging do projeto, validado de novo na leitura. Ausente, estragado ou fora do formato = null (sem staging: nunca roda nada por erro). */
export async function readStaging(projectId: string, file: string = STAGING_FILE): Promise<StagingConfig | null> {
  try {
    const entry = projectsOf(await readText(file))[projectId];
    const parsed = StagingInput.safeParse(entry);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Staging por projeto, gravado em fila (uma por vez), como ProjectLocalExec. */
export class ProjectStaging {
  private saving: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string = STAGING_FILE) {}

  get(projectId: string): Promise<StagingConfig | null> {
    return readStaging(projectId, this.file);
  }

  private write<T>(fn: (projects: Record<string, unknown>) => { projects: Record<string, unknown>; result: T }): Promise<T> {
    const run = this.saving.then(async () => {
      const { projects, result } = fn(projectsOf(await readText(this.file)));
      await writeAtomic(this.file, JSON.stringify({ version: 1, projects }, null, 2) + '\n');
      return result;
    });
    this.saving = run.catch(() => undefined);
    return run;
  }

  /** Troca o staging do projeto (a entrada inteira, já validada). */
  set(projectId: string, cfg: StagingConfig): Promise<StagingConfig> {
    return this.write((projects) => ({ projects: { ...projects, [projectId]: cfg }, result: cfg }));
  }

  /** Apaga o staging do projeto; false = não havia. */
  remove(projectId: string): Promise<boolean> {
    return this.write((projects) => {
      const { [projectId]: had, ...rest } = projects;
      return { projects: rest, result: had !== undefined };
    });
  }

  /** A conexão foi renomeada: o staging que a usava acompanha. Não grava se não houver o que mudar. */
  async renameConnection(projectId: string, from: string, to: string): Promise<void> {
    const cur = await this.get(projectId);
    if (cur?.connection !== from) return;
    await this.set(projectId, { ...cur, connection: to });
  }
}

/** A instância do Club (o arquivo em MYCO_HOME). Os testes passam outro arquivo ao construtor. */
export const projectStaging = new ProjectStaging();
