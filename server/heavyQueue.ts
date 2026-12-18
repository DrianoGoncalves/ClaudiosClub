import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { RANK, acquire, currentHolder, dropSession, isHeavyCommand, release, reserve, waitingOrder } from '../scripts/hooks/heavy-lock.mjs';
import type { HolderInfo } from '../scripts/hooks/heavy-lock.mjs';
import { mycoHomeOf } from './mycoHome';

// A fila de validação pesada por máquina, do lado do servidor: a suíte que o Claudio’s Club roda (runTests: testes da entrega, da
// revisão e da mescla) entra na mesma fila do terminal dos funcionários (hook scripts/hooks/heavy-guard.mjs). A lógica e o formato
// da trava estão em scripts/hooks/heavy-lock.mjs; aqui só o encaixe no servidor.

/** A pasta da trava: uma por máquina (`<MYCO_HOME>/run/heavy`). O MYCO_HOME de teste a isola. */
export function heavyLockDir(): string {
  return path.join(mycoHomeOf(), 'run', 'heavy');
}

/** A variável com a chave da trava no ambiente do que o servidor rodou sob ela: quem nasce ali dentro é parte da mesma validação. */
export const HEAVY_HELD_ENV = 'MYCO_HEAVY_HELD';

/** A prioridade na fila (menor pega antes): mescla 0, prova 1, terminal 2 (padrão). Mesmos números do hook. */
export const HEAVY_RANK: Readonly<{ merge: number; proof: number; terminal: number }> = RANK;

/**
 * Quem pediu a validação sabe que ela está esperando a vez: `{ since, holder }` ao começar a esperar (`holder`: o nome de quem segura a fila agora) e `null` quando a espera acaba
 * (a vez chegou, o prazo passou ou a fila falhou). Só informa: erro aqui não derruba a validação (ver `safely`).
 */
export type HeavyWaitFn = (wait: { since: string; holder: string; holderSince?: string; holderInfo?: HolderInfo } | null) => void;

/** Quem espera a vez na máquina, todos os projetos, na ordem da fila: só projeto, card, título, funcionário, tipo e desde quando (ver `waitingOrder`). */
export function heavyWaiting(dir: string = heavyLockDir()) {
  return waitingOrder(dir);
}

/** `signal` abortado antes de a validação rodar, ou a espera passou do teto dela: a vez foi desistida, nada rodou. */
export class HeavyAbortedError extends Error {
  constructor() {
    super('a espera pela fila de validação foi cancelada');
    this.name = 'HeavyAbortedError';
  }
}

/** As opções de prioridade e de tempo de uma validação na fila (ver `withHeavyLock`). */
export interface HeavyRunOpts {
  /** A prioridade (menor pega antes; ver `HEAVY_RANK`). Padrão: o terminal. */
  rank?: number;
  /** Quando a espera começou (ms). A volta de uma espera mantém a vez de quando ela chegou primeiro. Padrão: agora. */
  arrivedAt?: number;
  /** O teto da espera desta chamada: passou, `HeavyAbortedError` (a vez não é tirada; quem chama decide). Sem ele, a espera não tem teto. */
  waitMaxMs?: number;
  /** O tempo de execução: começa quando a vez chega (a espera não entra). Passou, o `runSignal` aborta o comando. */
  runBudgetMs?: number;
  /** Quem pede e o quê (projeto, funcionário, card, título, tipo), para a fila mostrar; o que não for conhecido fica de fora. */
  info?: HolderInfo;
  /** Quem pede, para a vez de uma prova reservada passar a ela (ver `reserve`). Sem ele, a espera é anônima como antes. */
  owner?: string;
  /** Quem espera pergunta a cada volta se ainda quer a vez: `false` desiste (`HeavyAbortedError`, `run` não roda). Erro ao perguntar conta como "quer". */
  stillWanted?: () => Promise<boolean>;
}

/** Um processo da máquina, do que a árvore precisa: quem é o pai, desde quando existe e a linha de comando (só para ver se é validação pesada; nunca gravada). */
export interface ProcRow {
  pid: number;
  ppid: number;
  started: number;
  command: string;
}

const execFileP = promisify(execFile);

