import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { CiStatus, GithubCiView, TaskCi } from '../shared/ci';
import type { Task } from '../shared/model';
import type { GitRun } from './autoCommit';
import { writeAtomic } from './atomicWrite';
import { assertSafeConfig, GitMcpError, isProtectedBranch, isTransientGitError, validBranchName, withNetworkRetry, type RetryOptions } from './staff/gitSafe';

// Depois de uma mescla no branch atual de um projeto no modo CI (server/ciMode.ts): o Club empurra o branch (`git push origin <branch>`, sem force, nunca main, master nem o branch padrão do
// origin, no máximo um push a cada `PUSH_WINDOW_MS`: as mesclas da janela viram UM lote) e acompanha o CI daquele commit pelo adaptador do GitHub (server/ciStatus.ts). Tudo em segundo plano: a
// mescla e a fila nunca esperam o push. Recusa que repetir não muda (não fast-forward, sem origin, sem credencial, branch protegido) não é repetida; lote que muda `.github/workflows` não sai
// (workflow escrito por agente rodaria no GitHub com os segredos do repositório: o dono confere e empurra à mão). Falha de rede passa por `withNetworkRetry` (backoff exponencial com jitter e
// disjuntor) e, esgotada, o push fica pendente para a próxima janela. CI vermelho por falha de teste vira aviso com o link e os cards mesclados desde o último verde.
//
// CI que não pôde rodar (push recusado ou sem rede por `PUSH_FALLBACK_MS`, nenhuma checagem em `NO_CI_MS`, checagem sem resultado em `STUCK_MS`, CI ilegível por `UNAVAILABLE_MS`, run
// cancelado ou com tempo esgotado, cobrança do GitHub Actions): o projeto passa a testar na máquina TEMPORARIAMENTE (`temporary`, que o server/ciMode.ts lê; o `testarLocal` do dono não é
// tocado), o dono recebe o aviso com o motivo, e os cards do lote que ficaram sem CI recebem a prova local (`localProof`): nenhum card fica sem prova nem esperando um CI que não vem. O push
// continua (um por janela): o primeiro resultado de verdade (verde ou falha de teste) tira o temporário, sem sondagem a mais. A cobrança vale para a conta do GitHub: os repositórios PRIVADOS
// da mesma conta também testam local até um deles ter um resultado de verdade (o público não consome a cota). Nada de token, URL com credencial ou saída crua do git em aviso ou log. O estado
// fica em `<stateDir>/<projeto>.json` (e a cota em `<stateDir>/accounts/<conta>.json`) e sobrevive ao reinício; fora do repositório, o agente não o grava.

/** No máximo um push por projeto a cada isto: as mesclas da janela viram um push só (o lote). */
export const PUSH_WINDOW_MS = 10 * 60_000;
/** O commit empurrado sem nenhuma checagem depois disto: o workflow não rodou (os runs do Club começam na hora; ver o plano da t-737df3). */
export const NO_CI_MS = 10 * 60_000;
/** Checagem que existe e não termina depois disto: sem resultado (os runs levam até ~5 min e o workflow do Club tem teto de 15). */
export const STUCK_MS = 30 * 60_000;
/** O CI ilegível (sem token, API fora) por isto desde o push: o projeto testa local. */
export const UNAVAILABLE_MS = 10 * 60_000;
/** O push pendente que não sai (rede, GitHub fora) há isto: o projeto testa local, e o lote recebe a prova local. */
export const PUSH_FALLBACK_MS = 20 * 60_000;
/** O mesmo motivo de aviso não se repete antes disto. */
const TOLD_TTL_MS = 6 * 60 * 60_000;
/** Os cards lembrados desde o último verde (e o teto de cada lote). */
const CARDS_MAX = 50;
/** Os resultados de CI lembrados por card (o mais antigo sai primeiro). */
const RESULTS_MAX = CARDS_MAX * 4;
const NOTICE_MAX = 480;
const SHA = /^[0-9a-f]{40}$/;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const FallbackKind = z.enum(['push', 'no-ci', 'stuck', 'not-run', 'billing', 'unavailable']);
type FallbackKind = z.infer<typeof FallbackKind>;

