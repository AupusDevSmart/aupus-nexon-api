import { CoaService } from './coa.service';

describe('CoaService: cache do dashboard por escopo', () => {
  const montar = () => {
    const scope = { getScope: async () => ['p1'], acessoPorEquipamento: async () => null };
    const s = new CoaService({} as any, {} as any, scope as any, {} as any);
    const calc = jest.spyOn(s as any, 'fetchDashboardData').mockImplementation(async (c) => ({ cliente: c ?? null }));
    return { s, calc };
  };
  const user = { id: 'u1', role: 'proprietario' };

  it('clienteId da URL nunca ocupa o lugar da visão sem filtro', async () => {
    const { s } = montar();
    for (const c of ['todos', 'null', '["p1"]']) expect(await s.getDashboardData(c, user)).toEqual({ cliente: c });
    expect(await s.getDashboardData(undefined, user)).toEqual({ cliente: null });
  });

  it('três pedidos juntos calculam uma vez', async () => {
    const { s, calc } = montar();
    await Promise.all([1, 2, 3].map(() => s.getDashboardData(undefined, user)));
    expect(calc).toHaveBeenCalledTimes(1);
  });
});
