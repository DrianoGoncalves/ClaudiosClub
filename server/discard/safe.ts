import { createHash } from 'node:crypto';
import { constants as fsc, promises as fs } from 'node:fs';
import path from 'node:path';
import { isBlockedRel } from '../projectFiles';
import { unsafePathReason } from '../updateChanges';

// Peças de segurança do descarte de funcionário (server/discard/): caminho, hash e estado do git. Nada aqui decide; só diz o que é seguro olhar e mexer.

/** O descarte falhou ou foi recusado: `status` é o da API, `code` o que a tela e o agente leem, `extra` entra no corpo. */
export class DiscardError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string = 'discard',
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Maior arquivo que o descarte copia e confere (acima disso, o pedido é recusado: a cópia de segurança tem de caber em memória). */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** O hash do conteúdo como o git o chamaria sem filtros de fim de linha (sha1 de `blob <tamanho>\0<bytes>`). É o que o registro de autoria e a cópia usam, sempre sobre os bytes do disco. */
export function rawBlobSha(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** O motivo de este nome de caminho não valer, sem olhar o disco; null se está em ordem. O caminho tem de vir já relativo, com `/`. */
export function lexicalProblem(rel: string): string | null {
  if (typeof rel !== 'string' || !rel || rel.length > 500) return 'caminho vazio ou comprido demais';
  if (/[\n\r\0\\]/.test(rel) || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return 'o nome do caminho foge do padrão';
  if (path.posix.normalize(rel) !== rel) return 'o caminho precisa vir normalizado (sem ./, // nem barra no fim)';
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return 'o caminho sai da pasta do projeto';
  const lower = parts.map((p) => p.toLowerCase());
  if (lower.includes('.git')) return 'dentro da .git não se mexe';
  if (lower.includes('.myco')) return 'a pasta .myco (memória, fichas, quadro) não é código e não se descarta por aqui';
  if (lower[0] === '.claude' && lower[1] === 'worktrees') return 'worktree de funcionário: descarte dentro dela, com o git dela';
  if (isBlockedRel(rel)) return 'arquivo de segredo (.env, chave, certificado): não se descarta por aqui';
  return null;
}

/**
 * O que o funcionário mandou vira caminho relativo ao projeto: o relativo passa como veio; o absoluto só vale dentro do projeto (comparação de texto: o link simbólico
 * é conferido em seguida, componente por componente). Sem isso (fora do projeto), devolve o motivo.
 */
export function relativeToRoot(rootReal: string, raw: string): { rel: string } | { problem: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { problem: 'caminho vazio' };
  if (raw.includes('\0')) return { problem: 'o nome do caminho foge do padrão' };
  if (!path.isAbsolute(raw)) return { rel: raw };
  const r = path.relative(rootReal, path.resolve(raw));
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return { problem: 'fora do repositório do projeto' };
  return { rel: r.split(path.sep).join('/') };
}

/**
 * Por que o caminho não pode ser descartado: o nome (`lexicalProblem`) e, no disco, cada componente por `lstat` (link simbólico em qualquer ponto, pasta onde devia
 * ser arquivo, o que não é arquivo comum). O que não existe passa (arquivo apagado). `rootReal` é o `realpath` do projeto.
 */
export async function pathProblem(rootReal: string, rel: string): Promise<string | null> {
  return lexicalProblem(rel) ?? (await unsafePathReason(rootReal, rel));
}

/** Os bytes de um arquivo regular sem seguir link no último componente; `null` se não existe. Recusa mais que `MAX_FILE_BYTES` e o que não é arquivo comum. */
export async function readNoFollow(abs: string): Promise<Buffer | null> {
  let fh;
  try {
    fh = await fs.open(abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP') throw new DiscardError(409, 'o caminho virou um link simbólico: não mexo', 'symlink');
    throw err;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new DiscardError(409, 'não é um arquivo comum', 'not-file');
    if (st.size > MAX_FILE_BYTES) throw new DiscardError(409, 'arquivo grande demais para a cópia de segurança (mais de 32 MB)', 'too-big');
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

/** O estado do git que não deixa tocar em nada (merge, rebase, cherry-pick, revert, bisect ou trava do índice); null se está limpo. `gitDir` é o `--absolute-git-dir`. */
export async function repoBusyReason(gitDir: string): Promise<string | null> {
  const marks: [string, string][] = [
    ['MERGE_HEAD', 'um merge está em andamento'],
    ['rebase-merge', 'um rebase está em andamento'],
    ['rebase-apply', 'um rebase (ou am) está em andamento'],
    ['CHERRY_PICK_HEAD', 'um cherry-pick está em andamento'],
    ['REVERT_HEAD', 'um revert está em andamento'],
    ['BISECT_LOG', 'um bisect está em andamento'],
    ['sequencer', 'uma sequência de commits (cherry-pick/revert) está em andamento'],
    ['index.lock', 'o git está com o índice travado (index.lock): outro comando git roda, ou um deixou a trava'],
  ];
  for (const [name, why] of marks) {
    if (await fs.lstat(path.join(gitDir, name)).then(() => true, () => false)) return `${why}: espere acabar ou peça ao dono`;
  }
  return null;
}
