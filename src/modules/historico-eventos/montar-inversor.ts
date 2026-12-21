/**
 * Inversor → eventos do histórico (NEXON-203).
 * - Ajuste (setpoint/liga-desliga): "Limite de potência · 100 % → 80 %". Tentativas do mesmo
 *   pedido = um evento. Confirmado = a TON gravou e devolveu o valor (ack ok).
 * - Falha/alarme do inversor (estado lido na telemetria): criticidade, duração, chamado aberto e
 *   geração perdida estimada (kWh e R$ quando a pessoa pode ver valores).
 * Funções puras.
 */
import type { Ator, EventoHistorico } from './historico-eventos.types';
import { origemDoAtor } from './operacao';
import { nomeDoAtor, numeroBR, semJargao, textoDuracao } from './traducao';

export interface CmdInversor {
  id: string;
  created_at: Date;
  status: string | null;
  semantico: string | null;
  tecnico: string | null;
  mensagem: string | null;
  usuario: Ator | null;
}

export interface FalhaInversor {
  ini: Date;
  fim: Date | null;
  /** 'falha' (Fault) ou 'alarme' (Alarm Run: gera com restrição). */
  tipo: 'falha' | 'alarme';
  perdaKwh: number | null;
  perdaReais: number | null;
  chamado: EventoHistorico['chamado'];
}

export interface CtxInversor {
  equipamento: EventoHistorico['equipamento'];
  viewerAupus: boolean;
}

const iso = (d: Date | string) => new Date(d).toISOString();
const ms = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : NaN);

/** "Inversor 1 · Limite de potência = 80 %" → { rotulo: 'Limite de potência', valor: '80 %' }. */
export function partesAjuste(semantico: string | null | undefined, nomeEq: string): { rotulo: string; valor: string | null } {
  let s = String(semantico ?? '').trim();
  if (nomeEq && s.toLowerCase().startsWith(nomeEq.toLowerCase())) s = s.slice(nomeEq.length);
  s = s.replace(/^[\s·:-]+/, '');
  const m = /^(.*?)\s*=\s*(.+)$/.exec(s);
  if (m) return { rotulo: m[1].trim(), valor: m[2].trim() };
  return { rotulo: s, valor: null };
}

/** id do ajuste no texto técnico ("setpoint dev@1/sp_p_pct=800" → "sp_p_pct"). */
const idAjuste = (tecnico: string | null) => /\/([a-z0-9_]+)=/i.exec(tecnico ?? '')?.[1] ?? null;

/** Ponto de Comandos do inversor (catálogo) que o ajuste representa. */
export function pontoDoAjuste(tecnico: string | null, rotulo: string): string {
  const s = `${idAjuste(tecnico) ?? ''} ${rotulo}`.toLowerCase();
  if (/reativ|fator de pot|q_pct|sp_q|sp_fp/.test(s)) return 'cmd_fp_reativo';
  if (/limite|p_pct|pot[êe]ncia ativa/.test(s)) return 'cmd_limite_potencia';
  return 'cmd_liga_desliga';
}

