// Sites que o navegador do Claudio’s Club pode abrir para um funcionário que roda no Codex (campo `browserSites` da ficha).
// Aqui só a forma da lista: o que é uma entrada válida e quando um servidor cai dentro dela. Quem aplica a lista é o filtro de saída do
// navegador (server/navegadorSites.ts); a tela da ficha usa este mesmo arquivo para validar. Sem dependências.
//
// Uma entrada é um domínio EXATO (`exemplo.com`: só ele, não `www.exemplo.com`) ou um domínio com subdomínios, escrito com `*.` explícito
// (`*.exemplo.com`: todos os subdomínios, de qualquer nível, mas não o `exemplo.com` em si; para os dois, liste os dois).

export const MAX_BROWSER_SITES = 30;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A última parte tem que ser letra (ou punycode): nenhum número, hexa ou IP passa por aqui (`127.1`, `0x7f.1`, `1.2.3.4`). */
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
/** Terminações que não são da internet pública: nunca valem como site. */
const NOT_PUBLIC = new Set(['localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'corp', 'private', 'arpa', 'test', 'invalid', 'example']);
/** `com.br`, `co.uk`, `org.au`…: um `*.` sobre o sufixo inteiro liberaria todos os sites do país. */
const GENERIC_SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'mil', 'blog', 'me', 'ltd', 'plc', 'sch', 'nom']);
/**
 * Plataformas onde cada cliente tem o seu subdomínio: um `*.` sobre elas liberaria o site de qualquer um. Só o domínio exato vale (ou o subdomínio do
 * cliente). É uma lista curta e NÃO é exaustiva (não há lista pública de sufixos embutida): `*.` só em domínio do próprio dono.
 */
const MULTI_TENANT = new Set([
  'github.io',
  'githubusercontent.com',
  'gitlab.io',
  'blogspot.com',
  'wordpress.com',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
  'herokuapp.com',
  'appspot.com',
  'azurewebsites.net',
  'cloudfront.net',
  'amazonaws.com',
  'onrender.com',
  'fly.dev',
  'repl.co',
  'glitch.me',
  's3.amazonaws.com',
  'blob.core.windows.net',
  'web.core.windows.net',
  'azurestaticapps.net',
  'storage.googleapis.com',
  'googleusercontent.com',
  'run.app',
  'cloudfunctions.net',
  'r2.dev',
  'ngrok-free.app',
  'ngrok.io',
  'trycloudflare.com',
  'railway.app',
  'ondigitalocean.app',
  'deno.dev',
  'streamlit.app',
  'surge.sh',
  'myshopify.com',
  'wixsite.com',
  'weebly.com',
  'notion.site',
  'codepen.io',
]);

export type BrowserSiteResult = { ok: true; site: string } | { ok: false; error: string };

/**
 * Confere uma entrada da lista e devolve a forma normalizada (minúsculas, sem ponto final): `exemplo.com` ou `*.exemplo.com`. Recusa
 * esquema, porta, caminho, usuário, curinga solto (`*`, `*.com`, `a.*.com`), IP (v4 em qualquer forma, ou v6), `localhost`, nomes que não são
 * da internet pública e `*.` sobre sufixo de país ou plataforma com um subdomínio por cliente.
 */
export function normalizeBrowserSite(raw: string): BrowserSiteResult {
  const bad = (error: string): BrowserSiteResult => ({ ok: false, error });
  let s = String(raw ?? '').trim().toLowerCase();
  if (!s) return bad('site vazio');
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s) || /^(?:file|data|chrome|about|javascript|mailto|blob):/.test(s)) return bad(`"${raw}": só o domínio, sem esquema (tire o https://)`);
  if (/[/?#@\s:\\]/.test(s)) return bad(`"${raw}": só o domínio, sem caminho, porta nem usuário`);
  const wildcard = s.startsWith('*.');
  if (wildcard) s = s.slice(2);
  if (s.includes('*')) return bad(`"${raw}": o curinga só vale no começo e com um domínio inteiro (*.exemplo.com)`);
  if (s.endsWith('.')) s = s.slice(0, -1);
  if (!/^[\x21-\x7e]+$/.test(s)) return bad(`"${raw}": use só letras sem acento (domínio com acento vai na forma xn--)`);
  if (s.length > 253) return bad(`"${raw}": domínio grande demais`);
  const labels = s.split('.');
  if (labels.length < 2) return bad(`"${raw}": informe um domínio completo, como exemplo.com`);
  if (!labels.every((l) => LABEL.test(l))) return bad(`"${raw}": não é um domínio válido`);
  const tld = labels[labels.length - 1]!;
  if (!TLD.test(tld)) return bad(`"${raw}": não é um domínio (IP e endereço numérico não valem)`);
  if (NOT_PUBLIC.has(tld) || s === 'localhost') return bad(`"${raw}": não é um site da internet pública`);
  if (wildcard) {
    if (labels.length === 2 && tld.length === 2 && GENERIC_SECOND_LEVEL.has(labels[0]!)) return bad(`"${raw}": isso liberaria todos os sites de um país; informe o domínio do site (exemplo.com.br)`);
    if (MULTI_TENANT.has(s)) return bad(`"${raw}": ${s} hospeda o site de muita gente; libere só o endereço exato do site (ex.: meusite.${s})`);
  }
  return { ok: true, site: wildcard ? `*.${s}` : s };
}

/** A lista inteira: normalizada e sem repetidos, ou o erro da primeira entrada ruim. */
export function normalizeBrowserSites(list: readonly string[]): { ok: true; sites: string[] } | { ok: false; error: string } {
  if (list.length > MAX_BROWSER_SITES) return { ok: false, error: `no máximo ${MAX_BROWSER_SITES} sites` };
  const sites: string[] = [];
  for (const raw of list) {
    const r = normalizeBrowserSite(raw);
    if (!r.ok) return r;
    if (!sites.includes(r.site)) sites.push(r.site);
  }
  return { ok: true, sites };
}

/** O nome do servidor está dentro da entrada? `exemplo.com` vale só para ele; `*.exemplo.com`, só para os subdomínios (nunca `outroexemplo.com`). */
export function siteCovers(site: string, host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  // Só nome de servidor de verdade: `evil.com/.exemplo.com` ou `x@exemplo.com` terminam como o domínio mas não são dele.
  if (!/^[a-z0-9._-]+$/.test(h)) return false;
  return site.startsWith('*.') ? h.endsWith(site.slice(1)) : h === site;
}

/** O servidor está dentro de alguma das entradas? */
export function hostInSites(sites: readonly string[], host: string): boolean {
  return sites.some((s) => siteCovers(s, host));
}

/**
 * `a` cabe dentro de `b` (tudo o que `a` libera, `b` também)? O domínio exato cabe em ele mesmo e em `*.` de um domínio acima; `*.x` cabe só em `*.x`
 * ou em `*.` de um domínio acima de `x`. Domínio exato nunca cobre um `*.`, e `*.x` nunca cobre o próprio `x`.
 */
export function siteWithin(a: string, b: string): boolean {
  if (a === b) return true;
  if (!b.startsWith('*.')) return false;
  return (a.startsWith('*.') ? a.slice(2) : a).endsWith(b.slice(1));
}

/** As entradas de `list` que cabem dentro de `allowed`: quem contrata só repassa o que o próprio gestor pode abrir. */
export function sitesWithin(list: readonly string[], allowed: readonly string[]): string[] {
  return list.filter((s) => allowed.some((b) => siteWithin(s, b)));
}
