// A fila de validação pesada por máquina: suíte completa de testes e tsc do projeto inteiro rodam uma por vez, as outras esperam.
// Quem a usa: o hook heavy-guard.mjs (terminal dos funcionários, Claude Code) e o `runTests` do servidor (server/heavyQueue.ts).
// Sem dependências: o hook roda com o node puro, direto desta pasta (ou da cópia na pasta da conversa, ver launch.ts).
//
// Trava = um arquivo `heavy.lock` (JSON) criado só se não existir (`wx`). Ela é de um processo vivo e tem prazo: vale como "órfã" (qualquer
// um a tira) quando o processo dono morreu OU o prazo passou. O prazo cobre o que o pid não cobre: no hook, o dono é o processo do Claude
// (que vive mais que o comando) e uma chamada negada depois do hook nunca chega ao hook de saída (PostToolUse não dispara).
// Tirar uma órfã confere o conteúdo logo antes de apagar; sobra uma janela mínima em que duas esperas apagam a trava uma da outra
// (o pior caso é rodar duas validações juntas, como era sem a fila).

import { createHash } from 'node:crypto';
import { promises as fs, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const LOCK_FILE = 'heavy.lock';
/** Pasta, dentro da pasta da trava, das esperas em fila: um arquivo por espera (quem é, de que processo, com que prioridade e desde quando). */
const WAIT_DIR = 'espera';
/** A prioridade na fila (menor pega antes): a mescla de card aprovado, a prova da entrega (para pedir a revisão), o terminal dos funcionários (padrão). */
export const RANK = Object.freeze({ merge: 0, proof: 1, terminal: 2 });
/** Trava que não dá para ler (ainda sendo escrita): vale por tanto tempo, depois é lixo. */
const UNREADABLE_MS = 5_000;
/** O pedido negado no teto guarda a vez este tempo: a mesma conversa, pedindo o mesmo comando de novo, volta com a vez de quando chegou (ponytail: 2 min de vaga parada no pior caso, quando a conversa não repete; a fila nunca fica presa além disso). */
export const REPEAT_MS = 120_000;
/** Pedido que espera isto (2 prazos do hook, 13 min cada) sobe para a classe 0 (a da mescla): dentro dela, a mescla de origem vem primeiro (ver `order`) e o resto segue a ordem de chegada. */
export const AGING_MS = 2 * 13 * 60_000;
/** Pedido que espera isto (4 × `AGING_MS`) sobe para a classe -1, à frente até da mescla: é o teto de espera de prova e terminal, que a mescla de origem à frente das envelhecidas não pode furar. */
export const STARVED_MS = 4 * AGING_MS;
/** A reserva de uma prova que espera o teto de repetições (`reserve`) vale este tempo sem renovação: o tick a renova; quem não a usa, some sozinha. ponytail: 5 min sem renovar, depende de o tick rodar sempre; a espera de um card que o tick não alcança some antes da vez. */
export const RESERVE_MS = 5 * 60_000;

/** Espera `ms`; com `signal`, acaba antes se ele abortar (o timer sai junto, sem segurar o processo). */
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

/** O processo existe (o mesmo critério de server/chat/registry.ts). */
/**
 * Quem espera a vez na máquina (todos os projetos), na ordem da fila: só projeto, card, título, funcionário, tipo e desde quando (nada de comando, caminho nem pid).
 * Espera de processo morto e negada sem repetir a tempo não conta (a mesma regra de `blocker`).
 */
export async function waitingOrder(dir, { now = Date.now(), alive = pidAlive } = {}) {
  const names = await fs.readdir(path.join(dir, WAIT_DIR)).catch(() => []);
  const recs = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const rec = await fs.readFile(path.join(dir, WAIT_DIR, name), 'utf8').then((raw) => JSON.parse(raw), () => null);
    if (!rec || typeof rec !== 'object' || !Number.isFinite(Number(rec.since)) || (rec.kept ? !fresh(rec, now, alive) : !alive(rec.pid))) continue;
    recs.push(rec);
  }
  recs.sort((a, b) => order(a, b, now));
  return recs.map((rec) => ({ ...(rec.info ?? {}), since: new Date(Number(rec.since)).toISOString() }));
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Lê a trava: `{ raw, rec }`; `rec` null = texto que não é uma trava; `null` = não existe. */
async function readLock(file) {
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const rec = JSON.parse(raw);
    return { raw, rec: rec && typeof rec === 'object' && !Array.isArray(rec) ? rec : null };
  } catch {
    return { raw, rec: null };
  }
}

