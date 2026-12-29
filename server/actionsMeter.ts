import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { GitHubError, type GitHubBillingClient } from './adapters/github/client';
import { writeAtomic } from './atomicWrite';

// Medidor de minutos do GitHub Actions (opt-in: a opção `actionsMeter` das Configurações). Lê o uso da conta pessoal dona dos repositórios PRIVADOS
// dos projetos e avisa em 75, 90 e 100% da cota do mês. A tela lê só o estado guardado (`view`); a ida ao GitHub roda por trás, no máximo a cada
// READ_TTL_MS, nunca no caminho de leitura do quadro. Desligado, nada disto roda (nem o pedido de escopo). O token do gh vai só à API, pelo adaptador:
// não entra em log, arquivo nem resposta.

/** O comando que o dono roda se o Club não conseguir pedir o escopo sozinho. */
export const SCOPE_COMMAND = 'gh auth refresh -h github.com -s user';
/**
 * Cota inclusa de Actions por plano, em USD por mês (referência da doc do GitHub, "About billing for GitHub Actions": "Included compute usage").
 * A doc da plataforma nova não dá minutos para Free, Pro e Team; o valor em dólar é o que a cota cobre. Plano fora da tabela: sem %.
 */
export const INCLUDED_USD: Record<string, number> = { free: 12, pro: 18, team: 18, enterprise: 300 };

const READ_TTL_MS = 3 * 60 * 60_000;
/** Com o escopo `user` faltando, a conferência volta a cada minuto (o dono pode ter autorizado à mão). */
const SCOPE_RECHECK_MS = 60_000;
const AUTH_TIMEOUT_MS = 15 * 60_000;
const CODE_WAIT_MS = 30_000;
const THRESHOLDS = [75, 90, 100] as const;
/** SKUs de minutos (compute). O de armazenamento (`actions_storage`) tem outra cota e fica de fora do %. */
const MINUTE_SKU = /^actions_(linux|windows|macos)/i;

/** Só a passagem de desligado para ligado pede o escopo e lê: a tela manda a config inteira, e um pedido com a opção já ligada não refaz nada. */
export function enablesMeter(wasOn: boolean, patch: { actionsMeter?: boolean }): boolean {
  return patch.actionsMeter === true && !wasOn;
}

export interface MeterProject {
  id: string;
  owner: string | null;
  /** Nome do repositório (sem o dono), para separar a cobrança dos privados. */
  repo: string | null;
  isPrivate: boolean | null;
}

export type MeterView =
  | { state: 'desligado' }
  | { state: 'falta-autorizar'; command: string; code: string | null; url: string | null }
  | { state: 'ok'; percent: number | null; used: number | null; included: number | null; unit: 'min' | 'USD' | null; note: string | null; readAt: string | null }
  | { state: 'sem-permissao'; reason: string }
  | { state: 'erro'; reason: string };

/** O que `GET /api/actions-meter` devolve: o estado e os projetos de repositório privado (só neles o selo aparece; privacidade desconhecida não entra). */
export type MeterResponse = MeterView & { privateProjectIds: string[] };

/** O que a leitura guarda e devolve (o `desligado` só sai da checagem da opção). */
type Kept = Exclude<MeterView, { state: 'desligado' }>;
type Reading = Extract<Kept, { state: 'ok' }>;

export interface MeterDeps {
  stateFile: string;
  enabled: () => Promise<boolean>;
  client: GitHubBillingClient;
  /** O token do `gh` do dono (ver server/index.ts `githubToken`). Null = sem login. */
  token: () => Promise<string | null>;
  projects: () => Promise<MeterProject[]>;
  notify: (projectId: string, text: string) => Promise<void>;
  /** Troca do `gh` nos testes: recebe os argumentos e devolve o processo (stdin fechado; a saída é lida para achar o código). */
  spawnGh?: (args: string[]) => ChildProcess;
  now?: () => number;
  log?: (line: string) => void;
}

