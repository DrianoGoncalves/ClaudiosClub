import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { UpdateDiscarded, UpdateLocalChanges, UpdateStatus } from '../shared/model';
import { MYCO_HOME } from './config';
import { ROOT } from './root';
import { backupLocalChanges, classifyLocalChanges, discardLocalChanges, publicChanges, type ClassifiedChange } from './updateChanges';
import { UpdateBlockedError, UpdateError } from './updateError';

export { UpdateBlockedError, UpdateError };

// Atualizar o próprio Claudio’s Club pelo GitHub, por versão publicada: uma tag vX.Y.Z (o Release no GitHub).
// O que é mesclado no main não chega a ninguém até você publicar a versão. De tempos em tempos ele busca as tags
// do remoto (git fetch) e compara com a versão daqui. "Atualizar" só avança (fast-forward) até a tag, nunca mescla.
// Commit seu que a versão não tem: para e diz por quê. Arquivo rastreado mudado à mão: cada um é visto da tag (server/updateChanges.ts);
// se todos já estão na versão, o Atualizar guarda uma cópia de segurança em <MYCO_HOME>/backups/atualizar/, descarta e atualiza sozinho;
// se algum é mudança própria, para e devolve a lista, e só o "descartar e atualizar" do dono (tela) descarta também esses, com a mesma cópia.
// Arquivo não rastreado nunca é tocado. Mudou o package.json ou o lock, roda o npm install. Quem reinicia é o servidor (com o vigia, ele
// sobe de novo e refaz o build do cliente, que ficou mais velho que o código).

const MAX_COMMITS = 20;

interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

function git(root: string, args: string[], timeout = 15_000): Promise<GitResult> {
  return new Promise((resolve) =>
    execFile(
      'git',
      ['-C', root, ...args],
      // Sem senha a pedir: um remoto que exige login falha na hora, em vez de travar à espera.
      { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout).trim(), err: String(stderr).trim() || (err?.message ?? '') }),
    ),
  );
}

/** Primeira linha útil do erro do git, sem o "fatal: ". */
const gitMessage = (r: GitResult) => (r.err.split(/\r?\n/).find((l) => l.trim()) ?? 'erro desconhecido').replace(/^(fatal|error): /, '');

const unsupported = (): UpdateStatus => ({
  supported: false,
  current: null,
  latest: null,
  behind: 0,
  diverged: false,
  dirty: false,
  notes: null,
  commits: [],
  checkedAt: null,
  error: null,
});

const RELEASE = /^v\d+\.\d+\.\d+$/;

/** O remoto de onde vêm as versões: o do branch seguido, ou o origin. */
async function remoteOf(root: string): Promise<string | null> {
  const tracked = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const remotes = (await git(root, ['remote'])).out.split(/\r?\n/).filter(Boolean);
  const fromUpstream = tracked.ok ? remotes.find((r) => tracked.out.startsWith(`${r}/`)) : undefined;
  return fromUpstream ?? (remotes.includes('origin') ? 'origin' : (remotes[0] ?? null));
}

