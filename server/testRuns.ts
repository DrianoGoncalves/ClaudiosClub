import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isAlive, killTree } from './chat/registry';
import { MYCO_HOME } from './config';
import { writeAtomic } from './staff/store';

// Árvore dos testes que o Claude's Club abriu (`spawnTests`). No Windows, `taskkill /T` só alcança quem ainda tem o pai vivo: o neto de um
// `cmd` que já saiu, ou de um `npm` que morreu antes, não tem elo para ser achado. Por isso a lista de processos é tirada na saída do pai e no
// corte (tempo ou aborto), e os descendentes são achados pelo `ParentProcessId`, desde que tenham nascido depois do pai (ver `descendantsOf`).
// Cada rodada grava a raiz (pid, data de criação e o servidor dono) em `run/testes/`: a recolha do tick mata a raiz de rodada cujo servidor dono já
// saiu, se ela ainda for o mesmo processo. Fora do Windows, nada disto roda (o grupo do Unix já cobre).
// Limite: um processo cujo pai intermediário morreu antes da saída da raiz não é achado (a lista não mostra mais o elo); só a recolha pela raiz o alcança
// enquanto a raiz viver.

/** Um processo da lista do Windows. `created` (data de criação, UTC com ms) é a identidade: um PID reutilizado tem outra. */
export interface ProcRow {
  pid: number;
  parent: number;
  created: string;
}

interface RunRecord {
  id: string;
  root: number;
  created: string;
  owner: number;
  startedAt: string;
}

const POWERSHELL = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
// O script não leva nada de fora: a lista é de todos os processos e o que interessa é filtrado em JS.
const LIST_SCRIPT = "Get-CimInstance Win32_Process | ForEach-Object { $c = ''; if ($_.CreationDate) { $c = $_.CreationDate.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture) }; Write-Output ('{0}|{1}|{2}' -f $_.ProcessId, $_.ParentProcessId, $c) }";

const runsDir = () => path.join(MYCO_HOME, 'run', 'testes');

/** Todos os processos (Windows). `null` fora do Windows ou se a consulta falhar: quem chama não mata sem conferir. */
export function listProcesses(): Promise<ProcRow[] | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const encoded = Buffer.from(LIST_SCRIPT, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      const rows: ProcRow[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        const [pid, parent, created] = line.split('|');
        const p = Number(pid);
        const par = Number(parent);
        if (Number.isInteger(p) && p > 0 && Number.isInteger(par) && created !== undefined) rows.push({ pid: p, parent: par, created });
      }
      resolve(rows);
    });
  });
}

/**
 * Os descendentes de `root` na lista (a raiz pode já ter saído). Um filho só conta se nasceu depois do pai: no Windows o `ParentProcessId`
 * continua apontando para o PID do pai depois que ele morre, e esse PID pode ter sido reutilizado por um processo alheio que nasceu antes.
 * `rootBorn`: o instante (ms) em que a raiz nasceu ou um limite inferior dele (o spawn). Os netos seguem a regra pelo pai da lista.
 * Sem data (NaN), não conta.
 */
