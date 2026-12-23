import { NotFoundException } from '@nestjs/common';
import { CamerasAgenteService } from './cameras-agente.service';

/* eslint-disable @typescript-eslint/no-explicit-any */
const agente: any = { id: 'ag1', nome: 'nexon-cam', unidade_id: 'u1', planta_id: 'p1' };

function montar(camera: any) {
  const prisma: any = { cameras: { findFirst: jest.fn().mockResolvedValue(camera) } };
  const auditoria: any = {
    contextoUnidade: jest.fn().mockResolvedValue({ unidade: { id: 'u1', nome: 'UFV Aupus II' }, planta: { id: 'p1', nome: 'Aupus' } }),
    registrar: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new CamerasAgenteService(prisma, {} as any, {} as any, {} as any, {} as any, auditoria, {} as any);
  return { svc, prisma, auditoria };
}

describe('relógio da câmera acertado pelo aparelho (NEXON-255)', () => {
  const dto = { camera_id: 'c1', de: '2000-01-01T20:02:19', para: '2026-12-23T14:50:00', ntp: { Enable: ['false', 'true'], Lixo: 'x' } };

  it('registra antes → depois na auditoria, sem campo desconhecido', async () => {
    const m = montar({ id: 'c1', nome: 'Câmera 1', ip: '10.0.0.106', mac: 'cc:81', unidade_id: 'u1' });
    await m.svc.relogioAcertado(agente, dto);
    const [acao, reg] = m.auditoria.registrar.mock.calls[0];
    expect(acao).toBe('camera_relogio');
    expect(reg.mensagem).toContain('"Câmera 1" acertadas: 01/01/2000 20:02:19 → 23/12/2026 14:50:00 — UFV Aupus II (Aupus)');
    expect(reg.extra).toMatchObject({ automatico: true, ntp: { Enable: ['false', 'true'] } });
    expect(reg.extra.ntp).not.toHaveProperty('Lixo');
  });

  it('câmera de outro aparelho não registra nada', async () => {
    const m = montar(null);
    await expect(m.svc.relogioAcertado(agente, dto)).rejects.toThrow(NotFoundException);
    expect(m.prisma.cameras.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'c1', agente_id: 'ag1' });
    expect(m.auditoria.registrar).not.toHaveBeenCalled();
  });
});