/** A trava que está valendo agora (null = livre ou órfã); não apaga nada. */
export async function currentHolder(dir, { now = Date.now(), alive = pidAlive } = {}) {
  const file = path.join(dir, LOCK_FILE);
  const lock = await readLock(file);
  if (!lock) return null;
  return (await staleness(file, lock, now, alive)) ? null : lock.rec;
}

/** Órfã: o dono morreu, o prazo passou ou o texto não é uma trava (e já não está sendo escrito). */
async function staleness(file, lock, now, alive) {
  if (!lock.rec) {
    const stat = await fs.stat(file).catch(() => null);
    return !stat || now - stat.mtimeMs > UNREADABLE_MS;
  }
  const { pid, expiresAt } = lock.rec;
  return !(typeof expiresAt === 'number' && expiresAt > now) || !alive(pid);
}

const INFO_KINDS = new Set(['prova', 'revisão', 'mescla', 'terminal', 'cartão']);

/**
 * Quem pede e o quê, só o que se conhece (projeto, funcionário, card, título, tipo): o resto (comando, caminho, variável de ambiente) não entra no registro, que a fila mostra.
 * Vazio = `undefined` (o registro não leva o campo).
 */
export function infoOf(info) {
  if (!info || typeof info !== 'object') return undefined;
  const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const out = {
    project: text(info.project, 80),
    staffId: text(info.staffId, 60),
    taskId: text(info.taskId, 40),
    title: text(info.title, 120),
    kind: INFO_KINDS.has(info.kind) ? info.kind : undefined,
  };
  const kept = Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
  return Object.keys(kept).length ? kept : undefined;
}

/**
 * Tenta pegar a trava. Devolve `null` quando pegou, ou o registro de quem a segura. `undefined`: tirou uma órfã, tente de novo já.
 * `owner` igual ao do registro (com outra `key`): a chamada anterior do mesmo dono já acabou (negada ou interrompida, sem hook de saída):
 * a trava é dele, e é reaproveitada.
 * EPERM/EBUSY (Windows: o arquivo acabou de ser apagado por outro processo, ou o antivírus o segura) tenta de novo logo; persistindo, erra como disco quebrado.
 */
async function attempt(file, rec, now, alive) {
  for (let tries = 0; ; tries++) {
    try {
      await fs.writeFile(file, JSON.stringify(rec), { flag: 'wx' });
      return null;
    } catch (err) {
      if (err?.code === 'EEXIST') break;
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && tries < 20) {
        await sleep(50);
        continue;
      }
      throw err;
    }
  }
  const lock = await readLock(file);
  if (!lock) return undefined; // saiu entre o `wx` e a leitura
  if (lock.rec?.key === rec.key) return null; // já é nossa (hook repetido)
  const mine = !!rec.owner && lock.rec?.owner === rec.owner;
  if (mine || (await staleness(file, lock, now, alive))) {
    const again = await readLock(file);
    if (again && again.raw === lock.raw) await fs.unlink(file).catch(() => {});
    return undefined;
  }
  return lock.rec ?? { key: '', owner: null, pid: 0, label: '', since: now, expiresAt: now + UNREADABLE_MS }; // sendo escrita agora
}

/**
 * Espera a vez e pega a trava. `acquired: false` = passou de `maxWaitMs` (quem chama decide: o hook nega e o agente repete a chamada, nunca segue sem trava; o servidor espera sem teto). `onWait`: ao começar a esperar e a cada vez que quem segura muda.
 * `key` identifica a chamada (quem pega solta com a mesma); `owner`, quem a pediu (uma conversa); `pid`, o processo que a segura
 * enquanto vale (morreu = órfã); `leaseMs`, o prazo. `signal`: quem pediu desistiu da vez; a espera acaba na hora com `acquired: false, aborted: true`
 * (e a trava não é pega: quem chama não deve rodar nada). `stillWanted`: checado a cada volta da espera; `false` desiste como o `signal` (sem pegar a trava). Não deve lançar.
 * Fila: quem espera entra num registro em `espera/`. A vaga livre é pega só pelo primeiro da fila: menor `rank` (ver `RANK`), empate por `arrivedAt`
 * (quando a espera começou; padrão, a chegada a esta chamada). Sem `rank` (todos iguais), é a ordem de chegada. `waiterPid`: o processo que espera (morto = sai da fila).
 */
