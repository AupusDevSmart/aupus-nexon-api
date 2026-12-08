import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CamerasAgenteService } from './cameras-agente.service';
import { ApagarInstalacaoDto } from './dto/cameras.dto';

const AGENTE = { id: 'ag1', nome: 'Pi Usina X', unidade_id: 'u1', planta_id: 'p1', host: 'nexon-cam', versao: '0.4.5', ultimo_contato_em: null };
const admin: any = { id: 'us1', role: 'admin' };

function montar(agente: any = AGENTE) {
  const prisma: any = {
    cameras_agentes: { findFirst: jest.fn().mockResolvedValue(agente), update: jest.fn().mockReturnValue('agente') },
    cameras: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'c1', nome: 'Portão', ip: '192.168.0.10', mac: 'aa:bb', canal: 1, unidade_id: 'u1' },
        { id: 'c2', nome: 'Pátio', ip: '192.168.0.11', mac: null, canal: 1, unidade_id: 'u1' },
      ]),
      updateMany: jest.fn().mockReturnValue('cameras'),
    },
    cameras_eventos: {
      findMany: jest.fn().mockResolvedValue([{ id: 'e1', snapshot_path: 'eventos/e1.jpg', clipe_path: 'eventos/e1.mp4' }]),
      deleteMany: jest.fn().mockReturnValue('eventos'),
    },
    cameras_comandos: { findMany: jest.fn().mockResolvedValue([{ id: 'k1' }]), deleteMany: jest.fn().mockReturnValue('comandos') },
    cameras_descobertas: { deleteMany: jest.fn().mockReturnValue('descobertas') },
    $transaction: jest.fn().mockResolvedValue([{ count: 1 }, { count: 1 }, { count: 3 }, { count: 2 }, {}]),
  };
  const scope: any = { assertEntityInScope: jest.fn().mockResolvedValue(undefined) };
  const storage: any = {
    remover: jest.fn().mockResolvedValue(undefined),
    caminhoMiniatura: (id: string) => `miniaturas/${id}.jpg`,
    caminhoTrecho: (id: string) => `trechos/${id}.mp4`,
  };
  const auditoria: any = {
    contextoUnidade: jest.fn().mockResolvedValue({ unidade: { id: 'u1', nome: 'Usina X' }, planta: { id: 'p1', nome: 'Planta' } }),
    registrar: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new CamerasAgenteService(prisma, scope, {} as any, storage, {} as any, auditoria, {} as any);
  return { svc, prisma, storage, auditoria, scope };
}

describe('NEXON-179: apagar a instalação de câmeras do aparelho', () => {
  it('apaga aparelho, câmeras, eventos, comandos, descobertas e arquivos, e audita', async () => {
    const { svc, prisma, storage, auditoria } = montar();
    const r = await svc.apagarInstalacao('ag1', { confirmar_nome: '  pi usina x ' }, admin);
    expect(r).toEqual({ id: 'ag1', apagado: true, cameras: 2, eventos: 1, comandos: 1, descobertas: 3, arquivos: 5 });
    expect(prisma.cameras_eventos.deleteMany).toHaveBeenCalledWith({ where: { camera_id: { in: ['c1', 'c2'] } } });
    expect(prisma.cameras_comandos.deleteMany).toHaveBeenCalledWith({ where: { agente_id: 'ag1' } });
    expect(prisma.cameras_descobertas.deleteMany).toHaveBeenCalledWith({ where: { agente_id: 'ag1' } });
    expect(prisma.cameras.updateMany.mock.calls[0][0].data).toMatchObject({ ativa: false, publicando: false });
    expect(prisma.cameras_agentes.update.mock.calls[0][0].data).toMatchObject({ ativo: false });
    expect(storage.remover.mock.calls.map((c: any[]) => c[0]).sort()).toEqual(
      ['eventos/e1.jpg', 'eventos/e1.mp4', 'miniaturas/c1.jpg', 'miniaturas/c2.jpg', 'trechos/k1.mp4'].sort(),
    );
    const [acao, reg] = auditoria.registrar.mock.calls[0];
    expect(acao).toBe('camera_instalacao_apagada');
    expect(reg.mensagem).toContain('Pi Usina X');
    expect(reg.mensagem).toContain('Usina X');
    expect(reg.objetoId).toBe('ag1');
    expect(reg.extra.cameras.map((c: any) => c.nome)).toEqual(['Portão', 'Pátio']);
    expect(reg.extra.apagados).toEqual({ cameras: 2, eventos: 1, comandos: 1, descobertas: 3, arquivos: 5 });
  });

  it('nome digitado errado não apaga nada', async () => {
    const { svc, prisma, auditoria } = montar();
    await expect(svc.apagarInstalacao('ag1', { confirmar_nome: 'outro' }, admin)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(auditoria.registrar).not.toHaveBeenCalled();
  });

  it('só o administrador', async () => {
    const { svc, prisma } = montar();
    for (const role of ['analista', 'gerente', 'operador']) {
      await expect(svc.apagarInstalacao('ag1', { confirmar_nome: 'Pi Usina X' }, { id: 'x', role } as any)).rejects.toBeInstanceOf(ForbiddenException);
    }
    await expect(svc.apagarInstalacao('ag1', { confirmar_nome: 'Pi Usina X' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('aparelho inexistente ou já apagado', async () => {
    const { svc } = montar(null);
    await expect(svc.apagarInstalacao('ag1', { confirmar_nome: 'x' }, admin)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('arquivo que não apaga não derruba a operação', async () => {
    const { svc, storage, auditoria } = montar();
    storage.remover.mockRejectedValueOnce(new Error('EACCES'));
    const r = await svc.apagarInstalacao('ag1', { confirmar_nome: 'Pi Usina X' }, admin);
    expect(r.arquivos).toBe(4);
    expect(auditoria.registrar).toHaveBeenCalled();
  });

  it('DTO exige o nome', async () => {
    expect((await validate(plainToInstance(ApagarInstalacaoDto, {}))).map((e) => e.property)).toEqual(['confirmar_nome']);
    expect(await validate(plainToInstance(ApagarInstalacaoDto, { confirmar_nome: 'Pi' }))).toEqual([]);
  });
});
