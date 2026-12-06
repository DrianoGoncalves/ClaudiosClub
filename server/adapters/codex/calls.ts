import { promises as fs } from 'node:fs';
import { tryJson } from '../claude/fsutil';
import { codexHome, rolloutLines } from './rollout';
import { rolloutsOf } from './usage';

// Chamadas de uma conversa do Codex, lidas dos rollouts: itens `response_item` do tipo `function_call` ou `custom_tool_call`
// (o campo `name`). `spawn_agent` conta como chamada de subagent (o `agent_type` e o `model` vêm dos argumentos, se houver).
// O Codex não tem screenshot contado aqui e a conversa do subagent não é lida: quem monta o uso diz isso (ver server/staffUsage.ts).
// Não guarda texto: só nomes de ferramenta e rótulos curtos. Cache por rollout (caminho, tamanho e data), como em usage.ts.

export interface CodexCalls {
  /** Nome da ferramenta → chamadas. */
  tools: Record<string, number>;
  /** `agent_type|model` → chamadas de spawn_agent. */
  agents: Record<string, number>;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});

const NAME_OK = /^[A-Za-z0-9_.:-]{1,120}$/;
const LABEL_OK = /^[A-Za-z0-9._:[\]-]{1,60}$/;

function label(v: unknown, fallback: string): string {
  if (v === undefined || v === null) return fallback;
  return typeof v === 'string' && LABEL_OK.test(v) ? v : '(outro)';
}

const FILE_CACHE_MAX = 200;
const fileCache = new Map<string, { mtimeMs: number; size: number; calls: CodexCalls }>();

/** Chamadas de um rollout, do cache se o arquivo não mudou. Arquivo que sumiu: null. */
async function fileCalls(file: string): Promise<CodexCalls | null> {
  const st = await fs.stat(file).catch(() => null);
  if (!st) return null;
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.calls;
  const calls = await readCalls(file);
  fileCache.delete(file);
  fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, calls });
  if (fileCache.size > FILE_CACHE_MAX) {
    const oldest = fileCache.keys().next().value;
    if (oldest !== undefined) fileCache.delete(oldest);
  }
  return calls;
}

async function readCalls(file: string): Promise<CodexCalls> {
  const out: CodexCalls = { tools: {}, agents: {} };
  for (const raw of await rolloutLines(file, 'tail', Number.MAX_SAFE_INTEGER)) {
    if (!raw.includes('"response_item"') || !(raw.includes('"function_call"') || raw.includes('"custom_tool_call"'))) continue;
    const ev = rec(tryJson(raw));
    const payload = rec(ev.payload);
    if (ev.type !== 'response_item' || (payload.type !== 'function_call' && payload.type !== 'custom_tool_call')) continue;
    const name = typeof payload.name === 'string' && NAME_OK.test(payload.name) ? payload.name : null;
    if (!name) continue;
    out.tools[name] = (out.tools[name] ?? 0) + 1;
    if (name === 'spawn_agent') {
      const args = rec(typeof payload.arguments === 'string' ? tryJson(payload.arguments) : null);
      const key = `${label(args.agent_type, '(sem tipo)')}|${label(args.model, '(padrão)')}`;
      out.agents[key] = (out.agents[key] ?? 0) + 1;
    }
  }
  return out;
}

/**
 * Chamadas de uma conversa do Codex (soma dos rollouts dela). Null se não há rollout legível: "sem dado" nunca vira zero.
 * `home`: CODEX_HOME.
 */
export async function codexCallsOf(threadId: string, home = codexHome()): Promise<CodexCalls | null> {
  if (!/^[0-9A-Za-z-]+$/.test(threadId)) return null;
  const sum: CodexCalls = { tools: {}, agents: {} };
  let any = false;
  for (const file of await rolloutsOf(threadId, home)) {
    const got = await fileCalls(file);
    if (!got) continue;
    any = true;
    for (const [k, v] of Object.entries(got.tools)) sum.tools[k] = (sum.tools[k] ?? 0) + v;
    for (const [k, v] of Object.entries(got.agents)) sum.agents[k] = (sum.agents[k] ?? 0) + v;
  }
  return any ? sum : null;
}
