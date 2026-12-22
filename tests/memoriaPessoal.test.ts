import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMemoriaMcp, memoriaMcpServer } from '../server/staff/memoriaMcp';
import { removeTemp } from './support/tmp';

// As ferramentas da memória pessoal no `myco-memoria` (a edição vai pela rota da conversa, com o token). Aqui: o que a conversa vê, o que chega
// ao Club (token e pessoa não saem do servidor), o que a leitura recusa e o erro que volta.

const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-memoria-pessoal-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

const TOKEN = 'a'.repeat(64);
let root = '';
const text = (r: { content: Array<{ text: string }> }) => r.content[0]!.text;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-pessoal-'));
});
afterAll(() => removeTemp(root, home));

/** Um Club falso: guarda o que chegou e responde pela regra da rota (sem o servidor de verdade). */
function fakeClub(reply: (method: string, body: unknown) => { status: number; body: unknown }) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), method: String(init.method), headers, body });
    const r = reply(String(init.method), body);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

// Os testes da pessoal não tocam o disco do projeto: o caminho é só o do contrato.
const base = { projectPath: path.join(os.tmpdir(), 'myco-pessoal-proj'), staffId: 'ana-1a2b' };
const api = 'http://127.0.0.1:4848';

describe('memória pessoal no myco-memoria', () => {
  it('sem ligar a pessoal, a conversa não vê as ferramentas dela', async () => {
    const mcp = createMemoriaMcp(base);
    const names = ((await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    expect(names).toEqual(['memoria_gravar', 'memoria_apagar']);
  });

  it('ligada e com escrita, vê as três; na revisão (só leitura), vê só a de ler', async () => {
    const list = async (readOnly: boolean) => {
      const mcp = createMemoriaMcp({ ...base, pessoal: { api, projectId: 'proj', readOnly, token: () => TOKEN } });
      return ((await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    };
    expect(await list(false)).toEqual(['memoria_gravar', 'memoria_apagar', 'memoria_pessoal_ler', 'memoria_pessoal_incluir', 'memoria_pessoal_substituir']);
    expect(await list(true)).toEqual(['memoria_gravar', 'memoria_apagar', 'memoria_pessoal_ler']);
  });

  it('manda o token da conversa e só o texto; o endereço e a pessoa vêm do Club, não do pedido', async () => {
    const club = fakeClub(() => ({ status: 200, body: { text: 'Prefiro respostas curtas.\n', status: 'ok', revision: 'r1' } }));
    const mcp = createMemoriaMcp({ ...base, pessoal: { api, projectId: 'proj', readOnly: false, token: () => TOKEN, fetchImpl: club.fetchImpl } });
    const out = await mcp.callTool('memoria_pessoal_ler', { personId: 'outra-pessoa', projectId: 'outro' });
    expect(text(out)).toContain('revision: r1');
    expect(club.calls).toHaveLength(1);
    expect(club.calls[0]!.url).toBe(`${api}/api/projects/proj/personal-memory`);
    expect(club.calls[0]!.headers['x-myco-token']).toBe(TOKEN);
    expect(JSON.stringify(club.calls[0])).not.toContain('outra-pessoa');
  });

  it('a substituição manda a revisão lida, e o 409 do Club volta como erro, sem gravar nada aqui', async () => {
    const club = fakeClub((method) => (method === 'POST' ? { status: 409, body: { error: 'a memória mudou desde que você a leu' } } : { status: 200, body: {} }));
    const mcp = createMemoriaMcp({ ...base, pessoal: { api, projectId: 'proj', readOnly: false, token: () => TOKEN, fetchImpl: club.fetchImpl } });
    const out = await mcp.callTool('memoria_pessoal_substituir', { conteudo: 'novo', revisao: 'r0' });
    expect(out.isError).toBe(true);
    expect(text(out)).toMatch(/^409: a memória mudou/);
    expect(club.calls[0]!.body).toEqual({ op: 'replace', text: 'novo', revision: 'r0' });
  });

  it('inclusão vai como append sem revisão', async () => {
    const club = fakeClub(() => ({ status: 200, body: { text: 'x\n', status: 'ok', revision: 'r2' } }));
    const mcp = createMemoriaMcp({ ...base, pessoal: { api, projectId: 'proj', readOnly: false, token: () => TOKEN, fetchImpl: club.fetchImpl } });
    const out = await mcp.callTool('memoria_pessoal_incluir', { texto: 'Revisar antes de commitar.' });
    expect(out.isError).toBeUndefined();
    expect(club.calls[0]!.body).toEqual({ op: 'append', text: 'Revisar antes de commitar.' });
  });

  it('na revisão, gravar é recusado sem chamar o Club', async () => {
    const club = fakeClub(() => ({ status: 200, body: {} }));
    const mcp = createMemoriaMcp({ ...base, pessoal: { api, projectId: 'proj', readOnly: true, token: () => TOKEN, fetchImpl: club.fetchImpl } });
    const out = await mcp.callTool('memoria_pessoal_incluir', { texto: 'x' });
    expect(out.isError).toBe(true);
    expect(club.calls).toHaveLength(0);
  });

  it('sem token no ambiente, não chama nada e diz por quê', async () => {
    const club = fakeClub(() => ({ status: 200, body: {} }));
    const mcp = createMemoriaMcp({ ...base, pessoal: { api, projectId: 'proj', readOnly: false, token: () => undefined, fetchImpl: club.fetchImpl } });
    const out = await mcp.callTool('memoria_pessoal_ler', {});
    expect(out.isError).toBe(true);
    expect(text(out)).toContain('MYCO_TOKEN');
    expect(club.calls).toHaveLength(0);
  });

  it('o servidor da conversa não leva o token nos argumentos, e o endereço tem de ser loopback', () => {
    const s = memoriaMcpServer({ projectPath: '/p', staffId: 'ana-1a2b', pessoal: { api, projectId: 'proj', readOnly: true } }, false);
    expect(s.args).toEqual(expect.arrayContaining(['--api', api, '--projeto', 'proj', '--somente-leitura']));
    expect(s.args.join(' ')).not.toContain(TOKEN);
  });

  it('endereço que não é loopback é recusado antes de sair', async () => {
    const club = fakeClub(() => ({ status: 200, body: {} }));
    const mcp = createMemoriaMcp({ ...base, pessoal: { api: 'http://exemplo.com', projectId: 'proj', readOnly: false, token: () => TOKEN, fetchImpl: club.fetchImpl } });
    const out = await mcp.callTool('memoria_pessoal_ler', {});
    expect(out.isError).toBe(true);
    expect(club.calls).toHaveLength(0);
  });
});
