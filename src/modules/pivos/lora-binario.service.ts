import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService, PermissionScopeService, ScopedUser } from '@/core';
import { capacidades, isGlobal, papelCanonico } from '../../core/modules/auth/papeis';
import { MqttService } from '../../shared/mqtt/mqtt.service';
import { EquipamentosCmdService } from '../equipamentos-cmd/equipamentos-cmd.service';

/**
 * Protocolo LoRa NexON binário (rev 16) — docs/IOT-LORA-PROTOCOLO-BINARIO.md.
 *
 * O NexON fala só com a TM (TON gateway) por texto no `<base>/cmd` (`lnx …`); a TM monta os quadros
 * binários, faz a fila/reenvios e publica o resultado em `<base>/lnx/evento` com o `id` do pedido.
 * Aqui: chave da instalação, cadastro das SLs na TM, envio de pedidos e espera pelo evento.
 */

/** Motivo (§6) → nome usado pelo pivô no NexON (MOTIVOS de pivo-ton.service). */
export const MOTIVO_LNX: Record<number, string> = {
  0: '', 1: 'comando_operador', 2: 'tensao', 3: 'reinicio_slave', 4: 'reinicios_repetidos', 5: 'condicao_partida',
  6: 'ordem_invalida', 7: 'nao_girou', 8: 'chave_local', 9: 'sem_tm', 10: 'wifi_sem_internet', 11: 'wifi_sem_rede',
  12: 'wifi_senha', 13: 'falha_atualizacao', 14: 'autenticacao_invalida', 15: 'modo_protecao',
  16: 'concluida', 17: 'queda_pressao', 18: 'pressao_nao_subiu', 19: 'seguranca', 20: 'ordem_substituida', 21: 'falha_encoder',
};

export interface EventoLnx {
  ev: 'resposta' | 'alarme' | 'sem_resposta' | 'ident' | 'invalido' | string;
  ton: number; id: number; cod: number;
  bi?: number; bo?: number; mot?: number; ang?: number | null;
  [k: string]: unknown;
}

export interface TonBinaria { tonId: string; tmId: string; endereco: number; driver: number; par: number | null; rota: number }

type Ouvinte = (tonId: string, e: EventoLnx) => void;

@Injectable()
export class LoraBinarioService implements OnModuleInit {
  private readonly logger = new Logger('LoraBinario');
  /** tm_id|endereco → ton_id (cache do cadastro). */
  private mapa = new Map<string, string>();
  private mapaEm = 0;
  /** Pedidos esperando o evento: tm_id|id → resolve. */
  private readonly espera = new Map<string, (e: EventoLnx) => void>();
  /** Último evento por SL (ton_id). */
  private readonly ultimo = new Map<string, { e: EventoLnx; em: number }>();
  private readonly ouvintes: Ouvinte[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly mqtt: MqttService,
    private readonly cmd: EquipamentosCmdService,
    private readonly scope: PermissionScopeService,
  ) {}

  onModuleInit() {
    this.mqtt.setLnxHook((tmId, d) => { void this.receber(tmId, d); });
  }

  /** PivoTonService (e outros) recebem cada evento já com a SL resolvida. */
  ouvir(f: Ouvinte) { this.ouvintes.push(f); }

  // ------------------------------------------------------------------ eventos

  private async recarregarMapa(forcar = false) {
    if (!forcar && Date.now() - this.mapaEm < 60_000) return;
    const rows = await this.prisma.$queryRaw<Array<{ tm: string; e: number; ton: string }>>`
      SELECT TRIM(tm_id) AS tm, endereco AS e, TRIM(ton_id) AS ton FROM iot_lora_tons`.catch(() => []);
    this.mapa = new Map(rows.map((r): [string, string] => [`${r.tm}|${r.e}`, r.ton]));
    this.mapaEm = Date.now();
  }

  async receber(tmId: string, d: any) {
    if (!d || typeof d !== 'object' || typeof d.ev !== 'string' || typeof d.ton !== 'number') return;
    const e = d as EventoLnx;
    const tm = tmId.trim();
    if (e.id) {
      const k = `${tm}|${e.id}`;
      const r = this.espera.get(k);
      if (r) { this.espera.delete(k); r(e); }
    }
    await this.recarregarMapa();
    const tonId = this.mapa.get(`${tm}|${e.ton}`);
    if (tonId) {
      this.ultimo.set(tonId, { e, em: Date.now() });
      for (const f of this.ouvintes) { try { f(tonId, e); } catch { /* melhor esforço */ } }
    }
    // Histórico: tudo menos as respostas de rotina sem motivo (consultas automáticas a cada 15/30 s).
    const rotina = e.ev === 'resposta' && !e.id && !e.mot;
    if (!rotina) {
      await this.prisma.$executeRaw`
        INSERT INTO iot_lora_eventos (tm_id, endereco, ev, dados) VALUES (${tm}, ${e.ton}, ${e.ev}, ${JSON.stringify(e)}::jsonb)`.catch(() => undefined);
    }
    if (e.ev === 'invalido' || e.mot === 14 || e.mot === 15) {
      this.logger.warn(`[lnx] TM ${tm} TON ${e.ton}: ${e.ev === 'invalido' ? 'quadro com assinatura inválida' : MOTIVO_LNX[e.mot!]}`);
    }
  }

