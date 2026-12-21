import { execFile } from 'node:child_process';
import { chmodSync, constants as fsc, mkdirSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UpdateLocalChange, UpdateLocalChanges } from '../shared/model';
import { UpdateError } from './updateError';

// Mudança local no código do Claudio’s Club na hora de Atualizar (server/selfUpdate.ts). Em vez de recusar por qualquer arquivo
// rastreado mexido, cada um é visto da versão de destino (a tag que o servidor escolhe, nunca o cliente):
//   - "já está no destino" (`integrated`): o conteúdo daqui é igual a alguma versão do arquivo entre o HEAD e a tag, OU o merge de 3
//     vias (base = HEAD, nosso = tag, deles = o arquivo daqui) dá exatamente o arquivo da tag, sem conflito;
//   - "mudança própria" (`own`): qualquer outro caso, inclusive conflito no merge, mudança de modo, arquivo novo, link, renomeado.
// A comparação é por blob (hash do conteúdo como o git guardaria), nunca por data ou tamanho. Só entram os arquivos RASTREADOS que
// `git diff-index HEAD` lista: o que não é rastreado ou está ignorado nunca é lido, copiado nem apagado.
//
// Descartar é sempre: cópia de segurança primeiro (patch + os arquivos, com HEAD e destino, em <MYCO_HOME>/backups/atualizar/), conferência
// de que nada mudou desde a cópia, e só então `git restore` dos caminhos da lista (pathspec literal, sem glob). Cópia que falha = nada descartado.
// Caminho com link simbólico, com `..`, absoluto ou fora da pasta do Club é recusado na classificação, na cópia e no descarte.
//
// Custo (SPEC, "Desempenho"): é uma ação do dono, não polling. Fixo: ~7 processos git (diff-index, rev-parse, 2 ls-tree, rev-list, cat-file,
// hash-object); o merge de 3 vias roda só nos arquivos que a versão mexe e que o histórico não resolveu, 4 por vez.

const RELEASE = /^v\d+\.\d+\.\d+$/;
const REGULAR_MODE = /^100(?:644|755)$/;
/** Teto de pares (commit, arquivo) conferidos no histórico; acima disso vale só "igual ao destino" e o merge (menos descarte, nunca mais). */
const MAX_PAIRS = 200_000;
const MERGE_CONCURRENCY = 4;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

export interface Run {
  ok: boolean;
  /** Código de saída; -1 quando o processo nem rodou (ou estourou o prazo). */
  code: number;
  out: Buffer;
  err: string;
}

/**
 * O git em `root`, com saída em bytes e a entrada pelo stdin. `GIT_LITERAL_PATHSPECS`: caminho é caminho (sem glob nem `:(magic)`): um arquivo
 * chamado `*.ts` não leva os outros junto.
 */
export function gitRun(root: string, args: string[], opts: { input?: string | Buffer; timeout?: number; literal?: boolean } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['-C', root, ...args],
      {
        encoding: 'buffer',
        windowsHide: true,
        timeout: opts.timeout ?? 30_000,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: opts.literal === false ? '0' : '1' },
      },
      (err, stdout, stderr) => {
        const code = !err ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : -1;
        resolve({ ok: !err, code, out: stdout, err: stderr.toString('utf8').trim() || (err?.message ?? '') });
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });
}

export const firstLine = (r: Run) => (r.err.split(/\r?\n/).find((l) => l.trim()) ?? 'erro desconhecido').replace(/^(fatal|error): /, '');

