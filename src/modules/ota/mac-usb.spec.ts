import { BadRequestException, ConflictException } from '@nestjs/common';
import { OtaService } from './ota.service';

function montar(eq: any, outro: any = null) {
  const update = jest.fn().mockResolvedValue({});
  const findFirst = jest.fn().mockImplementation(({ where }: any) =>
    Promise.resolve(where.mac_address ? outro : eq));
  const prisma: any = { equipamentos: { findFirst, update } };
  const svc = new OtaService(prisma, {} as any, {} as any, {} as any, {} as any);
  return { svc, update };
}

describe('OtaService.registrarMacUsb (MAC lido pela USB após gravar)', () => {
  const ton = { id: 'T1', nome: 'TON3', mac_address: null, tipo_equipamento: 'TON3' };

  it('anota o MAC (normalizado) numa TON sem MAC', async () => {
    const { svc, update } = montar(ton);
    const r = await svc.registrarMacUsb('T1', '28:37:2f:9d:82:b8');
    expect(update).toHaveBeenCalledWith({ where: { id: 'T1' }, data: { mac_address: '28:37:2F:9D:82:B8' } });
    expect(r).toEqual({ mac_address: '28:37:2F:9D:82:B8', anterior: null, alterado: true });
  });

  it('mesmo MAC → nada muda', async () => {
    const { svc, update } = montar({ ...ton, mac_address: '28:37:2F:9D:82:B8' });
    const r = await svc.registrarMacUsb('T1', '28:37:2F:9D:82:B8');
    expect(update).not.toHaveBeenCalled();
    expect(r.alterado).toBe(false);
  });

  it('placa trocada → substitui e devolve o anterior', async () => {
    const { svc } = montar({ ...ton, mac_address: 'AA:AA:AA:AA:AA:AA' });
    const r = await svc.registrarMacUsb('T1', '28:37:2F:9D:82:B8');
    expect(r).toEqual({ mac_address: '28:37:2F:9D:82:B8', anterior: 'AA:AA:AA:AA:AA:AA', alterado: true });
  });

  it('MAC de OUTRA TON → 409, não toma', async () => {
    const { svc, update } = montar(ton, { id: 'T2', nome: 'TON Lab', deleted_at: null });
    await expect(svc.registrarMacUsb('T1', '28:37:2F:9D:82:B8')).rejects.toBeInstanceOf(ConflictException);
    expect(update).not.toHaveBeenCalled();
  });

  it('recusa MAC zerado e equipamento que não é TON', async () => {
    await expect(montar(ton).svc.registrarMacUsb('T1', '00:00:00:00:00:00')).rejects.toBeInstanceOf(BadRequestException);
    await expect(montar({ ...ton, tipo_equipamento: 'INVERSOR' }).svc.registrarMacUsb('T1', '28:37:2F:9D:82:B8'))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});