/** A versão daqui: a última tag de versão no histórico, ou a do package.json (antes da primeira tag). */
async function currentVersion(root: string): Promise<string | null> {
  const described = await git(root, ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', 'HEAD']);
  if (described.ok && described.out) return described.out;
  const pkg = await fs.readFile(path.join(root, 'package.json'), 'utf8').then((t) => JSON.parse(t) as { version?: string }, () => null);
  return pkg?.version ? `v${pkg.version}` : null;
}

/** O texto da tag anotada (as notas da versão); tag leve não tem. */
async function tagNotes(root: string, tag: string): Promise<string | null> {
  const r = await git(root, ['for-each-ref', `refs/tags/${tag}`, '--format=%(objecttype)%00%(contents:subject)%00%(contents:body)']);
  const [type, subject = '', body = ''] = r.out.split('\0');
  if (type !== 'tag') return null;
  return [subject.trim(), body.trim()].filter(Boolean).join('\n\n') || null;
}

/** Lê a versão daqui contra a mais nova publicada; com `fetch`, busca as tags antes (rede). */
export async function readUpdateStatus(root = ROOT, opts: { fetch: boolean } = { fetch: true }): Promise<UpdateStatus> {
  const isRepo = await fs.stat(path.join(root, '.git')).then(() => true, () => false);
  if (!isRepo) return unsupported();
  const remote = await remoteOf(root);
  if (!remote) return unsupported();

  const fetched = opts.fetch ? await git(root, ['fetch', '--quiet', '--tags', remote], 60_000) : null;
  const [tags, status, current] = await Promise.all([
    git(root, ['tag', '--list', 'v*', '--sort=-v:refname']),
    git(root, ['status', '--porcelain', '--untracked-files=no']),
    currentVersion(root),
  ]);
  const latest = tags.out.split(/\r?\n/).find((t) => RELEASE.test(t)) ?? null;
  const base = {
    ...unsupported(),
    supported: true,
    current,
    latest,
    dirty: status.ok && status.out.length > 0,
    checkedAt: new Date().toISOString(),
    error: fetched && !fetched.ok ? gitMessage(fetched) : null,
  };
  if (!latest) return base;

  const [count, log, contained, notes] = await Promise.all([
    git(root, ['rev-list', '--count', `HEAD..${latest}`]),
    git(root, ['log', `--max-count=${MAX_COMMITS}`, '--format=%h%x09%cI%x09%s', `HEAD..${latest}`]),
    git(root, ['merge-base', '--is-ancestor', 'HEAD', latest]),
    tagNotes(root, latest),
  ]);
  const behind = Number(count.out) || 0;
  return {
    ...base,
    behind,
    // Tem coisa nova na versão, mas este código não está no caminho dela: não dá para só avançar.
    diverged: behind > 0 && !contained.ok,
    notes: behind > 0 ? notes : null,
    commits: log.out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash = '', at = '', ...subject] = line.split('\t');
        return { hash, at, subject: subject.join('\t') };
      }),
  };
}

export interface UpdateResult {
  from: string;
  to: string;
  /** Rodou o npm install (as dependências mudaram). */
  installed: boolean;
  /** O que foi descartado (com cópia de segurança) para poder atualizar; ausente quando não havia mudança local. */
  discarded?: UpdateDiscarded;
}

export interface ApplyOptions {
  /** Onde ficam as cópias de segurança (padrão: `<MYCO_HOME>/backups/atualizar`). */
  backupRoot?: string;
  /** Uma linha no log do Atualizar (padrão: console.log). */
  log?: (line: string) => void;
  /**
   * "Descartar e atualizar" do dono: descarta também as mudanças próprias. `paths` é a lista que ele viu; se a de agora for outra, nada é descartado
   * (volta a lista nova). Só quem confere `fromBrowser` (SelfUpdater.discardAndApply) passa isto.
   */
  discardOwn?: { paths: string[] };
}

/** Onde ficam as cópias de segurança do Atualizar: dentro de `<MYCO_HOME>/backups`, que a conversa de funcionário não lê nem grava (Claude: deny em server/staff/ficha.ts; Codex: `codexDenyPaths`). */
export const defaultBackupRoot = () => path.join(MYCO_HOME, 'backups', 'atualizar');

function npmInstall(root: string): Promise<GitResult> {
  const win = process.platform === 'win32';
  return new Promise((resolve) =>
    execFile(
      'npm',
      ['install', '--no-audit', '--no-fund'],
      { cwd: root, windowsHide: true, timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024, shell: win },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout).trim(), err: String(stderr).trim() || (err?.message ?? '') }),
    ),
  );
}

const listNames = (files: { path: string }[], max = 8) => files.slice(0, max).map((f) => f.path).join(', ') + (files.length > max ? ` e mais ${files.length - max}` : '');

/**
 * Mudança local antes de avançar: classifica contra a versão de destino, e descarta (com a cópia de segurança antes) o que pode. Tudo "já está na
 * versão": descarta sozinho. Com mudança própria: só com `discardOwn` (o "descartar e atualizar" do dono); senão `UpdateBlockedError` com a lista.
 */
