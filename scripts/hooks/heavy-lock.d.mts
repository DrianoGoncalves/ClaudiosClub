// Tipos de heavy-lock.mjs (o servidor importa o .mjs; o hook roda ele direto, sem build).

export const LOCK_FILE: string;
/** Quanto um pedido negado no teto guarda a vez para a repetição da mesma conversa. */
export const REPEAT_MS: number;
/** Depois disto de espera, o pedido sobe para a classe 0 (a da mescla; dentro dela, a mescla de origem vem antes das envelhecidas). */
export const AGING_MS: number;
/** Depois disto de espera (4 × `AGING_MS`), o pedido sobe para a classe -1, à frente até da mescla. */
export const STARVED_MS: number;

/** A prioridade na fila (menor pega antes): mescla 0, prova 1, terminal 2 (padrão). */
export const RANK: Readonly<{ merge: 0; proof: 1; terminal: 2 }>;

/** Quem pede e o quê, só o que se conhece (`infoOf`). */
export interface HolderInfo {
  project?: string;
  staffId?: string;
  taskId?: string;
  title?: string;
  /** `cartão`: o botão "rodar testes" do card. */
  kind?: 'prova' | 'revisão' | 'mescla' | 'terminal' | 'cartão';
}

/** O que fica no arquivo da trava. */
export interface HeavyHolder {
  /** Quem pediu e o quê, quando conhecido (ausente quando não). */
  info?: HolderInfo;
  /** A chamada que a pegou (quem pega solta com a mesma). */
  key: string;
  /** Quem pediu: a conversa (`<id>` ou `<id>:<agent>`), ou null (o servidor). */
  owner: string | null;
  /** O processo que a segura enquanto vale; morto = órfã. */
  pid: number;
  label: string;
  since: number;
  /** Depois disto a trava é órfã, mesmo com o processo vivo. */
  expiresAt: number;
}

export interface AcquireOptions {
  dir: string;
  key: string;
  owner?: string | null;
  pid: number;
  label?: string;
  leaseMs: number;
  /** Quanto esperar pela vez; `Infinity` espera sem teto (só o `signal` interrompe). */
  maxWaitMs: number;
  pollMs?: number;
  /** Chamada quando a trava está com outro e vai esperar, e de novo cada vez que quem segura muda. */
  onWait?: (holder: HeavyHolder) => void;
  /** Quem pediu desistiu da vez: a espera acaba na hora com `acquired: false, aborted: true`, sem pegar a trava. */
  signal?: AbortSignal;
  /** Checado a cada volta da espera: `false` desiste como o `signal` (sem pegar a trava). Não deve lançar. */
  stillWanted?: () => boolean | Promise<boolean>;
  /** Prioridade na fila (menor pega antes; ver `RANK`). Padrão: o terminal (2). */
  rank?: number;
  /** Quando a espera começou (ms): empate de prioridade pela chegada; a volta de uma prova mantém a vez. Padrão: agora. */
  arrivedAt?: number;
  /** Quem pede e o quê (ver `HolderInfo`); o que não for conhecido fica de fora. */
  info?: HolderInfo;
  /** O processo que espera (morto = sai da fila). Padrão: o processo atual. */
  waiterPid?: number;
  now?: () => number;
  alive?: (pid: number) => boolean;
}

export interface AcquireResult {
  acquired: boolean;
  /** A espera foi cancelada pelo `signal` (nunca com `acquired: true`). */
  aborted?: boolean;
  waitedMs: number;
  /** Com `acquired: false`, quem segurava ao fim da espera. */
  holder: HeavyHolder | null;
}

export function pidAlive(pid: number): boolean;
export function currentHolder(dir: string, o?: { now?: number; alive?: (pid: number) => boolean }): Promise<HeavyHolder | null>;
export function acquire(o: AcquireOptions): Promise<AcquireResult>;
export function release(dir: string, key: string): Promise<void>;
/** Reserva a vez de uma prova retida pelo teto (ver `RESERVE_MS`): entra na fila com `since` (ms) e some sem renovação. */
/** A conversa fechou: solta o que ela deixou na fila (pedido de terminal, com a sessão como dono). Devolve o que segurava (o `pid` é o dono da trava), ou null. */
export function dropSession(dir: string, session: string | null | undefined): Promise<{ pid: number; since: number; key: string } | null>;
export function reserve(dir: string, o: { owner: string; since: number; info?: HolderInfo; pid: number; now?: number }): Promise<void>;
export const RESERVE_MS: number;
/** Quem espera a vez na máquina, na ordem da fila: projeto, card, título, funcionário, tipo e `since` (ISO). Sem comando, caminho nem pid. */
export function waitingOrder(dir: string, o?: { now?: number; alive?: (pid: number) => boolean }): Promise<Array<HolderInfo & { since: string }>>;
/** Desde quando (ms) a conversa `session` espera a vez (registro em `espera/`, ver acquire), pelo processo do hook ainda vivo; null = não espera. */
export function waitingSince(dir: string, session: string | null | undefined, o?: { alive?: (pid: number) => boolean }): number | null;
/** O comando (texto de uma chamada de terminal) espera a vez na fila de validação pesada? Qualquer rodada de testes, ou o tsc do projeto. */
export function isHeavyCommand(command: unknown, depth?: number): boolean;
/** O comando roda a suíte inteira de testes (sem arquivo nem filtro) ou o tsc do projeto? */
export function isFullSuiteCommand(command: unknown, depth?: number): boolean;
