import { EventEmitter } from 'node:events';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCodexArgs } from '../server/chat/codexArgs';
import { codexAttachments, CodexProcess } from '../server/chat/codexProcess';
import { removeTemp } from './support/tmp';

// Imagem e PDF anexados numa conversa do Codex: a imagem vai em `--image=`, o PDF vai como arquivo (caminho no prompt), e os dois só
// existem no disco durante a execução da mensagem.

const tick = () => new Promise((r) => setTimeout(r, 15));

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_URL = `data:image/png;base64,${PNG.toString('base64')}`;
const PDF = Buffer.from('%PDF-1.4\n%fim\n');

/** Cada `spawn` devolve uma execução falsa do `codex`; `seen` guarda, na hora do spawn, se os arquivos das `--image=` existiam. */
function fakeCodex() {
  const runs: Array<{ args: string[]; prompt: () => string; seen: boolean[]; close: (code?: number) => void }> = [];
  const spawnImpl = (_cmd: string, args: string[]) => {
    const stdin = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout: new PassThrough(), stderr: new PassThrough(), pid: 7000 + runs.length });
    let prompt = '';
    stdin.on('data', (d: Buffer) => (prompt += d.toString()));
    const seen = args.filter((a) => a.startsWith('--image=')).map((a) => existsSync(a.slice('--image='.length)));
    runs.push({ args, prompt: () => prompt, seen, close: (code = 0) => void child.emit('close', code) });
    return child as never;
  };
  return { runs, spawnImpl, last: () => runs[runs.length - 1]! };
}

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-codex-anexos-'));
});
afterAll(() => removeTemp(root));

describe('Codex: anexos de imagem e PDF', () => {
  it('a imagem vai em --image= (arquivo existe no spawn) e o PDF pelo caminho no prompt; no fim do turno os arquivos saem', async () => {
    const f = fakeCodex();
    const mycoHome = path.join(root, 'home-a', '.myco');
    const chat = new CodexProcess({ cwd: '/proj', sessionId: 'sessao-a', permissionMode: 'default', secrets: { projectPath: '/proj', home: '/nao-existe', mycoHome }, spawnImpl: f.spawnImpl });
    chat.start();
    chat.send('o que tem aqui?', 'next', [PNG_URL], undefined, [{ name: 'contrato.pdf', mediaType: 'application/pdf', data: PDF.toString('base64') }]);
    await tick();
    const run = f.last();
    const image = run.args.find((a) => a.startsWith('--image='))!.slice('--image='.length);
    expect(path.dirname(image)).toBe(path.join(mycoHome, 'codex-anexos', 'sessao-a'));
    expect(image.endsWith('.png')).toBe(true);
    expect(run.seen).toEqual([true]);
    // `--image=` antes do `-` do stdin.
    expect(run.args.indexOf(`--image=${image}`)).toBeLessThan(run.args.indexOf('-'));
    const pdf = /em (.+\.pdf)\./.exec(run.prompt())![1]!;
    expect(run.prompt()).toContain('PDF anexado: contrato.pdf');
    expect(readFileSync(pdf)).toEqual(PDF);
    expect(readFileSync(image)).toEqual(PNG);
    expect(run.prompt()).not.toContain('lê só texto');
    expect(chat.snapshot().items.some((i) => i.kind === 'notice' && i.text.includes('Codex'))).toBe(false);

    run.close(0);
    await tick();
    expect(existsSync(image)).toBe(false);
    expect(existsSync(pdf)).toBe(false);
    chat.stop();
    await tick();
    expect(existsSync(path.join(mycoHome, 'codex-anexos', 'sessao-a'))).toBe(false);
  });

  it('imagem que não é data URL aceita fica de fora com aviso; nomes gerados, nunca o do usuário', () => {
    const r = codexAttachments('/d', 'k1', [PNG_URL, 'data:image/svg+xml;base64,PHN2Zz4='], [{ name: '../../x.pdf', mediaType: 'application/pdf', data: PDF.toString('base64') }]);
    expect(r.files.map((a) => path.basename(a.file))).toEqual(['k1-1.png', 'k1-1.pdf']);
    expect(r.files.every((a) => path.dirname(a.file) === path.normalize('/d'))).toBe(true);
    expect(r.lines).toHaveLength(1);
  });

  it('buildCodexArgs: --image= antes do thread_id e do -; caminho com vírgula não vai', () => {
    const args = buildCodexArgs({ cwd: '/proj', sandbox: 'read-only', secrets: { mycoHome: '/nao-existe/.myco' }, network: 'off', threadId: '01a214ca-c675-7000-a724-03af98c5048b', images: ['/a/1.png', '/a,b/2.png'] });
    expect(args.slice(-3)).toEqual(['--image=/a/1.png', '01a214ca-c675-7000-a724-03af98c5048b', '-']);
    expect(args.some((a) => a.includes('/a,b/'))).toBe(false);
  });
});
