import { HttpException } from '@nestjs/common';
import { zerarColunasRevisao } from '../../rele-oscilografia/colunas-revisao';
import { OscilografiaAquisicaoService } from './aquisicao.service';
import { DetectorTrip } from './gatilho';

const RELE = { releId: 'RELE1', djId: 'DJ1', nome: 'Relé', dev: 'RELE1', addr: 1, catalogId: 'pextron-urp6000', tonId: 'TON1', tonNome: 'TON1', cfg: {} };
const espera = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const ehUpdate = (c: unknown[]) => (c[0] as TemplateStringsArray).join('?').includes('UPDATE rele_oscilografias');

function montar(maisNova: jest.Mock, extra: { naFila?: (id: string) => boolean; baixandoAgora?: () => string | null } = {}) {
  const queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    if (sql.includes('UPDATE rele_oscilografias')) return [{ status: 'pendente', vista_em: null, analisada_em: null }];
    return [];
  });
  const prisma = { $queryRaw: queryRaw } as any;
  const mqtt = { isConnected: () => true, setReleTelemetriaHook: jest.fn() } as any;
  const rele = {
    resolver: jest.fn(async () => RELE),
    baixarMaisNova: maisNova,
    naFila: jest.fn(extra.naFila ?? (() => true)),
    baixandoAgora: jest.fn(extra.baixandoAgora ?? (() => null)),
    buscaAgendada: jest.fn(() => false),
  } as any;
  const s = new OscilografiaAquisicaoService(prisma, mqtt, rele);
  s.esperaTripMs = 0;
  s.relistaMs = 0;
  return { s, queryRaw, rele };
}

