import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../atomicWrite';
import { lexicalProblem, MAX_FILE_BYTES, rawBlobSha, readNoFollow, relativeToRoot } from './safe';

// O registro de autoria do descarte: quem editou cada arquivo da pasta principal e com que resultado (hash do conteúdo depois da edição), feito pelo SERVIDOR a partir do
// fluxo das ferramentas de edição (Edit, Write, MultiEdit do Claude; `file_change` do Codex), nunca do transcript nem de pedido do agente. O transcript é um arquivo que o agente
// altera pelo shell; o stream sai do processo da CLI.
//
// O que prova autoria (`proof`): a cadeia de edições do arquivo é toda desta conversa, começa num ponto que o servidor consegue provar (um Write inteiro, um arquivo novo do Codex,
// ou um Edit cujo "antes" derivado é exatamente o do HEAD), cada edição começa onde a anterior terminou, e o hash do arquivo agora é o da última. Qualquer elo que o servidor não
// prova (edição por shell, Edit que não dá para desfazer, outra conversa na cadeia, arquivo mexido depois) é "sem prova": o descarte vai para o dono.
//
// Persistência: um arquivo em `<home>/discard/ledger.json` com HMAC (chave em `<home>/secrets/discard.key`), para sobreviver a um reinício. Assinatura que não confere = arquivo
// ignorado inteiro (todo mundo "sem prova"). Quem só alcança a sandbox do Codex não grava ali; quem tem shell sem travas e lê o cofre consegue (limite documentado no SPEC).

/** Uma edição vista no fluxo da conversa. `file` como o motor o deu (absoluto, ou relativo à pasta da conversa). */
export interface LedgerEdit {
  file: string;
  /** Claude: o nome da ferramenta (Edit, Write, MultiEdit, NotebookEdit). Codex: `codex`. */
  tool: string;
  /** Claude: a entrada da ferramenta (para desfazer o Edit e achar o "antes"). */
  input?: unknown;
  /** Codex: o que o `file_change` disse (`add`, `update`, `delete`). */
  change?: 'add' | 'update' | 'delete';
}

type Kind = 'write' | 'edit' | 'add' | 'other';

interface Entry {
  /** Conversa. */
  s: string;
  k: Kind;
  /** `edit`: o hash do arquivo ANTES da edição, derivado desfazendo-a no conteúdo de agora; ausente = o servidor não consegue provar. */
  pre?: string;
  /** O hash do arquivo logo depois (vazio: o arquivo não estava lá). */
  post: string;
  at: number;
}

const MAX_ENTRIES_PER_PATH = 40;
const MAX_PATHS_PER_PROJECT = 20_000;
const KEEP_MS = 14 * 86_400_000;
const SAVE_DELAY_MS = 2_000;

/** Desfaz uma edição no texto de agora: cada `new_string` precisa aparecer uma única vez (senão não dá para saber onde estava). null = não dá para provar. */
function undoEdit(text: string, edit: { old_string?: unknown; new_string?: unknown; replace_all?: unknown }): string | null {
  const oldS = edit.old_string;
  const newS = edit.new_string;
  if (typeof oldS !== 'string' || typeof newS !== 'string' || edit.replace_all === true || !newS) return null;
  const at = text.indexOf(newS);
  if (at < 0 || text.indexOf(newS, at + 1) >= 0) return null;
  return text.slice(0, at) + oldS + text.slice(at + newS.length);
}

/** O hash do arquivo antes de uma edição do Claude, desfazendo-a sobre o conteúdo de agora; undefined se não dá. */
export function hashBefore(tool: string, input: unknown, now: Buffer): string | undefined {
  if (tool !== 'Edit' && tool !== 'MultiEdit') return undefined;
  const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const edits = tool === 'Edit' ? [rec] : Array.isArray(rec.edits) ? (rec.edits as Record<string, unknown>[]) : null;
  if (!edits?.length) return undefined;
  let text = now.toString('utf8');
  // O que foi decodificado e volta a bytes diferentes não é UTF-8 válido: não há como provar.
  if (!Buffer.from(text, 'utf8').equals(now)) return undefined;
  for (let i = edits.length - 1; i >= 0; i--) {
    const back = undoEdit(text, edits[i] ?? {});
    if (back === null) return undefined;
    text = back;
  }
  return rawBlobSha(Buffer.from(text, 'utf8'));
}

/** O resultado de `proof`: de quem é o conteúdo de agora, e quem mais está na cadeia (ids das conversas). */
export interface Proof {
  authorship: 'own' | 'other' | 'unknown';
  others: string[];
}

