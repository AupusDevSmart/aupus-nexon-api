import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService, ClienteInfo, ScopedUser } from '@/core';
import { EquipamentosCmdService } from '../equipamentos-cmd/equipamentos-cmd.service';
import { MqttService } from '../../shared/mqtt/mqtt.service';
import { FaixaCanhao, Irrigacao, duracaoParadaMs } from './pivo-automacao.util';
import { parametrosEncoder } from './pivo-posicao.util';
import { calibracaoVigente } from './pivo-calibracao.repo';
import { EventoLnx, LoraBinarioService, MOTIVO_LNX, TonBinaria } from './lora-binario.service';

/**
 * Pivô com a SEQUÊNCIA NA TON (docs/IOT-PIVO-TON-LOCAL.md, Fase 3).
 *
 * O NexON não comanda mais passo a passo: manda a configuração (`pivo io/tempos/enc`, só quando
 * muda) e o plano (`pivo ligar …` / `pivo desligar`), e acompanha a TON pelo status
 * (`<base>/pivo`), pelos eventos (`<base>/pivo/evento`) e pelo ack do `pivo status`.
 * A TON liga, confere cada BI, irriga, para e desliga sozinha — sem internet.
 *
 * Vale quando: as BOs de giro, percentímetro (e bomba, se houver) estão numa TON só, e essa TON
 * tem o firmware novo (responde `pivo status`). Senão a sequência antiga do servidor segue.
 */

type Autor = ScopedUser & { nome?: string };
type Passo = (etapa: string, msg: string, ok: boolean | null) => Promise<void>;
type Fim = (status: 'concluida' | 'falhou' | 'interrompida' | 'cancelada', erro?: string) => Promise<void>;

export interface AlvoTon {
  tonId: string;
  /** BO por papel: bomba, valvula, dir, esq, perc, canhao (0 = sem). */
  bo: number[];
  /** BI por papel: pressao, tensao, gir_dir, gir_esq, seguranca, canhao (0 = sem). */
  bi: number[];
  /** 6 dígitos 0/1: BI ativa em baixo (ton_bi.invertido). */
  inv: string;
  /** BO "pivô ligado" (alta da partida até parar) — ponto de comando "Pivo_ligado"; 0 = o pivô não tem. */
  ligado: number;
  /**
   * Bomba REMOTA (03/12/2026, Pivô 11): o dono da bomba (bomba_de) está em OUTRA TON — a TON do pivô
   * manda `rN pulse` por LoRa para ela (`pivo bomba …`). null = bomba local (bo[0]) ou sem bomba.
   */
  bomba?: { mac: string; liga: number; desliga: number; pulso: number } | null;
}

/**
 * Status da TON (glue pivo.cpp, spec 7.3), normalizado:
 * e = etapa (0 parado, 1 aguardando pressão/giro, 2 girando) · p = passo da partida (1 pressão, 2 giro)
 * f = motivo da última parada ('' = nenhuma) · at = alertas (bit0 erro de posição, 1 falha no canhão,
 * 2 reinícios repetidos) · an = ângulo BRUTO do encoder · pc = graus percorridos · al = graus da parada
 * bi = entradas (bit4 = segurança OK) · bo = saídas (bit6 = girando) · o = id da ordem.
 */
export interface StatusTon {
  e: number; p: number; f: string; d: string; a: number; pm: number;
  an: number | null; pc: number; al: number; bi: number; bo: number; at: number; o: string;
}

/** Motivo da última parada (código da TON, spec 8.6 + extras) → nome. */
export const MOTIVOS = ['', 'concluida', 'comando_operador', 'queda_pressao', 'pressao_nao_subiu', 'tensao', 'seguranca',
  'reinicio_slave', 'condicao_partida', 'nao_girou', 'lado_caiu', 'falha_reles'] as const;
const motivoDe = (v: unknown): string => {
  if (typeof v === 'number') return MOTIVOS[v] ?? String(v);
  const s = String(v ?? '');
  return s === 'nenhuma' || s === '-' ? '' : s;
};
/** Paradas que NÃO são falha (situação final "Concluída"/"Interrompida"). */
export const PARADA_NORMAL = new Set(['', 'concluida', 'comando_operador']);
/** Motivos do feedback LoRa binário que só aparecem com a sequência PARADA (os outros são eventos). */
export const MOTIVO_PARADA_LNX = new Set([1, 2, 3, 4, 5, 7, 8, 16, 17, 18, 19, 21]);

export interface ExecutarNaTon {
  pivoId: string;
  seqId: string;
  acao: 'girar_direita' | 'girar_esquerda' | 'desligar';
  irr: Irrigacao | null;
  ctl: { cancelar: boolean };
  reiniciar: boolean;
  restanteParadaMs?: number | null;
  sequencia: { pressurizacao_s: number; confirma_giro_s: number; confirma_bomba_s: number; tol_pressao_s?: number; tol_tensao_s?: number; agua_min_s?: number };
  cicloPercS: number;
  tempoVolta100h: number;
  anguloAtual: number | null;
  passo: Passo;
  fim: Fim;
  user?: Autor;
  cliente?: ClienteInfo;
}

const ESTADO = ['parado', 'aguardando_pressao', 'girando'] as const;
/** Configuração (cfg/bomba) pelo LoRa: 3 envios a cada 30 s + 30 s de espera (~2 min). Não há estado
 *  publicado que confirme a config, então a espera final é menor que a do Ligar/Desligar (17/12, Pivô 11). */
const JANELA_CONFIG = { tentativas: 3, intervaloMs: 30_000, esperaFinalMs: 30_000 };

/** Textos da trilha para os eventos da TON (t:x). */
const TXT_PASSO: Record<string, string> = {
  libera_aerea: 'Parte aérea liberada (BO "pivô ligado") — aguardando tensão (BI02) e segurança (BI05), até 5 s',
  // Fockink Supremo (10/12/2026)
  tempo_morto: 'Fockink Supremo: aguardando 16 s com a parte aérea desligada (inversores das torres)',
  seguranca_ok: 'Segurança OK (BI05) — percentímetro começa em 3 s',
  bomba_ligada: 'Bombeamento ON (BO01) e válvula ON — aguardando pressão (BI01)',
  girar_direita: 'Pressão OK — girar direita ON (BO03), aguardando o giro (BI03)',
  girar_esquerda: 'Pressão OK — girar esquerda ON (BO04), aguardando o giro (BI04)',
  girando: 'Giro confirmado',
  percentimetro: 'Percentímetro aplicado (BO05)',
  canhao_ligar: 'Canhão ON (BO06)',
  canhao_desligar: 'Canhão OFF (BO06)',
  canhao_ligado: 'Canhão confirmado ligado (BI06)',
  canhao_desligado: 'Canhão confirmado desligado (BI06)',
};
export const TXT_FALHA: Record<string, string> = {
  concluida: 'Parada programada atingida (graus percorridos)',
  comando_operador: 'Desligado pelo operador',
  queda_pressao: 'Queda de pressão (BI01)',
  pressao_nao_subiu: 'A pressão não subiu no tempo de espera (BI01)',
  tensao: 'Sem tensão (BI02)',
  seguranca: 'Segurança atuou (BI05)',
  reinicio_slave: 'A TON reiniciou com o pivô ligado (queda de energia ou reset)',
  condicao_partida: 'Condição de partida não OK (tensão BI02 ou segurança BI05) — com liberação da parte aérea: não vieram em 5 s',
  // (Fockink Supremo: segurança que não sobe em 15 s depois de liberar a parte aérea chega como "seguranca")
  nao_girou: 'O pivô não confirmou o sentido (BI03/BI04)',
  lado_caiu: 'O pivô parou sem comando (retorno do sentido caiu)',
  falha_reles: 'Relés da TON sem controle (expansor I2C): a TON desligou o pivô',
};
/** Motivos do protocolo LoRa binário que não existem na sequência JSON (§6). */
const TXT_MOTIVO_LNX: Record<number, string> = {
  4: 'Reinícios repetidos da TON (3 em 1 h)', 6: 'Ordem inválida para esta TON (BO fora do mapa, vai e volta ou limite)',
  8: 'Chave em Local', 9: 'Sem comunicação com a TM', 14: 'Assinatura inválida (chave diferente ou contador fora de sincronia)',
  15: 'TON em modo de proteção (muitas assinaturas inválidas): comando recusado por 10 min', 20: 'Ordem substituída com o pivô girando',
  21: 'Falha do encoder',
};
/** Passo da partida no status (pivo::Passo) — o satélite LoRa não manda eventos, só o status/ack. */
const TXT_PASSO_N: Record<number, (dir: string) => string> = {
  1: () => 'Bombeamento ON (BO01) e válvula ON — aguardando pressão (BI01)',
  3: () => 'Parte aérea liberada — aguardando tensão (BI02) e segurança (BI05)',
  2: (d) => `Girar ${d === 'E' ? 'esquerda ON (BO04), aguardando o giro (BI04)' : 'direita ON (BO03), aguardando o giro (BI03)'}`,
  4: () => 'Fockink Supremo: tempo morto de 16 s com a parte aérea desligada',
  5: () => 'Segurança OK — aguardando 3 s para o percentímetro',
};
const TXT_AVISO: Record<string, string> = {};
const TXT_RECUSA: Record<string, string> = {
  pivo_ja_ligado: 'A TON já está com uma irrigação em curso',
  pivo_pivo_girando: 'O pivô já está girando pelo painel',
  pivo_condicao_partida: 'Condição de partida não OK: tensão (BI02) ou segurança (BI05) em 0',
  pivo_sem_config: 'A TON ainda não recebeu a configuração do pivô',
  pivo_io_incompleto: 'Falta BO de giro, percentímetro ou bombeamento ligada nesta TON',
  pivo_sem_encoder: 'Parada em graus precisa do encoder na mesma TON',
  pivo_falha_reles: 'Os relés da TON estão sem controle (expansor I2C) — confira a placa antes de ligar',
};