export function montarEventosInversor(cmds: CmdInversor[], falhas: FalhaInversor[], ctx: CtxInversor): EventoHistorico[] {
  const out: EventoHistorico[] = [];
  const asc = [...cmds].sort((a, b) => ms(a.created_at) - ms(b.created_at));
  const ultimoValor = new Map<string, string>();

  // agrupa tentativas do mesmo pedido (mesmo ajuste e valor, mesma pessoa, < 90 s)
  const grupos: CmdInversor[][] = [];
  for (const c of asc) {
    const g = grupos[grupos.length - 1];
    const u = g?.[g.length - 1];
    if (u && u.semantico === c.semantico && (u.usuario?.id ?? null) === (c.usuario?.id ?? null) && ms(c.created_at) - ms(u.created_at) <= 90_000 && u.status !== 'ok') g.push(c);
    else grupos.push([c]);
  }

  for (const g of grupos) {
    const p = g[0];
    const ult = g[g.length - 1];
    const { rotulo, valor } = partesAjuste(p.semantico, ctx.equipamento.nome);
    const rot = semJargao(rotulo) ?? 'Ajuste do inversor';
    const chave = idAjuste(p.tecnico) ?? rot;
    const antes = ultimoValor.get(chave) ?? null;
    const ok = ult.status === 'ok' || ult.status === 'duplicate';
    if (ok && valor) ultimoValor.set(chave, valor);
    const quem = nomeDoAtor(p.usuario, ctx.viewerAupus) ?? 'Sistema';
    const titulo = valor ? `${rot} · ${antes ? `${antes} → ${valor}` : valor}` : rot;
    const ev: EventoHistorico = {
      id: `inv:${p.id}`,
      em: iso(p.created_at),
      fim_em: iso(ult.created_at),
      equipamento: ctx.equipamento,
      categoria: 'comando',
      titulo,
      etiqueta: null,
      origem: quem,
      confirmacao: ok ? 'confirmado' : 'sem_confirmacao',
      criticidade: null,
      linha_do_tempo: [{ em: iso(p.created_at), texto: valor ? `Comando enviado: ${rot} = ${valor}` : 'Comando enviado', quem }],
      resumo: null,
      chamado: null,
      marcador: 'neutro',
      oscilografia_id: null,
    };
    const op: NonNullable<EventoHistorico['operacoes']>[number] = {
      tipo: 'comando', ponto: pontoDoAjuste(p.tecnico, rot), origem: origemDoAtor(p.usuario), quem: p.usuario, em: iso(p.created_at),
      frase: valor ? `mudar ${rot} para ${valor}` : rot.toLowerCase(), nome: valor ? `${rot} ${valor}` : rot, confirmado_em: ok ? iso(ult.created_at) : null,
    };
    ev.operacoes = [op];
    for (const r of g.slice(1)) ev.linha_do_tempo.push({ em: iso(r.created_at), texto: 'Sem resposta · comando reenviado', tom: 'alerta' });
    if (ult.status === 'bloqueado') {
      ev.confirmacao = null;
      op.recusado = 'comando bloqueado';
      ev.etiqueta = { texto: 'Não executado · comando bloqueado', tom: 'erro' };
      ev.linha_do_tempo.push({ em: iso(ult.created_at), texto: 'Não executado: comando bloqueado', tom: 'erro' });
    } else if (ok) {
      ev.linha_do_tempo.push({ em: iso(ult.created_at), texto: valor ? `Inversor confirmou ${valor}` : 'Inversor confirmou', tom: 'ok' });
    } else if (ult.status === 'error') {
      op.recusado = 'o inversor recusou';
      ev.etiqueta = { texto: 'Não executado · o inversor recusou', tom: 'erro' };
      ev.linha_do_tempo.push({ em: iso(ult.created_at), texto: 'O inversor recusou o ajuste', tom: 'erro' });
    } else {
      ev.linha_do_tempo.push({ em: iso(ult.created_at), texto: 'Sem resposta do inversor', tom: 'alerta' });
    }
    out.push(ev);
  }

  for (const f of falhas) {
    const falha = f.tipo === 'falha';
    const titulo = falha ? 'Falha no inversor' : 'Alarme no inversor';
    const ev: EventoHistorico = {
      id: `invf:${ctx.equipamento.id}:${ms(f.ini)}`,
      em: iso(f.ini),
      fim_em: f.fim ? iso(f.fim) : null,
      equipamento: ctx.equipamento,
      categoria: 'alarme',
      titulo,
      etiqueta: null,
      origem: 'Alarme do inversor',
      confirmacao: null,
      criticidade: falha ? 'alta' : 'media',
      linha_do_tempo: [{ em: iso(f.ini), texto: falha ? 'Inversor parou de gerar por falha' : 'Inversor gerando com alarme', tom: falha ? 'erro' : 'alerta' }],
      resumo: null,
      chamado: f.chamado,
      marcador: 'neutro',
      oscilografia_id: null,
      pontos: falha ? ['inversor_falha'] : [],
    };
    if (f.chamado) ev.linha_do_tempo.push({ em: iso(f.ini), texto: `Chamado aberto${f.chamado.numero ? ` nº ${f.chamado.numero}` : ''}` });
    if (f.fim) {
      const dur = textoDuracao(ms(f.fim) - ms(f.ini));
      ev.etiqueta = { texto: `Normalizado · ${dur}`, tom: 'ok' };
      ev.linha_do_tempo.push({ em: iso(f.fim), texto: falha ? 'Inversor voltou a gerar' : 'Alarme normalizado', tom: 'ok' });
    } else ev.etiqueta = { texto: 'Em andamento', tom: falha ? 'erro' : 'alerta' };
    const resumo: NonNullable<EventoHistorico['resumo']> = [];
    if (f.fim) resumo.push({ rotulo: 'Duração', valor: textoDuracao(ms(f.fim) - ms(f.ini)) });
    if (f.perdaKwh != null && f.perdaKwh > 0) resumo.push({ rotulo: 'Geração perdida (estimada)', valor: `${numeroBR(f.perdaKwh, 1)} kWh` });
    if (f.perdaReais != null && f.perdaReais > 0) resumo.push({ rotulo: 'Valor perdido (estimado)', valor: `R$ ${numeroBR(f.perdaReais, 2)}` });
    ev.resumo = resumo.length ? resumo : null;
    out.push(ev);
  }
  return out.sort((a, b) => ms(b.em) - ms(a.em));
}