async function discardForUpdate(root: string, target: string, backupRoot: string, log: (line: string) => void, discardOwn?: { paths: string[] }): Promise<UpdateDiscarded> {
  const c = await classifyLocalChanges(root, target);
  if (!c.files.length) throw new UpdateError('o git vê arquivos do Claudio’s Club mudados que não consegui listar: guarde ou desfaça (git stash) e tente de novo');
  const view = publicChanges(c, backupRoot);
  if (discardOwn) {
    const seen = new Set(discardOwn.paths);
    if (seen.size !== c.files.length || c.files.some((f) => !seen.has(f.path))) {
      throw new UpdateBlockedError('a lista de arquivos mudados mudou desde que você a viu: confira de novo antes de descartar', view);
    }
    const stuck = c.files.filter((f) => f.why === 'unsupported');
    if (stuck.length) {
      throw new UpdateBlockedError(`o Atualizar não descarta ${listNames(stuck)} (${stuck[0]!.reason}): resolva no terminal (git stash) e tente de novo`, view);
    }
  } else {
    const own = c.files.filter((f) => f.kind === 'own');
    if (own.length) {
      throw new UpdateBlockedError(
        `há ${own.length} arquivo(s) mudado(s) à mão que a ${target} não tem (${listNames(own)}): veja a lista e escolha “descartar e atualizar” (a cópia de segurança fica em ${backupRoot}) ou guarde com git stash`,
        view,
      );
    }
  }
  const chosen: ClassifiedChange[] = c.files;
  const dir = await backupLocalChanges(root, c, chosen, backupRoot);
  await discardLocalChanges(root, c, chosen, dir);
  const own = chosen.filter((f) => f.kind === 'own');
  const integrated = chosen.filter((f) => f.kind === 'integrated');
  if (integrated.length) log(`[atualizar] descartei ${integrated.length} arquivo(s) que já estão na ${target}: ${listNames(integrated, Infinity)}; cópia de segurança em ${dir}`);
  if (own.length) log(`[atualizar] descartei por pedido do dono ${own.length} arquivo(s) de mudança própria, que a ${target} não tem: ${listNames(own, Infinity)}; cópia de segurança em ${dir}`);
  return { files: chosen.map((f) => f.path), own: own.map((f) => f.path), backup: dir };
}

/** Busca, avança até a versão mais nova (só fast-forward) e, se as dependências mudaram, instala. */
export async function applyUpdate(root = ROOT, install = npmInstall, opts: ApplyOptions = {}): Promise<UpdateResult> {
  const s = await readUpdateStatus(root);
  if (!s.supported) throw new UpdateError('o Claudio’s Club não está num clone git do GitHub');
  if (s.error) throw new UpdateError(`não consegui buscar as versões: ${s.error}`);
  if (!s.latest || s.behind === 0) throw new UpdateError('já está na versão mais nova');
  if (s.diverged) throw new UpdateError(`este código tem commits que a ${s.latest} não tem: atualize pelo terminal (git merge ${s.latest})`);
  const backupRoot = opts.backupRoot ?? defaultBackupRoot();
  const discarded = s.dirty ? await discardForUpdate(root, s.latest, backupRoot, opts.log ?? ((line) => console.log(line)), opts.discardOwn) : undefined;

  const from = s.current ?? (await git(root, ['rev-parse', '--short', 'HEAD'])).out;
  const changed = await git(root, ['diff', '--name-only', 'HEAD', s.latest, '--', 'package.json', 'package-lock.json']);
  const merged = await git(root, ['merge', '--ff-only', '--quiet', s.latest], 60_000);
  if (!merged.ok) {
    throw new UpdateError(`o git não conseguiu avançar: ${gitMessage(merged)}${discarded ? ` (os arquivos descartados estão na cópia de segurança em ${discarded.backup})` : ''}`);
  }
  const to = s.latest;

  const needsInstall = changed.ok && changed.out.length > 0;
  if (needsInstall) {
    const r = await install(root);
    if (!r.ok) throw new UpdateError(`o código foi atualizado (${from} → ${to}), mas o npm install falhou: rode npm run setup no terminal`);
  }
  return { from, to, installed: needsInstall, ...(discarded && { discarded }) };
}

/**
 * Status guardado para o quadro: busca no remoto ao subir e a cada 6 h; "procurar agora" busca de novo, no
 * máximo uma vez por minuto. A parte local (mudado à mão, atrás, commits, notas) é relida a cada pedido, sem rede;
 * o erro e a hora ("verificado há") são sempre os da última busca no remoto. Um pedido por vez (fetch e
 * atualização não se cruzam).
 */
