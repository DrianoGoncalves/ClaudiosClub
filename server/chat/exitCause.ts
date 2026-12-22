import { maskSecretQuery } from './secrets';

// A causa de um processo que caiu no meio do turno (Claude e Codex): código de saída, sinal, as últimas linhas do stderr (sem segredo) e a
// duração do turno. Fica estruturada (`ExitCause`) para o log da queda, para a retomada (`RetryInfo.cause`) e para o rótulo do aviso.
// O stderr de um CLI pode trazer cabeçalho de autenticação, chave e caminho de segredo: tudo passa por `scrubSecrets` antes de guardar.

/** O que se sabe da saída do processo. Nenhum campo traz segredo. */
export interface ExitCause {
  /** Código de saída; null se morreu por sinal (ou não houve). */
  code: number | null;
  /** Sinal que o encerrou (`SIGKILL`…); null se saiu sozinho. */
  signal: string | null;
  /** As últimas linhas do stderr, já sem segredo (uma por linha); vazio se não escreveu nada. */
  stderr: string;
  /** Quanto o turno rodou até a queda, em ms; null se não se sabe. */
  durationMs: number | null;
}

/** O rótulo da queda sem nenhum dado: o de sempre. */
export const UNKNOWN_DROP_LABEL = 'o processo caiu sem aviso';

const MASK = '[segredo]';
const MASK_PATH = '[caminho de segredo]';

const STDERR_RAW_MAX = 4_000;
const STDERR_LINES = 6;
const STDERR_LINE_MAX = 200;
const STDERR_MAX = 600;
const LABEL_STDERR_MAX = 80;
const LABEL_MAX = 220;

