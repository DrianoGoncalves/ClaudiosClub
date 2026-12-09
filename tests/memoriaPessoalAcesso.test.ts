import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { personalAccessError, type Caller } from '../server/callers';
import { systemPrompt, type FichaContext } from '../server/staff/ficha';
import { memoriaLaunchOf } from '../server/staff/launch';
import { createMemoriaMcp } from '../server/staff/memoriaMcp';
import type { StaffProfile } from '../shared/model';

// Quem grava a memória pessoal pela API (o token da conversa) e o que o prompt manda fazer em cada autonomia.

const owner = (over: Partial<Caller> = {}): Caller => ({ staffId: 'ana-1a2b', projectId: 'proj', sessionId: 's1', engine: 'claude', sandbox: false, ...over });

describe('quem acessa a memória pessoal pela API', () => {
  it('a ficha dona do token, no projeto dela, lê e grava', () => {
    expect(personalAccessError(owner(), 'proj', false)).toBeNull();
    expect(personalAccessError(owner(), 'proj', true)).toBeNull();
  });

  it('a consulta (sem token) e o pedido sem token são recusados, nos dois sentidos', () => {
    expect(personalAccessError(null, 'proj', false)).toMatch(/x-myco-token/);
    expect(personalAccessError(null, 'proj', true)).toMatch(/x-myco-token/);
  });

  it('a conversa sem ficha não é ninguém para a memória pessoal', () => {
    expect(personalAccessError(owner({ staffId: null }), 'proj', true)).toMatch(/funcionário/);
  });

  it('o token de outro projeto é recusado', () => {
    expect(personalAccessError(owner({ projectId: 'outro' }), 'proj', false)).toMatch(/projeto/);
  });

  it('a conversa de revisão lê, mas não grava por nenhuma rota', () => {
    expect(personalAccessError(owner({ reviewOnly: true }), 'proj', false)).toBeNull();
    expect(personalAccessError(owner({ reviewOnly: true }), 'proj', true)).toMatch(/só para leitura/);
  });
});

describe('o MCP do Codex fala com o Club pelo loopback, não pelo endereço da sandbox', () => {
  const codexProfile = { id: 'ana-1a2b', projectId: 'proj', autonomy: 'plan' } as unknown as StaffProfile;
  const sandboxCtx = { projectPath: path.join(os.tmpdir(), 'myco-pessoal-proj'), mycoUrl: 'http://127.0.0.2:4848', loopbackUrl: 'http://127.0.0.1:4848' };

  it('o servidor do MCP recebe 127.0.0.1 mesmo com o Club no endereço da sandbox', () => {
    const r = memoriaLaunchOf(codexProfile, sandboxCtx);
    expect(r.server).not.toBeNull();
    const i = r.server!.args.indexOf('--api');
    expect(r.server!.args[i + 1]).toBe('http://127.0.0.1:4848');
  });

  it('memoria_pessoal_ler chega ao Club pelo 127.0.0.1 e volta sem erro', async () => {
    const r = memoriaLaunchOf(codexProfile, sandboxCtx);
    const args = r.server!.args;
    const api = args[args.indexOf('--api') + 1]!;
    const projectId = args[args.indexOf('--projeto') + 1]!;
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify({ text: 'x\n', status: 'ok', revision: 'r1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const mcp = createMemoriaMcp({ projectPath: sandboxCtx.projectPath, staffId: 'ana-1a2b', pessoal: { api, projectId, readOnly: false, token: () => 'b'.repeat(64), fetchImpl } });
    const out = await mcp.callTool('memoria_pessoal_ler', {});
    expect(out.isError).toBeUndefined();
    expect(calls).toEqual(['http://127.0.0.1:4848/api/projects/proj/personal-memory']);
  });
});

describe('prompt: como a conversa grava a pessoal', () => {
  const profile = { id: 'ana-1a2b', projectId: 'proj', name: 'Ana', role: 'Dev', personality: null } as unknown as StaffProfile;
  const ctx = { company: 'Empresa', projectName: 'Projeto', fichaPath: 'f.md', memoryPath: 'm.md', mycoUrl: 'http://127.0.0.1:4848' } as unknown as FichaContext;
  const sys = (access: 'mcp' | 'api' | 'read', text: string | null = null) => systemPrompt(profile, ctx, 'ficha', { text, access });

  it('fora do plan (api): manda gravar pela rota da conversa, com o token, e não no disco', () => {
    const s = sys('api');
    expect(s).toContain('http://127.0.0.1:4848/api/projects/proj/personal-memory');
    expect(s).toContain('$MYCO_TOKEN');
    expect(s).toContain('"op": "replace"');
    expect(s).toContain('Não grave o arquivo da memória pessoal no disco');
    expect(s).not.toContain('memoria_pessoal_incluir');
  });

  it('no plan (mcp): as ferramentas do myco-memoria', () => {
    const s = sys('mcp');
    expect(s).toContain('memoria_pessoal_substituir');
    expect(s).not.toContain('/personal-memory');
  });

  it('na revisão (read): só leitura, e a vazia ainda orienta', () => {
    const s = sys('read');
    expect(s).toContain('só para leitura');
    expect(s).toContain('(ainda vazia)');
    expect(s).toContain('não entra em nenhuma memória');
  });
});