export function must(r: Run, what: string): Run {
  if (!r.ok) throw new UpdateError(`${what}: ${firstLine(r)}`);
  return r;
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface RawEntry {
  path: string;
  oldMode: string;
  newMode: string;
  status: string;
}

/** `git diff-index --raw -z --no-renames HEAD`: `:<modo antigo> <modo novo> <sha> <sha> <status>\0<caminho>\0`. */
export function parseDiffIndex(out: Buffer): RawEntry[] {
  const tokens = out.toString('utf8').split('\0');
  const entries: RawEntry[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(tokens[i]!);
    if (!m) throw new UpdateError('o git devolveu a lista de mudanças num formato que não conheço');
    entries.push({ oldMode: m[1]!, newMode: m[2]!, status: m[3]!, path: tokens[i + 1]! });
  }
  return entries;
}

/** Por que o caminho não é seguro (link simbólico, fora da pasta, fora do padrão); null quando é. O que não existe (arquivo apagado) é seguro. */
export async function unsafePathReason(rootReal: string, rel: string): Promise<string | null> {
  if (!rel || /[\n\r\0\\]/.test(rel) || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return 'o nome do caminho foge do padrão';
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git')) return 'o caminho sai da pasta do Club ou entra na .git';
  let cur = rootReal;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      return 'não consegui ler o caminho';
    }
    if (st.isSymbolicLink()) return 'o caminho passa por um link simbólico: não mexo';
    if (i < parts.length - 1 && !st.isDirectory()) return 'o caminho passa por algo que não é pasta';
    if (i === parts.length - 1 && !st.isFile()) return 'não é um arquivo comum';
  }
  return null;
}

/** Os bytes do arquivo daqui, sem seguir link no último componente. */
export async function readRegular(abs: string): Promise<Buffer> {
  const fh = await fs.open(abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('não é um arquivo comum');
    if (st.size > MAX_FILE_BYTES) throw new Error('arquivo grande demais para a cópia de segurança');
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

/** modo e blob de cada caminho pedido, numa árvore (`ls-tree -r` inteiro: um processo, sem limite de argumentos). */
export async function treeEntries(root: string, commit: string, wanted: Set<string>): Promise<Map<string, { mode: string; sha: string }>> {
  const r = must(await gitRun(root, ['ls-tree', '-r', '-z', '--full-tree', commit], { timeout: 60_000 }), 'não consegui ler a árvore do git');
  const map = new Map<string, { mode: string; sha: string }>();
  for (const rec of r.out.toString('utf8').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const p = rec.slice(tab + 1);
    if (!wanted.has(p)) continue;
    const [mode = '', , sha = ''] = rec.slice(0, tab).split(' ');
    map.set(p, { mode, sha });
  }
  return map;
}

/** Hash do conteúdo daqui como o git guardaria (com as regras de fim de linha do repositório). Não grava nada no repositório. */
export async function hashLocal(root: string, paths: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!paths.length) return map;
  const r = must(await gitRun(root, ['hash-object', '--stdin-paths'], { input: `${paths.join('\n')}\n`, timeout: 60_000 }), 'não consegui comparar os arquivos');
  const lines = r.out.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length !== paths.length) throw new UpdateError('não consegui comparar os arquivos: o git devolveu menos hashes do que pedi');
  paths.forEach((p, i) => map.set(p, lines[i]!));
  return map;
}

/**
 * Para cada caminho, os conteúdos (blobs; null = arquivo ausente) que ele teve em cada commit de HEAD..destino que o tocou, mais o do destino.
 * `--full-history`: nenhum lado de merge fica de fora.
 */
async function historyVersions(root: string, head: string, dest: string, paths: string[], destBlobs: Map<string, string | null>): Promise<Map<string, Set<string | null>>> {
  const versions = new Map<string, Set<string | null>>(paths.map((p) => [p, new Set<string | null>([destBlobs.get(p) ?? null])]));
  if (!paths.length) return versions;
  const listed = must(await gitRun(root, ['rev-list', '--full-history', '--stdin'], { input: `^${head}\n${dest}\n--\n${paths.join('\n')}\n`, timeout: 60_000 }), 'não consegui ler o histórico até a versão');
  const commits = listed.out.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  if (commits.length * paths.length > MAX_PAIRS) return versions;
  const pairs: { path: string; spec: string }[] = [];
  for (const c of commits) for (const p of paths) pairs.push({ path: p, spec: `${c}:${p}` });
  if (!pairs.length) return versions;
  const checked = must(await gitRun(root, ['cat-file', '--batch-check'], { input: `${pairs.map((x) => x.spec).join('\n')}\n`, timeout: 120_000 }), 'não consegui ler as versões do arquivo no histórico');
  const lines = checked.out.toString('utf8').split('\n');
  pairs.forEach((x, i) => {
    const line = lines[i] ?? '';
    const m = /^([0-9a-f]{40,64}) blob \d+$/.exec(line);
    if (m) versions.get(x.path)!.add(m[1]!);
    else if (line.endsWith(' missing')) versions.get(x.path)!.add(null);
  });
  return versions;
}

