import { describe, expect, it } from 'vitest';
import { route } from '../scripts/preview/mockApi';

describe('API simulada da prévia (npm run preview:ui)', () => {
  it('serve cargos e quadro fictícios', () => {
    const roles = route('GET', '/api/roles');
    expect(roles.status).toBe(200);
    expect((roles.body as unknown[]).length).toBeGreaterThan(5);
    expect(route('GET', '/api/board').status).toBe(200);
  });
  it('recusa qualquer escrita e rota sem dado', () => {
    expect(route('POST', '/api/roles').status).toBe(403);
    expect(route('GET', '/api/nao-existe').status).toBe(404);
  });
  it('PREVIEW_UPDATE=1: Atualizar com arquivos mudados volta 409 com a lista', () => {
    process.env.PREVIEW_UPDATE = '1';
    try {
      const r = route('POST', '/api/update');
      expect(r.status).toBe(409);
      expect((r.body as { code: string }).code).toBe('local-changes');
      expect((route('GET', '/api/update').body as { dirty: boolean }).dirty).toBe(true);
    } finally {
      delete process.env.PREVIEW_UPDATE;
    }
    expect(route('POST', '/api/update').status).toBe(403);
  });
});