  ultimoEvento(tonId: string) {
    const r = this.ultimo.get(tonId.trim());
    return r && Date.now() - r.em < 15 * 60_000 ? r : null;
  }

  // ------------------------------------------------------------------ cadastro

  async tonBinaria(tonId: string): Promise<TonBinaria | null> {
    const r = await this.prisma.$queryRaw<Array<{ tm: string; e: number; d: number; p: number | null; r: number }>>`
      SELECT TRIM(tm_id) AS tm, endereco AS e, driver AS d, par_endereco AS p, rota AS r FROM iot_lora_tons WHERE ton_id = ${tonId.trim()}::bpchar`.catch(() => []);
    return r[0] ? { tonId: tonId.trim(), tmId: r[0].tm, endereco: r[0].e, driver: r[0].d, par: r[0].p, rota: r[0].r } : null;
  }

  private exigirTecnico(user?: ScopedUser) {
    if (user && !capacidades(papelCanonico((user as any).role)).configTecnica) throw new ForbiddenException('Só a equipe técnica configura a rede LoRa.');
  }

  async situacao(tmId: string, user?: ScopedUser) {
    const tm = tmId.trim();
    if (user) await this.scope.assertEntityInScope('equipamento', tm, user);
    const rede = (await this.prisma.$queryRaw<Array<{ rede: number; enviada: Date | null }>>`
      SELECT rede, chave_enviada_em AS enviada FROM iot_lora_redes WHERE tm_id = ${tm}::bpchar`.catch(() => []))[0];
    const tons = await this.prisma.$queryRaw<Array<{ ton_id: string; nome: string | null; endereco: number; driver: number; par_endereco: number | null; rota: number }>>`
      SELECT TRIM(t.ton_id) AS ton_id, e.nome, t.endereco, t.driver, t.par_endereco, t.rota
      FROM iot_lora_tons t LEFT JOIN equipamentos e ON e.id = t.ton_id WHERE t.tm_id = ${tm}::bpchar ORDER BY t.endereco`.catch(() => []);
    const eventos = await this.prisma.$queryRaw<Array<{ endereco: number; ev: string; dados: any; criado_em: Date }>>`
      SELECT endereco, ev, dados, criado_em FROM iot_lora_eventos WHERE tm_id = ${tm}::bpchar ORDER BY criado_em DESC LIMIT 50`.catch(() => []);
    return {
      tm_id: tm, configurada: !!rede, rede: rede?.rede ?? null, chave_enviada_em: rede?.enviada ?? null,
      tons: tons.map((t) => ({ ...t, ultimo_evento: this.ultimoEvento(t.ton_id)?.e ?? null })),
      eventos,
    };
  }

  /** Gera a chave (se ainda não existe) e manda para a TM (`lnx rede` + `lnx chave`). A TM reinicia para valer. */
  async configurarTm(tmId: string, rede: number | undefined, user?: ScopedUser) {
    const tm = tmId.trim();
    if (user) await this.scope.assertEntityInScope('equipamento', tm, user);
    this.exigirTecnico(user);
    if (rede !== undefined && !(Number.isInteger(rede) && rede >= 0 && rede <= 3)) throw new BadRequestException('Rede local de 0 a 3.');
    const ex = (await this.prisma.$queryRaw<Array<{ chave: string; rede: number }>>`
      SELECT chave_hex AS chave, rede FROM iot_lora_redes WHERE tm_id = ${tm}::bpchar`)[0];
    const chave = ex?.chave ?? randomBytes(16).toString('hex').toUpperCase();
    const rd = rede ?? ex?.rede ?? 0;
    if (!ex) await this.prisma.$executeRaw`INSERT INTO iot_lora_redes (tm_id, chave_hex, rede) VALUES (${tm}, ${chave}, ${rd})`;
    else if (rd !== ex.rede) await this.prisma.$executeRaw`UPDATE iot_lora_redes SET rede = ${rd}, atualizado_em = now() WHERE tm_id = ${tm}::bpchar`;
    const r1 = await this.cmd.comandoTonCru(tm, `lnx rede ${rd}`);
    if (!/^lnx_rede_ok/.test(r1.msg)) throw new BadRequestException(`A TM não aceitou a rede: ${r1.msg || r1.status}`);
    const r2 = await this.cmd.comandoTonCru(tm, `lnx chave ${chave}`);
    if (!/^lnx_chave_ok/.test(r2.msg)) throw new BadRequestException(`A TM não aceitou a chave: ${r2.msg || r2.status}`);
    await this.prisma.$executeRaw`UPDATE iot_lora_redes SET chave_enviada_em = now(), atualizado_em = now() WHERE tm_id = ${tm}::bpchar`;
    return { ok: true, rede: rd, criada: !ex, aviso: 'Reinicie a TM para a chave valer. Grave a mesma chave e o endereço em cada SL na instalação (Serial: lnx chave / lnx end).' };
  }

