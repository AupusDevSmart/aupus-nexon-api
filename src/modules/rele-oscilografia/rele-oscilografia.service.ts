import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { OnEvent } from '@nestjs/event-emitter';
import { randomBytes } from 'crypto';
import { PrismaService, PermissionScopeService, ScopedUser } from '@/core';
import { isGlobal, papelCanonico } from '@/core/modules/auth/papeis';
import { MqttService } from '../../shared/mqtt/mqtt.service';
import { EquipamentosCmdService } from '../equipamentos-cmd/equipamentos-cmd.service';
import { colunasRevisaoPresentes, temColunasRevisao } from './colunas-revisao';
import { carimboDe, carimboPlausivel, decodificar, msDoCarimbo, palavras, type OscCfg, type Telemetria } from './osc-decoder';

/**
 * Oscilografia de relé (URP6000 primeiro). Doc: docs/IOT-RELE-OSCILOGRAFIA.md
 *
 * Fluxo: "osc lista <addr>" na TON → <base>/osc {osc:"lista"} com o carimbo de cada gravação na
 * memória do relé → o que não está no banco vira linha `pendente` → "osc ler <addr> <idx>" uma por
 * vez → pedaços {osc:"dados"} em hex → {osc:"fim"} com a soma → confere cobertura, soma e o carimbo
 * (a memória do relé gira: o idx pode ter mudado entre a lista e o download) → grava o BRUTO.
 * Decodificação (escala, bits, fasores) e COMTRADE saem do bruto na hora da consulta.
 *
 * ⚠️ RBAC: toda rota pública passa por assertEntityInScope no DJ/relé.
 */

export interface Rele {
  releId: string;
  djId: string | null;
  nome: string;
  dev: string;
  addr: number;
  catalogId: string | null;
  tonId: string;
  tonNome: string;
  cfg: OscCfg & Record<string, any>;
}
export interface ListaItem { idx: number; ok: boolean; carimbo: number }
/** Resultado de `baixarMaisNova` (rotas /oscilografias e gatilho do trip). */
export interface MaisNova {
  rowId: string;
  /** Status de download (pendente | baixando | completa | erro). */
  status: string;
  /** Linha criada por esta lista (gravação que o NexON ainda não tinha). */
  criada: boolean;
  /** `ts_inicio` (hora de parede do relé) da gravação. */
  tsInicio: Date | null;
  /** Revisão (colunas do A): para o status da tela. */
  vistaEm?: Date | null;
  analisadaEm?: Date | null;
  /** O relé já estava baixando outra: devolve a que está em curso, sem listar. */
  ocupado?: boolean;
}
interface Download {
  rowId: string;
  idx: number;
  carimbo: number;
  regs: number;
  buf: Buffer;
  coberto: Uint8Array;
  job: number | null;
  ultimoMovimento: number;
  rodadas: number;
  ultimoPct: number;
}
interface Fila {
  rele: Rele;
  pendentes: string[];
  atual: Download | null;
  esperaLista: Array<(itens: ListaItem[] | null) => void>;
  semSuporteAte: number;
  /** Linha que `proximo` está começando (marcada antes de qualquer await: um `osc ler` por idx). */
  iniciando: string | null;
  /** `osc lista` já enviado e esperando a resposta: quem pedir agora espera a mesma. */
  listando: { espera: Promise<ListaItem[] | null>; falhou: boolean } | null;
  /** Acerto do relógio pedido com download em curso: sai quando a fila esvaziar (TON responde osc_ocupada antes). */
  relogioPendente?: { user?: ScopedUser } | null;
}

const ESPERA_LISTA_MS = 90_000;
const PARADO_MS = 120_000;
// Busca é por EVENTO (proteção atuou → baixa ~1 min depois) ou pelo botão "Baixar do relé".
// A varredura periódica só pega o que não vira alarme (partida sem trip, disparo pelo painel).
const AUTO_MS = Math.max(1, Number(process.env.RELE_OSC_VARREDURA_H) || 6) * 3600_000;
const POS_EVENTO_MS = 60_000; // o relé termina de gravar os ciclos pós-falta antes de listar
const MAX_TENTATIVAS = 3;
/** Varredura de linhas presas em `baixando` (API caiu/reiniciou no meio do download). */
const VARREDURA_MS = 5 * 60_000;
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A promessa ou null depois de `ms` (sem segurar o processo). */
function comPrazo<T>(p: Promise<T | null>, ms: number): Promise<T | null> {
  let t: NodeJS.Timeout | undefined;
  const limite = new Promise<null>((res) => { t = setTimeout(() => res(null), Math.max(0, ms)); t.unref?.(); });
  return Promise.race([p, limite]).finally(() => clearTimeout(t));
}

