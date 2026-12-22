import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RemoteExecView, type RemoteExecViewProps } from '../client/src/office/RemoteExec';
import { commandAddError, commandRemoveError, draftOf, EMPTY_STAGING, stagingBody, stagingErrors, type StagingView } from '../client/src/office/remoteRules';

const DEFAULTS = ['docker', 'docker-compose', 'podman', 'nerdctl'];
const SAVED: StagingView = {
  connection: 'vps',
  deployScript: '/srv/app/deploy.sh',
  url: 'https://staging.exemplo.com',
  health: { url: 'https://staging.exemplo.com/health' },
  timeoutSec: 600,
  healthRetries: 6,
};
const noop = () => undefined;

function view(over: Partial<RemoteExecViewProps> = {}): string {
  const props: RemoteExecViewProps = {
    policy: { enabled: true, commands: DEFAULTS, defaults: DEFAULTS, codexWarning: null },
    connections: ['vps', 'outro'],
    hasStaging: true,
    staging: draftOf(SAVED),
    errors: {},
    showErrors: false,
    newCommand: '',
    policyError: null,
    stagingError: null,
    stagingSaved: false,
    busy: false,
    onToggle: noop,
    onNewCommand: noop,
    onAddCommand: noop,
    onRemoveCommand: noop,
    onResetCommands: noop,
    onStaging: noop,
    onSaveStaging: noop,
    onRemoveStaging: noop,
    ...over,
  };
  return renderToStaticMarkup(createElement(RemoteExecView, props));
}