export class SelfUpdater {
  private status: UpdateStatus | null = null;
  private running: Promise<unknown> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private onFetched: ((status: UpdateStatus) => void) | null = null;

  constructor(
    private readonly root = ROOT,
    private readonly every = 6 * 60 * 60_000,
    private readonly opts: Pick<ApplyOptions, 'backupRoot' | 'log'> = {},
  ) {}

  start(delay = 15_000) {
    const tick = () => void this.check(true).catch(() => {});
    setTimeout(tick, delay).unref();
    this.timer = setInterval(tick, this.every);
    this.timer.unref();
  }

  /** Avisa `listener` a cada busca no remoto que terminou (ao subir, a cada 6 h e no "procurar agora"): quem decide atualizar sozinho (server/applyWhenFree.ts) reage aqui. Não segura a trava. */
  onChecked(listener: (status: UpdateStatus) => void): void {
    this.onFetched = listener;
  }

  async check(fresh = false): Promise<UpdateStatus> {
    const age = this.status?.checkedAt ? Date.now() - Date.parse(this.status.checkedAt) : Infinity;
    const guardado = this.status;
    // Com uma busca ou atualização em andamento, não espera por ela: vai o guardado.
    if (guardado && (!fresh || age < 60_000)) return this.running ? guardado : this.exclusive(async () => (await this.readLocal()) ?? guardado);
    // Servidor recém-subido, sem status guardado e sem "procurar agora": responde com a parte local (sem rede) em vez de esperar o `git fetch` da subida (até 60 s;
    // no log, GET /api/update em 30 s logo depois de cada reinício). A busca no remoto segue no `start`, e a leitura seguinte já vem com ela. `checkedAt` vazio:
    // ainda não houve busca no remoto.
    if (!guardado && !fresh) return { ...(await readUpdateStatus(this.root, { fetch: false })), checkedAt: null };
    const got = await this.exclusive(async () => (this.status = await readUpdateStatus(this.root)));
    try {
      this.onFetched?.(got);
    } catch {
      /* o ouvinte cuida dos próprios erros */
    }
    return got;
  }

  async apply(): Promise<UpdateResult> {
    return this.exclusive(async () => {
      try {
        return await applyUpdate(this.root, npmInstall, this.opts);
      } finally {
        await this.readLocal();
      }
    });
  }

  /**
   * "Descartar e atualizar": descarta também as mudanças próprias, com a mesma cópia de segurança. Só a tela do dono (`fromBrowser`; a rota confere
   * de novo). `paths` são os arquivos que o dono viu: se a lista de agora for outra, nada é descartado.
   */
  async discardAndApply(fromBrowser: boolean, paths: string[]): Promise<UpdateResult> {
    if (!fromBrowser) throw new UpdateError('só pelo Claudio’s Club');
    return this.exclusive(async () => {
      try {
        return await applyUpdate(this.root, npmInstall, { ...this.opts, discardOwn: { paths } });
      } finally {
        await this.readLocal();
      }
    });
  }

  /** Os arquivos mudados à mão, classificados contra a versão de destino. Sem rede; sob demanda da tela (não é polling: custa uns 7 processos git). */
  async changes(): Promise<UpdateLocalChanges> {
    return this.exclusive(async () => {
      const backupRoot = this.opts.backupRoot ?? defaultBackupRoot();
      const s = await readUpdateStatus(this.root, { fetch: false });
      if (!s.supported || !s.latest || !s.dirty) return publicChanges(null, backupRoot, s.latest);
      return publicChanges(await classifyLocalChanges(this.root, s.latest), backupRoot);
    });
  }

  /**
   * Relê só a parte local (sem rede). Com status guardado, mantém dele o erro e a hora da última busca no remoto.
   * Se a leitura falhar, devolve o guardado.
   */
  private async readLocal(): Promise<UpdateStatus | null> {
    const guardado = this.status;
    const local = await readUpdateStatus(this.root, { fetch: false }).catch(() => null);
    if (!local) return guardado;
    return (this.status = guardado ? { ...local, error: guardado.error, checkedAt: guardado.checkedAt } : local);
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    while (this.running) await this.running.catch(() => {});
    const p = fn();
    this.running = p;
    try {
      return await p;
    } finally {
      this.running = null;
    }
  }
}
