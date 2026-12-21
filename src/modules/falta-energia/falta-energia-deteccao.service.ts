import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '@/core';
import { novoId26 } from '@/core/common/cliente-info';
import { MailService } from '@/core/mail/mail.service';
import { NotificacoesPushService } from '@/core/modules/usuarios/notificacoes-push.service';
import { WhatsappService } from '../monitoramento-fv/notificacao/whatsapp.service';
import { RegrasNotificacaoService } from '../regras-notificacao/regras-notificacao.service';
import { FaltaEnergiaService } from './falta-energia.service';
import {
  avaliar,
  confirmar,
  horaBrasilia,
  lerInversor,
  mensagemDeteccao,
  EVENTO_DA_DETECCAO,
  type CfgDeteccao,
  type LeituraInversor,
  type TipoDeteccao,
} from './falta-energia-deteccao.regras';

/** Leitura de inversor mais velha que isso não conta (publicam a cada ~1 min). */
const LEITURA_MAX_S = 180;
/** TON sem mensagem há mais que isso = sem comunicação (não decide nada). */
const TON_MAX_S = 180;

interface Regra extends CfgDeteccao {
  unidade_id: string;
  ton_id: string;
  bi: string;
  confirmar_s: number;
  modo: 'registrar' | 'ativo';
  notificar: boolean;
}

/**
 * Detecção de falta de energia / falta de fase / DJ caído por unidade (falta_energia_regra_unidade).
 * Modo 'registrar': só grava em falta_energia_deteccoes (aparece no Histórico para a Aupus).
 * Não abre chamado, não chama o robô da Equatorial, não notifica ninguém.
 */
