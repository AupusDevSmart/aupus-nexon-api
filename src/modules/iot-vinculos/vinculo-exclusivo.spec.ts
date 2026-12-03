import { VinculosMirrorService } from './vinculos-mirror.service';

describe('vínculo exclusivo: um ponto, uma BO/BI', () => {
  const montar = (devolve: Array<{ ton_id: string }>) => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue(devolve) } as any;
    const svc = new VinculosMirrorService(prisma);
    const resync = jest.spyOn(svc, 'resyncTonCanais').mockResolvedValue(undefined);
    const reles = jest.spyOn(svc, 'soltarPontoDosReles').mockResolvedValue(undefined);
    return { prisma, svc, resync, reles };
  };

  it('solta o ponto das outras TONs e refaz o espelho delas', async () => {
    const { prisma, svc, resync, reles } = montar([{ ton_id: 'TONV2 ' }, { ton_id: 'TONV2' }]);
    expect(await svc.liberarPontoDeOutrosCanais('ton_bo', ' P1 ', 'BO_NOVA')).toEqual(['TONV2']);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = (prisma.$queryRaw.mock.calls[0][0] as string[]).join('?');
    expect(sql).toContain('UPDATE ton_bo SET equipamento_ponto_id = NULL');
    expect(prisma.$queryRaw.mock.calls[0].slice(1)).toEqual(['P1', 'BO_NOVA']);
    expect(resync).toHaveBeenCalledWith('TONV2', 'ton_bo');
    expect(reles).toHaveBeenCalledWith('bo', 'P1');   // e sai do relé também
  });

  it('BI usa a tabela ton_bi', async () => {
    const { prisma, svc } = montar([]);
    await svc.liberarPontoDeOutrosCanais('ton_bi', 'P2', 'BI1');
    expect((prisma.$queryRaw.mock.calls[0][0] as string[]).join('?')).toContain('UPDATE ton_bi');
  });

  it('sem ponto não faz nada', async () => {
    const { prisma, svc, resync } = montar([]);
    expect(await svc.liberarPontoDeOutrosCanais('ton_bo', null, 'X')).toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(resync).not.toHaveBeenCalled();
  });

  it('ponto ligado a TON sai do io_config do relé nas DUAS cópias (espelho e JSON do diagrama)', async () => {
    const diag = { components: [{ id: 'c6', type: 'rele_protecao', props: { io_config: { bo: { abrir: { ponto_id: 'P1' }, fechar: { ponto_id: 'P2' } } } } }] };
    const exec: any[] = [];
    const tx = {
      $executeRaw: jest.fn(async (...a: any[]) => { exec.push(a); return 1; }),
      $queryRaw: jest.fn(async () => [{ diagrama: diag }]),
    };
    const prisma = {
      $executeRaw: jest.fn(async () => 1),
      $queryRaw: jest.fn(async () => [{ id: 'C1', projeto_id: 'PRJ', cid: 'c6', io: diag.components[0].props.io_config }]),
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    } as any;
    const svc = new VinculosMirrorService(prisma);
    await svc.soltarPontoDosReles('bo', 'P1');
    expect((prisma.$executeRaw.mock.calls[0][0] as string[]).join('?')).toContain('DELETE FROM iot_vinculos');
    const espelho = JSON.parse(exec[0][1]);
    expect(espelho.bo).toEqual({ fechar: { ponto_id: 'P2' } });
    const salvo = JSON.parse(exec[1][1]);
    expect(salvo.components[0].props.io_config.bo).toEqual({ fechar: { ponto_id: 'P2' } });
  });

  it('ponto ligado a um relé sai das BOs de TON', async () => {
    const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ ton_id: 'T4 ' }]) } as any;
    const svc = new VinculosMirrorService(prisma);
    const resync = jest.spyOn(svc, 'resyncTonCanais').mockResolvedValue(undefined);
    expect(await svc.soltarPontoDasTons('ton_bo', 'P1')).toEqual(['T4']);
    expect((prisma.$queryRaw.mock.calls[0][0] as string[]).join('?')).toContain('UPDATE ton_bo SET equipamento_ponto_id = NULL');
    expect(resync).toHaveBeenCalledWith('T4', 'ton_bo');
  });
});