  /** Reinicia a TM pelo MQTT (`reboot`): a chave/rede nova só vale no próximo boot. */
  async reiniciarTm(tmId: string, user?: ScopedUser) {
    const tm = tmId.trim();
    if (user) await this.scope.assertEntityInScope('equipamento', tm, user);
    this.exigirTecnico(user);
    const r = await this.cmd.comandoTonCru(tm, 'reboot');
    if (!/reiniciando/.test(r.msg)) throw new BadRequestException(`A TON não reiniciou: ${r.msg || r.status}`);
    return { ok: true };
  }

  /** Chave da instalação para gravar nas SLs pela Serial (só perfis globais). */
  async revelarChave(tmId: string, user: ScopedUser) {
    const tm = tmId.trim();
    await this.scope.assertEntityInScope('equipamento', tm, user);
    if (!isGlobal(papelCanonico((user as any).role))) throw new ForbiddenException('Só administradores veem a chave da instalação.');
    const r = (await this.prisma.$queryRaw<Array<{ chave: string; rede: number }>>`SELECT chave_hex AS chave, rede FROM iot_lora_redes WHERE tm_id = ${tm}::bpchar`)[0];
    if (!r) throw new NotFoundException('Rede LoRa ainda não configurada nesta TM.');
    this.logger.log(`[lnx] chave da TM ${tm} revelada para o usuário ${String((user as any).id ?? '?').trim()}`);
    return { comandos_sl: [`lnx chave ${r.chave}`, 'lnx end <endereço 1-30> ' + r.rede], rede: r.rede };
  }

  /** Cadastra (ou atualiza) a SL na TM: `lnx ton`, `lnx rota`, `lnx par`. */
  async cadastrarTon(tmId: string, b: { ton_id: string; endereco: number; driver?: number; par_endereco?: number | null; rota?: number }, user?: ScopedUser) {
    const tm = tmId.trim();
    const ton = String(b.ton_id ?? '').trim();
    if (user) { await this.scope.assertEntityInScope('equipamento', tm, user); await this.scope.assertEntityInScope('equipamento', ton, user); }
    this.exigirTecnico(user);
    const e = Number(b.endereco), d = Number(b.driver ?? 0), rota = Number(b.rota ?? 0);
    const par = b.par_endereco == null ? null : Number(b.par_endereco);
    if (!ton || ton === tm) throw new BadRequestException('TON inválida.');
    if (!(Number.isInteger(e) && e >= 1 && e <= 30)) throw new BadRequestException('Endereço de 1 a 30.');
    if (![0, 1, 2].includes(d)) throw new BadRequestException('Driver: 0 descobrir, 1 pivô, 2 bombeamento.');
    if (!(Number.isInteger(rota) && rota >= 0 && rota <= 30 && rota !== e)) throw new BadRequestException('Rota: 0 (direto) ou endereço da repetidora.');
    if (par !== null && !(Number.isInteger(par) && par >= 1 && par <= 30 && par !== e)) throw new BadRequestException('Pump do pivô: endereço de 1 a 30.');
    const rede = (await this.prisma.$queryRaw<Array<{ x: number }>>`SELECT 1 AS x FROM iot_lora_redes WHERE tm_id = ${tm}::bpchar`)[0];
    if (!rede) throw new BadRequestException('Configure a rede da TM (chave) antes de cadastrar as TONs.');
    const ocupado = (await this.prisma.$queryRaw<Array<{ ton: string }>>`
      SELECT TRIM(ton_id) AS ton FROM iot_lora_tons WHERE tm_id = ${tm}::bpchar AND endereco = ${e} AND ton_id <> ${ton}::bpchar`)[0];
    if (ocupado) throw new BadRequestException(`Endereço ${e} já é de outra TON nesta rede.`);
    for (const c of [`lnx ton ${e} ${d}`, `lnx rota ${e} ${rota}`, ...(par !== null ? [`lnx par ${e} ${par}`] : [])]) {
      const r = await this.cmd.comandoTonCru(tm, c);
      if (!/^lnx_\w+_ok/.test(r.msg)) throw new BadRequestException(`A TM não aceitou "${c}": ${r.msg || r.status}`);
    }
    await this.prisma.$executeRaw`
      INSERT INTO iot_lora_tons (ton_id, tm_id, endereco, driver, par_endereco, rota) VALUES (${ton}, ${tm}, ${e}, ${d}, ${par}, ${rota})
      ON CONFLICT (ton_id) DO UPDATE SET tm_id = EXCLUDED.tm_id, endereco = EXCLUDED.endereco, driver = EXCLUDED.driver,
        par_endereco = EXCLUDED.par_endereco, rota = EXCLUDED.rota, atualizado_em = now()`;
    await this.recarregarMapa(true);
    return { ok: true };
  }

