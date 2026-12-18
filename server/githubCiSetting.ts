import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { writeAtomic } from './atomicWrite';

// O parâmetro `testarLocal` de cada projeto. Por padrão (sem nada gravado), o projeto com origin no GitHub e workflow em `.github/workflows` deixa os testes pesados para o CI do GitHub
// (ver server/ciMode.ts); `testarLocal` gravado faz a entrega e a mescla testarem na máquina como antes, sem push. Fica em `~/.myco/github-ci.json`, da máquina e FORA do repositório, como a
// pausa e a política de fluxo: o `<projeto>/.myco/board.json` o agente consegue editar. Quem grava é só a rota `github-ci` (que confere `fromBrowser`); o arquivo vai na lista de negação de
// escrita da ficha. Arquivo ausente: ninguém pediu teste local (o padrão vale). Estragado ou ilegível: TODOS os projetos testam local (sem push com as credenciais do dono) até o dono gravar de
// novo, também depois de reiniciar (o `.bad` que sobrou diz isso); entrada inválida: aquele projeto testa local. A entrada antiga `{ enabled: true }` (a marca "Usar o CI do GitHub", que era desligada por padrão) é lida e não muda nada: ela pedia o CI, que agora é o padrão.

const InputTestarLocal = z.object({ testarLocal: z.boolean({ message: 'testarLocal: use true ou false' }) }).strict();
const InputEnabled = z.object({ enabled: z.boolean({ message: 'enabled: use true ou false' }) }).strict();

/** O corpo de `POST /api/projects/:id/github-ci`: `{ testarLocal }` ou, do toggle antigo, `{ enabled }` (= `testarLocal: !enabled`). Nenhum campo a mais. */
export const GithubCiInput = z.union([InputTestarLocal, InputEnabled]);
export type GithubCiInput = z.infer<typeof GithubCiInput>;

/** O `testarLocal` que o corpo pede. */
export const testarLocalOf = (input: GithubCiInput): boolean => ('testarLocal' in input ? input.testarLocal : !input.enabled);

const Entry = z
  .object({ testarLocal: z.literal(true).optional(), enabled: z.literal(true).optional(), at: z.string().datetime() })
  .strict()
  .refine((e) => e.testarLocal || e.enabled, { message: 'entrada sem testarLocal nem enabled' });
type Stored = z.infer<typeof Entry>;

export class GithubCiSettings {
  private loading: Promise<Map<string, Stored>> | null = null;
  private saving: Promise<void> = Promise.resolve();
  /** O arquivo estava estragado: todo projeto testa local até a próxima gravação. */
  private broken = false;

  constructor(
    private readonly file: string,
    private readonly log: (line: string) => void = (line) => console.warn(`[ci-github] ${line}`),
  ) {}

  /** O projeto pediu testes locais? Nunca lança: o que não dá para ler vale como `true` (testa local e não empurra), e a próxima pergunta lê de novo. */
  async testarLocal(projectId: string): Promise<boolean> {
    try {
      const map = await this.load();
      return this.broken || map.get(projectId)?.testarLocal === true;
    } catch (err) {
      this.log(`${this.file} ilegível (${err instanceof Error ? err.message : String(err)}): todos os projetos testam local`);
      return true;
    }
  }

  /** Grava ou tira o `testarLocal`. Grava antes de responder: se não gravou, não vale e o erro sobe. Tirado, a entrada sai do arquivo (a antiga `enabled` junto). */
  async setTestarLocal(projectId: string, on: boolean, now = new Date()): Promise<boolean> {
    const map = await this.load();
    const had = map.get(projectId);
    if (on) map.set(projectId, { testarLocal: true, at: now.toISOString() });
    else map.delete(projectId);
    try {
      await this.save(map);
      this.broken = false;
    } catch (err) {
      if (had) map.set(projectId, had);
      else map.delete(projectId);
      throw err;
    }
    return on;
  }

  private load(): Promise<Map<string, Stored>> {
    this.loading ??= this.read().catch((err) => {
      this.loading = null;
      throw err;
    });
    return this.loading;
  }

  /**
   * Arquivo ausente: ninguém pediu, salvo se sobrou o `.bad` de um estragado (o reinício não pode desfazer o "todos local"). Estragado: a cópia fica em `.bad` e todos testam local até o
   * dono gravar de novo. Entrada inválida: aquele projeto testa local (falha fechada: na dúvida, sem push com as credenciais do dono).
   */
  private async read(): Promise<Map<string, Stored>> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (await fs.access(`${this.file}.bad`).then(() => true, () => false)) {
        this.broken = true;
        this.log(`${this.file} ausente e ${this.file}.bad presente (estava estragado): todos os projetos testam local até você gravar de novo`);
      }
      return new Map();
    }
    let list: unknown;
    try {
      list = (JSON.parse(raw.replace(/^﻿/, '')) as { projects?: unknown } | null)?.projects;
      if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('falta o mapa "projects"');
    } catch (err) {
      const bad = `${this.file}.bad`;
      await fs.rename(this.file, bad).catch(() => {});
      this.broken = true;
      this.log(`${this.file} estragado (${err instanceof Error ? err.message : String(err)}); guardado em ${bad}: todos os projetos testam local até você gravar de novo`);
      return new Map();
    }
    const map = new Map<string, Stored>();
    for (const [id, value] of Object.entries(list as Record<string, unknown>)) {
      const e = Entry.safeParse(value);
      if (e.success) map.set(id, e.data);
      else {
        map.set(id, { testarLocal: true, at: new Date(0).toISOString() });
        this.log(`entrada de ${id} em ${this.file} inválida: o projeto testa local até você gravar de novo`);
      }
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
