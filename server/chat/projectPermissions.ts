/** Limite de negações automáticas por card antes de interromper o trabalho. */
export const PERMISSION_TIMEOUT_LIMIT = 3;

/** Acrescenta regras à allowlist nativa. Deny, ask e hooks continuam com precedência no Claude. */
export function withProjectAllows(args: string[], allow: readonly string[]): string[] {
  if (!allow.length) return args;
  const index = args.indexOf('--allowedTools');
  if (index === -1) return [...args, '--allowedTools', allow.join(',')];
  const next = [...args];
  next[index + 1] = [args[index + 1], ...allow].join(',');
  return next;
}
