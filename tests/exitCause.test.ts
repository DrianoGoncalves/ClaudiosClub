import { describe, expect, it } from 'vitest';
import { buildExitCause, causeKnown, causeLabel, causeLogLine, durationText, scrubSecrets, stderrTail, UNKNOWN_DROP_LABEL, type ExitCause } from '../server/chat/exitCause';

// A causa da queda de um processo (código, sinal, stderr sem segredo, duração): o que se guarda, o que se mascara e como vira rótulo e linha de log.

const cause = (over: Partial<ExitCause> = {}): ExitCause => ({ code: null, signal: null, stderr: '', durationMs: null, ...over });

describe('scrubSecrets: o stderr não leva segredo para o log, o rótulo nem o arquivo da retomada', () => {
  it('cabeçalhos de autenticação somem inteiros (valor até o fim da linha)', () => {
    expect(scrubSecrets('Authorization: Bearer abc.def-ghi_123456')).toBe('Authorization: [segredo]');
    expect(scrubSecrets('proxy-authorization: Basic dXNlcjpwYXNz')).toBe('proxy-authorization: [segredo]');
    expect(scrubSecrets('x-myco-token: 4f9a1c77b2d84e0f')).toBe('x-myco-token: [segredo]');
    expect(scrubSecrets('Cookie: sid=abc123; theme=dark')).toBe('Cookie: [segredo]');
    expect(scrubSecrets('Set-Cookie: session=zzz; HttpOnly')).toBe('Set-Cookie: [segredo]');
  });

  it('esquema solto, nome=valor e JSON com nome de segredo', () => {
    expect(scrubSecrets('enviou bearer abcdefgh12345678 ok')).toBe('enviou bearer [segredo] ok');
    expect(scrubSecrets('OPENAI_API_KEY=sk-proj-Zk3pQ9vL2mXr8TnB5yWc7HdJ4aFe6UgS')).toBe('OPENAI_API_KEY=[segredo]');
    expect(scrubSecrets('{"access_token": "abc123", "n": 1}')).toBe('{"access_token": [segredo], "n": 1}');
    expect(scrubSecrets("password: 'hunter2 com espaço' e mais")).toBe('password: [segredo] e mais');
    expect(scrubSecrets('client_secret=xyz987')).toBe('client_secret=[segredo]');
  });

  it('formatos de chave mesmo sem o nome na frente, JWT, chave privada, senha em URL e parâmetro de URL', () => {
    expect(scrubSecrets('falhou com sk-ant-api03-Zk3pQ9vL2mXr8TnB5yWc7HdJ4aFe6UgS ao chamar')).toBe('falhou com [segredo] ao chamar');
    expect(scrubSecrets('usou ghp_Zk3pQ9vL2mXr8TnB5yWc7HdJ4aFe6UgSx1 no push')).toBe('usou [segredo] no push');
    expect(scrubSecrets('chave AKIAZK3PQ9VL2MXR8TNB aqui')).toBe('chave [segredo] aqui');
    expect(scrubSecrets('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PK fim')).toBe('jwt [segredo] fim');
    expect(scrubSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\nresto')).toBe('[segredo]\nresto');
    expect(scrubSecrets('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg')).toBe('[segredo]'); // cortado no meio do bloco
    expect(scrubSecrets('conectando em postgres://admin:s3cr3tPass@db:5432/app')).toBe('conectando em postgres://admin:[segredo]@db:5432/app');
    expect(scrubSecrets('GET /api/pair?code=abc123&x=1')).toBe('GET /api/pair?code=[segredo]&x=1');
  });

  it('caminho de segredo vira marca (a palavra inteira, com aspas e vírgula); a palavra "secrets" solta e o código comum ficam', () => {
    expect(scrubSecrets('open C:\\Users\\a\\undefined\\secrets\\pairing.key failed')).toBe('open [caminho de segredo] failed');
    expect(scrubSecrets('path="/home/u/.ssh/id_rsa", erro')).toBe('[caminho de segredo] erro');
    expect(scrubSecrets('lendo ~/.env.local agora')).toBe('lendo [caminho de segredo] agora');
    expect(scrubSecrets('cert /etc/ssl/site.pem negado')).toBe('cert [caminho de segredo] negado');
    expect(scrubSecrets('acessou /srv/.vps')).toBe('acessou [caminho de segredo]');
    expect(scrubSecrets('failed to load secrets')).toBe('failed to load secrets');
    expect(scrubSecrets('Error: spawn ENOENT at C:\\proj\\server\\index.ts:10 (monkey.keys)')).toBe('Error: spawn ENOENT at C:\\proj\\server\\index.ts:10 (monkey.keys)');
  });

  it('texto sem segredo e erro de autenticação em prosa passam como estão; cor de terminal sai', () => {
    expect(scrubSecrets('panic: out of memory')).toBe('panic: out of memory');
    expect(scrubSecrets('Error: unauthorized: token expired')).toBe('Error: unauthorized: token expired');
    expect(scrubSecrets(`${String.fromCharCode(27)}[31merro${String.fromCharCode(27)}[0m`)).toBe('erro');
  });
});

describe('stderrTail: só o fim, numa forma que cabe no log', () => {
  it('as últimas 6 linhas não vazias; CRLF e espaços repetidos colapsam', () => {
    const raw = Array.from({ length: 10 }, (_, i) => `linha   ${i + 1}`).join('\r\n\r\n');
    expect(stderrTail(raw)).toBe(['linha 5', 'linha 6', 'linha 7', 'linha 8', 'linha 9', 'linha 10'].join('\n'));
    expect(stderrTail('')).toBe('');
    expect(stderrTail('  \n \n')).toBe('');
  });

  it('linha longa é cortada em 200 com reticências; o total não passa de 600', () => {
    const long = stderrTail('x'.repeat(500));
    expect(long).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
    const many = stderrTail(Array.from({ length: 6 }, () => 'y'.repeat(300)).join('\n'));
    expect(many.length).toBeLessThanOrEqual(600);
  });

  it('o segredo sai antes de cortar: nem o começo dele sobra', () => {
    const tail = stderrTail(`${'a'.repeat(150)} Authorization: Bearer abcdef0123456789abcdef0123456789`);
    expect(tail).not.toContain('abcdef0123456789');
    expect(tail).toContain('Authorization: [segredo]');
  });
});

describe('buildExitCause: só o que o Node pode ter dado', () => {
  it('código e sinal válidos passam; o que não é número ou sinal vira null; a duração não é negativa', () => {
    expect(buildExitCause({ code: 1, signal: 'SIGKILL', stderr: 'boom', durationMs: 1234.6 })).toEqual({ code: 1, signal: 'SIGKILL', stderr: 'boom', durationMs: 1235 });
    expect(buildExitCause({ code: Number.NaN, signal: 'kill -9; rm', stderr: '', durationMs: -5 })).toEqual({ code: null, signal: null, stderr: '', durationMs: 0 });
    expect(buildExitCause({ code: 1.7, stderr: '', durationMs: null })).toMatchObject({ code: 1, signal: null, durationMs: null });
    expect(buildExitCause({ code: undefined, signal: undefined, stderr: '', durationMs: Number.NaN })).toEqual({ code: null, signal: null, stderr: '', durationMs: null });
  });

  it('o stderr entra já sem segredo', () => {
    expect(buildExitCause({ code: 1, stderr: 'Authorization: Bearer abcdefghijklmnop\nfalhou', durationMs: 1 }).stderr).toBe('Authorization: [segredo]\nfalhou');
  });
});

describe('causeLabel: a causa quando há dado; o rótulo de sempre quando não há', () => {
  it('sem sinal, código de erro nem stderr (código 0, só a duração, nada): o rótulo antigo', () => {
    expect(causeLabel(undefined)).toBe(UNKNOWN_DROP_LABEL);
    expect(causeLabel(cause())).toBe('o processo caiu sem aviso');
    expect(causeLabel(cause({ code: 0, durationMs: 5000 }))).toBe('o processo caiu sem aviso');
    expect(causeKnown(cause({ code: 0 }))).toBe(false);
    expect(causeKnown(undefined)).toBe(false);
  });

  it('sinal, código e stderr, cada um sozinho já basta', () => {
    expect(causeLabel(cause({ signal: 'SIGKILL', durationMs: 123_000 }))).toBe('o processo caiu: sinal SIGKILL, após 2 min 3 s');
    expect(causeLabel(cause({ code: 137 }))).toBe('o processo caiu: código 137');
    expect(causeLabel(cause({ stderr: 'primeira\nout of memory' }))).toBe('o processo caiu: stderr "out of memory"');
    expect(causeLabel(cause({ code: 1, signal: null, stderr: 'boom', durationMs: 800 }))).toBe('o processo caiu: código 1, após 800 ms, stderr "boom"');
    expect(causeKnown(cause({ code: 1 }))).toBe(true);
  });

  it('uma linha só e curta: o arquivo da retomada recusa `error` acima de 300', () => {
    const label = causeLabel(cause({ code: 1, signal: 'SIGTERM', durationMs: 7_200_000, stderr: `${'z'.repeat(300)}\n${'w'.repeat(300)}` }));
    expect(label.length).toBeLessThanOrEqual(220);
    expect(label).not.toContain('\n');
    expect(label).toContain('stderr "');
  });
});

describe('causeLogLine e durationText', () => {
  it('uma linha com código, sinal, duração e o stderr como JSON; sem dados da saída, diz isso', () => {
    const line = causeLogLine('s1', 'codex', cause({ code: 1, stderr: 'a "b"\nc', durationMs: 65_000 }));
    expect(line).toBe('s1: queda do processo (codex): código=1 sinal=nenhum duração=1 min 5 s stderr="a \\"b\\"\\nc"');
    expect(line).not.toContain('\n');
    expect(causeLogLine('s1', 'claude', cause({ signal: 'SIGKILL' }))).toBe('s1: queda do processo (claude): código=nenhum sinal=SIGKILL duração=desconhecida stderr=""');
    expect(causeLogLine('s1', 'claude', undefined)).toBe('s1: queda do processo (claude): sem dados da saída');
  });

  it('durationText', () => {
    expect([0, 999, 1000, 45_000, 120_000, 123_000, 3_600_000, 3_900_000].map(durationText)).toEqual(['0 ms', '999 ms', '1 s', '45 s', '2 min', '2 min 3 s', '1 h', '1 h 5 min']);
  });
});