@Injectable()
export class FaltaEnergiaDeteccaoService {
  private readonly logger = new Logger(FaltaEnergiaDeteccaoService.name);
  private rodando = false;
  private pendentes = new Map<string, { tipo: TipoDeteccao; desde: number } | null>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly falta: FaltaEnergiaService,
    private readonly regras: RegrasNotificacaoService,
    private readonly whatsapp: WhatsappService,
    private readonly mail: MailService,
    private readonly push: NotificacoesPushService,
  ) {}

  @Interval(15_000)
  async tick() {
    if (this.rodando) return;
    this.rodando = true;
    try {
      const regras = await this.prisma.$queryRaw<any[]>`SELECT * FROM falta_energia_regra_unidade`.catch(() => [] as any[]);
      for (const r of regras) {
        try {
          await this.avaliarUnidade({
            unidade_id: String(r.unidade_id).trim(),
            ton_id: String(r.ton_id).trim(),
            bi: r.bi,
            bi_ok_valor: Number(r.bi_ok_valor),
            tensao_nominal_v: Number(r.tensao_nominal_v),
            fase_ok_pct: Number(r.fase_ok_pct),
            fase_baixa_pct: Number(r.fase_baixa_pct),
            sem_tensao_pct: Number(r.sem_tensao_pct),
            dia_inicio_h: Number(r.dia_inicio_h),
            dia_fim_h: Number(r.dia_fim_h),
            confirmar_s: Number(r.confirmar_s),
            modo: r.modo,
            notificar: !!r.notificar,
          });
        } catch (e) {
          this.logger.warn(`[deteccao] unidade ${r.unidade_id}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.rodando = false;
    }
  }

  private async avaliarUnidade(r: Regra) {
    const agora = new Date();
    const [ton] = await this.prisma.$queryRaw<Array<{ last_seen: Date | null; bi: string | null }>>`
      SELECT (SELECT MAX(o.last_seen) FROM iot_dispositivos_online o WHERE UPPER(TRIM(o.mac_address)) = UPPER(TRIM(e.mac_address))) AS last_seen,
             (SELECT s.inputs->>${r.bi} FROM equipamento_io_estado s WHERE TRIM(s.equipamento_id) = TRIM(e.id)) AS bi
        FROM equipamentos e WHERE TRIM(e.id) = ${r.ton_id}`;
    // last_seen é gravado em UTC sem fuso: o driver devolve como se fosse UTC.
    const tonViva = !!ton?.last_seen && agora.getTime() - new Date(ton.last_seen).getTime() <= TON_MAX_S * 1000;
    const biBruto = ton?.bi;
    const bi = biBruto === null || biBruto === undefined || biBruto === '' ? null : Number(biBruto) ? 1 : 0;

    const limite = new Date(agora.getTime() - LEITURA_MAX_S * 1000);
    const invs = await this.prisma.$queryRaw<Array<{ nome: string; dados: any }>>`
      SELECT e.nome, d.dados
        FROM equipamentos e
        JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id AND t.codigo = 'INVERSOR'
        JOIN LATERAL (
          SELECT dados FROM equipamentos_dados x
           WHERE x.equipamento_id = e.id AND x.fonte = 'MQTT' AND x.timestamp_dados >= ${limite}
           ORDER BY x.timestamp_dados DESC LIMIT 1
        ) d ON true
       WHERE TRIM(e.unidade_id) = ${r.unidade_id} AND e.deleted_at IS NULL`;
    const inversores: LeituraInversor[] = invs.map((i) => lerInversor(i.nome, i.dados));

    const res = avaliar({ bi, tonViva, inversores, horaBrasilia: horaBrasilia(agora) }, r);
    if (res.indeterminado) return; // não abre nem fecha nada sem saber

    const c = confirmar(this.pendentes.get(r.unidade_id) ?? null, res.tipo, agora.getTime(), r.confirmar_s);
    this.pendentes.set(r.unidade_id, c.pendente);

    const abertas = await this.prisma.$queryRaw<Array<{ id: string; tipo: TipoDeteccao }>>`
      SELECT TRIM(id) AS id, tipo FROM falta_energia_deteccoes WHERE TRIM(unidade_id) = ${r.unidade_id} AND fim_em IS NULL`;
    // Fecha o que não vale mais (normalizou ou virou outro tipo já confirmado).
    for (const a of abertas) {
      if (res.tipo === a.tipo) continue;
      if (res.tipo && !c.confirmado) continue; // outro tipo ainda confirmando: mantém o atual
      await this.prisma.$executeRaw`
        UPDATE falta_energia_deteccoes SET fim_em = ${agora},
               detalhes = COALESCE(detalhes, '{}'::jsonb) || jsonb_build_object('ao_fechar', ${JSON.stringify(res.detalhes)}::jsonb)
         WHERE TRIM(id) = ${a.id} AND fim_em IS NULL`;
      this.logger.log(`[deteccao] ${r.unidade_id}: ${a.tipo} encerrado`);
      await this.aoEncerrar(r, a.id, a.tipo, agora);
    }
    if (c.confirmado && !abertas.some((a) => a.tipo === c.confirmado)) {
      const id = novoId26();
      const inicio = new Date(c.desde!);
      await this.prisma.$executeRaw`
        INSERT INTO falta_energia_deteccoes (id, unidade_id, tipo, modo, inicio_em, detalhes)
        VALUES (${id}, ${r.unidade_id}, ${c.confirmado}, ${r.modo}, ${inicio}, ${JSON.stringify(res.detalhes)}::jsonb)`;
      this.logger.warn(`[deteccao] ${r.unidade_id}: ${c.confirmado} detectado (modo ${r.modo}, notificar ${r.notificar})`);
      await this.aoDetectar(r, id, c.confirmado, inicio);
    }
  }

  // ---------------------------------------------------------------------------
  // Ações: EQTL (só modo 'ativo') e aviso às pessoas escolhidas (só com notificar = true)
  // ---------------------------------------------------------------------------

  private async aoDetectar(r: Regra, id: string, tipo: TipoDeteccao, inicio: Date) {
    // Reclamação na concessionária: o fluxo já existente (falta_energia_eventos → robô da Equatorial).
    if (r.modo === 'ativo' && tipo !== 'DJ_CAIDO') {
      await this.falta.receberDaTon(r.ton_id, { evento: 'falta', ts: Math.floor(inicio.getTime() / 1000), origem: `deteccao:${tipo}` });
    }
    if (!r.notificar) return;
    const marcou = await this.prisma.$executeRaw`
      UPDATE falta_energia_deteccoes SET notificado_em = now() WHERE TRIM(id) = ${id} AND notificado_em IS NULL`;
    if (!marcou) return;
    await this.avisar(r, tipo, mensagemDeteccao({ tipo, instalacao: await this.nomeUnidade(r.unidade_id), inicio, modo: r.modo }));
  }

  private async aoEncerrar(r: Regra, id: string, tipo: TipoDeteccao, fim: Date) {
    if (r.modo === 'ativo' && tipo !== 'DJ_CAIDO') {
      await this.falta.receberDaTon(r.ton_id, { evento: 'retorno', ts: Math.floor(fim.getTime() / 1000), origem: `deteccao:${tipo}` });
    }
    if (!r.notificar) return;
    // Retorno só para quem foi avisado do começo.
    const rows = await this.prisma.$queryRaw<Array<{ inicio_em: Date }>>`
      UPDATE falta_energia_deteccoes SET retorno_notificado_em = now()
       WHERE TRIM(id) = ${id} AND notificado_em IS NOT NULL AND retorno_notificado_em IS NULL
       RETURNING inicio_em`;
    if (!rows.length) return;
    await this.avisar(r, tipo, mensagemDeteccao({ tipo, instalacao: await this.nomeUnidade(r.unidade_id), inicio: new Date(rows[0].inicio_em), fim, modo: r.modo }));
  }

  /** Regras ativas de Configurações › Notificações para o evento, na planta da unidade (vazia = todas). */
  private async avisar(r: Regra, tipo: TipoDeteccao, texto: string) {
    const evento = EVENTO_DA_DETECCAO[tipo];
    const [u] = await this.prisma.$queryRaw<Array<{ planta_id: string | null }>>`
      SELECT TRIM(planta_id) AS planta_id FROM unidades WHERE TRIM(id) = ${r.unidade_id}`;
    const plantaId = u?.planta_id ?? '';
    const regras = await this.prisma.regras_notificacao.findMany({ where: { evento, ativo: true, deleted_at: null } });
    const doLugar = regras.filter((g) => !g.planta_ids.length || g.planta_ids.some((p) => p.trim() === plantaId));
    if (!doLugar.length) {
      this.logger.log(`[deteccao] ${evento}: nenhuma regra ativa para a planta, ninguém avisado`);
      return;
    }
    const enviados = new Set<string>();
    for (const g of doLugar) {
      const usuarios = await this.regras.resolverDestinatarios(g);
      const canais = new Set(g.canais);
      for (const us of usuarios) {
        for (const canal of canais) {
          const chave = `${us.id}|${canal}`;
          if (enviados.has(chave)) continue;
          enviados.add(chave);
          if (canal === 'whatsapp' && us.telefone) {
            await this.whatsapp.enviarParaNumero(us.telefone, texto, us.nome).catch((e) => this.logger.warn(`[deteccao] WhatsApp ${us.id}: ${e.message}`));
          } else if (canal === 'email' && us.email) {
            const html = `<p>${texto.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]!).replace(/\n/g, '<br>')}</p>`;
            await this.mail.sendAviso(us.email, `NexON · ${texto.split('\n')[0].slice(0, 80)}`, html).catch(() => false);
          } else if (canal === 'push') {
            await this.push.enviar(us.id, 'alarmes_criticos', texto.split('\n')[0].slice(0, 80), texto).catch(() => undefined);
          }
        }
      }
    }
    this.logger.log(`[deteccao] ${evento}: ${enviados.size} envio(s)`);
  }

  private async nomeUnidade(unidadeId: string): Promise<string> {
    const [u] = await this.prisma.$queryRaw<Array<{ nome: string }>>`SELECT TRIM(nome) AS nome FROM unidades WHERE TRIM(id) = ${unidadeId}`;
    return u?.nome ?? 'Instalação';
  }
}