/** Sequências de cor e de cursor do terminal. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

const SECRET_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // Chave privada em bloco (até o fim dele, ou do texto se veio cortado).
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  // Cabeçalho de autenticação: o valor vai até o fim da linha (o esquema, "Bearer", faz parte dele).
  [/\b((?:proxy-)?authorization|(?:set-)?cookie|x-[\w-]*(?:token|key|secret|auth)[\w-]*)(["']?[ \t]*[:=][ \t]*)[^\r\n]*/gi, `$1$2${MASK}`],
  // Esquema solto com a credencial: "Bearer abc…", "Basic dXNl…".
  [/\b(bearer|basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  // NOME=valor ou "nome": "valor" quando o nome é de segredo (OPENAI_API_KEY=…, "access_token": "…", password: …).
  [/\b([\w.-]*(?:api[_-]?key|access[_-]?key|token|secret|passw(?:or)?d|pwd|credential|private[_-]?key)[\w.-]*)(["']?[ \t]*[:=][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gi, `$1$2${MASK}`],
  // Usuário e senha numa URL (postgres://user:senha@host).
  [/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, `$1${MASK}@`],
  // Formatos de chave dos provedores, mesmo sem o nome na frente.
  [/\bsk-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,})/g, MASK],
  [/\b(?:AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abpors]-[A-Za-z0-9-]{10,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})/g, MASK],
  // JWT.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK],
];

/**
 * Uma palavra que é caminho de segredo: pasta `secrets`, `.ssh`, `.vps`, `.aws` ou `.gnupg` (com barra de um lado, para a palavra "secrets" solta não contar),
 * arquivo `.env`, chave privada, `.netrc`, `.npmrc`, `pairing.key`, ou extensão de chave/certificado.
 */
const SECRET_PATH =
  /(?:^|[\\/])(?:secrets?|\.ssh|\.vps|\.aws|\.gnupg)[\\/]|[\\/](?:secrets?|\.ssh|\.vps|\.aws|\.gnupg)(?:[^\w.-]|$)|(?:^|[\\/])(?:\.env(?:\.[\w-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.netrc|\.npmrc|pairing\.key)(?:[^\w.-]|$)|\.(?:pem|key|pfx|p12|kdbx)(?:[^\w.-]|$)/i;

/** Troca o que tem cara de segredo por uma marca. Texto sem segredo sai igual. */
export function scrubSecrets(text: string): string {
  let out = text.replace(ANSI, '');
  for (const [re, to] of SECRET_RULES) out = out.replace(re, to);
  out = maskSecretQuery(out);
  // Por palavra: o caminho inteiro (com unidade, aspas e vírgula) some, não só o pedaço.
  return out.replace(/\S+/g, (word) => (SECRET_PATH.test(word) ? MASK_PATH : word));
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** As últimas linhas do stderr, sem segredo, cada uma numa linha só e cortada; no máximo `STDERR_MAX` caracteres. */
export function stderrTail(raw: string): string {
  const lines = scrubSecrets(raw.slice(-STDERR_RAW_MAX))
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-STDERR_LINES)
    .map((l) => cut(l, STDERR_LINE_MAX));
  return lines.join('\n').slice(-STDERR_MAX);
}

/** O que o processo deixou ao sair. `code`/`signal` vêm do evento de saída do Node; o stderr é cru (o que o processo escreveu). */
export function buildExitCause(o: { code?: number | null; signal?: string | null; stderr: string; durationMs: number | null }): ExitCause {
  return {
    code: typeof o.code === 'number' && Number.isFinite(o.code) ? Math.trunc(o.code) : null,
    signal: typeof o.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(o.signal) ? o.signal : null,
    stderr: stderrTail(o.stderr),
    durationMs: o.durationMs !== null && Number.isFinite(o.durationMs) ? Math.max(0, Math.round(o.durationMs)) : null,
  };
}

/** Há causa de verdade (sinal, código de erro ou stderr)? Código 0 e a duração sozinhos não dizem por que caiu. */
export function causeKnown(c: ExitCause | undefined): c is ExitCause {
  return !!c && (c.signal !== null || c.stderr !== '' || (c.code !== null && c.code !== 0));
}

/** `45 s`, `2 min 3 s`, `1 h 5 min`. */
export function durationText(ms: number): string {
  const s = Math.round(ms / 1000);
  if (ms < 1000) return `${ms} ms`;
  if (s < 60) return `${s} s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  const m = Math.floor((s % 3600) / 60);
  return m ? `${Math.floor(s / 3600)} h ${m} min` : `${s / 3600} h`;
}

/**
 * O motivo curto da queda para o aviso e a caixa: a causa quando há dado ("o processo caiu: sinal SIGKILL, após 2 min 3 s, stderr "…""),
 * senão o rótulo de sempre. Uma linha só, no máximo `LABEL_MAX` caracteres (o arquivo da retomada recusa `error` acima de 300).
 */
export function causeLabel(c: ExitCause | undefined): string {
  if (!causeKnown(c)) return UNKNOWN_DROP_LABEL;
  const parts: string[] = [];
  if (c.signal) parts.push(`sinal ${c.signal}`);
  if (c.code !== null && c.code !== 0) parts.push(`código ${c.code}`);
  if (c.durationMs !== null) parts.push(`após ${durationText(c.durationMs)}`);
  const last = c.stderr.split('\n').pop();
  if (last) parts.push(`stderr "${cut(last, LABEL_STDERR_MAX)}"`);
  return cut(`o processo caiu: ${parts.join(', ')}`, LABEL_MAX);
}

/** A linha do server.log para uma queda: tudo numa linha só (o stderr vai como JSON, sem quebra de linha solta). */
export function causeLogLine(sessionId: string, engine: 'claude' | 'codex', c: ExitCause | undefined): string {
  const head = `${sessionId}: queda do processo (${engine})`;
  if (!c) return `${head}: sem dados da saída`;
  const duration = c.durationMs === null ? 'desconhecida' : durationText(c.durationMs);
  return `${head}: código=${c.code ?? 'nenhum'} sinal=${c.signal ?? 'nenhum'} duração=${duration} stderr=${JSON.stringify(c.stderr)}`;
}
