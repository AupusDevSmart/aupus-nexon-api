import type { EventoHistorico } from '../historico-eventos/historico-eventos.types';
import { anexarAvisos } from '../historico-eventos/anexar-avisos';
import { pontosDasProtecoes } from '../historico-eventos/montar-disjuntor';
import { casar, chaveDaOcorrencia, mensagemDoAviso, mensagemDoRetorno, mensagemSemComunicacao, motivoParaNaoAvisar } from './avisos.regras';

const agora = new Date('2026-12-21T17:40:00Z'); // 14:40 em Brasília
const ev = (x: Partial<EventoHistorico> = {}): EventoHistorico => ({
  id: 'prot:1', em: '2026-12-21T17:32:00.000Z', fim_em: null, equipamento: { id: 'dj', nome: 'DJ-Geral', local: null, tipo: 'disjuntor' }, categoria: 'parada_automatica',
  titulo: 'TRIP · Sobrecorrente temporizada (51)', etiqueta: null, origem: 'Proteção do relé', confirmacao: null, criticidade: 'alta', linha_do_tempo: [], resumo: null,
  chamado: null, marcador: 'erro', oscilografia_id: null, pontos: ['trip_51'], ...x,
});
const equips = new Map([
  ['dj', { id: 'dj', nome: 'DJ-Geral', unidade_id: 'u1', unidade: 'UFV Aupus II' }],
  ['ssu', { id: 'ssu', nome: 'SSU', unidade_id: 'u1', unidade: 'UFV Aupus II' }],
  ['fora', { id: 'fora', nome: 'SSU 2', unidade_id: 'u2', unidade: 'Outra' }],
]);
const p = (codigo: string, evento: any, rotulo = codigo) => ({ codigo, evento, rotulo });
const catalogo = new Map([
  ['dj', [p('trip_51', 'falha'), p('trip_59', 'falha'), p('abertura_sem_comando', 'alerta'), p('falta_tensao_comando', 'falta_energia')]],
  ['ssu', [p('falta_tensao', 'falta_energia'), p('falta_fase', 'falta_energia')]],
  ['fora', [p('falta_tensao', 'falta_energia')]],
]);

describe('casar ocorrência com os pontos marcados', () => {
  it('só avisa o ponto marcado do equipamento marcado', () => {
    expect(casar(ev(), 'u1', [{ equipamento_id: 'dj', pontos: ['trip_59'] }], equips, catalogo)).toBeNull();
    expect(casar(ev(), 'u1', [{ equipamento_id: 'ssu', pontos: ['falta_tensao'] }], equips, catalogo)).toBeNull();
    expect(casar(ev(), 'u1', [{ equipamento_id: 'dj', pontos: ['trip_51'] }], equips, catalogo)?.pontos[0].codigo).toBe('trip_51');
  });
  it('falta de energia vale para a instalação, não para as outras', () => {
    const falta = ev({ id: 'falta:1', titulo: 'Sem energia da concessionária', pontos: ['falta_energia'], da_unidade: true });
    const itens = [{ equipamento_id: 'dj', pontos: ['falta_tensao_comando'] }, { equipamento_id: 'ssu', pontos: ['falta_tensao'] }, { equipamento_id: 'fora', pontos: ['falta_tensao'] }];
    expect(casar(falta, 'u1', itens, equips, catalogo)?.equipamentos.map((e) => e.id)).toEqual(['dj', 'ssu']);
    expect(casar(falta, 'u1', [{ equipamento_id: 'ssu', pontos: ['falta_fase'] }], equips, catalogo)).toBeNull();
  });
  it('disjuntor caído avisa quem marcou abertura sem comando', () => {
    const caiu = ev({ id: 'deteccao:1', pontos: ['abertura_sem_comando'], da_unidade: true });
    expect(casar(caiu, 'u1', [{ equipamento_id: 'dj', pontos: ['abertura_sem_comando'] }], equips, catalogo)).not.toBeNull();
    expect(casar(caiu, 'u1', [{ equipamento_id: 'ssu', pontos: ['falta_tensao'] }], equips, catalogo)).toBeNull();
  });
});