/** Os processos da máquina. Windows: PowerShell (CIM); outros: `ps`. Sem lista, a conversa fecha e a vez é solta, sem matar nada. */
export async function listProcesses(): Promise<ProcRow[]> {
  if (process.platform === 'win32') {
    const script =
      'Get-CimInstance Win32_Process | Select-Object @{n="pid";e={$_.ProcessId}},@{n="ppid";e={$_.ParentProcessId}},@{n="started";e={[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds()}},@{n="command";e={$_.CommandLine}} | ConvertTo-Json -Compress';
    // O caminho inteiro: sem ele, um PATH enxuto (serviço, teste) não acha o PowerShell.
    const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await execFileP(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { maxBuffer: 64 * 1024 * 1024 });
    const rows = JSON.parse(stdout || '[]');
    return (Array.isArray(rows) ? rows : [rows]).map((r) => ({ pid: Number(r.pid), ppid: Number(r.ppid), started: Number(r.started), command: String(r.command ?? '') }));
  }
  const { stdout } = await execFileP('ps', ['-eo', 'pid=,ppid=,etimes=,args='], { maxBuffer: 64 * 1024 * 1024 });
  const now = Date.now();
  return stdout
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), started: now - Number(m[3]) * 1000, command: m[4] ?? '' }));
}

/**
 * Os descendentes de `root` (não o próprio `root`) que começaram a partir de `since` e rodam validação pesada (ver `isHeavyCommand`). Só a árvore: o resto da máquina não entra.
 */
export function heavyTreeOf(root: number, rows: readonly ProcRow[], since: number): number[] {
  const kids = new Map<number, ProcRow[]>();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const out: number[] = [];
  const seen = new Set<number>([root]);
  const stack = [root];
  while (stack.length) {
    for (const k of kids.get(stack.pop()!) ?? []) {
      if (seen.has(k.pid)) continue;
      seen.add(k.pid);
      stack.push(k.pid);
      if (k.started >= since - 5_000 && isHeavyCommand(k.command)) out.push(k.pid);
    }
  }
  return out;
}

/**
 * A conversa fechou (`ChatManager.closeProcess`): solta a vez que ela deixou na fila da máquina (`dropSession`) e encerra a validação pesada que a árvore dela
 * ainda roda. Devolve o que matou (vazio: nada rodava, ou sem lista de processos). Prova, revisão e mescla do Club e o terminal sem sessão não são tocados.
 */
export async function dropConversation(
  session: string | null | undefined,
  o: { dir?: string; list?: () => Promise<ProcRow[]>; kill?: (pid: number) => void } = {},
): Promise<{ released: boolean; killed: number[] }> {
  const got = await dropSession(o.dir ?? heavyLockDir(), session);
  if (!got) return { released: false, killed: [] };
  const rows = await (o.list ?? listProcesses)().catch(() => [] as ProcRow[]);
  const killed = heavyTreeOf(got.pid, rows, got.since);
  const kill = o.kill ?? ((pid: number) => process.kill(pid, 'SIGKILL'));
  for (const pid of killed) {
    try {
      kill(pid);
    } catch {
      /* já saiu */
    }
  }
  return { released: true, killed };
}

/** Reserva a vez de uma prova que espera o teto de repetições (ver `reserve` em heavy-lock.mjs): quem a pediu e desde quando. */
export function heavyReserve(owner: string, o: { since: number; info?: HolderInfo }, dir: string = heavyLockDir()) {
  return reserve(dir, { owner, since: o.since, info: o.info, pid: process.pid });
}

/**
 * Uma checagem que lê o quadro, com a resposta guardada por `ttlMs`: a fila pergunta a cada volta (de segundo em segundo) e o quadro só é lido a esse prazo.
 */
export function cachedCheck(check: () => Promise<boolean>, ttlMs: number, now: () => number = () => Date.now()): () => Promise<boolean> {
  let at = -Infinity;
  let last = true;
  return async () => {
    if (now() - at >= ttlMs) {
      last = await check();
      at = now();
    }
    return last;
  };
}

const safely = (fn: () => void): void => {
  try {
    fn();
  } catch {
    /* quem observa a espera não derruba a validação */
  }
};

/**
 * Roda `run` na fila quando `command` é validação pesada (suíte completa, tsc do projeto); senão, direto. `run` recebe a chave da trava que
 * este servidor segura (o que ele abrir deve levá-la em `HEAVY_HELD_ENV`) ou null, sem trava, e o `runSignal`: aborta quando `signal` aborta
 * ou quando passa `runBudgetMs` desde que a vez chegou. `leaseMs`: o prazo da trava (o tempo que `run` pode levar): passou dele, a trava vale como órfã,
 * mesmo com o dono vivo. A espera não tem teto por padrão (nunca roda "sem trava" por ter esperado muito): o `signal` ou `waitMaxMs` a interrompem
 * com `HeavyAbortedError`, e `run` não roda. Só o disco da trava falhar roda sem a fila.
 * Quem roda DENTRO de uma validação que já tem a trava não espera por ela (esperaria a si mesmo, até o prazo): a suíte do Club tem testes que
 * chamam o runTests de verdade. Reconhece pela chave em `HEAVY_HELD_ENV` (a suíte que o servidor abriu) ou pela conversa dona da trava, que o
 * hook do terminal registra pelo MYCO_SESSION_ID (a suíte que um funcionário abriu).
 */
