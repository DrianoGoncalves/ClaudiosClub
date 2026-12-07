import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { CiStatus, GithubCiView } from '../shared/ci';
import type { GitRun } from './autoCommit';
import { writeAtomic } from './atomicWrite';
import { assertSafeConfig, GitMcpError, isProtectedBranch, isTransientGitError, validBranchName, withNetworkRetry, type RetryOptions } from './staff/gitSafe';

// Depois de uma mescla no branch atual do projeto marcado para usar o CI do GitHub (server/githubCiSetting.ts): o Club empurra o branch (`git push origin <branch>`, sem force, nunca main, master nem
// o branch padrão do origin, no máximo um push a cada `PUSH_WINDOW_MS`) e acompanha o CI daquele commit pelo adaptador do GitHub (server/ciStatus.ts). Tudo em segundo plano: a mescla e a fila nunca
// esperam o push. Recusa que repetir não muda (não fast-forward, sem origin, sem credencial, branch protegido) não é repetida: vira aviso na Caixa do dono (uma vez por motivo a cada
// `TOLD_TTL_MS`). Falha de rede passa por `withNetworkRetry` (backoff exponencial com jitter e disjuntor) e, esgotada, o push fica pendente para a próxima janela. CI vermelho vira aviso com o
// link da checagem que falhou e os cards mesclados desde o último verde. Nada de token, URL com credencial ou saída crua do git em aviso ou log. O estado (pendente, commit em acompanhamento, último
// verde, cards) fica em `<stateDir>/<projeto>.json` e sobrevive ao reinício; fora do repositório, o agente não o grava.

/** No máximo um push por projeto a cada isto: as mesclas da janela viram um push só. */
export const PUSH_WINDOW_MS = 10 * 60_000;
/** O commit empurrado sem nenhuma checagem depois disto: sem CI para o branch (aviso uma vez). */
export const NO_CI_MS = 15 * 60_000;
/** Checagem que existe e não termina depois disto: aviso de CI parado. */
export const STUCK_MS = 90 * 60_000;
/** O mesmo motivo de aviso não se repete antes disto. */
const TOLD_TTL_MS = 6 * 60 * 60_000;
/** Os cards lembrados desde o último verde. */
const CARDS_MAX = 50;
const NOTICE_MAX = 480;
const SHA = /^[0-9a-f]{40}$/;

const Rec = z.object({
  v: z.literal(1),
  pending: z.object({ since: z.string(), base: z.string() }).optional(),
  lastPushAt: z.string().optional(),
  watching: z.object({ sha: z.string().regex(SHA), branch: z.string(), since: z.string() }).optional(),
  lastGreen: z.string().regex(SHA).optional(),
  cards: z.array(z.object({ id: z.string().nullable(), title: z.string().max(200), at: z.string() })).max(CARDS_MAX).default([]),
  told: z.record(z.string(), z.string()).default({}),
});
type Rec = z.infer<typeof Rec>;

/** Uma mescla que entrou no principal (ver `TaskService.finishMerge`). `taskId` null: a mescla da pasta de trabalho inteira, sem card. */
export interface MergedInfo {
  base: string;
  sha: string;
  taskId: string | null;
  title: string;
}

export interface CiPushDeps {
  stateDir: string;
  /** A marca "Usar o CI do GitHub" do projeto. Não lança. */
  enabled: (projectId: string) => Promise<boolean>;
  projectPath: (projectId: string) => Promise<string | null>;
  /** O `owner/repo` do origin do projeto (só GitHub); null = sem origin no GitHub. */
  repoOf: (projectId: string) => Promise<{ owner: string; repo: string } | null>;
  /** O branch padrão do origin (protegido, como main e master); null = não sei. */
  defaultBranch: (projectId: string) => Promise<string | null>;
  /** O git sem hooks do projeto e com ambiente controlado (ver `createSafeTools`). */
  git: GitRun;
  /** O CI de um commit pelo adaptador do GitHub (`CiService.commit`): nunca lança. */
  ci: (projectId: string, sha: string) => Promise<CiStatus>;
  /** Aviso ao dono (a Caixa). */
  notify: (projectId: string, text: string) => Promise<void>;
  now?: () => number;
  retry?: RetryOptions;
  log?: (line: string) => void;
}

type Reason = 'no-remote' | 'protected' | 'rejected' | 'auth' | 'network' | 'unsafe' | 'other';

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text);
/** Uma linha só, sem credencial: usuário e senha de URL e o que parece token saem. */
const safe = (text: string, max = 200): string =>
  clip(
    text
      .replace(/\s+/g, ' ')
      .replace(/(https?|ssh):\/\/[^\s/@]+@/gi, '$1://')
      .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/g, '…')
      .replace(/[A-Za-z0-9_]{40,}/g, '…')
      .trim(),
    max,
  );
