import {
  aberturaSemComando, alarmesDoTipo, catalogoDoTipo, codigoCustom, codigoDoPonto, resolverAlarmes, SUCESSOR, temOrigem, type FatosEquipamento,
} from './catalogo-pontos';
import { avaliarIntertravamento, ehReset } from '../equipamentos-cmd/intertravamento-rele';
import { horaAvaliada, kwpDoInversor } from './geracao-esperada.service';
import { atuado, recente, type Contexto } from './pontos-alarme.regras';

const TIPOS = ['DISJUNTOR', 'EQTL001', 'INVERSOR', 'PIVO', 'TRANSFORMADOR', 'CARREGADOR_ELETRICO', 'MOTOR', 'SOFTSTARTER', null];
const nada: FatosEquipamento = { statusLigados: [], temRele: false, temLeitura: false, demandaConsumo: false, demandaGeracao: false, bloqueioPonta: false, faltaDaUnidade: null, camposComLimite: [], geracaoEsperada: false, temOcpp: false };

describe('catálogo de pontos (NEXON-248)', () => {
  it.each(TIPOS)('%s tem ao menos um ponto de Falha, com código e nome únicos', (t) => {
    const al = alarmesDoTipo(t);
    expect(al.some((p) => p.evento === 'falha')).toBe(true);
    // SSU não mede tensão e o trafo não tem esse ponto (NEXON-250).
    if (t !== null) expect(al.some((p) => p.evento === 'falta_energia')).toBe(!['EQTL001', 'TRANSFORMADOR'].includes(t));
    expect(new Set(al.map((p) => p.codigo)).size).toBe(al.length);
    expect(new Set(al.map((p) => p.rotulo)).size).toBe(al.length);
  });

  it('nome de alarme não colide com comando ou status do mesmo tipo (o nome é único no equipamento)', () => {
    for (const t of TIPOS) {
      const c = catalogoDoTipo(t);
      for (const p of c.alarmes) expect([...c.medicao, ...c.comando, ...c.status].map((x) => x.rotulo).concat('Falha')).not.toContain(p.rotulo);
    }
  });

  it('trafo seco esconde e descarta os pontos de óleo', () => {
    expect(alarmesDoTipo('TRANSFORMADOR', 'seco').map((p) => p.codigo)).toEqual(['trip_temperatura', 'alarme_temperatura']);
    expect(alarmesDoTipo('TRANSFORMADOR', 'oleo')).toHaveLength(4);
    expect(resolverAlarmes([{ nome: 'Trip de óleo' }, { nome: 'Trip de temperatura' }], 'TRANSFORMADOR', 'seco').map((p) => p.codigo)).toEqual(['trip_temperatura']);
  });

  it('nome do catálogo ganha o código dele; o digitado vira custom e exige evento', () => {
    expect(resolverAlarmes([{ nome: 'Falha do relé' }, { nome: 'Porta aberta!', evento: 'alerta' }], 'DISJUNTOR')).toEqual([
      { nome: 'Falha do relé', codigo: 'falha_rele', evento: 'falha', parametro: null },
      { nome: 'Porta aberta!', codigo: 'custom_porta_aberta', evento: 'alerta', parametro: null },
    ]);
    expect(() => resolverAlarmes([{ nome: 'Porta' }], 'DISJUNTOR')).toThrow(/evento/);
    expect(() => resolverAlarmes([{ nome: 'Porta', evento: 'sem_comunicacao' }], 'DISJUNTOR')).toThrow(/evento/);
    expect(() => resolverAlarmes([{ nome: 'Porta', evento: 'falha' }, { nome: 'porta!', evento: 'falha' }], 'DISJUNTOR')).toThrow(/repetido/);
    expect(() => resolverAlarmes('x' as any, 'DISJUNTOR')).toThrow(/até 80/);
    expect(codigoCustom('Óleo — nível')).toBe('custom_oleo_nivel');
  });
});