export async function acquire({
  dir,
  key,
  owner = null,
  pid,
  label = '',
  leaseMs,
  maxWaitMs,
  pollMs = 1_000,
  onWait,
  signal,
  stillWanted,
  rank = RANK.terminal,
  arrivedAt,
  info,
  waiterPid = process.pid,
  now = () => Date.now(),
  alive = pidAlive,
}) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, LOCK_FILE);
  const started = now();
  const me = { key, owner, rank, since: arrivedAt ?? started, pid: waiterPid, label: String(label).slice(0, 120), info: infoOf(info) }; // owner: a conversa (o relógio do turno a lê, ver waitingSince)
  let notified = null; // a chave de quem segura a vez que `onWait` já ouviu: avisa de novo só quando a trava muda de mãos
  let keep = false; // negada no teto: a vez fica guardada para a repetição da mesma conversa (ver `repeatOf`)
  // Com folga aleatória (as esperas não batem juntas na trava), sem passar do limite de espera.
  const pause = () => sleep(Math.max(10, Math.min(pollMs + Math.random() * pollMs * 0.5, maxWaitMs - (now() - started))), signal);
  // A vez guardada (repetição ou reserva) é tirada só DEPOIS de entrar na fila: sem essa ordem, a vaga ficaria livre entre as duas e um terminal a pegaria.
  const adopted = owner ? await repeatOf(dir, me, started, alive) : { since: Infinity, files: [] };
  me.since = Math.min(me.since, adopted.since);
  await enlist(dir, me);
  await Promise.all(adopted.files.map((file) => fs.unlink(file).catch(() => {})));
  try {
    for (;;) {
      if (signal?.aborted) return { acquired: false, aborted: true, waitedMs: now() - started, holder: null };
      if (stillWanted && !(await stillWanted())) return { acquired: false, aborted: true, waitedMs: now() - started, holder: null };
      const at = now();
      const lock = await readLock(file);
      // Trava da mesma conversa (chamada anterior negada ou interrompida, sem hook de saída): é reaproveitada, não se espera a si mesmo (ver `attempt`).
      const again = !!owner && lock?.rec?.owner === owner;
      if (lock && !again && !(await staleness(file, lock, at, alive))) {
        const holder = lock.rec ?? { key: '', owner: null, pid: 0, label: '', since: at, expiresAt: at + UNREADABLE_MS };
        if (now() - started >= maxWaitMs) {
          keep = !!owner;
          return { acquired: false, waitedMs: now() - started, holder };
        }
        if (notified !== holder.key) {
          notified = holder.key;
          onWait?.(holder);
        }
        await pause();
        continue;
      }
      // Vaga livre, órfã ou da mesma conversa: só pega quem está na frente da fila (a própria conversa não espera a fila).
      const first = again ? null : await blocker(dir, me, alive, at);
      if (first) {
        if (now() - started >= maxWaitMs) {
          keep = !!owner;
          return { acquired: false, waitedMs: now() - started, holder: first };
        }
        await pause();
        continue;
      }
      const rec = { key, owner, pid, label: me.label, since: at, expiresAt: at + leaseMs, ...(me.info && { info: me.info }) };
      const holder = await attempt(file, rec, at, alive);
      if (holder === null) return { acquired: true, waitedMs: now() - started, holder: null };
      if (holder === undefined) {
        await sleep(25); // tirou uma órfã (ou a trava saiu sozinha): tenta já, sem girar à toa se o disco recusar
        continue;
      }
      // Outro pegou entre a leitura e o `wx`: a próxima volta o vê como ocupada.
      await pause();
    }
  } finally {
    // Negada no teto: o registro fica para a repetição; qualquer outro fim sai da fila. Ao contrário da espera normal (`pid` = o processo que espera, que morre
    // com o hook), o `pid` do registro negado é o DONO da trava (`pid` do acquire, vivo enquanto a conversa vive): `fresh` testa esse dono, não o processo do hook.
    if (keep) await fs.writeFile(waitFile(dir, me.key), JSON.stringify({ ...me, pid, kept: true, seen: now() })).catch(() => {});
    else await delist(dir, key);
  }
}

/** Entra na fila de espera (o arquivo é o que as outras esperas leem). */
async function enlist(dir, me) {
  await fs.mkdir(path.join(dir, WAIT_DIR), { recursive: true });
  await fs.writeFile(waitFile(dir, me.key), JSON.stringify(me));
}

