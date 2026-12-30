/**
 * Situação do pivô (NEXON-257): o que ele está fazendo e o que o botão principal pode fazer. É o servidor quem
 * decide, pelas ENTRADAS do campo (giro, pressão, chave Local/Remoto) e pela etapa que a TON informa; a tela só
 * mostra. Origem, com o pivô operando: a TON comandando o giro (BO de sentido ligada, ou a irrigação que o NexON
 * mandou) = NexON; giro sem comando da TON = ligado no painel local.
 */
import { DIRECAO_LABEL, fmtPercentual } from './pivo-automacao.util';

type Bin = 0 | 1 | null;

export type EstadoSituacao = 'operando' | 'parado' | 'ligando' | 'desligando' | 'sem_comunicacao';
export type AcaoBotao = 'ligar' | 'desligar_modificar' | 'cancelar_agendamento' | 'desligar_bomba';

export interface SituacaoPivo {
  estado: EstadoSituacao;
  /** Girando (ou irrigando parado no lugar), mesmo sem comunicação recente. */
  operando: boolean;
  /** «Irrigando · Direita · 50% · Molhado», «Parado · Pronto para ligar»… */
  texto: string;
  /** Linha extra de atenção (última partida que falhou, sem retorno da TON). */
  detalhe: string | null;
  /** Etiqueta do cabeçalho. */
  rotulo: 'Normal' | 'Atenção' | 'Falha' | 'Sem comunicação';
  tom: 'ok' | 'warn' | 'bad' | 'off';
  sentido: 'direita' | 'esquerda' | null;
  percentual: number | null;
  com_agua: boolean | null;
  origem: 'nexon' | 'painel' | null;
  chave: 'local' | 'remoto' | null;
  bomba_ligada: boolean | null;
  /** Notícia mais nova do pivô: entradas, quadro de status ou resposta da TON. */
  lido_em: string | null;
  botao: { acao: AcaoBotao; rotulo: string; ativo: boolean; aviso: string | null };
}

export interface DadosSituacao {
  agora: number;
  status: { direita: Bin; esquerda: Bin; desligado: Bin; erro: Bin };
  /** Há entrada de status do pivô ligada a uma BI (sem isso vale o que o NexON comandou). */
  temStatus: boolean;
  lidoEm: Date | null;
  presumido: boolean;
  /** Irrigação em curso que o NexON mandou (config) — null = nenhuma registrada. */
  irrigacao: { semGiro?: boolean; semAgua?: boolean; percentual?: number; direcao?: string } | null;
  /** Etapa e saídas da TON (null = TON sem sequência local ou sem notícia). */
  ton: { e: number; bo: number; pm: number } | null;
  sequencia: { acao: string; status: string; erro: string | null; em: Date; ultimoPasso: string | null } | null;
  entradas: { pressao: Bin; tensao: Bin; alinhamento: Bin };
  /** Libera a parte aérea: parado, a segurança fica em 0 e não quer dizer desalinhado. */
  libera: boolean;
  remoto: { tem: boolean; valor: Bin };
  bombaLigada: boolean | null;
  emUsoPor: string | null;
  retomaPonta: string | null;
  agendada: boolean;
  /** Tem comando de giro ligado a uma BO. */
  comandaGiro: boolean;
}

/** Sem notícia do pivô há mais que isto = sem comunicação (mesma regra dos apps). */
export const SEM_COMUNICACAO_MS = 5 * 60_000;
/** Partida aceita: «Ligando…» até o giro confirmar, no máximo isto. */
export const LIGANDO_MS = 4 * 60_000;
/** Desligar confirmado e as entradas ainda dizendo «girando» (chegam no próximo POLL do rádio). */
export const DESLIGANDO_MS = 90_000;
/** Desligar confirmado e a bomba, em outra TON, ainda com corrente. */
export const BOMBA_PARANDO_MS = 5 * 60_000;
const FALHA_RECENTE_MS = 6 * 3_600_000;
const BO_SENTIDO = 0b1100;   // status da TON: bit 2 direita, bit 3 esquerda

export const AVISO_LOCAL = 'Chave em Local · comando pelo NexON bloqueado';

