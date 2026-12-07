import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { writeAtomic } from './atomicWrite';

// A marca "Usar o CI do GitHub" de cada projeto: ligada, o Club deixa para o CI do GitHub os testes grandes demais para a máquina (ver `testScope` em server/taskCode.ts), empurra o branch
// depois de uma mescla e acompanha o CI do commit empurrado (server/ciPush.ts). Fica em `~/.myco/github-ci.json`, da máquina e FORA do repositório, como a pausa e a política de fluxo: o
// `<projeto>/.myco/board.json` o agente consegue editar, e a marca liga um push com as credenciais do dono. Quem grava é só a rota `github-ci` (que confere `fromBrowser`); o arquivo vai
// na lista de negação de escrita da ficha. Sem entrada, arquivo ausente, estragado ou ilegível: desligada (nada vai para o CI e nada é empurrado). Apagar o arquivo desliga tudo.

/** O corpo de `POST /api/projects/:id/github-ci`: só `enabled`, nenhum campo a mais. */
export const GithubCiInput = z.object({ enabled: z.boolean({ message: 'enabled: use true ou false' }) }).strict();
export type GithubCiInput = z.infer<typeof GithubCiInput>;

const Entry = z.object({ enabled: z.literal(true), at: z.string().datetime() });
type Stored = z.infer<typeof Entry>;

export class GithubCiSettings {
  private loading: Promise<Map<string, Stored>> | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly log: (line: string) => void = (line) => console.warn(`[ci-github] ${line}`),
  ) {}

  /** O projeto está marcado para usar o CI do GitHub? Nunca lança: o que não dá para ler vale como desligado (a próxima pergunta lê de novo). */
  async enabled(projectId: string): Promise<boolean> {
    try {
      return (await this.load()).has(projectId);
    } catch (err) {
      this.log(`${this.file} ilegível (${err instanceof Error ? err.message : String(err)}): a marca vale como desligada`);
      return false;
    }
  }

  /** Liga ou desliga a marca. Grava antes de responder: se não gravou, não vale e o erro sobe. Desligada, a entrada sai do arquivo. */
  async set(projectId: string, enabled: boolean, now = new Date()): Promise<boolean> {
    const map = await this.load();
    const had = map.get(projectId);
    if (enabled) map.set(projectId, { enabled: true, at: now.toISOString() });
    else map.delete(projectId);
    try {
      await this.save(map);
    } catch (err) {
      if (had) map.set(projectId, had);
      else map.delete(projectId);
      throw err;
    }
    return enabled;
  }

  private load(): Promise<Map<string, Stored>> {
    this.loading ??= this.read().catch((err) => {
      this.loading = null;
      throw err;
    });
    return this.loading;
  }

  /** Arquivo ausente: ninguém marcado. Estragado: a cópia fica em `.bad` e ninguém está marcado até o dono ligar de novo. Entrada inválida: só ela é descartada. */
  private async read(): Promise<Map<string, Stored>> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw err;
    }
    let list: unknown;
    try {
      list = (JSON.parse(raw.replace(/^﻿/, '')) as { projects?: unknown } | null)?.projects;
      if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('falta o mapa "projects"');
    } catch (err) {
      const bad = `${this.file}.bad`;
      await fs.rename(this.file, bad).catch(() => {});
      this.log(`${this.file} estragado (${err instanceof Error ? err.message : String(err)}); guardado em ${bad}: nenhum projeto está marcado, ligue de novo`);
      return new Map();
    }
    const map = new Map<string, Stored>();
    for (const [id, value] of Object.entries(list as Record<string, unknown>)) {
      const e = Entry.safeParse(value);
      if (e.success) map.set(id, e.data);
      else this.log(`entrada de ${id} em ${this.file} inválida: descartada (marca desligada)`);
    }
    return map;
  }

  /** Gravações em fila: duas seguidas não se atropelam. */
  private save(map: Map<string, Stored>): Promise<void> {
    const body = { version: 1, projects: Object.fromEntries(map) };
    const run = this.saving.then(() => writeAtomic(this.file, JSON.stringify(body, null, 2) + '\n'));
    this.saving = run.catch(() => {});
    return run;
  }
}
