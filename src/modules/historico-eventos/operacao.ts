/**
 * NEXON-250 — comandos e estados do Histórico → avisos de Operação. Funções puras.
 *
 * Comando avisa em dois tempos: no envio ("Fulano mandou abrir") e no retorno, que é um aviso separado:
 * confirmado, confirmado com atraso ou sem confirmação (Alerta).
 */
import type { Ator, AvisoOperacao, EventoHistorico, OperacaoEvento, OrigemOperacao } from './historico-eventos.types';
import { nomeDoAtor, textoDuracao } from './traducao';

/** A leitura que confirma (posição do relé) chega até 1 min depois do fato. */
export const FOLGA_LEITURA_MS = 60_000;

const ms = (iso: string) => new Date(iso).getTime();

/** Origem de um comando dado por alguém; sem autor, foi o próprio NexON. */
export const origemDoAtor = (a: Ator | null): OrigemOperacao => (a?.id ? 'pessoas' : 'sistema');

function autor(o: OperacaoEvento, aupus: boolean): string {
  const nome = nomeDoAtor(o.quem, aupus);
  if (o.origem === 'agendamento') return nome ? `Agendamento de ${nome}` : 'Agendamento';
  if (o.origem === 'painel') return 'Painel local';
  if (o.origem === 'sistema') return 'Sistema';
  return nome ?? 'Usuário';
}

export function avisosDeOperacao(ev: EventoHistorico, prazoMs: number, agora: Date): EventoHistorico[] {
  const out: EventoHistorico[] = [];
  const novo = (o: OperacaoEvento, fase: AvisoOperacao['fase'], em: number, titulo: string, tituloAupus = titulo) => {
    out.push({
      ...ev,
      em: new Date(em).toISOString(),
      fim_em: null,
      chamado: null,
      da_unidade: false,
      operacoes: undefined,
      pontos: [o.ponto],
      aviso: {
        fase, origem: o.origem, titulo, titulo_aupus: tituloAupus, alerta: fase === 'sem_confirmacao',
        chave: `${ev.id}|${ev.equipamento.id}|${o.ponto}|${ms(o.em)}|${fase}`,
      },
    });
  };
  for (const o of ev.operacoes ?? []) {
    const t0 = ms(o.em);
    if (o.tipo === 'estado') {
      novo(o, 'estado', t0, o.frase);
      continue;
    }
    const nome = o.nome ?? o.frase;
    novo(o, 'envio', t0, `${autor(o, false)} mandou ${o.frase}`, `${autor(o, true)} mandou ${o.frase}`);
    if (o.recusado) {
      novo(o, 'sem_confirmacao', t0, `${nome}: não executado (${o.recusado})`);
      continue;
    }
    const conf = o.confirmado_em ? ms(o.confirmado_em) : null;
    if (conf !== null && conf - t0 <= prazoMs) novo(o, 'retorno', conf, `${nome}: confirmado`);
    else if (conf !== null) novo(o, 'atraso', conf, `${nome}: confirmado com atraso (${textoDuracao(conf - t0)})`);
    else if (agora.getTime() - t0 > prazoMs + FOLGA_LEITURA_MS) novo(o, 'sem_confirmacao', t0 + prazoMs, `${nome}: sem confirmação em ${textoDuracao(prazoMs)}`);
  }
  return out;
}
