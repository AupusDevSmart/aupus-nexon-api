/**
 * Carregador de veículo (OCPP, ADR 0006) → pontos do cadastro e avisos de Operação (NEXON-250). Funções puras.
 */
import type { Ator, EventoHistorico, OperacaoEvento } from './historico-eventos.types';

/** Falha informada pelo carregador (código do fabricante ou do OCPP) → pontos que ela representa. */
export function pontosDaFalhaCarregador(s: { codigo?: unknown; ocpp?: unknown }, severidade: string | null): string[] {
  const c = `${s.codigo ?? ''} ${s.ocpp ?? ''}`;
  const out: string[] = [];
  if (/\bE0[12]\b|GroundFailure/.test(c)) out.push('falha_aterramento');
  if (/\bE05\b|OverCurrentFailure/.test(c)) out.push('sobrecorrente');
  if (/\bE08\b|ConnectorLockFailure/.test(c)) out.push('conector_travado');
  if (/\bE(13|22)\b|HighTemperature/.test(c)) out.push('temperatura_alta');
  if (/\bE04\b|UnderVoltage/.test(c)) out.push('falta_energia_carregador');
  // Aviso leve (sinal fraco, leitor de cartão) não é o carregador em falha.
  if (!/BAIXA/i.test(severidade ?? '')) out.push('carregador_falha');
  return out;
}

export interface CmdCarregador {
  id: string;
  created_at: Date;
  /** 'enviado' = pedido de alguém aceito pelo carregador; 'evento' = o próprio carregador contou. */
  status: string | null;
  semantico: string | null;
  mensagem: string | null;
  usuario: Ator | null;
}

const COMANDO: Record<string, { ponto: string; frase: string; nome: string }> = {
  'carregador.iniciar': { ponto: 'cmd_iniciar_recarga', frase: 'iniciar a recarga', nome: 'Iniciar recarga' },
  'carregador.parar': { ponto: 'cmd_parar_recarga', frase: 'parar a recarga', nome: 'Parar recarga' },
  'carregador.bloquear': { ponto: 'cmd_liberar_bloquear', frase: 'bloquear o carregador', nome: 'Bloquear' },
  'carregador.liberar': { ponto: 'cmd_liberar_bloquear', frase: 'liberar o carregador', nome: 'Liberar' },
  'carregador.corrente': { ponto: 'cmd_limitar_potencia', frase: 'limitar a potência', nome: 'Limitar potência' },
  'carregador.reiniciar': { ponto: 'cmd_reiniciar', frase: 'reiniciar o carregador', nome: 'Reiniciar' },
};

export function montarComandosCarregador(cmds: CmdCarregador[], equipamento: EventoHistorico['equipamento']): EventoHistorico[] {
  const out: EventoHistorico[] = [];
  for (const c of cmds) {
    const def = COMANDO[c.semantico ?? ''];
    if (!def) continue;
    const em = new Date(c.created_at).toISOString();
    const motivo = /(?:recusad[oa]|n[ãa]o enviad[oa])[^(]*\(([^)]+)\)/i.exec(c.mensagem ?? '')?.[1];
    const recusado = motivo ?? (/recusad|n[ãa]o enviad/i.test(c.mensagem ?? '') ? 'o carregador recusou' : null);
    // A linha só é gravada depois que o carregador responde.
    const op: OperacaoEvento = {
      tipo: 'comando', ...def, origem: c.usuario?.id ? 'pessoas' : c.status === 'evento' ? 'painel' : 'sistema', quem: c.usuario,
      em, confirmado_em: recusado ? null : em, recusado,
    };
    out.push({
      id: `cve:${c.id}`, em, fim_em: em, equipamento, categoria: 'comando', titulo: def.nome, etiqueta: null, origem: 'Sistema', confirmacao: null,
      criticidade: null, linha_do_tempo: [], resumo: null, chamado: null, marcador: 'neutro', oscilografia_id: null, operacoes: [op],
    });
  }
  return out;
}