/**
 * `pivo enc <resolução> 0 0` — a TON usa só o valor BRUTO do encoder (spec 5.3 e decisão 12/11): sem
 * zero nem sentido. A calibração (NEXON-103) fica no NexON/app, que converte bruto ↔ ângulo.
 */
export function comandoEnc(enc: { resolucao: number | null; invertido?: boolean; zero?: number }): string {
  return `pivo enc ${enc.resolucao} 0 0`;
}

/** CRC16 Modbus de um texto — o mesmo que a TON calcula sobre os argumentos do `pivo cfg`. */
export function crc16(txt: string): string {
  let c = 0xffff;
  for (const b of Buffer.from(txt, 'utf8')) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xa001 : c >>> 1;
  }
  return c.toString(16).toUpperCase().padStart(4, '0');
}

/** Ângulo calibrado (azimute) → contagem bruta do encoder (inverso de anguloDoEncoder). */
export function brutoDoAngulo(angulo: number, enc: { resolucao: number | null; invertido: boolean; zero: number }): number {
  const res = enc.resolucao || 360;
  let g = (((angulo - enc.zero) % 360) + 360) % 360;
  if (enc.invertido) g = (360 - g) % 360;
  return Math.round((g * res) / 360) % res;
}

/** Quantos trechos sem canhão a TON aceita por ordem (MAX_FAIXAS do firmware; cabe no pacote LoRa). */
export const MAX_TRECHOS_CANHAO = 4;

type Enc = { resolucao: number | null; invertido: boolean; zero: number };
/** Ângulo calibrado → graus do encoder como a TON enxerga (bruto × 360 / resolução, sem zero nem sentido). */
const grausDoEncoder = (angulo: number, enc: Enc) => {
  let g = (((angulo - enc.zero) % 360) + 360) % 360;
  if (enc.invertido) g = (360 - g) % 360;
  return Math.round(g) % 360;
};

/**
 * Trechos SEM canhão para a TON: o complemento das faixas em que ele fica ligado (a tela guarda as
 * ligadas, em graus calibrados), já nos graus do encoder e no sentido crescente dele — encoder
 * invertido troca as pontas. Lista vazia = canhão a volta toda. Mais que MAX_TRECHOS_CANHAO lança.
 */
export function trechosSemCanhao(faixasLigadas: FaixaCanhao[] | undefined, enc: Enc): Array<[number, number]> {
  const fs = [...(faixasLigadas ?? [])].sort((a, b) => a.liga - b.liga);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < fs.length; i++) {
    const ini = fs[i].desliga, fim = fs[(i + 1) % fs.length].liga;   // desliga aqui, liga na próxima
    if (ini === fim) continue;
    const a = grausDoEncoder(ini, enc), b = grausDoEncoder(fim, enc);
    out.push(enc.invertido ? [b, a] : [a, b]);
  }
  if (out.length > MAX_TRECHOS_CANHAO) throw new Error(`O canhão aceita até ${MAX_TRECHOS_CANHAO} trechos sem irrigar (marcados: ${out.length}).`);
  return out;
}

/**
 * `pivo canhao <0|1> [f <de> <ate> ...]` — ajuste em operação. `faixasLigadas` undefined = mantém os
 * trechos que a TON já tem (firmware de 16/11); lista = troca (vazia limpa: canhão a volta toda).
 */
export function comandoCanhao(ligar: boolean, faixasLigadas: FaixaCanhao[] | undefined, enc: Enc | null): string {
  if (!ligar || faixasLigadas === undefined) return `pivo canhao ${ligar ? 1 : 0}`;
  const t = enc ? trechosSemCanhao(faixasLigadas, enc) : [];
  if (!enc && faixasLigadas.length) throw new Error('Trechos sem irrigar precisam do encoder calibrado na TON.');
  return `pivo canhao 1 f${t.map(([a, b]) => ` ${a} ${b}`).join('')}`;
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, Math.round(n)));
/** id curto da irrigação no comando/eventos (o comando tem de caber no pacote LoRa). */
export const idCurto = (seqId: string) => seqId.trim().slice(-8).toLowerCase();