describe('seção Execução remota', () => {
  it('mostra a política ligada, a lista padrão e o staging gravado', () => {
    const html = view();
    expect(html).toContain('Execução remota');
    expect(html).toMatch(/aria-pressed="true"[^>]*title="Bloqueio ligado/);
    for (const c of DEFAULTS) expect(html).toContain(`<code>${c}</code>`);
    expect(html).toContain('value="/srv/app/deploy.sh"');
    expect(html).toContain('value="https://staging.exemplo.com"');
    expect(html).toContain('<option value="vps" selected="">vps</option>');
    expect(html).toContain('value="https://staging.exemplo.com/health"');
    expect(html).toContain('title="Apagar o staging"');
    // Lista padrão: sem botão de restaurar.
    expect(html).not.toContain('Voltar à lista padrão');
  });

  it('botões de ícone levam o texto em title e aria-label', () => {
    const html = view();
    expect(html).toContain('title="Tirar docker da lista" aria-label="Tirar docker da lista"');
    expect(html).toContain('title="Adicionar à lista" aria-label="Adicionar à lista"');
    expect(html).toContain('title="Gravar o staging" aria-label="Gravar o staging"');
  });

  it('política desligada, lista própria e aviso do Codex', () => {
    const html = view({ policy: { enabled: false, commands: ['docker'], defaults: DEFAULTS, codexWarning: 'x' } });
    expect(html).toContain('remote-policy is-off');
    expect(html).toMatch(/aria-pressed="false"[^>]*title="Bloqueio desligado/);
    expect(html).toContain('Voltar à lista padrão (docker, docker-compose, podman, nerdctl)');
    expect(html).toContain('No Codex a regra é só instrução');
  });

  it('sem staging: formulário vazio, sem apagar, e avisa quando não há conexão SSH', () => {
    const html = view({ hasStaging: false, staging: EMPTY_STAGING, connections: [] });
    expect(html).not.toContain('title="Apagar o staging"');
    expect(html).toContain('Cadastre antes uma conexão SSH completa');
    expect(html).toContain('value="600"');
    expect(html).toContain('value="6"');
  });

  it('erros de formato só aparecem depois da primeira tentativa de gravar', () => {
    const errors = stagingErrors(EMPTY_STAGING, ['vps']);
    expect(view({ staging: EMPTY_STAGING, errors, showErrors: false })).not.toContain('role="alert"');
    const html = view({ staging: EMPTY_STAGING, errors, showErrors: true });
    expect(html).toContain('Escolha uma conexão SSH.');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('Use o caminho completo no servidor');
  });

  it('mostra o erro devolvido pela API na política e no staging', () => {
    const html = view({ policyError: 'O servidor recusou: comando repetido na lista', stagingError: 'O servidor recusou: connection: use uma conexão SSH completa' });
    expect(html).toContain('O servidor recusou: comando repetido na lista');
    expect(html).toContain('O servidor recusou: connection: use uma conexão SSH completa');
    expect(html).toContain('aria-invalid="true"');
  });

  it('checagem por comando troca o rótulo e a dica do campo', () => {
    const html = view({ staging: draftOf({ ...SAVED, health: { command: 'curl -fsS http://localhost:8080/health' } }) });
    expect(html).toContain('Comando da checagem de saúde (roda no servidor)');
    expect(html).toContain('value="curl -fsS http://localhost:8080/health"');
  });
});

describe('regras do formulário (espelham o servidor)', () => {
  it('staging completo e válido passa e vira o corpo da API', () => {
    const d = draftOf(SAVED);
    expect(stagingErrors(d, ['vps'])).toEqual({});
    expect(stagingBody(d)).toEqual(SAVED);
    expect(stagingBody({ ...d, healthKind: 'command', health: ' curl -fsS localhost ' }).health).toEqual({ command: 'curl -fsS localhost' });
  });

  it('recusa conexão ausente ou fora da lista, script relativo, ".." e "//", URL com aspas e números fora da faixa', () => {
    const d = draftOf(SAVED);
    expect(stagingErrors({ ...d, connection: '' }, ['vps']).connection).toBe('office.remoteErrConnection');
    expect(stagingErrors({ ...d, connection: 'sumiu' }, ['vps']).connection).toBe('office.remoteErrConnectionGone');
    for (const bad of ['deploy.sh', '/srv/../etc/x.sh', '/srv//x.sh', '/srv/a b.sh', '/srv/x.sh; rm -rf /']) {
      expect(stagingErrors({ ...d, deployScript: bad }, ['vps']).deployScript, bad).toBe('office.remoteErrScript');
    }
    expect(stagingErrors({ ...d, url: 'ftp://x' }, ['vps']).url).toBe('office.remoteErrUrl');
    expect(stagingErrors({ ...d, url: 'https://x/"a' }, ['vps']).url).toBe('office.remoteErrUrl');
    expect(stagingErrors({ ...d, health: 'x' }, ['vps']).health).toBe('office.remoteErrHealthUrl');
    expect(stagingErrors({ ...d, healthKind: 'command', health: 'a\nb' }, ['vps']).health).toBe('office.remoteErrHealthCommand');
    expect(stagingErrors({ ...d, timeoutSec: '29' }, ['vps']).timeoutSec).toBe('office.remoteErrTimeout');
    expect(stagingErrors({ ...d, timeoutSec: '1801' }, ['vps']).timeoutSec).toBe('office.remoteErrTimeout');
    expect(stagingErrors({ ...d, healthRetries: '0' }, ['vps']).healthRetries).toBe('office.remoteErrRetries');
    expect(stagingErrors({ ...d, healthRetries: '2.5' }, ['vps']).healthRetries).toBe('office.remoteErrRetries');
  });

  it('lista de comandos: nome simples, sem repetir (sem diferença de caixa), no máximo 20 e nunca vazia', () => {
    expect(commandAddError(['docker'], 'Podman')).toBeNull();
    expect(commandAddError(['docker'], 'docker run')).toBe('office.remoteErrCommandName');
    expect(commandAddError(['docker'], '/usr/bin/docker')).toBe('office.remoteErrCommandName');
    expect(commandAddError(['docker'], 'DOCKER')).toBe('office.remoteErrCommandDup');
    expect(commandAddError(Array.from({ length: 20 }, (_, i) => `c${i}`), 'novo')).toBe('office.remoteErrCommandMax');
    expect(commandRemoveError(['docker'])).toBe('office.remoteErrCommandEmpty');
    expect(commandRemoveError(['docker', 'podman'])).toBeNull();
  });
});