async function blobBytes(root: string, sha: string): Promise<Buffer> {
  return must(await gitRun(root, ['cat-file', 'blob', sha], { timeout: 60_000 }), 'não consegui ler o arquivo no git').out;
}

/** O merge de 3 vias (base = HEAD, nosso = destino, deles = o arquivo daqui): `merge` se dá exatamente o destino, `conflict` se conflita, `differs` no resto (inclusive binário). */
async function mergeVerdict(root: string, headBlob: string, destBlob: string, local: Buffer): Promise<'merge' | 'conflict' | 'differs'> {
  const [base, ours] = await Promise.all([blobBytes(root, headBlob), blobBytes(root, destBlob)]);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-merge-'));
  try {
    const f = (n: string) => path.join(tmp, n);
    await Promise.all([fs.writeFile(f('ours'), ours), fs.writeFile(f('base'), base), fs.writeFile(f('theirs'), local)]);
    const r = await gitRun(root, ['merge-file', '-p', '-L', 'destino', '-L', 'base', '-L', 'local', f('ours'), f('base'), f('theirs')]);
    if (r.code === 0) return r.out.equals(ours) ? 'merge' : 'differs';
    // 1 a 254: número de conflitos; 255 (ou sem processo): erro, como arquivo binário.
    return r.code > 0 && r.code < 255 ? 'conflict' : 'differs';
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Uma mudança classificada, com o hash do conteúdo daqui (para conferir antes de descartar). */
export interface ClassifiedChange extends UpdateLocalChange {
  blob: string | null;
}

export interface Classification {
  /** A versão de destino (a tag). */
  target: string;
  /** O commit daqui (completo) e o da tag. */
  head: string;
  targetCommit: string;
  files: ClassifiedChange[];
}

/** Cria (se faltar) `<home>/backups` com modo 0700, antes de qualquer conversa de funcionário: o Codex só nega a pasta que existe na partida. */
export function ensureBackupsDir(home: string): string {
  const dir = path.join(home, 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

/** O que `git status` chama de mudado à mão, em relação à versão `target` (uma tag vX.Y.Z; o chamador é o servidor, nunca uma entrada de fora). */
export async function classifyLocalChanges(root: string, target: string): Promise<Classification> {
  if (!RELEASE.test(target)) throw new UpdateError('versão de destino inválida');
  const destR = await gitRun(root, ['rev-parse', '--verify', `refs/tags/${target}^{commit}`]);
  return classifyAgainst(root, must(destR, `não achei a ${target} no git`).out.toString('utf8').trim(), target);
}

/**
 * A mesma classificação contra um commit de destino que o CHAMADOR (o servidor) já resolveu; `label` é o nome dele nas frases. `only` limita a
 * lista aos caminhos dados (pathspec literal): o descarte de funcionário (server/discard/) olha só os arquivos do pedido.
 */
export async function classifyAgainst(root: string, targetCommit: string, target: string, only?: string[]): Promise<Classification> {
  const head = must(await gitRun(root, ['rev-parse', '--verify', 'HEAD^{commit}']), 'não consegui ler o commit daqui').out.toString('utf8').trim();

  await gitRun(root, ['update-index', '-q', '--refresh']);
  const raw = parseDiffIndex(must(await gitRun(root, ['diff-index', '--raw', '-z', '--no-renames', '--no-abbrev', 'HEAD', '--', ...(only ?? [])]), 'não consegui listar as mudanças').out).sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  if (!raw.length) return { target, head, targetCommit, files: [] };

  const rootReal = await fs.realpath(root);
  const unsafe = new Map<string, string>();
  await mapLimit(raw, 8, async (e) => {
    const why = await unsafePathReason(rootReal, e.path);
    if (why) unsafe.set(e.path, why);
  });

  const wanted = new Set(raw.map((e) => e.path));
  const [headTree, destTree] = await Promise.all([treeEntries(root, head, wanted), treeEntries(root, targetCommit, wanted)]);
  const supported = raw.filter((e) => !unsafe.has(e.path) && (e.status === 'M' || e.status === 'D') && REGULAR_MODE.test(e.oldMode) && (e.status === 'D' || REGULAR_MODE.test(e.newMode)));
  const present = supported.filter((e) => e.status === 'M').map((e) => e.path);
  const destBlobs = new Map(supported.map((e) => [e.path, destTree.get(e.path)?.sha ?? null]));
  const [hashes, versions] = await Promise.all([
    hashLocal(root, present),
    historyVersions(root, head, targetCommit, supported.map((e) => e.path), destBlobs),
  ]);
  const supportedSet = new Set(supported.map((e) => e.path));

  const files = await mapLimit(raw, MERGE_CONCURRENCY, async (e): Promise<ClassifiedChange> => {
    const headBlob = headTree.get(e.path)?.sha ?? null;
    const destBlob = destTree.get(e.path)?.sha ?? null;
    const touched = headBlob !== destBlob;
    const state: ClassifiedChange['state'] = e.status === 'M' ? 'modified' : e.status === 'D' ? 'deleted' : 'other';
    const out = (kind: 'integrated' | 'own', why: ClassifiedChange['why'], reason: string, blob: string | null = null): ClassifiedChange => ({ path: e.path, state, kind, why, reason, touched, blob });

    if (!supportedSet.has(e.path)) {
      const reason =
        unsafe.get(e.path) ??
        (e.status === 'A'
          ? 'arquivo novo que ainda não está em nenhuma versão'
          : e.status === 'T'
            ? 'o tipo do arquivo mudou (link, pasta ou arquivo comum)'
            : e.status === 'U'
              ? 'arquivo em conflito de merge'
              : !REGULAR_MODE.test(e.oldMode)
                ? 'link simbólico ou submódulo'
                : 'tipo de mudança que o Atualizar não descarta');
      return out('own', 'unsupported', reason);
    }

    const local = e.status === 'M' ? (hashes.get(e.path) ?? null) : null;
    const modeChanged = e.status === 'M' && e.newMode !== e.oldMode;
    if (modeChanged && destTree.get(e.path)?.mode !== e.newMode) {
      return out('own', 'differs', `o modo do arquivo (executável) mudou aqui e a ${target} não tem essa mudança`, local);
    }
    if (versions.get(e.path)?.has(local)) return out('integrated', 'history', `o arquivo daqui é igual a uma versão dele que já está na ${target}`, local);
    if (e.status === 'M' && local && headBlob && destBlob && headBlob !== destBlob) {
      try {
        const verdict = await mergeVerdict(root, headBlob, destBlob, await readRegular(path.join(rootReal, ...e.path.split('/'))));
        if (verdict === 'merge') return out('integrated', 'merge', `a ${target} já traz essa mudança (o merge dá exatamente o arquivo dela)`, local);
        if (verdict === 'conflict') return out('own', 'conflict', `conflita com o que a ${target} mudou neste arquivo`, local);
      } catch {
        // Não deu para conferir: na dúvida, é mudança própria.
      }
    }
    const reason =
      e.status === 'D'
        ? `arquivo apagado aqui, e a ${target} ainda o tem`
        : touched
          ? `tem mudanças que a ${target} não tem`
          : `mudança sua que a ${target} não tem (a versão não mexe neste arquivo)`;
    return out('own', 'differs', reason, local);
  });
  return { target, head, targetCommit, files };
}

/** A lista como a API devolve (sem o hash interno). */
export function publicChanges(c: Classification | null, backupRoot: string, target: string | null = c?.target ?? null): UpdateLocalChanges {
  const files = (c?.files ?? []).map(({ blob: _blob, ...f }) => f);
  return { target, head: c ? c.head.slice(0, 7) : null, files, allIntegrated: files.length > 0 && files.every((f) => f.kind === 'integrated'), backupRoot };
}

const pad = (n: number) => String(n).padStart(2, '0');
const stampOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;

/**
 * Cópia de segurança de `files` antes de descartar: `patch.diff` (git diff --binary contra o HEAD), `files/<caminho>` (o conteúdo daqui, byte a byte) e
 * `meta.json` (HEAD, destino, o que cada arquivo era). Pasta nova a cada vez (nunca sobrescreve), modo 0700 (arquivos 0600). Devolve a pasta.
 * Qualquer falha apaga o que foi gravado e vira `UpdateError`: o chamador não descarta nada.
 */
export async function backupLocalChanges(root: string, c: Classification, files: ClassifiedChange[], backupRoot: string, now = new Date()): Promise<string> {
  let dir: string | null = null;
  try {
    await fs.mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const base = `${stampOf(now)}-${c.head.slice(0, 7)}-${c.target}`;
    for (let n = 1; n <= 50 && !dir; n++) {
      const cand = path.join(backupRoot, n === 1 ? base : `${base}-${n}`);
      try {
        await fs.mkdir(cand, { mode: 0o700 });
        dir = cand;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    if (!dir) throw new Error('não achei um nome livre para a pasta da cópia');
    const rootReal = await fs.realpath(root);
    const filesDir = path.join(dir, 'files');
    await fs.mkdir(filesDir, { mode: 0o700 });
    for (const f of files) {
      const why = await unsafePathReason(rootReal, f.path);
      if (why) throw new Error(`${f.path}: ${why}`);
      if (f.state !== 'modified') continue;
      const bytes = await readRegular(path.join(rootReal, ...f.path.split('/')));
      const dest = path.join(filesDir, ...f.path.split('/'));
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await fs.writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
      if (!(await fs.readFile(dest)).equals(bytes)) throw new Error(`${f.path}: a cópia gravada não confere com o arquivo`);
    }
    // O patch em lotes (linha de comando curta no Windows); patches em sequência continuam válidos.
    const chunks: Buffer[] = [];
    const paths = files.map((f) => f.path);
    for (let i = 0; i < paths.length; i += 50) {
      const r = await gitRun(root, ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', 'HEAD', '--', ...paths.slice(i, i + 50)], { timeout: 60_000 });
      if (!r.ok) throw new Error(`git diff: ${firstLine(r)}`);
      chunks.push(r.out);
    }
    await fs.writeFile(path.join(dir, 'patch.diff'), Buffer.concat(chunks), { flag: 'wx', mode: 0o600 });
    const meta = {
      createdAt: now.toISOString(),
      root: rootReal,
      head: c.head,
      target: c.target,
      targetCommit: c.targetCommit,
      files: files.map((f) => ({ path: f.path, state: f.state, kind: f.kind, why: f.why, reason: f.reason, blob: f.blob })),
    };
    await fs.writeFile(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return dir;
  } catch (e) {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new UpdateError(`a cópia de segurança falhou (${e instanceof Error ? e.message : String(e)}): não descartei nada`);
  }
}

/**
 * Descarta `files` (volta ao HEAD, no índice e no disco), só depois de conferir que nada mudou desde a classificação e a cópia: o HEAD é o mesmo,
 * os caminhos seguem seguros e o conteúdo daqui tem o mesmo hash. Só mexe nos caminhos da lista (pathspec literal); arquivo não rastreado ou
 * ignorado nunca entra.
 */
export async function discardLocalChanges(root: string, c: Classification, files: ClassifiedChange[], backupDir: string): Promise<void> {
  const head = must(await gitRun(root, ['rev-parse', '--verify', 'HEAD^{commit}']), 'não consegui ler o commit daqui').out.toString('utf8').trim();
  if (head !== c.head) throw new UpdateError('o código mudou durante o Atualizar (outro commit): não descartei nada, tente de novo');
  const rootReal = await fs.realpath(root);
  for (const f of files) {
    const why = await unsafePathReason(rootReal, f.path);
    if (why) throw new UpdateError(`${f.path}: ${why}; não descartei nada`);
    if (f.state === 'deleted' && (await fs.lstat(path.join(rootReal, ...f.path.split('/'))).then(() => true, () => false))) {
      throw new UpdateError(`${f.path} voltou a existir depois da cópia de segurança: não descartei nada, tente de novo`);
    }
  }
  const present = files.filter((f) => f.state === 'modified').map((f) => f.path);
  const now = await hashLocal(root, present);
  for (const p of present) {
    if (now.get(p) !== files.find((f) => f.path === p)!.blob) throw new UpdateError(`${p} mudou depois da cópia de segurança: não descartei nada, tente de novo`);
  }
  const r = await gitRun(root, ['restore', '--source=HEAD', '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], {
    input: `${files.map((f) => f.path).join('\0')}\0`,
    timeout: 60_000,
  });
  if (!r.ok) throw new UpdateError(`o git não conseguiu descartar (${firstLine(r)}); a cópia de segurança está em ${backupDir}`);
}