@Injectable()
export class PivoTonService implements OnModuleInit {
  private readonly logger = new Logger('PivoTon');
  /** `em`/`n`: última notícia (quadro ou ack). `quadroEm`: último quadro completo, com entradas e saídas (o ack não as traz). */
  private readonly status = new Map<string, { s: StatusTon; em: number; n: number; quadroEm?: number }>();
  /**
   * Última leitura BRUTA do encoder que chegou pela TON (campo `an` do status do pivô, ou o "Ler encoder"),
   * com a hora em que chegou de fato. Separada do status porque o `pivo status` por ack não traz o `an`
   * e copiaria um valor velho com hora nova. A tela usa quando a publicação do Encoder_1 está velha.
   */
  private readonly ultEncoder = new Map<string, { bruto: number; em: number }>();
  anotarEncoder(tonId: string, bruto: number) {
    if (Number.isFinite(bruto) && bruto >= 0) this.ultEncoder.set(tonId.trim(), { bruto, em: Date.now() });
  }
  /** Leitura do encoder pela TON (até 15 min), ou null. */
  encoderDaTon(tonId: string): { bruto: number; em: Date } | null {
    const r = this.ultEncoder.get(tonId.trim());
    return r && Date.now() - r.em <= 15 * 60_000 ? { bruto: r.bruto, em: new Date(r.em) } : null;
  }
  private readonly eventos = new Map<string, Array<{ t: string; x: string; e: string; id: string; em: number; n: number }>>();
  /** Contador de mensagens recebidas: "depois do comando" é n > n0 (horário em ms empata). */
  private n = 0;
  private readonly suporte = new Map<string, { ok: boolean; em: number }>();
  /** Por que a TON foi dada como "sem sequência local" da última vez (para dizer a quem perguntou). */
  private readonly semSuportePorque = new Map<string, string>();
  motivoSemSuporte(tonId: string): string | null {
    return this.semSuportePorque.get(tonId.trim()) ?? null;
  }
  private readonly cfgEnviada = new Map<string, string>();
  /** CRC da configuração que a TON informou ter (ack do `pivo status`: "k<crc>"). */
  private readonly cfgNaTon = new Map<string, string>();
  /** `pivo bomba …` aceito por TON (args) e "a TON diz que tem bomba remota" (b1 do ack do `pivo status`). */
  private readonly bombaEnviada = new Map<string, string>();
  private readonly bombaRemotaNaTon = new Map<string, boolean>();
  /** A TON parou sozinha (parada programada, falha, segurança): quem registra na trilha do pivô. */
  aoPararSozinho?: (tonId: string, motivo: string, falha: boolean, id: string) => void;
  /** Sequência acompanhada agora por TON (o evento de parada dela não é "sozinho"). */
  private readonly acompanhando = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly mqtt: MqttService,
    private readonly cmd: EquipamentosCmdService,
    private readonly lora: LoraBinarioService,
  ) {}

  onModuleInit() {
    this.mqtt.setPivoHooks({
      status: (tonId, d) => this.receberStatus(tonId, d),
      evento: (tonId, d) => this.receberEvento(tonId, d),
    });
    this.lora.ouvir((tonId, e) => { void this.receberLnx(tonId, e); });
  }

  // ------------------------------------------------------------------ entrada (MQTT)

  /** Status da TON no formato de 12/11 (o, i, et, p, an, gp, al, pm, mo, at, d, a, bo) → StatusTon. */
  static normalizar(d: any): StatusTon | null {
    // Formato posicional (firmware de 12/11, cabe no MTU do LoRa): {"s":"et,p,i,bo,an,gp,al,pm,mo,at,d,a,o"}
    if (d && typeof d === 'object' && typeof d.s === 'string') {
      const v = d.s.split(',');
      if (v.length < 13 || v[0] === '' || isNaN(Number(v[0]))) return null;
      const n = (i: number) => Number(v[i]) || 0;
      d = { et: n(0), p: n(1), i: n(2), bo: n(3), an: v[4] === '' ? null : Number(v[4]), gp: n(5), al: n(6),
        pm: v[7] === '' ? -1 : Number(v[7]), mo: n(8), at: n(9), d: v[10] || 'D', a: v[11] === '' ? 1 : Number(v[11]), o: v.slice(12).join(',') };
    }
    if (!d || typeof d !== 'object' || typeof d.et !== 'number') return null;
    return {
      e: d.et, p: Number(d.p) || 0, f: motivoDe(d.mo), d: String(d.d ?? 'D'), a: Number(d.a ?? 1), pm: Number(d.pm ?? -1),
      an: typeof d.an === 'number' ? d.an : null, pc: Number(d.gp) || 0, al: Number(d.al) || 0,
      bi: Number(d.i) || 0, bo: Number(d.bo) || 0, at: Number(d.at) || 0, o: String(d.o ?? ''),
    };
  }

  receberStatus(tonId: string, dados: any) {
    const d = PivoTonService.normalizar(dados);
    if (!d) return;
    this.aplicarStatus(tonId.trim(), d);
  }

  private aplicarStatus(t: string, d: StatusTon) {
    const ant = this.status.get(t)?.s;
    this.status.set(t, { s: d, em: Date.now(), n: ++this.n, quadroEm: Date.now() });
    this.suporte.set(t, { ok: true, em: Date.now() });
    if (d.an != null) this.anotarEncoder(t, d.an);
    // A TON foi a PARADO sozinha (falta de pressão, segurança, parada programada…) sem uma
    // sequência do NexON acompanhando: o NexON encerra a irrigação na hora (sem esperar as BIs).
    if (ant && ant.e !== 0 && d.e === 0 && !this.acompanhando.has(t)) this.avisarParada(t, String(d.f ?? ''), '');
  }

  /** Uma parada sozinha só é avisada uma vez (evento + status podem chegar os dois). */
  private readonly paradaAvisada = new Map<string, number>();
  private avisarParada(t: string, motivo: string, id: string) {
    const ult = this.paradaAvisada.get(t) ?? 0;
    if (Date.now() - ult < 30_000) return;
    this.paradaAvisada.set(t, Date.now());
    const m = motivo || 'concluida';
    try { this.aoPararSozinho?.(t, m, !PARADA_NORMAL.has(m), id); } catch { /* melhor esforço */ }
  }

  receberEvento(tonId: string, d: any) {
    if (!d || typeof d !== 'object' || typeof d.t !== 'string') return;
    const t = tonId.trim();
    const arr = this.eventos.get(t) ?? [];
    arr.push({ t: d.t, x: String(d.x ?? ''), e: String(d.e ?? ''), id: String(d.id ?? ''), em: Date.now(), n: ++this.n });
    while (arr.length > 60) arr.shift();
    this.eventos.set(t, arr);
    this.suporte.set(t, { ok: true, em: Date.now() });
    if ((d.t === 'parado' || d.t === 'falha') && !this.acompanhando.has(t)) this.avisarParada(t, String(d.x ?? ''), String(d.id ?? ''));
  }

  /** Último status da TON (até 15 min). */
  statusDaTon(tonId: string): (StatusTon & { estado: string; em: Date; quadro_em: Date | null; motivo_ultima_parada: string; motivo_texto: string | null;
    alertas: { erro_posicao: boolean; falha_canhao: boolean; reinicios_repetidos: boolean; bomba_remota_sem_resposta: boolean } }) | null {
    const r = this.status.get(tonId.trim());
    if (!r || Date.now() - r.em > 15 * 60_000) return null;
    const at = r.s.at || 0;
    return {
      ...r.s, estado: ESTADO[r.s.e] ?? '?', em: new Date(r.em), quadro_em: r.quadroEm ? new Date(r.quadroEm) : null,
      motivo_ultima_parada: r.s.f || 'nenhuma', motivo_texto: r.s.f ? (TXT_FALHA[r.s.f] ?? r.s.f) : null,
      alertas: { erro_posicao: !!(at & 1), falha_canhao: !!(at & 2), reinicios_repetidos: !!(at & 4), bomba_remota_sem_resposta: !!(at & 8) },
    };
  }

  /** Canhão comandado com sucesso: atualiza o bit da BO06 no status em memória até o próximo status da TON. */
  marcarCanhao(tonId: string, ligado: boolean) {
    const r = this.status.get(tonId.trim());
    if (!r) return;
    r.s = { ...r.s, bo: ligado ? (r.s.bo | 32) : (r.s.bo & ~32) };
  }

  /** A TON está com a sequência local ligada (partindo ou girando)? */
  ligadaNaTon(tonId: string): boolean {
    const s = this.statusDaTon(tonId);
    return !!s && s.e !== 0;
  }

  // ------------------------------------------------------------------ alvo / config

  /**
   * TON que executa a sequência deste pivô, com o mapa de I/O por papel — ou null (fica no servidor):
   * giro (dir/esq) e percentímetro obrigatórios; todas as BOs do pivô numa TON só; firmware novo.
   */
  async alvo(pivoId: string, user?: Autor, cliente?: ClienteInfo, opts?: { retentar?: boolean; soMapa?: boolean }): Promise<AlvoTon | null> {
    const rows = await this.prisma.$queryRaw<Array<{ tipo: string; nome: string; bo_ton: string | null; bo: number | null; bi_ton: string | null; bi: number | null; inv: boolean | null; pulso_ms: number | null; bo_mac: string | null }>>`
      SELECT p.tipo, p.nome, TRIM(b.ton_id) AS bo_ton, b.bo_numero AS bo, TRIM(i.ton_id) AS bi_ton, i.bi_numero AS bi, i.invertido AS inv,
             b.pulso_ms, UPPER(TRIM(tb.mac_address)) AS bo_mac
      FROM equipamento_pontos p
      LEFT JOIN ton_bo b ON b.equipamento_ponto_id = p.id AND b.deleted_at IS NULL AND b.ativo
      LEFT JOIN equipamentos tb ON tb.id = b.ton_id
      LEFT JOIN ton_bi i ON i.equipamento_ponto_id = p.id AND i.deleted_at IS NULL AND i.ativo
      WHERE p.equipamento_id = ${pivoId}::bpchar AND p.deleted_at IS NULL AND p.ativo`;
    const BO: Array<[number, RegExp]> = [[5, /canha/], [1, /valvul|solenoid/], [4, /percent/], [3, /esquerd|anti.?horario/], [2, /direit|horario/], [0, /^(?!.*deslig).*(bomb|ligar)/]];
    const BI: Array<[number, RegExp]> = [[5, /canha/], [0, /press/], [1, /tens/], [4, /segur|desalin/], [3, /esquerd/], [2, /direit/]];
    const bo = [0, 0, 0, 0, 0, 0], bi = [0, 0, 0, 0, 0, 0], inv = ['0', '0', '0', '0', '0', '0'];
    const tonsBo = new Set<string>();
    let tonGiro: string | null = null;
    let ligado = 0, tonLigado: string | null = null;
    let bombaPropria: (typeof rows)[number] | null = null;
    // Bomba de outro equipamento (sistema conjugado / bombeamento): o Bombeamento do próprio pivô não vale.
    const cfgRow = await this.prisma.$queryRaw<Array<{ de: string | null }>>`
      SELECT TRIM(bombeamento->>'bomba_de') AS de FROM pivo_config WHERE equipamento_id = ${pivoId}::bpchar LIMIT 1`.catch(() => []);
    const bombaDe = cfgRow[0]?.de || null;
    for (const r of rows) {
      const n = norm(r.nome);
      if (r.tipo === 'comando' && r.bo_ton && r.bo) {
        const papel = BO.find(([, re]) => re.test(n))?.[0];
        if (papel === 0 && bombaDe) continue;
        // Bombeamento do próprio pivô: decide depois (pode estar na TON do bombeamento — bomba remota).
        if (papel === 0) { if (!bombaPropria) bombaPropria = r; continue; }
        // "Pivo_ligado" (26/11, Pivô 11): saída fora dos 6 papéis, alta enquanto o pivô está ligado.
        if (papel === undefined && /ligad/.test(n) && !ligado) { ligado = r.bo; tonLigado = r.bo_ton; continue; }
        if (papel === undefined || bo[papel]) continue;
        bo[papel] = r.bo;
        tonsBo.add(r.bo_ton);
        if (papel === 2 || papel === 3) tonGiro = r.bo_ton;
      }
    }
    if (!tonGiro || tonsBo.size !== 1 || !bo[2] || !bo[3] || !bo[4]) return null;
    let bomba: AlvoTon['bomba'] = null;
    if (bombaPropria) {
      const b = bombaPropria;
      if (b.bo_ton === tonGiro) {
        if (!bo.includes(b.bo!)) bo[0] = b.bo!;
      } else {
        // 08/12/2026, Pivô 11: o Bombeamento do PIVÔ ligado na BO da TON do bombeamento (cabo único de
        // ligar/segurança rompido). Só em ON/OFF (pulso 0 = mantido, a TON do pivô renova e a outra
        // derruba sozinha sem renovação); pulso aqui não tem Desligar → sequência fica no servidor.
        const mac = b.bo_mac && /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(b.bo_mac) ? b.bo_mac : null;
        if (!mac || (b.pulso_ms ?? 0) !== 0) {
          this.logger.warn(`[pivo-ton] ${pivoId}: Bombeamento em outra TON precisa de MAC nela e saída ON/OFF (pulso 0) — sequência fica no servidor`);
          return null;
        }
        bomba = { mac, liga: b.bo!, desliga: 0, pulso: 0 };
      }
    }
    if (bombaDe) {
      const b = await this.bombaDoDono(bombaDe);
      if (!b) {
        this.logger.warn(`[pivo-ton] ${pivoId}: bomba de ${bombaDe} sem Ligar/Desligar em BO (ou TON sem MAC) — sequência fica no servidor`);
        return null;
      }
      if (b.tonId === tonGiro) {
        if (bo.includes(b.liga)) return null;   // BO da bomba já usada num papel do pivô: configuração inválida
        bo[0] = b.liga;                         // mesma TON: bomba local (o Desligar dela não entra na sequência)
      } else bomba = { mac: b.mac, liga: b.liga, desliga: b.desliga, pulso: b.pulso };
    }
    if (tonLigado !== tonGiro || bo.includes(ligado)) ligado = 0;   // outra TON ou BO já usada num papel: ignora
    for (const r of rows) {
      const n = norm(r.nome);
      if (r.tipo === 'status' && r.bi_ton === tonGiro && r.bi) {
        const papel = BI.find(([, re]) => re.test(n))?.[0];
        if (papel === undefined || bi[papel]) continue;
        bi[papel] = r.bi;
        inv[papel] = r.inv ? '1' : '0';
      }
    }
    // Só o mapa (gravação do firmware, 29/12/2026): sem perguntar nada à TON.
    if (opts?.soMapa) return { tonId: tonGiro, bo, bi, inv: inv.join(''), ligado, bomba };
    const binaria = await this.lora.tonBinaria(tonGiro).catch(() => null);
    if (binaria) {
      // Protocolo LoRa binário: a TON não tem tópico próprio (só a TM fala MQTT) — sem "pivo status".
      const a: AlvoTon = { tonId: tonGiro, bo, bi, inv: inv.join(''), ligado, bomba };
      this.alvoBin.set(tonGiro, { a, pivoId, em: Date.now() });
      return a;
    }
    if (!(await this.temFirmware(pivoId, tonGiro, user, cliente, opts?.retentar))) return null;
    return { tonId: tonGiro, bo, bi, inv: inv.join(''), ligado, bomba };
  }

  /**
   * Ligar/Desligar do dono da bomba (ex.: SoftStarter_3: Ligar BO01, Desligar BO02 na TON do bombeamento)
   * + MAC da TON. Os dois na mesma TON; senão null.
   */
  private async bombaDoDono(donoId: string): Promise<{ tonId: string; mac: string; liga: number; desliga: number; pulso: number } | null> {
    const rows = await this.prisma.$queryRaw<Array<{ nome: string; ton: string; bo: number; pulso_ms: number; mac: string | null }>>`
      SELECT p.nome, TRIM(b.ton_id) AS ton, b.bo_numero AS bo, b.pulso_ms, UPPER(TRIM(t.mac_address)) AS mac
      FROM equipamento_pontos p
      JOIN ton_bo b ON b.equipamento_ponto_id = p.id AND b.deleted_at IS NULL AND b.ativo
      LEFT JOIN equipamentos t ON t.id = b.ton_id
      WHERE p.equipamento_id = ${donoId}::bpchar AND p.deleted_at IS NULL AND p.ativo AND p.tipo = 'comando'
      ORDER BY p.ordem, p.nome`;
    const liga = rows.find((r) => /^(?!.*deslig).*(ligar|bomb)/.test(norm(r.nome)));
    if (!liga) return null;
    const desl = rows.find((r) => /deslig|parar|stop/.test(norm(r.nome)) && r.ton === liga.ton && r.bo !== liga.bo);
    const mac = liga.mac && /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(liga.mac) ? liga.mac : null;
    if (!mac) return null;
    // Ligar MANTIDO (pulso_ms = 0, 08/12/2026 Pivô 11: a BO01 da TON da bomba substitui o cabo único de
    // ligar/segurança): alta enquanto o pivô quer a bomba, sem Desligar. Firmware: "pivo bomba <MAC> <bo> 0 0".
    if (liga.pulso_ms === 0) return { tonId: liga.ton, mac, liga: liga.bo, desliga: 0, pulso: 0 };
    if (!desl) return null;
    return { tonId: liga.ton, mac, liga: liga.bo, desliga: desl.bo, pulso: clamp(liga.pulso_ms || 1000, 100, 10000) };
  }

  /** Firmware com a sequência local? (já publicou status/evento, ou responde "pivo status"). Cache 30 min / 10 min. */
  private async temFirmware(pivoId: string, tonId: string, user?: Autor, cliente?: ClienteInfo, retentar = false): Promise<boolean> {
    const c = this.suporte.get(tonId);
    // retentar (clique do usuário, ex.: "Ler encoder"): a falha guardada não vale — pergunta de novo à TON.
    if (c && Date.now() - c.em < (c.ok ? 30 : 10) * 60_000 && (c.ok || !retentar)) return c.ok;
    try {
      await this.lerEstadoPeloAck(pivoId, tonId, user, cliente);
      return true;
    } catch (e) {
      this.suporte.set(tonId, { ok: false, em: Date.now() });
      this.semSuportePorque.set(tonId, e instanceof Error ? e.message : String(e));
      this.logger.log(`[pivo-ton] TON ${tonId} sem sequência local (${e instanceof Error ? e.message : e}) — segue no servidor`);
      return false;
    }
  }

  /**
   * Comando sem ack pelo rádio (11/12/2026): o estado da TON confirma? Primeiro o status que chegar pelo
   * POLL (até 20 s), depois uma pergunta direta. Não confirma (ou também sem resposta) → false.
   */
  /** Status publicado pela TON DEPOIS do envio (contador n) que satisfaz `ok`: confirma sem o ack do rádio. */
  private estadoNovo(tonId: string, n0: number, ok: (e: number) => boolean): () => boolean {
    return () => { const st = this.status.get(tonId.trim()) ?? this.status.get(tonId); return !!st && st.n > n0 && ok(st.s.e); };
  }

  private async confirmarPeloEstado(x: ExecutarNaTon, tonId: string, ok: (st: { e: number }) => boolean, esperaMs = 20_000): Promise<boolean> {
    return (await this.estadoPeloRadio(x, tonId, ok, esperaMs)) === true;
  }

  /** Como confirmarPeloEstado, mas separa "a TON respondeu que não" (false) de "nada chegou pelo rádio" (null). */
  private async estadoPeloRadio(x: ExecutarNaTon, tonId: string, ok: (st: { e: number }) => boolean, esperaMs = 20_000): Promise<boolean | null> {
    const n0 = this.n;
    const ate = Date.now() + esperaMs;
    while (Date.now() < ate) {
      const st = this.status.get(tonId);
      if (st && st.n > n0) return ok(st.s);
      await sleep(1000);
    }
    try { return ok(await this.lerEstadoPeloAck(x.pivoId, tonId, x.user, x.cliente)); } catch { return null; }
  }

  /** `pivo status` → ack "pivo_st <etapa> <passo> <permil> <motivo> a<alertas> …" (chega mesmo pelo LoRa). */
  async lerEstadoPeloAck(pivoId: string, tonId: string, user?: Autor, cliente?: ClienteInfo): Promise<{ e: number; p: number; pm: number; f: string; at: number }> {
    const r = await this.cmd.comandoTon({ equipamentoId: pivoId, tonId, cmd: 'pivo status', rotulo: 'Estado do pivô na TON', ackOk: /^pivo_st /, silencioso: true }, user, cliente);
    const m = /^pivo_st (\d) (\d) (-?\d+) (\S+)(?: a(\d+))?(?: k([0-9A-F]{4}))?/.exec(r.msg);
    if (!m) throw new Error(`resposta inesperada: ${r.msg}`);
    const rb = / b([01])\b/.exec(r.msg);   // firmware ≥ 03/12/2026: bomba remota configurada
    if (rb) this.bombaRemotaNaTon.set(tonId.trim(), rb[1] === '1');
    const est = { e: Number(m[1]), p: Number(m[2]), pm: Number(m[3]), f: motivoDe(m[4]), at: Number(m[5] ?? 0) };
    this.suporte.set(tonId, { ok: true, em: Date.now() });
    if (m[6]) this.cfgNaTon.set(tonId.trim(), m[6]);
    const tk = tonId.trim();
    const guardado = this.status.get(tk);
    const ant = guardado?.s;
    const base: StatusTon = ant ?? { e: 0, p: 0, f: '', d: 'D', a: 1, pm: -1, an: null, pc: 0, al: 0, bi: 0, bo: 0, at: 0, o: '' };
    this.status.set(tk, { s: { ...base, e: est.e, p: est.p, pm: est.pm, f: est.f, at: est.at }, em: Date.now(), n: ++this.n, quadroEm: guardado?.quadroEm });
    // A parada também chega pela resposta do "pivo status" (11/12/2026, Pivô 11: o status publicado se perde
    // no rádio, o ack do comando tem reenvio) — encerra a irrigação na hora, como pelo status.
    if (ant && ant.e !== 0 && est.e === 0 && !this.acompanhando.has(tk)) this.avisarParada(tk, String(est.f ?? ''), '');
    return est;
  }

  /** Consultas em voo ou recém-terminadas por TON: várias fichas abertas não repetem o pedido no rádio. */
  private readonly consultas = new Map<string, Promise<boolean>>();
  private static readonly CONSULTA_NOVA_MS = 15_000;
  /**
   * Consulta imediata, fora do rodízio de 30 s (NEXON-257, ao abrir a ficha): `pivo status` à TON e, logo
   * depois do ack, o quadro com entradas e saídas que o gateway busca no POLL de confirmação (~3 s).
   * true = a TON respondeu; false = sem resposta no tempo. Leitura: não muda nada no pivô.
   */
  async consultar(pivoId: string, tonId: string, user?: Autor, cliente?: ClienteInfo, limiteMs = 20_000): Promise<boolean> {
    const t = tonId.trim();
    const inicio = Date.now();
    const quadroDesde = (ms: number) => (this.status.get(t)?.quadroEm ?? 0) >= ms;
    if (quadroDesde(inicio - PivoTonService.CONSULTA_NOVA_MS)) return true;
    // SL do LoRa binário não fala MQTT: a consulta vai pela TM (o feedback entra pelo receberLnx).
    const lb = await this.lora.tonBinaria(t).catch(() => null);
    if (lb) {
      const ev = await this.lora.pedir(lb, 'consulta', '', limiteMs).catch(() => null);
      return ev?.ev === 'resposta';
    }
    let c = this.consultas.get(t);
    if (!c) {
      c = this.lerEstadoPeloAck(pivoId, t, user, cliente).then(() => true, () => false);
      this.consultas.set(t, c);
      void c.then(() => setTimeout(() => this.consultas.delete(t), PivoTonService.CONSULTA_NOVA_MS).unref());
    }
    let ack: boolean | null = null, ackEm = 0;
    void c.then((ok) => { ack = ok; ackEm = Date.now(); });
    while (Date.now() - inicio < limiteMs) {
      await sleep(250);
      if (quadroDesde(inicio)) return true;
      if (ack === false) return false;
      if (ack === true && Date.now() - ackEm >= 5_000) return true;
    }
    return ack === true;
  }

  /** Configuração da TON (io/tempos/enc) — só manda o que mudou desde o último envio aceito. */
  private async garantirConfig(x: ExecutarNaTon, alvo: AlvoTon) {
    const args = await this.argsConfig(x.pivoId, alvo, x.sequencia, x.cicloPercS);
    const t = alvo.tonId.trim();
    await this.garantirBomba(x, alvo);
    if (this.cfgEnviada.get(t) === args) return;
    // A TON já tem esta config (CRC do ack do "pivo status", feito no alvo()): nada a mandar.
    if (this.cfgNaTon.get(t) === crc16(args)) { this.cfgEnviada.set(t, args); return; }
    const supremo = await this.painelSupremo(x.pivoId);
    const aguaMin = clamp(Math.round(Number(x.sequencia.agua_min_s ?? 0) || 0), 0, 600);
    await x.passo('ton', 'Enviando a configuração do pivô para a TON', null);
    try {
      const r = await this.cmd.comandoTon({ equipamentoId: x.pivoId, tonId: t, cmd: `pivo cfg ${args}`, rotulo: 'Configuração do pivô na TON', ackOk: /^pivo_cfg_ok/, janela: JANELA_CONFIG }, x.user, x.cliente);
      const k = /k([0-9A-F]{4})/.exec(r.msg)?.[1];
      if (k) this.cfgNaTon.set(t, k);
    } catch (e) {
      const m = String((e as any)?.response?.message ?? (e as any)?.message ?? e);
      if (aguaMin > 0 && /pivo_cfg_invalido/.test(m)) throw new Error('O firmware desta TON não conhece o tempo mínimo de água (anterior a 11/12/2026): regrave a TON do pivô ou zere o campo.');
      if (supremo && /pivo_cfg_invalido/.test(m)) throw new Error('O firmware desta TON não conhece o painel Fockink Supremo (anterior a 10/12/2026): regrave a TON do pivô.');
      if (/pivo_cmd_desconhecido|pivo_cfg_invalido|pivo_tempos/.test(m)) throw new Error('O firmware desta TON é anterior a 12/11/2026: regrave a TON para usar a sequência nova do pivô.');
      throw e;
    }
    this.cfgEnviada.set(t, args);
    await x.passo('ton', 'Configuração aplicada na TON', true);
  }

  /**
   * Argumentos do `pivo cfg` (I/O, polaridade, 9 tempos, encoder e os opcionais). Usado no envio pelo MQTT
   * e na gravação do firmware (PIVO_CFG_PADRAO, 29/12/2026) — o mesmo texto, então o mesmo CRC.
   */
  async argsConfig(pivoId: string, alvo: AlvoTon, sequencia: ExecutarNaTon['sequencia'], cicloPercS: number): Promise<string> {
    const s = sequencia;
    // pivo tempos <espera_pressao> <confirma_giro> <confirma_canhao> <tol_pressao> <tol_tensao> <tol_lado> <sem_posicao> <janela_giro> <ciclo_perc>
    const tempos = [
      clamp(s.pressurizacao_s > 0 ? s.pressurizacao_s : 60, 5, 1800),   // espera da pressão (spec: 60 s)
      clamp(s.confirma_giro_s || 30, 5, 600),
      5,                                                                // canhão sem BI06 por 5 s -> alerta
      clamp(s.tol_pressao_s ?? 0, 0, 60),                               // tolerâncias: 0 = desliga na hora
      clamp(s.tol_tensao_s ?? 0, 0, 60),
      0,
      30,                                                               // encoder sem leitura 30 s -> alerta
      600,
      clamp(cicloPercS || 60, 5, 600),
    ];
    const enc = await this.encoderNaTon(pivoId, alvo.tonId, false);
    // Perfil do painel (10/12/2026): Fockink Supremo vai como 15º arg (exige o 14º, BO "pivô ligado" = K5).
    // Padrão não manda nada: o texto/CRC dos outros pivôs não muda e firmware antigo segue aceitando.
    const supremo = await this.painelSupremo(pivoId);
    if (supremo && !alvo.ligado) throw new Error('Painel Fockink Supremo precisa do ponto "Pivô ligado" (contator K5, libera parte aérea) numa BO desta TON.');
    // Um comando só (cabe no LoRa): BOs e BIs em 6 dígitos, polaridade, 9 tempos e a resolução do encoder.
    // + BO "pivô ligado" só quando o pivô tem (14º arg opcional; sem ele o texto/CRC dos outros pivôs não muda).
    // Tempo mínimo de água (11/12/2026): 16º arg opcional — exige o 14º e o 15º (perfil, 0 = padrão). Só vai
    // quando > 0: sem ele o texto/CRC de quem não usa não muda e firmware antigo segue aceitando.
    const aguaMin = clamp(Math.round(Number(s.agua_min_s ?? 0) || 0), 0, 600);
    if (aguaMin > 0 && !alvo.ligado) throw new Error('Tempo mínimo de água precisa do ponto "Pivô ligado" numa BO desta TON (vai junto na configuração).');
    return `${alvo.bo.join('')} ${alvo.bi.join('')} ${alvo.inv} ${tempos.join(' ')} ${enc?.resolucao ?? 0}${alvo.ligado ? ` ${alvo.ligado}` : ''}${supremo || aguaMin > 0 ? ` ${supremo ? 1 : 0}` : ''}${aguaMin > 0 ? ` ${aguaMin}` : ''}`;
  }

  /** Painel Fockink Supremo (pivo_config.parametros.painel_modelo). */
  async painelSupremo(pivoId: string): Promise<boolean> {
    const r = await this.prisma.$queryRaw<Array<{ m: string | null }>>`
      SELECT parametros->>'painel_modelo' AS m FROM pivo_config WHERE equipamento_id = ${pivoId}::bpchar LIMIT 1`.catch(() => []);
    return r[0]?.m === 'fockink_supremo';
  }

  /**
   * Bomba remota (`pivo bomba <MAC> <liga> <desliga> <pulso>`): manda quando muda. Sem bomba remota só
   * manda `pivo bomba 0` se a TON tem uma (b1 no status) ou se mandamos antes — firmware antigo não
   * conhece o comando e os outros pivôs não podem depender dele.
   */
  private async garantirBomba(x: ExecutarNaTon, alvo: AlvoTon) {
    const t = alvo.tonId.trim();
    const b = alvo.bomba;
    const args = b ? `${b.mac} ${b.liga} ${b.desliga} ${b.pulso}` : '0';
    // Já enviada (persistida no banco: sobrevive ao restart da API, 17/12). Só reenvia se o cadastro
    // mudou ou se a TON disse no "pivo status" que NÃO tem bomba (ex.: regravada).
    if (!this.bombaEnviada.has(t)) {
      const r = await this.prisma.$queryRaw<Array<{ args: string }>>`SELECT args FROM pivo_ton_bomba_enviada WHERE ton_id = ${t}::bpchar LIMIT 1`.catch(() => []);
      if (r[0]?.args) this.bombaEnviada.set(t, r[0].args);
    }
    const naTon = this.bombaRemotaNaTon.get(t);
    if (this.bombaEnviada.get(t) === args && (b ? naTon !== false : naTon !== true)) return;
    if (!b && !this.bombaEnviada.has(t) && !naTon) return;
    await x.passo('ton', b ? `Configurando a bomba remota na TON (BO${b.liga} liga / BO${b.desliga} desliga na TON ${b.mac}, por LoRa)` : 'Removendo a bomba remota da TON', null);
    try {
      await this.cmd.comandoTon({ equipamentoId: x.pivoId, tonId: t, cmd: `pivo bomba ${args}`, rotulo: 'Bomba remota do pivô na TON', ackOk: /^pivo_bomba_ok/, janela: JANELA_CONFIG }, x.user, x.cliente);
    } catch (e) {
      const m = String((e as any)?.response?.message ?? (e as any)?.message ?? e);
      if (/pivo_cmd_desconhecido|pivo_verbo|desconhecid/.test(m)) throw new Error('O firmware desta TON é anterior a 03/12/2026 (sem bomba remota): regrave a TON do pivô.');
      if (/pivo_ligado/.test(m)) throw new Error('A TON está com o pivô ligado: desligue antes de trocar a bomba remota.');
      throw e;
    }
    this.bombaEnviada.set(t, args);
    this.bombaRemotaNaTon.set(t, !!b);
    await this.prisma.$executeRaw`
      INSERT INTO pivo_ton_bomba_enviada (ton_id, args, enviado_em) VALUES (${t}::bpchar, ${args}, now())
      ON CONFLICT (ton_id) DO UPDATE SET args = EXCLUDED.args, enviado_em = now()`.catch(() => undefined);
    await x.passo('ton', b ? 'Bomba remota configurada na TON' : 'Bomba remota removida da TON', true);
  }

  /**
   * A calibração do ângulo (NEXON-103) acabou de gravar `pivo enc` nesta TON: o que estava
   * guardado como "já enviado" deixa de valer e a próxima partida confere a configuração inteira.
   */
  esquecerConfig(tonId: string) {
    this.cfgEnviada.delete(tonId.trim());
    this.bombaEnviada.delete(tonId.trim());
    this.cfgNaTon.delete(tonId.trim());
    void this.prisma.$executeRaw`DELETE FROM pivo_ton_bomba_enviada WHERE ton_id = ${tonId.trim()}::bpchar`.catch(() => undefined);
  }

  /**
   * Encoder do pivô lido NA MESMA TON (tópico do encoder debaixo do tópico da TON) — senão null.
   * `exigirCalibracao` (padrão): sem calibração ativa a contagem não vira ângulo, e a TON fica
   * sem encoder (`pivo enc 0 0 0`) até calibrar — parada por ângulo não pode usar posição sem norte.
   */
  async encoderNaTon(pivoId: string, tonId: string, exigirCalibracao = true) {
    const r = await this.prisma.$queryRaw<Array<{ parametros: any }>>`SELECT parametros FROM pivo_config WHERE equipamento_id = ${pivoId}::bpchar LIMIT 1`.catch(() => []);
    const enc = parametrosEncoder(r[0]?.parametros);
    if (!enc.equipamentoId || !enc.resolucao) return null;
    if (exigirCalibracao && !(await calibracaoVigente(this.prisma, pivoId).catch(() => null))) return null;
    const t = await this.prisma.$queryRaw<Array<{ ton: string | null; enc: string | null }>>`
      SELECT (SELECT TRIM(topico_mqtt) FROM equipamentos WHERE id = ${tonId}::bpchar) AS ton,
             (SELECT TRIM(topico_mqtt) FROM equipamentos WHERE id = ${enc.equipamentoId}::bpchar) AS enc`.catch(() => []);
    const ton = t[0]?.ton, et = t[0]?.enc;
    return ton && et && et.startsWith(`${ton}/`) ? enc : null;
  }

  // ------------------------------------------------------------------ plano

  /**
   * `pivo ligar <id8> <d|e> <agua> <permil> <canhao> <g|t> <valor> [f <de> <ate> ...]`.
   * A TON só enxerga GRAUS (decisão 12/11): voltas = 360 × n; ângulo final = graus até lá no sentido.
   * Sem encoder (provisório, até termos um para teste): tempo estimado. "Sem parada" não existe.
   * Lança Error com a mensagem para o operador quando o plano não vale.
   */
  montarLigar(x: ExecutarNaTon, enc: { resolucao: number | null; invertido: boolean; zero: number } | null): { cmd: string; pararEm: Date | null; parada: string } {
    const irr = x.irr;
    const dir = x.acao === 'girar_direita' ? 'd' : 'e';
    const agua = irr ? !irr.config.semAgua : true;
    const pm = !agua ? 1000 : clamp((irr?.config.percentual ?? 100) * 10, 0, 1000);
    const canhao = agua && irr?.config.canhao ? 1 : 0;
    const p = irr?.parada ?? { tipo: 'semParar' as const };
    let tipo: 'g' | 't', valor: number, pararEm: Date | null = null, parada: string;
    if (p.tipo === 'semParar') throw new Error('Escolha a parada (graus ou voltas): "sem parada" não existe com a sequência na TON.');
    if (enc) {
      if (p.tipo === 'porVoltas') { tipo = 'g'; valor = Math.round(p.voltas * 360); parada = `${p.voltas} volta(s) = ${valor}°`; }
      else if (p.tipo === 'porGraus') { tipo = 'g'; valor = p.graus; parada = `anda ${valor}°`; }
      else if (p.tipo === 'porAngulo') {
        if (x.anguloAtual == null) throw new Error('Sem a posição atual do pivô: não dá para calcular os graus até o ângulo final.');
        // Avanço (direita) = ângulo crescente na calibração; Reverso (esquerda) = decrescente.
        let d = dir === 'd' ? ((p.angulo - x.anguloAtual) % 360 + 360) % 360 : ((x.anguloAtual - p.angulo) % 360 + 360) % 360;
        if (d < 1) d = 360;
        tipo = 'g'; valor = Math.round(d); parada = `até ${p.angulo}° (${valor}° a percorrer)`;
      } else throw new Error('Parada por tempo não existe com a sequência na TON: use graus ou voltas.');
      if (typeof x.restanteParadaMs === 'number') throw new Error('Reinício com parada herdada não existe: desligue e envie uma nova ordem.');
    } else {
      // PROVISÓRIO (sem encoder na TON): a TON para pelo TEMPO estimado.
      let s: number | null = null;
      if (typeof x.restanteParadaMs === 'number') s = Math.round(x.restanteParadaMs / 1000);
      else if (p.tipo === 'porTempo') s = p.minutos * 60;
      else if (irr) { const ms = duracaoParadaMs(irr, x.tempoVolta100h, x.anguloAtual); s = ms ? ms / 1000 : null; }
      if (!s) throw new Error('Sem encoder na TON e sem como estimar o tempo da parada (0 % ou ângulo sem posição).');
      tipo = 't'; valor = clamp(s, 60, 7 * 86400); pararEm = new Date(Date.now() + valor * 1000);
      parada = `${p.tipo === 'porVoltas' ? `${p.voltas} volta(s)` : p.tipo === 'porGraus' ? `${p.graus}°` : p.tipo === 'porAngulo' ? `ângulo ${p.angulo}°` : `${p.minutos} min`} por tempo (${Math.round(valor / 60)} min, sem encoder na TON)`;
    }
    // Trechos sem canhão (spec 6.4): o complemento das faixas ligadas da Irrigação, nos graus do encoder.
    // Sem encoder a TON não sabe onde está: com trechos marcados, recusa (irrigaria onde não pode).
    let faixa = '';
    if (canhao && irr?.config.faixasCanhao?.length) {
      if (!enc) throw new Error('Trechos sem irrigar precisam do encoder calibrado na TON: tire os trechos ou calibre o encoder.');
      const t = trechosSemCanhao(irr.config.faixasCanhao, enc);
      if (t.length) faixa = ` f${t.map(([a, b]) => ` ${a} ${b}`).join('')}`;
    }
    return { cmd: `pivo ligar ${idCurto(x.seqId)} ${dir} ${agua ? 1 : 0} ${pm} ${canhao} ${tipo} ${valor}${faixa}`, pararEm, parada };
  }

  // ------------------------------------------------------------------ execução

  /** Executa Ligar / Desligar / Reiniciar pela TON. Nunca lança: termina a linha com fim(). */
  async executar(x: ExecutarNaTon, alvo: AlvoTon): Promise<void> {
    const t = alvo.tonId;
    const bin = await this.lora.tonBinaria(t).catch(() => null);
    if (bin) return this.executarBinario(x, alvo, bin);
    this.acompanhando.add(t);
    const msgErro = (e: any) => e?.response?.message || e?.message || String(e);
    try {
      if (x.acao === 'desligar' || x.reiniciar) {
        await this.desligar(x, alvo);
        if (x.acao === 'desligar') { await x.fim('concluida'); return; }
        if (x.ctl.cancelar) { await x.fim('interrompida', 'Interrompida pelo Desligar'); return; }
        await x.passo('reinicio', 'Pivô parado — religando com as novas opções', true);
      }
      await this.garantirConfig(x, alvo);
      const plano = this.montarLigar(x, await this.encoderNaTon(x.pivoId, t, false));
      const t0 = Date.now();
      const n0 = this.n;
      // Estado da TON ANTES do Ligar (para separar "já ligado" de verdade do eco da nossa própria repetição) e o
      // motivo da parada ANTERIOR (para não confundir um status velho com a falha desta partida).
      const antes = (this.status.get(t) ?? this.status.get(t.trim()))?.s;
      const eAntes = antes?.e;
      try {
        await this.cmd.comandoTon({ equipamentoId: x.pivoId, tonId: t, cmd: plano.cmd, rotulo: 'Ligar (sequência na TON)', ackOk: /^pivo_ligando$/,
          janela: { confirmar: this.estadoNovo(t, n0, (e) => e !== 0) } }, x.user, x.cliente);
      } catch (e) {
        // Recusa da TON vem como 502 "TON não aplicou "<cmd>": <motivo> (…)" — traduz o motivo.
        const m = /não aplicou "[^"]*": (pivo_\w+)/.exec(msgErro(e));
        // "já ligado" com a TON parada (ou sem estado) antes do Ligar (13/12/2026, Pivô 11): o 1º envio chegou e a TON
        // partiu, o ack se perdeu no rádio e a REPETIÇÃO (cmd_id novo) recebeu "pivo_ja_ligado" — o NexON dava falha
        // com o pivô irrigando. Confere o estado: partindo/girando = foi o nosso Ligar.
        // 29/12/2026 (Pivô 11, 19/12 10:11): o estado também se perdia no rádio e a partida virava "falhou" com o
        // pivô girando. Sem resposta = segue acompanhando (o acompanhar pergunta de 20 em 20 s e dá falha se a TON
        // não confirmar no tempo); só a TON dizendo que está PARADA dá falha aqui.
        const jaLigado = m?.[1] === 'pivo_ja_ligado' && eAntes !== 1 && eAntes !== 2
          ? await this.estadoPeloRadio(x, t, (st) => st.e !== 0) : false;
        if (jaLigado === true) {
          await x.passo('ton', 'O 1º envio do Ligar chegou (o ack se perdeu no rádio) — a TON está partindo', true);
        } else if (jaLigado === null) {
          await x.passo('ton', 'A TON respondeu "já ligado" à repetição (o 1º envio deve ter chegado) — o estado ainda não voltou pelo rádio; acompanhando', null);
        } else if (m && TXT_RECUSA[m[1]]) { await x.fim('falhou', `A TON não ligou: ${TXT_RECUSA[m[1]]}`); return; }
        else {
          // Sem ack (rádio) OU ack com código que não existe (texto corrompido pelo rádio: 17/12, Pivô 11,
          // "pivo__jgQndo" = "pivo_ligando" embaralhado — o pivô ligou e o NexON dava falha).
          // A TON pode ter recebido e já estar partindo — pergunta o estado antes de dar falha.
          if (!(await this.confirmarPeloEstado(x, t, (st) => st.e !== 0, 5_000))) throw e;
          await x.passo('ton', m ? 'Resposta da TON chegou corrompida pelo rádio, mas a TON está partindo' : 'Sem confirmação do rádio, mas a TON está partindo', true);
        }
      }
      await this.prisma.$executeRaw`
        UPDATE pivo_sequencias SET parar_em = ${plano.pararEm},
          irrigacao = CASE WHEN irrigacao IS NULL THEN NULL ELSE irrigacao || '{"naTon": true}'::jsonb END
        WHERE id = ${x.seqId}`;
      await x.passo('ton', `Plano enviado à TON — parada: ${plano.parada}. A TON executa a sequência sozinha`, true);
      const limiteS = Math.max(5, x.sequencia.pressurizacao_s || 60) + Math.max(5, x.sequencia.confirma_giro_s || 30) + 90;
      const fimLigar = await this.acompanhar(x, alvo, t0, n0, limiteS, (e) => e === 2, false, antes?.f ?? '');
      if (fimLigar === 'cancelado') { await x.fim('interrompida', 'Interrompida pelo Desligar'); return; }
      if (fimLigar === 'ok') { await x.passo('pivo', 'Pivô irrigando — a TON acompanha as paradas e a segurança', true); await x.fim('concluida'); return; }
      await x.fim('falhou', fimLigar);
    } catch (e) {
      await x.fim('falhou', msgErro(e)).catch(() => undefined);
      this.logger.warn(`[pivo-ton] ${x.pivoId} ${x.acao} falhou: ${msgErro(e)}`);
    } finally {
      this.acompanhando.delete(t);
    }
  }

  /** `pivo desligar`: a TON desliga TUDO na hora (spec 6.6) e confirma no ack ("parada executada"). */
  private async desligar(x: ExecutarNaTon, alvo: AlvoTon): Promise<void> {
    let r: { msg: string };
    try {
      r = await this.cmd.comandoTon({ equipamentoId: x.pivoId, tonId: alvo.tonId, cmd: 'pivo desligar', rotulo: 'Parar (sequência na TON)', ackOk: /^pivo_(parada_executada|ja_parado)$|^already_seen$/,
        janela: { confirmar: this.estadoNovo(alvo.tonId, this.n, (e) => e === 0) } }, x.user, x.cliente);
    } catch (e) {
      // Sem ack (rádio): se a TON já está parada, o Desligar valeu.
      // Recusa conhecida da TON = falha de verdade; código desconhecido = ack corrompido pelo rádio → confere o estado.
      const cod = /não aplicou "[^"]*": (pivo_\w+)/.exec((e as any)?.response?.message || (e as Error)?.message || '')?.[1];
      if (cod && TXT_RECUSA[cod]) throw e;
      if (!(await this.confirmarPeloEstado(x, alvo.tonId, (st) => st.e === 0, 5_000))) throw e;
      r = { msg: 'pivo_parada_executada' };
      await x.passo('ton', 'Sem confirmação do rádio, mas a TON está parada', true);
    }
    // Quem pediu (11/12/2026: o registro "Parada executada" não dizia que foi um operador, e parecia parada da TON).
    const nome = x.user?.id
      ? (await this.prisma.usuarios.findFirst({ where: { id: x.user.id.trim() }, select: { nome: true } }).catch(() => null))?.nome?.trim()
      : null;
    const por = nome ? ` — Desligar pedido por ${nome}` : '';
    if (r.msg === 'confirmado_pelo_estado') await x.passo('ton', 'Sem confirmação do rádio, mas o estado da TON mostra o pivô parado', true);
    await x.passo('ton', r.msg === 'pivo_ja_parado'
      ? `TON: pivô já estava parado — saídas do pivô em LOW${por}`
      : `Parada executada pela TON${por}`, true);
    const st = this.status.get(alvo.tonId.trim());
    if (st) st.s = { ...st.s, e: 0, p: 0, f: 'comando_operador', bo: 0, o: '' };   // até o próximo status da TON
  }

  /**
   * Acompanha a TON até `chegou(estado)`: eventos e o passo do status viram passos; falha → texto; sem notícia há 20 s pergunta
   * o estado pelo ack (o status espontâneo do satélite só sai no POLL). 'ok' | 'cancelado' | erro.
   */
  private async acompanhar(x: ExecutarNaTon, alvo: AlvoTon, t0: number, n0: number, limiteS: number, chegou: (e: number) => boolean, desligando = false, motivoAntes = ''): Promise<string> {
    const t = alvo.tonId;
    const id8 = idCurto(x.seqId);
    const vistos = new Set<object>();
    const passosVistos = new Set<string>();
    const dir = x.acao === 'girar_esquerda' ? 'E' : 'D';
    /** Passo novo (por evento OU pelo código do status): grava uma vez só. */
    const passoUmaVez = async (txt: string, ok: boolean | null = true) => {
      if (passosVistos.has(txt)) return;
      passosVistos.add(txt);
      await x.passo('ton', txt, ok);
    };
    let ultimaPergunta = Date.now();
    let saiuDoParado = false;
    let conferidoEm = 0;
    while (Date.now() - t0 < limiteS * 1000) {
      if (x.ctl.cancelar && !desligando) return 'cancelado';
      for (const ev of (this.eventos.get(t) ?? []).filter((v) => v.n > n0)) {
        if (vistos.has(ev)) continue;
        vistos.add(ev);
        if (!desligando && ev.id && ev.id !== id8) continue;   // evento de outra ordem (a parada anterior atrasada no rádio)
        if (ev.t === 'passo' && TXT_PASSO[ev.x]) await passoUmaVez(TXT_PASSO[ev.x]);
        else if (ev.t === 'alerta') await x.passo('ton', TXT_AVISO[ev.x] ?? `Alerta da TON: ${ev.x}`, false);
        else if (ev.t === 'parado' && !desligando && !PARADA_NORMAL.has(ev.x)) return `Falha na TON: ${TXT_FALHA[ev.x] ?? ev.x}`;
      }
      const st = this.status.get(t);
      if (st && st.n > n0) {
        if (st.s.e !== 0) saiuDoParado = true;
        const txtN = TXT_PASSO_N[st.s.p]?.(dir);
        if (txtN) await passoUmaVez(txtN);
        if (chegou(st.s.e) && (desligando || st.s.e !== 0)) {
          return 'ok';
        }
        if (!desligando && st.s.e === 0 && st.s.f && (saiuDoParado || Date.now() - t0 > 3000)) {
          // 24/12/2026, Pivô 11: o status da parada ANTERIOR (queda de pressão) chegou atrasado pelo rádio, depois
          // do Ligar aceito, e a partida virou "falhou" com o pivô irrigando 37 min. Mesmo motivo de
          // antes = pode ser o velho: pergunta à TON, e só a resposta dela dá a falha.
          if (st.s.f !== motivoAntes) return `Falha na TON: ${TXT_FALHA[st.s.f] ?? st.s.f}`;
          if (Date.now() - conferidoEm >= 10_000) {
            conferidoEm = Date.now();
            ultimaPergunta = conferidoEm;
            const r = await this.lerEstadoPeloAck(x.pivoId, t, x.user, x.cliente).catch(() => null);
            if (r?.e === 0) return `Falha na TON: ${TXT_FALHA[r.f] ?? (r.f || 'a TON não partiu')}`;
          }
        }
      }
      // Reserva: o gateway já faz um POLL de confirmação ~3 s depois de cada comando (traz o status
      // do pivô). Perguntar mais vezes satura o LoRa (ack → POLL → ~3 s de resposta) e o próximo
      // comando — o Desligar — colide. Só pergunta se nada chegou há 20 s.
      const ultimaNoticia = Math.max(this.status.get(t)?.em ?? 0, ultimaPergunta);
      if (Date.now() - ultimaNoticia >= 20000) {
        ultimaPergunta = Date.now();
        await this.lerEstadoPeloAck(x.pivoId, t, x.user, x.cliente).catch(() => undefined);
        continue;
      }
      await sleep(700);
    }
    return desligando ? 'A TON não confirmou a parada no tempo' : 'A TON não confirmou o pivô irrigando no tempo';
  }

  // ------------------------------------------------------------------ protocolo LoRa binário (rev 16)
  // docs/IOT-LORA-PROTOCOLO-BINARIO.md. A SL não tem tópico: o NexON fala com a TM (`lnx …`) e a TM
  // publica o feedback em lnx/evento (BIs/BOs crus + motivo + ângulo). Aqui vira o mesmo StatusTon.

  /** Mapa de I/O por papel das TONs binárias (do alvo), para traduzir os bits crus do feedback. */
  private readonly alvoBin = new Map<string, { a: AlvoTon; pivoId: string; em: number }>();

  private async alvoDaTonBin(tonId: string): Promise<AlvoTon | null> {
    const c = this.alvoBin.get(tonId);
    if (c && Date.now() - c.em < 10 * 60_000) return c.a;
    const r = await this.prisma.$queryRaw<Array<{ pivo: string }>>`
      SELECT DISTINCT TRIM(p.equipamento_id) AS pivo FROM ton_bo b JOIN equipamento_pontos p ON p.id = b.equipamento_ponto_id
      WHERE TRIM(b.ton_id) = ${tonId} AND b.deleted_at IS NULL AND b.ativo AND p.deleted_at IS NULL AND p.tipo = 'comando'
        AND (lower(p.nome) LIKE '%direit%' OR lower(p.nome) LIKE '%esquerd%') LIMIT 1`.catch(() => []);
    if (!r[0]) return null;
    return this.alvo(r[0].pivo).catch(() => null);
  }

  /** Feedback cru (BIs/BOs da placa) → StatusTon do pivô (bits por papel, como o glue pivo.cpp publica). */
  static statusDoLnx(e: EventoLnx, a: AlvoTon): StatusTon {
    const bit = (m: number, n: number) => !!n && ((m >> (n - 1)) & 1) === 1;
    const boRaw = Number(e.bo) || 0, biRaw = Number(e.bi) || 0;
    let bo = 0, bi = 0;
    a.bo.forEach((n, k) => { if (bit(boRaw, n)) bo |= 1 << k; });
    a.bi.forEach((n, k) => { if (n && (bit(biRaw, n) !== (a.inv[k] === '1'))) bi |= 1 << k; });
    const giro = (bo & 4) || (bo & 8);
    const giroOk = ((bo & 4) && (a.bi[2] ? bi & 4 : 1)) || ((bo & 8) && (a.bi[3] ? bi & 8 : 1));
    const algum = bo !== 0 || bit(boRaw, a.ligado);
    const mot = Number(e.mot) || 0;
    // Motivo de PARADA no feedback = a sequência da TON está parada, mesmo com saída ainda alta (30/12/2026:
    // depois da falha a válvula segue aberta até a bomba confirmar que desligou — até 3 min — e o NexON lia
    // "partindo", ficando preso em "Ordem enviada"). 6/14/15/20 são avisos de evento, não parada.
    const parada = MOTIVO_PARADA_LNX.has(mot);
    const est = parada ? 0 : giro && giroOk ? 2 : algum ? 1 : 0;
    if (est === 2) bo |= 64;
    return {
      e: est, p: 0, f: est === 0 ? (MOTIVO_LNX[mot] ?? String(mot)) : '', d: bo & 8 ? 'E' : 'D', a: 1, pm: -1,
      an: typeof e.ang === 'number' ? e.ang : null, pc: 0, al: 0, bi, bo, at: 0, o: '',
    };
  }

  private async receberLnx(tonId: string, e: EventoLnx) {
    if ((e.ev !== 'resposta' && e.ev !== 'alarme') || (e.cod !== 4 && e.cod !== 5)) return;
    await this.gravarEntradasLnx(tonId, e);
    const a = await this.alvoDaTonBin(tonId);
    if (!a) return;
    this.aplicarStatus(tonId, PivoTonService.statusDoLnx(e, a));
  }

  /**
   * BIs crus do feedback → equipamento_io_estado (d1..d8), como o `<base>/inputs` do MQTT. A SL binária não
   * fala MQTT: sem isto as travas do Ligar (giro, chave Remoto) liam "sem leitura" e recusavam. Mescla
   * com o que já houver (s1 etc.). Nunca lança.
   */
  private async gravarEntradasLnx(tonId: string, e: EventoLnx): Promise<void> {
    if (typeof e.bi !== 'number' || !Number.isFinite(e.bi)) return;
    const estado: Record<string, number> = {};
    for (let n = 1; n <= 8; n++) estado[`d${n}`] = (e.bi >> (n - 1)) & 1;
    const json = JSON.stringify(estado);
    await this.prisma.$executeRaw`
      INSERT INTO equipamento_io_estado (equipamento_id, inputs, updated_at)
      VALUES (${tonId}, ${json}::jsonb, now())
      ON CONFLICT (equipamento_id)
      DO UPDATE SET inputs = COALESCE(equipamento_io_estado.inputs, '{}'::jsonb) || ${json}::jsonb, updated_at = now()`
      .catch((err: any) => this.logger.warn(`[pivo-ton] entradas da SL ${tonId} (LoRa binário) não gravadas: ${err?.message ?? err}`));
  }

  /** Ordem/Parar pela TM. Nunca lança: termina a linha com fim(). */
  private async executarBinario(x: ExecutarNaTon, alvo: AlvoTon, lb: TonBinaria): Promise<void> {
    const t = alvo.tonId;
    this.acompanhando.add(t);
    const msgErro = (e: any) => e?.response?.message || e?.message || String(e);
    const txtMot = (m: number) => TXT_FALHA[MOTIVO_LNX[m]] ?? TXT_MOTIVO_LNX[m] ?? `motivo ${m}`;
    // Bomba remota ligada por esta partida: qualquer falha daqui em diante desliga a bomba (30/12/2026 —
    // a ordem foi recusada e a bomba ficou ligada sozinha na TON do bombeamento).
    let bombaLigada = false;
    const falhou = async (motivo: string) => {
      if (bombaLigada) {
        const ok = await this.pararBombaBin(alvo).then(() => true, () => false);
        motivo += ok ? ' — bomba desligada' : ' — ⚠️ não consegui desligar a bomba pelo rádio, confira no painel';
      }
      await x.fim('falhou', motivo);
    };
    try {
      if (x.acao === 'desligar' || x.reiniciar) {
        const ev = await this.lora.pedir(lb, 'parar');
        if (ev.ev !== 'resposta') { await x.fim('falhou', 'A TON não confirmou o Parar pelo rádio (TM tentou 4 vezes)'); return; }
        if (alvo.bomba) await this.pararBombaBin(alvo).catch(() => undefined);
        await x.passo('ton', 'Parada executada pela TON (protocolo LoRa binário)', true);
        if (x.acao === 'desligar') { await x.fim('concluida'); return; }
        if (x.ctl.cancelar) { await x.fim('interrompida', 'Interrompida pelo Desligar'); return; }
        await x.passo('reinicio', 'Pivô parado — religando com as novas opções', true);
      }
      const plano = this.montarLigar(x, await this.encoderNaTon(x.pivoId, t, false));
      const tok = plano.cmd.split(' ');   // pivo ligar <id> <d|e> <agua> <pm> <canhao> <g|t> <valor> [f a b …]
      const [dir, agua, pm, canhao, tipo, valor] = [tok[3], tok[4] === '1', Number(tok[5]), tok[6] === '1', tok[7], Number(tok[8])];
      if (tipo !== 'g') throw new Error('Parada por tempo não existe no protocolo LoRa binário: calibre o encoder e use graus ou voltas.');
      if (valor > 4095) throw new Error('O protocolo LoRa binário vai até 4095° por ordem (11 voltas): divida a irrigação.');
      const trechos: number[] = tok[9] === 'f' ? tok.slice(10).map(Number) : [];
      if (trechos.length > 2) throw new Error('O protocolo LoRa binário aceita um trecho sem canhão por ordem.');
      const bitBo = (n: number) => (n ? 1 << (n - 1) : 0);
      let mask = bitBo(dir === 'd' ? alvo.bo[2] : alvo.bo[3]) | bitBo(alvo.bo[4]) | bitBo(alvo.ligado);
      if (agua && !alvo.bomba) mask |= bitBo(alvo.bo[0]) | bitBo(alvo.bo[1]);
      else if (agua) mask |= bitBo(alvo.bo[1]);
      if (canhao) mask |= bitBo(alvo.bo[5]);
      if (agua && alvo.bomba) { await this.ligarBombaBin(x, alvo); bombaLigada = true; }
      const desl = trechos[0] ?? 0, liga = trechos[1] ?? 0;
      const ev = await this.lora.pedir(lb, 'ordem', `${mask.toString(16)} ${Math.round(pm / 10)} 0 ${valor} ${desl} ${liga} 0 0 0`);
      if (ev.ev !== 'resposta') { await falhou('A TON não respondeu à ordem pelo rádio (TM tentou 4 vezes)'); return; }
      const mot = Number(ev.mot) || 0;
      // 3/20/14 são avisos de evento ANTERIOR, não recusa desta ordem (30/12/2026: a TON executou a ordem e a resposta
      // trouxe o 14 de um quadro inválido de antes da regravação — o NexON deu falha e desligou a bomba com o pivô partindo).
      if (mot && mot !== 20 && mot !== 3 && mot !== 14) { await falhou(`A TON não ligou: ${txtMot(mot)}`); return; }
      await this.prisma.$executeRaw`
        UPDATE pivo_sequencias SET parar_em = ${plano.pararEm},
          irrigacao = CASE WHEN irrigacao IS NULL THEN NULL ELSE irrigacao || '{"naTon": true}'::jsonb END
        WHERE id = ${x.seqId}`;
      await x.passo('ton', `Ordem enviada à TON pelo LoRa binário — parada: ${plano.parada}. A TON executa a sequência sozinha`, true);
      const limiteS = Math.max(5, x.sequencia.pressurizacao_s || 60) + Math.max(5, x.sequencia.confirma_giro_s || 30) + 90;
      const t0 = Date.now();
      let partiu = false;
      while (Date.now() - t0 < limiteS * 1000) {
        if (x.ctl.cancelar) { await x.fim('interrompida', 'Interrompida pelo Desligar'); return; }
        await sleep(5_000);
        const c = await this.lora.pedir(lb, 'consulta').catch(() => null);   // partida: consulta a cada 5 s (§12)
        const st = this.status.get(t)?.s;
        if (!c || !st) continue;
        if (st.e !== 0) partiu = true;
        if (st.e === 2) { await x.passo('pivo', 'Pivô irrigando — a TON acompanha as paradas e a segurança', true); await x.fim('concluida'); return; }
        if (st.e === 0 && (partiu || Date.now() - t0 > 15_000) && !PARADA_NORMAL.has(st.f)) { await falhou(`Falha na TON: ${TXT_FALHA[st.f] ?? txtMot(Number(c.mot) || 0)}`); return; }
      }
      await falhou('A TON não confirmou o pivô irrigando no tempo');
    } catch (e) {
      if (bombaLigada) await this.pararBombaBin(alvo).catch(() => undefined);
      await x.fim('falhou', msgErro(e)).catch(() => undefined);
      this.logger.warn(`[pivo-ton] ${x.pivoId} ${x.acao} (LoRa binário) falhou: ${msgErro(e)}`);
    } finally {
      this.acompanhando.delete(t);
    }
  }

  /** Bomba em outra TON (pump binário): acionar saídas com a BO de ligar (§12, passo 1). */
  private async tonDaBombaBin(alvo: AlvoTon): Promise<TonBinaria> {
    const r = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT TRIM(id) AS id FROM equipamentos WHERE UPPER(TRIM(mac_address)) = ${alvo.bomba!.mac} AND deleted_at IS NULL LIMIT 1`;
    const tb = r[0] ? await this.lora.tonBinaria(r[0].id) : null;
    if (!tb) throw new Error('A TON do bombeamento não está no protocolo LoRa binário (cadastre-a na mesma TM).');
    return tb;
  }

  private async ligarBombaBin(x: ExecutarNaTon, alvo: AlvoTon) {
    const tb = await this.tonDaBombaBin(alvo);
    const ev = await this.lora.pedir(tb, 'acionar', (1 << (alvo.bomba!.liga - 1)).toString(16));
    if (ev.ev !== 'resposta') throw new Error('O pump não respondeu pelo rádio (TM tentou 4 vezes).');
    if (!((Number(ev.bo) >> (alvo.bomba!.liga - 1)) & 1)) throw new Error(`O pump não ligou a BO${String(alvo.bomba!.liga).padStart(2, '0')}${ev.mot ? ` (motivo ${ev.mot})` : ''}.`);
    await x.passo('ton', `Bombeamento ligado no pump (BO${String(alvo.bomba!.liga).padStart(2, '0')}) pelo LoRa binário`, true);
  }

  private async pararBombaBin(alvo: AlvoTon) {
    const tb = await this.tonDaBombaBin(alvo);
    const ev = await this.lora.pedir(tb, 'parar');
    if (ev.ev !== 'resposta') throw new Error('O pump não confirmou o Parar pelo rádio.');
  }
}