interface Stored {
  v: 1;
  /** Ciclo de cobrança (mês UTC, `AAAA-MM`) a que `sent` se refere. */
  cycle: string | null;
  /** Limiares já avisados no ciclo. */
  sent: number[];
  checkedAt: number;
  last: Kept | null;
  /** Os projetos de repositório privado na última leitura (a privacidade vem do CI, guardada 24 h). null = estado antigo, sem a lista. */
  privateIds: string[] | null;
}

interface Auth {
  child: ChildProcess;
  code: string | null;
  url: string | null;
}

export class ActionsMeter {
  private stored: Stored | null = null;
  private running: Promise<void> | null = null;
  private auth: Auth | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: MeterDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }

  private async load(): Promise<Stored> {
    if (this.stored) return this.stored;
    const raw = await fs.readFile(this.deps.stateFile, 'utf8').catch(() => null);
    let parsed: Partial<Stored> | null = null;
    try {
      parsed = raw ? (JSON.parse(raw) as Partial<Stored>) : null;
    } catch {
      parsed = null;
    }
    this.stored = {
      v: 1,
      cycle: typeof parsed?.cycle === 'string' ? parsed.cycle : null,
      sent: Array.isArray(parsed?.sent) ? parsed.sent.filter((n): n is number => typeof n === 'number') : [],
      checkedAt: typeof parsed?.checkedAt === 'number' ? parsed.checkedAt : 0,
      last: parsed?.last ?? null,
      privateIds: Array.isArray(parsed?.privateIds) ? parsed.privateIds.filter((id): id is string => typeof id === 'string') : null,
    };
    return this.stored;
  }

  private async save(s: Stored): Promise<void> {
    this.stored = s;
    await writeAtomic(this.deps.stateFile, JSON.stringify(s, null, 2) + '\n');
  }

  /** O estado para a tela. Nunca chama o GitHub por si: só dispara uma leitura por trás quando a última passou do prazo (com o escopo faltando, a cada minuto). Código e URL do gh só vão ao navegador do dono. */
  async view(fromBrowser = false): Promise<MeterView> {
    if (!(await this.deps.enabled())) return { state: 'desligado' };
    if (this.auth) return { state: 'falta-autorizar', command: SCOPE_COMMAND, code: fromBrowser ? this.auth.code : null, url: fromBrowser ? this.auth.url : null };
    const s = await this.load();
    const age = this.now() - s.checkedAt;
    // Estado de antes da lista de privados (`privateIds` null): relê já, senão o selo ficaria oculto até 3 h.
    const due = age >= READ_TTL_MS || (s.last?.state === 'falta-autorizar' && age >= SCOPE_RECHECK_MS) || (s.last !== null && s.privateIds === null);
    if (!this.running && due) void this.refresh().catch(() => {});
    return s.last ?? { state: 'ok', percent: null, used: null, included: null, unit: null, note: 'ainda sem leitura', readAt: null };
  }

  /** O que a rota devolve: o estado de `view` mais os projetos de repositório privado, lidos do que já está guardado (sem ir ao GitHub). Desligado: lista vazia. */
  async response(fromBrowser = false): Promise<MeterResponse> {
    const view = await this.view(fromBrowser);
    if (view.state === 'desligado') return { ...view, privateProjectIds: [] };
    return { ...view, privateProjectIds: [...((await this.load()).privateIds ?? [])] };
  }

  /** Relógio de 3 h, sem a tela aberta: os avisos 75/90/100 saem sozinhos. Não segura o processo. Uma vez por processo; cada volta confere a opção. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), READ_TTL_MS);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (await this.deps.enabled()) await this.refresh();
  }

  /** Uma leitura por vez: pedidos iguais em voo dividem a mesma. */
  refresh(): Promise<void> {
    if (!this.running) this.running = this.read().finally(() => (this.running = null));
    return this.running;
  }

  /** Ligar a opção: se o escopo `user` faltar, pede ao gh uma vez (em segundo plano). Com o escopo já presente, não pede de novo. */
  async onEnable(): Promise<void> {
    if (!(await this.deps.enabled())) return;
    const token = await this.deps.token();
    const viewer = token ? await this.deps.client.viewer(token).catch(() => null) : null;
    // Escopos `null` (sem o cabeçalho, p.ex. token de grão fino): não dá para conferir, então não pede o gh.
    if (viewer?.scopes && !viewer.scopes.includes('user')) {
      await this.refresh();
      this.startScope();
      return;
    }
    await this.refresh();
  }

  /** Um `gh auth refresh` por vez, com prazo e kill no fim. Sem código/URL na saída, ou se o gh recusar, o dono recebe só o comando (`view`). */
  private startScope(): void {
    if (this.auth) return;
    const args = ['auth', 'refresh', '-h', 'github.com', '-s', 'user'];
    const child = this.deps.spawnGh ? this.deps.spawnGh(args) : spawn('gh', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const auth: Auth = { child, code: null, url: null };
    this.auth = auth;
    let text = '';
    const scan = (chunk: Buffer | string) => {
      text = (text + chunk.toString()).slice(-4000);
      auth.code = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(text)?.[1] ?? auth.code;
      auth.url = /https:\/\/github\.com\/login\/device\S*/.exec(text)?.[0] ?? auth.url;
    };
    child.stdout?.on('data', scan);
    child.stderr?.on('data', scan);
    const noCode = setTimeout(() => {
      if (!auth.code || !auth.url) child.kill();
    }, CODE_WAIT_MS);
    const limit = setTimeout(() => child.kill(), AUTH_TIMEOUT_MS);
    let ended = false;
    const end = (ok: boolean) => {
      if (ended) return;
      ended = true;
      clearTimeout(noCode);
      clearTimeout(limit);
      if (this.auth === auth) this.auth = null;
      if (ok) void this.refresh().catch(() => {});
      else this.log('[actions-meter] o gh não concluiu a autorização do escopo user: o dono roda o comando da tela');
    };
    child.on('close', (code) => end(code === 0));
    child.on('error', () => end(false));
  }

  private async read(): Promise<void> {
    if (!(await this.deps.enabled())) return;
    const s = await this.load();
    // A lista de projetos entra antes de tudo: o selo precisa saber quem é privado também nos estados de autorizar e de erro. Falhou: a lista anterior fica e o `compute` tenta de novo.
    const projects = await this.deps.projects().catch(() => null);
    if (projects) s.privateIds = projects.filter((p) => p.isPrivate === true).map((p) => p.id).sort();
    try {
      s.last = await this.compute(s, projects);
    } catch (err) {
      s.last = failure(err);
    }
    s.checkedAt = this.now();
    await this.save(s);
  }

  private async compute(s: Stored, listed: MeterProject[] | null): Promise<Kept> {
    const token = await this.deps.token();
    if (!token) return { state: 'erro', reason: 'o gh desta máquina não está logado (gh auth login)' };
    const viewer = await this.deps.client.viewer(token);
    // Escopos `null`: sem como conferir; a leitura diz (403 = sem permissão).
    if (viewer.scopes && !viewer.scopes.includes('user')) return { state: 'falta-autorizar', command: SCOPE_COMMAND, code: null, url: null };

    const privates = (listed ?? (await this.deps.projects()))
      .filter((p) => p.isPrivate === true)
      .sort((a, b) => a.id.localeCompare(b.id));
    const readAt = new Date(this.now()).toISOString();
    if (!privates.length) return { state: 'ok', percent: null, used: null, included: null, unit: null, note: 'nenhum projeto com repositório privado: nada a medir', readAt };
    const mine = privates.filter((p) => p.owner?.toLowerCase() === viewer.login.toLowerCase());
    if (!mine.length) return { state: 'sem-permissao', reason: 'os repositórios privados são de organização: o medidor só lê a conta pessoal' };

    const d = new Date(this.now());
    const cycle = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const legacy = await this.deps.client.actionsBillingLegacy(viewer.login, token).catch((err: unknown) => {
      // 404/410: o endpoint antigo não existe (ou saiu do GitHub): vale o relatório novo, sem ficar preso em erro.
      if (err instanceof GitHubError && (err.status === 404 || err.status === 410)) return null;
      throw err;
    });
    let reading: Reading;
    if (legacy) {
      const percent = Math.min(100, Math.round((legacy.totalMinutes / legacy.includedMinutes) * 100));
      reading = { state: 'ok', percent, used: legacy.totalMinutes, included: legacy.includedMinutes, unit: 'min', note: null, readAt };
    } else {
      // Nomes dos repositórios privados da conta: `dono/repo` e o nome puro (o formato do relatório não foi conferido com resposta real).
      const repos = new Set(mine.flatMap((p) => (p.repo ? [`${viewer.login}/${p.repo}`.toLowerCase(), p.repo.toLowerCase()] : [])));
      reading = await this.usage(viewer.login, viewer.plan, token, d, readAt, repos);
    }
    if (reading.state === 'ok' && reading.percent !== null) await this.warn(s, cycle, reading.percent, mine[0]!.id, reading.used, reading.included, reading.unit);
    return reading;
  }

  /** Plataforma nova: o relatório do mês. O desconto é a parte da cota inclusa que cobriu o uso; valor líquido > 0 = cota estourada. */
  private async usage(login: string, plan: string | null, token: string, d: Date, readAt: string, repos: Set<string>): Promise<Reading> {
    const items = await this.deps.client.usageItems(login, token, d.getUTCFullYear(), d.getUTCMonth() + 1);
    // Só minutos dos repositórios privados: repositório público tem desconto no relatório e não é da cota. Linha sem nome fica (não dá para separar).
    const actions = items.filter(
      (i) => /actions/i.test(i.product) && MINUTE_SKU.test(i.sku) && (i.repositoryName === null || repos.has(i.repositoryName.toLowerCase())),
    );
    if (!actions.length) return { state: 'ok', percent: null, used: null, included: null, unit: null, note: 'sem %: o relatório deste mês não traz linhas de Actions', readAt };
    const net = actions.reduce((n, i) => n + i.netAmount, 0);
    const disc = actions.reduce((n, i) => n + i.discountAmount, 0);
    const used = Math.round(disc * 100) / 100;
    const included = plan ? INCLUDED_USD[plan] ?? null : null;
    if (net > 0) return { state: 'ok', percent: 100, used, included, unit: 'USD', note: 'cota estourada: há valor cobrado', readAt };
    if (!included) return { state: 'ok', percent: null, used, included: null, unit: 'USD', note: `sem %: plano ${plan ?? 'desconhecido'} fora da tabela de cota`, readAt };
    return { state: 'ok', percent: Math.min(100, Math.round((disc / included) * 100)), used, included, unit: 'USD', note: null, readAt };
  }

  /** Um aviso por limiar por ciclo. Se o aviso não sai, o limiar fica para a próxima leitura. Pulo de vários limiares: um aviso, com o maior. */
  private async warn(s: Stored, cycle: string, percent: number, projectId: string, used: number | null, included: number | null, unit: 'min' | 'USD' | null): Promise<void> {
    if (s.cycle !== cycle) {
      s.cycle = cycle;
      s.sent = [];
    }
    const crossed = THRESHOLDS.filter((t) => percent >= t && !s.sent.includes(t));
    if (!crossed.length) return;
    const top = Math.max(...crossed);
    const detail = used !== null && included !== null && unit ? ` (${used} de ${included} ${unit})` : '';
    const text = `Minutos do GitHub Actions: ${percent}% da cota do mês${detail}. ${top === 100 ? 'A cota acabou: o que passar disso é cobrado.' : 'A cota está acabando.'}`;
    try {
      await this.deps.notify(projectId, text);
      s.sent = [...s.sent, ...crossed];
    } catch (err) {
      this.log(`[actions-meter] aviso não saiu agora (${err instanceof Error ? err.message : String(err)}): a próxima leitura tenta de novo`);
    }
  }
}

function failure(err: unknown): Kept {
  if (err instanceof GitHubError && err.status === 403) return { state: 'sem-permissao', reason: 'o GitHub não deixou ler a cobrança desta conta com o login atual' };
  const reason = err instanceof GitHubError ? err.message : 'não consegui ler o uso agora';
  return { state: 'erro', reason };
}