/** Sai da fila de espera. */
const delist = (dir, key) => fs.unlink(waitFile(dir, key)).catch(() => {});

const waitFile = (dir, key) => path.join(dir, WAIT_DIR, `${createHash('sha256').update(String(key)).digest('hex').slice(0, 32)}.json`);

/** O registro negado ainda guarda a vez: o dono vivo e visto há menos de `REPEAT_MS`. Os de espera normal valem pelo processo que espera (ver `blocker`). */
const fresh = (rec, at, alive) => alive(rec.pid) && at - rec.seen <= (rec.reserve ? RESERVE_MS : REPEAT_MS);

/**
 * Reserva a vez de uma prova que espera o teto de repetições (ver `retryProofs`): entra na fila com a hora em que foi pedida (`since`), na classe da prova,
 * e some sem renovação (`RESERVE_MS`). A prova, quando roda, leva a vez com o mesmo `owner` (ver `repeatOf`); quem chega depois fica atrás dela.
 */
export async function reserve(dir, { owner, since, info, pid, now = Date.now() }) {
  await fs.mkdir(path.join(dir, WAIT_DIR), { recursive: true });
  const key = `reserva:${owner}`;
  await fs.writeFile(waitFile(dir, key), JSON.stringify({ key, owner, rank: RANK.proof, since, pid, label: '', info: infoOf(info), kept: true, reserve: true, seen: now }));
}

/**
 * A vez guardada de um pedido negado da mesma conversa, com o mesmo comando: tira o registro e devolve quando chegou (`Infinity`: nenhum).
 */
async function repeatOf(dir, me, at, alive) {
  let since = Infinity;
  const files = [];
  for (const name of await fs.readdir(path.join(dir, WAIT_DIR)).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, WAIT_DIR, name);
    const rec = await fs.readFile(file, 'utf8').then((raw) => JSON.parse(raw), () => null);
    if (!rec?.kept || rec.owner !== me.owner || rec.key === me.key || !fresh(rec, at, alive)) continue;
    if (!rec.reserve && rec.label !== me.label) continue; // a reserva é da prova (o mesmo `owner`), não depende do comando
    since = Math.min(since, Number(rec.since));
    files.push(file);
  }
  return { since, files };
}

/** A classe de um registro agora: quem espera `AGING_MS` vira a 0 (a da mescla), e quem espera `STARVED_MS`, a -1. */
// A reserva (`rec.reserve`) nunca envelhece: quem envelhece é espera de pedido, e a reserva só barra o terminal (ver `blocker`).
const rankAt = (rec, at) => {
  if (rec.reserve || !(Number(rec.rank) > 0)) return Number(rec.rank);
  const waited = at - Number(rec.since);
  return waited >= STARVED_MS ? -1 : waited >= AGING_MS ? 0 : Number(rec.rank);
};

/** A mescla de origem (rank 0 gravado), não a que subiu de classe por envelhecer. */
const nativeMerge = (rec) => (Number(rec.rank) === RANK.merge ? 0 : 1);

/**
 * Ordem da fila: menor classe (`rankAt`), na classe 0 a mescla de origem antes das envelhecidas (prova que volta leva o `since` de quando chegou e passaria a mescla nova: t-37668a), depois quem chegou antes
 * (`since`), e a chave como último desempate. Negativo: `a` vem antes de `b`.
 */
const order = (a, b, at) => rankAt(a, at) - rankAt(b, at) || nativeMerge(a) - nativeMerge(b) || Number(a.since) - Number(b.since) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * Quem está na frente de `me` na fila e ainda espera (null: `me` é o primeiro). Espera de processo morto (ou negada sem repetir a tempo) é tirada aqui; arquivo ilegível (gravação em curso) não conta.
 */
async function blocker(dir, me, alive, at) {
  const names = await fs.readdir(path.join(dir, WAIT_DIR)).catch(() => []);
  let first = null;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, WAIT_DIR, name);
    const rec = await fs.readFile(file, 'utf8').then((raw) => JSON.parse(raw), () => null);
    if (!rec || typeof rec !== 'object' || rec.key === me.key) continue;
    if (rec.kept ? !fresh(rec, at, alive) : !alive(rec.pid)) {
      await fs.unlink(file).catch(() => {});
      continue;
    }
    // A reserva da prova retida barra só o pedido de terminal: a prova em voo e a mescla passam por ela (ela só roda quando o teto libera, e as que estão em voo a liberam; barrá-las trava a fila).
    if (rec.reserve && Number(me.rank) !== RANK.terminal) continue;
    if (order(rec, me, at) < 0 && (!first || order(rec, first, at) < 0)) first = rec;
  }
  return first;
}

