import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { TaskLimits } from '../shared/model';
import { writeAtomic } from './atomicWrite';

export const DEFAULT_TASK_LIMITS: Readonly<TaskLimits> = { conversations: 50, minutes: 480, retries: 30, rejections: 15 };

const labels: Record<keyof TaskLimits, string> = {
  conversations: 'conversas',
  minutes: 'minutos',
  retries: 'retentativas',
  rejections: 'reprovações',
};

const prefix = 'falhou: limite acumulado';
export const taskBudgetReason = (kind: keyof TaskLimits): string => `${prefix} (${labels[kind]})`;
const reasons = new Set(Object.values(labels).map((label) => `${prefix} (${label})`));
export const isTaskBudgetReason = (reason: string | null | undefined): boolean => !!reason && reasons.has(reason);

const counter = z.number().int().nonnegative();
const State = z.object({
  epoch: counter,
  conversations: counter,
  turnMs: counter,
  retries: counter,
  rejections: counter,
  lastRejection: z.string().optional(),
  failed: z.enum(['conversations', 'minutes', 'retries', 'rejections']).optional(),
});
const File = z.object({ version: z.literal(1), tasks: z.record(z.string(), State) });
type State = z.infer<typeof State>;
export type TaskBudgetUsage = 'conversations' | 'retries' | { rejection: string } | { turnMs: number; epoch: number };
const empty = (epoch = 0): State => ({ epoch, conversations: 0, turnMs: 0, retries: 0, rejections: 0 });

/** O quadro só espelha o desfecho. A conta e a trava persistem fora do projeto, no mesmo domínio da política de fluxo. */
export class TaskBudgets {
  private readonly projects = new Map<string, Promise<Map<string, State>>>();
  private readonly loaded = new Map<string, Map<string, State>>();
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(private readonly dir: string) {}

  failure(projectId: string, taskId: string): State['failed'] {
    return this.loaded.get(projectId)?.get(taskId)?.failed;
  }

  async ready(projectId: string): Promise<void> {
    await this.load(projectId);
  }

  async epoch(projectId: string, taskId: string): Promise<number> {
    return (await this.load(projectId)).get(taskId)?.epoch ?? 0;
  }

  check(projectId: string, taskId: string, limits: TaskLimits, usage?: TaskBudgetUsage, liveMs?: (epoch: number) => number): Promise<State['failed']> {
    return this.update(projectId, taskId, (before) => {
      if (before.failed) return before;
      let next = before;
      if (typeof usage === 'string') next = { ...before, [usage]: before[usage] + 1 };
      else if (usage && 'rejection' in usage && before.lastRejection !== usage.rejection)
        next = { ...before, lastRejection: usage.rejection, rejections: before.rejections + 1 };
      else if (usage && 'turnMs' in usage && usage.epoch === before.epoch && usage.turnMs > 0)
        next = { ...before, turnMs: before.turnMs + usage.turnMs };
      const totals = { conversations: next.conversations, minutes: (next.turnMs + (liveMs?.(next.epoch) ?? 0)) / 60_000, retries: next.retries, rejections: next.rejections };
      const failed = (Object.keys(labels) as Array<keyof TaskLimits>).find((kind) => limits[kind] > 0 && totals[kind] > limits[kind]);
      return failed ? { ...next, failed } : next;
    });
  }

  async reset(projectId: string, taskId: string): Promise<void> {
    await this.update(projectId, taskId, (before) => empty(before.epoch + 1));
  }

  private file(projectId: string): string {
    return path.join(this.dir, `${createHash('sha256').update(projectId).digest('hex')}.json`);
  }

  private load(projectId: string): Promise<Map<string, State>> {
    let loading = this.projects.get(projectId);
    if (!loading) {
      loading = fs.readFile(this.file(projectId), 'utf8')
        .then((raw) => new Map(Object.entries(File.parse(JSON.parse(raw)).tasks)), (err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return new Map<string, State>();
          throw err;
        })
        .then((map) => {
          this.loaded.set(projectId, map);
          return map;
        })
        .catch((err) => {
          this.projects.delete(projectId);
          throw err;
        });
      this.projects.set(projectId, loading);
    }
    return loading;
  }

  private update(projectId: string, taskId: string, fn: (before: State) => State): Promise<State['failed']> {
    const run = (this.writes.get(projectId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const map = await this.load(projectId);
      const before = map.get(taskId) ?? empty();
      const next = fn(before);
      if (next !== before) {
        const tasks = { ...Object.fromEntries(map), [taskId]: next };
        await writeAtomic(this.file(projectId), JSON.stringify({ version: 1, tasks }) + '\n');
        map.set(taskId, next);
      }
      return next.failed;
    });
    this.writes.set(projectId, run);
    const release = () => { if (this.writes.get(projectId) === run) this.writes.delete(projectId); };
    void run.then(release, release);
    return run;
  }
}