describe('origem do ponto', () => {
  it('sem nada ligado, nenhum ponto está disponível', () => {
    for (const t of TIPOS) for (const p of alarmesDoTipo(t)) expect(temOrigem(p.codigo, false, nada)).toBe(false);
  });
  it('ligado na Topologia, qualquer ponto está disponível', () => {
    expect(temOrigem('custom_porta', true, nada)).toBe(true);
  });
  it('trip do DJ vem do relé; o do trafo, não', () => {
    expect(temOrigem('trip_59', false, { ...nada, temRele: true })).toBe(true);
    expect(temOrigem('trip_temperatura', false, { ...nada, temRele: true })).toBe(false);
  });
  it('mola descarregada usa a entrada da Mola carregada', () => {
    expect(temOrigem('mola_descarregada', false, { ...nada, statusLigados: ['mola carregada'] })).toBe(true);
  });
  it('falta de energia detectada na unidade vale para os equipamentos dela; fase, só com regra', () => {
    const nobreak = { ...nada, faltaDaUnidade: 'nobreak' as const };
    expect(temOrigem('rede_ausente', false, nobreak, 'falta_energia')).toBe(true);
    expect(temOrigem('falta_fase', false, nobreak, 'falta_energia')).toBe(false);
    expect(temOrigem('falta_fase', false, { ...nada, faltaDaUnidade: 'regra' }, 'falta_energia')).toBe(true);
    expect(temOrigem('inversor_falha', false, nobreak, 'falha')).toBe(false);
  });
  it('demanda só com contratada do sentido', () => {
    const x = { ...nada, temLeitura: true, demandaConsumo: true };
    expect(temOrigem('projecao_consumo', false, x)).toBe(true);
    expect(temOrigem('projecao_geracao', false, x)).toBe(false);
  });
});

describe('abertura sem comando', () => {
  const t = 1_000_000_000;
  const d = { ultimoFechadoEm: t - 60_000, abertoEm: t, comandosAbrir: [] as number[], tripAtuado: false };
  it('abriu sem ninguém mandar', () => expect(aberturaSemComando(d)).toBe(true));
  it('comando do NexON nos últimos 30 s não gera alarme', () => {
    expect(aberturaSemComando({ ...d, comandosAbrir: [t - 10_000] })).toBe(false);
    expect(aberturaSemComando({ ...d, ultimoFechadoEm: t - 1000, comandosAbrir: [t - 30_000] })).toBe(false);
  });
  it('linha do comando gravada só depois da resposta também conta', () => {
    expect(aberturaSemComando({ ...d, comandosAbrir: [t + 5000] })).toBe(false);
  });
  it('comando antigo não esconde a abertura', () => {
    expect(aberturaSemComando({ ...d, comandosAbrir: [t - 10 * 60_000] })).toBe(true);
  });
  it('com trip ligado é Falha, não abertura sem comando', () => {
    expect(aberturaSemComando({ ...d, tripAtuado: true })).toBe(false);
  });
});

describe('Reset da proteção nunca fecha o disjuntor (NEXON-217)', () => {
  it('é reconhecido como reset e recusado quando ligado numa saída de fechar', () => {
    const nome = catalogoDoTipo('DISJUNTOR').comando.find((p) => p.codigo === 'cmd_reset')!.rotulo;
    expect(ehReset(nome)).toBe(true);
    const ctx = { nomePonto: nome, ehDisjuntorOuRele: true, resetLiberado: true, agora: new Date() };
    expect(avaliarIntertravamento({ ...ctx, boId: 'fechar_rl3_direto' })?.code).toBe('RELE_MAPEAMENTO_SUSPEITO');
    expect(avaliarIntertravamento({ ...ctx, coil: 42, coilsFechar: [42] })?.code).toBe('RELE_MAPEAMENTO_SUSPEITO');
    expect(avaliarIntertravamento({ ...ctx, boId: 'reset' })).toBeNull();
  });
});