/**
 * A conversa fechou: tira o que ela deixou na fila da máquina. Só o pedido de terminal (`info.kind === 'terminal'`) com a sessão como dono: a vez que ela segura
 * e as esperas dela. Devolve o que segurava (`{ pid, since, key }`: o pid é o dono da trava, a árvore dele é que o chamador encerra) ou null. Prova, revisão e
 * mescla do Club não entram (o dono delas não é uma sessão), nem o terminal sem sessão.
 */
export async function dropSession(dir, session) {
  if (!session) return null;
  const mine = (owner) => typeof owner === 'string' && (owner === session || owner.startsWith(`${session}:`));
  const lock = await readLock(path.join(dir, LOCK_FILE));
  const held = lock?.rec && mine(lock.rec.owner) && lock.rec.info?.kind === 'terminal' ? lock.rec : null;
  for (const name of await fs.readdir(path.join(dir, WAIT_DIR)).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, WAIT_DIR, name);
    const rec = await fs.readFile(file, 'utf8').then((raw) => JSON.parse(raw), () => null);
    if (rec && mine(rec.owner) && rec.info?.kind === 'terminal') await fs.unlink(file).catch(() => {});
  }
  if (!held) return null;
  await release(dir, held.key);
  return { pid: held.pid, since: held.since, key: held.key };
}

/** Solta a trava, só se ainda for a desta chamada (o prazo pode tê-la passado a outra). */
export async function release(dir, key) {
  const file = path.join(dir, LOCK_FILE);
  const lock = await readLock(file);
  if (lock?.rec?.key === key) await fs.unlink(file).catch(() => {});
}

/**
 * Desde quando (ms) a conversa `session` espera a vez: a espera registrada em `espera/` (ver acquire) de quem tem essa conversa como `owner`
 * (ou um subagent dela), com o processo do hook vivo. null = não espera. Para o relógio do turno (server/chat/turnCap.ts). Nunca lança.
 */
export function waitingSince(dir, session, { alive = pidAlive } = {}) {
  if (!session) return null;
  let names;
  try {
    names = readdirSync(path.join(dir, WAIT_DIR));
  } catch {
    return null;
  }
  let since = null;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(readFileSync(path.join(dir, WAIT_DIR, name), 'utf8'));
      const mine = rec?.owner === session || (typeof rec?.owner === 'string' && rec.owner.startsWith(`${session}:`));
      // Negada no teto (`kept`): a conversa já não espera (o hook devolveu a negativa); a vez guardada não conta no relógio do turno.
      if (!mine || rec.kept || !alive(rec.pid) || typeof rec.since !== 'number') continue;
      since = since === null ? rec.since : Math.min(since, rec.since);
    } catch {
      // arquivo sumiu ou está sendo escrito: passa
    }
  }
  return since;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// O que é validação pesada: leitura do texto do comando (Bash ou PowerShell), sem rodar nada. Teste de um arquivo também entra.
// Não é barreira completa: um comando montado por string ou por interpretador escapa, como no remote-guard.mjs.
// ---------------------------------------------------------------------------------------------------------------------------------

/** Separadores de comando, fora de aspas: quebra de linha, `;`, `&`, `|` (e os duplos) e o que abre ou fecha um grupo. */
const SEPARATORS = new Set([';', '&', '|', '\n', '\r', '(', ')', '{', '}']);

/** Divide o texto em comandos de palavras; aspas simples e duplas agrupam (e saem), `\` não é escape (caminho do Windows). */
function commands(text) {
  const out = [];
  let words = [];
  let word = '';
  let has = false;
  let quote = '';
  const endWord = () => {
    if (has) words.push(word);
    word = '';
    has = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (SEPARATORS.has(ch)) {
      // `2>&1`, `>&2`, `*>&1`: o `&` é de redirecionamento, não separa comando.
      if (ch === '&' && /(?:^|\D)\d*\*?>$/.test(word)) word += ch;
      else endCommand();
    } else if (/\s/.test(ch)) endWord();
    else {
      word += ch;
      has = true;
    }
  }
  endCommand();
  return out;
}

