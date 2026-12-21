import { createHmac, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { DiscardRequest } from '../../shared/model';
import { writeAtomic } from '../atomicWrite';
import type { Moved } from './exec';
import { discardKey } from './ledger';

// O histórico dos pedidos de descarte (quem pediu, o motivo, os arquivos, a decisão, onde ficou a cópia) e o que o servidor precisa para executar e desfazer: `<MYCO_HOME>/discard/requests.json`,
// com HMAC. É a ÚNICA fonte do que o Desfazer restaura (caminho, hash, modo): a pasta de cópias só guarda bytes, e um manifesto lá dentro nunca é lido. Assinatura que não confere = o arquivo
// é ignorado inteiro (e guardado como `.bad`): sem histórico, sem Desfazer, nunca com um histórico forjado.

/** O que o servidor viu de cada arquivo quando o pedido nasceu: a aprovação só vale se, na hora de executar, tudo isto ainda for verdade. */
export interface SeenFile {
  path: string;
  state: string;
  work: string | null;
  headBlob: string | null;
  indexBlob: string | null;
  stagedDiffers: boolean;
}

export interface StoredRequest extends DiscardRequest {
  head: string;
  seen: SeenFile[];
  moved: Moved[] | null;
}

const KEEP = 500;
const KEEP_MS = 90 * 86_400_000;

export class DiscardStore {
  private records: StoredRequest[] | null = null;
  private broken = false;

  constructor(
    private readonly home: string,
    private readonly log: (line: string) => void = (l) => console.warn(`[descarte] ${l}`),
  ) {}

  private get file(): string {
    return path.join(this.home, 'discard', 'requests.json');
  }

  private async load(): Promise<StoredRequest[]> {
    if (this.records) return this.records;
    let list: StoredRequest[] = [];
    const raw = await fs.readFile(this.file, 'utf8').catch(() => null);
    if (raw !== null) {
      try {
        const doc = JSON.parse(raw) as { data?: unknown; mac?: unknown };
        const data = JSON.stringify(doc.data);
        const want = createHmac('sha256', await discardKey(this.home)).update(data).digest();
        const got = Buffer.from(typeof doc.mac === 'string' ? doc.mac : '', 'hex');
        if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error('assinatura não confere');
        const rows = (doc.data as { requests?: unknown })?.requests;
        if (!Array.isArray(rows)) throw new Error('formato desconhecido');
        list = rows.filter((r): r is StoredRequest => !!r && typeof r === 'object' && typeof (r as StoredRequest).id === 'string');
      } catch (err) {
        this.broken = true;
        this.log(`histórico de descartes ignorado (${err instanceof Error ? err.message : String(err)}): sem Desfazer para o que estava nele`);
        await fs.rename(this.file, `${this.file}.bad`).catch(() => {});
      }
    }
    this.records = list;
    return list;
  }

  async all(): Promise<StoredRequest[]> {
    return [...(await this.load())];
  }

  async get(id: string): Promise<StoredRequest | null> {
    return (await this.load()).find((r) => r.id === id) ?? null;
  }

  /** Grava (ou troca) o registro e só responde depois de gravar no disco; se não gravou, o registro volta ao que era e o erro sobe. */
  async put(rec: StoredRequest, now = Date.now()): Promise<void> {
    const list = await this.load();
    const at = list.findIndex((r) => r.id === rec.id);
    const had = at >= 0 ? list[at] : undefined;
    if (at >= 0) list[at] = rec;
    else list.push(rec);
    // O histórico não cresce sem limite: sai o mais antigo que já não pende e passou de 90 dias, ou o excedente de 500.
    const pruned = list.filter((r) => r.status === 'pending' || now - Date.parse(r.requestedAt) < KEEP_MS);
    while (pruned.length > KEEP) {
      const i = pruned.findIndex((r) => r.status !== 'pending');
      if (i < 0) break;
      pruned.splice(i, 1);
    }
    const before = [...list];
    list.splice(0, list.length, ...pruned);
    try {
      const data = JSON.stringify({ requests: list });
      const mac = createHmac('sha256', await discardKey(this.home)).update(data).digest('hex');
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await writeAtomic(this.file, JSON.stringify({ data: JSON.parse(data), mac }));
    } catch (err) {
      list.splice(0, list.length, ...before);
      if (had) list[at] = had;
      else if (at < 0) list.splice(list.findIndex((r) => r.id === rec.id), 1);
      throw err;
    }
  }

  /** O arquivo estava estragado: o histórico anterior se perdeu. */
  get wasBroken(): boolean {
    return this.broken;
  }
}
