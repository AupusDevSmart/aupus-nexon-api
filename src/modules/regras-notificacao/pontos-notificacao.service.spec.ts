import { PontosNotificacaoService } from './pontos-notificacao.service';

const montar = (marcados: string[], semCadastro: boolean) =>
  new PontosNotificacaoService(
    { $queryRaw: jest.fn(async () => (semCadastro ? [{ id: 'dj', tipo: 'DISJUNTOR' }] : [])) } as any,
    { pontosDeAlarme: jest.fn(async () => new Map([['dj', marcados.map((codigo) => ({ codigo, rotulo: codigo, evento: 'falha', disponivel: true, motivo: null }))]])) } as any,
  );

describe('PontosNotificacaoService', () => {
  const gravados = [{ equipamento_id: 'dj', pontos: ['trip_59', 'inventado'] }];
  it('equipamento que ninguém configurou mantém os pontos gravados, pelo catálogo', async () => {
    const r = await montar([], true).porEquipamento(['dj'], gravados);
    expect(r.get('dj')).toEqual([{ codigo: 'trip_59', rotulo: 'Trip por sobretensão (59)', evento: 'falha', disponivel: false, motivo: 'sem_cadastro' }]);
  });
  it('configurou os alarmes: vale só o cadastro', async () => {
    const r = await montar(['trip'], false).porEquipamento(['dj'], gravados);
    expect(r.get('dj')!.map((p) => p.codigo)).toEqual(['trip']);
  });
  it('sem nada gravado, só o cadastro', async () => {
    expect((await montar([], true).porEquipamento(['dj'], [])).get('dj')).toEqual([]);
  });
});
