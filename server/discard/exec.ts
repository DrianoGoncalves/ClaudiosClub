import { randomBytes } from 'node:crypto';
import { constants as fsc, promises as fs } from 'node:fs';
import path from 'node:path';
import type { DiscardFileState } from '../../shared/model';
import { firstLine, gitRun } from '../updateChanges';
import type { FileFacts, Repo } from './inspect';
import { DiscardError, MAX_FILE_BYTES, pathProblem, rawBlobSha, readNoFollow, repoBusyReason } from './safe';

// Executar e desfazer o descarte. O arquivo NÃO é copiado e depois apagado: é MOVIDO (rename atômico, mesmo disco) para `.git/myco-discard/<id>/`, e é o que foi movido que se
// confere (hash == o hash que o dono aprovou ou o servidor decidiu) e se copia para `<home>/backups/discard/<id>/`. Assim a cópia é exatamente o que saiu da árvore, sem janela em
// que outra conversa edite entre a cópia e o descarte. Falhou em qualquer ponto: tudo o que foi movido volta (sem sobrescrever) e nada é descartado. Quem chama já tem o lock do repositório.
//
// A cópia de segurança só tem bytes (`0.bin`, `1.bin`…): o caminho e o hash de cada um vivem no registro assinado do servidor (store.ts). `indice.txt` é só para gente ler.

/** O que ficou de cada arquivo descartado: é o que o registro assinado guarda e o Desfazer usa. */
export interface Moved {
  path: string;
  state: DiscardFileState;
  /** O hash (bytes) do que foi descartado; null: não havia arquivo no disco (apagado). */
  raw: string | null;
  /** O hash (bytes) do arquivo logo depois do descarte (o do HEAD); null: o caminho ficou vazio. */
  after: string | null;
  mode: string | null;
  /** O arquivo na cópia de segurança (`0.bin`), e o do índice quando ele tinha conteúdo próprio. */
  bin: string | null;
  indexBin: string | null;
  /** O índice tinha conteúdo próprio e o Desfazer não o recoloca (só o disco). */
  stagedDiffers: boolean;
}

export interface Ran {
  backupDir: string;
  moved: Moved[];
}

const ID = /^d-[0-9a-z]{6,}-[0-9a-f]{8}$/;

export const newDiscardId = (now = Date.now()): string => `d-${now.toString(36)}-${randomBytes(4).toString('hex')}`;

export const backupDirOf = (home: string, id: string): string => {
  if (!ID.test(id)) throw new DiscardError(400, 'id de descarte inválido');
  return path.join(home, 'backups', 'discard', id);
};

const absOf = (repo: Repo, rel: string) => path.join(repo.rootReal, ...rel.split('/'));

/** Põe de volta, sem sobrescrever: `link` falha com EEXIST se o caminho foi ocupado. Devolve false se não deu (o arquivo fica na quarentena). */
async function putBack(from: string, to: string): Promise<boolean> {
  try {
    await fs.link(from, to);
    await fs.unlink(from);
    return true;
  } catch {
    return false;
  }
}

/**
 * Descarta `files` (já decididos: `changed` e sem `problem`). O que muda: o arquivo vai para a quarentena e para a cópia; arquivo rastreado volta ao HEAD (disco e índice);
 * arquivo novo some (e sai do índice, se estava lá). `expect` é o hash do disco que valia na decisão (ou na aprovação): o que foi movido tem de ter exatamente ele.
 */
