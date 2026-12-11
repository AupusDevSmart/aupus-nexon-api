import { ForbiddenException } from '@nestjs/common';
import { EquipeTecnicaGuard } from './equipe-tecnica.guard';

const ctx = (user: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ user, headers: {} }) }) }) as any;

describe('EquipeTecnicaGuard (NEXON-204)', () => {
  const guard = new EquipeTecnicaGuard();
  it.each(['admin', 'super_admin', 'analista', 'gerente'])('libera %s', (role) => {
    expect(guard.canActivate(ctx({ id: 'u', role }))).toBe(true);
  });
  it.each(['proprietario', 'operador', 'cliente'])('recusa %s', (role) => {
    expect(() => guard.canActivate(ctx({ id: 'u', role }))).toThrow(ForbiddenException);
  });
  it('recusa sem usuário', () => {
    expect(() => guard.canActivate(ctx(undefined))).toThrow(ForbiddenException);
  });
});