interface Stored {
  version: 1;
  projects: Record<string, Record<string, Entry[]>>;
}

export class EditLedger {
  private readonly projects = new Map<string, Map<string, Entry[]>>();
  private queue: Promise<unknown> = Promise.resolve();
  private loaded: Promise<void> | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private key: Buffer | null = null;

  constructor(
    private readonly home: string,
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = (l) => console.warn(`[descarte] ${l}`),
  ) {}

  private get file(): string {
    return path.join(this.home, 'discard', 'ledger.json');
  }

  /** A chave da assinatura: do cofre do Club; sem ele (disco só leitura), uma chave só desta execução (o registro não sobrevive ao reinício). */
  private async macKey(): Promise<Buffer> {
    if (this.key) return this.key;
    this.key = await discardKey(this.home);
    return this.key;
  }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      const raw = await fs.readFile(this.file, 'utf8').catch(() => null);
      if (raw === null) return;
      try {
        const doc = JSON.parse(raw) as { data?: unknown; mac?: unknown };
        const data = JSON.stringify(doc.data);
        const want = createHmac('sha256', await this.macKey()).update(data).digest();
        const got = Buffer.from(typeof doc.mac === 'string' ? doc.mac : '', 'hex');
        if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error('assinatura não confere');
        const stored = doc.data as Stored;
        if (stored?.version !== 1) throw new Error('versão desconhecida');
        const cut = this.now() - KEEP_MS;
        for (const [project, paths] of Object.entries(stored.projects ?? {})) {
          const map = new Map<string, Entry[]>();
          for (const [rel, list] of Object.entries(paths)) {
            const keep = (Array.isArray(list) ? list : []).filter((e) => e && typeof e.s === 'string' && typeof e.post === 'string' && typeof e.at === 'number' && e.at >= cut);
            if (keep.length && !lexicalProblem(rel)) map.set(rel, keep.slice(-MAX_ENTRIES_PER_PATH));
          }
          this.projects.set(project, map);
        }
      } catch (err) {
        this.log(`registro de autoria ignorado (${err instanceof Error ? err.message : String(err)}): tudo fica "sem prova" até as próximas edições`);
        await fs.rename(this.file, `${this.file}.bad`).catch(() => {});
      }
    })();
    return this.loaded;
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush().catch((err) => this.log(`não gravei o registro de autoria: ${err instanceof Error ? err.message : String(err)}`));
    }, SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  /** Grava agora (o desligamento e os testes). */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.load();
    const projects: Stored['projects'] = {};
    for (const [project, map] of this.projects) projects[project] = Object.fromEntries(map);
    const data = JSON.stringify({ version: 1, projects } satisfies Stored);
    const mac = createHmac('sha256', await this.macKey()).update(data).digest('hex');
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await writeAtomic(this.file, JSON.stringify({ data: JSON.parse(data), mac }));
  }

  /**
   * Registra as edições que deram certo numa conversa. `root` é a pasta principal do projeto; edição fora dela (worktree do funcionário, `.myco/`, outro projeto) não entra.
   * Ordenado: uma chamada por vez, na ordem em que chegaram.
   */
  record(projectKey: string, root: string, sessionId: string, cwd: string, edits: LedgerEdit[]): Promise<void> {
    const run = this.queue.then(() => this.recordNow(projectKey, root, sessionId, cwd, edits));
    this.queue = run.catch(() => {});
    return run.catch(() => {});
  }

  private async recordNow(projectKey: string, root: string, sessionId: string, cwd: string, edits: LedgerEdit[]): Promise<void> {
    await this.load();
    const rootReal = await fs.realpath(root).catch(() => null);
    if (!rootReal) return;
    for (const edit of edits) {
      const abs = path.isAbsolute(edit.file) ? edit.file : path.resolve(cwd, edit.file);
      const where = relativeToRoot(rootReal, abs);
      if (!('rel' in where) || lexicalProblem(where.rel)) continue;
      let bytes: Buffer | null = null;
      let unreadable = false;
      try {
        bytes = await readNoFollow(path.join(rootReal, ...where.rel.split('/')));
      } catch {
        unreadable = true;
      }
      let entry: Entry;
      if (unreadable || bytes === null) entry = { s: sessionId, k: 'other', post: '', at: this.now() };
      else if (edit.tool === 'Write') entry = { s: sessionId, k: 'write', post: rawBlobSha(bytes), at: this.now() };
      else if (edit.tool === 'codex' && edit.change === 'add') entry = { s: sessionId, k: 'add', post: rawBlobSha(bytes), at: this.now() };
      else {
        const pre = bytes.length <= MAX_FILE_BYTES ? hashBefore(edit.tool, edit.input, bytes) : undefined;
        entry = { s: sessionId, k: pre !== undefined ? 'edit' : 'other', ...(pre !== undefined && { pre }), post: rawBlobSha(bytes), at: this.now() };
      }
      let map = this.projects.get(projectKey);
      if (!map) this.projects.set(projectKey, (map = new Map()));
      const list = map.get(where.rel) ?? [];
      list.push(entry);
      map.delete(where.rel);
      map.set(where.rel, list.slice(-MAX_ENTRIES_PER_PATH));
      // Teto do projeto: some o arquivo que não é editado há mais tempo.
      while (map.size > MAX_PATHS_PER_PROJECT) map.delete(map.keys().next().value as string);
    }
    this.scheduleSave();
  }

  /**
   * De quem é o conteúdo de agora de `rel`. `current` é o hash (bytes do disco) do arquivo agora, null se ele não existe; `headBlob` o blob do HEAD (null: o arquivo não está no HEAD).
   * `own` só quando a cadeia toda é de `sessionId` e cada elo se prova (ver o cabeçalho do arquivo).
   */
  async proof(projectKey: string, rel: string, sessionId: string, current: string | null, headBlob: string | null): Promise<Proof> {
    await this.load();
    const list = this.projects.get(projectKey)?.get(rel) ?? [];
    if (!list.length || current === null || list[list.length - 1]!.post !== current) return { authorship: 'unknown', others: [] };
    // Um Write inteiro recomeça a cadeia: o conteúdo é todo de quem o escreveu (o que havia antes foi sobrescrito).
    let from = 0;
    list.forEach((e, i) => {
      if (e.k === 'write') from = i;
    });
    const chain = list.slice(from);
    const others = [...new Set(chain.filter((e) => e.s !== sessionId).map((e) => e.s))];
    if (others.length) return { authorship: 'other', others };
    const first = chain[0]!;
    const baseOk =
      first.k === 'write' ||
      (first.k === 'add' && headBlob === null) ||
      (first.k === 'edit' && headBlob !== null && first.pre === headBlob);
    if (!baseOk) return { authorship: 'unknown', others: [] };
    for (let i = 1; i < chain.length; i++) {
      if (chain[i]!.k !== 'edit' || chain[i]!.pre !== chain[i - 1]!.post) return { authorship: 'unknown', others: [] };
    }
    return { authorship: 'own', others: [] };
  }

  /** Outras conversas com edição registrada neste arquivo desde `sinceMs` (ids, a mais recente primeiro): quem pode estar com ele em mãos. */
  touchedBy(projectKey: string, rel: string, exceptSession: string, sinceMs: number): string[] {
    const list = this.projects.get(projectKey)?.get(rel) ?? [];
    const out: string[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i]!;
      if (e.s !== exceptSession && e.at >= sinceMs && !out.includes(e.s)) out.push(e.s);
    }
    return out;
  }

  /** Tira o arquivo do registro (descartado: a história dele recomeça). */
  forget(projectKey: string, rels: string[]): void {
    const map = this.projects.get(projectKey);
    if (!map) return;
    for (const r of rels) map.delete(r);
    this.scheduleSave();
  }
}

/**
 * A chave do HMAC do descarte (`<home>/secrets/discard.key`, 0600), criada na primeira vez. Se a pasta do cofre não grava, devolve uma chave só desta execução: o que foi
 * assinado antes não vale e o que for assinado agora não sobrevive ao reinício (fica "sem prova"/sem histórico, nunca "com prova falsa").
 */
export async function discardKey(home: string): Promise<Buffer> {
  const file = path.join(home, 'secrets', 'discard.key');
  const have = await fs.readFile(file, 'utf8').catch(() => null);
  if (have && /^[0-9a-f]{64}$/.test(have.trim())) return Buffer.from(have.trim(), 'hex');
  const fresh = randomBytes(32);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, fresh.toString('hex'), { flag: 'wx', mode: 0o600 });
    return fresh;
  } catch (err) {
    // Outro processo criou entre a leitura e a gravação: vale a dele.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const again = (await fs.readFile(file, 'utf8').catch(() => '')).trim();
      if (/^[0-9a-f]{64}$/.test(again)) return Buffer.from(again, 'hex');
    }
    return fresh;
  }
}