export async function runDiscard(repo: Repo, files: FileFacts[], expect: Map<string, string | null>, home: string, id: string, expectHead: string): Promise<Ran> {
  const busy = await repoBusyReason(repo.gitDir);
  if (busy) throw new DiscardError(409, busy, 'repo-busy');
  const head = await gitRun(repo.rootReal, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!head.ok || head.out.toString('utf8').trim() !== expectHead) throw new DiscardError(409, 'o HEAD mudou (outro commit) depois da decisão: nada foi descartado', 'changed');

  const backupDir = backupDirOf(home, id);
  const quarantine = path.join(repo.gitDir, 'myco-discard', id);
  try {
    await fs.mkdir(path.dirname(backupDir), { recursive: true, mode: 0o700 });
    await fs.mkdir(backupDir, { mode: 0o700 });
    await fs.mkdir(quarantine, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new DiscardError(409, `não consegui preparar a cópia de segurança (${err instanceof Error ? err.message : String(err)}): nada foi descartado`, 'backup-failed');
  }

  const moved: Moved[] = [];
  const inQuarantine: { rel: string; q: string }[] = [];
  const undoAll = async (): Promise<string[]> => {
    const stuck: string[] = [];
    for (const { rel, q } of inQuarantine.reverse()) {
      if (!(await putBack(q, absOf(repo, rel)))) stuck.push(rel);
    }
    return stuck;
  };
  const fail = async (status: number, message: string, code: string): Promise<never> => {
    const stuck = await undoAll();
    if (!stuck.length) await fs.rm(quarantine, { recursive: true, force: true }).catch(() => {});
    const note = stuck.length ? ` Não consegui devolver ${stuck.join(', ')} ao lugar (o caminho foi ocupado depois): o conteúdo está em ${quarantine} e a cópia em ${backupDir}.` : '';
    if (!stuck.length) await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    throw new DiscardError(status, `${message}${note}`, code, stuck.length ? { stuck, quarantine, backup: backupDir } : {});
  };

  try {
    for (const [n, f] of files.entries()) {
      const why = await pathProblem(repo.rootReal, f.path);
      if (why) return await fail(409, `${f.path}: ${why}; nada foi descartado`, 'unsafe-path');
      const abs = absOf(repo, f.path);
      let raw: string | null = null;
      let bin: string | null = null;
      let indexBin: string | null = null;
      // Sem arquivo no disco (apagado, ou novo no índice e já removido): não há o que mover.
      if (f.work !== null) {
        const q = path.join(quarantine, String(n));
        try {
          await fs.rename(abs, q);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          return await fail(409, code === 'ENOENT' ? `${f.path} sumiu antes do descarte: nada foi descartado` : `${f.path}: não consegui mover para a quarentena (${code ?? 'erro'}): nada foi descartado`, code === 'ENOENT' ? 'changed' : 'move-failed');
        }
        {
          inQuarantine.push({ rel: f.path, q });
          let bytes: Buffer | null;
          try {
            bytes = await readNoFollow(q);
          } catch (err) {
            return await fail(409, `${f.path}: ${err instanceof DiscardError ? err.message : 'não consegui ler o arquivo movido'}; nada foi descartado`, 'unsafe-path');
          }
          if (!bytes) return await fail(409, `${f.path}: o arquivo movido não pôde ser lido; nada foi descartado`, 'changed');
          raw = rawBlobSha(bytes);
          if (raw !== expect.get(f.path)) return await fail(409, `${f.path} mudou depois da decisão (o conteúdo não é o que foi visto): nada foi descartado, peça de novo`, 'changed');
          bin = `${n}.bin`;
          const dest = path.join(backupDir, bin);
          await fs.writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
          if (!(await fs.readFile(dest)).equals(bytes)) return await fail(409, `${f.path}: a cópia de segurança gravada não confere: nada foi descartado`, 'backup-failed');
        }
      }
      if (f.stagedDiffers && f.indexBlob) {
        const blob = await gitRun(repo.rootReal, ['cat-file', 'blob', f.indexBlob], { timeout: 60_000 });
        if (!blob.ok || blob.out.length > MAX_FILE_BYTES) return await fail(409, `${f.path}: não consegui copiar o que o índice guarda: nada foi descartado`, 'backup-failed');
        indexBin = `${n}.index.bin`;
        await fs.writeFile(path.join(backupDir, indexBin), blob.out, { flag: 'wx', mode: 0o600 });
      }
      moved.push({ path: f.path, state: f.state, raw, after: null, mode: f.workMode, bin, indexBin, stagedDiffers: f.stagedDiffers });
    }

    // Antes de o git mexer: nenhum caminho pode ter sido recriado (outra conversa escrevendo) nem o estado do git ter mudado.
    for (const f of files) {
      if (f.state !== 'deleted' && (await fs.lstat(absOf(repo, f.path)).then(() => true, () => false))) {
        return await fail(409, `${f.path} foi recriado durante o descarte (outra conversa escreveu nele): nada foi descartado, peça de novo`, 'changed');
      }
    }
    const busyNow = await repoBusyReason(repo.gitDir);
    if (busyNow) return await fail(409, busyNow, 'repo-busy');

    const restore = files.filter((f) => f.state === 'modified' || f.state === 'deleted').map((f) => f.path);
    if (restore.length) {
      const r = await gitRun(repo.rootReal, ['restore', '--source=HEAD', '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: `${restore.join('\0')}\0`, timeout: 60_000 });
      if (!r.ok) return await fail(409, `o git não conseguiu restaurar (${firstLine(r)}): nada foi descartado`, 'git');
    }
    const cached = files.filter((f) => f.state === 'staged-new').map((f) => f.path);
    if (cached.length) {
      const r = await gitRun(repo.rootReal, ['rm', '-q', '--cached', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: `${cached.join('\0')}\0`, timeout: 60_000 });
      if (!r.ok) return await fail(409, `o git não conseguiu tirar do índice (${firstLine(r)}): nada foi descartado`, 'git');
    }
  } catch (err) {
    if (err instanceof DiscardError) throw err;
    return await fail(409, `o descarte falhou (${err instanceof Error ? err.message : String(err)}): nada foi descartado`, 'failed');
  }

  // Feito. O que ficou no caminho (o HEAD, ou nada) é o que o Desfazer espera encontrar.
  for (const m of moved) {
    m.after = m.state === 'modified' || m.state === 'deleted' ? await readNoFollow(absOf(repo, m.path)).then((b) => (b ? rawBlobSha(b) : null), () => null) : null;
  }
  const lines = moved.map((m, i) => `${m.bin ?? m.indexBin ?? '(sem arquivo)'}\t${m.state}\t${m.path}`);
  await fs
    .writeFile(path.join(backupDir, 'indice.txt'), `Só para leitura humana: o Desfazer do Claudio’s Club NÃO usa este arquivo (ele usa o registro assinado do servidor).\n${lines.join('\n')}\n`, { flag: 'wx', mode: 0o600 })
    .catch(() => {});
  await fs.rm(quarantine, { recursive: true, force: true }).catch(() => {});
  return { backupDir, moved };
}

export interface UndoOutcome {
  path: string;
  result: 'restored' | 'saved-beside' | 'refused';
  savedAs?: string;
  note?: string;
}

/** Grava `bytes` ao lado do arquivo, num nome que não existe (`<arquivo>.descartado`, `-2`, `-3`…), sem sobrescrever nem seguir link. */
async function saveBeside(abs: string, bytes: Buffer, mode: number): Promise<string> {
  for (let n = 1; n <= 20; n++) {
    const cand = `${abs}.descartado${n === 1 ? '' : `-${n}`}`;
    try {
      const fh = await fs.open(cand, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), mode);
      try {
        await fh.writeFile(bytes);
      } finally {
        await fh.close();
      }
      return cand;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  throw new Error('não achei nome livre para gravar ao lado');
}

/**
 * Desfaz um descarte a partir do REGISTRO assinado (caminho, hashes e modo vêm dele; nada vem de arquivo da pasta da cópia, que só dá os bytes, conferidos pelo hash do registro).
 * O arquivo só volta ao lugar se estiver como o descarte o deixou; se mudou depois, o conteúdo descartado vai ao lado como `<arquivo>.descartado` e nada é sobrescrito.
 * Quem chama já tem o lock do repositório.
 */
export async function runUndo(repo: Repo, moved: Moved[], backupDir: string): Promise<UndoOutcome[]> {
  const out: UndoOutcome[] = [];
  for (const m of moved) {
    const why = await pathProblem(repo.rootReal, m.path);
    if (why) {
      out.push({ path: m.path, result: 'refused', note: why });
      continue;
    }
    const abs = absOf(repo, m.path);
    const mode = m.mode === '100755' ? 0o755 : 0o644;
    let current: string | null;
    try {
      current = await readNoFollow(abs).then((b) => (b ? rawBlobSha(b) : null));
    } catch (err) {
      out.push({ path: m.path, result: 'refused', note: err instanceof DiscardError ? err.message : 'não consegui ler o arquivo' });
      continue;
    }
    if (m.state === 'deleted') {
      // O descarte devolveu o arquivo do HEAD; desfazer é apagá-lo de novo, e só se ainda é o do HEAD.
      if (current !== null && current === m.after) {
        await fs.unlink(abs);
        out.push({ path: m.path, result: 'restored' });
      } else if (current === null) {
        out.push({ path: m.path, result: 'restored', note: 'já estava apagado' });
      } else {
        out.push({ path: m.path, result: 'refused', note: 'o arquivo mudou depois do descarte: não apaguei' });
      }
      continue;
    }
    if (!m.bin || !m.raw) {
      out.push({ path: m.path, result: 'refused', note: 'não há cópia deste arquivo' });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(path.join(backupDir, m.bin));
    } catch {
      out.push({ path: m.path, result: 'refused', note: 'a cópia de segurança não foi encontrada' });
      continue;
    }
    if (rawBlobSha(bytes) !== m.raw) {
      out.push({ path: m.path, result: 'refused', note: 'a cópia de segurança não confere com o registro: não restaurei' });
      continue;
    }
    const asLeft = current === m.after;
    if (!asLeft) {
      const beside = await saveBeside(abs, bytes, mode);
      out.push({ path: m.path, result: 'saved-beside', savedAs: path.relative(repo.rootReal, beside).split(path.sep).join('/'), note: 'o arquivo mudou depois do descarte: não sobrescrevi' });
      continue;
    }
    const tmp = `${abs}.myco-undo-${randomBytes(4).toString('hex')}`;
    const fh = await fs.open(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), mode);
    try {
      await fh.writeFile(bytes);
    } finally {
      await fh.close();
    }
    if (current === null) {
      // Caminho vazio: `link` não sobrescreve se alguém criou algo agora.
      try {
        await fs.link(tmp, abs);
        out.push({ path: m.path, result: 'restored' });
      } catch {
        const beside = await saveBeside(abs, bytes, mode);
        out.push({ path: m.path, result: 'saved-beside', savedAs: path.relative(repo.rootReal, beside).split(path.sep).join('/'), note: 'o caminho foi ocupado agora: não sobrescrevi' });
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
    } else {
      await fs.rename(tmp, abs);
      out.push({ path: m.path, result: 'restored' });
    }
  }
  return out;
}