export function descendantsOf(rows: ProcRow[], root: number, rootBorn: number): ProcRow[] {
  const byParent = new Map<number, ProcRow[]>();
  for (const r of rows) {
    const list = byParent.get(r.parent);
    if (list) list.push(r);
    else byParent.set(r.parent, [r]);
  }
  const seen = new Set<number>([root]);
  const out: ProcRow[] = [];
  const queue: Array<{ pid: number; born: number }> = [{ pid: root, born: rootBorn }];
  for (const current of queue) {
    for (const child of byParent.get(current.pid) ?? []) {
      const born = Date.parse(child.created);
      if (seen.has(child.pid) || !(born >= current.born)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push({ pid: child.pid, born });
    }
  }
  return out;
}

/**
 * Encerra a árvore de uma rodada: a raiz (se `rootAlive`) e o que ficou dela. Fora do Windows é o `killTree` de antes (o grupo). No Windows,
 * os descendentes só saem com `rootBorn` (ver `descendantsOf`); sem ele, nenhum descendente é morto. A lista sai antes de matar a raiz; depois,
 * só morre o que a lista seguinte ainda mostra com a mesma data de criação.
 */
export async function killRunTree(root: number, rootAlive: boolean, rootBorn: number | null): Promise<void> {
  if (process.platform !== 'win32') {
    if (rootAlive) await killTree(root);
    return;
  }
  const before = rootBorn === null ? null : await listProcesses();
  const leftovers = before && rootBorn !== null ? descendantsOf(before, root, rootBorn) : [];
  if (rootAlive) await killTree(root);
  if (!leftovers.length) return;
  const now = await listProcesses();
  const created = new Map((now ?? []).map((r) => [r.pid, r.created]));
  await Promise.all(leftovers.filter((r) => created.get(r.pid) === r.created).map((r) => killTree(r.pid)));
}

/** Registra a raiz da rodada (com a data de criação) para a recolha e devolve essa data. Se a raiz já saiu, não registra e devolve `null`. */
export async function recordRun(id: string, root: number, owner: number): Promise<string | null> {
  const rows = await listProcesses();
  const me = rows?.find((r) => r.pid === root);
  if (!me?.created) return null;
  const rec: RunRecord = { id, root, created: me.created, owner, startedAt: new Date().toISOString() };
  await fs.mkdir(runsDir(), { recursive: true });
  await writeAtomic(path.join(runsDir(), `${id}.json`), `${JSON.stringify(rec)}\n`);
  return me.created;
}

/** A rodada acabou (saiu ou foi cortada): tira o registro. */
export function forgetRun(id: string): Promise<void> {
  return fs.rm(path.join(runsDir(), `${id}.json`), { force: true }).then(
    () => undefined,
    () => undefined,
  );
}

function parseRecord(raw: string | null): RunRecord | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<RunRecord>;
    if (typeof v.id !== 'string' || !Number.isInteger(v.root) || !(v.root as number) || typeof v.created !== 'string' || !v.created) return null;
    if (!Number.isInteger(v.owner) || !(v.owner as number)) return null;
    return { id: v.id, root: v.root as number, created: v.created, owner: v.owner as number, startedAt: String(v.startedAt ?? '') };
  } catch {
    return null;
  }
}

async function readRecords(): Promise<Array<{ file: string; rec: RunRecord }>> {
  const names = await fs.readdir(runsDir()).catch(() => [] as string[]);
  const out: Array<{ file: string; rec: RunRecord }> = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(runsDir(), name);
    const rec = parseRecord(await fs.readFile(file, 'utf8').catch(() => null));
    if (rec) out.push({ file, rec });
  }
  return out;
}

let sweeping = false;

/**
 * Recolha (tick do servidor, uma rodada por vez; e no boot): mata a raiz de rodada cujo servidor dono já saiu, se ainda for o mesmo processo
 * (mesma data de criação) e com a árvore dela. Rodada de dono vivo fica. Processo que não está registrado não é tocado.
 */
export async function sweepTestRuns(): Promise<number> {
  if (process.platform !== 'win32' || sweeping) return 0;
  sweeping = true;
  try {
    const gone = (await readRecords()).filter(({ rec }) => rec.root !== process.pid && !isAlive(rec.owner));
    if (!gone.length) return 0;
    const rows = await listProcesses();
    if (!rows) return 0; // sem a lista não dá para conferir a identidade: os registros ficam para o próximo tick
    let killed = 0;
    for (const { file, rec } of gone) {
      if (rows.find((r) => r.pid === rec.root)?.created === rec.created) {
        await killRunTree(rec.root, true, Date.parse(rec.created));
        killed++;
        console.log(`[testes] rodada ${rec.id} (raiz ${rec.root}): o servidor ${rec.owner} já saiu; árvore encerrada`);
      }
      await fs.rm(file, { force: true }).catch(() => {});
    }
    return killed;
  } finally {
    sweeping = false;
  }
}
