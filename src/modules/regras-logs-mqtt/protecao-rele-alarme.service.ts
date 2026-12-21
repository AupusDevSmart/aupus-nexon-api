import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '@/core';

/** Chave do advisory lock deste tick (única entre os serviços com tick). */
const LOCK_KEY = 71_205_001;
/** Leitura do relé mais velha que isso não decide nada (relé/TON offline ≠ proteção normalizou). */
const FRESCO_MS = 5 * 60_000;

/**
 * Funções de proteção pelas bandeirolas que o relé publica (URP6000: f27a, f51n, f86, fba…).
 * Fase no sufixo (a/b/c/n). Mesma tabela da ficha do DJ (DisjuntorSheet.tsx, PROTECOES).
 */
const PROTECOES: Array<{ re: RegExp; codigo: string; nome: string; severidade: 'ALTA' | 'CRITICA' }> = [
  { re: /^f27([abcn])?$/, codigo: '27', nome: 'Subtensão (27)', severidade: 'CRITICA' },
  { re: /^f59([abcn])?$/, codigo: '59', nome: 'Sobretensão (59)', severidade: 'CRITICA' },
  { re: /^f50([abcn])?$/, codigo: '50', nome: 'Sobrecorrente instantânea (50)', severidade: 'CRITICA' },
  { re: /^f51([abcn])?$/, codigo: '51', nome: 'Sobrecorrente temporizada (51)', severidade: 'CRITICA' },
  { re: /^f67([abcn])?$/, codigo: '67', nome: 'Sobrecorrente direcional (67)', severidade: 'CRITICA' },
  { re: /^f32([abcn])?$/, codigo: '32', nome: 'Potência direcional (32)', severidade: 'CRITICA' },
  { re: /^f46()$/, codigo: '46', nome: 'Desequilíbrio de corrente (46)', severidade: 'CRITICA' },
  { re: /^f47()$/, codigo: '47', nome: 'Sequência de fase (47)', severidade: 'CRITICA' },
  { re: /^f78()$/, codigo: '78', nome: 'Salto vetorial (78)', severidade: 'CRITICA' },
  { re: /^f87t?([abcn])?$/, codigo: '87t', nome: 'Diferencial do transformador (87T)', severidade: 'CRITICA' },
  { re: /^f81()$/, codigo: '81', nome: 'Frequência (81)', severidade: 'CRITICA' },
  { re: /^f86()$/, codigo: '86', nome: 'Bloqueio por selo de trip (86)', severidade: 'CRITICA' },
  { re: /^fba()$/, codigo: 'fba', nome: 'Falha da bobina de abertura', severidade: 'ALTA' },
];

export interface ProtecaoAtiva { codigo: string; nome: string; severidade: 'ALTA' | 'CRITICA'; fases: string[] }

/** Proteções atuadas numa telemetria de relé. `lib_86 = 0` (RL2 caído) = 86 do painel BLOQUEADO. */
export function protecoesAtivas(d: Record<string, unknown> | null | undefined): Map<string, ProtecaoAtiva> {
  const out = new Map<string, ProtecaoAtiva>();
  if (!d) return out;
  if (d.lib_86 != null && !Number(d.lib_86)) {
    out.set('86_painel', { codigo: '86_painel', nome: 'Bloqueio por selo de trip (86)', severidade: 'CRITICA', fases: [] });
  }
  for (const [k, v] of Object.entries(d)) {
    if (!Number(v)) continue;
    for (const p of PROTECOES) {
      const m = p.re.exec(k);
      if (!m) continue;
      const a = out.get(p.codigo) ?? { codigo: p.codigo, nome: p.nome, severidade: p.severidade, fases: [] };
      if (m[1]) a.fases.push(m[1].toUpperCase());
      out.set(p.codigo, a);
      break;
    }
  }
  for (const a of out.values()) a.fases.sort();
  return out;
}

/** Algum campo de proteção na telemetria? (separa relé de proteção de qualquer outro equipamento) */
export function ehTelemetriaDeRele(d: Record<string, unknown> | null | undefined): boolean {
  if (!d) return false;
  return Object.keys(d).some((k) => k === 'lib_86' || PROTECOES.some((p) => p.re.test(k)));
}

interface Aberto { id: string; snapshot: Record<string, any> }

/**
 * Alarmes de PROTEÇÃO ATUADA do relé (pedido 07/12, GYN COMERCIO): cada função atuada
 * (bandeirola do relé, ou 86 do painel pelo RL2) vira uma linha em logs_mqtt
 * (tipo 'alerta', dados_snapshot.kind = 'protecao_rele', .codigo) — aparece em "Alarmes ativos"
 * como os demais. Um aberto por relé e função; resolve sozinho quando a bandeirola volta a 0
 * (reset). Leitura velha não abre nem resolve. NÃO notifica (nenhum envio WhatsApp/e-mail).
 */
@Injectable()
export class ProtecaoReleAlarmeService {
  private readonly logger = new Logger('ProtecaoReleAlarme');
  private rodando = false;

