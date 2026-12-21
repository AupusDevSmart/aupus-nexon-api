/**
 * Histórico de eventos (NEXON-203): um evento por comando ou ocorrência, já em linguagem do
 * operador. Web, iOS e Android só desenham — nenhum texto técnico (BI/BO, LoRa, TON, ids Modbus,
 * códigos ANSI, nomes crus do relé) sai daqui.
 */

export type TipoEquipamentoHistorico = 'pivo' | 'disjuntor' | 'inversor' | 'medidor';

/** Selo de resultado do evento. `tom` decide a cor no app/web. */
export type TomEvento = 'andamento' | 'ok' | 'alerta' | 'erro' | 'neutro';

/** ✓✓ = o equipamento confirmou; ⚠ = não confirmou. null = não se aplica (ocorrência, não comando). */
export type Confirmacao = 'confirmado' | 'confirmado_atrasado' | 'sem_confirmacao';

/**
 * Cor da bolinha da linha (NEXON-219): `erro` = trip / proteção atuada / parada automática
 * (vermelho), `ok` = disjuntor fechado (verde), `alerta` = falta de energia (amarelo), `neutro` = cinza.
 */
export type MarcadorEvento = 'erro' | 'ok' | 'alerta' | 'neutro';

export type CategoriaEvento =
  | 'comando'
  | 'parada_automatica'
  | 'alarme'
  | 'energia'
  | 'painel'
  | 'comunicacao';

export interface PassoEvento {
  em: string;
  texto: string;
  /** Quem fez (ajuste no meio da irrigação, rearme…). */
  quem?: string | null;
  tom?: 'ok' | 'alerta' | 'erro' | null;
}

export interface ItemResumo {
  rotulo: string;
  valor: string;
}

export interface EventoHistorico {
  /** Estável entre chamadas (abre/recolhe a mesma linha no refresh). */
  id: string;
  /** Início do evento (ISO, UTC). */
  em: string;
  /** Fim do evento, quando houver (ISO). */
  fim_em: string | null;
  equipamento: { id: string; nome: string; local: string | null; tipo: TipoEquipamentoHistorico };
  categoria: CategoriaEvento;
  titulo: string;
  etiqueta: { texto: string; tom: TomEvento } | null;
  origem: string;
  confirmacao: Confirmacao | null;
  criticidade: 'alta' | 'media' | null;
  linha_do_tempo: PassoEvento[];
  resumo: ItemResumo[] | null;
  /** `protocolo` = protocolo da concessionária (falta de energia), quando houver. */
  chamado: { id: string; numero: number | null; titulo: string | null; status: string | null; protocolo: string | null } | null;
  marcador: MarcadorEvento;
  /** Oscilografia gravada pelo relé neste trip/abertura (NEXON-219), quando houver. */
  oscilografia_id: string | null;
  /**
   * Interno (NEXON-247): pontos de alarme que o evento representa, para o envio de notificações.
   * Não sai na API (`listar` remove).
   */
  pontos?: string[];
  /** Interno (NEXON-247): falta de energia, que vale para todos os equipamentos da instalação. */
  da_unidade?: boolean;
}

export interface PaginaHistorico {
  eventos: EventoHistorico[];
  /** Passe em `ate` para buscar os mais antigos; null = acabou a janela. */
  proximo: string | null;
}

export interface ResumoHistorico {
  eventos_hoje: number;
  paradas_automaticas_hoje: number;
  comandos_sem_confirmacao_hoje: number;
  sem_comunicacao_agora: number;
}

/** Quem originou um fato, antes de virar texto. */
export interface Ator {
  id: string | null;
  nome: string | null;
  /** Usuário da equipe Aupus (papel global). */
  aupus: boolean;
}
