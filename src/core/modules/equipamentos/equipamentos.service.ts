import { Injectable, NotFoundException, BadRequestException, ConflictException, Optional, Inject } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
// Builtins do Node, sem efeito colateral na carga: nao ha por que adia-los com
// require() dentro da funcao, que alem de esconder a dependencia obriga o TS a
// tratar o modulo como `any`.
import { promises as arquivos } from 'fs';
import * as caminho from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { IMqttBroker, MQTT_BROKER } from '../../common/interfaces/mqtt-broker.interface';
import { CreateEquipamentoDto } from './dto/create-equipamento.dto';
import { UpdateEquipamentoDto } from './dto/update-equipamento.dto';
import { EquipamentoQueryDto } from './dto/equipamento-query.dto';
import { ConfigurarMqttDto } from './dto/configurar-mqtt.dto';
import { CreateEquipamentoRapidoDto } from './dto/create-equipamento-rapido.dto';
import {
  CreateEquipamentosLoteDto,
  LIMITE_ITENS_DO_LOTE,
} from './dto/create-equipamentos-lote.dto';
import { ProximoSequencialDto } from './dto/proximo-sequencial.dto';
import { EQUIPAMENTO_MQTT_CHANGED, EquipamentoMqttChangedPayload } from './events/equipamento-mqtt.events';
import { PermissionScopeService, ScopedUser } from '../auth/permission-scope.service';
import {
  alarmesDoTipo, catalogoDoTipo, ehSinalDoPivo, ehTransformador, isolamentoValido, resolverAlarmes, temOrigem,
  type AlarmeEscolhido, type EventoCadastravel, type Isolamento, type ParametroDoPonto,
} from '../../../modules/equipamento-pontos/catalogo-pontos';
import { lerFatos, lerPontosMarcados } from '../../../modules/equipamento-pontos/pontos-alarme.repo';

/** Campo de equipamentos_dados_tecnicos com o isolamento do trafo: 'seco' | 'oleo'. */
const CAMPO_ISOLAMENTO = 'isolamento';

@Injectable()
export class EquipamentosService {
  constructor(
    private prisma: PrismaService,
    private scopeService: PermissionScopeService,
    @Optional() @Inject(MQTT_BROKER) private mqttService?: IMqttBroker,
    @Optional() private eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Emite o evento de mudanca de MQTT apos commit da transacao. Uso interno.
   * Sem-op se EventEmitter2 nao foi provido (consumidor sem @nestjs/event-emitter).
   */
  private emitMqttChanged(payload: EquipamentoMqttChangedPayload): void {
    if (!this.eventEmitter) return;
    this.eventEmitter.emit(EQUIPAMENTO_MQTT_CHANGED, payload);
  }

  /**
   * Valida formato basico de topico MQTT. Defensivo: rejeita vazio, whitespace,
   * leading/trailing slash e wildcards (+, #).
   */
  private isValidTopicoMqtt(topico: unknown): topico is string {
    if (!topico || typeof topico !== 'string') return false;
    const t = topico.trim();
    if (!t) return false;
    if (t.startsWith('/') || t.endsWith('/')) return false;
    if (t.includes('+') || t.includes('#')) return false;
    return true;
  }

  /**
   * Palavras que não ajudam a identificar o equipamento e por isso não entram
   * na sigla. "Transformador de Potência" precisa virar TRAPOT, não TRADE.
   */
  private static readonly PALAVRAS_IGNORADAS = new Set([
    'DE', 'DA', 'DO', 'DAS', 'DOS', 'E', 'A', 'O', 'AS', 'OS', 'EM', 'COM', 'PARA',
  ]);

  /**
   * A sigla da TAG, tirada do nome do equipamento.
   *
   * Três letras de cada uma das duas primeiras palavras que importam
   * ("Inversor Solar" -> INVSOL); quando só há uma palavra, as quatro primeiras
   * ("Disjuntor" -> DISJ, "M160" -> M160).
   *
   * O número no fim do nome é descartado: "Pivô 9" e "Pivô 10" são o mesmo tipo
   * de coisa e devem compartilhar a sigla PIVO — quem numera é o sequencial.
   *
   * A normalização remove acento e também os caracteres de desenho de caixa
   * (U+2500..U+257F), que é como parte dos nomes está gravada no banco por uma
   * corrupção antiga de codificação. Sem isso "Piv<lixo> Central" viraria sigla
   * com lixo dentro.
   */
  private siglaDoNome(nome: string): string {
    const limpo = (nome ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')   // acentos separados pelo NFD
      .replace(/[\u2500-\u257f]/g, ' ')  // mojibake cp850 (desenho de caixa)
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, ' ')
      .trim();

    let palavras = limpo.split(/\s+/).filter(Boolean);

    // Descarta o número final ("Pivo 9" -> ["PIVO"]), mas nunca o único token:
    // um equipamento chamado só "9" ainda precisa de sigla.
    if (palavras.length > 1 && /^\d+$/.test(palavras[palavras.length - 1])) {
      palavras = palavras.slice(0, -1);
    }

    const significativas = palavras.filter(
      (p) => !EquipamentosService.PALAVRAS_IGNORADAS.has(p),
    );
    const base = significativas.length > 0 ? significativas : palavras;

    if (base.length === 0) return 'EQP';
    if (base.length === 1) return base[0].slice(0, 4);
    return base[0].slice(0, 3) + base[1].slice(0, 3);
  }

  /**
   * TAG automática para quem não informou uma.
   *
   * Formato `SIGLA-NNN`, com o sequencial contado dentro da instalação: duas
   * usinas podem ter cada uma o seu INVSOL-001, que é como as etiquetas são
   * lidas em campo — ninguém procura um inversor sem saber em qual instalação
   * está.
   *
   * `usadas` carrega as TAGs decididas nesta mesma operação e ainda não
   * gravadas. Sem isso, um lote de vinte inversores consultaria o banco vinte
   * vezes e receberia INVSOL-001 nas vinte, porque nenhuma foi persistida
   * ainda.
   */
  /**
   * A instalação de um UAR é a do pai — o componente não tem unidade própria.
   * Sem isso o sequencial de um componente correria num escopo global, fora do
   * escopo dos equipamentos ao lado dele.
   */
  private async unidadeDoPai(paiId?: string | null): Promise<string | null> {
    const id = paiId?.trim();
    if (!id) return null;

    const pai = await this.prisma.equipamentos.findFirst({
      where: { id, deleted_at: null },
      select: { unidade_id: true },
    });

    return pai?.unidade_id?.trim() ?? null;
  }

  /**
   * Sigla da TAG a partir do TIPO (ex.: DISJUNTOR -> "DJ"), coluna
   * `tipos_equipamentos.sigla`. É SQL-cru (fora do schema Prisma, como
   * disp_iot/device_tipo_id) -> lida por $queryRaw. Aceita id OU codigo do tipo.
   * Preferida sobre a sigla derivada do nome livre; null se o tipo não tem sigla.
   */
  private async siglaDoTipo(
    tipoEquipamentoId?: string | null,
  ): Promise<string | null> {
    const id = tipoEquipamentoId?.trim();
    if (!id) return null;
    const rows = await this.prisma.$queryRaw<Array<{ sigla: string | null }>>`
      SELECT sigla FROM tipos_equipamentos
      WHERE (TRIM(id) = ${id} OR codigo = ${id})
        AND sigla IS NOT NULL AND TRIM(sigla) <> '' LIMIT 1`;
    const s = rows[0]?.sigla?.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    return s || null;
  }

  private async gerarTag(
    nome: string,
    unidadeId: string | null | undefined,
    usadas: Set<string> = new Set(),
    siglaOverride?: string | null,
  ): Promise<string> {
    // Sigla do TIPO vence a derivada do nome (DJ-01 em vez de DISJ-001).
    const siglaTipo = siglaOverride?.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const sigla = siglaTipo || this.siglaDoNome(nome);
    const unidade = unidadeId?.trim();

    const existentes = await this.prisma.equipamentos.findMany({
      where: {
        deleted_at: null,
        ...(unidade ? { unidade_id: unidade } : {}),
        tag: { startsWith: `${sigla}-`, mode: 'insensitive' },
      },
      select: { tag: true },
    });

    let maior = 0;
    const considerar = (valor?: string | null) => {
      const texto = valor?.trim();
      if (!texto) return;
      const casa = new RegExp(`^${sigla}-(\\d+)$`, 'i').exec(texto);
      if (!casa) return;
      const numero = parseInt(casa[1], 10);
      if (numero > maior) maior = numero;
    };

    existentes.forEach((e) => considerar(e.tag));
    usadas.forEach(considerar);

    const tag = `${sigla}-${String(maior + 1).padStart(2, '0')}`;
    usadas.add(tag);
    return tag;
  }

  /**
   * Cadastro simplificado do unifilar (Fase 7). O usuário marca "Possui medição"
   * (monitoramento) e "Possui SCS" (automação → comando/status). Traduz esses
   * checks nas colunas SQL-cruas de `equipamentos` (scs/scs_comando/scs_status/
   * scs_medicao). `scs` (umbrella) = tem alguma supervisão — é o que coloca o
   * elemento na lista de associação da TON. O tipo pm/ied da medição vem da
   * associação no IoT; aqui só liga/desliga (default 'pm', preserva se já era ied).
   */
  private computeScs(f: {
    possui_medicao?: boolean; possui_scs?: boolean;
    scs_comando?: boolean; scs_status?: boolean; scs_medicao_atual?: string | null;
  }): { scs: boolean; scs_comando: boolean; scs_status: boolean; scs_medicao: string } {
    const med = !!f.possui_medicao;
    const aut = !!f.possui_scs;
    const atual = (f.scs_medicao_atual ?? '').trim();
    const medicao = med ? (['pm', 'ied'].includes(atual) ? atual : 'pm') : 'nenhuma';
    return { scs: med || aut, scs_comando: aut && !!f.scs_comando, scs_status: aut && !!f.scs_status, scs_medicao: medicao };
  }

  private async persistScs(
    equipId: string,
    s: { scs: boolean; scs_comando: boolean; scs_status: boolean; scs_medicao: string },
    temAlarmes = false,
  ): Promise<void> {
    // `automacao` é o flag LEGADO equivalente a "possui SCS" — mantido em sincronia
    // porque ainda governa o CRUD de equipamento_pontos e o modal de acionamento.
    const automacao = s.scs_comando || s.scs_status || temAlarmes;
    await this.prisma.$executeRaw`
      UPDATE equipamentos
      SET scs = ${s.scs}, scs_comando = ${s.scs_comando}, scs_status = ${s.scs_status},
          scs_medicao = ${s.scs_medicao}, automacao = ${automacao}
      WHERE TRIM(id) = ${equipId.trim()}`;
  }

  /**
   * Materializa os PONTOS do equipamento (equipamento_pontos) a partir da seleção
   * do cadastro. Ter status não significa ter todos os pontos nativos — cada um é
   * escolhido (e dá pra adicionar customizados). Os que saem da seleção viram
   * soft-delete (o vínculo em ton_bo/bi/ai some das consultas, que filtram
   * deleted_at IS NULL). `nome` é o rótulo, seguindo a convenção já gravada.
   */
  private async sincronizarPontos(
    equipamentoId: string,
    tipo: 'medicao' | 'comando' | 'status' | 'operacao' | 'alarme',
    nomes: string[],
    /** Código e evento (alarme e operação) e o limite ou prazo de cada nome. */
    extras: Map<string, ExtraDoPonto> = new Map(),
  ): Promise<void> {
    const eqId = equipamentoId.trim();
    const desejados = [...new Set((nomes ?? []).map((n) => String(n ?? '').trim()).filter(Boolean))];

    const atuais = await this.prisma.equipamento_pontos.findMany({
      where: { equipamento_id: eqId, tipo, deleted_at: null },
      select: { id: true, nome: true },
    });

    const remover = atuais.filter((p) => !desejados.includes(p.nome.trim()));
    if (remover.length) {
      await this.prisma.equipamento_pontos.updateMany({
        where: { id: { in: remover.map((p) => p.id) } },
        data: { deleted_at: new Date() },
      });
    }

    const jaAtivos = new Set(atuais.map((p) => p.nome.trim()));
    let ordem = 0;
    for (const nome of desejados) {
      const pos = ordem++;
      const x = extras.get(nome);
      const doPonto = { codigo: x?.codigo ?? null, evento: x?.evento ?? null, parametro: x?.parametro ?? null };
      if (jaAtivos.has(nome)) {
        if (x) await this.prisma.equipamento_pontos.updateMany({ where: { equipamento_id: eqId, nome, tipo, deleted_at: null }, data: doPonto });
        continue;
      }
      // O nome é único no equipamento, somando comando, status e alarme.
      const outro = await this.prisma.equipamento_pontos.findFirst({
        where: { equipamento_id: eqId, nome, deleted_at: null }, select: { tipo: true },
      });
      if (outro) throw new BadRequestException(`Já existe um ponto de ${outro.tipo} chamado "${nome}" neste equipamento. Use outro nome.`);
      // Reaproveita soft-deletado de mesmo nome (UNIQUE equipamento_id+nome).
      const soft = await this.prisma.equipamento_pontos.findFirst({
        where: { equipamento_id: eqId, nome, deleted_at: { not: null } },
        select: { id: true },
      });
      if (soft) {
        await this.prisma.equipamento_pontos.update({
          where: { id: soft.id },
          data: { tipo, deleted_at: null, ativo: true, ordem: pos, ...doPonto },
        });
      } else {
        await this.prisma.equipamento_pontos.create({
          data: { equipamento_id: eqId, tipo, nome, ordem: pos, ativo: true, ...doPonto },
        });
      }
    }
  }

  /** Nomes de medição, comando ou estado vindos da tela. */
  private nomesDoCadastro(v: unknown): string[] {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > 60 || v.some((n) => typeof n !== 'string' || n.trim().length > 100)) {
      throw new BadRequestException('Lista de pontos inválida: até 60 pontos, com nomes de até 100 caracteres');
    }
    return [...new Set(v.map((n: string) => n.trim()).filter(Boolean))];
  }

