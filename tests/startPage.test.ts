import { describe, expect, it } from 'vitest';
import { buildStartPage } from '../server/startPage';
import { removeTemp } from './support/tmp';

describe('página de início servida pela porta', () => {
  it('vai num arquivo só: CSS e ícones embutidos, nada relativo à pasta do projeto', async () => {
    const html = await buildStartPage();
    // Só o teste do build (que roda apenas como arquivo) ainda aponta para ../dist.
    expect(html).not.toMatch(/(href|src)="\.\.\//);
    expect(html).not.toContain('../client/');
    expect(html).toContain('<style>');
    expect(html).toMatch(/href="data:image\/png;base64,/);
    expect(html).toMatch(/src="data:image\/png;base64,/);
    // Checklist e log continuam vindo à parte (/status.js, /log.js), para o service worker guardar a versão mais nova.
    expect(html).toContain("loadData('status.js', 'claudioStatus')");
    expect(html).toContain("loadData('log.js', 'claudioLog')");
    // Um botão só: o link decide entre subir direto e abrir o terminal para preparar.
    expect(html).toContain('Iniciar o Claudio’s Club');
    expect(html).not.toContain('Preparar e iniciar');
  });
});

describe('log na página de início', () => {
  it('separa hora, origem e mensagem; linha sem carimbo é saída do servidor; tira cores', async () => {
    const { logEntries } = await import('../server/startPage');
    const text = [
      '[2026-10-30 08:05:48] [vigia] iniciando em /x (porta 4848)',
      '\x1b[32m✓ built in 14s\x1b[39m',
      '',
      '[2026-10-30 08:06:00] [link] pedido: myco://setup',
    ].join('\n');
    expect(logEntries(text)).toEqual([
      { at: '2026-10-30 08:05:48', source: 'vigia', text: 'iniciando em /x (porta 4848)' },
      { at: '', source: 'saída', text: '✓ built in 14s' },
      { at: '2026-10-30 08:06:00', source: 'link', text: 'pedido: myco://setup' },
    ]);
    expect(logEntries(text, 1)).toHaveLength(1);
  });

  it('lê só o fim do arquivo e descarta a primeira linha cortada', async () => {
    const { promises: fs } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { readTail } = await import('../server/startPage');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-tail-'));
    try {
      const file = path.join(dir, 'server.log');
      await fs.writeFile(file, 'linha-um-bem-comprida\nlinha-dois\nlinha-tres\n');
      expect(await readTail(file, 22)).toBe('linha-tres\n');
      expect(await readTail(path.join(dir, 'nao-existe.log'))).toBe('');
    } finally {
      await removeTemp(dir);
    }
  });
});

// Em 03/12/2026, no meio de um `git merge` com conflito, o servidor ainda no ar entregou o start.html com as marcas de conflito, o service worker guardou essa
// cópia e, com o Club parado, a página ficava para sempre em "Procurando o Claudio’s Club…". Agora nem o servidor entrega nem o service worker guarda.
describe('página de início com marcas de conflito', () => {
  const MARKED = '<!doctype html><p id="checking">Procurando…</p>\n<script>\nconst a = 1;\n<<<<<<< HEAD\nconst b = 2;\n=======\nconst b = 3;\n>>>>>>> v1.6.3\n</script>\n';

  async function fakeRoot(html: string) {
    const { promises: fs } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-startpage-'));
    await fs.mkdir(path.join(root, 'scripts'), { recursive: true });
    await fs.mkdir(path.join(root, 'client', 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'client', 'public'), { recursive: true });
    await fs.writeFile(path.join(root, 'scripts', 'start.html'), html);
    await fs.writeFile(path.join(root, 'client', 'src', 'styles.css'), 'body{}');
    await fs.writeFile(path.join(root, 'client', 'public', 'icon-32.png'), 'x');
    await fs.writeFile(path.join(root, 'client', 'public', 'icon-192.png'), 'x');
    return root;
  }

  async function get(root: string) {
    const { serveStartFiles } = await import('../server/startPage');
    const r = { status: 0, body: '' };
    const res = { writeHead: (s: number) => void (r.status = s), end: (b: string) => void (r.body = b) };
    await serveStartFiles('/start.html', res as never, root);
    return r;
  }

  it('o servidor responde 503 com o motivo, em vez da página quebrada; sem marcas, a página de sempre', async () => {
    const { CONFLICT_PAGE, hasConflictMarks } = await import('../server/startPage');
    const marked = await fakeRoot(MARKED);
    const clean = await fakeRoot('<!doctype html><p>ok</p>\n<script>const a = "<<<<<<< no meio da linha não conta";</script>\n');
    try {
      expect(await get(marked)).toEqual({ status: 503, body: CONFLICT_PAGE });
      expect(CONFLICT_PAGE).toContain('git merge --abort');
      const ok = await get(clean);
      expect(ok.status).toBe(200);
      expect(hasConflictMarks(ok.body)).toBe(false);
      // A página de verdade não pode ter nada que pareça marca.
      expect(hasConflictMarks(await buildStartPage())).toBe(false);
    } finally {
      await removeTemp(marked, clean);
    }
  });

  async function runSw(page: { body: string; status?: number }) {
    const { promises: fs } = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const code = await fs.readFile(path.join(__dirname, '..', 'client', 'public', 'sw.js'), 'utf8');
    const listeners: Record<string, (e: unknown) => void> = {};
    const put: string[] = [];
    const added: string[] = [];
    const cache = { put: async (k: string) => void put.push(k), add: async (k: string) => void added.push(k) };
    const sandbox = {
      self: { addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn), location: { origin: 'http://claudio.localhost:4848' }, skipWaiting() {}, clients: { claim: async () => {} } },
      caches: { open: async () => cache, match: async () => null },
      fetch: async (url: string) => (url === '/start.html' ? new Response(page.body, { status: page.status ?? 200 }) : new Response('x')),
      Response,
      URL,
      Promise,
    };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    const waits: Promise<unknown>[] = [];
    listeners.install!({ waitUntil: (p: Promise<unknown>) => void waits.push(p) });
    await Promise.all(waits);
    return { put, added };
  }

  it('o service worker só troca a cópia guardada por uma página ok e sem marcas; o checklist e o log seguem guardados', async () => {
    expect(await runSw({ body: '<!doctype html><p>ok</p>' })).toEqual({ put: ['/start.html'], added: ['/status.js', '/log.js'] });
    expect(await runSw({ body: MARKED })).toEqual({ put: [], added: ['/status.js', '/log.js'] });
    expect((await runSw({ body: 'A página de início está com as marcas…', status: 503 })).put).toEqual([]);
  });
});