describe('ponto atuado', () => {
  const x: Contexto = { leituras: [], temRele: false };
  it('entrada ligada ao próprio ponto', () => {
    const l = (valor: 0 | 1 | null): Contexto => ({ ...x, leituras: [{ nome: 'Alarme de óleo', tipo: 'alarme', codigo: 'alarme_oleo', valor }] });
    expect([atuado('alarme_oleo', l(1)), atuado('alarme_oleo', l(0)), atuado('alarme_oleo', l(null))]).toEqual([true, false, null]);
  });
  it('mola: contrário do status; sem leitura não decide', () => {
    const l = (valor: 0 | 1 | null): Contexto => ({ ...x, leituras: [{ nome: 'Mola carregada', tipo: 'status', codigo: null, valor }] });
    expect([atuado('mola_descarregada', l(0)), atuado('mola_descarregada', l(1)), atuado('mola_descarregada', l(null))]).toEqual([true, false, null]);
  });
  it('trip com relé fica com o alarme do relé', () => {
    const l: Contexto = { temRele: true, leituras: [{ nome: 'Trip', tipo: 'alarme', codigo: 'trip', valor: 1 }] };
    expect(atuado('trip', l)).toBeNull();
    expect(atuado('trip', { ...l, temRele: false })).toBe(true);
  });
  it('pivô: motivo da parada, e só se for recente', () => {
    const s = (erro: string | null, idadeMs = 1000): Contexto => ({ ...x, sequencia: { acao: 'desligar', origem: 'parada', erro, idadeMs } });
    expect(atuado('falha_seguranca', s('Pivô parou pela TON: Segurança atuou (BI05)'))).toBe(true);
    expect(atuado('pressao_baixa', s('Pivô parou pela TON: Queda de pressão (BI01)'))).toBe(true);
    expect(atuado('falha_seguranca', s('A TON não ligou: Condição de partida não OK: tensão (BI02) ou segurança (BI05) em 0'))).toBe(false);
    expect(atuado('falha_seguranca', s(null))).toBe(false);
    expect(recente('falha_seguranca', s('Segurança atuou', 5 * 3_600_000))).toBe(false);
  });
  it('medidor: projeção no sentido certo, FP pela natureza, offline não decide', () => {
    const m = { online: true, projecaoKw: -120, passaDaTolerancia: (kw: number) => Math.abs(kw) > 100, fp: { valor: 0.9, natureza: 'cap' as const, hora: 3 } };
    const c = { ...x, medidor: m };
    expect(atuado('projecao_geracao', c)).toBe(true);
    expect(atuado('projecao_consumo', c)).toBe(false);
    expect(atuado('fp_capacitivo', c)).toBe(true);
    expect(atuado('fp_indutivo', c)).toBe(false);
    expect(atuado('fp_capacitivo', { ...x, medidor: { ...m, online: false } })).toBeNull();
    // Capacitivo só conta das 0h às 6h; indutivo, das 6h às 24h.
    const fp = (natureza: 'ind' | 'cap', hora: number) => ({ ...x, medidor: { ...m, fp: { valor: 0.8, natureza, hora } } });
    expect(atuado('fp_capacitivo', fp('cap', 6))).toBe(false);
    expect(atuado('fp_indutivo', fp('ind', 6))).toBe(true);
    expect(atuado('fp_indutivo', fp('ind', 5))).toBe(false);
  });
});

