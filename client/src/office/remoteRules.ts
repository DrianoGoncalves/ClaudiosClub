// Regras de formulário da seção "Execução remota". Espelham as do servidor (server/stagingPolicy.ts e scripts/hooks/local-exec-lib.mjs) só para ajudar
// quem digita: a regra que vale é a do servidor, e o erro dele aparece na tela quando passa daqui.

import type { MsgKey } from '../i18n';

export const COMMANDS_MAX = 20;
const COMMAND_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/i;
const SCRIPT = /^\/[\w.@+/-]{1,300}$/;
const URL_OK = /^https?:\/\/[^\s'"`\\$;&|<>(){}]{1,280}$/i;
const CTRL = /[\u0000-\u001f\u007f]/;

/** O staging como o servidor devolve em `POST /api/projects/:id/staging/list` (e aceita em `POST …/staging`). */
export interface StagingView {
  connection: string;
  deployScript: string;
  url: string;
  health: { url: string } | { command: string };
  timeoutSec: number;
  healthRetries: number;
}

/** O que a tela digita: tudo texto, até os números. */
export interface StagingDraft {
  connection: string;
  deployScript: string;
  url: string;
  healthKind: 'url' | 'command';
  health: string;
  timeoutSec: string;
  healthRetries: string;
}

export type StagingField = 'connection' | 'deployScript' | 'url' | 'health' | 'timeoutSec' | 'healthRetries';
/** Cada campo com problema leva a chave do texto (i18n) do que corrigir. */
export type StagingErrors = Partial<Record<StagingField, MsgKey>>;

export const EMPTY_STAGING: StagingDraft = {
  connection: '',
  deployScript: '',
  url: '',
  healthKind: 'url',
  health: '',
  timeoutSec: '600',
  healthRetries: '6',
};

export function draftOf(s: StagingView | null): StagingDraft {
  if (!s) return EMPTY_STAGING;
  return {
    connection: s.connection,
    deployScript: s.deployScript,
    url: s.url,
    healthKind: 'command' in s.health ? 'command' : 'url',
    health: 'command' in s.health ? s.health.command : s.health.url,
    timeoutSec: String(s.timeoutSec),
    healthRetries: String(s.healthRetries),
  };
}

const intIn = (text: string, min: number, max: number) => /^\d+$/.test(text.trim()) && Number(text) >= min && Number(text) <= max;

/** Os campos com problema; vazio = pode mandar. `connections` são os nomes das conexões SSH completas do projeto. */
export function stagingErrors(d: StagingDraft, connections: readonly string[]): StagingErrors {
  const errors: StagingErrors = {};
  if (!d.connection) errors.connection = 'office.remoteErrConnection';
  else if (!connections.includes(d.connection)) errors.connection = 'office.remoteErrConnectionGone';
  const script = d.deployScript.trim();
  if (!SCRIPT.test(script) || script.includes('..') || script.includes('//')) errors.deployScript = 'office.remoteErrScript';
  if (!URL_OK.test(d.url.trim())) errors.url = 'office.remoteErrUrl';
  const health = d.health.trim();
  if (d.healthKind === 'url') {
    if (!URL_OK.test(health)) errors.health = 'office.remoteErrHealthUrl';
  } else if (!health || health.length > 500 || CTRL.test(health)) errors.health = 'office.remoteErrHealthCommand';
  if (!intIn(d.timeoutSec, 30, 1800)) errors.timeoutSec = 'office.remoteErrTimeout';
  if (!intIn(d.healthRetries, 1, 20)) errors.healthRetries = 'office.remoteErrRetries';
  return errors;
}

/** O corpo de `POST /api/projects/:id/staging` (só chamar sem erros). */
export function stagingBody(d: StagingDraft): StagingView {
  const health = d.health.trim();
  return {
    connection: d.connection,
    deployScript: d.deployScript.trim(),
    url: d.url.trim(),
    health: d.healthKind === 'url' ? { url: health } : { command: health },
    timeoutSec: Number(d.timeoutSec),
    healthRetries: Number(d.healthRetries),
  };
}

/** A chave do texto do problema ao incluir `name` na lista, ou null. Nomes valem sem diferença de caixa (o servidor grava em minúsculas). */
export function commandAddError(list: readonly string[], name: string): MsgKey | null {
  const n = name.trim();
  if (!COMMAND_NAME.test(n)) return 'office.remoteErrCommandName';
  if (list.some((c) => c.toLowerCase() === n.toLowerCase())) return 'office.remoteErrCommandDup';
  if (list.length >= COMMANDS_MAX) return 'office.remoteErrCommandMax';
  return null;
}

/** A chave do texto do problema ao tirar `name` da lista (a lista não pode ficar vazia: para liberar, desligue a política), ou null. */
export function commandRemoveError(list: readonly string[]): MsgKey | null {
  return list.length <= 1 ? 'office.remoteErrCommandEmpty' : null;
}
