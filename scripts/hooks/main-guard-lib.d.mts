// Tipos de main-guard-lib.mjs (o servidor e os testes importam o .mjs; o hook roda ele direto, sem build).

/** Onde uma edição caiu, para quem trabalha numa cópia git do projeto. */
export type EditCopy = { kind: 'main'; rel: string } | { kind: 'other'; worktree: string; rel: string };

/** A resposta do hook de PreToolUse (só os campos que o Claude Code aceita). */
export interface MainGuardResponse {
  hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string };
}

/** Onde a edição de `file` cai (null: livre, ou a conversa não está numa cópia). */
export function editCopy(file: unknown, cwd: string, projectDir: string): EditCopy | null;
/** A mensagem da recusa, com o caminho equivalente na cópia. */
export function mainDenial(rel: string, cwd: string): string;
/** Decide o evento de uma chamada de ferramenta: `deny` ou null (não responde). */
export function guard(ev: unknown, projectPath: string | undefined, cwd: string | undefined): MainGuardResponse | null;