describe('pontos por equipamento (NEXON-250)', () => {
  it('SSU não tem comando; código de operação sai do nome', () => {
    expect(catalogoDoTipo('EQTL001').comando).toEqual([]);
    for (const t of TIPOS) {
      const c = catalogoDoTipo(t);
      for (const g of ['medicao', 'comando', 'status'] as const) for (const p of c[g]) expect(codigoDoPonto(t, g, p.rotulo)).toBe(p.codigo);
    }
    expect(codigoDoPonto('DISJUNTOR', 'comando', 'Reset')).toBe('cmd_reset');
  });
  it('código antigo aponta só para ponto que existe', () => {
    const todos = new Set(TIPOS.flatMap((t) => alarmesDoTipo(t).map((p) => p.codigo)));
    for (const novos of Object.values(SUCESSOR)) for (const c of novos) expect(todos.has(c)).toBe(true);
  });
  it('limite: usa o padrão, aceita o ajustado e recusa fora da faixa', () => {
    const p = alarmesDoTipo('INVERSOR').find((x) => x.codigo === 'geracao_baixa')!;
    const r = (parametro?: number) => resolverAlarmes([{ nome: p.rotulo, parametro }], 'INVERSOR')[0].parametro;
    expect(r()).toBe(70);
    expect(r(55)).toBe(55);
    expect(() => r(500)).toThrow();
  });
  it('salvar de novo não troca o código gravado nem o limite ajustado', () => {
    const g = new Map([['Subtensão (27)', { codigo: 'trip_27', parametro: null }], ['Geração abaixo do esperado', { codigo: 'geracao_baixa', parametro: 55 }]]);
    expect(resolverAlarmes([{ nome: 'Subtensão (27)', evento: 'falha' }, { nome: 'Trip' }, { nome: 'Mola descarregada' }], 'DISJUNTOR', null, g).map((p) => p.codigo)).toEqual(['trip_27', 'trip', 'mola_descarregada']);
    expect(resolverAlarmes([{ nome: 'Geração abaixo do esperado' }], 'INVERSOR', null, g)[0].parametro).toBe(55);
  });
  it('geração baixa: sem percentual não decide', () => {
    const c = (geracaoPct: number | null): Contexto => ({ leituras: [], temRele: false, geracaoPct, parametros: { geracao_baixa: 70 } });
    expect([c(null), c(69), c(70)].map((x) => atuado('geracao_baixa', x))).toEqual([null, true, false]);
  });
  it('veículo conectado sem carregar respeita o tempo do cadastro', () => {
    const c = (status: string, minutosNoStatus: number): Contexto => ({ leituras: [], temRele: false, carregador: { status, minutosNoStatus }, parametros: { conectado_sem_carregar: 20 } });
    expect(atuado('conectado_sem_carregar', c('SuspendedEV', 20))).toBe(true);
    expect(atuado('conectado_sem_carregar', c('SuspendedEV', 19))).toBe(false);
    expect(atuado('conectado_sem_carregar', c('Charging', 90))).toBe(false);
  });
  it('disjuntor aberto sem relé: só quando ninguém mandou abrir', () => {
    const c = (mandadoAbrir: boolean): Contexto => ({ temRele: false, mandadoAbrir, leituras: [{ nome: 'Aberto', tipo: 'status', codigo: null, valor: 1 }] });
    expect(atuado('disjuntor_aberto', c(false))).toBe(true);
    expect(atuado('disjuntor_aberto', c(true))).toBe(false);
    expect(atuado('disjuntor_aberto', { ...c(false), temRele: true })).toBeNull();
  });
  it('hora avaliada: quatro intervalos fechados, seguidos e com sol', () => {
    const q = 15 * 60_000, t = 1_000 * q;
    const m = (v: number[]) => new Map(v.map((x, i) => [t + i * q, x]));
    expect(horaAvaliada(m([500, 500, 500, 500]), t + 4 * q)).toHaveLength(4);
    expect(horaAvaliada(m([500, 199, 500, 500]), t + 4 * q)).toBeNull();
    expect(horaAvaliada(m([500, 500, 500, 500]), t + 4 * q - 1)).toBeNull();
    expect(horaAvaliada(m([500, 500, 500, 500]), t + 40 * q)).toBeNull();
  });
  it('kWp do inversor: rateio pela potência; sem potência de todos, não inventa', () => {
    expect(kwpDoInversor(300, [{ id: 'a', potenciaKw: 100 }, { id: 'b', potenciaKw: 50 }], 'a')).toBe(200);
    expect(kwpDoInversor(300, [{ id: 'a', potenciaKw: 100 }, { id: 'b', potenciaKw: null }], 'a')).toBeNull();
    expect(kwpDoInversor(null, [{ id: 'a', potenciaKw: 100 }], 'a')).toBeNull();
  });
});
