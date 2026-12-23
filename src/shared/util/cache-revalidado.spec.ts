import { CacheRevalidado } from './cache-revalidado';

describe('CacheRevalidado', () => {
  let agora = 0;
  beforeEach(() => { agora = 1_000_000; jest.spyOn(Date, 'now').mockImplementation(() => agora); });
  afterEach(() => jest.restoreAllMocks());
  const tique = () => new Promise((r) => setImmediate(r));

  it('pedidos simultâneos dividem um cálculo só', async () => {
    const c = new CacheRevalidado<number>(10, 100);
    const f = jest.fn(async () => { await tique(); return 7; });
    expect(await Promise.all([c.obter('a', f), c.obter('a', f), c.obter('a', f)])).toEqual([7, 7, 7]);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('chaves diferentes nunca compartilham valor', async () => {
    const c = new CacheRevalidado<string>(10, 100);
    expect(await Promise.all([c.obter('a', async () => 'A'), c.obter('b', async () => 'B')])).toEqual(['A', 'B']);
  });

  it('entre fresco e velho responde o guardado e atualiza por trás; depois de velho espera', async () => {
    const c = new CacheRevalidado<number>(10, 100);
    let n = 0;
    const f = async () => ++n;
    expect(await c.obter('a', f)).toBe(1);
    agora += 50;
    expect(await c.obter('a', f)).toBe(1);
    await tique();
    expect(await c.obter('a', f)).toBe(2);
    agora += 100;
    expect(await c.obter('a', f)).toBe(3);
  });

  it('falha por trás mantém o guardado; sem nada guardado, o erro chega e o próximo pedido tenta de novo', async () => {
    const falhou = jest.fn();
    const c = new CacheRevalidado<number>(10, 100, falhou);
    const erro = async () => { throw new Error('banco'); };
    await expect(c.obter('a', erro)).rejects.toThrow('banco');
    expect(await c.obter('a', async () => 1)).toBe(1);
    agora += 50;
    expect(await c.obter('a', erro)).toBe(1);
    await tique();
    expect(falhou).toHaveBeenCalledTimes(1);
    expect(await c.obter('a', erro)).toBe(1);
    await tique();
  });
});
