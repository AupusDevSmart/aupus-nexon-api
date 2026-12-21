import {
  aberturaSemComando, alarmesDoTipo, catalogoDoTipo, codigoCustom, resolverAlarmes, temOrigem, type FatosEquipamento,
} from './catalogo-pontos';
import { avaliarIntertravamento, ehReset } from '../equipamentos-cmd/intertravamento-rele';
import { atuado, recente, type Contexto } from './pontos-alarme.regras';

const TIPOS = ['DISJUNTOR', 'EQTL001', 'INVERSOR', 'PIVO', 'TRANSFORMADOR', 'MOTOR', 'SOFTSTARTER', null];
const nada: FatosEquipamento = { statusLigados: [], temRele: false, temLeitura: false, demandaConsumo: false, demandaGeracao: false, bloqueioPonta: false, faltaDaUnidade: null, camposComLimite: [] };

describe('catálogo de pontos (NEXON-248)', () => {
  it.each(TIPOS)('%s tem ao menos um ponto de Falha e um de Falta de energia, com código único', (t) => {
    const al = alarmesDoTipo(t);
    expect(al.some((p) => p.evento === 'falha')).toBe(true);
    expect(al.some((p) => p.evento === 'falta_energia')).toBe(true);
    expect(new Set(al.map((p) => p.codigo)).size).toBe(al.length);
    expect(new Set(al.map((p) => p.rotulo)).size).toBe(al.length);
  });

  it('nome de alarme não colide com comando ou status do mesmo tipo (o nome é único no equipamento)', () => {
    for (const t of TIPOS) {
      const c = catalogoDoTipo(t);
      for (const p of c.alarmes) expect([...c.comando, ...c.status, 'Falha']).not.toContain(p.rotulo);
    }
  });

  it('trafo seco esconde e descarta os pontos de óleo', () => {
    expect(alarmesDoTipo('TRANSFORMADOR', 'seco').map((p) => p.codigo)).toEqual(['trip_temperatura', 'alarme_temperatura', 'falta_tensao_secundario']);
    expect(alarmesDoTipo('TRANSFORMADOR', 'oleo')).toHaveLength(5);
    expect(resolverAlarmes([{ nome: 'Trip de óleo' }, { nome: 'Trip de temperatura' }], 'TRANSFORMADOR', 'seco').map((p) => p.codigo)).toEqual(['trip_temperatura']);
  });

  it('nome do catálogo ganha o código dele; o digitado vira custom e exige evento', () => {
    expect(resolverAlarmes([{ nome: 'Trip' }, { nome: 'Porta aberta!', evento: 'alerta' }], 'DISJUNTOR')).toEqual([
      { nome: 'Trip', codigo: 'trip', evento: 'falha' },
      { nome: 'Porta aberta!', codigo: 'custom_porta_aberta', evento: 'alerta' },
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
    const [nome] = catalogoDoTipo('DISJUNTOR').comando;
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
    const m = { online: true, projecaoKw: -120, passaDaTolerancia: (kw: number) => Math.abs(kw) > 100, fp: { valor: 0.9, natureza: 'cap' as const } };
    const c = { ...x, medidor: m };
    expect(atuado('projecao_geracao', c)).toBe(true);
    expect(atuado('projecao_consumo', c)).toBe(false);
    expect(atuado('fp_capacitivo', c)).toBe(true);
    expect(atuado('fp_indutivo', c)).toBe(false);
    expect(atuado('fp_capacitivo', { ...x, medidor: { ...m, online: false } })).toBeNull();
  });
});
