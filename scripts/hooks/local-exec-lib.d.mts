// Tipos de local-exec-lib.mjs (o servidor importa o .mjs; o hook roda ele direto, sem build).

export const DEFAULT_COMMANDS: readonly string[];
export const COMMANDS_MAX: number;
export const NOTICE: string;
export const CODEX_WARNING: string;
export function PROMPT_LINE(commands: readonly string[]): string;

/** Lista válida de nomes de programa, ou o motivo em português (null = vale). */
export function commandsError(list: unknown): string | null;

export interface LocalExecPolicy {
  /** A política vale neste projeto. */
  on: boolean;
  /** Os comandos proibidos (os gravados, ou a lista padrão). */
  commands: string[];
}

/** A política do projeto a partir do texto do arquivo (null = ausente). Ver a regra no .mjs. */
export function policyOf(text: string | null, projectId: string): LocalExecPolicy;

/** O comando (texto de uma chamada de terminal) põe um dos nomes em posição de comando? Devolve o nome, ou null. */
export function blockedBy(cmd: string, commands: readonly string[]): string | null;