  async removerTon(tmId: string, tonId: string, user?: ScopedUser) {
    const tm = tmId.trim(), ton = tonId.trim();
    if (user) await this.scope.assertEntityInScope('equipamento', tm, user);
    this.exigirTecnico(user);
    const t = await this.tonBinaria(ton);
    if (!t || t.tmId !== tm) throw new NotFoundException('TON não cadastrada nesta TM.');
    const r = await this.cmd.comandoTonCru(tm, `lnx tira ${t.endereco}`);
    if (!/^lnx_tira_ok/.test(r.msg)) throw new BadRequestException(`A TM não aceitou: ${r.msg || r.status}`);
    await this.prisma.$executeRaw`DELETE FROM iot_lora_tons WHERE ton_id = ${ton}::bpchar`;
    await this.recarregarMapa(true);
    return { ok: true };
  }

  // ------------------------------------------------------------------ pedidos

  /**
   * Manda `lnx <verbo> <endereco> …` à TM e espera o evento do pedido (resposta da SL ou sem_resposta).
   * A TM faz até 3 reenvios de 3 s (§13): ~15 s com a fila livre. SL com driver 0 (descobrir) ou
   * consulta automática na frente: a TM manda a identificação (cod 31, ~12 s) antes — 30/12/2026 o
   * sem_resposta chegou com 33 s e o NexON já tinha dado "Internal server error" aos 25 s. Espera 45 s.
   */
  async pedir(t: TonBinaria, verbo: string, args = '', esperaMs = 45_000): Promise<EventoLnx> {
    const r = await this.cmd.comandoTonCru(t.tmId, `lnx ${verbo} ${t.endereco}${args ? ' ' + args : ''}`);
    const m = /^lnx_ok id=(\d+)/.exec(r.msg);
    if (!m) throw new BadRequestException(`A TM recusou "${verbo}": ${r.msg || r.status}`);
    const k = `${t.tmId}|${m[1]}`;
    return new Promise<EventoLnx>((res, rej) => {
      const to = setTimeout(() => { this.espera.delete(k); rej(new BadRequestException(`Sem notícia da TM sobre o pedido ${m[1]} em ${Math.round(esperaMs / 1000)} s (TM desligada ou fila do rádio cheia)`)); }, esperaMs);
      this.espera.set(k, (e) => { clearTimeout(to); res(e); });
    });
  }

  /** Diagnóstico pela API: parar | consulta | ident | leituras0 | leituras1. */
  async comandoDiagnostico(tonId: string, acao: string, user?: ScopedUser) {
    if (user) await this.scope.assertEntityInScope('equipamento', tonId.trim(), user);
    const t = await this.tonBinaria(tonId);
    if (!t) throw new NotFoundException('TON não está no protocolo LoRa binário.');
    if (acao === 'ident') {
      const r = await this.cmd.comandoTonCru(t.tmId, `lnx ident ${t.endereco}`);
      return { msg: r.msg };
    }
    if (acao === 'leituras0' || acao === 'leituras1') return this.pedir(t, 'leituras', acao.slice(-1));
    if (acao !== 'parar' && acao !== 'consulta') throw new BadRequestException('Ação: parar, consulta, ident, leituras0, leituras1.');
    if (acao === 'parar') this.exigirOperar(user);
    return this.pedir(t, acao);
  }

  private exigirOperar(user?: ScopedUser) {
    if (user && !capacidades(papelCanonico((user as any).role)).configOperacional) throw new ForbiddenException('Sem permissão para comandar.');
  }
}
