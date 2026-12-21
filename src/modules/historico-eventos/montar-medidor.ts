/**
 * Ultrapassagem da demanda contratada no medidor da concessionária (NEXON-246). Intervalos seguidos
 * acima da tolerância viram um evento só, com um passo por intervalo. Função pura.
 */
import { TOLERANCIA, janelaTxt, kwComSinal, type Contratadas, type Janela } from '../equipamentos-dados/services/ssu-medidor.util';
import type { EventoHistorico } from './historico-eventos.types';
import { numeroBR } from './traducao';

export function montarEventosMedidor(fonteId: string, grupos: Janela[][], contr: Contratadas, equipamento: EventoHistorico['equipamento'], agora = Date.now()): EventoHistorico[] {
  return grupos.map((g) => {
    const sentido = g[0].kw > 0 ? 'carga' : 'geracao';
    const nome = sentido === 'carga' ? 'carga' : 'geração';
    const maior = g.reduce((a, j) => (Math.abs(j.kw) > Math.abs(a.kw) ? j : a));
    const ult = g[g.length - 1];
    // Ativa enquanto não fecha um intervalo dentro do limite.
    const ativa = agora - ult.fim < 16 * 60_000;
    return {
      // id pela fonte da leitura: o medidor do unifilar e o gateway dele não repetem o evento na tela geral
      id: `ultrapassagem:${fonteId}:${g[0].fim}`,
      em: new Date(g[0].fim).toISOString(),
      fim_em: ativa ? null : new Date(ult.fim).toISOString(),
      equipamento,
      categoria: 'alarme',
      titulo: `Ultrapassagem da demanda de ${nome} · ${kwComSinal(maior.kw)} kW`,
      etiqueta: { texto: 'Alarme', tom: 'erro' },
      origem: 'Medidor da concessionária',
      confirmacao: null,
      criticidade: 'alta',
      linha_do_tempo: g.map((j) => ({ em: new Date(j.fim).toISOString(), texto: `Intervalo ${janelaTxt(j.ini, j.fim)} · média ${kwComSinal(j.kw)} kW`, tom: 'erro' as const })),
      resumo: [
        { rotulo: `Demanda contratada de ${nome}`, valor: `${numeroBR(contr[sentido] ?? 0, 0)} kW` },
        { rotulo: 'Tolerância', valor: `${numeroBR(TOLERANCIA[sentido] * 100, 0)}%` },
        { rotulo: 'Intervalos acima', valor: String(g.length) },
      ],
      chamado: null,
      marcador: 'erro',
      oscilografia_id: null,
      pontos: [sentido === 'carga' ? 'ultrapassagem_consumo' : 'ultrapassagem_geracao'],
    };
  });
}
