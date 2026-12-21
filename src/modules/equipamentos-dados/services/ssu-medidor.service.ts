import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/core';
import { horasDoBloco, keDoBloco } from '@/shared/util/ssu-bucket';
import { TipoHorario, type DadosUnidade, type TarifasConcessionaria } from '../interfaces/calculo-custos.interface';
import { AgregadoDiarioService } from './agregado-diario.service';
import { CAP_POTENCIA_GLITCH_KW, diaLocal, somarDias } from './agregado-diario';
import { ClassificacaoHorariosService } from './classificacao-horarios.service';
import { ATRASO_MAX_SSU_DIAS, MEDIDO_EM_SSU_SQL, diasDoPeriodo, inicioDoDiaUtc } from './fluxo-energia';
import {
  agruparUltrapassagens, avaliarDemanda, contratadaValida, fatorPotencia, fpPorHora, intervaloAtual, janelas15, janelaTxt,
  kwComSinal, maximosDoMes, medidaDosPulsos, potenciaUltimoMinuto, projetar, ultrapassou, type Contratadas, type Janela, type Medida,
} from './ssu-medidor.util';

export type PeriodoSsu = 'hoje' | 'semana' | 'mes' | 'ano';

/** Sem leitura por mais que isto = sem comunicação (parcial de minuto; bloco de 15 min perdido duas vezes). */
const LIMITE_MIN_MS = 5 * 60_000;
const LIMITE_BLOCO_MS = 35 * 60_000;
const BRT_MS = 3 * 3_600_000;
const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

interface Cadastro {
  contr: Contratadas;
  unidade: DadosUnidade;
  horarios: { hora_inicio_ponta: number; hora_fim_ponta: number; hora_inicio_irrigante_decimal: number; hora_fim_irrigante: number } | undefined;
}

const iso = (t: number | null | undefined) => (t == null ? null : new Date(t).toISOString());
const r = (v: number | null | undefined, casas = 3) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** casas) / 10 ** casas);

/**
 * Modal do Medidor da Concessionária (SSU) — web e apps só desenham (NEXON-246, docs/MEDIDOR-SSU.md).
 * Duas fontes: TON-V2 (parcial de minuto em `ssu_minutos` + bloco do medidor em `equipamentos_dados`) e
 * gateway A-966 (só o bloco fechado de 15 min: média parcial e projeção não existem e saem null).
 */