const firstLine = (err: unknown): string => safe(String((err as Error)?.message ?? err).split(/\r?\n/).find((l) => l.trim()) ?? '', 200);

/** Por que o push falhou, pelo texto do git (a ordem importa: "Could not read from remote repository" aparece também na falta de permissão). */
function reasonOf(err: unknown): Reason {
  const text = String((err as Error)?.message ?? err);
  if (/non-fast-forward|fetch first|updates were rejected|\[rejected\]|stale info/i.test(text)) return 'rejected';
  if (/authentication failed|could not read (username|password)|terminal prompts disabled|permission denied|invalid username|publickey|http 40[13]|returned error: 40[13]|repository not found|access denied/i.test(text)) return 'auth';
  if (/no configured push destination|does not appear to be a git repository|'origin' does not|no such remote|could not read from remote/i.test(text)) return 'no-remote';
  if (isTransientGitError(err)) return 'network';
  return 'other';
}

const isLockError = (err: unknown): boolean => /unable to create '.*\.lock'|cannot lock ref|index\.lock|another git process/i.test(String((err as Error)?.message ?? err));

export class CiPusher {
  private recs = new Map<string, Rec>();
  private chains = new Map<string, Promise<unknown>>();
  private active = new Set<string>();
  private seeded = false;
  private sweeping = false;

  constructor(private readonly deps: CiPushDeps) {}

  private now = (): number => this.deps.now?.() ?? Date.now();
  private log = (line: string): void => (this.deps.log ?? ((l: string) => console.warn(`[ci-push] ${l}`)))(line);
  private file = (projectId: string): string => path.join(this.deps.stateDir, `${projectId}.json`);

  /** Uma tarefa por projeto de cada vez (a mescla que chega no meio de um push espera a vez, e o estado nunca se atropela). */
  private exclusive<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(projectId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.chains.set(projectId, tail);
    void tail.then(() => {
      if (this.chains.get(projectId) === tail) this.chains.delete(projectId);
    });
    return next;
  }

  private async load(projectId: string): Promise<Rec> {
    const hit = this.recs.get(projectId);
    if (hit) return hit;
    let rec: Rec = Rec.parse({ v: 1 });
    try {
      const parsed = Rec.safeParse(JSON.parse((await fs.readFile(this.file(projectId), 'utf8')).replace(/^﻿/, '')));
      if (parsed.success) rec = parsed.data;
      else this.log(`estado de ${projectId} inválido: recomeçando`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`estado de ${projectId} ilegível: recomeçando`);
    }
    this.recs.set(projectId, rec);
    return rec;
  }

  private async save(projectId: string, rec: Rec): Promise<void> {
    await writeAtomic(this.file(projectId), JSON.stringify(rec) + '\n').catch((err) => this.log(`estado de ${projectId} não gravado: ${firstLine(err)}`));
  }

  /** Aviso ao dono, uma vez por motivo a cada `TOLD_TTL_MS`. Nunca lança. */
  private async tell(projectId: string, rec: Rec, key: string, text: string): Promise<void> {
    const last = Date.parse(rec.told[key] ?? '');
    if (Number.isFinite(last) && this.now() - last < TOLD_TTL_MS) return;
    rec.told[key] = new Date(this.now()).toISOString();
    for (const k of Object.keys(rec.told)) if (this.now() - Date.parse(rec.told[k]!) > TOLD_TTL_MS) delete rec.told[k];
    await this.deps.notify(projectId, clip(text, 500)).catch((err) => this.log(`aviso de ${projectId} não gravado: ${firstLine(err)}`));
  }

  /**
   * Uma mescla entrou no principal: lembra o card, marca o push como pendente e tenta já (se a janela de `PUSH_WINDOW_MS` permitir). Sem a marca do projeto, não faz nada. Nunca lança.
   */
  async afterMerge(projectId: string, m: MergedInfo): Promise<void> {
    try {
      if (!(await this.deps.enabled(projectId))) return;
      await this.exclusive(projectId, async () => {
        const rec = await this.load(projectId);
        if (!rec.cards.some((c) => c.id !== null && c.id === m.taskId)) rec.cards.push({ id: m.taskId, title: safe(m.title, 200), at: new Date(this.now()).toISOString() });
        if (rec.cards.length > CARDS_MAX) rec.cards.splice(0, rec.cards.length - CARDS_MAX);
        rec.pending = { since: rec.pending?.since ?? new Date(this.now()).toISOString(), base: m.base };
        await this.save(projectId, rec);
        this.active.add(projectId);
        await this.step(projectId, rec);
      });
    } catch (err) {
      this.log(`mescla de ${projectId} não tratada: ${firstLine(err)}`);
    }
  }

