import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../shared/model';
import { GZIP_MIN_BYTES, acceptsGzip, etagOf, notModified, sendBytes } from '../server/httpCache';
import { liteTask } from '../server/taskView';

// ETag, 304 e gzip da lista de tarefas (server/httpCache.ts). O ETag é do corpo serializado (já filtrado, antes do gzip), não da versão do quadro.

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: `tarefa ${id}`,
    description: 'desc',
    status: 'done',
    staffId: 's-1',
    sessionId: null,
    plan: null,
    branch: null,
    pr: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    history: [{ at: '2026-12-01T10:00:00.000Z', status: 'todo', by: 'you' }],
    ...over,
  };
}
const bytesOf = (list: unknown) => Buffer.from(JSON.stringify(list));

/** Servidor de teste que responde sempre com `current` pelo mesmo caminho da rota (`sendBytes`). */
let server: http.Server | null = null;
async function serve(current: () => { bytes: Buffer; polled: boolean }): Promise<string> {
  server = http.createServer((req, res) => {
    const { bytes, polled } = current();
    void sendBytes(req, res, { bytes, type: polled ? 'application/json; charset=utf-8' : 'image/png', headers: {}, polled });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
});

describe('notModified (If-None-Match)', () => {
  const tag = 'W/"abc"';
  it('casa igual, fraco/forte, em lista e com *; não casa outro valor nem ausente', () => {
    expect(notModified('W/"abc"', tag)).toBe(true);
    expect(notModified('"abc"', tag)).toBe(true);
    expect(notModified('"x", W/"abc"', tag)).toBe(true);
    expect(notModified('*', tag)).toBe(true);
    expect(notModified('W/"outro"', tag)).toBe(false);
    expect(notModified(undefined, tag)).toBe(false);
    expect(notModified('', tag)).toBe(false);
  });
});

describe('acceptsGzip (Accept-Encoding)', () => {
  it('gzip nomeado ou *, e q=0 recusa', () => {
    expect(acceptsGzip('gzip, deflate, br')).toBe(true);
    expect(acceptsGzip('*')).toBe(true);
    expect(acceptsGzip('gzip;q=0')).toBe(false);
    expect(acceptsGzip('gzip;q=0, *')).toBe(false);
    expect(acceptsGzip('identity')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });
});

describe('etagOf', () => {
  it('é dos bytes: igual para os mesmos, diferente para outros; fraco só quando pedido', () => {
    expect(etagOf(bytesOf([1]), true)).toBe(etagOf(bytesOf([1]), true));
    expect(etagOf(bytesOf([1]), true)).not.toBe(etagOf(bytesOf([2]), true));
    expect(etagOf(bytesOf([1]), true).startsWith('W/"')).toBe(true);
    expect(etagOf(bytesOf([1]), false).startsWith('"')).toBe(true);
  });
});

describe('sendBytes (a lista de tarefas, polled)', () => {
  const list = Array.from({ length: 30 }, (_, i) => task(`t-${i}`, { description: 'texto da tarefa '.repeat(20) }));

  it('200 com ETag fraco; mesmo If-None-Match volta 304 sem corpo', async () => {
    const url = await serve(() => ({ bytes: bytesOf(list), polled: true }));
    const first = await fetch(url);
    const etag = first.headers.get('etag')!;
    expect(first.status).toBe(200);
    expect(etag.startsWith('W/"')).toBe(true);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(await first.json()).toEqual(list);
    const again = await fetch(url, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect(again.headers.get('etag')).toBe(etag);
  });

  it('o corpo mudou (uma tarefa, ou só um campo derivado como o inboxWait): 200 com ETag novo', async () => {
    let current = list;
    const url = await serve(() => ({ bytes: bytesOf(current), polled: true }));
    const etag = (await fetch(url)).headers.get('etag')!;
    const derived = { kind: 'question', by: 'tupac', itemId: 'i-1', since: '2026-12-02T10:00:00.000Z' };
    current = list.map((t, i) => (i === 0 ? ({ ...t, inboxWait: derived } as unknown as Task) : t)); // o quadro é o mesmo; só o derivado mudou
    const res = await fetch(url, { headers: { 'if-none-match': etag } });
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).not.toBe(etag);
    expect(((await res.json()) as Task[])[0]).toHaveProperty('inboxWait');
  });

  it('lite e completo têm ETag distinto', () => {
    const closed = [task('t-1', { description: 'x'.repeat(900) })];
    expect(etagOf(bytesOf(closed.map(liteTask)), true)).not.toBe(etagOf(bytesOf(closed), true));
  });

  it('com Accept-Encoding gzip, o corpo vai comprimido e o ETag é o mesmo do sem compressão', async () => {
    const bytes = bytesOf(list);
    expect(bytes.length).toBeGreaterThan(GZIP_MIN_BYTES);
    const url = await serve(() => ({ bytes, polled: true }));
    const plain = await fetch(url, { headers: { 'accept-encoding': 'identity' } });
    expect(plain.headers.get('content-encoding')).toBeNull();
    const zipped = await new Promise<http.IncomingMessage>((resolve) => http.get(url, { headers: { 'accept-encoding': 'gzip' } }, resolve));
    const raw: Buffer[] = [];
    for await (const chunk of zipped) raw.push(chunk as Buffer);
    expect(zipped.headers['content-encoding']).toBe('gzip');
    expect(zipped.headers.vary).toBe('accept-encoding');
    expect(zipped.headers.etag).toBe(plain.headers.get('etag'));
    const body = Buffer.concat(raw);
    expect(body.length).toBeLessThan(bytes.length);
    expect(gunzipSync(body).equals(bytes)).toBe(true);
  });

  it('corpo pequeno e cliente sem gzip saem sem compressão', async () => {
    const url = await serve(() => ({ bytes: bytesOf([task('t-1')]), polled: true }));
    const res = await fetch(url, { headers: { 'accept-encoding': 'gzip' } });
    expect(res.headers.get('content-encoding')).toBeNull();
  });

  it('imagem (não polled) segue como antes: no-cache, ETag forte, sem gzip', async () => {
    const url = await serve(() => ({ bytes: Buffer.alloc(5000, 7), polled: false }));
    const res = await fetch(url, { headers: { 'accept-encoding': 'gzip' } });
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('etag')!.startsWith('"')).toBe(true);
    expect(res.headers.get('content-encoding')).toBeNull();
  });
});