const Rec = z.object({
  v: z.literal(1),
  pending: z.object({ since: z.string(), base: z.string() }).optional(),
  lastPushAt: z.string().optional(),
  /** O commit empurrado em acompanhamento e os cards do lote dele (os mesclados sem teste na máquina). */
  watching: z.object({ sha: z.string().regex(SHA), branch: z.string(), since: z.string(), ids: z.array(z.string()).max(CARDS_MAX).default([]), url: z.string().max(300).optional() }).optional(),
  /** O resultado do CI por card (o que o quadro mostra, ver `cardStates`): fica até o card entrar em outro lote. */
  results: z.record(z.string(), z.object({ state: z.enum(['success', 'failure', 'infra']), sha: z.string().regex(SHA), at: z.string(), url: z.string().max(300).optional() })).default({}),
  lastGreen: z.string().regex(SHA).optional(),
  cards: z.array(z.object({ id: z.string().nullable(), title: z.string().max(200), at: z.string() })).max(CARDS_MAX).default([]),
  /** Os cards mesclados no modo CI desde o último push: o próximo lote. */
  batch: z.array(z.string()).max(CARDS_MAX).default([]),
  /** O CI não pôde rodar: testes locais temporários. */
  fallback: z.object({ kind: FallbackKind, reason: z.string().max(400), since: z.string() }).optional(),
  told: z.record(z.string(), z.string()).default({}),
});
type Rec = z.infer<typeof Rec>;

const Account = z.object({ v: z.literal(1), billingSince: z.string() });

/** Uma mescla que entrou no principal (ver `TaskService.finishMerge`). `taskId` null: a mescla da pasta de trabalho inteira, sem card. `ci`: os testes não rodaram na máquina (modo CI). */
export interface MergedInfo {
  base: string;
  sha: string;
  taskId: string | null;
  title: string;
  ci?: string;
}

/** O que a prova local (ver `TaskService.ciLocalProof`) devolve: `ok` null = não deu para rodar (sem comando, sem arquivos). */
export interface LocalProofResult {
  ok: boolean | null;
  summary: string;
}

export interface CiPushDeps {
  stateDir: string;
  /** O Club pode empurrar o branch deste projeto? (modo CI ou temporário: ver server/ciMode.ts). Não lança. */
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
  /** Por que o CI ficou vermelho (`CiService.diagnose`): sem ele, todo vermelho é falha de teste. Nunca lança. */
  diagnose?: (projectId: string, st: CiStatus) => Promise<{ kind: 'test' | 'not-run' | 'billing'; reason: string }>;
  /** O repositório é privado (`CiService.isPrivate`)? null = não sei (vale como privado para a cota). */
  isPrivate?: (projectId: string) => Promise<boolean | null>;
  /** Roda na máquina os testes dos cards que ficaram sem CI e anota neles (ver `TaskService.ciLocalProof`). */
  localProof?: (projectId: string, taskIds: string[], reason: string) => Promise<LocalProofResult>;
  /** Uma nota no histórico de cada card (o resultado do CI do lote). */
  noteCards?: (projectId: string, taskIds: string[], note: string) => Promise<void>;
  /** Aviso ao dono (a Caixa). */
  notify: (projectId: string, text: string) => Promise<void>;
  now?: () => number;
  retry?: RetryOptions;
  log?: (line: string) => void;
}

/** O que a tela mostra do push e do CI (o resto do `GithubCiView` vem do modo, ver server/index.ts). */
export type CiPushView = Omit<GithubCiView, 'testarLocal' | 'mode' | 'why' | 'reason'>;

type Reason = 'no-remote' | 'protected' | 'rejected' | 'auth' | 'network' | 'unsafe' | 'workflow' | 'other';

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

/** O link da checagem que importa: a que falhou, senão a que ainda roda, senão a primeira com link (o adaptador já só deixa passar https://github.com/…). */
const linkOf = (st: CiStatus): string | undefined => (st.checks.find((c) => c.state === 'failure' && c.url) ?? st.checks.find((c) => c.state === 'pending' && c.url) ?? st.checks.find((c) => c.url))?.url ?? undefined;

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

const TEMP_SUFFIX = ' Até o CI voltar, este projeto testa na máquina (o aviso fica no painel do projeto); volta ao CI sozinho no primeiro resultado do GitHub.';

export class CiPusher {
  private recs = new Map<string, Rec>();
  private accounts = new Map<string, string | null>();
  private chains = new Map<string, Promise<unknown>>();
  private active = new Set<string>();
  private seeded = false;
  private sweeping = false;