  /** A rotina (a cada minuto, um projeto por vez): empurra o que a janela já permite e acompanha o CI dos commits empurrados. Na primeira, acha os projetos pela pasta de registros. */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      if (!this.seeded) {
        this.seeded = true;
        for (const f of await fs.readdir(this.deps.stateDir).catch(() => [] as string[])) {
          if (!f.endsWith('.json')) continue;
          const id = f.slice(0, -5);
          const rec = await this.load(id);
          if (rec.pending || rec.watching) this.active.add(id);
        }
      }
      for (const projectId of [...this.active]) {
        await this.exclusive(projectId, async () => {
          const rec = await this.load(projectId);
          await this.step(projectId, rec);
          if (!rec.pending && !rec.watching) this.active.delete(projectId);
        }).catch((err) => this.log(`projeto ${projectId} não atualizado: ${firstLine(err)}`));
      }
    } finally {
      this.sweeping = false;
    }
  }

  private async step(projectId: string, rec: Rec): Promise<void> {
    if (rec.pending) await this.push(projectId, rec);
    if (rec.watching) await this.watch(projectId, rec);
  }

  private async push(projectId: string, rec: Rec): Promise<void> {
    const pending = rec.pending!;
    const last = Date.parse(rec.lastPushAt ?? '');
    if (Number.isFinite(last) && this.now() - last < PUSH_WINDOW_MS) return;
    // Desligada depois da mescla: o que estava pendente não sai.
    if (!(await this.deps.enabled(projectId))) return this.drop(projectId, rec);
    const dir = await this.deps.projectPath(projectId).catch(() => null);
    if (!dir) return this.drop(projectId, rec);
    const base = pending.base;
    const stop = async (reason: Reason, text: string): Promise<void> => {
      rec.lastPushAt = new Date(this.now()).toISOString();
      // Recusa que repetir não muda: o pendente sai (a próxima mescla tenta de novo, na janela). Rede e erro passageiro: fica para a próxima janela.
      if (reason !== 'network') rec.pending = undefined;
      await this.tell(projectId, rec, `${reason}:${base}`, text);
      await this.save(projectId, rec);
    };

    if (!validBranchName(base)) return stop('other', `Não empurrei o branch “${safe(base, 60)}”: o nome não é aceito para o push automático.`);
    if (!(await this.deps.repoOf(projectId).catch(() => null))) return stop('no-remote', `Não empurrei ${base}: este projeto não tem um origin no repositório do GitHub (git remote add origin …).`);
    if (isProtectedBranch(base, await this.deps.defaultBranch(projectId).catch(() => null))) {
      return stop('protected', `Não empurrei ${base}: é um branch protegido (main, master ou o padrão do GitHub) e o Club nunca faz push neles. Publique por PR.`);
    }
    try {
      await assertSafeConfig(this.deps.git, dir);
    } catch (err) {
      return stop('unsafe', `Não empurrei ${base}: ${firstLine(err)}`);
    }
    const sha = (await this.deps.git(dir, ['rev-parse', '--verify', '-q', `refs/heads/${base}^{commit}`]).catch(() => '')).trim();
    if (!SHA.test(sha)) return stop('other', `Não empurrei ${base}: o branch não existe mais neste projeto.`);

    try {
      await withNetworkRetry(
        () => this.deps.git(dir, ['push', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', 'origin', `${base}:refs/heads/${base}`], { timeoutMs: 120_000 }),
        this.deps.retry,
        this.now,
      );
    } catch (err) {
      // O disjuntor da rede (`withNetworkRetry`) recusa sem chamar o git: é rede, e o push volta na próxima janela.
      const reason = err instanceof GitMcpError ? 'network' : reasonOf(err);
      // Trava do .git (outro git mexendo): sem aviso, mas no log; volta na próxima janela.
      if (isLockError(err)) {
        rec.lastPushAt = new Date(this.now()).toISOString();
        this.log(`push de ${base} em ${projectId} adiado: o .git está travado por outro processo do git`);
        return this.save(projectId, rec);
      }
      this.log(`push de ${base} em ${projectId} não saiu (${reason}): ${firstLine(err)}`);
      const text: Partial<Record<Reason, string>> = {
        'no-remote': `Não empurrei ${base}: o origin do projeto não respondeu como repositório (confira \`git remote -v\`).`,
        rejected: `O GitHub recusou o push de ${base}: o remoto tem commits que este projeto não tem (não é fast-forward). Não insisti e não usei force. Traga o remoto (git pull) e empurre à mão.`,
        auth: `O push de ${base} foi recusado por falta de acesso (credencial ausente ou sem permissão). Entre no GitHub nesta máquina (gh auth login); a próxima mescla tenta de novo.`,
        network: `Não consegui empurrar ${base}: sem rede ou o GitHub não respondeu, mesmo com novas tentativas. Tento de novo na próxima janela.`,
        other: `O push de ${base} falhou: ${firstLine(err)}`,
      };
      return stop(reason, text[reason] ?? text.other!);
    }
    rec.lastPushAt = new Date(this.now()).toISOString();
    rec.pending = undefined;
    rec.watching = { sha, branch: base, since: rec.lastPushAt };
    await this.save(projectId, rec);
  }

  private async drop(projectId: string, rec: Rec): Promise<void> {
    rec.pending = undefined;
    await this.save(projectId, rec);
  }

  /** O CI do commit empurrado: verde zera os cards; vermelho avisa com o link e os cards; sem checagem em `NO_CI_MS`, parada em `STUCK_MS` e sem acesso viram um aviso cada. */
  private async watch(projectId: string, rec: Rec): Promise<void> {
    const w = rec.watching!;
    const st = await this.deps.ci(projectId, w.sha);
    const age = this.now() - Date.parse(w.since);
    const where = `${w.branch} (${w.sha.slice(0, 7)})`;
    const done = async (): Promise<void> => {
      rec.watching = undefined;
      await this.save(projectId, rec);
    };
    if (st.state === 'success') {
      rec.lastGreen = w.sha;
      rec.cards = [];
      return done();
    }
    if (st.state === 'failure') {
      await this.tell(projectId, rec, `red:${w.sha}`, this.redText(rec, w, st));
      return done();
    }
    if (st.state === 'unavailable') {
      await this.tell(projectId, rec, 'unavailable', `Não dá para acompanhar o CI de ${where} daqui: ${safe(st.reason ?? 'o GitHub não respondeu', 160)}. Confira o resultado no GitHub.`);
      return done();
    }
    if (st.state === 'none' && age >= NO_CI_MS) {
      await this.tell(projectId, rec, `no-ci:${w.branch}`, `O GitHub não registrou nenhuma checagem de CI para ${where} em ${Math.round(NO_CI_MS / 60_000)} minutos: parece não haver CI para este branch (o workflow roda no push dele?). Não consigo acompanhar.`);
      return done();
    }
    if (st.state === 'pending' && age >= STUCK_MS) {
      await this.tell(projectId, rec, `stuck:${w.sha}`, `O CI de ${where} não terminou em ${Math.round(STUCK_MS / 60_000)} minutos: confira a execução no GitHub. Parei de acompanhar.`);
      return done();
    }
  }

  private redText(rec: Rec, w: NonNullable<Rec['watching']>, st: CiStatus): string {
    const failed = st.checks.filter((c) => c.state === 'failure');
    const names = failed.slice(0, 2).map((c) => safe(c.name, 60)).join(', ') || 'uma checagem';
    const link = failed.find((c) => c.url)?.url;
    const head = `CI vermelho em ${w.branch} (${w.sha.slice(0, 7)}): ${names}${failed.length > 2 ? ` e mais ${failed.length - 2}` : ''}${link ? `. ${link}` : ''}.`;
    if (!rec.cards.length) return clip(head, NOTICE_MAX);
    const room = NOTICE_MAX - head.length - ' Cards mesclados desde o último verde: .'.length - ' e mais 99'.length;
    const items: string[] = [];
    let used = 0;
    for (const c of rec.cards.slice().reverse()) {
      const item = c.id ? `“${safe(c.title, 50)}” (${c.id})` : `“${safe(c.title, 50)}”`;
      if (used + item.length + 2 > room) break;
      items.push(item);
      used += item.length + 2;
    }
    const more = rec.cards.length - items.length;
    return clip(`${head} Cards mesclados desde o último verde: ${items.join(', ')}${more > 0 ? ` e mais ${more}` : ''}.`, NOTICE_MAX + 20);
  }

  /** O que a tela mostra ao lado da marca. Não lança. */
  async view(projectId: string): Promise<GithubCiView> {
    const rec = await this.load(projectId).catch(() => Rec.parse({ v: 1 }));
    const dir = await this.deps.projectPath(projectId).catch(() => null);
    const workflows = dir ? (await fs.readdir(path.join(dir, '.github', 'workflows')).catch(() => [] as string[])).some((n) => /\.ya?ml$/i.test(n)) : false;
    return {
      enabled: await this.deps.enabled(projectId),
      github: !!(await this.deps.repoOf(projectId).catch(() => null)),
      workflows,
      pending: !!rec.pending,
      lastPushAt: rec.lastPushAt ?? null,
      lastGreen: rec.lastGreen ?? null,
      watching: rec.watching ? { sha: rec.watching.sha, branch: rec.watching.branch } : null,
      cardsSinceGreen: rec.cards.length,
    };
  }
}