/** O nome do programa: depois da última barra, minúsculo, sem extensão de executável ou script. */
const nameOf = (w) =>
  String(w)
    .split(/[\\/]/)
    .pop()
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com|ps1|mjs|cjs|js)$/, '');

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Redirecionamento (`>x`, `2>&1`, `*>$null`, `<x`): não é argumento. */
const REDIRECTION = /^\d*\*?[<>]/;
/** Prefixos que só repassam o comando. */
const PASS_THROUGH = new Set(['time', 'call', 'command', 'exec', 'nohup', 'env']);
const SHELLS = { bash: ['-c', '-lc'], sh: ['-c', '-lc'], zsh: ['-c', '-lc'], cmd: ['/c', '/k'], powershell: ['-c', '-command'], pwsh: ['-c', '-command'] };
/** Flags de vitest/jest que levam um valor na palavra seguinte (com `=` o valor já vem junto). */
const VALUE_FLAGS = new Set([
  '-c', '--config', '-r', '--root', '--dir', '-t', '--testnamepattern', '--reporter', '--outputfile', '--project', '--shard', '--pool',
  '--testtimeout', '--hooktimeout', '--teardowntimeout', '--maxworkers', '--minworkers', '--environment', '--mode', '--exclude', '--retry',
  '--maxconcurrency', '--browser', '--sequence.seed', '--setupfiles', '--globalsetup', '--coverage.reporter', '--coverage.include',
  '--coverage.exclude', '--testpathpattern', '--testmatch', '--coveragedirectory',
]);