  constructor(private readonly deps: CiPushDeps) {}

  private now = (): number => this.deps.now?.() ?? Date.now();
  private iso = (): string => new Date(this.now()).toISOString();
  private log = (line: string): void => (this.deps.log ?? ((l: string) => console.warn(`[ci-push] ${l}`)))(line);
  private file = (projectId: string): string => path.join(this.deps.stateDir, `${projectId}.json`);
  private accountFile = (owner: string): string => path.join(this.deps.stateDir, 'accounts', `${owner.toLowerCase()}.json`);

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

  /** Desde quando a conta do GitHub está sem CI por cobrança (null = não está). Lido uma vez por conta e guardado. */
  private async billingOf(owner: string): Promise<string | null> {
    if (!OWNER.test(owner)) return null;
    const key = owner.toLowerCase();
    if (this.accounts.has(key)) return this.accounts.get(key)!;
    let since: string | null = null;
    try {
      const parsed = Account.safeParse(JSON.parse((await fs.readFile(this.accountFile(owner), 'utf8')).replace(/^﻿/, '')));
      if (parsed.success) since = parsed.data.billingSince;
    } catch {
      // Ausente ou ilegível: sem cobrança registrada.
    }
    this.accounts.set(key, since);
    return since;
  }

  private async setBilling(owner: string, on: boolean): Promise<void> {
    if (!OWNER.test(owner)) return;
    const key = owner.toLowerCase();
    const had = await this.billingOf(owner);
    if (on === !!had) return;
    try {
      if (on) await writeAtomic(this.accountFile(owner), JSON.stringify({ v: 1, billingSince: this.iso() }) + '\n');
      else await fs.rm(this.accountFile(owner), { force: true });
      this.accounts.set(key, on ? this.iso() : null);
    } catch (err) {
      this.log(`cota da conta ${owner} não gravada: ${firstLine(err)}`);
    }
  }

  /** Aviso ao dono, uma vez por motivo a cada `TOLD_TTL_MS`. Nunca lança. */
  private async tell(projectId: string, rec: Rec, key: string, text: string): Promise<void> {
    const last = Date.parse(rec.told[key] ?? '');
    if (Number.isFinite(last) && this.now() - last < TOLD_TTL_MS) return;
    rec.told[key] = this.iso();
    for (const k of Object.keys(rec.told)) if (this.now() - Date.parse(rec.told[k]!) > TOLD_TTL_MS) delete rec.told[k];
    await this.deps.notify(projectId, clip(text, 500)).catch((err) => this.log(`aviso de ${projectId} não gravado: ${firstLine(err)}`));
  }

  /**
   * O CI não pôde rodar: o projeto testa local até o próximo resultado de verdade, o dono é avisado (uma vez por motivo) e os cards `ids` (que ficaram sem CI) recebem a prova local, em
   * segundo plano. `tellKey`: a chave do aviso (o push recusado usa a dele, para não avisar duas vezes).
   */
  private async fallback(projectId: string, rec: Rec, kind: FallbackKind, reason: string, ids: string[], tellKey?: string): Promise<void> {
    rec.fallback = { kind, reason: safe(reason, 400), since: rec.fallback?.since ?? this.iso() };
    await this.tell(projectId, rec, tellKey ?? `fallback:${kind}`, `${reason}${TEMP_SUFFIX}`);
    await this.save(projectId, rec);
    this.proveLocally(projectId, ids, reason);
  }

  /** A prova local dos cards que ficaram sem CI (em segundo plano: a fila pesada pode demorar). Vermelha: aviso ao dono. Nunca lança. */
  private proveLocally(projectId: string, ids: string[], reason: string): void {
    const fn = this.deps.localProof;
    const list = [...new Set(ids)];
    if (!fn || !list.length) return;
    void fn(projectId, list, safe(reason, 200))
      .then(async (r) => {
        if (r.ok !== false) return;
        await this.deps.notify(projectId, clip(`Prova local VERMELHA dos cards ${list.join(', ')}, mesclados sem o CI (${safe(reason, 120)}): ${safe(r.summary, 200)}`, 500));
      })
      .catch((err) => this.log(`prova local de ${projectId} não rodou: ${firstLine(err)}`));
  }