  constructor(private readonly prisma: PrismaService, @Optional() private readonly events?: EventEmitter2) {}

  @Interval(30_000)
  async tick() {
    if (this.rodando || process.env.PROTECAO_RELE_ALARME === 'off') return;
    this.rodando = true;
    try {
      // Lock de TRANSAÇÃO: lock de sessão pegava numa conexão do pool e o unlock ia em outra →
      // ficava preso para sempre e o tick só rodava quando caía na mesma conexão (86 de 14/12 não alarmou).
      await this.prisma.$transaction(async (tx) => {
        const lock = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(${LOCK_KEY}) AS ok`;
        if (lock[0]?.ok) await this.avaliarTodos();
      }, { timeout: 60_000, maxWait: 10_000 });
    } catch (e: any) {
      this.logger.warn(`[protecao-rele] tick: ${e?.message ?? e}`);
    } finally {
      this.rodando = false;
    }
  }

  async avaliarTodos(agora = Date.now()) {
    // Última leitura de cada equipamento que publicou campo de proteção na última hora.
    const rows = await this.prisma.$queryRaw<Array<{ id: string; nome: string | null; ts: Date; dados: any }>>`
      SELECT DISTINCT ON (d.equipamento_id) TRIM(d.equipamento_id) AS id, e.nome, d.timestamp_dados AS ts, d.dados
      FROM equipamentos_dados d
      JOIN equipamentos e ON e.id = d.equipamento_id AND e.deleted_at IS NULL
      WHERE d.timestamp_dados > (now() AT TIME ZONE 'UTC') - interval '60 minutes'
        AND (d.dados ? 'lib_86' OR d.dados ? 'f86' OR d.dados ? 'f27a' OR d.dados ? 'f51a' OR d.dados ? 'f50a')
      ORDER BY d.equipamento_id, d.timestamp_dados DESC`;
    if (!rows.length) return;
    const abertos = await this.abertos();
    for (const r of rows) {
      try {
        const ts = r.ts instanceof Date ? r.ts.getTime() : new Date(`${String(r.ts).replace(' ', 'T')}Z`).getTime();
        if (!Number.isFinite(ts) || agora - ts > FRESCO_MS) continue; // velha: não decide
        if (!ehTelemetriaDeRele(r.dados)) continue;
        await this.avaliar(r.id, r.nome?.trim() || 'Relé', r.dados, abertos);
      } catch (e: any) {
        this.logger.warn(`[protecao-rele] ${r.id}: ${e?.message ?? e}`);
      }
    }
  }

  private async avaliar(id: string, nome: string, dados: Record<string, unknown>, abertos: Map<string, Aberto>) {
    const ativas = protecoesAtivas(dados);
    for (const p of ativas.values()) {
      if (abertos.has(`${id}|${p.codigo}`)) continue;
      const fases = p.fases.length ? ` (fase${p.fases.length > 1 ? 's' : ''} ${p.fases.join(', ')})` : '';
      const txt = p.codigo === '86_painel' ? 'BLOQUEADO' : 'atuada';
      await this.prisma.logs_mqtt.create({
        data: {
          tipo: 'alerta', equipamento_id: id, severidade: p.severidade,
          mensagem: `${nome}: ${p.nome} ${txt}${fases}`.slice(0, 500),
          dados_snapshot: { kind: 'protecao_rele', codigo: p.codigo, fases: p.fases, desde: new Date().toISOString() } as any,
        },
      });
      this.logger.warn(`[protecao-rele] alarme aberto: ${nome} ${p.nome}${fases}`);
      // Proteção atuou → o relé gravou oscilografia: avisa quem baixa (rele-oscilografia).
      this.events?.emit('rele.protecao_atuada', { releId: id, codigo: p.codigo });
    }
    for (const [chave, a] of abertos) {
      const [eq, codigo] = chave.split('|');
      if (eq !== id || ativas.has(codigo)) continue;
      const snap = { ...a.snapshot, normalizado_em: new Date().toISOString(), normalizado_por: 'Bandeirola normalizou (reset do relé)' };
      await this.prisma.$executeRaw`
        UPDATE logs_mqtt SET resolvido_em = now(), dados_snapshot = ${JSON.stringify(snap)}::jsonb WHERE id = ${a.id}::bpchar`;
      this.logger.log(`[protecao-rele] resolvido: ${nome} ${codigo}`);
    }
  }

  private async abertos(): Promise<Map<string, Aberto>> {
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT TRIM(id) AS id, TRIM(equipamento_id) AS equipamento_id, dados_snapshot
      FROM logs_mqtt
      WHERE tipo = 'alerta' AND resolvido_em IS NULL AND (dados_snapshot->>'kind') = 'protecao_rele'`;
    return new Map(rows.map((r) => [`${r.equipamento_id}|${r.dados_snapshot?.codigo}`, { id: r.id, snapshot: r.dados_snapshot ?? {} }]));
  }
}