/** Argumentos que não são flag nem valor de flag: arquivo ou filtro. */
function positionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (REDIRECTION.test(a)) {
      if (/^\d*\*?(?:>{1,2}|<)$/.test(a)) i++; // `> saida.txt`: o destino é do redirecionamento
      continue;
    }
    if (a === '--') continue;
    if (a.startsWith('-')) {
      if (!a.includes('=') && VALUE_FLAGS.has(a.toLowerCase())) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

const INFO = new Set(['-v', '--version', '-h', '--help']);
const hasInfo = (args) => args.some((a) => INFO.has(a));

/**
 * vitest e jest: toda rodada de testes espera a vez, com arquivo ou filtro também (e o `vitest related`); exceção: card com provas (MYCO_CARD_PROOFS=1), ver heavy-guard.mjs. Cada rodada sobe processos de ~350 MB; em 25/11/2026 três
 * funcionários rodavam "só este arquivo" ao mesmo tempo, fora da fila, e a máquina (8 GB, HDD) paginava sem parar. Só o que não roda teste fica de fora: `list`,
 * `init`, versão e ajuda.
 */
function runnerHeavy(args, sub, suite) {
  if (hasInfo(args) || args.includes('--init')) return false;
  const pos = positionals(args);
  if (pos[0] !== undefined && sub.light.has(pos[0].toLowerCase())) return false;
  if (!suite) return true;
  // A suíte inteira (`isFullSuiteCommand`): sem arquivo nem filtro; `related` e `bench` nunca são a suíte.
  if (pos[0] !== undefined && sub.partial.has(pos[0].toLowerCase())) return false;
  const rest = pos[0] !== undefined && sub.run.has(pos[0].toLowerCase()) ? pos.slice(1) : pos;
  return rest.length === 0;
}
const VITEST = { light: new Set(['list', 'init']), partial: new Set(['related', 'bench']), run: new Set(['run', 'watch', 'dev']) };
const JEST = { light: new Set(), partial: new Set(), run: new Set() };

/** tsc do projeto inteiro: sem arquivo de código nos argumentos (com arquivo ele ignora o tsconfig e é pequeno). */
function tscHeavy(args) {
  if (hasInfo(args) || args.includes('--init')) return false;
  const files = positionals(args).filter((a) => /\.[cm]?tsx?$/.test(a));
  // `-p x.json`, `--project x.json` e `--build` têm valor próprio, que não é código.
  return files.length === 0;
}

/** Script do package.json que é suíte ou tsc: `npm test`, `npm run test:unit`, `yarn typecheck`. */
const HEAVY_SCRIPT = /^(test|tests|typecheck|type-check|tsc)(:.*)?$/i;

/**
 * O programa e os argumentos já sem prefixos (env, time, cd não entra: é outro comando). Devolve se é pesado: com `suite`, se é a suíte inteira (ou o tsc do
 * projeto); sem, se espera a vez na fila (qualquer rodada de testes, ou o tsc do projeto).
 */
function heavyCommand(words, depth, suite = false) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (ENV_ASSIGNMENT.test(w) || w === '&' || w === '.' || PASS_THROUGH.has(nameOf(w))) i++;
    else if (nameOf(w) === 'timeout' && /^\d+[smhd]?$/.test(words[i + 1] ?? '')) i += 2;
    else break;
  }
  const w = words[i];
  if (w === undefined) return false;
  const name = nameOf(w);
  const args = words.slice(i + 1);
  if (name in SHELLS) {
    // `bash -c "npm test"`, `cmd /c npm test`, `powershell -Command "npm test"`: confere o texto que ele roda.
    const at = args.findIndex((a) => SHELLS[name].includes(a.toLowerCase()));
    const payload = at === -1 ? '' : args.slice(at + 1).join(' ');
    return depth < 3 && payload !== '' && (suite ? isFullSuiteCommand : isHeavyCommand)(payload, depth + 1);
  }
  if (name === 'vitest') return runnerHeavy(args, VITEST, suite);
  if (name === 'jest') return runnerHeavy(args, JEST, suite);
  if (name === 'tsc') return tscHeavy(args);
  if (name === 'phpunit') return !hasInfo(args) && (!suite || positionals(args).length === 0);
  if (name === 'node') {
    // `node node_modules/vitest/vitest.mjs run`, `node node_modules/typescript/bin/tsc -p .`
    const script = args.find((a) => !a.startsWith('-'));
    const next = script === undefined ? [] : ['vitest', 'jest', 'tsc'].includes(nameOf(script)) ? [script, ...args.slice(args.indexOf(script) + 1)] : [];
    return next.length > 0 && heavyCommand(next, depth + 1, suite);
  }
  if (['npx', 'bunx', 'pnpx'].includes(name) || (['npm', 'pnpm', 'yarn', 'bun'].includes(name) && ['exec', 'x', 'dlx'].includes((args[0] ?? '').toLowerCase()))) {
    const rest = name === 'npx' || name === 'bunx' || name === 'pnpx' ? args : args.slice(1);
    // Pula as flags do executor (-y, --yes, --no-install, -p pacote, -- ...) até o programa.
    let j = 0;
    while (j < rest.length && (rest[j].startsWith('-') || REDIRECTION.test(rest[j]))) j += ['-p', '--package', '-c'].includes(rest[j]) ? 2 : 1;
    return j < rest.length && heavyCommand(rest.slice(j), depth + 1, suite);
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
    const verb = (args[0] ?? '').toLowerCase();
    if (['test', 't', 'tst'].includes(verb)) return runnerArgsHeavy(args.slice(1), suite);
    if (['run', 'run-script', 'rum', 'urn'].includes(verb) || (name !== 'npm' && HEAVY_SCRIPT.test(verb))) {
      const script = ['run', 'run-script', 'rum', 'urn'].includes(verb) ? args[1] : args[0];
      return script !== undefined && HEAVY_SCRIPT.test(script) && runnerArgsHeavy(args.slice(['run', 'run-script', 'rum', 'urn'].includes(verb) ? 2 : 1), suite);
    }
    return false;
  }
  if (name === 'composer') return (args[0] ?? '').toLowerCase() === 'test' && (!suite || positionals(args.slice(1)).length === 0);
  return false;
}

/** Argumentos do `npm test`: na fila, com arquivo ou filtro também (ver `runnerHeavy`); como suíte inteira, só sem arquivo nem filtro. Versão e ajuda nunca. */
function runnerArgsHeavy(args, suite) {
  return !hasInfo(args) && (!suite || positionals(args).length === 0);
}

/** O comando (texto de uma chamada de terminal) espera a vez na fila de validação pesada? Qualquer rodada de testes, ou o tsc do projeto. */
export function isHeavyCommand(command, depth = 0) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  return commands(command).some((words) => heavyCommand(words, depth));
}

/** O comando roda a suíte inteira de testes (sem arquivo nem filtro) ou o tsc do projeto? A nova rodada só dos arquivos que falharam nunca pode ser isso (testFailures.ts). */
export function isFullSuiteCommand(command, depth = 0) {
  if (typeof command !== 'string' || command.trim() === '') return false;
  return commands(command).some((words) => heavyCommand(words, depth, true));
}