@Injectable()
export class SsuMedidorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly horarios: ClassificacaoHorariosService,
    private readonly agregado: AgregadoDiarioService,
  ) {}

  /** Intervalo de 15 min, grandezas ao vivo e avisos. Leve: a tela consulta a cada 20 s. */
  async aoVivo(equipamentoId: string, agora = Date.now()) {
    const id = equipamentoId.trim();
    const [cad, ultimo] = await Promise.all([this.cadastro(id), this.ultimoBloco(id)]);
    const desde = new Date(agora - 3 * 3_600_000);
    const [minutos, blocos] = await Promise.all([this.minutos(id, desde), this.blocos(id, desde, new Date(agora + 60_000))]);

    const ultMin = minutos[minutos.length - 1] ?? null;
    // TON-V2 publica `fmt`/`seg`; sem eles é o A-966, que não tem parcial.
    const porMinuto = !!ultMin || ultimo?.dados?.fmt !== undefined || ultimo?.dados?.seg !== undefined;
    const ultimaLeitura = Math.max(ultMin?.fim ?? 0, ultimo?.t ?? 0) || null;
    const online = ultimaLeitura != null && agora - ultimaLeitura <= (porMinuto ? LIMITE_MIN_MS : LIMITE_BLOCO_MS);

    const base = {
      agora: iso(agora)!,
      fonte: porMinuto ? ('minuto' as const) : ('bloco' as const),
      comunicacao: { online, ultima_leitura: iso(ultimaLeitura) },
      contratadas: { carga_kw: cad.contr.carga, geracao_kw: cad.contr.geracao },
    };
    if (!online) {
      const ref = ultimo ? this.medida(ultimo.dados, ultimo.t) : null;
      const kw = ref ? ref.c - ref.i : null;
      const d = avaliarDemanda({ potencia: null, media: null, projecao: null, ultimo: kw }, cad.contr);
      return {
        ...base,
        intervalo: null,
        demanda: { ...d, situacao: 'normal' as const, tolerancia_kw: r(d.tolerancia_kw) },
        grandezas: { potencia_kw: null, reativo_kvar: null, fp_atual: null, fp_apurado: null },
        avisos: [] as Array<{ tipo: 'alerta' | 'alarme'; texto: string }>,
      };
    }

    const blocoH = ultimo ? horasDoBloco(ultimo.dados) : 0.25;
    const fechaBloco = ultMin?.seg != null ? ultMin.fim + ultMin.seg * 1000 : (blocos[blocos.length - 1]?.fim ?? ultimo?.t ?? agora) + blocoH * 3_600_000;
    const int = intervaloAtual(fechaBloco, Math.round(blocoH * 3_600_000), agora);
    const fechada = janelas15(blocos).filter((j) => j.fim <= int.ini).pop() ?? null;
    // Só o intervalo imediatamente anterior vale como "último"; o A-966 pode atrasar um bloco.
    const ultimaJanela = fechada && int.ini - fechada.fim <= (porMinuto ? 0 : 15 * 60_000) ? fechada : null;

    const { media, projecao } = projetar(minutos, int.fecha);
    const vivo = porMinuto ? potenciaUltimoMinuto(minutos) : ultimaJanela ? { kw: ultimaJanela.kw, kvar: ultimaJanela.kvar } : null;
    const medidasFp: Medida[] = blocos.length ? blocos : minutos;
    const horaAtual = Math.floor(agora / 3_600_000) * 3_600_000;
    const apurado = fpPorHora(medidasFp, agora).filter((h) => h.t === horaAtual - 3_600_000 || (!porMinuto && h.t === horaAtual - 7_200_000)).pop() ?? null;
    const demanda = avaliarDemanda({ potencia: vivo?.kw ?? null, media, projecao, ultimo: ultimaJanela?.kw ?? null }, cad.contr);
    const fpAtual = vivo ? fatorPotencia(vivo.kw, vivo.kvar) : null;

    const avisos: Array<{ tipo: 'alerta' | 'alarme'; texto: string }> = [];
    if (ultimaJanela && demanda.situacao === 'alarme') {
      avisos.push({ tipo: 'alarme', texto: `Alarme · ultrapassagem no intervalo ${janelaTxt(ultimaJanela.ini, ultimaJanela.fim)} · média ${kwComSinal(ultimaJanela.kw)} kW` });
    }
    if (projecao != null && ultrapassou(projecao, cad.contr)) {
      avisos.push({ tipo: 'alerta', texto: 'Alerta · projeção acima da tolerância, ultrapassagem prevista neste intervalo' });
    }

    return {
      ...base,
      intervalo: {
        inicio: iso(int.ini)!, fim: iso(int.fim)!, fecha_em: iso(int.fecha)!,
        ultimo_kw: r(ultimaJanela?.kw), media_kw: r(media), projecao_kw: r(projecao),
      },
      demanda: { ...demanda, tolerancia_kw: r(demanda.tolerancia_kw), pct: r(demanda.pct, 1), pct_projecao: r(demanda.pct_projecao, 1) },
      grandezas: {
        potencia_kw: r(vivo?.kw),
        reativo_kvar: r(vivo?.kvar),
        fp_atual: fpAtual ? { valor: r(fpAtual.fp), natureza: fpAtual.natureza } : null,
        fp_apurado: apurado ? { valor: r(apurado.fp), natureza: apurado.natureza, inicio: iso(apurado.t), fim: iso(apurado.t + 3_600_000) } : null,
      },
      avisos,
    };
  }

  /** Energia do ciclo por posto e máximos do mês. O ciclo é o mês civil: o cadastro não tem a data de leitura. */
  async mes(equipamentoId: string, agora = Date.now()) {
    const id = equipamentoId.trim();
    const referencia = diaLocal(new Date(agora)).slice(0, 7);
    const inicio = inicioDoDiaUtc(`${referencia}-01`);
    // 1 min a mais no começo: o bloco que fecha à meia-noite do dia 1 é do mês anterior.
    const [cad, blocos] = await Promise.all([this.cadastro(id), this.blocos(id, new Date(inicio.getTime() + 60_000), new Date(agora + 60_000))]);

    const zero = () => ({ consumida_kwh: 0, injetada_kwh: 0 });
    const p = { ponta: zero(), fora_ponta: zero(), reservado: zero() };
    for (const b of blocos) {
      const k = this.posto(b, cad);
      p[k].consumida_kwh += b.c;
      p[k].injetada_kwh += b.i;
    }
    const tem = blocos.length > 0;
    const linha = (posto: string, nome: string, v: { consumida_kwh: number; injetada_kwh: number }) =>
      ({ posto, nome, consumida_kwh: tem ? r(v.consumida_kwh, 2) : null, injetada_kwh: tem ? r(v.injetada_kwh, 2) : null });
    const total = { consumida_kwh: blocos.reduce((a, b) => a + b.c, 0), injetada_kwh: blocos.reduce((a, b) => a + b.i, 0) };
    const m = maximosDoMes(blocos, agora);
    const max = (v: { valor: number; em: number } | null) => (v ? { valor: r(v.valor), em: iso(v.em) } : null);
    return {
      ciclo: {
        referencia,
        inicio: inicio.toISOString(),
        total: linha('total', 'Total', total),
        postos: [
          linha('ponta', 'Ponta', p.ponta),
          linha('fora_ponta', 'Fora de ponta', p.fora_ponta),
          ...(cad.unidade.irrigante ? [linha('reservado', 'Horário reservado', p.reservado)] : []),
        ],
      },
      maximos: {
        demanda_pos: max(m.demanda_pos), demanda_neg: max(m.demanda_neg),
        reativo_pos: max(m.reativo_pos), reativo_neg: max(m.reativo_neg),
        fp_ind: max(m.fp_ind), fp_cap: max(m.fp_cap),
      },
    };
  }

  /** Hoje = curva de potência; Semana/Mês = kWh por dia; Ano = kWh por mês. Sem dado = null, nunca zero. */
  async analise(equipamentoId: string, periodo: PeriodoSsu, agora = Date.now()) {
    const id = equipamentoId.trim();
    const hoje = diaLocal(new Date(agora));
    if (periodo === 'hoje') {
      const ini = inicioDoDiaUtc(hoje);
      const [cad, minutos, blocos] = await Promise.all([
        this.cadastro(id), this.minutos(id, new Date(ini.getTime() + 15_000)), this.blocos(id, new Date(ini.getTime() + 60_000), new Date(agora + 60_000)),
      ]);
      const passoMin = minutos.length ? 5 : 15;
      const m = new Map<number, { e: number; h: number }>();
      for (const x of minutos.length ? minutos : blocos) {
        const passo = passoMin * 60_000;
        const t = Math.floor((x.fim - (x.h * 3_600_000) / 2) / passo) * passo;
        const a = m.get(t) ?? { e: 0, h: 0 };
        a.e += x.c - x.i; a.h += x.h;
        m.set(t, a);
      }
      return {
        periodo, inicio: ini.toISOString(), fim: new Date(ini.getTime() + 86_400_000).toISOString(), passo_min: passoMin,
        contratadas: { carga_kw: cad.contr.carga, geracao_kw: cad.contr.geracao },
        pontos: [...m.entries()].sort((a, b) => a[0] - b[0]).map(([t, a]) => ({ em: iso(t)!, kw: r(a.e / a.h) })),
      };
    }

    const { inicio, fim } = periodo === 'ano' ? { inicio: `${hoje.slice(0, 4)}-01-01`, fim: `${hoje.slice(0, 4)}-12-31` } : diasDoPeriodo(periodo, hoje);
    const medidos = (await this.agregado.fluxoPorDia(id, inicio, fim < hoje ? somarDias(fim, 1) : somarDias(hoje, 1))).filter((d) => Number(d.leituras) > 0);
    const soma = (dias: typeof medidos) => (dias.length
      ? { consumida_kwh: r(dias.reduce((a, d) => a + Number(d.consumida_kwh ?? 0), 0), 2), injetada_kwh: r(dias.reduce((a, d) => a + Number(d.injetada_kwh ?? 0), 0), 2) }
      : { consumida_kwh: null, injetada_kwh: null });
    if (periodo === 'ano') {
      const itens = MESES.map((rotulo, i) => {
        const chave = `${hoje.slice(0, 4)}-${String(i + 1).padStart(2, '0')}`;
        return { chave, rotulo, ...soma(medidos.filter((d) => d.dia.startsWith(chave))) };
      });
      return { periodo, inicio, fim, itens };
    }
    const itens: Array<{ chave: string; rotulo: string; consumida_kwh: number | null; injetada_kwh: number | null }> = [];
    for (let d = inicio; d <= fim; d = somarDias(d, 1)) {
      itens.push({ chave: d, rotulo: `${d.slice(8)}/${d.slice(5, 7)}`, ...soma(medidos.filter((x) => x.dia === d)) });
    }
    return { periodo, inicio, fim, itens };
  }

  /** Ultrapassagens da demanda contratada no período (Histórico de eventos), já agrupadas. */
  async ultrapassagens(equipamentoId: string, desde: Date, ate: Date): Promise<{ contr: Contratadas; grupos: Janela[][] }> {
    const id = equipamentoId.trim();
    const cad = await this.cadastro(id);
    if (!cad.contr.carga && !cad.contr.geracao) return { contr: cad.contr, grupos: [] };
    // A janela em andamento (medidor de 5 min) ainda não conta.
    const agora = Date.now();
    const js = janelas15(await this.blocos(id, desde, ate)).filter((j) => j.fim <= agora + 30_000);
    return { contr: cad.contr, grupos: agruparUltrapassagens(js, cad.contr) };
  }

  // ───────────────────────────── leitura ─────────────────────────────

  /** Posto tarifário no instante (ponta, fora de ponta ou reservado). */
  async postoEm(equipamentoId: string, em: Date): Promise<'ponta' | 'fora_ponta' | 'reservado'> {
    return this.posto({ fim: em.getTime(), h: 0 }, await this.cadastro(equipamentoId.trim()));
  }

  private posto(b: Pick<Medida, 'fim' | 'h'>, cad: Cadastro): 'ponta' | 'fora_ponta' | 'reservado' {
    // O classificador lê os componentes UTC como hora de Brasília.
    const meio = new Date(b.fim - (b.h * 3_600_000) / 2 - BRT_MS);
    const { tipo } = this.horarios.classificar(meio, cad.unidade, {} as TarifasConcessionaria, cad.horarios);
    if (tipo === TipoHorario.PONTA) return 'ponta';
    // Horário reservado só existe para irrigante/aquicultor; nos demais é fora de ponta.
    return cad.unidade.irrigante && (tipo === TipoHorario.IRRIGANTE || tipo === TipoHorario.RESERVADO) ? 'reservado' : 'fora_ponta';
  }

  private async cadastro(id: string): Promise<Cadastro> {
    const [x] = await this.prisma.$queryRaw<Array<{ carga: unknown; geracao: unknown; irrigante: boolean | null; subgrupo: string | null; hp: unknown; fp: unknown; hr: unknown; fr: unknown }>>`
      SELECT u.demanda_carga AS carga, u.demanda_geracao AS geracao, u.irrigante, u.subgrupo,
             c.hora_inicio_ponta AS hp, c.hora_fim_ponta AS fp, c.hora_inicio_reservado AS hr, c.hora_fim_reservado AS fr
      FROM equipamentos e
      LEFT JOIN equipamentos pai ON pai.id = e.equipamento_pai_id
      LEFT JOIN unidades u ON u.id = COALESCE(e.unidade_id, pai.unidade_id)
      LEFT JOIN concessionarias_energia c ON c.id = u.concessionaria_id AND c.deleted_at IS NULL
      WHERE e.id = ${id}::bpchar`;
    if (!x) throw new NotFoundException(`Equipamento ${id} não encontrado`);
    return {
      contr: { carga: contratadaValida(x.carga), geracao: contratadaValida(x.geracao) },
      // Grupo A fixo: aqui interessa o posto, não a tarifa (no grupo B o classificador não separa ponta).
      unidade: { grupo: 'A', subgrupo: x.subgrupo ?? '', irrigante: !!x.irrigante } as unknown as DadosUnidade,
      horarios: x.hp == null ? undefined : {
        hora_inicio_ponta: Number(x.hp), hora_fim_ponta: Number(x.fp), hora_inicio_irrigante_decimal: Number(x.hr), hora_fim_irrigante: Number(x.fr),
      },
    };
  }

  private medida(d: any, t: number): Medida {
    const p = d?.data && typeof d.data === 'object' ? d.data : d ?? {};
    return medidaDosPulsos({ ...p, phf: d?._aupus_glitch_phf ? 0 : p.phf }, keDoBloco(d), horasDoBloco(d), t);
  }

  private async ultimoBloco(id: string): Promise<{ t: number; dados: any } | null> {
    const [x] = await this.prisma.$queryRaw<Array<{ t: Date; dados: any }>>`
      SELECT timestamp_dados AS t, dados FROM equipamentos_dados
      WHERE equipamento_id = ${id}::bpchar ORDER BY timestamp_dados DESC LIMIT 1`;
    return x ? { t: new Date(x.t).getTime(), dados: x.dados } : null;
  }

  /** Blocos fechados do medidor, pela hora da medição. `potencia_ativa_kw` nula = leitura descartada na ingestão (boot, glitch). */
  private async blocos(id: string, desde: Date, ate: Date): Promise<Medida[]> {
    const rows = await this.prisma.$queryRaw<Array<{ t: Date; dados: any }>>`
      SELECT t, dados FROM (
        SELECT ${MEDIDO_EM_SSU_SQL} AS t,
               (dados - 'min' - 'time' - 'ver') || jsonb_build_object('data', COALESCE(dados->'data', '{}'::jsonb) - 'frame') AS dados
        FROM equipamentos_dados
        WHERE equipamento_id = ${id}::bpchar
          AND timestamp_dados >= ${new Date(desde.getTime() - 10 * 60_000)}
          AND timestamp_dados < ${new Date(ate.getTime() + ATRASO_MAX_SSU_DIAS * 86_400_000)}
          AND dados ? 'NSU' AND potencia_ativa_kw IS NOT NULL AND ABS(potencia_ativa_kw) < ${CAP_POTENCIA_GLITCH_KW}
      ) b
      WHERE t >= ${desde} AND t < ${ate}
      ORDER BY t`;
    return rows.map((x) => {
      const d = x.dados?.data?.phf === undefined && x.dados?.data?.phr === undefined ? { ...x.dados, data: undefined } : x.dados;
      return this.medida(d, new Date(x.t).getTime());
    });
  }

  /** Parcial de 30 s ou 1 min da TON-V2. `seg` = quanto falta para o bloco do medidor fechar, no carimbo. */
  private async minutos(id: string, desde: Date): Promise<Array<Medida & { seg: number | null }>> {
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT ts, seg, ke, dur, phf, phr, qhfi, qhfc, qhri, qhrc FROM ssu_minutos
      WHERE equipamento_id = ${id}::bpchar AND ts >= ${desde} ORDER BY ts`;
    return rows.map((m) => ({
      ...medidaDosPulsos(m, Number(m.ke) || keDoBloco({ fmt: 2 }), (Number(m.dur) || 60) / 3600, new Date(m.ts).getTime()),
      seg: m.seg == null ? null : Number(m.seg),
    }));
  }
}
