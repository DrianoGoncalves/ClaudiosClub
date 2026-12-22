import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Engine } from '../../shared/model';
import { codexHome, rolloutStat } from '../adapters/codex/rollout';

// Conversa de tarefa cujo histórico sumiu do motor (apagado, outra máquina, limpeza): o `--resume` do Claude e o `resume` do Codex apontam para uma sessão que
// não existe e o turno acaba em "erro sem detalhe", a cada retomada. Aqui só a pergunta "a sessão ainda existe no motor?"; quem decide o que fazer é o TaskService
// (abrir conversa nova com o contexto do card). Só leitura, e na dúvida (pasta ilegível, erro que não é "não existe") a sessão vale como existente: abrir conversa
// nova por engano jogaria fora uma conversa boa.

export interface SessionLostDeps {
  /** A pasta de transcripts do Claude (`~/.claude/projects`). */
  claudeProjectsDir: string;
  /** `~/.myco/run` (onde está o codex-thread.json de cada conversa). */
  runDir: string;
  /** O registro de conversas do Club (o threadId do Codex, quando o codex-thread.json já foi limpo). */
  registryFile?: string;
  /** A conversa tem processo vivo agora? Então o motor a tem na memória e nada é retomado do disco. */
  alive: (sessionId: string) => boolean;
}

/** Id de conversa como o motor o dá: o que vira nome de arquivo precisa ser só isto. */
const SAFE_ID = /^[0-9A-Za-z-]+$/;

/** O erro do motor diz que a sessão não existe ("No conversation found with session ID", "session not found", "sessão não encontrada", thread do Codex). */
const MISSING_ERROR = /no conversation found|session[^\n]{0,40}not found|conversation[^\n]{0,40}not found|thread[^\n]{0,40}not found|sess[ãa]o n[ãa]o encontrada/i;
export const isSessionMissingError = (error: string): boolean => MISSING_ERROR.test(error);

/** O transcript do Claude existe em alguma pasta de projeto (a do projeto ou a de uma worktree dele: o id é único, então não se filtra por projeto)? Null = não deu para saber. */
async function claudeHas(dir: string, id: string): Promise<boolean | null> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    // A pasta de transcripts nem existe (Claude nunca rodou aqui): sem como saber se a sessão está num outro lugar.
    return null;
  }
  for (const name of names) {
    try {
      await fs.stat(path.join(dir, name, `${id}.jsonl`));
      return true;
    } catch (err) {
      // Sem permissão, disco ocupado…: não dá para afirmar que não existe.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') return null;
    }
  }
  return false;
}

/**
 * A conversa `sessionId` (do motor `engine`) perdeu o histórico no motor? Verdadeiro só com a prova: sem processo vivo e sem transcript (Claude) ou sem o rollout da conversa
 * (Codex: sem threadId conhecido também conta, pois o Codex abriria uma conversa vazia no lugar da retomada). Erro de leitura: falso.
 */
export async function sessionLost(d: SessionLostDeps, sessionId: string, engine: Engine): Promise<boolean> {
  if (!SAFE_ID.test(sessionId) || d.alive(sessionId)) return false;
  if (engine === 'claude') return (await claudeHas(d.claudeProjectsDir, sessionId)) === false;
  // Sem a pasta de sessões do Codex não há como dizer que o rollout sumiu (outra CODEX_HOME, Codex não instalado).
  const root = path.join(codexHome(), 'sessions');
  if (!(await fs.stat(root).then(() => true, () => false))) return false;
  const found = await rolloutStat(d.runDir, sessionId, d.registryFile).catch(() => 'unknown' as const);
  return found === null;
}