  /** O CI deu um resultado de verdade (verde ou falha de teste): o temporário sai, e a cobrança da conta também quando o repositório é privado (o CI dele rodou, então a cota voltou). */
  private async ciIsBack(projectId: string, rec: Rec, where: string): Promise<void> {
    if (rec.fallback) {
      rec.fallback = undefined;
      await this.tell(projectId, rec, 'ci-back', `O CI do GitHub voltou a rodar em ${where}: o projeto volta a deixar os testes pesados para o CI.`);
    }
    const repo = await this.deps.repoOf(projectId).catch(() => null);
    if (repo && (await this.billingOf(repo.owner)) && (await this.deps.isPrivate?.(projectId).catch(() => null)) !== false) await this.setBilling(repo.owner, false);
  }

  /**
   * O projeto está em testes locais temporários (o CI não pôde rodar, ou a conta está sem CI por cobrança e o repositório não é público)? É o que o server/ciMode.ts lê na entrega e na
   * mescla. Não lança.
   */
  async temporary(projectId: string): Promise<{ reason: string; since: string } | null> {
    try {
      const rec = await this.load(projectId);
      if (rec.fallback) return { reason: rec.fallback.reason, since: rec.fallback.since };
      const repo = await this.deps.repoOf(projectId).catch(() => null);
      const since = repo ? await this.billingOf(repo.owner) : null;
      if (!repo || !since) return null;
      if ((await this.deps.isPrivate?.(projectId).catch(() => null)) === false) return null;
      return { reason: `o GitHub parou o CI da conta ${repo.owner} por cobrança (cota de minutos do GitHub Actions esgotada ou pagamento recusado)`, since };
    } catch {
      return null;
    }
  }

