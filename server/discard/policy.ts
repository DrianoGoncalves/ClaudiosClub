import { createHmac, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { DiscardPolicy } from '../../shared/model';
import { writeAtomic } from '../atomicWrite';
import { discardKey } from './ledger';

// A configuração "automação total" do descarte, por projeto: `<MYCO_HOME>/discard/policy.json`, na máquina e FORA do repositório (o `<projeto>/.myco` o agente edita; a ficha também:
// o Codex consegue gravá-la, ver o selo em server/staff/seal.ts). Como o `flow-policies.json`: só a rota, pela tela do dono, grava; a pasta `discard/` entra na lista de negação de escrita
// das fichas e do Codex; o arquivo vai assinado (HMAC) para uma edição por fora não valer.
//
// Padrão LIGADA (decisão do dono, 21/12): projeto sem entrada descarta sozinho o que for só da conversa de quem roda em "sem travas". Ela só vale para `bypassPermissions`: as outras
// autonomias nunca descartam por autoria. Arquivo que existe e não se lê ou não confere a assinatura = DESLIGADA em todo projeto (o que não dá para ler não amplia a automação).

const Doc = z.object({ projects: z.record(z.string(), z.object({ fullAuto: z.boolean(), at: z.string() })) });

export class DiscardPolicies {
  private cache: Map<string, { fullAuto: boolean; at: string }> | null = null;
  private broken = false;

  constructor(
    private readonly home: string,
    private readonly log: (line: string) => void = (l) => console.warn(`[descarte] ${l}`),
  ) {}

  private get file(): string {
    return path.join(this.home, 'discard', 'policy.json');
  }

  private async load(): Promise<Map<string, { fullAuto: boolean; at: string }>> {
    if (this.cache) return this.cache;
    const map = new Map<string, { fullAuto: boolean; at: string }>();
    const raw = await fs.readFile(this.file, 'utf8').catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : (undefined as undefined)));
    if (raw === undefined) {
      this.broken = true;
      this.log(`${this.file} ilegível: a automação total fica desligada até o arquivo voltar a ler`);
    } else if (raw !== null) {
      try {
        const parsed = JSON.parse(raw) as { data?: unknown; mac?: unknown };
        const data = JSON.stringify(parsed.data);
        const want = createHmac('sha256', await discardKey(this.home)).update(data).digest();
        const got = Buffer.from(typeof parsed.mac === 'string' ? parsed.mac : '', 'hex');
        if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error('assinatura não confere');
        for (const [id, v] of Object.entries(Doc.parse(parsed.data).projects)) map.set(id, v);
      } catch (err) {
        this.broken = true;
        this.log(`${this.file} inválido (${err instanceof Error ? err.message : String(err)}): a automação total fica desligada em todo projeto`);
      }
    }
    this.cache = map;
    return map;
  }

  /** A configuração do projeto. Sem entrada: ligada (padrão), salvo arquivo estragado. */
  async get(projectId: string): Promise<DiscardPolicy> {
    let map: Map<string, { fullAuto: boolean; at: string }>;
    try {
      map = await this.load();
    } catch {
      return { fullAuto: false, source: 'default', at: null };
    }
    const found = map.get(projectId);
    if (found) return { fullAuto: found.fullAuto, source: 'owner', at: found.at };
    return { fullAuto: !this.broken, source: 'default', at: null };
  }

  /** Grava (só quem chama confere que veio da tela do dono). Gravou antes de responder: se não gravou, o erro sobe e o valor não muda. */
  async set(projectId: string, fullAuto: boolean, now = new Date()): Promise<DiscardPolicy> {
    const map = await this.load();
    if (this.broken) throw new Error('o arquivo da configuração está estragado: apague discard/policy.json em ~/.myco para recomeçar');
    const had = map.get(projectId);
    const entry = { fullAuto, at: now.toISOString() };
    map.set(projectId, entry);
    try {
      const data = JSON.stringify({ projects: Object.fromEntries(map) });
      const mac = createHmac('sha256', await discardKey(this.home)).update(data).digest('hex');
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await writeAtomic(this.file, JSON.stringify({ data: JSON.parse(data), mac }));
    } catch (err) {
      if (had) map.set(projectId, had);
      else map.delete(projectId);
      throw err;
    }
    return { fullAuto, source: 'owner', at: entry.at };
  }
}
