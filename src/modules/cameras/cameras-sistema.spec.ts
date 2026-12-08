import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CamerasAgenteService } from './cameras-agente.service';
import { apresentarSistemaAgente, normalizarSistemaAgente } from './cameras-regras';
import { HeartbeatDto } from './dto/cameras-agente.dto';

const AGORA = new Date('2026-12-08T15:00:00Z');
const agente: any = { id: 'ag1', nome: 'Pi', unidade_id: 'u1', planta_id: 'p1' };

const SISTEMA = {
  memoria: { total_mb: 8063, usada_mb: 1874.4, disponivel_mb: 6189 },
  armazenamento: { total_gb: 31.27, usado_gb: 9.84, livre_gb: 19.8 },
  hd: { total_gb: 1000.2, usado_gb: 412.06, livre_gb: 588.1 },
};

describe('NEXON-179: memória e armazenamento do aparelho', () => {
  it('saneia e arredonda (MB inteiro, GB com 1 casa)', () => {
    expect(normalizarSistemaAgente(SISTEMA, AGORA)).toEqual({
      memoria: { total_mb: 8063, usada_mb: 1874, disponivel_mb: 6189 },
      armazenamento: { total_gb: 31.3, usado_gb: 9.8, livre_gb: 19.8 },
      hd: { total_gb: 1000.2, usado_gb: 412.1, livre_gb: 588.1 },
      em: AGORA.toISOString(),
    });
  });

  it('bloco incompleto ou com lixo vira null', () => {
    const s = normalizarSistemaAgente(
      { memoria: { total_mb: 0, usada_mb: 1, disponivel_mb: 1 }, armazenamento: { total_gb: 32, usado_gb: -1, livre_gb: 3 }, hd: 'x' },
      AGORA,
    );
    expect(s).toEqual({ memoria: null, armazenamento: null, hd: null, em: AGORA.toISOString() });
    expect(normalizarSistemaAgente({ memoria: { total_mb: 100, usada_mb: 500, disponivel_mb: Infinity } }).memoria).toBeNull();
    expect(normalizarSistemaAgente({ memoria: { total_mb: 100, usada_mb: 500, disponivel_mb: 10 } }).memoria).toEqual({
      total_mb: 100,
      usada_mb: 100,
      disponivel_mb: 10,
    });
  });

  it('apresentação: nada gravado ou tudo vazio = null', () => {
    expect(apresentarSistemaAgente(null)).toBeNull();
    expect(apresentarSistemaAgente({ memoria: null, armazenamento: null, hd: null, em: null })).toBeNull();
    expect(apresentarSistemaAgente(normalizarSistemaAgente(SISTEMA, AGORA))?.memoria?.total_mb).toBe(8063);
  });

  it('heartbeat grava `sistema` no aparelho e ausente não mexe', async () => {
    const prisma: any = {
      cameras_agentes: { update: jest.fn().mockResolvedValue({}) },
      cameras: { findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
    };
    const svc = new CamerasAgenteService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const dto = plainToInstance(HeartbeatDto, { versao: '0.4.5', cameras: [], sistema: SISTEMA });
    expect(await validate(dto, { whitelist: true, forbidNonWhitelisted: true })).toEqual([]);
    await svc.heartbeat(agente, dto, AGORA);
    expect(prisma.cameras_agentes.update.mock.calls[0][0].data.sistema).toEqual(normalizarSistemaAgente(SISTEMA, AGORA));

    await svc.heartbeat(agente, plainToInstance(HeartbeatDto, { cameras: [] }), AGORA);
    expect(prisma.cameras_agentes.update.mock.calls[1][0].data).not.toHaveProperty('sistema');
  });

  it('DTO recusa `sistema` que não é objeto', async () => {
    const erros = await validate(plainToInstance(HeartbeatDto, { cameras: [], sistema: 'x' }));
    expect(erros.map((e) => e.property)).toEqual(['sistema']);
  });

  it('lista de aparelhos devolve `sistema`', () => {
    const svc = new CamerasAgenteService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const a: any = { id: 'ag1', ultimo_contato_em: AGORA, sistema: normalizarSistemaAgente(SISTEMA, AGORA) };
    expect(svc.apresentar(a, 2, AGORA).sistema?.armazenamento).toEqual({ total_gb: 31.3, usado_gb: 9.8, livre_gb: 19.8 });
    expect(svc.apresentar({ ...a, sistema: null }, 2, AGORA).sistema).toBeNull();
  });
});