@Injectable()
export class ReleOscilografiaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('ReleOscilografia');
  private readonly filas = new Map<string, Fila>();             // releId → fila
  private readonly porTon = new Map<string, { em: number; rele: Rele | null }>(); // `${ton}|${dev}|${addr}`
  private ultimoAuto = 0;
  private readonly aposEvento = new Map<string, NodeJS.Timeout>(); // releId → busca agendada
  private ultimaVarredura = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: PermissionScopeService,
    private readonly mqtt: MqttService,
    private readonly cmd: EquipamentosCmdService,
  ) {}

  onModuleInit() {
    this.mqtt.setOscHook((tonId, dados) => this.receber(tonId, dados));
    void temColunasRevisao(this.prisma);
    // Download interrompido por restart da API fica 'baixando' sem dono → volta para a fila.
    this.prisma.$executeRaw`UPDATE rele_oscilografias SET status = 'pendente', updated_at = now() WHERE status = 'baixando'`
      .catch((e: Error) => this.logger.warn(`[osc] boot: ${e.message}`));
  }
  onModuleDestroy() {
    for (const f of this.filas.values()) f.esperaLista.splice(0).forEach((r) => r(null));
    for (const t of this.aposEvento.values()) clearTimeout(t);
    this.aposEvento.clear();
  }

  /**
   * Proteção do relé atuou (alarme aberto pelo ProtecaoReleAlarmeService) → lista a memória ~1 min
   * depois e baixa o que for novo. Várias funções atuando juntas (59 A/B/C…) viram uma busca só.
   */
  @OnEvent('rele.protecao_atuada')
  aoAtuarProtecao(ev: { releId?: string; codigo?: string }) {
    const releId = String(ev?.releId ?? '').trim();
    if (!releId || this.aposEvento.has(releId) || process.env.RELE_OSC_AUTO === 'off') return;
    this.aposEvento.set(releId, setTimeout(() => {
      this.aposEvento.delete(releId);
      this.buscarAposEvento(releId).catch((e) => this.logger.warn(`[osc] busca pós-evento ${releId}: ${(e as Error).message}`));
    }, POS_EVENTO_MS));
  }

  private async buscarAposEvento(releId: string) {
    if (!this.mqtt.isConnected()) return;
    const rele = await this.resolver(releId).catch(() => null);
    if (!rele) return;                                   // relé sem oscilografia no catálogo
    const f = this.fila(rele);
    if (f.atual) return;                                 // já baixando: a fila segue sozinha
    this.logger.log(`[osc] ${rele.nome}: proteção atuou — lendo a memória do relé`);
    const itens = await this.listar(f, undefined, true);
    if (itens === null) this.logger.warn(`[osc] ${rele.nome}: a TON não devolveu a lista em 90 s`);
  }

  // ------------------------------------------------------------------ resolução
  /** DJ ou relé → relé com oscilografia no catálogo + TON que o lê. null = sem oscilografia. */
  async resolver(equipamentoId: string): Promise<Rele | null> {
    const id = equipamentoId.trim();
    const comps = await this.prisma.$queryRaw<Array<{ id: string; projeto_id: string; props: any; equip: string | null }>>`
      SELECT TRIM(c.id) AS id, TRIM(c.projeto_id) AS projeto_id, c.props,
             TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) AS equip
      FROM iot_componentes c
      WHERE c.tipo = 'rele_protecao'
        AND (TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) = ${id}
             OR TRIM(c.props->>'disjuntor_equipamento_id') = ${id}
             OR TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) IN (
                  SELECT TRIM(v.fonte_equipamento_id) FROM iot_vinculos v
                  JOIN equipamento_pontos ep ON ep.id = v.equipamento_ponto_id
                  WHERE TRIM(ep.equipamento_id) = ${id} AND v.ativo = true AND v.deleted_at IS NULL
                    AND v.fonte_tipo IN ('modbus_bo', 'modbus_bi')))
      LIMIT 1`;
    const c = comps[0];
    if (!c?.equip) return null;
    return this.montarRele(c);
  }

  private async montarRele(c: { id: string; projeto_id: string; props: any; equip: string | null }): Promise<Rele | null> {
    const catalogId = String(c.props?.catalog_id ?? '').trim() || null;
    if (!catalogId) return null;
    const cat = await this.prisma.$queryRaw<Array<{ osc: any }>>`
      SELECT mapeamento->'oscilografia' AS osc FROM iot_device_modelos WHERE mapeamento->>'catalog_id' = ${catalogId} LIMIT 1`;
    const cfg = cat[0]?.osc;
    if (!cfg || typeof cfg !== 'object') return null;
    const addr = Number(c.props?.modbus_address);
    const dev = String(c.props?.name ?? '').trim();
    if (!(addr > 0) || !dev) return null;
    const ton = await this.tonDoComponente(c.projeto_id, c.id);
    if (!ton) return null;
    const eq = await this.prisma.equipamentos.findFirst({ where: { id: c.equip!, deleted_at: null }, select: { nome: true } });
    if (!eq) return null;
    const dj = String(c.props?.disjuntor_equipamento_id ?? '').trim() || null;
    return { releId: c.equip!, djId: dj, nome: eq.nome.trim(), dev, addr, catalogId, tonId: ton.id, tonNome: ton.nome, cfg };
  }

  /** BFS no diagrama até a TON (com equipamento) mais próxima — mesma regra do comando do relé. */
  private async tonDoComponente(projetoId: string, compId: string): Promise<{ id: string; nome: string } | null> {
    const [comps, conns] = await Promise.all([
      this.prisma.iot_componentes.findMany({ where: { projeto_id: projetoId }, select: { id: true, tipo: true, equipamento_id: true } }),
      this.prisma.iot_conexoes.findMany({ where: { projeto_id: projetoId }, select: { from_comp_id: true, to_comp_id: true } }),
    ]);
    const adj = new Map<string, string[]>();
    for (const cn of conns) {
      if (!cn.from_comp_id || !cn.to_comp_id) continue;
      const a = cn.from_comp_id.trim(), b = cn.to_comp_id.trim();
      (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
      (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
    }
    const byId = new Map(comps.map((x) => [x.id.trim(), x]));
    const vis = new Set([compId]);
    const fila = [compId];
    while (fila.length) {
      const cur = fila.shift()!;
      const comp = byId.get(cur);
      if (cur !== compId && comp && String(comp.tipo).toLowerCase().startsWith('ton') && comp.equipamento_id) {
        const t = await this.prisma.equipamentos.findFirst({ where: { id: comp.equipamento_id.trim(), deleted_at: null }, select: { id: true, nome: true } });
        if (t) return { id: t.id.trim(), nome: t.nome.trim() };
      }
      for (const nb of adj.get(cur) ?? []) if (!vis.has(nb)) { vis.add(nb); fila.push(nb); }
    }
    return null;
  }

  /** Mensagem da TON (dev + addr) → relé. Cache de 10 min. */
  private async releDaMensagem(tonId: string, dev: string, addr: number): Promise<Rele | null> {
    const k = `${tonId}|${dev}|${addr}`;
    const c = this.porTon.get(k);
    if (c && Date.now() - c.em < 10 * 60_000) return c.rele;
    const comps = await this.prisma.$queryRaw<Array<{ id: string; projeto_id: string; props: any; equip: string | null }>>`
      SELECT TRIM(c.id) AS id, TRIM(c.projeto_id) AS projeto_id, c.props,
             TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) AS equip
      FROM iot_componentes c
      WHERE c.tipo = 'rele_protecao' AND TRIM(c.props->>'name') = ${dev}
        AND (c.props->>'modbus_address')::int = ${addr}
        AND c.projeto_id IN (SELECT t.projeto_id FROM iot_componentes t WHERE TRIM(t.equipamento_id) = ${tonId})`;
    let rele: Rele | null = null;
    for (const comp of comps) {
      const r = comp.equip ? await this.montarRele(comp) : null;
      if (r && r.tonId === tonId) { rele = r; break; }
    }
    this.porTon.set(k, { em: Date.now(), rele });
    return rele;
  }

  private fila(rele: Rele): Fila {
    let f = this.filas.get(rele.releId);
    if (!f) { f = { rele, pendentes: [], atual: null, esperaLista: [], semSuporteAte: 0, iniciando: null, listando: null }; this.filas.set(rele.releId, f); }
    else f.rele = rele;
    return f;
  }

  // ------------------------------------------------------------------ MQTT
  async receber(tonId: string, d: any): Promise<void> {
    try {
      if (!d || typeof d !== 'object' || !d.osc) return;
      const rele = await this.releDaMensagem(tonId.trim(), String(d.dev ?? ''), Number(d.addr));
      if (!rele) { this.logger.warn(`[osc] ${tonId}: ${d.dev}@${d.addr} não casa com relé com oscilografia`); return; }
      const f = this.fila(rele);
      if (d.osc === 'lista') return void (await this.receberLista(f, d));
      if (d.osc === 'inicio') { if (f.atual && Number(d.idx) === f.atual.idx) { f.atual.job = Number(d.job); f.atual.ultimoMovimento = Date.now(); } return; }
      if (d.osc === 'dados') return void this.receberDados(f, d);
      if (d.osc === 'fim') return void (await this.receberFim(f, d));
      if (d.osc === 'erro') return void (await this.receberErro(f, d));
    } catch (e) {
      this.logger.error(`[osc] falha ao tratar mensagem de ${tonId}: ${(e as Error).message}`);
    }
  }

  private async receberLista(f: Fila, d: any) {
    const itens: ListaItem[] = (Array.isArray(d.itens) ? d.itens : []).map((x: any[]) => ({
      idx: Number(x[0]), ok: Number(x[1]) === 1, carimbo: carimboDe(Number(x[2]) || 0, Number(x[3]) || 0, Number(x[4]) || 0),
    }));
    this.logger.log(`[osc] ${f.rele.nome}: lista qtd=${d.qtd} hab=${d.hab} trip=${d.trip} part=${d.part} — ${itens.filter((i) => i.ok).length} lidas`);
    // Grava a config de disparo e a quantidade (diagnóstico na tela/doc).
    this.ultimaLista.set(f.rele.releId, { em: new Date().toISOString(), qtd: Number(d.qtd), hab: Number(d.hab), trip: Number(d.trip), part: Number(d.part), itens });
    const novas: Array<{ id: string; carimbo: number }> = [];
    // Marco "baixar a partir de" (rele_oscilografia_config): gravação mais antiga não vira linha nova.
    const desde = (await this.prisma.$queryRaw<Array<{ d: Date | null }>>`
      SELECT baixar_desde AS d FROM rele_oscilografia_config WHERE rele_equipamento_id = ${f.rele.releId}::bpchar`
      .catch(() => []))[0]?.d ?? null;
    for (const it of itens) {
      if (!it.ok || it.carimbo === 0 || it.carimbo >= 0xffffffffffff) continue;
      // Linha nova só para TRIP QUE ATUOU: depois do marco "baixar a partir de", com alerta de
      // proteção do relé perto da hora dela E o DJ passando de fechado para aberto. Registro avulso
      // (partida, teste) ou proteção atuando com o DJ já aberto não vira linha.
      const existe = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM rele_oscilografias WHERE rele_equipamento_id = ${f.rele.releId}::bpchar AND carimbo = ${BigInt(it.carimbo)}`;
      if (!existe.length) {
        const h = this.horaDe(f.rele, it.carimbo);
        if (desde && h && h.getTime() < desde.getTime()) continue;
        if (!(await this.temTripPerto(f.rele, h))) continue;
        if (!(await this.djAbriuPerto(f.rele, h))) continue;
      }
      const rows = await this.prisma.$queryRaw<Array<{ id: string; status: string; tentativas: number }>>`
        INSERT INTO rele_oscilografias (id, rele_equipamento_id, ton_equipamento_id, device, addr, catalog_id, carimbo, ts_inicio, idx, regs, status)
        VALUES (${randomBytes(13).toString('hex')}, ${f.rele.releId}, ${f.rele.tonId}, ${f.rele.dev}, ${f.rele.addr}, ${f.rele.catalogId},
                ${BigInt(it.carimbo)}, ${this.horaDe(f.rele, it.carimbo)}::timestamp, ${it.idx},
                ${Number(f.rele.cfg.regs) || 12288}, 'pendente')
        ON CONFLICT (rele_equipamento_id, carimbo) DO UPDATE SET idx = EXCLUDED.idx, updated_at = now()
        RETURNING TRIM(id) AS id, status, tentativas`;
      const r = rows[0];
      if (r && r.status !== 'completa' && r.status !== 'baixando' && r.tentativas < MAX_TENTATIVAS && !f.pendentes.includes(r.id) && f.atual?.rowId !== r.id && f.iniciando !== r.id) {
        novas.push({ id: r.id, carimbo: it.carimbo });
      }
    }
    // Lista cobriu a memória inteira: pendente que não aparece mais saiu do relé (posição reaproveitada).
    const lidas = itens.filter((i) => i.ok && i.carimbo > 0 && i.carimbo < 0xffffffffffff);
    if (Number(d.qtd) > 0 && lidas.length >= Number(d.qtd)) {
      const vivos = lidas.map((i) => BigInt(i.carimbo));
      await this.prisma.$executeRaw`
        UPDATE rele_oscilografias SET status = 'erro', erro = 'Não está mais na memória do relé (posição reaproveitada por gravação nova)', updated_at = now()
        WHERE rele_equipamento_id = ${f.rele.releId}::bpchar AND status = 'pendente' AND NOT (carimbo = ANY(${vivos}::bigint[]))`;
    }
    // Mais nova primeiro (maior carimbo), na frente do que já estava na fila: o trip de agora chega antes.
    // Ordena pela HORA decodificada: com bytes_invertidos o carimbo cru não segue a ordem do tempo.
    const inv = !!f.rele.cfg?.bytes_invertidos;
    novas.sort((a, b) => msDoCarimbo(b.carimbo, inv) - msDoCarimbo(a.carimbo, inv));
    f.pendentes.unshift(...novas.map((x) => x.id));
    f.esperaLista.splice(0).forEach((res) => res(itens));
    await this.proximo(f);
  }
  private readonly ultimaLista = new Map<string, any>();

  private receberDados(f: Fila, d: any) {
    const a = f.atual;
    if (!a || Number(d.idx) !== a.idx) return;
    if (a.job != null && d.job != null && Number(d.job) !== a.job) return;
    const off = Number(d.off), n = Number(d.n);
    const hex = String(d.hex ?? '');
    if (!(off >= 0) || !(n > 0) || hex.length !== n * 4 || off + n > a.regs) return;
    Buffer.from(hex, 'hex').copy(a.buf, off * 2);
    a.coberto.fill(1, off, off + n);
    a.ultimoMovimento = Date.now();
    // Progresso de 10 em 10 % na linha (lista /oscilografias). Coluna da revisão (SQL 2026-12-14e):
    // sem ela, ignora.
    const pct = this.progresso(a);
    if (pct >= a.ultimoPct + 10 && colunasRevisaoPresentes()) {
      a.ultimoPct = pct;
      this.prisma.$executeRaw`UPDATE rele_oscilografias SET progresso = ${Math.min(99, pct)} WHERE id = ${a.rowId}::bpchar AND status = 'baixando'`.catch(() => undefined);
    }
  }

  private progresso(a: Download): number {
    let k = 0;
    for (let i = 0; i < a.coberto.length; i++) k += a.coberto[i];
    return Math.round((k / a.regs) * 100);
  }

  private async receberFim(f: Fila, d: any) {
    const a = f.atual;
    if (!a || Number(d.idx) !== a.idx) return;
    const ini = Number(d.off) || 0, fim = Number(d.fim) || a.regs;
    // Soma da faixa pedida (mod 2^32), como a TON calcula.
    let soma = 0;
    for (let i = ini; i < fim; i++) soma = (soma + a.buf.readUInt16BE(i * 2)) >>> 0;
    const faixaOk = a.coberto.subarray(ini, fim).every((x) => x === 1);
    // Incompleta: guarda o que chegou (cada pedaço já veio com tamanho conferido) e pede só o que falta.
    // Completa com soma diferente: algum pedaço veio errado e não dá para saber qual — descarta a faixa.
    if (!faixaOk) this.logger.warn(`[osc] ${f.rele.nome} idx ${a.idx}: faixa ${ini}-${fim} incompleta — pede só o que falta`);
    else if (soma !== (Number(d.soma) >>> 0)) {
      this.logger.warn(`[osc] ${f.rele.nome} idx ${a.idx}: faixa ${ini}-${fim} com soma diferente — pede de novo`);
      a.coberto.fill(0, ini, fim);
    }
    const falta = a.coberto.indexOf(0);
    if (falta >= 0) {
      if (++a.rodadas > 4) return void (await this.falhar(f, 'pedaços perdidos no caminho (4 rodadas)'));
      let n = 0;
      while (falta + n < a.regs && a.coberto[falta + n] === 0) n++;
      await this.pedirLer(f, a, falta, n);
      return;
    }
    // Completa: confere a identidade (a memória do relé pode ter girado desde a lista).
    const w = palavras(a.buf.subarray(0, 6));
    const carimbo = carimboDe(w[0], w[1], w[2]);
    const somaTotal = palavras(a.buf).reduce((s, x) => (s + x) >>> 0, 0);
    if (carimbo !== a.carimbo) {
      this.logger.warn(`[osc] ${f.rele.nome}: idx ${a.idx} mudou de gravação (${a.carimbo} → ${carimbo}); guarda com o carimbo novo`);
      await this.prisma.$executeRaw`
        INSERT INTO rele_oscilografias (id, rele_equipamento_id, ton_equipamento_id, device, addr, catalog_id, carimbo, ts_inicio, idx, regs, status, dados, soma, baixada_em)
        VALUES (${randomBytes(13).toString('hex')}, ${f.rele.releId}, ${f.rele.tonId}, ${f.rele.dev}, ${f.rele.addr}, ${f.rele.catalogId},
                ${BigInt(carimbo)}, ${this.horaDe(f.rele, carimbo)}::timestamp, ${a.idx}, ${a.regs}, 'completa', ${a.buf}, ${BigInt(somaTotal)}, now())
        ON CONFLICT (rele_equipamento_id, carimbo) DO UPDATE SET dados = EXCLUDED.dados, soma = EXCLUDED.soma, status = 'completa', baixada_em = now(), updated_at = now()`;
      await this.prisma.$executeRaw`UPDATE rele_oscilografias SET status = 'pendente', updated_at = now() WHERE id = ${a.rowId}::bpchar AND status = 'baixando'`;
      await this.marcarMotivo(f.rele, carimbo);
    } else {
      await this.prisma.$executeRaw`
        UPDATE rele_oscilografias SET status = 'completa', dados = ${a.buf}, soma = ${BigInt(somaTotal)}, erro = NULL,
               baixada_em = now(), updated_at = now() WHERE id = ${a.rowId}::bpchar`;
      await this.marcarMotivo(f.rele, a.carimbo);
      this.logger.log(`[osc] ${f.rele.nome}: oscilografia idx ${a.idx} gravada (${a.regs} regs)`);
    }
    f.atual = null;
    await this.proximo(f);
  }

  private async receberErro(f: Fila, d: any) {
    if (d.tipo === 'lista') { f.esperaLista.splice(0).forEach((r) => r(null)); return; }
    if (f.atual && Number(d.idx) === f.atual.idx) await this.falhar(f, `TON: ${String(d.msg ?? 'erro')} (reg ${d.off})`);
  }

  private async falhar(f: Fila, msg: string) {
    const a = f.atual;
    f.atual = null;
    if (a) {
      await this.prisma.$executeRaw`
        UPDATE rele_oscilografias SET status = CASE WHEN tentativas >= ${MAX_TENTATIVAS} THEN 'erro' ELSE 'pendente' END,
               erro = ${msg.slice(0, 500)}, updated_at = now() WHERE id = ${a.rowId}::bpchar`;
      this.logger.warn(`[osc] ${f.rele.nome} idx ${a.idx}: ${msg}`);
    }
    await this.proximo(f);
  }

  /** Começa o próximo download da fila (um por relé por vez — a TON também só faz um). */
  private async proximo(f: Fila) {
    // `iniciando` é marcado antes do 1º await: duas chamadas juntas (fim da lista + pedido de
    // /oscilografias) nunca começam dois downloads nem pedem o mesmo idx duas vezes.
    if (f.atual || f.iniciando) return;
    while (f.pendentes.length) {
      const rowId = f.pendentes.shift()!;
      f.iniciando = rowId;
      let r: { idx: number | null; carimbo: bigint; regs: number; status: string } | undefined;
      try {
        r = (await this.prisma.$queryRaw<Array<{ idx: number | null; carimbo: bigint; regs: number; status: string }>>`
          SELECT idx, carimbo, regs, status FROM rele_oscilografias WHERE id = ${rowId}::bpchar`)[0];
      } catch (e) {
        f.iniciando = null;
        throw e;
      }
      if (!r || r.status === 'completa' || r.idx == null) { f.iniciando = null; continue; }
      const regs = r.regs || 12288;
      f.atual = {
        rowId, idx: r.idx, carimbo: Number(r.carimbo), regs, buf: Buffer.alloc(regs * 2), coberto: new Uint8Array(regs),
        job: null, ultimoMovimento: Date.now(), rodadas: 0, ultimoPct: 0,
      };
      f.iniciando = null;
      await this.prisma.$executeRaw`
        UPDATE rele_oscilografias SET status = 'baixando', tentativas = tentativas + 1, updated_at = now() WHERE id = ${rowId}::bpchar`;
      if (colunasRevisaoPresentes()) await this.prisma.$executeRaw`UPDATE rele_oscilografias SET progresso = 0 WHERE id = ${rowId}::bpchar`.catch(() => undefined);
      await this.pedirLer(f, f.atual, 0, regs);
      return;
    }
    // Fila vazia: se havia acerto de relógio esperando, sai agora.
    if (f.relogioPendente) {
      const p = f.relogioPendente;
      f.relogioPendente = null;
      await this.enviarRelogio(f, p.user).catch((e) => this.logger.warn(`[osc] ${f.rele.nome}: acerto do relógio falhou — ${(e as any)?.response?.message ?? (e as Error).message}`));
    }
  }

  /**
   * comandoTon de osc com recuperação de job órfão: se a TON responde osc_ocupada e o backend não
   * tem nada em curso que a justifique (ex.: API reiniciou no meio de um download — a TON segue
   * lendo sozinha), manda "osc cancelar" e repete uma vez.
   */
  private async comandoOsc(
    f: Fila,
    p: { cmd: string; rotulo: string; ackOk: RegExp; silencioso?: boolean },
    user: ScopedUser | undefined,
    temJobMeu: () => boolean,
  ) {
    const base = { equipamentoId: f.rele.releId, tonId: f.rele.tonId };
    try {
      return await this.cmd.comandoTon({ ...base, ...p }, user as any);
    } catch (e) {
      const m = String((e as any)?.response?.message ?? (e as Error).message);
      if (!/osc_ocupada/.test(m) || temJobMeu()) throw e;
      this.logger.warn(`[osc] ${f.rele.nome}: TON ocupada com job órfão — cancelando e repetindo "${p.cmd}"`);
      await this.cmd.comandoTon({ ...base, cmd: `osc cancelar ${f.rele.addr}`, rotulo: 'Oscilografia: cancelar leitura órfã', ackOk: /^osc_cancelada/, silencioso: true });
      return this.cmd.comandoTon({ ...base, ...p }, user as any);
    }
  }

  /** Hora de Brasília (UTC−3, sem horário de verão) nos campos que o relé espera. */
  private horaBrasilia(agora = new Date()) {
    const t = new Date(agora.getTime() - 3 * 3600_000);
    return { aa: t.getUTCFullYear() % 100, mm: t.getUTCMonth() + 1, dd: t.getUTCDate(), hh: t.getUTCHours(), mi: t.getUTCMinutes(), ss: t.getUTCSeconds() };
  }

  private async enviarRelogio(f: Fila, user?: ScopedUser) {
    const h = this.horaBrasilia();
    const cmd = `osc relogio ${f.rele.addr} ${h.aa} ${h.mm} ${h.dd} ${h.hh} ${h.mi} ${h.ss}`;
    const r = await this.comandoOsc(f, { cmd, rotulo: 'Oscilografia: acertar o relógio do relé (hora de Brasília)', ackOk: /^osc_relogio_ok/ }, user, () => !!(f.atual || f.iniciando || f.listando));
    this.logger.log(`[osc] ${f.rele.nome}: relógio acertado (${cmd})`);
    return r;
  }

  /**
   * Acerta o relógio do relé com a hora de Brasília (osc relogio: só os registradores 0790..0795,
   * não mexe em proteção nem saída). Com download em curso a TON recusaria: agenda para quando a
   * fila esvaziar. Só equipe Aupus.
   */
  async acertarRelogio(equipamentoId: string, user?: ScopedUser) {
    if (!isGlobal(papelCanonico(user?.role))) throw new ForbiddenException('Só a equipe Aupus acerta o relógio do relé.');
    const rele = await this.releDoUsuario(equipamentoId, user);
    const f = this.fila(rele);
    if (f.atual || f.iniciando || f.pendentes.length) {
      f.relogioPendente = { user };
      this.logger.log(`[osc] ${rele.nome}: acerto do relógio agendado para o fim do download`);
      return { agendado: true, motivo: 'Download em curso: o relógio é acertado assim que a fila esvaziar.' };
    }
    return { agendado: false, resultado: await this.enviarRelogio(f, user) };
  }

  private async pedirLer(f: Fila, a: Download, off: number, n: number) {
    a.ultimoMovimento = Date.now();
    a.job = null;
    const cmd = off === 0 && n === a.regs ? `osc ler ${f.rele.addr} ${a.idx}` : `osc ler ${f.rele.addr} ${a.idx} ${off} ${n}`;
    try {
      const r = await this.comandoOsc(f, { cmd, rotulo: 'Oscilografia: baixar', ackOk: /^osc_ler_iniciada/, silencioso: true }, undefined, () => !!f.listando);
      const m = /osc_ler_iniciada (\d+)/.exec(r.msg);
      if (m && f.atual === a) a.job = Number(m[1]);
    } catch (e) {
      if (f.atual === a) await this.falhar(f, `comando "${cmd}": ${(e as Error).message}`);
    }
  }

  /** Download sem novidade há 2 min: desiste deste (volta pendente) e segue a fila. */
  @Interval(30_000)
  async vigiar() {
    for (const f of this.filas.values()) {
      if (f.atual && Date.now() - f.atual.ultimoMovimento > PARADO_MS) await this.falhar(f, 'download parado (2 min sem pedaço novo)');
    }
    if (Date.now() - this.ultimaVarredura >= VARREDURA_MS) await this.varrerPresas(3);
    await this.auto().catch((e) => this.logger.warn(`[osc] auto: ${(e as Error).message}`));
  }

  /**
   * Varredura de segurança (padrão 6 h, RELE_OSC_VARREDURA_H): lista a memória dos relés com
   * oscilografia e baixa o que for novo — pega gravação que não abriu alarme (partida sem trip).
   * TON sem o firmware novo responde unknown_cmd → 6 h sem tentar. Desliga com RELE_OSC_AUTO=off.
   */
  private async auto() {
    if (process.env.RELE_OSC_AUTO === 'off' || Date.now() - this.ultimoAuto < AUTO_MS || !this.mqtt.isConnected()) return;
    this.ultimoAuto = Date.now();
    const rows = await this.prisma.$queryRaw<Array<{ equip: string }>>`
      SELECT DISTINCT TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) AS equip
      FROM iot_componentes c
      JOIN iot_device_modelos m ON m.mapeamento->>'catalog_id' = c.props->>'catalog_id' AND m.mapeamento ? 'oscilografia'
      WHERE c.tipo = 'rele_protecao' AND COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id') IS NOT NULL`;
    for (const r of rows) {
      const rele = await this.resolver(r.equip).catch(() => null);
      if (!rele) continue;
      const f = this.fila(rele);
      if (f.atual || f.iniciando || f.pendentes.length || Date.now() < f.semSuporteAte) continue;
      this.logger.log(`[osc] ${rele.nome}: varredura — lendo a memória do relé`);
      const itens = await this.listar(f, undefined, true).catch((e) => {
        const m = String((e as any)?.response?.message ?? (e as Error).message);
        this.logger.warn(`[osc] ${rele.nome}: lista falhou — ${m}`);
        // TON ainda terminando um download (ex.: API reiniciou no meio): tenta de novo em ~3 min, não em 6 h.
        if (/osc_ocupada/.test(m)) this.ultimoAuto = Date.now() - AUTO_MS + 3 * 60_000;
        return undefined;
      });
      if (itens === null) this.logger.warn(`[osc] ${rele.nome}: a TON não devolveu a lista em 90 s`);
    }
  }

  /** Manda "osc lista" e espera a resposta (até 90 s). */
  /**
   * Manda "osc lista" e espera a resposta (até `esperaMs`, no máximo 90 s). Já há uma lista em curso
   * neste relé: espera a mesma resposta, sem mandar outro comando. Se o ENVIO de quem começou falhou
   * (não é resposta da TON), quem só esperava tenta o próprio envio enquanto tiver prazo.
   */
  private async listar(f: Fila, user?: ScopedUser, silencioso = false, esperaMs = ESPERA_LISTA_MS): Promise<ListaItem[] | null> {
    const ate = Date.now() + esperaMs;
    const emCurso = f.listando;
    if (emCurso) {
      const v = await comPrazo(emCurso.espera, esperaMs);
      if (v === null && emCurso.falhou && ate - Date.now() > 5_000) return this.listar(f, user, silencioso, ate - Date.now());
      return v;
    }
    let fimEspera: (v: ListaItem[] | null) => void = () => undefined;
    const espera = new Promise<ListaItem[] | null>((res) => {
      const t = setTimeout(() => { const i = f.esperaLista.indexOf(fimEspera); if (i >= 0) f.esperaLista.splice(i, 1); res(null); }, ESPERA_LISTA_MS);
      fimEspera = (v) => { clearTimeout(t); res(v); };
      f.esperaLista.push(fimEspera);
    });
    const lista = { espera, falhou: false };
    f.listando = lista;
    void espera.then(() => { if (f.listando === lista) f.listando = null; });
    try {
      await this.comandoOsc(f, { cmd: `osc lista ${f.rele.addr}`, rotulo: 'Oscilografia: ler a memória do relé', ackOk: /^osc_lista_iniciada/, silencioso }, user, () => !!f.atual);
    } catch (e) {
      const m = (e as any)?.response?.message || (e as Error).message;
      if (/unknown_cmd/i.test(String(m)) && !/osc_ocupada/.test(String(m))) f.semSuporteAte = Date.now() + 6 * 3600_000;
      lista.falhou = true;
      const i = f.esperaLista.indexOf(fimEspera);
      if (i >= 0) f.esperaLista.splice(i, 1);
      fimEspera(null);
      throw e;
    }
    return comPrazo(espera, esperaMs);
  }

  /**
   * Há alerta de proteção do relé (trip) perto da hora da gravação? Hora do relé é de parede (local);
   * o alerta é UTC e chega com atraso (leitura das bandeirolas): janela de −5 a +15 min.
   */
  private async temTripPerto(rele: Rele, hora: Date | null): Promise<boolean> {
    if (!hora) return false;
    const utc = hora.getTime() + 3 * 3600_000;
    const al = await this.prisma.$queryRaw<Array<{ n: number }>>`
      SELECT 1 AS n FROM logs_mqtt
      WHERE TRIM(equipamento_id) = ${rele.releId} AND tipo = 'alerta' AND dados_snapshot->>'kind' = 'protecao_rele'
        AND created_at BETWEEN ${new Date(utc - 5 * 60_000)} AND ${new Date(utc + 15 * 60_000)}
      LIMIT 1`.catch(() => []);
    return al.length > 0;
  }

  /**
   * O DJ estava fechado e abriu perto da hora da gravação? Pelas leituras do próprio relé
   * (dj_fechado / dj_aberto, ~1 por minuto): uma leitura FECHADO e, depois dela, uma ABERTO,
   * dentro de −10/+10 min (o relógio do relé anda ~1,5 min adiantado e a leitura é por minuto).
   */
  private async djAbriuPerto(rele: Rele, hora: Date | null): Promise<boolean> {
    if (!hora) return false;
    const utc = hora.getTime() + 3 * 3600_000;
    const ini = new Date(utc - 10 * 60_000), fim = new Date(utc + 10 * 60_000);
    const r = await this.prisma.$queryRaw<Array<{ n: number }>>`
      SELECT 1 AS n FROM equipamentos_dados f
      WHERE f.equipamento_id = ${rele.releId}::bpchar AND f.timestamp_dados BETWEEN ${ini} AND ${fim}
        AND f.dados->>'dj_fechado' IN ('1', 'true')
        AND EXISTS (
          SELECT 1 FROM equipamentos_dados a
          WHERE a.equipamento_id = f.equipamento_id AND a.timestamp_dados > f.timestamp_dados AND a.timestamp_dados <= ${fim}
            AND a.dados->>'dj_aberto' IN ('1', 'true'))
      LIMIT 1`.catch(() => []);
    return r.length > 0;
  }

  /** Hora do relé (sem fuso) de um carimbo bruto, ou null se o relógio do relé não é plausível. */
  private horaDe(rele: Rele, carimbo: number): Date | null {
    const ms = msDoCarimbo(carimbo, !!rele.cfg?.bytes_invertidos);
    return carimboPlausivel(ms) ? new Date(ms) : null;
  }

  private async marcarMotivo(rele: Rele, carimboBruto: number) {
    await this.ligarAoTrip(rele, carimboBruto).catch((e) => this.logger.warn(`[osc] ${rele.nome}: ligar ao trip: ${(e as Error).message}`));
    const carimbo = msDoCarimbo(carimboBruto, !!rele.cfg?.bytes_invertidos);
    if (!carimboPlausivel(carimbo)) return;
    // Hora do relé é de parede (local); o alerta é UTC. Casa o alerta de proteção mais próximo (±15 min).
    const utc = new Date(carimbo + 3 * 3600_000);
    const al = await this.prisma.$queryRaw<Array<{ mensagem: string }>>`
      SELECT mensagem FROM logs_mqtt
      WHERE TRIM(equipamento_id) = ${rele.releId} AND tipo = 'alerta' AND dados_snapshot->>'kind' = 'protecao_rele'
        AND created_at BETWEEN ${new Date(utc.getTime() - 15 * 60_000)} AND ${new Date(utc.getTime() + 15 * 60_000)}
        AND COALESCE(dados_snapshot->>'codigo', '') NOT LIKE '86%'
      ORDER BY abs(extract(epoch FROM created_at - ${utc}::timestamp)) LIMIT 1`;
    const m = al[0] ? /:\s*(\w+)\s*·\s*(.+?)\s+atuad/i.exec(al[0].mensagem) : null;
    const motivo = m ? `TRIP · ${m[2]}${/^\d+$/.test(m[1]) ? ` (${m[1]})` : ''}` : null;
    await this.prisma.$executeRaw`
      UPDATE rele_oscilografias SET motivo = COALESCE(${motivo}, motivo, 'Registro do relé'), updated_at = now()
      WHERE rele_equipamento_id = ${rele.releId}::bpchar AND carimbo = ${BigInt(carimboBruto)}`;
  }

  /**
   * Liga a gravação ao alerta de proteção do relé em logs_mqtt (log_mqtt_id + código ANSI), para o
   * histórico e o rótulo de /oscilografias. Referência: o instante do trip detectado pela API
   * (`disparo_em`, de 1 min antes a 2 min depois); sem ele, o carimbo do relé (±15 min).
   * Colunas da revisão (SQL 2026-12-14e): sem elas, a consulta falha e o chamador ignora.
   */
  private async ligarAoTrip(rele: Rele, carimboBruto: number) {
    if (!(await temColunasRevisao(this.prisma))) return;
    const carimbo = msDoCarimbo(carimboBruto, !!rele.cfg?.bytes_invertidos);
    const row = (await this.prisma.$queryRaw<Array<{ id: string; disparo_em: Date | null; log_mqtt_id: string | null }>>`
      SELECT TRIM(id) AS id, disparo_em, TRIM(log_mqtt_id) AS log_mqtt_id FROM rele_oscilografias
      WHERE rele_equipamento_id = ${rele.releId}::bpchar AND carimbo = ${BigInt(carimboBruto)}`)[0];
    if (!row || row.log_mqtt_id) return;
    let de: Date, ate: Date, ref: Date;
    if (row.disparo_em) {
      ref = new Date(row.disparo_em);
      de = new Date(ref.getTime() - 60_000); ate = new Date(ref.getTime() + 120_000);
    } else if (carimboPlausivel(carimbo)) {
      ref = new Date(carimbo + 3 * 3600_000);
      de = new Date(ref.getTime() - 15 * 60_000); ate = new Date(ref.getTime() + 15 * 60_000);
    } else return;
    const al = (await this.prisma.$queryRaw<Array<{ id: string; mensagem: string }>>`
      SELECT TRIM(id) AS id, mensagem FROM logs_mqtt
      WHERE TRIM(equipamento_id) = ${rele.releId} AND tipo = 'alerta' AND dados_snapshot->>'kind' = 'protecao_rele'
        AND created_at BETWEEN ${de} AND ${ate}
        AND COALESCE(dados_snapshot->>'codigo', '') NOT LIKE '86%'
      ORDER BY abs(extract(epoch FROM created_at - ${ref}::timestamp)) LIMIT 1`)[0];
    if (!al) return;
    const m = /:\s*(\w+)\s*·\s*(.+?)\s+atuad/i.exec(al.mensagem);
    const codigo = m && /^\d+$/.test(m[1]) ? m[1].slice(0, 10) : null;
    await this.prisma.$executeRaw`
      UPDATE rele_oscilografias SET log_mqtt_id = ${al.id}, protecao_codigo = COALESCE(protecao_codigo, ${codigo}), updated_at = now()
      WHERE id = ${row.id}::bpchar AND log_mqtt_id IS NULL`;
  }

  // ------------------------------------------------------------------ /oscilografias (NEXON-219)
  /**
   * Lista a memória do relé e devolve a gravação mais nova (maior carimbo), já na frente da fila de
   * download. Já baixando outra: com `esperarLivreMs` espera a fila esvaziar (gatilho do trip); sem,
   * devolve a que está em curso (`ocupado`). Escopo e permissão são do chamador.
   */
  async baixarMaisNova(
    rele: Rele,
    o: { user?: ScopedUser; silencioso?: boolean; esperaListaMs?: number; esperarLivreMs?: number } = {},
  ): Promise<MaisNova> {
    const f = this.fila(rele);
    const ocupada = () => f.atual?.rowId ?? f.iniciando;
    if (ocupada() || f.pendentes.length) {
      const id = ocupada();
      if (!o.esperarLivreMs && id) return { rowId: id, status: 'baixando', criada: false, tsInicio: null, ocupado: true };
      const ate = Date.now() + (o.esperarLivreMs ?? 0);
      while ((ocupada() || f.pendentes.length) && Date.now() < ate) await dormir(2000);
      if (ocupada()) throw new ServiceUnavailableException('O relé está ocupado baixando outra oscilografia; tente de novo em instantes.');
    }
    const esperaMs = o.esperaListaMs ?? ESPERA_LISTA_MS;
    const t0 = Date.now();
    const itens = await this.listar(f, o.user, o.silencioso ?? false, esperaMs);
    if (!itens) throw new ServiceUnavailableException(`A TON não devolveu a lista de oscilografias do relé (sem resposta em ${Math.round(esperaMs / 1000)} s).`);
    const validos = itens.filter((i) => i.ok && i.carimbo > 0 && i.carimbo < 0xffffffffffff);
    if (!validos.length) throw new BadRequestException('O relé não tem oscilografia gravada.');
    const maisNova = validos.reduce((a, b) => (b.carimbo > a.carimbo ? b : a));
    const segs = Math.ceil((Date.now() - t0) / 1000) + 5;
    const row = (await this.prisma.$queryRaw<Array<{ id: string; status: string; ts_inicio: Date | null; criada: boolean; vista_em: Date | null; analisada_em: Date | null }>>`
      SELECT TRIM(id) AS id, status, ts_inicio, vista_em, analisada_em, (created_at >= now() - make_interval(secs => ${segs}::int)) AS criada
      FROM rele_oscilografias WHERE rele_equipamento_id = ${rele.releId}::bpchar AND carimbo = ${BigInt(maisNova.carimbo)}`)[0];
    if (!row) throw new ServiceUnavailableException('A gravação mais nova do relé não entrou no NexON; tente de novo.');
    // Pedido de pessoa numa que esgotou as tentativas: zera e baixa de novo.
    if (row.status === 'erro' && !o.silencioso) {
      await this.prisma.$executeRaw`UPDATE rele_oscilografias SET status = 'pendente', tentativas = 0, erro = NULL, updated_at = now() WHERE id = ${row.id}::bpchar`;
      row.status = 'pendente';
    }
    // Já na fila (a lista acabou de pôr) ou começando: só garante que vai primeiro; nunca começa de novo.
    if (row.status === 'pendente' && f.atual?.rowId !== row.id && f.iniciando !== row.id) {
      f.pendentes = [row.id, ...f.pendentes.filter((x) => x !== row.id)];
      await this.proximo(f);
    }
    const status = this.naFila(row.id) ? 'baixando' : row.status;
    return {
      rowId: row.id, status, criada: !!row.criada, tsInicio: row.ts_inicio ? new Date(row.ts_inicio) : null,
      vistaEm: row.vista_em, analisadaEm: row.analisada_em,
    };
  }

  /** A linha está baixando agora, começando ou na fila de algum relé (download vivo). */
  naFila(rowId: string): boolean {
    const id = String(rowId ?? '').trim();
    for (const f of this.filas.values()) if (f.atual?.rowId === id || f.iniciando === id || f.pendentes.includes(id)) return true;
    return false;
  }

  /** Busca pós-evento (proteção atuou) já agendada para este relé. */
  buscaAgendada(releId: string): boolean {
    return this.aposEvento.has(String(releId ?? '').trim());
  }

  /** A linha que o relé está baixando agora (para o pedido manual não esperar uma aquisição longa). */
  baixandoAgora(releId: string): string | null {
    const f = this.filas.get(String(releId ?? '').trim());
    return f?.atual?.rowId ?? f?.iniciando ?? null;
  }

  /** Progresso (0–100) do download em memória desta linha; null = não está baixando agora. */
  progressoAoVivo(rowId: string): number | null {
    for (const f of this.filas.values()) if (f.atual?.rowId === rowId.trim()) return this.progresso(f.atual);
    return null;
  }

  /**
   * Linhas presas em `baixando` sem download em memória (API caiu/reiniciou no meio) → voltam a
   * `pendente` (a próxima lista baixa de novo) ou `erro` se já esgotaram as tentativas.
   */
  async varrerPresas(minutos: number): Promise<number> {
    this.ultimaVarredura = Date.now();
    const ativos = [...this.filas.values()].flatMap((f) => [f.atual?.rowId, f.iniciando]).filter((x): x is string => !!x);
    try {
      const n = await this.prisma.$executeRaw`
        UPDATE rele_oscilografias
           SET status = CASE WHEN tentativas >= ${MAX_TENTATIVAS} THEN 'erro' ELSE 'pendente' END,
               erro = 'A leitura parou sem resposta; baixe de novo.', updated_at = now()
         WHERE status = 'baixando' AND updated_at < now() - make_interval(mins => ${minutos}::int)
           AND NOT (TRIM(id) = ANY(${ativos}::text[]))`;
      if (n) this.logger.warn(`[osc] ${n} oscilografia(s) presa(s) em baixando → pendente/erro`);
      return Number(n) || 0;
    } catch (e) {
      this.logger.warn(`[osc] varredura: ${(e as Error).message}`);
      return 0;
    }
  }

  // ------------------------------------------------------------------ API
  private async releDoUsuario(equipamentoId: string, user?: ScopedUser): Promise<Rele> {
    if (user) await this.scope.assertEntityInScope('equipamento', equipamentoId.trim(), user);
    const rele = await this.resolver(equipamentoId);
    if (!rele) throw new NotFoundException('Este equipamento não tem relé com oscilografia configurada.');
    return rele;
  }

  async listarDoEquipamento(equipamentoId: string, user?: ScopedUser) {
    const rele = await this.releDoUsuario(equipamentoId, user);
    const f = this.filas.get(rele.releId);
    const rows = await this.prisma.$queryRaw<Array<any>>`
      SELECT TRIM(id) AS id, carimbo, ts_inicio, idx, status, motivo, erro, vista_em, analisada_em, baixada_em, created_at,
             (analise IS NOT NULL AND analise <> '') AS tem_analise
      FROM rele_oscilografias WHERE rele_equipamento_id = ${rele.releId}::bpchar
      ORDER BY COALESCE(ts_inicio, created_at) DESC LIMIT 100`;
    return {
      rele: { id: rele.releId, nome: rele.nome, dj_id: rele.djId, ton: rele.tonNome },
      baixando: f?.atual ? { idx: f.atual.idx, progresso: Math.round((f.atual.coberto.reduce((s, x) => s + x, 0) / f.atual.regs) * 100) } : null,
      na_fila: f?.pendentes.length ?? 0,
      memoria_rele: this.ultimaLista.get(rele.releId) ? { ...this.ultimaLista.get(rele.releId), itens: undefined } : null,
      oscilografias: rows.map((r) => ({
        id: r.id,
        ts_inicio: r.ts_inicio ? new Date(r.ts_inicio).toISOString().replace('Z', '') : null,   // hora do relé (sem fuso)
        status: r.status,
        nova: r.status === 'completa' && !r.vista_em,
        motivo: r.motivo ?? (r.status === 'completa' ? 'Registro do relé' : null),
        analisada: !!r.analisada_em,
        tem_analise: r.tem_analise,
        erro: r.status === 'erro' ? r.erro : null,
        baixada_em: r.baixada_em,
      })),
    };
  }

  async baixarDoRele(equipamentoId: string, user?: ScopedUser) {
    this.semOperador(user);
    const rele = await this.releDoUsuario(equipamentoId, user);
    const f = this.fila(rele);
    if (f.atual) return { iniciado: false, motivo: 'Já está baixando uma oscilografia deste relé.', baixando: f.atual.idx, na_fila: f.pendentes.length };
    // Pedido explícito: o que tinha desistido (erro) ganha novas tentativas.
    await this.prisma.$executeRaw`
      UPDATE rele_oscilografias SET status = 'pendente', tentativas = 0, erro = NULL, updated_at = now()
      WHERE TRIM(rele_equipamento_id) = ${rele.releId} AND status = 'erro'`;
    const antes = new Set(f.pendentes);
    const itens = await this.listar(f, user);
    if (!itens) throw new BadRequestException('A TON não devolveu a lista de oscilografias do relé (sem resposta em 90 s).');
    const novas = f.pendentes.filter((p) => !antes.has(p)).length + (f.atual ? 1 : 0);
    return { iniciado: true, na_memoria: itens.filter((i) => i.ok && i.carimbo > 0).length, novas };
  }

  async dispararNoRele(equipamentoId: string, user?: ScopedUser) {
    if (!isGlobal(papelCanonico(user?.role))) throw new ForbiddenException('Só a equipe Aupus dispara oscilografia de teste.');
    const rele = await this.releDoUsuario(equipamentoId, user);
    return this.cmd.comandoTon({ equipamentoId: rele.releId, tonId: rele.tonId, cmd: `osc disparar ${rele.addr}`, rotulo: 'Oscilografia: disparo de teste', ackOk: /^osc_disparada/ }, user as any);
  }

  private async carregar(id: string, user?: ScopedUser) {
    const r = (await this.prisma.$queryRaw<Array<any>>`
      SELECT TRIM(o.id) AS id, TRIM(o.rele_equipamento_id) AS rele, o.dados, o.status, o.carimbo, o.ts_inicio, o.motivo, o.analise,
             o.analisada_em, TRIM(o.analisada_por) AS analisada_por, o.vista_em, o.device, e.nome AS rele_nome
      FROM rele_oscilografias o JOIN equipamentos e ON e.id = o.rele_equipamento_id
      WHERE o.id = ${id.trim()}::bpchar`)[0];
    if (!r) throw new NotFoundException('Oscilografia não encontrada.');
    if (user) await this.scope.assertEntityInScope('equipamento', r.rele, user);
    return r;
  }

  private async decodificarLinha(r: any) {
    if (r.status !== 'completa' || !r.dados) throw new BadRequestException('Oscilografia ainda não foi baixada por completo.');
    const rele = await this.resolver(r.rele);
    const cfg = rele?.cfg ?? {};
    const tel = await this.telemetriaPerto(r.rele, msDoCarimbo(Number(r.carimbo), !!(cfg as OscCfg).bytes_invertidos));
    return { o: decodificar(Buffer.from(r.dados), cfg, tel), rele };
  }

  async detalhe(id: string, user?: ScopedUser) {
    const r = await this.carregar(id, user);
    const { o, rele } = await this.decodificarLinha(r);
    if (!r.vista_em) await this.prisma.$executeRaw`UPDATE rele_oscilografias SET vista_em = now() WHERE id = ${r.id}::bpchar`;
    const analisadaPor = r.analisada_por
      ? (await this.prisma.usuarios.findFirst({ where: { id: r.analisada_por }, select: { nome: true } }).catch(() => null))?.nome?.trim() ?? null
      : null;
    return {
      id: r.id,
      rele: { id: r.rele, nome: String(r.rele_nome).trim(), dj_id: rele?.djId ?? null },
      ts_inicio: r.ts_inicio ? new Date(r.ts_inicio).toISOString().replace('Z', '') : null,
      motivo: r.motivo,
      analise: r.analise ?? '',
      analisada_em: r.analisada_em, analisada_por: analisadaPor,
      ...o,
      // Contagens brutas ficam fora da resposta (o COMTRADE leva): a tela usa `valores`.
      canais: o.canais.map(({ contagens, ...c }) => c),
      escala_pendente: o.canais.some((c) => c.escala_fonte === 'nenhuma' && c.rms_pre > 0),
      bits_sem_nome: o.bits.some((b) => !b.nomeado),
    };
  }

  async salvarAnalise(id: string, body: { analise?: string; analisada?: boolean }, user?: ScopedUser) {
    this.semOperador(user);
    const r = await this.carregar(id, user);
    const texto = typeof body.analise === 'string' ? body.analise.slice(0, 5000) : null;
    const uid = user?.id?.trim() || null;
    if (body.analisada === true) {
      await this.prisma.$executeRaw`UPDATE rele_oscilografias SET analise = COALESCE(${texto}, analise), analisada_em = now(), analisada_por = ${uid}, updated_at = now() WHERE id = ${r.id}::bpchar`;
    } else if (body.analisada === false) {
      await this.prisma.$executeRaw`UPDATE rele_oscilografias SET analise = COALESCE(${texto}, analise), analisada_em = NULL, analisada_por = NULL, updated_at = now() WHERE id = ${r.id}::bpchar`;
    } else {
      await this.prisma.$executeRaw`UPDATE rele_oscilografias SET analise = COALESCE(${texto}, analise), updated_at = now() WHERE id = ${r.id}::bpchar`;
    }
    return { ok: true };
  }

  /** Leitura do relé (dados crus, já no primário) mais perto do início da gravação (10 min antes). */
  async leituraPerto(releId: string, carimbo: number): Promise<Record<string, any>> {
    if (!carimboPlausivel(carimbo)) return {};
    const utc = new Date(carimbo + 3 * 3600_000);
    const rows = await this.prisma.$queryRaw<Array<{ dados: any }>>`
      SELECT dados FROM equipamentos_dados
      WHERE equipamento_id = ${releId}::bpchar AND timestamp_dados BETWEEN ${new Date(utc.getTime() - 10 * 60_000)} AND ${utc}
      ORDER BY timestamp_dados DESC LIMIT 1`.catch(() => []);
    const d = rows[0]?.dados;
    return d && typeof d === 'object' ? d : {};
  }

  /** Leitura do relé mais perto do início da gravação (±10 min), para estimar a escala. */
  private async telemetriaPerto(releId: string, carimbo: number): Promise<Telemetria> {
    const d = await this.leituraPerto(releId, carimbo);
    const out: Telemetria = {};
    for (const k of ['ia', 'ib', 'ic', 'va', 'vb', 'vc']) if (d[k] != null) out[k] = Number(d[k]);
    return out;
  }

  private semOperador(user?: ScopedUser) {
    // Operador só olha: baixar do relé ocupa o barramento e mexe na memória de leitura do relé.
    if (user && papelCanonico(user.role) === 'operador') throw new ForbiddenException('Operador não baixa oscilografia do relé.');
  }
}
