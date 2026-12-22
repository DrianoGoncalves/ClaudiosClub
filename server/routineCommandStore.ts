import { promises as fs } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { writeAtomic } from './atomicWrite';
import { routineKey } from './routines';
import type { Routine, StaffProfile } from '../shared/model';

// O comando (argv) de cada rotina de comando (`kind: 'command'`), fora da ficha: ~/.myco/routine-commands.json. Chave: projeto + funcionário +
// rotina (routineKey). Sem entrada, a rotina não roda. A ficha nega o Edit e o Write deste arquivo (ficha.ts); o Bash, o hook remote-guard.mjs.
// Arquivo que existe e não dá para ler: não se lê nem se grava por cima (a tela avisa). Entrada fora do formato some: a rotina fica sem comando.

export const COMMAND_TIMEOUT_DEFAULT_S = 120;
export const COMMAND_TIMEOUT_MAX_S = 900;

export const CommandSpecSchema = z.object({
  argv: z
    .array(
      z
        .string()
        .min(1, 'comando vazio')
        .max(500, 'parte do comando grande demais')
        .refine((s) => !s.includes('\0'), 'caractere inválido no comando'),
    )
    .min(1, 'escreva o comando')
    .max(32, 'comando com partes demais'),
  timeoutSec: z.number().int('tempo-limite: use segundos inteiros').min(1).max(COMMAND_TIMEOUT_MAX_S, `tempo-limite: no máximo ${COMMAND_TIMEOUT_MAX_S} s`).default(COMMAND_TIMEOUT_DEFAULT_S),
});
export type CommandSpec = z.output<typeof CommandSpecSchema>;

interface CommandFile {
  version: 1;
  commands: Record<string, CommandSpec>;
}

export class RoutineCommandError extends Error {}

/**
 * Rotina de comando (`kind: 'command'`): a lista e a rotina genérica não criam uma nem mudam o que ela roda (só `enabled`). Uma que já existe
 * volta com o `kind` se a lista veio sem ele (a tela de hoje não o manda). Erro: RoutineCommandError (o serviço da ficha o traduz).
 */
export function keepCommandRoutines(before: Routine[], after: Routine[]): Routine[] {
  const old = new Map(before.filter((r) => r.kind === 'command').map((r) => [r.id, r]));
  return after.map((r) => {
    const prev = old.get(r.id);
    if (!prev) {
      if (r.kind === 'command') throw new RoutineCommandError('rotina de comando se cria pela tela de rotinas de comando');
      return r;
    }
    const kept: Routine = { ...r, kind: 'command' };
    if (!sameRoutine({ ...prev, enabled: true }, { ...kept, enabled: true })) {
      throw new RoutineCommandError(`a rotina de comando "${prev.name}" só muda pela tela de rotinas de comando (ligar e desligar pode)`);
    }
    return kept;
  });
}

/** Igualdade pelo que foi gravado em JSON (chave ausente = undefined, nada de ordem de campos). */
const sameRoutine = (a: unknown, b: unknown) => isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));

export class RoutineCommandStore {
  /** Uma mudança por vez: ler, mudar e gravar não se cruzam. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  /** Null = o arquivo existe e não dá para ler (corrompido, sem permissão). Ausente = vazio. */
  private async read(): Promise<Record<string, CommandSpec> | null> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
    }
    let data: unknown;
    try {
      data = JSON.parse(raw.replace(/^﻿/, ''));
    } catch {
      return null;
    }
    const file = data as Partial<CommandFile> | null;
    if (!file || typeof file !== 'object' || file.version !== 1 || !file.commands || typeof file.commands !== 'object' || Array.isArray(file.commands)) return null;
    const out: Record<string, CommandSpec> = {};
    for (const [key, value] of Object.entries(file.commands)) {
      const parsed = CommandSpecSchema.safeParse(value);
      if (parsed.success) out[key] = parsed.data;
    }
    return out;
  }

  /** Lê, muda e grava (só se mudou). Devolve false se o arquivo não dá para ler: nada muda. */
  private mutate(change: (commands: Record<string, CommandSpec>) => boolean): Promise<boolean> {
    const run = this.chain.then(async () => {
      const commands = await this.read();
      if (!commands) return false;
      if (change(commands)) {
        const body: CommandFile = { version: 1, commands };
        await writeAtomic(this.file, JSON.stringify(body, null, 2) + '\n');
      }
      return true;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** O comando da rotina; null se não há (rotina sem comando, arquivo ilegível ou entrada fora do formato). */
  async get(key: string): Promise<CommandSpec | null> {
    const commands = await this.read();
    return commands && Object.hasOwn(commands, key) ? commands[key]! : null;
  }

  async put(key: string, spec: CommandSpec): Promise<void> {
    const ok = await this.mutate((commands) => {
      commands[key] = spec;
      return true;
    });
    if (!ok) throw new RoutineCommandError('o arquivo dos comandos de rotina está ilegível: confira ou apague ~/.myco/routine-commands.json');
  }

  /** Apaga as entradas de um funcionário que não são de rotina de comando ainda ligadas à ficha (rotina apagada ou trocada). */
  keepFor(profile: StaffProfile): Promise<boolean> {
    const prefix = routineKey(profile.projectId, profile.id, '');
    const live = new Set((profile.routines ?? []).filter((r) => r.kind === 'command').map((r) => r.id));
    return this.mutate((commands) => {
      let changed = false;
      for (const key of Object.keys(commands)) {
        if (key.startsWith(prefix) && !live.has(key.slice(prefix.length))) {
          delete commands[key];
          changed = true;
        }
      }
      return changed;
    });
  }

  /** A ficha foi apagada: some tudo dela. */
  removeStaff(projectId: string, staffId: string): Promise<boolean> {
    const prefix = routineKey(projectId, staffId, '');
    return this.mutate((commands) => {
      let changed = false;
      for (const key of Object.keys(commands)) {
        if (key.startsWith(prefix)) {
          delete commands[key];
          changed = true;
        }
      }
      return changed;
    });
  }
}
