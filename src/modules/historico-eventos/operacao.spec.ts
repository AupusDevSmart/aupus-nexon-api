import type { EventoHistorico, OperacaoEvento } from './historico-eventos.types';
import { avisosDeOperacao } from './operacao';
import { montarComandosCarregador, pontosDaFalhaCarregador } from './montar-carregador';
import { pontoDoAjuste } from './montar-inversor';
import { motivoParaNaoAvisar } from '../regras-notificacao/avisos.regras';
import { estadosDoInversor, Transicoes, type Leitura } from '../regras-notificacao/estados-operacao.regras';

const t0 = Date.parse('2026-12-21T12:00:00Z');
const em = (s: number) => new Date(t0 + s * 1000).toISOString();
const op = (x: Partial<OperacaoEvento> = {}): OperacaoEvento => ({
  tipo: 'comando', ponto: 'cmd_abrir', origem: 'pessoas', quem: { id: 'u', nome: 'Ana', aupus: true } as any, frase: 'abrir', nome: 'Abrir', em: em(0), ...x,
});
const ev = (o: OperacaoEvento) => ({ id: 'e1', em: em(0), equipamento: { id: 'dj' }, da_unidade: true, chamado: 9, operacoes: [o] }) as unknown as EventoHistorico;
const avisos = (o: OperacaoEvento, agoraS: number) => avisosDeOperacao(ev(o), 30_000, new Date(t0 + agoraS * 1000));
const fases = (o: OperacaoEvento, agoraS: number) => avisos(o, agoraS).map((a) => a.aviso!.fase);

describe('avisos de Operação (NEXON-250)', () => {
  it('comando avisa no envio e, à parte, no retorno', () => {
    expect(fases(op(), 5)).toEqual(['envio']);
    expect(fases(op({ confirmado_em: em(12) }), 20)).toEqual(['envio', 'retorno']);
    expect(fases(op({ confirmado_em: em(120) }), 130)).toEqual(['envio', 'atraso']);
  });
  it('sem confirmação só depois do prazo e da folga da leitura, como Alerta', () => {
    expect(fases(op(), 89)).toEqual(['envio']);
    const a = avisos(op(), 91);
    expect(a.map((x) => x.aviso!.fase)).toEqual(['envio', 'sem_confirmacao']);
    expect(a[1].aviso!.alerta).toBe(true);
  });
  it('recusado diz o motivo', () => {
    expect(avisos(op({ recusado: 'chave em Local' }), 1)[1].aviso!.titulo).toBe('Abrir: não executado (chave em Local)');
  });
  it('cliente lê Equipe Aupus; a Aupus lê o nome', () => {
    const [a] = avisos(op(), 1);
    expect(a.aviso!.titulo_aupus).toBe('Ana mandou abrir');
    expect(a.aviso!.titulo).toBe('Equipe Aupus mandou abrir');
    expect(a.da_unidade).toBe(false);
  });
  it('chaves diferentes em cada fase e em cada mudança', () => {
    const k = avisos(op({ confirmado_em: em(2) }), 5).map((a) => a.aviso!.chave);
    expect(new Set(k).size).toBe(2);
  });
});

describe('espera pela causa', () => {
  it('disjuntor que mudou de posição sem comando espera 90 s; com comando avisa na hora', () => {
    const m = (origem: 'painel' | 'pessoas', s: number) =>
      motivoParaNaoAvisar(avisos(op({ tipo: 'estado', ponto: 'est_aberto', origem }), s)[0], new Date(0), new Date(t0 + s * 1000));
    expect([m('painel', 30), m('painel', 91), m('pessoas', 1)]).toEqual(['cedo', null, null]);
  });
});

describe('carregador e inversor', () => {
  it('código da falha → pontos', () => {
    expect(pontosDaFalhaCarregador({ codigo: 'E05' }, 'ALTA')).toEqual(['sobrecorrente', 'carregador_falha']);
    expect(pontosDaFalhaCarregador({ ocpp: 'GroundFailure' }, 'ALTA')).toEqual(['falha_aterramento', 'carregador_falha']);
    expect(pontosDaFalhaCarregador({ ocpp: 'WeakSignal' }, 'BAIXA')).toEqual([]);
  });
  it('comando recusado não vira confirmado', () => {
    const c = (mensagem: string) => montarComandosCarregador([{ id: '1', created_at: new Date(t0), status: 'enviado', semantico: 'carregador.parar', mensagem, usuario: null }], { id: 'c' } as any)[0].operacoes![0];
    expect(c('Parar recarga').confirmado_em).toBe(em(0));
    expect(c('Parar recarga: recusado pelo carregador').confirmado_em).toBeNull();
  });
  it('ajuste do inversor → ponto', () => {
    expect(pontoDoAjuste('setpoint Inversor@1/sp_q_pct=0', 'Reativo (% da nominal)')).toBe('cmd_fp_reativo');
    expect(pontoDoAjuste('setpoint Inversor@1/sp_limite_pct=50', 'Limite de potência')).toBe('cmd_limite_potencia');
    expect(pontoDoAjuste('setpoint Inversor@1/ligar=1', 'Ligar')).toBe('cmd_liga_desliga');
  });
  it('estado do inversor: texto, código e desconhecido', () => {
    expect(estadosDoInversor('Run', '100')).toEqual({ gerando: true, parado: false, limitado: false });
    expect(estadosDoInversor('Run', '60').limitado).toBe(true);
    expect(estadosDoInversor('Standby', null)).toEqual({ gerando: false, parado: true, limitado: false });
    expect(estadosDoInversor('513', null).limitado).toBe(true);
    expect(estadosDoInversor('???', null).gerando).toBeNull();
  });
});

describe('mudança de estado', () => {
  const l = (valor: string | null, avisa = valor === '1'): Leitura => ({ equipamento_id: 'a', codigo: 'est_x', valor, avisa, frase: 'X', origem: 'painel' });
  it('primeira leitura é referência; muda só com duas leituras iguais; saída não avisa', () => {
    const t = new Transicoes();
    expect([l('0'), l('1'), l('0'), l('1'), l(null), l('1'), l('1'), l('0'), l('0')].map((x) => t.aplicar([x]).length)).toEqual([0, 0, 0, 0, 0, 1, 0, 0, 0]);
  });
  it('ponto que saiu das notificações é esquecido', () => {
    const t = new Transicoes();
    t.aplicar([l('0')]);
    t.manter(new Map());
    expect([t.aplicar([l('1')]), t.aplicar([l('1')])].flat()).toEqual([]);
  });
});