const horaSP = (d: Date) => d.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
const curto = (s: string) => s.split(' — ')[0].replace(/\s*\([^)]*\)/g, '').trim();
const motivoDaFalha = (e: string) => curto(e.replace(/^(A TON não ligou|Falha na TON|TON não aplicou "[^"]*"):\s*/i, '')) || 'falha na partida';

export function situacaoDoPivo(d: DadosSituacao): SituacaoPivo {
  const { status: st, sequencia: seq, irrigacao: irr } = d;
  const executando = seq?.status === 'executando';
  const desde = seq ? d.agora - seq.em.getTime() : Infinity;
  const paradoNoLugar = !!irr?.semGiro && !executando;
  const giro = st.direita === 1 || st.esquerda === 1;
  const operando = giro || paradoNoLugar || (!d.temStatus && !!irr && !executando);
  const desligou = seq?.acao === 'desligar';

  const ligando = !operando && !!seq && !desligou && !seq.erro && (executando || (seq.status === 'concluida' && desde < LIGANDO_MS && !!irr));
  const desligando = desligou && (executando || (seq!.status === 'concluida'
    && ((operando && desde < DESLIGANDO_MS) || (!operando && d.bombaLigada === true && !d.emUsoPor && desde < BOMBA_PARANDO_MS))));
  const semLeitura = d.temStatus && (!d.lidoEm || (st.direita == null && st.esquerda == null && st.desligado == null));
  const semCom = !executando && !ligando && (semLeitura || (d.temStatus && d.agora - d.lidoEm!.getTime() > SEM_COMUNICACAO_MS));
  const estado: EstadoSituacao = desligando ? 'desligando' : ligando || (executando && !desligou) ? 'ligando' : semCom ? 'sem_comunicacao' : operando ? 'operando' : 'parado';

  const sentido = st.direita === 1 ? 'direita' : st.esquerda === 1 ? 'esquerda'
    : operando && irr?.direcao ? (irr.direcao === 'Avanço' ? 'direita' : 'esquerda') : null;
  const pelaTon = !!d.ton && (d.ton.e !== 0 || (d.ton.bo & BO_SENTIDO) !== 0);
  const origem = !operando ? null : irr || pelaTon ? 'nexon' : 'painel';
  const chave = !d.remoto.tem || d.remoto.valor === null ? null : d.remoto.valor === 1 ? 'remoto' : 'local';
  // Percentímetro: o que a TON aplica agora; senão o da irrigação. Ligado no painel ninguém sabe: não inventa.
  const percentual = !operando || origem === 'painel' ? null
    : d.ton && d.ton.e !== 0 && d.ton.pm >= 0 ? d.ton.pm / 10 : irr?.percentual ?? null;
  const comAgua = !operando ? null : irr ? !irr.semAgua : d.entradas.pressao === null ? d.bombaLigada : d.entradas.pressao === 1;

  // Por que o Ligar não vale agora (as mesmas travas do comando).
  const naoLiga: { texto: string | null; aviso: string } | null =
    chave === 'local' ? { texto: 'Chave em Local', aviso: AVISO_LOCAL }
      : d.remoto.tem && chave === null ? { texto: 'Sem leitura da chave Local/Remoto', aviso: 'Sem leitura da chave Local/Remoto · ligar bloqueado' }
        : d.emUsoPor ? { texto: `Bomba em uso pelo ${d.emUsoPor}`, aviso: `Desligue o ${d.emUsoPor} antes de ligar este pivô` }
          : st.erro === 1 ? { texto: 'Falha no painel', aviso: 'O painel sinaliza erro: verifique antes de ligar' }
            : d.entradas.tensao === 0 ? { texto: 'Sem tensão', aviso: 'Sem tensão no painel: o pivô não parte' }
              : d.entradas.alinhamento === 0 && !d.libera ? { texto: 'Desalinhado', aviso: 'Segurança atuou: alinhe o pivô antes de ligar' }
                : !d.comandaGiro ? { texto: null, aviso: 'O pivô não tem os comandos de giro ligados à TON' }
                  : null;

  let texto: string, tom: SituacaoPivo['tom'] = 'ok', rotulo: SituacaoPivo['rotulo'] = 'Normal';
  let detalhe: string | null = null;
  const atencao = () => { tom = 'warn'; rotulo = 'Atenção'; };
  if (estado === 'desligando') {
    texto = executando ? 'Desligando…' : operando ? 'Desligando… aguardando o pivô confirmar' : 'Desligando… aguardando a bomba desligar';
  } else if (estado === 'ligando') {
    const passo = executando ? curto(seq?.ultimoPasso ?? '') || 'Ligando…' : 'Ligando… aguardando o pivô confirmar';
    texto = /bomba|bombeamento/i.test(passo) || d.bombaLigada === null || irr?.semAgua ? passo : `${passo} · ${d.bombaLigada ? 'Bomba ligada' : 'Bomba ainda desligada'}`;
  } else if (estado === 'sem_comunicacao') {
    tom = 'off'; rotulo = 'Sem comunicação';
    texto = 'Pivô sem comunicação';
    if (operando) detalhe = 'Última leitura: pivô ligado';
  } else if (operando) {
    const partes = paradoNoLugar || (percentual === 0 && comAgua) ? ['Irrigando parado', 'No lugar']
      : [comAgua === false ? 'Girando' : 'Irrigando', sentido ? DIRECAO_LABEL[sentido === 'direita' ? 'Avanço' : 'Reverso'] : null,
        percentual != null && comAgua !== false ? `${fmtPercentual(percentual)}%` : null];
    if (comAgua !== null) partes.push(comAgua ? 'Molhado' : 'Seco');
    texto = partes.filter(Boolean).join(' · ');
    if (d.presumido) detalhe = 'Sem retorno da TON depois do comando';
  } else {
    if (st.erro === 1) { tom = 'bad'; rotulo = 'Falha'; texto = 'Parado · Falha no painel'; }
    else if (d.bombaLigada && !d.emUsoPor) { atencao(); texto = 'Parado · Bomba ligada, confira no painel'; }
    else if (chave === 'local') texto = 'Parado · Chave em Local';
    else if (d.retomaPonta) texto = `Pausado pelo horário de ponta · retoma às ${d.retomaPonta}`;
    else texto = ['Parado', naoLiga ? naoLiga.texto : 'Pronto para ligar'].filter(Boolean).join(' · ');
    if (seq?.erro && !desligou && desde < FALHA_RECENTE_MS) detalhe = `Última partida falhou às ${horaSP(seq.em)} · ${motivoDaFalha(seq.erro)}`;
    else if (d.presumido) detalhe = 'Sem retorno da TON depois do comando';
  }

  const ligado = operando || estado === 'ligando';
  const botao: SituacaoPivo['botao'] =
    executando && desligou ? { acao: 'desligar_modificar', rotulo: 'Desligando…', ativo: false, aviso: null }
      : !ligado && d.agendada ? { acao: 'cancelar_agendamento', rotulo: 'Cancelar agendamento', ativo: true, aviso: null }
        : ligado ? { acao: 'desligar_modificar', rotulo: 'Desligar / Modificar', ativo: chave !== 'local', aviso: chave === 'local' ? AVISO_LOCAL : null }
          // Pivô parado com a bomba dele ligada (30/12/2026: partida falhou depois de ligar a bomba remota):
          // o botão desliga a bomba — Desligar sempre vale, inclusive em Local.
          : d.bombaLigada && !d.emUsoPor && estado === 'parado' ? { acao: 'desligar_bomba', rotulo: 'Desligar bomba', ativo: true, aviso: null }
          : { acao: 'ligar', rotulo: 'Ligar', ativo: !naoLiga && estado !== 'sem_comunicacao', aviso: naoLiga?.aviso ?? (estado === 'sem_comunicacao' ? 'Pivô sem comunicação' : null) };

  return {
    estado, operando, texto, detalhe, rotulo, tom, sentido, percentual, com_agua: comAgua, origem, chave,
    bomba_ligada: d.bombaLigada, lido_em: d.lidoEm?.toISOString() ?? null, botao,
  };
}
