import { createHash } from 'node:crypto';
import type http from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

// ETag, 304 e gzip das respostas que o servidor monta em bytes (`Raw` em server/index.ts). O ETag é do corpo SEM compressão: a mesma resposta tem o mesmo ETag com ou sem gzip.

const gzipAsync = promisify(gzip);

/** Abaixo disto o gzip custa mais do que poupa. */
export const GZIP_MIN_BYTES = 1024;

/** O ETag dos bytes que seriam enviados (antes do gzip). Fraco (`W/"…"`) quando o corpo pode sair comprimido. */
export function etagOf(bytes: Buffer, weak: boolean): string {
  const tag = `"${createHash('sha1').update(bytes).digest('base64url')}"`;
  return weak ? `W/${tag}` : tag;
}

/** `If-None-Match` casa com o ETag (comparação fraca, RFC 9110 13.1.2): aceita lista, `*` e o prefixo `W/`. */
export function notModified(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const bare = (s: string) => s.trim().replace(/^W\//, '');
  const mine = bare(etag);
  return ifNoneMatch.split(',').some((v) => bare(v) === mine || bare(v) === '*');
}

/** `Accept-Encoding` aceita gzip: ele nomeado (e com q > 0) ou, sem ele, o `*`. */
export function acceptsGzip(acceptEncoding: string | undefined): boolean {
  let named: boolean | undefined;
  let star: boolean | undefined;
  for (const part of (acceptEncoding ?? '').toLowerCase().split(',')) {
    const [name, ...params] = part.split(';').map((s) => s.trim());
    const q = params.find((p) => p.startsWith('q='));
    const ok = q === undefined ? true : Number(q.slice(2)) > 0;
    if (name === 'gzip') named = ok;
    else if (name === '*') star = ok;
  }
  return named ?? star ?? false;
}

/** Gzip no pool de threads (não trava o laço de eventos); nível 1: o 3 custou ~12 ms a mais por leitura na medição da t-03a55a para quase o mesmo tamanho. */
export const gzipBytes = (bytes: Buffer): Promise<Buffer> => gzipAsync(bytes, { level: 1 });

/**
 * Responde bytes já prontos. Imagem (`polled` falso): no-cache + ETag forte, o navegador confere a cada vez e só baixa de novo se mudou. `polled` (a lista de tarefas que a tela relê): no-store como o
 * `send`, ETag fraco do corpo sem compressão, 304 sem corpo quando o `If-None-Match` bate (antes de comprimir) e gzip quando o cliente aceita.
 */
export async function sendBytes(
  req: Pick<http.IncomingMessage, 'headers'>,
  res: http.ServerResponse,
  out: { bytes: Buffer; type: string; headers: Record<string, string>; polled: boolean },
): Promise<void> {
  const etag = etagOf(out.bytes, out.polled);
  const cacheControl = out.polled ? 'no-store' : 'no-cache';
  const vary = out.polled ? { vary: 'accept-encoding' } : {};
  if (notModified(req.headers['if-none-match'], etag)) {
    res.writeHead(304, { etag, 'cache-control': cacheControl, 'x-content-type-options': 'nosniff', ...vary });
    res.end();
    return;
  }
  const zip = out.polled && out.bytes.length >= GZIP_MIN_BYTES && acceptsGzip(req.headers['accept-encoding']);
  const bytes = zip ? await gzipBytes(out.bytes) : out.bytes;
  res.writeHead(200, { 'content-type': out.type, 'cache-control': cacheControl, 'x-content-type-options': 'nosniff', ...out.headers, etag, ...vary, ...(zip && { 'content-encoding': 'gzip' }) });
  res.end(bytes);
}