  private prazoDoCadastro(v: unknown, codigoTipo: string | null): number {
    if (v === undefined || v === null || v === '') return catalogoDoTipo(codigoTipo).prazoRetornoS;
    const n = Number(v);
    if (!Number.isInteger(n) || n < PRAZO_RETORNO.min || n > PRAZO_RETORNO.max) {
      throw new BadRequestException(`O prazo do retorno vai de ${PRAZO_RETORNO.min} a ${PRAZO_RETORNO.max} segundos`);
    }
    return n;
  }

  /**
   * Grava medição, comandos e estados (NEXON-250). Comando e estado que o NexON executa ou calcula sem
   * ponto próprio (pivô: Ligar, Irrigando…) vão com tipo 'operacao'; se já existe um ponto de verdade com
   * o mesmo nome, ele continua sendo o ponto. Só mexe no que veio no payload; grupo desmarcado zera.
   */
  private async gravarOperacao(eid: string, codigoTipo: string | null, dto: PontosDoCadastro, s: { scs_comando: boolean; scs_status: boolean; scs_medicao: string }): Promise<boolean> {
    const comandos = s.scs_comando ? this.nomesDoCadastro(dto.pontos_comando) : [];
    const estados = s.scs_status ? this.nomesDoCadastro(dto.pontos_status) : [];
    const cat = catalogoDoTipo(codigoTipo);
    const atuais = await this.prisma.equipamento_pontos.findMany({
      where: { equipamento_id: eid, tipo: { in: ['comando', 'status', 'operacao'] }, deleted_at: null }, select: { nome: true, tipo: true, evento: true, parametro: true },
    });
    const prazoAtual = atuais.find((p) => (p.tipo === 'comando' || p.evento === 'comando') && p.parametro != null)?.parametro;
    const prazo = this.prazoDoCadastro(dto.prazo_retorno_s ?? (prazoAtual != null ? Number(prazoAtual) : undefined), codigoTipo);
    const reais = new Set(atuais.filter((p) => p.tipo !== 'operacao').map((p) => p.nome.trim()));
    const automaticos = new Set(cat.automaticos ? [...cat.comando, ...cat.status].map((p) => p.rotulo).filter((n) => !reais.has(n)) : []);
    const mexeComando = dto.pontos_comando !== undefined || !s.scs_comando;
    const mexeEstado = dto.pontos_status !== undefined || !s.scs_status;

    if (cat.automaticos || atuais.some((p) => p.tipo === 'operacao')) {
      const operacao = new Map<string, ExtraDoPonto>();
      const doGrupo = (evento: 'comando' | 'estado', mexe: boolean, nomes: string[]) => {
        const lista = mexe ? nomes.filter((n) => automaticos.has(n)) : atuais.filter((p) => p.tipo === 'operacao' && p.evento === evento).map((p) => p.nome.trim());
        for (const n of lista) operacao.set(n, { evento, parametro: evento === 'comando' && mexe ? prazo : null });
      };
      doGrupo('comando', mexeComando, comandos);
      doGrupo('estado', mexeEstado, estados);
      await this.sincronizarPontos(eid, 'operacao', [...operacao.keys()], operacao);
    }
    const ligados = comandos.filter((n) => !automaticos.has(n));
    if (mexeComando) await this.sincronizarPontos(eid, 'comando', ligados, new Map(ligados.map((n) => [n, { parametro: prazo }])));
    if (mexeEstado) await this.sincronizarPontos(eid, 'status', estados.filter((n) => !automaticos.has(n)));
    const comMedicao = s.scs_medicao !== 'nenhuma';
    if (dto.pontos_medicao !== undefined) {
      await this.sincronizarPontos(eid, 'medicao', comMedicao ? this.nomesDoCadastro(dto.pontos_medicao) : []);
    }
    return (await this.prisma.equipamento_pontos.count({ where: { equipamento_id: eid, tipo: 'operacao', deleted_at: null } })) > 0;
  }

