import type { StagingConfig } from '../stagingPolicy';

// O comando que o `staging_subir` (sshMcp.ts) manda ao VPS: um shell POSIX montado só com valores já validados (script e URL do staging.json, SHA em hex,
// id da ficha, branch). O lock é um `mkdir` no VPS, valendo entre sessões e processos, e cobre do deploy à checagem de saúde. Nada aqui vem de texto livre.

/** Sai com este código quando o staging está em uso (o lock é de outro). */
export const STAGING_BUSY = 75;
/** Sai com este código, sem tocar no lock, quando o VPS não tem `timeout` (sem ele o deploy não tem prazo e o TTL do lock deixa de valer). */
export const STAGING_NO_TIMEOUT = 76;
type Prazo = Pick<StagingConfig, 'timeoutSec' | 'healthRetries' | 'health'>;
/** Pior caso de uma tentativa da saúde: URL = curl 10 s + 5 s de pausa (reserva 20); comando = 60 s + 5 s do `-k` + 5 s de pausa. */
const healthAttemptSec = (c: Pick<StagingConfig, 'health'>): number => ('url' in c.health ? 20 : 70);
/** O lock vale o prazo do deploy + as tentativas da saúde + folga: depois disso é órfão e pode ser tomado. */
export const lockTtlSec = (c: Prazo): number => c.timeoutSec + c.healthRetries * healthAttemptSec(c) + 120;
/** Prazo do ssh local: menor que o do lock, para o remoto terminar antes de o lock poder ser tomado. */
export const stagingSshMs = (c: Prazo): number => (c.timeoutSec + c.healthRetries * healthAttemptSec(c) + 60) * 1000;

/** Entre aspas simples no shell (o valor já não tem aspa; a troca cobre o comando de saúde, que é livre). */
const sq = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;

export interface StagingRun {
  cfg: StagingConfig;
  sha: string;
  branch: string;
  /** Id da ficha (para o aviso de "em uso por"). */
  who: string;
  /** Identifica as linhas de resultado: a saída do script não consegue forjá-las. */
  nonce: string;
  /** Id do projeto: o lock padrão é um por projeto (`$HOME/.myco-staging-<id>.lock`), não um por usuário do VPS. */
  projectId: string;
  /** Pasta do lock no VPS (aspas simples; troca o padrão). Os testes trocam. */
  lockDir?: string;
}

/** O id vira parte de um nome de pasta entre aspas duplas: só `[A-Za-z0-9._-]`; os últimos 100 caracteres bastam para distinguir. */
export const lockNameOf = (projectId: string): string => `.myco-staging-${projectId.replace(/[^A-Za-z0-9._-]/g, '_').slice(-100)}.lock`;

export const markerOf = (nonce: string): string => `::myco:${nonce}::`;