describe('quando avisar', () => {
  const desde = new Date('2026-12-21T10:00:00Z');
  it('não avisa o que começou antes de a notificação valer nem o que já passou de 1 h', () => {
    expect(motivoParaNaoAvisar(ev(), new Date('2026-12-21T17:35:00Z'), agora)).toBe('antigo');
    expect(motivoParaNaoAvisar(ev({ em: '2026-12-21T16:00:00Z' }), desde, agora)).toBe('antigo');
    expect(motivoParaNaoAvisar(ev(), desde, agora)).toBeNull();
  });
  it('falta de energia só avisa depois do chamado aberto; piscada não avisa', () => {
    const chamado = { id: 'c', numero: 4, titulo: null, status: 'ABERTO', protocolo: null };
    const falta = (x: Partial<EventoHistorico>) => ev({ id: 'falta:1', pontos: ['falta_energia'], da_unidade: true, em: '2026-12-21T17:36:30Z', ...x });
    expect(motivoParaNaoAvisar(falta({}), desde, agora)).toBe('cedo');
    expect(motivoParaNaoAvisar(falta({ chamado }), desde, agora)).toBeNull();
    expect(motivoParaNaoAvisar(falta({ fim_em: '2026-12-21T17:38:00Z' }), desde, agora)).toBe('normalizou');
    expect(motivoParaNaoAvisar(falta({ em: '2026-12-21T17:29:00Z' }), desde, agora)).toBeNull(); // chamado não abriu
  });
  it('detecção espera a falta com chamado avisar primeiro; disjuntor caído não espera', () => {
    const det = (x: Partial<EventoHistorico>) => ev({ id: 'deteccao:1', pontos: ['falta_energia'], da_unidade: true, em: '2026-12-21T17:36:30Z', ...x });
    expect(motivoParaNaoAvisar(det({}), desde, agora)).toBe('cedo');
    expect(motivoParaNaoAvisar(det({ fim_em: '2026-12-21T17:38:00Z' }), desde, agora)).toBe('normalizou');
    expect(motivoParaNaoAvisar(det({ em: '2026-12-21T17:34:00Z' }), desde, agora)).toBeNull();
    expect(motivoParaNaoAvisar(det({ pontos: ['disjuntor_aberto', 'abertura_sem_comando'] }), desde, agora)).toBeNull();
  });
  it('abertura sem comando espera o relé dizer o motivo', () => {
    const abriu = (em: string) => ev({ id: 'pos:dj:1', pontos: ['abertura_sem_comando'], em });
    expect(motivoParaNaoAvisar(abriu('2026-12-21T17:39:20Z'), desde, agora)).toBe('cedo');
    expect(motivoParaNaoAvisar(abriu('2026-12-21T17:38:00Z'), desde, agora)).toBeNull();
  });
  it('sem comunicação só depois de 30 min e enquanto durar', () => {
    const com = (x: object) => ev({ pontos: ['sem_comunicacao'], ...x });
    expect(motivoParaNaoAvisar(com({ em: '2026-12-21T17:20:00Z' }), desde, agora)).toBe('cedo');
    expect(motivoParaNaoAvisar(com({ em: '2026-12-21T17:00:00Z' }), desde, agora)).toBeNull();
    expect(motivoParaNaoAvisar(com({ em: '2026-12-21T17:00:00Z', fim_em: '2026-12-21T17:35:00Z' }), desde, agora)).toBe('normalizou');
  });
  it('alarme de comunicação repetido tem a mesma chave', () => {
    const a = ev({ id: 'alerta:1', pontos: ['sem_comunicacao'] });
    expect(chaveDaOcorrencia(a)).toBe(chaveDaOcorrencia({ ...a, id: 'alerta:2' }));
  });
});

describe('texto do aviso', () => {
  const c = casar(ev(), 'u1', [{ equipamento_id: 'dj', pontos: ['trip_51'] }], equips, catalogo)!;
  it('instalação · equipamento · o que houve · hora', () => {
    expect(mensagemDoAviso(ev(), c, agora)).toBe('UFV Aupus II · DJ-Geral · Trip por sobrecorrente temporizada (51) · 14:32');
    expect(mensagemDoAviso(ev({ titulo: 'TRIP' }), c, agora)).toContain('Trip do relé');
  });
  it('falta de energia fala da instalação e leva o protocolo', () => {
    const falta = ev({ titulo: 'Sem energia da concessionária', pontos: ['falta_energia'], da_unidade: true, chamado: { id: '1', numero: 1, titulo: null, status: null, protocolo: '998' } });
    expect(mensagemDoAviso(falta, c, agora)).toBe('UFV Aupus II · Sem energia da concessionária · 14:32\nProtocolo na concessionária: 998');
    expect(mensagemDoRetorno('UFV Aupus II', new Date('2026-12-21T17:32:00Z'), new Date('2026-12-21T18:40:00Z'), agora)).toBe('UFV Aupus II · Energia normalizada · 15:40 · 1 h 08 sem energia');
  });
  it('vários equipamentos calados viram uma mensagem', () => {
    expect(mensagemSemComunicacao('Cabine', [{ nome: 'INV-01', em: '2026-12-21T17:00:00Z' }, { nome: 'INV-02', em: '2026-12-20T17:00:00Z' }], agora)).toBe(
      'Cabine · 2 equipamentos sem comunicação\nINV-01 (desde 14:00), INV-02 (desde 20/12 14:00)',
    );
  });
});

describe('pontos e registro no Histórico', () => {
  const prot = (codigo: string, fases: string[] = []) => ({ id: '1', em: agora, codigo, fases, normalizado_em: null });
  it('função do relé → código do ponto', () => {
    expect(pontosDasProtecoes([prot('59', ['A'])])).toEqual(['trip_59', 'trip']);
    expect(pontosDasProtecoes([prot('51', ['N'])])).toEqual(['trip_51n', 'trip_50n_51n', 'trip']);
    expect(pontosDasProtecoes([prot('50', ['A', 'N'])])).toEqual(['trip_50n', 'trip_50n_51n', 'trip_50', 'trip_50_51', 'trip']);
    expect(pontosDasProtecoes([prot('86_painel')])).toEqual([]);
    expect(pontosDasProtecoes([prot('86_painel'), prot('fba')])).toEqual(['trip_86', 'falha_rele']);
  });
  const envio = { id: 'e1', evento_id: 'prot:1', equipamento_id: 'dj', equipamento_ids: ['dj'], unidade_id: 'u1', da_unidade: false, evento: 'falha', titulo: 'Trip', entregues: { whatsapp: 2, email: 1, push: 0 }, ocorrido_em: agora, enviado_em: agora, retorno_enviado_em: null };
  it('o aviso entra na linha do tempo do evento, só com o que foi entregue', () => {
    const lista = [ev()];
    anexarAvisos(lista, [envio], () => null);
    expect(lista[0].linha_do_tempo.map((x) => x.texto)).toEqual(['Aviso enviado por WhatsApp (2 pessoas) e e-mail (1 pessoa)']);
  });
  it('sem o evento na lista, vira linha própria', () => {
    const lista: EventoHistorico[] = [];
    anexarAvisos(lista, [envio], () => ({ id: 'dj', nome: 'DJ', local: null, tipo: 'disjuntor' }));
    expect(lista).toHaveLength(1);
    expect(lista[0].titulo).toBe('Trip');
  });
});
