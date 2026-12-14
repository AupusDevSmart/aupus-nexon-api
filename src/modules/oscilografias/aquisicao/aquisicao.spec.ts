import { HttpException } from '@nestjs/common';
import { OscilografiaAquisicaoService } from './aquisicao.service';
import { DetectorTrip } from './gatilho';

const RELE = { releId: 'RELE1', djId: 'DJ1', nome: 'Relé', dev: 'RELE1', addr: 1, catalogId: 'pextron-urp6000', tonId: 'TON1', tonNome: 'TON1', cfg: {} };
const espera = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function montar(maisNova: jest.Mock) {
  const queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    if (sql.includes('UPDATE rele_oscilografias')) return [{ status: 'pendente', vista_em: null, analisada_em: null }];
    return [];
  });
  const prisma = { $queryRaw: queryRaw } as any;
  const mqtt = { isConnected: () => true, setReleTelemetriaHook: jest.fn() } as any;
  const rele = { resolver: jest.fn(async () => RELE), baixarMaisNova: maisNova } as any;
  const s = new OscilografiaAquisicaoService(prisma, mqtt, rele);
  s.esperaTripMs = 0;
  s.relistaMs = 0;
  return { s, queryRaw, rele };
}

describe('OscilografiaAquisicaoService', () => {
  it('dois pedidos juntos viram uma lista só; o segundo pedido em 60 s leva 429', async () => {
    const maisNova = jest.fn(async () => {
      await espera(5);
      return { rowId: 'OSC1', status: 'baixando', criada: true, tsInicio: null };
    });
    const { s } = montar(maisNova);
    const [a, b] = await Promise.all([s.solicitar('DJ1', 'manual'), s.solicitar('DJ1', 'manual')]);
    expect(a).toEqual({ id: 'OSC1', status: 'baixando' });
    expect(b).toEqual(a);
    expect(maisNova).toHaveBeenCalledTimes(1);
    await expect(s.solicitar('DJ1', 'manual')).rejects.toBeInstanceOf(HttpException);
    await expect(s.solicitar('DJ1', 'manual')).rejects.toMatchObject({ status: 429 });
  });

  it('relé ocupado: devolve a que está baixando sem marcar a linha', async () => {
    const maisNova = jest.fn(async () => ({ rowId: 'OSC9', status: 'baixando', criada: false, tsInicio: null, ocupado: true }));
    const { s, queryRaw } = montar(maisNova);
    expect(await s.solicitar('DJ1', 'manual')).toEqual({ id: 'OSC9', status: 'baixando' });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('bandeirola 0→1 pede a mais nova com origem e proteção; 1ª leitura é só referência', async () => {
    const maisNova = jest.fn(async () => ({ rowId: 'OSC2', status: 'baixando', criada: true, tsInicio: null }));
    const { s, queryRaw } = montar(maisNova);
    s.observarTelemetria('RELE1', { f59a: 0, f86: 0 });
    s.observarTelemetria('RELE1', { f59a: 1, f86: 1 });
    await espera(20);
    expect(maisNova).toHaveBeenCalledTimes(1);
    expect((maisNova.mock.calls[0] as unknown[])[1]).toMatchObject({ silencioso: true });
    const upd = queryRaw.mock.calls.find((c) => (c[0] as TemplateStringsArray).join('?').includes('UPDATE rele_oscilografias'))!;
    expect(upd).toBeTruthy();
    expect(upd).toEqual(expect.arrayContaining(['bandeirola', '59', 'A']));
    // debounce de 2 min por relé
    s.observarTelemetria('RELE1', { f59a: 0 });
    s.observarTelemetria('RELE1', { f59a: 1 });
    await espera(20);
    expect(maisNova).toHaveBeenCalledTimes(1);
  });

  it('trip sem gravação nova no relé: lista de novo uma vez e não marca a antiga', async () => {
    const maisNova = jest.fn(async () => ({ rowId: 'VELHA', status: 'completa', criada: false, tsInicio: new Date('2026-01-01T00:00:00Z') }));
    const { s, queryRaw } = montar(maisNova);
    await s.solicitar('RELE1', 'bandeirola', null, { disparoEm: new Date('2026-12-14T12:00:00Z'), protecaoCodigo: '59' });
    expect(maisNova).toHaveBeenCalledTimes(2);
    expect(queryRaw.mock.calls.some((c) => (c[0] as TemplateStringsArray).join('?').includes('UPDATE rele_oscilografias'))).toBe(false);
  });

  it('carimbo do relé (hora de Brasília) a ±2 min do trip conta como a gravação do trip', async () => {
    const disparoEm = new Date('2026-12-14T12:00:00Z');
    const maisNova = jest.fn(async () => ({ rowId: 'OSC3', status: 'completa', criada: false, tsInicio: new Date('2026-12-14T09:00:01Z') }));
    const { s } = montar(maisNova);
    const r = await s.solicitar('RELE1', 'abertura_sem_comando', null, { disparoEm });
    expect(maisNova).toHaveBeenCalledTimes(1);
    expect(r.id).toBe('OSC3');
  });
});

describe('DetectorTrip', () => {
  it('DJ fechado → aberto acusa abertura; parcial sem o campo não muda o estado', () => {
    const d = new DetectorTrip();
    const campos = { fechado: 'dj_fechado', aberto: null };
    expect(d.avaliar('R', { dj_fechado: 1, f50a: 0 }, campos)).toEqual([]);
    expect(d.avaliar('R', { f50a: 0 }, campos)).toEqual([]);
    expect(d.avaliar('R', { dj_fechado: 0 }, campos)).toEqual([{ tipo: 'abertura' }]);
  });
});