describe('OscilografiaAquisicaoService', () => {
  beforeEach(() => zerarColunasRevisao(true));
  afterAll(() => zerarColunasRevisao());

  it('dois pedidos juntos viram uma lista só; o segundo pedido em 60 s leva 429', async () => {
    const maisNova = jest.fn(async () => {
      await espera(5);
      return { rowId: 'OSC1', status: 'baixando', criada: true, tsInicio: null };
    });
    const { s } = montar(maisNova);
    const [a, b] = await Promise.all([s.solicitar('DJ1', 'manual'), s.solicitar('DJ1', 'manual')]);
    expect(a).toMatchObject({ id: 'OSC1', status: 'baixando' });
    expect(b.id).toBe('OSC1');
    expect(maisNova).toHaveBeenCalledTimes(1);
    await expect(s.solicitar('DJ1', 'manual')).rejects.toBeInstanceOf(HttpException);
    await expect(s.solicitar('DJ1', 'manual')).rejects.toMatchObject({ status: 429 });
  });

  it('manual com aquisição automática em curso responde na hora com a linha que está baixando', async () => {
    let soltar!: () => void;
    const maisNova = jest.fn(() => new Promise((res) => { soltar = () => res({ rowId: 'AUTO', status: 'baixando', criada: true, tsInicio: null }); }));
    const { s } = montar(maisNova, { baixandoAgora: () => 'ATUAL' });
    const auto = s.solicitar('RELE1', 'abertura_sem_comando', null, { disparoEm: new Date() });
    await espera(1);
    const t0 = Date.now();
    expect(await s.solicitar('DJ1', 'manual')).toEqual({ id: 'ATUAL', status: 'baixando', situacao: 'em_andamento' });
    expect(Date.now() - t0).toBeLessThan(500);
    soltar();
    await auto;
  });

  it('manual com automática ainda listando: espera no máximo o prazo e responde 503', async () => {
    const maisNova = jest.fn(() => new Promise(() => undefined));
    const { s } = montar(maisNova);
    s.esperaManualMs = 20;
    void s.solicitar('RELE1', 'abertura_sem_comando', null, { disparoEm: new Date() }).catch(() => undefined);
    await espera(1);
    await expect(s.solicitar('DJ1', 'manual')).rejects.toMatchObject({ status: 503 });
  });

  it('relé ocupado: devolve a que está baixando sem marcar a linha', async () => {
    const maisNova = jest.fn(async () => ({ rowId: 'OSC9', status: 'baixando', criada: false, tsInicio: null, ocupado: true }));
    const { s, queryRaw } = montar(maisNova);
    expect(await s.solicitar('DJ1', 'manual')).toMatchObject({ id: 'OSC9', status: 'baixando' });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('trip sem gravação nova: lista de novo uma vez, não marca e devolve o status real da antiga', async () => {
    const maisNova = jest.fn(async () => ({
      rowId: 'VELHA', status: 'completa', criada: false, tsInicio: new Date('2026-01-01T00:00:00Z'), vistaEm: new Date(), analisadaEm: null,
    }));
    const { s, queryRaw } = montar(maisNova, { naFila: () => false });
    const r = await s.solicitar('RELE1', 'abertura_sem_comando', null, { disparoEm: new Date('2026-12-14T12:00:00Z') });
    expect(maisNova).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ id: 'VELHA', status: 'pendente', situacao: 'ja_no_nexon' });
    expect(queryRaw.mock.calls.some(ehUpdate)).toBe(false);
  });

  it('carimbo do relé (hora de Brasília) a ±2 min do trip conta como a gravação do trip', async () => {
    const disparoEm = new Date('2026-12-14T12:00:00Z');
    const maisNova = jest.fn(async () => ({ rowId: 'OSC3', status: 'completa', criada: false, tsInicio: new Date('2026-12-14T09:00:01Z') }));
    const { s, queryRaw } = montar(maisNova);
    const r = await s.solicitar('RELE1', 'abertura_sem_comando', null, { disparoEm });
    expect(maisNova).toHaveBeenCalledTimes(1);
    expect(r.id).toBe('OSC3');
    expect(queryRaw.mock.calls.some(ehUpdate)).toBe(true);
  });

  it('sem as colunas da 14e: baixa, mas não marca a linha', async () => {
    zerarColunasRevisao(false);
    const maisNova = jest.fn(async () => ({ rowId: 'OSC4', status: 'baixando', criada: true, tsInicio: null }));
    const { s, queryRaw } = montar(maisNova);
    expect(await s.solicitar('DJ1', 'manual')).toMatchObject({ id: 'OSC4', status: 'baixando' });
    expect(queryRaw.mock.calls.some(ehUpdate)).toBe(false);
  });

  it('trip por proteção (bandeirola) não lista aqui: é da busca pós-evento do relé', async () => {
    const maisNova = jest.fn(async () => ({ rowId: 'OSC6', status: 'baixando', criada: true, tsInicio: null }));
    const { s } = montar(maisNova);
    (s as any).releCache.set('RELE1', { em: Date.now(), djId: null, campos: { fechado: 'dj_fechado' } });
    s.observarTelemetria('RELE1', { f59a: 0, dj_fechado: 1 });
    s.observarTelemetria('RELE1', { f59a: 1 });            // proteção atuou
    s.observarTelemetria('RELE1', { f59a: 1, dj_fechado: 0 }); // e o DJ abriu
    await espera(30);
    expect(maisNova).not.toHaveBeenCalled();
  });

  it('DJ abriu sem comando: uma lista por relé a cada 2 min, mesmo com a posição piscando', async () => {
    const maisNova = jest.fn(async () => ({ rowId: 'OSC5', status: 'baixando', criada: true, tsInicio: null }));
    const { s } = montar(maisNova);
    (s as any).releCache.set('RELE1', { em: Date.now(), djId: null, campos: { fechado: 'dj_fechado' } });
    for (const v of [1, 0, 1, 0]) s.observarTelemetria('RELE1', { f50a: 0, dj_fechado: v });
    await espera(30);
    expect(maisNova).toHaveBeenCalledTimes(1);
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