  /** Confere os alarmes do cadastro; erro vira mensagem de tela (400). */
  private alarmesDoCadastro(itens: unknown, codigoTipo: string | null, isolamento: Isolamento | null, gravados?: Map<string, { codigo: string; parametro: number | null }>): Map<string, AlarmeEscolhido> {
    if (!Array.isArray(itens) || itens.length > 60) throw new BadRequestException('Lista de alarmes inválida');
    try {
      return new Map(resolverAlarmes(itens, codigoTipo, isolamento, gravados).map((x) => [x.nome, x]));
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  private async lerIsolamento(equipamentoId: string): Promise<Isolamento | null> {
    const t = await this.prisma.equipamentos_dados_tecnicos.findFirst({ where: { equipamento_id: equipamentoId, campo: CAMPO_ISOLAMENTO }, select: { valor: true } });
    return isolamentoValido(t?.valor);
  }

  private async gravarIsolamento(equipamentoId: string, valor: Isolamento | null): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.equipamentos_dados_tecnicos.deleteMany({ where: { equipamento_id: equipamentoId, campo: CAMPO_ISOLAMENTO } }),
      ...(valor ? [this.prisma.equipamentos_dados_tecnicos.create({ data: { equipamento_id: equipamentoId, campo: CAMPO_ISOLAMENTO, valor, tipo: 'select' } })] : []),
    ]);
  }

  /**
   * Tipos oferecidos no cadastro do UNIFILAR (disp_unifilar=true), com sigla (semeia
   * a TAG) e os PONTOS NATIVOS do tipo (o cadastro escolhe quais valem pro ativo).
   */
  async tiposUnifilar(): Promise<Array<{
    id: string; codigo: string; nome: string; sigla: string | null;
    pontos_nativos: PontosNativosDoTipo;
    somente_visual: boolean;
  }>> {
    const rows = await this.prisma.$queryRaw<Array<{
      id: string; codigo: string; nome: string; sigla: string | null; propriedades_schema: any;
    }>>`
      SELECT TRIM(id) AS id, codigo, nome, sigla, propriedades_schema
      FROM tipos_equipamentos
      WHERE disp_unifilar = true
      ORDER BY nome`;
    return rows.map((r) => {
      const n = (r.propriedades_schema as any)?.pontos_nativos ?? {};
      return {
        id: r.id, codigo: r.codigo, nome: r.nome, sigla: r.sigla,
        pontos_nativos: pontosNativos(n, r.codigo),
        // tipo só de desenho (ex.: Carga): sem SCS/medição/comando no cadastro
        somente_visual: (r.propriedades_schema as any)?.somente_visual === true,
      };
    });
  }

  /** Prévia da próxima TAG (sigla do tipo + sequencial por unidade). Não persiste. */
  async proximaTag(tipoEquipamentoId: string, unidadeId: string): Promise<{ sigla: string | null; tag: string }> {
    const sigla = await this.siglaDoTipo(tipoEquipamentoId);
    const tag = await this.gerarTag('', unidadeId, new Set(), sigla);
    return { sigla, tag };
  }

  /** Lê os valores atuais pro modal de cadastro simplificado (edição). */
  async getCadastroUnifilar(id: string) {
    const eid = id?.trim();
    const rows = await this.prisma.$queryRaw<Array<{
      tag: string | null; localizacao_especifica: string | null;
      scs: boolean | null; scs_comando: boolean | null; scs_status: boolean | null; scs_medicao: string | null;
      tipo_id: string | null; tipo_codigo: string | null; tipo_nome: string | null; sigla: string | null; propriedades_schema: any;
    }>>`
      SELECT e.tag, e.localizacao_especifica, e.scs, e.scs_comando, e.scs_status, e.scs_medicao,
             TRIM(t.id) AS tipo_id, t.codigo AS tipo_codigo, t.nome AS tipo_nome, t.sigla, t.propriedades_schema
      FROM equipamentos e
      LEFT JOIN tipos_equipamentos t ON TRIM(t.id) = TRIM(e.tipo_equipamento_id)
      WHERE TRIM(e.id) = ${eid} AND e.deleted_at IS NULL LIMIT 1`;
    const r = rows[0];
    if (!r) throw new NotFoundException('Equipamento não encontrado');

    // Pontos nativos declarados no TIPO (ex.: Disjuntor → Abrir/Fechar; Aberto/
    // Fechado/Mola/Local/Remoto) — o cadastro escolhe QUAIS valem pra este ativo.
    const nativos = (r.propriedades_schema as any)?.pontos_nativos ?? {};

    const pontos = await this.prisma.equipamento_pontos.findMany({
      where: { equipamento_id: eid, deleted_at: null },
      select: { tipo: true, nome: true, evento: true, parametro: true },
      orderBy: [{ ordem: 'asc' }, { nome: 'asc' }],
    });
    const nomes = (tipo: string, evento: string) =>
      pontos.filter((p) => p.tipo === tipo || (p.tipo === 'operacao' && p.evento === evento)).map((p) => p.nome.trim());
    const prazo = pontos.find((p) => (p.tipo === 'comando' || p.evento === 'comando') && p.parametro != null)?.parametro;
    const [marcados, fatos, isolamento] = await Promise.all([
      lerPontosMarcados(this.prisma, [eid]), lerFatos(this.prisma, [eid]), this.lerIsolamento(eid),
    ]);
    const x = fatos.get(eid);
    const semOrigem = (codigo: string, evento: EventoCadastravel) =>
      !x || !temOrigem(codigo, marcados.some((p) => p.codigo === codigo && p.ligado), x, evento);
    const padrao = pontosNativos(nativos, r.tipo_codigo);

    return {
      tag: r.tag?.trim() ?? '',
      localizacao_especifica: r.localizacao_especifica ?? '',
      possui_medicao: !!r.scs_medicao && r.scs_medicao !== 'nenhuma',
      possui_scs: !!(r.scs || r.scs_comando || r.scs_status || marcados.length),
      scs_comando: !!r.scs_comando,
      scs_status: !!r.scs_status,
      scs_medicao: r.scs_medicao ?? 'nenhuma',
      tipo_id: r.tipo_id ?? null,
      tipo_nome: r.tipo_nome ?? null,
      sigla: r.sigla ?? null,
      somente_visual: (r.propriedades_schema as any)?.somente_visual === true,
      pontos_nativos: { ...padrao, alarme: padrao.alarme.map((p) => ({ ...p, sem_origem: semOrigem(p.codigo, p.evento) })) },
      isolamento,
      pontos_medicao: pontos.filter((p) => p.tipo === 'medicao').map((p) => p.nome.trim()),
      pontos_comando: nomes('comando', 'comando'),
      pontos_status: nomes('status', 'estado'),
      prazo_retorno_s: prazo != null ? Number(prazo) : padrao.prazo_retorno_s,
      pontos_alarme: marcados.map((p) => ({ nome: p.rotulo, codigo: p.codigo, evento: p.evento, parametro: p.parametro, sem_origem: semOrigem(p.codigo, p.evento) })),
    };
  }

  /**
   * Edição do cadastro simplificado do unifilar: tag, localização, checks SCS e — opcional —
   * o TIPO (ex.: DJ desenhado errado → Soft-Starter). Trocar o tipo mantém id, posição,
   * conexões, vínculos do IoT e rótulos; só vale para tipos do unifilar.
   */
  async editarCadastroUnifilar(
    id: string,
    dto: {
      tag?: string; localizacao_especifica?: string; tipo_equipamento_id?: string;
      possui_medicao?: boolean; possui_scs?: boolean; scs_comando?: boolean; scs_status?: boolean;
      /** Ausente (cliente antigo) = não mexe nos alarmes. */
      pontos_alarme?: Array<{ nome: string; evento?: string; parametro?: number | null }>;
      isolamento?: string | null;
    } & PontosDoCadastro,
  ) {
    const eid = id?.trim();
    const rows = await this.prisma.$queryRaw<Array<{ scs_medicao: string | null; tipo_codigo: string | null }>>`
      SELECT e.scs_medicao, t.codigo AS tipo_codigo
        FROM equipamentos e LEFT JOIN tipos_equipamentos t ON t.id = e.tipo_equipamento_id
       WHERE TRIM(e.id) = ${eid} AND e.deleted_at IS NULL LIMIT 1`;
    if (!rows[0]) throw new NotFoundException('Equipamento não encontrado');
    let codigoTipo = rows[0].tipo_codigo;
    const data: Record<string, unknown> = {};
    if (dto.tag !== undefined) {
      const t = dto.tag?.trim() || null;
      data.tag = t;
      if (t) data.nome = t; // nome unificado com a TAG (Fase 7)
    }
    if (dto.localizacao_especifica !== undefined) data.localizacao_especifica = dto.localizacao_especifica?.trim() || null;
    if (dto.tipo_equipamento_id) {
      const [tipo] = await this.prisma.$queryRaw<Array<{ id: string; codigo: string }>>`
        SELECT id, codigo FROM tipos_equipamentos
        WHERE id = ${dto.tipo_equipamento_id.trim()}::bpchar AND disp_unifilar = true`;
      if (!tipo) throw new BadRequestException('Tipo inválido para o unifilar');
      data.tipo_equipamento_id = tipo.id;
      data.tipo_equipamento = tipo.codigo;
      codigoTipo = tipo.codigo;
    }
    // Tudo conferido antes da primeira gravação: ponto inválido não deixa o cadastro pela metade.
    [dto.pontos_medicao, dto.pontos_comando, dto.pontos_status].forEach((l) => this.nomesDoCadastro(l));
    this.prazoDoCadastro(dto.prazo_retorno_s, codigoTipo);
    const trafo = ehTransformador(codigoTipo);
    const isolamento = !trafo ? null : dto.isolamento !== undefined ? isolamentoValido(dto.isolamento) : await this.lerIsolamento(eid);
    const alarmes = !dto.possui_scs
      ? new Map<string, AlarmeEscolhido>()
      : dto.pontos_alarme === undefined ? null : this.alarmesDoCadastro(
          dto.pontos_alarme, codigoTipo, isolamento, new Map((await lerPontosMarcados(this.prisma, [eid])).map((p) => [p.rotulo, p])),
        );
    if (Object.keys(data).length) {
      await this.prisma.equipamentos.update({ where: { id: eid }, data: data as any });
    }
    const s = this.computeScs({ ...dto, scs_medicao_atual: rows[0].scs_medicao });
    const temAlarmes = alarmes ? alarmes.size > 0
      : (await this.prisma.equipamento_pontos.count({ where: { equipamento_id: eid, tipo: 'alarme', deleted_at: null } })) > 0;
    const temOperacao = await this.gravarOperacao(eid, codigoTipo, dto, s);
    await this.persistScs(eid, s, temAlarmes || temOperacao);
    if (trafo && dto.isolamento !== undefined) await this.gravarIsolamento(eid, isolamento);

    if (alarmes) await this.sincronizarPontos(eid, 'alarme', [...alarmes.keys()], alarmes);
    return { ok: true, ...s };
  }

  async create(createDto: CreateEquipamentoDto) {
    // Validar se unidade existe (para UC) ou equipamento pai existe (para UAR)
    if (createDto.classificacao === 'UC' && !createDto.unidade_id) {
      throw new BadRequestException('Equipamento UC deve ter uma unidade');
    }

    if (createDto.classificacao === 'UAR' && !createDto.equipamento_pai_id) {
      throw new BadRequestException('Componente UAR deve ter um equipamento pai');
    }

    if (createDto.unidade_id) {
      const unidadeExists = await this.prisma.unidades.findFirst({
        where: { id: createDto.unidade_id, deleted_at: null }
      });
      if (!unidadeExists) {
        throw new NotFoundException('Unidade não encontrada');
      }
    }

    if (createDto.equipamento_pai_id) {
      const equipamentoPaiExists = await this.prisma.equipamentos.findFirst({
        where: { id: createDto.equipamento_pai_id, deleted_at: null, classificacao: 'UC' }
      });
      if (!equipamentoPaiExists) {
        throw new NotFoundException('Equipamento pai não encontrado ou não é UC');
      }
    }

    // Validar topico_mqtt se fornecido
    if (createDto.topico_mqtt && !this.isValidTopicoMqtt(createDto.topico_mqtt)) {
      throw new BadRequestException(
        'topico_mqtt invalido (rejeitado: vazio, leading/trailing slash, wildcards + ou #)',
      );
    }
    if (createDto.topico_mqtt) {
      await this.assertTopicoSemOutraPlanta(createDto.topico_mqtt, {
        unidadeId: createDto.unidade_id ?? null, paiId: createDto.equipamento_pai_id ?? null,
      });
    }

    // Extrair dados técnicos separadamente
    const { dados_tecnicos, pontos, ...equipamentoData } = createDto;

    // TAG automática só quando ninguém informou uma. Quem digita a etiqueta
    // tem motivo — costuma ser a que já está colada no ativo.
    if (!equipamentoData.tag?.trim()) {
      equipamentoData.tag = await this.gerarTag(
        equipamentoData.nome,
        equipamentoData.unidade_id ??
          (await this.unidadeDoPai(equipamentoData.equipamento_pai_id)),
        new Set(),
        await this.siglaDoTipo((equipamentoData as any).tipo_equipamento_id),
      );
    }

    // ✅ Aumentar timeout da transação para 15 segundos
    const equipamento = await this.prisma.$transaction(async (prisma) => {
      // Criar equipamento
      const equipamento = await prisma.equipamentos.create({
        data: equipamentoData as any,
        include: {
          unidade: {
            select: {
              id: true,
              nome: true,
              planta: {
                select: {
                  id: true,
                  nome: true,
                  proprietario: {
                    select: {
                      id: true,
                      nome: true,
                      cpf_cnpj: true,
                    },
                  },
                },
              },
            },
          },
          equipamento_pai: {
            select: {
              id: true,
              nome: true,
              classificacao: true,
              criticidade: true,
            },
          },
        },
      });

      // Criar dados técnicos se fornecidos
      if (dados_tecnicos && dados_tecnicos.length > 0) {
        await prisma.equipamentos_dados_tecnicos.createMany({
          data: dados_tecnicos.map((dt) => ({
            equipamento_id: equipamento.id,
            ...dt,
          })),
        });
      }

      // Pontos de automacao (PR3) — todos novos no create (ignora id se vier).
      // No update, syncPontos faz upsert seletivo preservando IDs (ver update()).
      if (pontos && pontos.length > 0) {
        await prisma.equipamento_pontos.createMany({
          // Alarme só nasce no cadastro do unifilar, que grava código e evento.
          data: pontos.filter((p) => p.tipo !== 'alarme').map((p, idx) => ({
            equipamento_id: equipamento.id,
            tipo: p.tipo,
            nome: p.nome.trim(),
            unidade: p.unidade?.trim() ?? null,
            ordem: p.ordem ?? idx,
            ativo: p.ativo ?? true,
          })),
        });
      }

      return equipamento;
    }, {
      maxWait: 15000, // Aguarda até 15s para começar a transação
      timeout: 15000,  // Timeout de 15s para completar a transação
    });

    // Emitir evento APOS commit — se o equipamento ja vem com MQTT habilitado e topico
    if (equipamento && (equipamento as any).mqtt_habilitado && (equipamento as any).topico_mqtt) {
      this.emitMqttChanged({
        equipamentoId: equipamento.id?.trim?.() ?? equipamento.id,
        topicoAntigo: null,
        topicoNovo: ((equipamento as any).topico_mqtt as string).trim(),
        habilitado: true,
      });
    }

    return equipamento;
  }

  /**
   * De onde continuar a numeração.
   *
   * Quem já tem três inversores e duplica o primeiro espera o quarto — não uma
   * cópia do número que copiou. O ponto de partida sai do que existe hoje, e
   * não do equipamento de origem.
   *
   * Nome e TAG contam os dois por unidade: ambos se repetem legitimamente entre
   * instalações, e é assim que a etiqueta é lida em campo. O lote usa o mesmo
   * escopo, tanto na TAG que gera sozinho quanto na que recusa por já existir.
   */
  async proximoSequencial(dto: ProximoSequencialDto) {
    const unidadeId = dto.unidade_id?.trim();
    const baseNome = dto.base_nome?.trim();
    const baseTag = dto.base_tag?.trim();

    const [nomes, tags] = await Promise.all([
      baseNome
        ? this.prisma.equipamentos.findMany({
            where: {
              deleted_at: null,
              ...(unidadeId ? { unidade_id: unidadeId } : {}),
              nome: { startsWith: baseNome, mode: 'insensitive' },
            },
            select: { nome: true },
          })
        : Promise.resolve([]),
      baseTag
        ? this.prisma.equipamentos.findMany({
            where: {
              deleted_at: null,
              ...(unidadeId ? { unidade_id: unidadeId } : {}),
              tag: { startsWith: baseTag, mode: 'insensitive' },
            },
            select: { tag: true },
          })
        : Promise.resolve([]),
    ]);

    return {
      proximo_nome: this.proximoNumero(nomes.map((n) => n.nome), baseNome),
      proximo_tag: this.proximoNumero(tags.map((t) => t.tag), baseTag),
    };
  }

  /**
   * O maior número que segue o prefixo, mais um.
   *
   * Só conta o que é exatamente prefixo + número: "Inversor 12" conta, mas
   * "Inversor 12 reserva" não — do contrário um nome descritivo qualquer
   * empurraria a numeração para longe sem motivo.
   */
  private proximoNumero(valores: (string | null)[], prefixo?: string): number {
    if (!prefixo) return 1;

    let maior = 0;

    for (const valor of valores) {
      const texto = valor?.trim();
      if (!texto) continue;
      if (!texto.toLowerCase().startsWith(prefixo.toLowerCase())) continue;

      const resto = texto.slice(prefixo.length).trim();
      if (!/^\d+$/.test(resto)) continue;

      const numero = parseInt(resto, 10);
      if (numero > maior) maior = numero;
    }

    return maior + 1;
  }

  /**
   * Cadastra vários equipamentos iguais de uma vez.
   *
   * Uma unidade costuma ter dezenas do mesmo modelo — vinte inversores numa
   * usina — e o que muda entre eles é pouco: nome, TAG, número de série e onde
   * exatamente está. O resto é o mesmo bloco repetido.
   *
   * Tudo numa transação só. Vinte cadastros disparados um a um pelo navegador
   * deixam órfãos quando o décimo terceiro falha, e sobra para alguém caçar e
   * apagar na mão. Aqui, ou entram os N, ou não entra nenhum.
   *
   * O plano de manutenção não entra no lote de propósito: cada equipamento
   * recebe o seu depois, porque vincular um plano cria uma cópia própria dele
   * com tarefas e datas — não é o tipo de coisa que se replica no atacado.
   */
  async criarEmLote(dto: CreateEquipamentosLoteDto) {
    const { itens, dados_tecnicos, pontos, ...comum } = dto;

    if (comum.classificacao === 'UC' && !comum.unidade_id) {
      throw new BadRequestException('Equipamento UC deve ter uma unidade');
    }

    if (comum.classificacao === 'UAR' && !comum.equipamento_pai_id) {
      throw new BadRequestException('Componente UAR deve ter um equipamento pai');
    }

    if (comum.unidade_id) {
      const unidade = await this.prisma.unidades.findFirst({
        where: { id: comum.unidade_id, deleted_at: null },
        select: { id: true },
      });
      if (!unidade) throw new NotFoundException('Unidade não encontrada');
    }

    if (comum.equipamento_pai_id) {
      const pai = await this.prisma.equipamentos.findFirst({
        where: { id: comum.equipamento_pai_id, deleted_at: null, classificacao: 'UC' },
        select: { id: true },
      });
      if (!pai) throw new NotFoundException('Equipamento pai não encontrado ou não é UC');
    }

    // Um tópico serve a um equipamento só. Vindo do bloco comum, ele cairia
    // igual nos N e os dados de todos se misturariam na mesma série. Recusar é
    // mais honesto do que ignorar em silêncio.
    if (itens.length > 1 && comum.topico_mqtt) {
      throw new BadRequestException(
        'Tópico MQTT não pode ser definido em lote: cada equipamento precisa do seu. ' +
          'Cadastre sem o tópico e configure um por um depois.',
      );
    }

    if (comum.topico_mqtt && !this.isValidTopicoMqtt(comum.topico_mqtt)) {
      throw new BadRequestException(
        'topico_mqtt invalido (rejeitado: vazio, leading/trailing slash, wildcards + ou #)',
      );
    }
    if (comum.topico_mqtt) {
      await this.assertTopicoSemOutraPlanta(comum.topico_mqtt, {
        unidadeId: comum.unidade_id ?? null, paiId: comum.equipamento_pai_id ?? null,
      });
    }

    const unidadeDoLote =
      comum.unidade_id?.trim() ?? (await this.unidadeDoPai(comum.equipamento_pai_id));

    await this.validarItensDoLote(itens, unidadeDoLote);

    // O `usadas` atravessa o laço inteiro: as TAGs deste lote ainda não estão
    // no banco, e sem lembrar delas os vinte inversores sairiam todos como
    // INVSOL-001.
    //
    // Laço sequencial, e não `Promise.all`: em paralelo todas as chamadas
    // leriam o `usadas` antes de qualquer uma escrever nele, e o acumulador
    // não serviria para nada. São N consultas rápidas por índice, antes da
    // transação.
    const usadas = new Set<string>();
    const normalizados: Record<string, unknown>[] = [];
    const siglaLote = await this.siglaDoTipo((comum as any).tipo_equipamento_id);

    for (const item of itens) {
      const nome = item.nome.trim();
      const tag = item.tag?.trim();

      normalizados.push({
        ...comum,
        nome,
        tag: tag || (await this.gerarTag(nome, unidadeDoLote, usadas, siglaLote)),
        numero_serie: item.numero_serie?.trim() || null,
        localizacao_especifica: item.localizacao_especifica?.trim() || null,
      });
    }

    // A janela cresce com o lote. As inserções em si são rápidas — o grosso das
    // falhas prováveis já foi barrado na validação acima —, mas 50 equipamentos
    // com dados técnicos não cabem nos 15s que bastam para um.
    const janela = Math.min(60_000, 15_000 + itens.length * 1_000);

    const criados = await this.prisma.$transaction(
      async (tx) => {
        const resultado: any[] = [];

        for (const data of normalizados) {
          const equipamento = await tx.equipamentos.create({ data: data as any });

          if (dados_tecnicos && dados_tecnicos.length > 0) {
            await tx.equipamentos_dados_tecnicos.createMany({
              data: dados_tecnicos.map((dt) => ({
                equipamento_id: equipamento.id,
                ...dt,
              })),
            });
          }

          if (pontos && pontos.length > 0) {
            await tx.equipamento_pontos.createMany({
              data: pontos.filter((p) => p.tipo !== 'alarme').map((p, idx) => ({
                equipamento_id: equipamento.id,
                tipo: p.tipo,
                nome: p.nome.trim(),
                unidade: p.unidade?.trim() ?? null,
                ordem: p.ordem ?? idx,
                ativo: p.ativo ?? true,
              })),
            });
          }

          resultado.push(equipamento);
        }

        return resultado;
      },
      { maxWait: janela, timeout: janela },
    );

    // Só faz sentido no lote de um, que é o único que aceita tópico.
    const comMqtt = criados.find(
      (e: any) => e.mqtt_habilitado && e.topico_mqtt,
    );
    if (comMqtt) {
      this.emitMqttChanged({
        equipamentoId: comMqtt.id?.trim?.() ?? comMqtt.id,
        topicoAntigo: null,
        topicoNovo: (comMqtt.topico_mqtt as string).trim(),
        habilitado: true,
      });
    }

    return {
      total: criados.length,
      equipamentos: criados,
    };
  }

  /**
   * Recusa o lote inteiro antes de criar qualquer coisa.
   *
   * Barrar aqui é o que permite criar tudo numa transação com folga: o que
   * sobra depois são inserções simples, sem consulta nem regra pelo caminho.
   */
  private async validarItensDoLote(
    itens: CreateEquipamentosLoteDto['itens'],
    unidadeId?: string | null,
  ) {
    if (itens.length > LIMITE_ITENS_DO_LOTE) {
      throw new BadRequestException(
        `No máximo ${LIMITE_ITENS_DO_LOTE} equipamentos por lote`,
      );
    }

    const problemas: string[] = [];

    const nomes = new Set<string>();
    const tags = new Set<string>();
    const series = new Set<string>();

    itens.forEach((item, indice) => {
      const linha = indice + 1;
      const nome = item.nome?.trim();

      if (!nome) {
        problemas.push(`Linha ${linha}: nome em branco`);
      } else if (nomes.has(nome.toLowerCase())) {
        problemas.push(`Linha ${linha}: nome "${nome}" repetido no lote`);
      } else {
        nomes.add(nome.toLowerCase());
      }

      const tag = item.tag?.trim();
      if (tag) {
        if (tags.has(tag.toLowerCase())) {
          problemas.push(`Linha ${linha}: TAG "${tag}" repetida no lote`);
        } else {
          tags.add(tag.toLowerCase());
        }
      }

      const serie = item.numero_serie?.trim();
      if (serie) {
        if (series.has(serie.toLowerCase())) {
          problemas.push(`Linha ${linha}: número de série "${serie}" repetido no lote`);
        } else {
          series.add(serie.toLowerCase());
        }
      }
    });

    // A TAG não tem restrição de unicidade no banco, então colidir passaria
    // batido e só apareceria como confusão mais tarde, na hora de procurar o
    // equipamento pela etiqueta.
    //
    // A colisão é medida dentro da instalação, não no sistema todo: é assim que
    // a etiqueta é lida em campo — ninguém procura um inversor sem saber em
    // qual instalação está — e é o mesmo escopo da TAG gerada automaticamente.
    // Exigir unicidade global aqui recusaria a própria TAG que geramos para a
    // instalação vizinha.
    if (tags.size > 0) {
      const informadas = itens
        .map((i) => i.tag?.trim())
        .filter((t): t is string => !!t);

      const jaExistem = await this.prisma.equipamentos.findMany({
        where: {
          tag: { in: informadas },
          deleted_at: null,
          ...(unidadeId ? { unidade_id: unidadeId } : {}),
        },
        select: { tag: true, nome: true },
      });

      for (const existente of jaExistem) {
        problemas.push(
          `TAG "${existente.tag?.trim()}" já está em uso nesta instalação por "${existente.nome}"`,
        );
      }
    }

    if (problemas.length > 0) {
      throw new BadRequestException(problemas);
    }
  }

  /**
   * Cria um equipamento rapidamente com dados mínimos para uso imediato no diagrama
   * Ideal para adicionar equipamentos durante a edição do sinóptico
   * Dados completos podem ser preenchidos posteriormente na página de cadastro
   */
  async criarEquipamentoRapido(dto: CreateEquipamentoRapidoDto) {
    // Validar se unidade existe
    const unidade = await this.prisma.unidades.findFirst({
      where: { id: dto.unidade_id?.trim(), deleted_at: null }
    });

    if (!unidade) {
      throw new NotFoundException('Unidade não encontrada');
    }

    // Validar se tipo de equipamento existe e buscar categoria/fabricante
    const tipoEquipamento = await this.prisma.tipos_equipamentos.findUnique({
      where: { id: dto.tipo_equipamento_id?.trim() },
      include: {
        categoria: true,
      },
    });

    if (!tipoEquipamento) {
      throw new NotFoundException('Tipo de equipamento não encontrado');
    }
    const isolamento = ehTransformador(tipoEquipamento.codigo) ? isolamentoValido(dto.isolamento) : null;
    const alarmes = dto.possui_scs
      ? this.alarmesDoCadastro(dto.pontos_alarme ?? [], tipoEquipamento.codigo, isolamento)
      : new Map<string, AlarmeEscolhido>();
    [dto.pontos_medicao, dto.pontos_comando, dto.pontos_status].forEach((l) => this.nomesDoCadastro(l));
    this.prazoDoCadastro(dto.prazo_retorno_s, tipoEquipamento.codigo);

    // Nome unificado com a TAG (Fase 7): a TAG (sigla do tipo + sequencial por
    // unidade) é a identidade do equipamento. Nome explícito só se vier no dto.
    const siglaTipo = await this.siglaDoTipo(dto.tipo_equipamento_id);
    const tag =
      dto.tag?.trim() ||
      (await this.gerarTag('', dto.unidade_id?.trim(), new Set(), siglaTipo));
    const nome = dto.nome?.trim() || tag;

    // Criar equipamento com dados mínimos
    const equipamento = await this.prisma.equipamentos.create({
      data: {
        nome,
        tag,
        unidade_id: dto.unidade_id.trim(),
        classificacao: dto.classificacao || 'UC',
        tipo_equipamento_id: dto.tipo_equipamento_id.trim(),
        criticidade: '3', // Criticidade média por padrão
        em_operacao: 'sim',
        // ✅ Preencher fabricante do modelo automaticamente
        fabricante: tipoEquipamento.fabricante,
        modelo: null,
        numero_serie: null,
        localizacao: 'A definir',
        localizacao_especifica: dto.localizacao_especifica?.trim() || null,
      },
      include: {
        tipo_equipamento_rel: {
          select: {
            id: true,
            codigo: true,
            nome: true,
            categoria_id: true,
            categoria: true,
            fabricante: true,
            largura_padrao: true,
            altura_padrao: true,
            icone_svg: true,
          }
        },
        unidade: {
          select: {
            id: true,
            nome: true,
            planta: {
              select: {
                id: true,
                nome: true,
              }
            }
          }
        }
      }
    });

    // Persiste os checks do cadastro simplificado (colunas SQL-cruas scs_*) e
    // materializa os pontos escolhidos (Abrir/Fechar, Aberto/Fechado, ...).
    if (dto.possui_medicao || dto.possui_scs) {
      const s = this.computeScs({
        possui_medicao: dto.possui_medicao,
        possui_scs: dto.possui_scs,
        scs_comando: dto.scs_comando,
        scs_status: dto.scs_status,
      });
      const temOperacao = await this.gravarOperacao(equipamento.id.trim(), tipoEquipamento.codigo, dto, s);
      await this.persistScs(equipamento.id, s, alarmes.size > 0 || temOperacao);
      if (alarmes.size) await this.sincronizarPontos(equipamento.id, 'alarme', [...alarmes.keys()], alarmes);
    }
    if (isolamento) await this.gravarIsolamento(equipamento.id, isolamento);

    return {
      success: true,
      message: 'Equipamento criado rapidamente. Complete os dados depois na página de cadastro.',
      data: {
        ...equipamento,
        // Garantir trim em todos os campos de string
        id: equipamento.id?.trim(),
        nome: equipamento.nome?.trim(),
        tag: equipamento.tag?.trim() || null,
        tipoEquipamento: equipamento.tipo_equipamento_rel,
      },
    };
  }

  async findAll(query: EquipamentoQueryDto, user?: ScopedUser) {
    const {
      page = 1,
      limit = 10,
      search,
      unidade_id,
      planta_id,
      proprietario_id,
      classificacao,
      criticidade,
      equipamento_pai_id,
      semDiagrama,
      semPlano,
      ocultarVirtuais,
      origem,
      tipo,
      mqtt_habilitado,
      orderBy = 'created_at',
      orderDirection = 'desc'
    } = query;
    const skip = (page - 1) * limit;

    // Construir filtros
    const where: any = {
      deleted_at: null,
      AND: [] as any[],
    };

    // Scope RBAC por planta (operador/proprietario veem apenas equipamentos das plantas vinculadas).
    // Filtro aninhado via unidade.planta_id (equipamentos.planta_id pode estar null).
    const scope = await this.scopeService.getScope(user);
    if (this.scopeService.isScoped(scope)) {
      where.AND.push({ unidade: { planta_id: { in: scope } } });
    }
    // Operador: só os equipamentos liberados (e filhos), nunca o resto da instalação (PER-23).
    const eqScope = await this.scopeService.getEquipamentosScope(user);
    if (eqScope) where.AND.push({ id: { in: eqScope } });

    if (search) {
      where.OR = [
        { nome: { contains: search, mode: 'insensitive' } },
        { tag: { contains: search, mode: 'insensitive' } },
        { fabricante: { contains: search, mode: 'insensitive' } },
        { modelo: { contains: search, mode: 'insensitive' } },
        { numero_serie: { contains: search, mode: 'insensitive' } },
        { localizacao: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (unidade_id) where.unidade_id = unidade_id;

    // Filtros hierárquicos: proprietário > planta > unidade
    // Prioridade: unidade > planta > proprietário
    // Se unidade está selecionada, não aplicar filtros de planta ou proprietário
    if (!unidade_id) {
      // Filtrar por planta (via relação com unidade)
      if (planta_id) {
        where.unidade = {
          planta_id: planta_id.trim()
        };
      }
      // Filtrar por proprietário (via relação com unidade -> planta -> proprietário)
      else if (proprietario_id) {
        where.unidade = {
          planta: {
            proprietario_id: proprietario_id.trim()
          }
        };
      }
    }

    if (classificacao) where.classificacao = classificacao;
    if (criticidade) where.criticidade = criticidade;
    if (equipamento_pai_id) where.equipamento_pai_id = equipamento_pai_id;

    // Filtro semDiagrama - equipamentos não posicionados em diagramas
    if (semDiagrama !== undefined) {
      if (semDiagrama === true) {
        where.diagrama_id = null;
      } else {
        where.diagrama_id = { not: null };
      }
    }

    // Filtro por tipo de equipamento
    if (tipo) {
      where.tipo_equipamento_id = tipo;
    }

    // PONTO e BARRAMENTO sao componentes visuais do diagrama, nao equipamentos
    // de cadastro. Esconde-los AQUI e nao depois da consulta e o que mantem a
    // pagina cheia: filtrar no cliente descartava itens da pagina ja recortada,
    // e a partir da segunda pagina a tela mostrava menos de 10 — com o total
    // ainda contando os escondidos.
    if (ocultarVirtuais) {
      where.AND.push({
        OR: [
          { tipo_equipamento_id: null },
          { tipo_equipamento_rel: { codigo: { notIn: ['PONTO', 'BARRAMENTO'] } } },
        ],
      });
    }

    // NEXON-245: equipamento da Topologia (TON, Power Meter, relé...) só aparece na
    // Topologia, e o do unifilar só fora dela. 'ambos' (inversor, pivô...) nos dois.
    if (origem === 'unifilar') where.AND.push({ origem: { in: ['unifilar', 'ambos'] } });
    if (origem === 'topologia') where.AND.push({ origem: { in: ['iot', 'ambos'] } });

    // Filtro semPlano - equipamentos sem plano de manutenção
    if (semPlano !== undefined) {
      if (semPlano === true) {
        where.planos_manutencao = null;
      } else {
        where.planos_manutencao = { isNot: null };
      }
    }

    // Filtro por MQTT habilitado
    if (mqtt_habilitado !== undefined) {
      where.mqtt_habilitado = mqtt_habilitado;
    }

    const [data, total] = await Promise.all([
      this.prisma.equipamentos.findMany({
        where,
        skip,
        take: limit,
        // O id desempata. A ordem padrao e created_at, que em DEV ja tem tres
        // equipamentos no mesmo segundo — importacao em lote produz empates
        // muito maiores. Empate sem desempate + OFFSET/LIMIT faz a mesma linha
        // cair em duas paginas e outra sumir. Ver plantas.service.
        orderBy: [{ [orderBy]: orderDirection }, { id: 'asc' }],
        include: {
          unidade: {
            select: {
              id: true,
              nome: true,
              planta: {
                select: {
                  id: true,
                  nome: true,
                  proprietario: {
                    select: {
                      id: true,
                      nome: true,
                      cpf_cnpj: true,
                    },
                  },
                },
              },
            },
          },
          tipo_equipamento_rel: {
            select: {
              id: true,
              codigo: true,
              nome: true,
              categoria: true,
              largura_padrao: true,
              altura_padrao: true,
              icone_svg: true,
            },
          },
          equipamento_pai: {
            select: {
              id: true,
              nome: true,
              classificacao: true,
              criticidade: true,
            },
          },
          equipamentos_filhos: {
            select: {
              id: true,
              nome: true,
              classificacao: true,
            },
            where: {
              deleted_at: null,
            },
          },
        },
      }),
      this.prisma.equipamentos.count({ where }),
    ]);

    // Calcular total de equipamentos sem diagrama (para meta)
    const totalSemDiagrama = unidade_id
      ? await this.prisma.equipamentos.count({
          where: {
            ...where,
            diagrama_id: null,
          },
        })
      : undefined;

    // Adicionar contagem de componentes e informações de diagrama
    const liberado = eqScope ? new Set(eqScope) : null;
    const acessoOp = await this.scopeService.acessoPorEquipamento(user);
    const dataWithCounts = data.map((equipamento: any) => ({
      ...equipamento,
      // Pai/filhos fora do que foi liberado não aparecem nem pelo nome.
      ...(liberado && {
        equipamento_pai: equipamento.equipamento_pai && liberado.has(equipamento.equipamento_pai.id?.trim()) ? equipamento.equipamento_pai : null,
        equipamentos_filhos: (equipamento.equipamentos_filhos ?? []).filter((f: any) => liberado.has(f.id?.trim())),
      }),
      // Valor contábil (R$): operador só com "Ver valores em R$" no equipamento.
      ...(acessoOp && !acessoOp.verRs.has(String(equipamento.id ?? '').trim()) && { valor_contabil: null }),
      totalComponentes: (liberado
        ? (equipamento.equipamentos_filhos ?? []).filter((f: any) => liberado.has(f.id?.trim())).length
        : equipamento.equipamentos_filhos?.length) || 0,
      noDiagrama: equipamento.diagrama_id !== null,
      diagramaId: equipamento.diagrama_id,
      tipoEquipamento: equipamento.tipo_equipamento_rel,
    }));

    return {
      data: dataWithCounts,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
      meta: totalSemDiagrama !== undefined ? { totalSemDiagrama } : undefined,
    };
  }

  async findOne(id: string, user?: ScopedUser) {
    const equipamento = await this.prisma.equipamentos.findFirst({
      where: { id, deleted_at: null },
      include: {
        unidade: {
          include: {
            planta: true,
          },
        },
        tipo_equipamento_rel: {
          select: {
            id: true,
            codigo: true,
            nome: true,
            categoria: true,
            largura_padrao: true,
            altura_padrao: true,
            icone_svg: true,
          },
        },
        equipamento_pai: {
          select: {
            id: true,
            nome: true,
            classificacao: true,
            criticidade: true,
          },
        },
        equipamentos_filhos: {
          where: { deleted_at: null },
          include: {
            dados_tecnicos: true,
          },
        },
        dados_tecnicos: true,
        // Pontos de automacao (PR3) — apenas ativos (nao soft-deletados)
        equipamento_pontos: {
          where: { deleted_at: null, tipo: { not: 'operacao' } },
          orderBy: [{ ordem: 'asc' }, { nome: 'asc' }],
        },
      },
    });

    if (!equipamento) {
      throw new NotFoundException('Equipamento não encontrado');
    }

    // Scope RBAC: 403 se a planta do equipamento (via unidade) nao esta no escopo do usuario
    const plantaIdEfetivo = equipamento.unidade?.planta_id ?? equipamento.planta_id ?? null;
    await this.scopeService.assertPlantaInScope(plantaIdEfetivo, user);

    // Operador (PER-23 e seção 6.4): o próprio equipamento já passou pelo guard;
    // pai fora do liberado não aparece nem pelo nome, e valor contábil (R$) só
    // com "Ver valores em R$" naquele equipamento.
    const acessoOp = await this.scopeService.acessoPorEquipamento(user);
    if (acessoOp) {
      await this.scopeService.assertEquipamentoLiberado(equipamento.id, user);
      const semValor = <T extends { id: string; valor_contabil?: unknown }>(e: T): T =>
        acessoOp.verRs.has(e.id.trim()) ? e : { ...e, valor_contabil: null };
      const filhos = (equipamento.equipamentos_filhos ?? [])
        .filter((f) => acessoOp.equipamentos.has(f.id.trim()))
        .map(semValor);
      return {
        ...semValor(equipamento),
        equipamento_pai:
          equipamento.equipamento_pai && acessoOp.equipamentos.has(equipamento.equipamento_pai.id.trim())
            ? equipamento.equipamento_pai
            : null,
        equipamentos_filhos: filhos,
        totalComponentes: filhos.length,
        tipoEquipamento: equipamento.tipo_equipamento_rel,
      };
    }

    return {
      ...equipamento,
      totalComponentes: equipamento.equipamentos_filhos?.length || 0,
      tipoEquipamento: equipamento.tipo_equipamento_rel,
    };
  }

  /**
   * NEXON-191: retrato do cadastro antes/depois de um PATCH, para a trilha de auditoria
   * (acao 'equipamento_cadastro'). Campos simples da linha + dados técnicos por campo, com
   * planta/unidade para a busca. null quando o equipamento não existe.
   */
  async retratoParaAuditoria(id: string): Promise<{
    linha: Record<string, unknown>;
    dadosTecnicos: Record<string, string>;
    plantaId: string | null;
    unidadeId: string | null;
  } | null> {
    const eq = await this.prisma.equipamentos.findFirst({
      where: { id, deleted_at: null },
      include: {
        dados_tecnicos: { select: { campo: true, valor: true } },
        unidade: { select: { id: true, planta_id: true } },
        equipamento_pontos: { where: { deleted_at: null }, select: { tipo: true, nome: true, evento: true, parametro: true }, orderBy: { nome: 'asc' } },
      },
    });
    if (!eq) return null;
    const { dados_tecnicos, unidade, equipamento_pontos, ...linha } = eq as any;
    // Pontos por grupo, para a trilha dizer o que entrou e saiu ("Trip (falha), Mola descarregada (alerta)").
    for (const tipo of ['medicao', 'comando', 'status', 'operacao', 'alarme']) {
      linha[`pontos_${tipo}`] = (equipamento_pontos ?? [])
        .filter((p: any) => p.tipo === tipo)
        .map((p: any) => {
          const detalhe = [p.evento, p.parametro != null ? Number(p.parametro) : null].filter((x) => x !== null && x !== '');
          return `${p.nome.trim()}${detalhe.length ? ` (${detalhe.join(', ')})` : ''}`;
        })
        .join(', ');
    }
    const dadosTecnicos: Record<string, string> = {};
    for (const d of dados_tecnicos ?? []) dadosTecnicos[String(d.campo).trim()] = String(d.valor ?? '');
    return {
      linha,
      dadosTecnicos,
      plantaId: unidade?.planta_id?.trim?.() ?? null,
      unidadeId: unidade?.id?.trim?.() ?? null,
    };
  }

  async update(id: string, updateDto: UpdateEquipamentoDto) {
    const equipamentoExists = await this.prisma.equipamentos.findFirst({
      where: { id, deleted_at: null },
      select: { id: true, topico_mqtt: true, mqtt_habilitado: true },
    });

    if (!equipamentoExists) {
      throw new NotFoundException('Equipamento não encontrado');
    }

    // Normalizar topico_mqtt: string vazia / whitespace eh "remover topico" -> null.
    // Evita rejeitar payload de equipamentos sem MQTT habilitado que enviam topico_mqtt="".
    if (
      typeof updateDto.topico_mqtt === 'string' &&
      updateDto.topico_mqtt.trim() === ''
    ) {
      updateDto.topico_mqtt = null;
    }

    // Validar topico_mqtt novo, se vier no payload e nao for null
    if (
      updateDto.topico_mqtt !== undefined &&
      updateDto.topico_mqtt !== null &&
      !this.isValidTopicoMqtt(updateDto.topico_mqtt)
    ) {
      throw new BadRequestException(
        'topico_mqtt invalido (rejeitado: leading/trailing slash, wildcards + ou #)',
      );
    }
    // Tópico novo, ou mudança de unidade/pai que leva o tópico atual para outra planta.
    const topicoFinal = updateDto.topico_mqtt === undefined ? equipamentoExists.topico_mqtt : updateDto.topico_mqtt;
    const mudouDono = (updateDto as any).unidade_id !== undefined || (updateDto as any).equipamento_pai_id !== undefined;
    if (topicoFinal && (updateDto.topico_mqtt || mudouDono)) {
      await this.assertTopicoSemOutraPlanta(topicoFinal, {
        id, unidadeId: (updateDto as any).unidade_id ?? null, paiId: (updateDto as any).equipamento_pai_id ?? null,
      });
    }

    // Capturar mudanca em campos MQTT (somente se algum dos dois aparece no payload)
    const mqttFieldTouched =
      Object.prototype.hasOwnProperty.call(updateDto, 'topico_mqtt') ||
      Object.prototype.hasOwnProperty.call(updateDto, 'mqtt_habilitado');
    const topicoAntigo = equipamentoExists.topico_mqtt?.trim() || null;
    const habilitadoAntigo = !!equipamentoExists.mqtt_habilitado;

    // Extrair dados técnicos e pontos separadamente
    const { dados_tecnicos, pontos, ...equipamentoData } = updateDto;

    // ✅ CORRIGIDO: Aumentar timeout da transação para 15 segundos (suficiente para processar dados técnicos)
    const equipamento = await this.prisma.$transaction(async (prisma) => {
      // Atualizar equipamento
      const equipamento = await prisma.equipamentos.update({
        where: { id },
        data: equipamentoData,
        include: {
          unidade: {
            select: {
              id: true,
              nome: true,
              planta: {
                select: {
                  id: true,
                  nome: true,
                  proprietario: {
                    select: {
                      id: true,
                      nome: true,
                      cpf_cnpj: true,
                    },
                  },
                },
              },
            },
          },
          equipamento_pai: {
            select: {
              id: true,
              nome: true,
              classificacao: true,
              criticidade: true,
            },
          },
        },
      });

      // Atualizar dados técnicos se fornecidos
      if (dados_tecnicos) {
        // Remover dados técnicos existentes
        await prisma.equipamentos_dados_tecnicos.deleteMany({
          where: { equipamento_id: id },
        });

        // Criar novos dados técnicos
        if (dados_tecnicos.length > 0) {
          await prisma.equipamentos_dados_tecnicos.createMany({
            data: dados_tecnicos.map((dt) => ({
              equipamento_id: id,
              ...dt,
            })),
          });
        }
      }

      // Pontos de automacao (PR3) — sync seletivo preservando IDs.
      // - pontos com id existente: UPDATE
      // - pontos sem id mas com nome ja soft-deletado: reativa (UPDATE deleted_at=null)
      // - pontos sem id e sem soft-deletado: CREATE
      // - pontos no banco que NAO vieram no payload: cascade ton_bo (SET NULL) + soft-delete
      if (pontos) {
        // 'operacao' só existe no cadastro do unifilar: esta tela não a recebe nem a apaga.
        const existentes = await prisma.equipamento_pontos.findMany({
          where: { equipamento_id: id, deleted_at: null, tipo: { not: 'operacao' } },
          select: { id: true },
        });
        const existentesIds = new Set(existentes.map((p) => p.id.trim()));
        const recebidosIds = new Set(
          pontos.filter((p) => p.id).map((p) => p.id!.trim()),
        );

        // Cascade + soft-delete dos pontos que sumiram do payload.
        // ton_bo.equipamento_ponto_id vira NULL antes do soft-delete (FK SET NULL
        // do schema so atua em hard delete, nao no soft).
        const aRemover = existentes
          .map((p) => p.id)
          .filter((eid) => !recebidosIds.has(eid.trim()));
        if (aRemover.length > 0) {
          await prisma.ton_bo.updateMany({
            where: { equipamento_ponto_id: { in: aRemover } },
            data: { equipamento_ponto_id: null },
          });
          await prisma.equipamento_pontos.updateMany({
            where: { id: { in: aRemover } },
            data: { deleted_at: new Date() },
          });
        }

        // Pre-carrega soft-deletados desse equipamento por nome — pra reativar
        // quando user recria ponto com mesmo nome que ja existiu (evita conflict
        // no UNIQUE (equipamento_id, nome)).
        const softDeletados = await prisma.equipamento_pontos.findMany({
          where: { equipamento_id: id, deleted_at: { not: null } },
          select: { id: true, nome: true },
        });
        const softByNome = new Map<string, string>();
        for (const s of softDeletados) softByNome.set(s.nome, s.id);

        // Upsert linha por linha (precisa de update individual pra preservar id existente)
        for (let idx = 0; idx < pontos.length; idx++) {
          const p = pontos[idx];
          const trimmedId = p.id?.trim();
          const nome = p.nome.trim();
          const data = {
            tipo: p.tipo,
            nome,
            unidade: p.unidade?.trim() ?? null,
            ordem: p.ordem ?? idx,
            ativo: p.ativo ?? true,
          };

          if (trimmedId && existentesIds.has(trimmedId)) {
            // UPDATE de ponto existente
            await prisma.equipamento_pontos.update({
              where: { id: trimmedId },
              data,
            });
          } else if (p.tipo === 'alarme') {
            continue; // alarme só nasce no cadastro do unifilar, que grava código e evento
          } else if (softByNome.has(nome)) {
            // Reativa soft-deletado com mesmo nome
            await prisma.equipamento_pontos.update({
              where: { id: softByNome.get(nome)! },
              data: { ...data, deleted_at: null },
            });
          } else {
            // CREATE novo
            await prisma.equipamento_pontos.create({
              data: {
                equipamento_id: id,
                ...data,
              },
            });
          }
        }
      }

      return equipamento;
    }, {
      maxWait: 15000, // Aguarda até 15s para começar a transação
      timeout: 15000,  // Timeout de 15s para completar a transação
    });

    // Emitir evento APOS commit, somente se topico_mqtt ou mqtt_habilitado mudou
    if (mqttFieldTouched && equipamento) {
      const topicoNovo = (equipamento as any).topico_mqtt?.trim() || null;
      const habilitadoNovo = !!(equipamento as any).mqtt_habilitado;
      const houveMudanca =
        topicoNovo !== topicoAntigo || habilitadoNovo !== habilitadoAntigo;

      if (houveMudanca) {
        this.emitMqttChanged({
          equipamentoId: equipamento.id?.trim?.() ?? equipamento.id,
          topicoAntigo,
          topicoNovo,
          habilitado: habilitadoNovo,
        });
      }
    }

    return equipamento;
  }

  async remove(id: string) {
    const equipamento = await this.prisma.equipamentos.findFirst({
      where: { id, deleted_at: null },
      include: {
        equipamentos_filhos: {
          where: { deleted_at: null },
        },
      },
    });

    if (!equipamento) {
      throw new NotFoundException('Equipamento não encontrado');
    }

    // Se for UC e tiver componentes, impedir exclusão
    if (equipamento.classificacao === 'UC' && equipamento.equipamentos_filhos.length > 0) {
      throw new BadRequestException('Não é possível excluir equipamento que possui componentes UAR');
    }

    // Soft delete
    await this.prisma.equipamentos.update({
      where: { id },
      data: { deleted_at: new Date() },
    });

    // Se o equipamento tinha MQTT habilitado, avisa para desinscrever
    if (equipamento.mqtt_habilitado && equipamento.topico_mqtt?.trim()) {
      this.emitMqttChanged({
        equipamentoId: equipamento.id?.trim?.() ?? equipamento.id,
        topicoAntigo: equipamento.topico_mqtt.trim(),
        topicoNovo: null,
        habilitado: false,
      });
    }

    return { message: 'Equipamento removido com sucesso' };
  }

  async findComponentesByEquipamento(equipamentoId: string) {
    const equipamento = await this.prisma.equipamentos.findFirst({
      where: { id: equipamentoId, deleted_at: null, classificacao: 'UC' },
    });

    if (!equipamento) {
      throw new NotFoundException('Equipamento UC não encontrado');
    }

    return await this.prisma.equipamentos.findMany({
      where: {
        equipamento_pai_id: equipamentoId,
        deleted_at: null,
      },
      include: {
        dados_tecnicos: true,
      },
      orderBy: { created_at: 'desc' },
    });
  }

  async findEquipamentosUC(user?: ScopedUser) {
    const where: any = { classificacao: 'UC', deleted_at: null };
    const scope = await this.scopeService.getScope(user);
    if (this.scopeService.isScoped(scope)) {
      where.OR = [{ planta_id: { in: scope } }, { unidade: { planta_id: { in: scope } } }];
    }
    const eqScope = await this.scopeService.getEquipamentosScope(user);
    if (eqScope) where.id = { in: eqScope };
    return await this.prisma.equipamentos.findMany({
      where,
      select: {
        id: true,
        nome: true,
        fabricante: true,
        modelo: true,
        unidade: {
          select: {
            id: true,
            nome: true,
            planta: {
              select: {
                id: true,
                nome: true,
              },
            },
          },
        },
      },
      orderBy: { nome: 'asc' },
    });
  }

  async findUARDetalhes(uarId: string) {
    const uar = await this.prisma.equipamentos.findFirst({
      where: {
        id: uarId,
        deleted_at: null,
        classificacao: 'UAR'
      },
      include: {
        unidade: {
          select: {
            id: true,
            nome: true,
            planta: {
              select: {
                id: true,
                nome: true,
                localizacao: true,
              },
            },
          },
        },
        equipamento_pai: {
          select: {
            id: true,
            nome: true,
            classificacao: true,
            criticidade: true,
            fabricante: true,
            modelo: true,
            localizacao: true,
          },
        },
        dados_tecnicos: {
          orderBy: { campo: 'asc' },
        },
      },
    });

    if (!uar) {
      throw new NotFoundException('Componente UAR não encontrado');
    }

    return uar;
  }

  async findComponentesParaGerenciar(ucId: string) {
    // Verificar se UC existe
    const equipamentoUC = await this.prisma.equipamentos.findFirst({
      where: { id: ucId, deleted_at: null, classificacao: 'UC' },
      select: {
        id: true,
        nome: true,
        fabricante: true,
        modelo: true,
        unidade: {
          select: {
            id: true,
            nome: true,
            planta: {
              select: { id: true, nome: true }
            }
          }
        }
      }
    });

    if (!equipamentoUC) {
      throw new NotFoundException('Equipamento UC não encontrado');
    }

    // Buscar componentes UAR
    const componentes = await this.prisma.equipamentos.findMany({
      where: {
        equipamento_pai_id: ucId,
        deleted_at: null,
      },
      include: {
        dados_tecnicos: {
          orderBy: { campo: 'asc' },
        },
        // O tipo com CODIGO, categoria e fabricante.
        //
        // Sem esta relacao o front nao monta `tipoEquipamentoObj`, e o sheet do
        // UAR caia no id como se fosse codigo: dava 404 no /codigo/:codigo ao
        // abrir, e categoria e modelo ficavam em branco porque o tipo completo
        // nunca chegava. Um include a menos custava dois sintomas.
        //
        // Mesmo select do findOne, para os dois caminhos entregarem a mesma
        // forma — foi a divergencia entre eles que produziu o bug.
        tipo_equipamento_rel: {
          select: {
            id: true,
            codigo: true,
            nome: true,
            categoria_id: true,
            categoria: true,
            fabricante: true,
            largura_padrao: true,
            altura_padrao: true,
            icone_svg: true,
          }
        },
      },
      orderBy: { created_at: 'desc' },
    });

    return {
      equipamentoUC,
      componentes,
    };
  }

  /**
   * As colunas que o cliente pode gravar em `equipamentos`, lidas do schema.
   *
   * Aqui havia uma lista de 18 campos escrita a mao. Ela envelheceu: `modelo`
   * estava la, mas `tipo_equipamento_id` — a FK que de fato guarda o modelo
   * escolhido — nunca entrou. Quem editava o modelo de um UAR pelo sheet do UC
   * via a tela salvar sem erro nenhum e o campo voltar vazio no reload, porque
   * o valor era descartado em silencio no meio do caminho. `tag`,
   * `fabricante_custom`, `foto_url`, o bloco MCPSE e os dados tecnicos caiam
   * pelo mesmo buraco.
   *
   * Uma lista de permissao que precisa crescer a cada coluna nova erra por
   * omissao, e o erro e mudo. Invertendo para uma lista de negacao, coluna nova
   * passa a funcionar sozinha e so o que é de fato proibido precisa ser dito.
   *
   * O DMMF e o proprio schema em tempo de execucao: se a coluna existe, ela
   * esta aqui.
   */
  private static readonly NAO_GRAVAVEIS = new Set([
    'id', 'created_at', 'updated_at', 'deleted_at',
    // Definidos pelo pai, nao pelo item do lote.
    'classificacao', 'equipamento_pai_id', 'unidade_id',
  ]);

  private camposGravaveisDoEquipamento(entrada: Record<string, any>) {
    const modelo = Prisma.dmmf.datamodel.models.find(m => m.name === 'equipamentos');
    const colunas = new Set(
      (modelo?.fields ?? [])
        .filter(f => f.kind === 'scalar' && !EquipamentosService.NAO_GRAVAVEIS.has(f.name))
        .map(f => f.name),
    );

    // String vazia e um valor legitimo para texto (limpar o campo), mas para
    // data ou numero e so um input em branco: mandar '' para uma coluna
    // DateTime derruba a gravacao inteira.
    const naoTexto = new Set(
      (modelo?.fields ?? [])
        .filter(f => f.kind === 'scalar' && f.type !== 'String')
        .map(f => f.name),
    );

    const dados: Record<string, any> = {};
    for (const [chave, valor] of Object.entries(entrada ?? {})) {
      // `undefined` no Prisma significa "nao mexe": deixar de fora preserva o
      // que ja esta gravado, que e o esperado num update parcial.
      if (valor === undefined || !colunas.has(chave)) continue;
      if (valor === '' && naoTexto.has(chave)) continue;
      dados[chave] = valor;
    }
    return dados;
  }

  /**
   * Aceita id OU codigo em `tipo_equipamento_id` e devolve sempre o id.
   *
   * O front monta esse campo com `tipo_equipamento_id || tipo_equipamento`, e o
   * segundo e o codigo textual da coluna legada. Nos 47 equipamentos que so tem
   * o texto antigo, e um codigo que chega aqui — e a FK para
   * `tipos_equipamentos` recusaria, derrubando um salvamento que antes passava
   * (passava porque o campo era descartado; o preco era perder o modelo).
   *
   * Resolver os dois formatos faz o salvamento converter o texto legado em FK
   * de verdade, em vez de falhar ou de ignorar. Valor que nao casa com nenhum
   * dos dois vira erro com o valor no texto: melhor que uma violacao de
   * constraint opaca.
   */
  private async resolverTiposDeEquipamento(valores: string[]) {
    const buscar = [...new Set(valores.map(v => v?.trim()).filter(Boolean))];
    if (buscar.length === 0) return new Map<string, string>();

    const achados = await this.prisma.tipos_equipamentos.findMany({
      where: { OR: [{ id: { in: buscar } }, { codigo: { in: buscar } }] },
      select: { id: true, codigo: true },
    });

    const mapa = new Map<string, string>();
    for (const t of achados) {
      mapa.set(t.id.trim(), t.id.trim());
      if (t.codigo) mapa.set(t.codigo.trim(), t.id.trim());
    }

    const perdidos = buscar.filter(v => !mapa.has(v));
    if (perdidos.length > 0) {
      throw new BadRequestException(
        `Tipo de equipamento nao encontrado: ${perdidos.join(', ')}`,
      );
    }
    return mapa;
  }

  /** Mesmo DELETE+INSERT do `update`, para o lote nao ser o caminho pobre. */
  private async regravarDadosTecnicos(
    prisma: PrismaService,
    equipamentoId: string,
    dadosTecnicos?: any[],
  ) {
    if (!dadosTecnicos) return; // ausente = nao mexer; [] = apagar
    await prisma.equipamentos_dados_tecnicos.deleteMany({
      where: { equipamento_id: equipamentoId },
    });
    if (dadosTecnicos.length > 0) {
      await prisma.equipamentos_dados_tecnicos.createMany({
        data: dadosTecnicos.map(dt => ({ equipamento_id: equipamentoId, ...dt })),
      });
    }
  }

  async salvarComponentesUARLote(ucId: string, componentes: Partial<CreateEquipamentoDto & { id?: string }>[]) {
    const equipamentoUC = await this.prisma.equipamentos.findFirst({
      where: { id: ucId.trim(), deleted_at: null, classificacao: 'UC' }
    });

    if (!equipamentoUC) {
      throw new NotFoundException('Equipamento UC não encontrado');
    }

    // 1. Buscar componentes existentes no banco
    const componentesExistentes = await this.prisma.equipamentos.findMany({
      where: {
        equipamento_pai_id: ucId.trim(),
        deleted_at: null,
      },
      select: { id: true }
    });

    const idsExistentes = componentesExistentes.map(c => c.id.trim());
    const idsRecebidos = componentes
      .map(c => (c as any).id?.trim())
      .filter(Boolean); // Remove undefined/null

    // 2. Identificar componentes a serem excluídos (soft delete)
    const idsParaExcluir = idsExistentes.filter(id => !idsRecebidos.includes(id));

    if (idsParaExcluir.length > 0) {
      await this.prisma.equipamentos.updateMany({
        where: {
          id: { in: idsParaExcluir },
        },
        data: {
          deleted_at: new Date(),
        },
      });
    }

    // 3. Criar/Atualizar componentes
    const resultados = [];

    const tipos = await this.resolverTiposDeEquipamento(
      componentes.map(c => (c as any).tipo_equipamento_id),
    );

    for (const componente of componentes) {
      const componenteId = (componente as any).id?.trim();
      const { dados_tecnicos } = componente;

      const campos = this.camposGravaveisDoEquipamento(componente);
      if (campos.tipo_equipamento_id) {
        campos.tipo_equipamento_id = tipos.get(String(campos.tipo_equipamento_id).trim());
      }

      const baseData = {
        ...campos,
        classificacao: 'UAR' as const,
        equipamento_pai_id: ucId.trim(),
        unidade_id: equipamentoUC.unidade_id,
      };

      if (componenteId && !componenteId.startsWith('temp_')) {
        // Atualizar componente existente
        const atualizado = await this.prisma.equipamentos.update({
          where: { id: componenteId },
          data: baseData,
        });
        await this.regravarDadosTecnicos(this.prisma, componenteId, dados_tecnicos);
        resultados.push(atualizado);
      } else {
        // Criar novo componente
        const criado = await this.prisma.equipamentos.create({
          data: baseData as any,
        });
        await this.regravarDadosTecnicos(this.prisma, criado.id.trim(), dados_tecnicos);
        resultados.push(criado);
      }
    }

    return {
      message: `${resultados.length} componentes processados com sucesso`,
      componentes: resultados
    };
  }

  async findByUnidade(unidadeId: string, query: EquipamentoQueryDto, user?: ScopedUser) {
    // Verificar se unidade existe
    const unidadeExists = await this.prisma.unidades.findFirst({
      where: { id: unidadeId, deleted_at: null },
      include: {
        planta: {
          select: {
            id: true,
            nome: true,
            localizacao: true,
          }
        }
      }
    });

    if (!unidadeExists) {
      throw new NotFoundException('Unidade não encontrada');
    }

    // Scope RBAC: 403 se a planta da unidade nao esta no escopo do usuario
    await this.scopeService.assertPlantaInScope(unidadeExists.planta_id, user);

    // Usar o método findAll existente com filtro de unidade
    // Remove planta_id se existir, pois quando temos unidade_id não precisamos de planta_id
    const { planta_id, ...queryRestante } = query;
    const queryComUnidade = {
      ...queryRestante,
      unidade_id: unidadeId
    };

    const resultado = await this.findAll(queryComUnidade, user);

    return {
      ...resultado,
      unidade: {
        id: unidadeExists.id,
        nome: unidadeExists.nome,
        planta: unidadeExists.planta,
      }
    };
  }

  async getEstatisticasUnidade(unidadeId: string, user?: ScopedUser) {
    // Verificar se unidade existe
    const unidade = await this.prisma.unidades.findFirst({
      where: { id: unidadeId, deleted_at: null },
      include: {
        planta: {
          select: {
            id: true,
            nome: true,
            localizacao: true,
          }
        }
      }
    });

    if (!unidade) {
      throw new NotFoundException('Unidade não encontrada');
    }

    // Operador: totais só dos equipamentos liberados, sem aviso do recorte (PER-24).
    const eqScope = await this.scopeService.getEquipamentosScope(user);
    const base: any = { unidade_id: unidadeId, deleted_at: null, ...(eqScope && { id: { in: eqScope } }) };
    // Valor contábil (R$): operador só soma os equipamentos com "Ver valores em R$".
    const acessoOp = await this.scopeService.acessoPorEquipamento(user);
    const baseValor: any = acessoOp ? { ...base, id: { in: [...acessoOp.verRs] } } : base;

    const [
      totalEquipamentos,
      equipamentosPorTipo,
      equipamentosPorCriticidade,
      valorTotal,
      equipamentosUC,
      componentesUAR
    ] = await Promise.all([
      // Total de equipamentos
      this.prisma.equipamentos.count({
        where: base
      }),

      // Por tipo
      this.prisma.equipamentos.groupBy({
        by: ['classificacao'],
        where: base,
        _count: { id: true }
      }),

      // Por criticidade
      this.prisma.equipamentos.groupBy({
        by: ['criticidade'],
        where: base,
        _count: { id: true }
      }),

      // Valor total
      this.prisma.equipamentos.aggregate({
        where: {
          ...baseValor,
          valor_contabil: { not: null }
        },
        _sum: { valor_contabil: true }
      }),

      // Contagem UCs
      this.prisma.equipamentos.count({
        where: {
          ...base,
          classificacao: 'UC'
        }
      }),

      // Contagem UARs
      this.prisma.equipamentos.count({
        where: {
          ...base,
          classificacao: 'UAR'
        }
      })
    ]);

    // Formatar dados de criticidade
    const criticidadeMap = equipamentosPorCriticidade.reduce((acc, item) => {
      acc[item.criticidade] = item._count.id;
      return acc;
    }, {} as Record<string, number>);

    return {
      unidade: {
        id: unidade.id,
        nome: unidade.nome,
        planta: unidade.planta,
      },
      totais: {
        equipamentos: totalEquipamentos,
        equipamentosUC,
        componentesUAR,
      },
      porCriticidade: {
        '1': criticidadeMap['1'] || 0,
        '2': criticidadeMap['2'] || 0,
        '3': criticidadeMap['3'] || 0,
        '4': criticidadeMap['4'] || 0,
        '5': criticidadeMap['5'] || 0,
      },
      financeiro: {
        valorTotalContabil: Number(valorTotal._sum.valor_contabil || 0),
      }
    };
  }

  /**
   * Cria um componente visual (BARRAMENTO ou PONTO) para uso em diagramas
   */
  async criarComponenteVisual(unidadeId: string, tipo: 'BARRAMENTO' | 'PONTO', nome?: string) {
    // Verificar se unidade existe
    const unidade = await this.prisma.unidades.findFirst({
      where: { id: unidadeId, deleted_at: null }
    });

    if (!unidade) {
      throw new NotFoundException('Unidade não encontrada');
    }

    // Criar equipamento virtual
    const equipamento = await this.prisma.equipamentos.create({
      data: {
        nome: nome || `${tipo} ${Date.now()}`,
        classificacao: 'UAR', // Componentes virtuais são UAR
        unidade_id: unidadeId,
        criticidade: '1', // Criticidade mínima (não representa equipamento real)
        tipo_equipamento: tipo, // BARRAMENTO ou PONTO
        localizacao: 'VIRTUAL', // Marca como componente virtual
      },
      select: {
        id: true,
        nome: true,
        tipo_equipamento: true,
        unidade_id: true,
      }
    });

    // IMPORTANTE: Fazer trim de todos os campos porque o banco pode ter CHAR() em vez de VARCHAR()
    return {
      id: equipamento.id?.trim(),
      nome: equipamento.nome?.trim(),
      tipo_equipamento: equipamento.tipo_equipamento?.trim(),
      unidade_id: equipamento.unidade_id?.trim(),
    };
  }

  /**
   * Configura ou atualiza o tópico MQTT de um equipamento.
   *
   * Estrategia em camadas:
   *   1) Atualiza o banco (fonte da verdade).
   *   2) Se IMqttBroker estiver provido, chama subscribe/unsubscribe direto (sincronizacao imediata).
   *   3) Sempre emite EQUIPAMENTO_MQTT_CHANGED para que listeners reajam (e a reconciliacao
   *      periodica corrija qualquer drift). Por isso esta rota nao depende mais
   *      obrigatoriamente do MQTT_BROKER estar registrado.
   */
  /**
   * Tópico de outra planta não pode ser reaproveitado (NEXON-204): quem gere a planta A
   * apontava um equipamento para o tópico da TON da planta B e passava a ler e comandar
   * a TON do outro cliente. Mesma planta continua podendo dividir (medidor + pivô).
   * NEXON-208: também não pode ficar dentro nem por cima do tópico de outra planta — a ACL do
   * broker dá `<tópico da TON>/#` a cada TON.
   * A planta do alvo vem de unidade/pai informados (cadastro ou troca) ou do próprio equipamento.
   */
  private async assertTopicoSemOutraPlanta(
    topico: string,
    alvo: { id?: string; unidadeId?: string | null; paiId?: string | null },
  ): Promise<void> {
    const t = topico.trim().replace(/\/+$/, '');
    if (!t) return;
    // Modo Simular da TON publica em TESTE/<tópico>: compara com e sem o prefixo.
    const tSem = t.replace(/^TESTE\//i, '');
    const plantaDe = async (unidadeId?: string | null, paiId?: string | null, eqId?: string) => {
      const r = await this.prisma.$queryRaw<Array<{ planta_id: string | null }>>`
        SELECT TRIM(un.planta_id) AS planta_id
        FROM (SELECT ${unidadeId ?? null}::text AS unidade_id, ${paiId ?? null}::text AS pai_id, ${eqId ?? null}::text AS eq_id) x
        LEFT JOIN equipamentos e ON e.id = x.eq_id::bpchar
        LEFT JOIN equipamentos pai ON pai.id = COALESCE(x.pai_id, e.equipamento_pai_id)::bpchar
        LEFT JOIN unidades un ON un.id = COALESCE(x.unidade_id::bpchar, e.unidade_id, pai.unidade_id)`;
      return r[0]?.planta_id ?? null;
    };
    const plantaAlvo = await plantaDe(alvo.unidadeId, alvo.paiId, alvo.id);
    const outros = await this.prisma.$queryRaw<Array<{ id: string; nome: string; planta_id: string | null }>>`
      SELECT o.id, o.nome, TRIM(un.planta_id) AS planta_id
      FROM equipamentos o
      LEFT JOIN equipamentos pai ON pai.id = o.equipamento_pai_id
      LEFT JOIN unidades un ON un.id = COALESCE(o.unidade_id, pai.unidade_id)
      WHERE o.deleted_at IS NULL
        AND (${alvo.id ?? null}::text IS NULL OR o.id <> ${alvo.id ?? null}::bpchar)
        AND COALESCE(trim(o.topico_mqtt), '') <> ''
        AND (regexp_replace(lower(trim(o.topico_mqtt)), '^teste/', '') = lower(${tSem})
             OR starts_with(regexp_replace(lower(trim(o.topico_mqtt)), '^teste/', ''), lower(${tSem}) || '/')
             OR starts_with(lower(${tSem}), regexp_replace(lower(trim(o.topico_mqtt)), '^teste/', '') || '/'))`;
    // Tópicos de ACL das TONs (usuário MQTT próprio, NEXON-208), inclusive o anterior ainda válido.
    const acl = await this.prisma.$queryRaw<Array<{ planta_id: string | null }>>`
      SELECT TRIM(un.planta_id) AS planta_id
      FROM mqtt_credenciais c
      JOIN equipamentos e ON e.id = c.equipamento_id
      LEFT JOIN equipamentos pai ON pai.id = e.equipamento_pai_id
      LEFT JOIN unidades un ON un.id = COALESCE(e.unidade_id, pai.unidade_id)
      CROSS JOIN LATERAL (VALUES (regexp_replace(c.topico_base, '^TESTE/', '', 'i')),
                                 (regexp_replace(c.topico_anterior, '^TESTE/', '', 'i'))) v(tp)
      WHERE c.revogado_em IS NULL AND v.tp IS NOT NULL
        AND (${alvo.id ?? null}::text IS NULL OR c.equipamento_id <> ${alvo.id ?? null}::bpchar)
        AND (lower(v.tp) = lower(${tSem})
             OR starts_with(lower(v.tp), lower(${tSem}) || '/')
             OR starts_with(lower(${tSem}), lower(v.tp) || '/'))`;
    if ([...outros, ...acl].some((o) => (o.planta_id ?? null) !== plantaAlvo)) {
      throw new ConflictException('Este tópico MQTT já é de um equipamento de outra planta (ou fica dentro ou por cima do tópico dele).');
    }
  }

  async configurarMqtt(id: string, dto: ConfigurarMqttDto) {
    const equipamentoAtual = await this.prisma.equipamentos.findFirst({
      where: { id, deleted_at: null },
      select: { id: true, topico_mqtt: true, mqtt_habilitado: true },
    });

    if (!equipamentoAtual) {
      throw new NotFoundException('Equipamento não encontrado');
    }

    // Normalizar topico_mqtt: string vazia / whitespace = remover -> null
    if (
      typeof dto.topico_mqtt === 'string' &&
      dto.topico_mqtt.trim() === ''
    ) {
      dto.topico_mqtt = null as any;
    }

    if (
      dto.topico_mqtt !== undefined &&
      dto.topico_mqtt !== null &&
      !this.isValidTopicoMqtt(dto.topico_mqtt)
    ) {
      throw new BadRequestException(
        'topico_mqtt invalido (rejeitado: leading/trailing slash, wildcards + ou #)',
      );
    }

    if (dto.topico_mqtt) await this.assertTopicoSemOutraPlanta(dto.topico_mqtt, { id });

    const topicoAntigo = equipamentoAtual.topico_mqtt?.trim() || null;
    const habilitadoAntigo = !!equipamentoAtual.mqtt_habilitado;

    // Caminho sincrono via broker direto (se provido)
    if (this.mqttService && habilitadoAntigo && topicoAntigo) {
      this.mqttService.removerTopico(id, topicoAntigo);
    }

    const equipamento = await this.prisma.equipamentos.update({
      where: { id },
      data: {
        topico_mqtt: dto.topico_mqtt,
        mqtt_habilitado: dto.mqtt_habilitado,
      },
    });

    const topicoNovo = equipamento.topico_mqtt?.trim() || null;
    const habilitadoNovo = !!equipamento.mqtt_habilitado;

    if (this.mqttService && habilitadoNovo && topicoNovo) {
      this.mqttService.adicionarTopico(id, topicoNovo);
    }

    // Emitir evento sempre que houve mudanca, mesmo com broker direto chamado:
    // (a) consumidores podem registrar OnEvent independente do MQTT_BROKER;
    // (b) reconcile funciona como rede de seguranca.
    if (topicoNovo !== topicoAntigo || habilitadoNovo !== habilitadoAntigo) {
      this.emitMqttChanged({
        equipamentoId: equipamento.id?.trim?.() ?? equipamento.id,
        topicoAntigo,
        topicoNovo,
        habilitado: habilitadoNovo,
      });
    }

    return {
      id: equipamento.id,
      nome: equipamento.nome,
      topico_mqtt: equipamento.topico_mqtt,
      mqtt_habilitado: equipamento.mqtt_habilitado,
      updatedAt: equipamento.updated_at,
    };
  }

  async updateFoto(id: string, filename: string) {
    const equipamento = await this.prisma.equipamentos.findFirst({
      where: { id: id.trim(), deleted_at: null },
    });

    if (!equipamento) {
      throw new NotFoundException('Equipamento nao encontrado');
    }

    // Deletar arquivo antigo se existir
    if (equipamento.foto_url) {
      try {
        const oldFilePath = caminho.join(process.cwd(), equipamento.foto_url);
        await arquivos.unlink(oldFilePath).catch(() => { /* ignora se nao existir */ });
      } catch {
        // nao bloqueia update se limpeza falhar
      }
    }

    const fotoUrl = `/uploads/equipamentos/${filename}`;

    await this.prisma.equipamentos.update({
      where: { id: id.trim() },
      data: { foto_url: fotoUrl },
    });

    return { fotoUrl };
  }

  async removeFoto(id: string) {
    const equipamento = await this.prisma.equipamentos.findFirst({
      where: { id: id.trim(), deleted_at: null },
    });

    if (!equipamento) {
      throw new NotFoundException('Equipamento nao encontrado');
    }

    if (equipamento.foto_url) {
      try {
        const oldFilePath = caminho.join(process.cwd(), equipamento.foto_url);
        await arquivos.unlink(oldFilePath).catch(() => { /* ignora se nao existir */ });
      } catch {
        // ignora
      }
    }

    await this.prisma.equipamentos.update({
      where: { id: id.trim() },
      data: { foto_url: null },
    });

    return { fotoUrl: null };
  }
}

/** Prazo do retorno do comando, em segundos. O teto cabe na janela de 1 h em que os avisos olham o Histórico. */
const PRAZO_RETORNO = { min: 5, max: 1800 };

interface ExtraDoPonto { codigo?: string | null; evento?: string | null; parametro?: number | null }

interface PontosDoCadastro {
  /** Ausente (cliente antigo) = não mexe na medição. */
  pontos_medicao?: string[];
  pontos_comando?: string[];
  pontos_status?: string[];
  /** Prazo do retorno dos comandos, em segundos; ausente = o do tipo. */
  prazo_retorno_s?: number;
}

export interface PontosNativosDoTipo {
  medicao: string[];
  comando: string[];
  status: string[];
  /** Entradas e saídas do painel do pivô: servem à automação e se ligam na Topologia. */
  sinais: string[];
  opcionais: string[];
  alarme: Array<{ codigo: string; nome: string; evento: EventoCadastravel; oleo: boolean; parametro: ParametroDoPonto | null }>;
  prazo_retorno_s: number;
  /** Tipo com lista própria: grupo sem ponto não aparece. */
  premarcar: boolean;
}

/**
 * Pontos padrão do tipo: os do catálogo (NEXON-250) somados aos do schema (tipos_equipamentos).
 * `opcionais` = aparecem no cadastro, mas vêm desmarcados ("padrao": false no schema, ex.: Fluxometro).
 */
function pontosNativos(n: any, codigoTipo: string | null): PontosNativosDoTipo {
  const lista = (arr: any): any[] => (Array.isArray(arr) ? arr : []);
  const rotulo = (p: any) => String(p?.label ?? p?.id ?? '').trim();
  const rotulos = (arr: any): string[] => lista(arr).map(rotulo).filter(Boolean);
  const cat = catalogoDoTipo(codigoTipo);
  const opcionais = [...lista(n?.comando), ...lista(n?.status)].filter((p) => p?.padrao === false).map(rotulo).filter(Boolean);
  const comando = [...new Set([...cat.comando.map((p) => p.rotulo), ...rotulos(n?.comando)])];
  const status = [...new Set([...cat.status.map((p) => p.rotulo), ...rotulos(n?.status)])];
  return {
    medicao: cat.medicao.map((p) => p.rotulo),
    comando,
    status,
    sinais: [...comando, ...status].filter((nome) => ehSinalDoPivo(codigoTipo, nome)),
    opcionais: [...opcionais, ...cat.opcionais],
    alarme: alarmesDoTipo(codigoTipo).map((p) => ({ codigo: p.codigo, nome: p.rotulo, evento: p.evento, oleo: !!p.oleo, parametro: p.parametro ?? null })),
    prazo_retorno_s: cat.prazoRetornoS,
    premarcar: cat.premarcar,
  };
}