/** O texto do comando remoto (para o `/bin/sh -c`, via `wrapSh`). */
export function stagingScript(r: StagingRun): string {
  const m = markerOf(r.nonce);
  const ttl = lockTtlSec(r.cfg);
  const ttlMin = Math.ceil(ttl / 60);
  const lock = r.lockDir ? sq(r.lockDir) : `"$HOME/${lockNameOf(r.projectId)}"`;
  const attempt =
    'url' in r.cfg.health
      ? `code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 ${sq(r.cfg.health.url)} 2>/dev/null); case "$code" in 2*|3*) ok=0;; *) ok=1;; esac`
      : `timeout -k 5 60 /bin/sh -c ${sq(r.cfg.health.command)} 2>&1; ok=$?; code=$ok`;
  const needCurl = 'url' in r.cfg.health ? 'command -v curl >/dev/null 2>&1' : 'true';
  return [
    // Sem `timeout` o deploy não teria prazo e o TTL do lock não valeria: recusa antes de tomar o lock.
    `if ! command -v timeout >/dev/null 2>&1; then echo "${m} notimeout"; exit ${STAGING_NO_TIMEOUT}; fi`,
    `d=${lock}`,
    `now=$(date +%s)`,
    `own=0; stolen=0`,
    `if mkdir "$d" 2>/dev/null; then own=1; else`,
    // Órfão: passou do prazo (início gravado no lock; sem ele, a idade da pasta).
    // ponytail: entre medir a idade e tomar o lock, outro pode ter tomado (o rm apagaria o dele), janela de milissegundos; trocar por rename atômico se virar problema.
    `stale=0`,
    `if [ -s "$d/info" ]; then s=$(sed -n 1p "$d/info"); case "$s" in ''|*[!0-9]*) s=0;; esac; [ $((now-s)) -gt ${ttl} ] && stale=1; else [ -n "$(find "$d" -maxdepth 0 -mmin +${ttlMin} 2>/dev/null)" ] && stale=1; fi`,
    `if [ $stale = 1 ] && rm -rf "$d" && mkdir "$d" 2>/dev/null; then own=1; stolen=1; fi`,
    `fi`,
    `if [ $own = 0 ]; then echo "${m} busy $(sed -n '1p;2p;3p;4p' "$d/info" 2>/dev/null | tr '\\n' ' ')"; exit ${STAGING_BUSY}; fi`,
    // A 5ª linha do info é o nonce desta execução: o trap só apaga o lock se ainda for o seu (outra sessão pode tê-lo tomado como órfão).
    `me=${sq(r.nonce)}`,
    `printf '%s\\n%s\\n%s\\n%s\\n%s\\n' "$now" ${sq(r.who)} ${sq(r.branch)} ${sq(r.sha)} "$me" > "$d/info"`,
    `trap 'if [ "$(sed -n 5p "$d/info" 2>/dev/null)" = "$me" ]; then rm -rf "$d"; fi' EXIT; trap 'exit 143' HUP INT TERM`,
    `[ $stolen = 1 ] && echo "${m} stolen"`,
    `timeout -k 5 ${r.cfg.timeoutSec} ${sq(r.cfg.deployScript)} ${sq(r.sha)} 2>&1`,
    `rc=$?; echo "${m} deploy $rc"`,
    `if [ $rc -eq 0 ]; then if ${needCurl}; then ok=1; code=0; i=0; while [ $i -lt ${r.cfg.healthRetries} ]; do ${attempt}; [ $ok = 0 ] && break; i=$((i+1)); [ $i -lt ${r.cfg.healthRetries} ] && sleep 5; done; echo "${m} health $ok $code"; else echo "${m} health nocurl"; fi; fi`,
    `exit $rc`,
  ].join('\n');
}

/** O comando para o ssh: o script dentro de `/bin/sh -c` (o shell de login do usuário pode ser outro). */
export const wrapSh = (script: string): string => `exec /bin/sh -c ${sq(script)}`;

export interface StagingResult {
  busy?: { since: number | null; who: string; branch: string; sha: string };
  stolen: boolean;
  /** O VPS não tem `timeout`: nada rodou e o lock não foi tomado. */
  noTimeout?: boolean;
  deployExit: number | null;
  /** `ok`, `falhou`, `sem-curl` ou `nao-rodou` (o deploy falhou antes). */
  health: 'ok' | 'falhou' | 'sem-curl' | 'nao-rodou';
  healthCode: string | null;
  /** A saída sem as linhas de resultado. */
  output: string;
}

/** Separa as linhas de resultado (`::myco:<nonce>::`) da saída do script. */
export function parseStagingOutput(stdout: string, nonce: string): StagingResult {
  const m = markerOf(nonce);
  const res: StagingResult = { stolen: false, deployExit: null, health: 'nao-rodou', healthCode: null, output: '' };
  const keep: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(`${m} `)) {
      keep.push(line);
      continue;
    }
    const [kind, ...rest] = line.slice(m.length + 1).trim().split(/\s+/);
    if (kind === 'busy') {
      const [since = '', who = '', branch = '', sha = ''] = rest;
      res.busy = { since: /^\d+$/.test(since) ? Number(since) : null, who, branch, sha };
    } else if (kind === 'stolen') res.stolen = true;
    else if (kind === 'notimeout') res.noTimeout = true;
    else if (kind === 'deploy') res.deployExit = /^\d+$/.test(rest[0] ?? '') ? Number(rest[0]) : null;
    else if (kind === 'health') {
      if (rest[0] === 'nocurl') res.health = 'sem-curl';
      else {
        res.health = rest[0] === '0' ? 'ok' : 'falhou';
        res.healthCode = rest[1] ?? null;
      }
    }
  }
  res.output = keep.join('\n').trim();
  return res;
}