  /**
   * Uma mescla entrou no principal: lembra o card, marca o push como pendente e tenta já (se a janela de `PUSH_WINDOW_MS` permitir). Sem push permitido no projeto, não faz nada. Nunca lança.
   */
  async afterMerge(projectId: string, m: MergedInfo): Promise<void> {
    try {
      if (!(await this.deps.enabled(projectId))) {
        // A mescla decidiu pelo CI (nada rodou na máquina), mas o push deixou de valer no meio (testarLocal gravado, branch trocado, workflow apagado): o card não fica sem teste.
        if (m.ci && m.taskId) this.proveLocally(projectId, [m.taskId], 'o projeto deixou de usar o CI do GitHub antes do push');
        return;
      }
      await this.exclusive(projectId, async () => {
        const rec = await this.load(projectId);
        // O dono trocou de branch com um lote ainda não empurrado: aquele branch não vai mais ser empurrado por aqui, então os cards dele recebem a prova local (nada de anotar neles o CI
        // de outro branch).
        if (rec.pending && rec.pending.base !== m.base && rec.batch.length) this.proveLocally(projectId, this.takeBatch(rec), `o branch mudou (${rec.pending.base} → ${m.base}) antes do push`);
        if (!rec.cards.some((c) => c.id !== null && c.id === m.taskId)) rec.cards.push({ id: m.taskId, title: safe(m.title, 200), at: this.iso() });
        if (rec.cards.length > CARDS_MAX) rec.cards.splice(0, rec.cards.length - CARDS_MAX);
        // Só o card mesclado SEM teste na máquina entra no lote: é ele que precisa do CI (ou da prova local, se o CI não rodar).
        if (m.ci && m.taskId && !rec.batch.includes(m.taskId)) rec.batch = [...rec.batch, m.taskId].slice(-CARDS_MAX);
        // Um run novo para o card: o resultado do anterior sai (o quadro mostra "aguardando push" e, se o lote cair na prova local, nada).
        if (m.taskId) delete rec.results[m.taskId];
        rec.pending = { since: rec.pending?.since ?? this.iso(), base: m.base };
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
    // O commit em acompanhamento é conferido ANTES do push seguinte: o push novo troca o acompanhamento, e sem isso a falta de checagem do anterior (prazo vencido) se perderia a cada
    // janela, com mesclas chegando sem parar.
    if (rec.watching && rec.pending) await this.watch(projectId, rec);
    if (rec.pending) await this.push(projectId, rec);
    if (rec.watching) await this.watch(projectId, rec);
  }

  /** Os cards do lote saem dele (vão para o CI do commit empurrado, ou para a prova local). */
  private takeBatch(rec: Rec): string[] {
    const ids = rec.batch;
    rec.batch = [];
    return ids;
  }

  /**
   * O que o lote muda em `.github/` desde o que o remoto já tem (`origin/<branch>` ou, num branch novo, o padrão do origin; diff de três pontos: só o que é daqui). Null: sem referência no
   * remoto para comparar (fail closed: não empurra). Risco aceito (SPEC "Desempenho" 9): código e testes fora de `.github/` rodam no CI como em qualquer push; o job de teste não deve expor
   * segredos.
   */
  private async workflowChanges(dir: string, base: string, def: string | null): Promise<string[] | null> {
    for (const ref of [`refs/remotes/origin/${base}`, def && validBranchName(def) ? `refs/remotes/origin/${def}` : null]) {
      if (!ref) continue;
      const sha = (await this.deps.git(dir, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).catch(() => '')).trim();
      if (!SHA.test(sha)) continue;
      const out = await this.deps.git(dir, ['diff', '--name-only', `${sha}...refs/heads/${base}`, '--', '.github']);
      return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }
    return null;
  }

  private async push(projectId: string, rec: Rec): Promise<void> {
    const pending = rec.pending!;
    const last = Date.parse(rec.lastPushAt ?? '');
    if (Number.isFinite(last) && this.now() - last < PUSH_WINDOW_MS) return;
    // Sem push permitido depois da mescla (o dono gravou testarLocal, o branch virou protegido): o que estava pendente não sai, e o lote recebe a prova local.
    if (!(await this.deps.enabled(projectId))) return this.drop(projectId, rec, 'o push do lote foi cancelado (o projeto passou a testar na máquina)');
    const dir = await this.deps.projectPath(projectId).catch(() => null);
    if (!dir) {
      // Sem a pasta não há onde provar nem anotar (os cards moram nela): fica no log.
      if (rec.batch.length) this.log(`lote de ${projectId} (${rec.batch.join(', ')}) sem push e sem prova local: a pasta do projeto não foi achada`);
      return this.drop(projectId, rec, null);
    }
    const base = pending.base;
    const stop = async (reason: Reason, text: string): Promise<void> => {
      rec.lastPushAt = this.iso();
      // Recusa que repetir não muda: o pendente sai (a próxima mescla tenta de novo, na janela), e o lote vai para a prova local. Rede e erro passageiro: fica para a próxima janela; passado
      // `PUSH_FALLBACK_MS` sem sair, o lote também recebe a prova local.
      if (reason !== 'network') {
        rec.pending = undefined;
        return this.fallback(projectId, rec, 'push', text, this.takeBatch(rec), `${reason}:${base}`);
      }
      if (this.now() - Date.parse(pending.since) >= PUSH_FALLBACK_MS) {
        return this.fallback(projectId, rec, 'push', `Não consegui empurrar ${base} há mais de ${Math.round(PUSH_FALLBACK_MS / 60_000)} minutos (sem rede ou o GitHub fora do ar); tento de novo a cada janela.`, this.takeBatch(rec), `network-long:${base}`);
      }
      await this.tell(projectId, rec, `${reason}:${base}`, text);
      await this.save(projectId, rec);
    };

    if (!validBranchName(base)) return stop('other', `Não empurrei o branch “${safe(base, 60)}”: o nome não é aceito para o push automático.`);
    if (!(await this.deps.repoOf(projectId).catch(() => null))) return stop('no-remote', `Não empurrei ${base}: este projeto não tem um origin no repositório do GitHub (git remote add origin …).`);
    const def = await this.deps.defaultBranch(projectId).catch(() => null);
    // Sem saber o padrão do origin, `base` pode ser ele: não empurra (o server/ciMode.ts já põe o projeto em testes locais nesse caso; aqui é a segunda trava).
    if (!def) return stop('protected', `Não empurrei ${base}: não sei qual é o branch padrão do origin (rode \`git remote set-head origin --auto\` no projeto), e o Club nunca empurra nele.`);
    if (isProtectedBranch(base, def)) {
      return stop('protected', `Não empurrei ${base}: é um branch protegido (main, master ou o padrão do GitHub) e o Club nunca faz push neles. Publique por PR.`);
    }
    try {
      await assertSafeConfig(this.deps.git, dir);
    } catch (err) {
      return stop('unsafe', `Não empurrei ${base}: ${firstLine(err)}`);
    }
    // Lote que mexe em `.github/` (workflows, actions compostas, scripts que eles chamam): roda no GitHub com os segredos do repositório. Não sai sozinho.
    const workflows = await this.workflowChanges(dir, base, def).catch(() => null);
    if (workflows === null) {
      return stop('workflow', `Não empurrei ${base}: não achei no remoto uma referência (origin/${base} ou o branch padrão) para conferir se o lote muda .github/. Empurre à mão uma vez (git push origin ${base}).`);
    }
    if (workflows.length) {
      const names = workflows.slice(0, 3).map((f) => safe(f, 80)).join(', ');
      return stop('workflow', `Não empurrei ${base}: o lote muda ${names}${workflows.length > 3 ? ` e mais ${workflows.length - 3}` : ''}. O que está em .github/ roda no GitHub com os segredos do repositório: confira e empurre à mão (git push origin ${base}).`);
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
        rec.lastPushAt = this.iso();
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
    rec.lastPushAt = this.iso();
    rec.pending = undefined;
    // Um push novo na mesma ref cancela o run anterior (`cancel-in-progress`): os cards do lote em acompanhamento passam para este. O prazo do anterior já foi conferido (ver `step`). Em outro
    // branch, o acompanhamento anterior se perde: os cards dele recebem a prova local (o verde deste branch não diz nada sobre eles).
    let carried = rec.watching?.ids ?? [];
    if (rec.watching && rec.watching.branch !== base) {
      this.proveLocally(projectId, carried, `o branch mudou (${rec.watching.branch} → ${base}) antes do resultado do CI`);
      carried = [];
    }
    rec.watching ={ sha, branch: base, since: rec.lastPushAt, ids: [...new Set([...carried, ...this.takeBatch(rec)])].slice(-CARDS_MAX) };
    await this.save(projectId, rec);
  }

  /** O pendente sai sem push. `why`: o lote, que não vai ao CI, recebe a prova local com esse motivo (null: sem projeto, nada a provar). */
  private async drop(projectId: string, rec: Rec, why: string | null): Promise<void> {
    rec.pending = undefined;
    const ids = this.takeBatch(rec);
    await this.save(projectId, rec);
    if (why) this.proveLocally(projectId, ids, why);
  }

  /**
   * O CI do commit empurrado. Verde: zera os cards e anota no lote. Vermelho por falha de teste: avisa com o link e os cards. Não rodou (cancelado, tempo esgotado, cobrança), nenhuma checagem
   * em `NO_CI_MS`, sem resultado em `STUCK_MS` ou ilegível por `UNAVAILABLE_MS`: testes locais temporários e a prova local do lote.
   */
  private async watch(projectId: string, rec: Rec): Promise<void> {
    const w = rec.watching!;
    const st = await this.deps.ci(projectId, w.sha);
    const age = this.now() - Date.parse(w.since);
    const where = `${w.branch} (${w.sha.slice(0, 7)})`;
    const done = async (): Promise<void> => {
      rec.watching = undefined;
      await this.save(projectId, rec);
    };
    // O link da checagem vem na resposta que o acompanhamento já pediu (nada de chamada a mais ao GitHub); gravado quando muda, para o quadro mostrar enquanto roda.
    const link = linkOf(st);
    if (link && link !== w.url && (st.state === 'pending' || st.state === 'none')) {
      w.url = link;
      await this.save(projectId, rec);
    }
    if (st.state === 'success') {
      this.record(rec, w, 'success', link);
      rec.lastGreen = w.sha;
      rec.cards = [];
      await this.ciIsBack(projectId, rec, where);
      await this.note(projectId, w.ids, `CI do GitHub verde em ${where}: a suíte inteira e o tsc do lote passaram`);
      return done();
    }
    if (st.state === 'failure') {
      const diag = (await this.deps.diagnose?.(projectId, st).catch(() => null)) ?? { kind: 'test' as const, reason: 'falha de teste' };
      this.record(rec, w, diag.kind === 'test' ? 'failure' : 'infra', link);
      if (diag.kind === 'billing') {
        const repo = await this.deps.repoOf(projectId).catch(() => null);
        if (repo) await this.setBilling(repo.owner, true);
        await this.fallback(projectId, rec, 'billing', `${safe(diag.reason, 200)} (${where}).`, w.ids);
        return done();
      }
      if (diag.kind === 'not-run') {
        await this.fallback(projectId, rec, 'not-run', `${safe(diag.reason, 200)} em ${where}.`, w.ids);
        return done();
      }
      await this.ciIsBack(projectId, rec, where);
      const red = this.redText(rec, w, st);
      await this.tell(projectId, rec, `red:${w.sha}`, red);
      await this.note(projectId, w.ids, clip(red.split(' Cards mesclados')[0]!, 300));
      return done();
    }
    if (st.state === 'unavailable') {
      if (age < UNAVAILABLE_MS) return;
      this.record(rec, w, 'infra', w.url);
      await this.fallback(projectId, rec, 'unavailable', `Não dá para acompanhar o CI de ${where} daqui: ${safe(st.reason ?? 'o GitHub não respondeu', 160)}.`, w.ids);
      return done();
    }
    if (st.state === 'none' && age >= NO_CI_MS) {
      this.record(rec, w, 'infra');
      await this.fallback(
        projectId,
        rec,
        'no-ci',
        `O GitHub não registrou nenhuma checagem de CI para ${where} em ${Math.round(NO_CI_MS / 60_000)} minutos: o workflow roda no push de ${w.branch}?`,
        w.ids,
        `no-ci:${w.branch}`,
      );
      return done();
    }
    if (st.state === 'pending' && age >= STUCK_MS) {
      this.record(rec, w, 'infra', link);
      await this.fallback(projectId, rec, 'stuck', `O CI de ${where} não terminou em ${Math.round(STUCK_MS / 60_000)} minutos (fila do GitHub ou run parado): parei de esperar.`, w.ids, `stuck:${w.sha}`);
      return done();
    }
  }

  /** O resultado do CI do commit em acompanhamento para cada card do lote (o quadro lê em `cardStates`). O chamador grava o estado. */
  private record(rec: Rec, w: NonNullable<Rec['watching']>, state: 'success' | 'failure' | 'infra', url?: string): void {
    const link = url ?? w.url;
    for (const id of w.ids) rec.results[id] = { state, sha: w.sha, at: this.iso(), ...(link && { url: link }) };
    const over = Object.keys(rec.results).length - RESULTS_MAX;
    if (over > 0) for (const id of Object.keys(rec.results).sort((a, b) => Date.parse(rec.results[a]!.at) - Date.parse(rec.results[b]!.at)).slice(0, over)) delete rec.results[id];
  }

  private async note(projectId: string, ids: string[], text: string): Promise<void> {
    if (!ids.length || !this.deps.noteCards) return;
    await this.deps.noteCards(projectId, ids, text).catch((err) => this.log(`nota do CI em ${projectId} não gravada: ${firstLine(err)}`));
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

  /**
   * O CI de cada card mesclado no modo CI, para o quadro. Só o que já está em memória (`load` lê o arquivo do projeto uma vez e guarda): nenhuma chamada ao GitHub, ao git nem I/O por card.
   * `queued` (no lote, sem push) vence `running` (empurrado, sem resultado), que vence o resultado guardado. Card que não aparece não tem CI. Não lança.
   */
  async cardStates(projectId: string): Promise<Map<string, TaskCi>> {
    const out = new Map<string, TaskCi>();
    try {
      const rec = await this.load(projectId);
      for (const [id, r] of Object.entries(rec.results)) out.set(id, { state: r.state, sha: r.sha, at: r.at, ...(r.url && { url: r.url }) });
      if (rec.watching) for (const id of rec.watching.ids) out.set(id, { state: 'running', sha: rec.watching.sha, at: rec.watching.since, ...(rec.watching.url && { url: rec.watching.url }) });
      for (const id of rec.batch) out.set(id, { state: 'queued', at: rec.pending?.since ?? rec.lastPushAt ?? this.iso() });
    } catch {
      // Sem o estado, o quadro sai sem o campo.
    }
    return out;
  }

  /** O que a tela mostra do push e do CI. Não lança. */
  async view(projectId: string): Promise<CiPushView> {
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
      temporary: await this.temporary(projectId),
    };
  }
}

/** A lista do quadro com o `ci` dos cards que têm estado (ver `CiPusher.cardStates`). Sem nenhum, devolve a mesma lista; o card sem estado sai como veio. */
export function withCiState(list: Task[] | null, states: ReadonlyMap<string, TaskCi>): Task[] | null {
  if (!list || !states.size) return list;
  return list.map((t) => (states.has(t.id) ? { ...t, ci: states.get(t.id)! } : t));
}