export async function withHeavyLock<T>(
  command: string,
  run: (held: string | null, runSignal: AbortSignal) => Promise<T>,
  o: { label: string; leaseMs: number; dir?: string; onWait?: HeavyWaitFn; signal?: AbortSignal } & HeavyRunOpts,
): Promise<T> {
  if (o.signal?.aborted) throw new HeavyAbortedError();
  // A execução: aborta com quem pediu e com o orçamento dela (que começa quando `run` começa).
  const execute = async (held: string | null): Promise<T> => {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    o.signal?.addEventListener('abort', abort, { once: true });
    const timer = o.runBudgetMs ? setTimeout(abort, o.runBudgetMs) : undefined;
    try {
      return await run(held, ctl.signal);
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', abort);
    }
  };
  if (!isHeavyCommand(command)) return execute(null);
  const dir = o.dir ?? heavyLockDir();
  const key = `server:${process.pid}:${randomUUID()}`;
  // A espera: aborta com quem pediu e com o teto desta chamada (quando há).
  const wait = new AbortController();
  const stopWait = () => wait.abort();
  o.signal?.addEventListener('abort', stopWait, { once: true });
  const waitTimer = o.waitMaxMs ? setTimeout(stopWait, o.waitMaxMs) : undefined;
  let held = false;
  try {
    const session = process.env.MYCO_SESSION_ID;
    const heldKey = process.env[HEAVY_HELD_ENV];
    const mine = session || heldKey ? await currentHolder(dir) : null;
    const nested = !!mine && ((!!heldKey && mine.key === heldKey) || (!!session && !!mine.owner && (mine.owner === session || mine.owner.startsWith(`${session}:`))));
    if (!nested) {
      const got = await acquire({
        dir,
        key,
        pid: process.pid,
        label: o.label,
        leaseMs: o.leaseMs,
        rank: o.rank ?? HEAVY_RANK.terminal,
        arrivedAt: o.arrivedAt,
        info: o.info,
        owner: o.owner ?? null,
        // Quem não consegue perguntar segue esperando (não larga a vez por erro de leitura, nem roda sem a fila).
        stillWanted: o.stillWanted && (async () => { try { return await o.stillWanted!(); } catch { return true; } }),
        // Sem teto: quem espera segue esperando (só o `signal` ou o teto da chamada desistem). A trava órfã (prazo vencido ou dono morto) é tirada pelo `acquire`: é a rede de segurança.
        maxWaitMs: Infinity,
        signal: wait.signal,
        onWait: (holder) => {
          const since = new Date().toISOString();
          const holderSince = Number.isFinite(holder.since) ? new Date(holder.since).toISOString() : undefined;
          console.log(`[fila] ${o.label}: esperando a vez (outra validação pesada roda: ${holder.label || 'sem nome'}${holderSince ? `, desde ${holderSince}` : ''})`);
          safely(() => o.onWait?.({ since, holder: holder.label || 'sem nome', ...(holderSince && { holderSince }), ...(holder.info && { holderInfo: holder.info }) }));
        },
      });
      held = got.acquired;
      if (got.aborted) {
        safely(() => o.onWait?.(null));
        throw new HeavyAbortedError();
      }
    }
  } catch (err) {
    if (err instanceof HeavyAbortedError) throw err;
    console.warn(`[fila] ${o.label}: sem a fila (${err instanceof Error ? err.message : String(err)}); roda sem trava`);
  } finally {
    clearTimeout(waitTimer);
    o.signal?.removeEventListener('abort', stopWait);
  }
  // Desistiu entre pegar a vez e rodar: solta e não roda.
  if (o.signal?.aborted) {
    if (held) await release(dir, key).catch(() => {});
    safely(() => o.onWait?.(null));
    throw new HeavyAbortedError();
  }
  // Acabou a espera (pegou a vez ou o disco da fila falhou): a suíte vai rodar.
  safely(() => o.onWait?.(null));
  try {
    return await execute(held ? key : null);
  } finally {
    if (held) await release(dir, key).catch(() => {});
  }
}
