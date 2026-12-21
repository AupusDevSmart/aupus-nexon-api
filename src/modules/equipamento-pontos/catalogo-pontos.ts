/**
 * NEXON-248/250 — pontos padrão por tipo de equipamento (fonte única do cadastro, das Notificações e
 * do Histórico). Medição não notifica. Comando e estado notificam como Operação; alarme, num dos 4
 * eventos. Funções puras, testadas em catalogo-pontos.spec.ts.
 *
 * `codigo` é ESTÁVEL: fica gravado em equipamento_pontos.codigo, em logs_mqtt e nas notificações.
 * O rótulo pode mudar; o código não.
 */
export const EVENTOS_ALARME = ['falha', 'alerta', 'sem_comunicacao', 'falta_energia'] as const;
export type EventoAlarme = (typeof EVENTOS_ALARME)[number];

/** Sem comunicação é gerado pelo sistema: ninguém cadastra. */
export const EVENTOS_CADASTRAVEIS = ['falha', 'alerta', 'falta_energia'] as const;
export type EventoCadastravel = (typeof EVENTOS_CADASTRAVEIS)[number];

export const CODIGO_SEM_COMUNICACAO = 'sem_comunicacao';
export const ROTULO_SEM_COMUNICACAO = 'Sem comunicação';

/** Limite que a pessoa ajusta no próprio ponto (equipamento_pontos.parametro). */
export interface ParametroDoPonto {
  padrao: number;
  min: number;
  max: number;
  /** Texto da tela em volta do número: "abaixo de [70] % da energia esperada". */
  antes: string;
  depois: string;
}

export interface AlarmeCatalogo {
  codigo: string;
  rotulo: string;
  evento: EventoCadastravel;
  /** Só existe em trafo a óleo: fica oculto quando o isolamento é seco. */
  oleo?: boolean;
  parametro?: ParametroDoPonto;
}

/** Medição, comando ou estado. O código não é gravado: sai do nome do ponto (codigoDoPonto). */
export interface PontoCatalogo {
  codigo: string;
  rotulo: string;
  /** Outros nomes do mesmo ponto já cadastrados em campo ("Reset", "52.1 Abrir"). */
  re?: RegExp;
}

export interface CatalogoTipo {
  medicao: PontoCatalogo[];
  /** Somados aos pontos nativos do tipo (tipos_equipamentos.propriedades_schema). */
  comando: PontoCatalogo[];
  status: PontoCatalogo[];
  /** Aparecem desmarcados mesmo no cadastro novo ("se houver"). */
  opcionais: string[];
  /**
   * Comandos e estados que o NexON executa ou calcula sem saída nem entrada própria. São gravados com
   * tipo 'operacao', fora do alcance da automação do pivô, que acha as saídas pelo NOME do ponto.
   */
  automaticos: boolean;
  alarmes: AlarmeCatalogo[];
  /** Códigos de antes do NEXON-250: não aparecem no cadastro, mas a notificação gravada continua valendo. */
  legado: AlarmeCatalogo[];
  /** Prazo padrão do retorno do comando, em segundos (NEXON-250). */
  prazoRetornoS: number;
  /** Tipo da spec: grupo sem ponto não aparece e o cadastro novo já abre com tudo marcado. */
  premarcar: boolean;
}

const f = (codigo: string, rotulo: string): AlarmeCatalogo => ({ codigo, rotulo, evento: 'falha' });
const a = (codigo: string, rotulo: string): AlarmeCatalogo => ({ codigo, rotulo, evento: 'alerta' });
const e = (codigo: string, rotulo: string): AlarmeCatalogo => ({ codigo, rotulo, evento: 'falta_energia' });
const p = (codigo: string, rotulo: string, re?: RegExp): PontoCatalogo => ({ codigo, rotulo, ...(re ? { re } : {}) });

const VAZIO = { medicao: [], comando: [], status: [], opcionais: [], automaticos: false, legado: [], prazoRetornoS: 60 };

const DISJUNTOR: CatalogoTipo = {
  ...VAZIO,
  // Medição: a do PM/IED associado na Topologia; o cadastro não escolhe driver.
  // Reset nunca fecha o disjuntor (NEXON-217): a trava é a de intertravamento-rele.ts, pelo nome do ponto.
  comando: [p('cmd_abrir', 'Abrir', /\babrir\b/), p('cmd_fechar', 'Fechar', /\bfechar\b/), p('cmd_reset', 'Reset da proteção', /\b(reset|rearm\w*)\b/)],
  status: [
    p('est_aberto', 'Aberto', /\baberto\b/), p('est_fechado', 'Fechado', /\bfechado\b/), p('est_local', 'Local'), p('est_remoto', 'Remoto'),
    p('est_mola_carregada', 'Mola carregada', /\bmola\b.*carreg/),
  ],
  alarmes: [
    f('trip_50_51', 'Trip por sobrecorrente (50/51)'),
    f('trip_50n_51n', 'Trip por sobrecorrente de neutro (50N/51N)'),
    f('trip_27', 'Trip por subtensão (27)'),
    f('trip_59', 'Trip por sobretensão (59)'),
    f('trip_32', 'Trip por direcional de potência (32)'),
    f('trip_78', 'Trip por salto vetorial (78)'),
    f('trip_86', 'Relé de bloqueio (86)'),
    f('trip_87t', 'Trip por diferencial do transformador (87T)'),
    f('falha_rele', 'Falha do relé'),
    a('disjuntor_aberto', 'Disjuntor aberto'),
    e('falta_energia_concessionaria', 'Falta de energia da concessionária'),
    e('falta_tensao_comando', 'Falta de tensão de comando'),
  ],
  legado: [
    f('trip', 'Trip'),
    f('trip_50', 'Sobrecorrente instantânea (50)'),
    f('trip_51', 'Sobrecorrente temporizada (51)'),
    f('trip_50n', 'Sobrecorrente instantânea de neutro (50N)'),
    f('trip_51n', 'Sobrecorrente temporizada de neutro (51N)'),
    f('trip_46', 'Desequilíbrio de corrente (46)'),
    f('trip_47', 'Sequência de fase (47)'),
    f('trip_67', 'Sobrecorrente direcional (67)'),
    f('trip_81', 'Frequência (81)'),
    a('mola_descarregada', 'Mola descarregada'),
    a('abertura_sem_comando', 'Abertura sem comando'),
  ],
  prazoRetornoS: 30,
  premarcar: true,
};

const MEDIDOR: CatalogoTipo = {
  ...VAZIO,
  // O medidor da concessionária não informa tensão nem corrente, por isso não tem Falta de energia.
  medicao: [
    p('med_energia', 'Energia ativa e reativa'), p('med_potencia', 'Potência ativa, reativa e FP (calculados)'), p('med_demanda', 'Demanda de 15 min'),
  ],
  status: [p('est_posto_tarifario', 'Posto tarifário')],
  alarmes: [
    f('ultrapassagem_consumo', 'Ultrapassagem de demanda · consumo'),
    f('ultrapassagem_geracao', 'Ultrapassagem de demanda · geração'),
    f('fp_indutivo', 'FP indutivo abaixo de 0,92'),
    f('fp_capacitivo', 'FP capacitivo abaixo de 0,92'),
    a('projecao_consumo', 'Projeção acima da tolerância · consumo'),
    a('projecao_geracao', 'Projeção acima da tolerância · geração'),
  ],
  legado: [e('falta_tensao', 'Falta de tensão'), e('falta_fase', 'Falta de fase')],
  premarcar: true,
};

const INVERSOR: CatalogoTipo = {
  ...VAZIO,
  medicao: [p('med_potencia', 'Potência'), p('med_energia', 'Energia'), p('med_ca', 'Tensões e correntes CA'), p('med_cc', 'Tensões e correntes CC')],
  comando: [
    p('cmd_liga_desliga', 'Liga/desliga', /^(ligar|desligar)$/), p('cmd_limite_potencia', 'Limite de potência'), p('cmd_fp_reativo', 'FP/reativo'),
  ],
  status: [p('est_gerando', 'Gerando'), p('est_parado', 'Parado'), p('est_limitado', 'Limitado')],
  alarmes: [
    f('inversor_falha', 'Inversor em falha'),
    f('isolamento_baixo', 'Isolamento baixo'),
    a('temperatura_alta', 'Temperatura alta'),
    {
      ...a('geracao_baixa', 'Geração abaixo do esperado'),
      parametro: { padrao: 70, min: 1, max: 100, antes: 'abaixo de', depois: '% da energia esperada' },
    },
    e('rede_ausente', 'Rede ausente'),
  ],
  prazoRetornoS: 60,
  premarcar: true,
};

const PIVO: CatalogoTipo = {
  ...VAZIO,
  medicao: [
    p('med_tensao', 'Tensão'), p('med_corrente', 'Corrente'), p('med_potencia', 'Potência'), p('med_pressao', 'Pressão'), p('med_angulo', 'Ângulo'), p('med_horimetro', 'Horímetro'),
  ],
  comando: [p('cmd_ligar', 'Ligar'), p('cmd_desligar', 'Desligar')],
  status: [p('est_irrigando', 'Irrigando'), p('est_irrigacao_finalizada', 'Irrigação finalizada'), p('est_parado_operador', 'Parado pelo operador')],
  automaticos: true,
  alarmes: [
    f('falha_seguranca', 'Atuação da segurança · desalinhado'),
    f('pressao_baixa', 'Falta de pressão'),
    f('tensao_baixa', 'Tensão baixa (27)'),
    e('falta_energia_painel', 'Falta de energia no painel'),
  ],
  legado: [a('desalinhado', 'Desalinhado'), a('bloqueio_ponta', 'Bloqueio por horário de ponta')],
  prazoRetornoS: 180,
  premarcar: true,
};

const TRANSFORMADOR: CatalogoTipo = {
  ...VAZIO,
  medicao: [p('med_temperatura', 'Temperatura (°C)')],
  status: [p('est_ventilacao_forcada', 'Ventilação forçada ligada')],
  opcionais: ['Temperatura (°C)'],
  alarmes: [
    f('trip_temperatura', 'Trip de temperatura'),
    { ...f('trip_oleo', 'Trip de óleo'), oleo: true },
    a('alarme_temperatura', 'Alarme de temperatura'),
    { ...a('alarme_oleo', 'Alarme de óleo'), oleo: true },
  ],
  legado: [e('falta_tensao_secundario', 'Falta de tensão no secundário')],
  premarcar: true,
};

/** Os dados vêm do próprio carregador, por OCPP 1.6J (ADR 0006). */
const CARREGADOR: CatalogoTipo = {
  ...VAZIO,
  medicao: [p('med_potencia', 'Potência'), p('med_energia_recarga', 'Energia da recarga (kWh)'), p('med_tensao_corrente', 'Tensão e corrente'), p('med_tempo_recarga', 'Tempo de recarga')],
  comando: [
    p('cmd_iniciar_recarga', 'Iniciar recarga'), p('cmd_parar_recarga', 'Parar recarga'), p('cmd_liberar_bloquear', 'Liberar/bloquear'),
    p('cmd_limitar_potencia', 'Limitar potência'), p('cmd_reiniciar', 'Reiniciar'),
  ],
  status: [
    p('est_disponivel', 'Disponível'), p('est_conectado', 'Veículo conectado'), p('est_carregando', 'Carregando'), p('est_pausada', 'Recarga pausada'),
    p('est_finalizada', 'Recarga finalizada'), p('est_indisponivel', 'Indisponível'),
  ],
  alarmes: [
    f('carregador_falha', 'Carregador em falha'),
    f('falha_aterramento', 'Falha de aterramento/fuga (DR)'),
    f('sobrecorrente', 'Sobrecorrente'),
    f('conector_travado', 'Conector travado'),
    a('temperatura_alta', 'Temperatura alta'),
    {
      ...a('conectado_sem_carregar', 'Veículo conectado sem carregar'),
      parametro: { padrao: 30, min: 5, max: 1440, antes: 'há', depois: 'min' },
    },
    e('falta_energia_carregador', 'Falta de energia no carregador'),
  ],
  premarcar: true,
};

/** Tipo sem lista própria: os eventos valem, com o mínimo de Falha e Falta de energia. */
const OUTROS: CatalogoTipo = {
  ...VAZIO,
  // "em falha": a Soft-Starter já tem um ponto de Status chamado "Falha" e o nome é único no equipamento.
  alarmes: [f('falha', 'Equipamento em falha'), e('falta_energia', 'Falta de energia')],
  premarcar: false,
};

export function catalogoDoTipo(codigoTipo: string | null | undefined): CatalogoTipo {
  const c = (codigoTipo ?? '').trim().toUpperCase();
  if (c.startsWith('DISJUNTOR')) return DISJUNTOR;
  if (c === 'EQTL001') return MEDIDOR;
  if (c.startsWith('INVERSOR')) return INVERSOR;
  if (c.startsWith('PIVO')) return PIVO;
  if (c.startsWith('TRANSFORMADOR')) return TRANSFORMADOR;
  if (c === 'CARREGADOR_ELETRICO') return CARREGADOR;
  return OUTROS;
}

export type GrupoOperacao = 'medicao' | 'comando' | 'status';
const PREFIXO: Record<GrupoOperacao, string> = { medicao: 'med', comando: 'cmd', status: 'est' };

/** Código estável de uma medição, comando ou estado a partir do nome gravado. */
export function codigoDoPonto(codigoTipo: string | null | undefined, grupo: GrupoOperacao, nome: string): string {
  const n = normalizar(nome);
  const lista = catalogoDoTipo(codigoTipo)[grupo];
  const padrao = lista.find((x) => normalizar(x.rotulo) === n) ?? lista.find((x) => x.re?.test(n));
  return padrao?.codigo ?? `${PREFIXO[grupo]}_${codigoCustom(nome).replace(/^custom_/, '')}`.slice(0, 60);
}

/** Sinais do painel do pivô: servem à automação e se ligam na Topologia; não são aviso de operação. */
const SINAL_DO_PIVO = /bombeamento|valvula|girar_|girando_|percentimetro|canhao|_ok$|^seguranca$|^remoto$|fluxometro|^desligado$|^erro$|ligado$/;
export const ehSinalDoPivo = (codigoTipo: string | null | undefined, nome: string) => catalogoDoTipo(codigoTipo) === PIVO && SINAL_DO_PIVO.test(normalizar(nome));

/** Código antigo → o que cobre o mesmo fato hoje. Só vale depois que o equipamento tem os alarmes cadastrados. */
export const SUCESSOR: Record<string, string[]> = {
  trip: ['trip_50_51', 'trip_50n_51n', 'trip_27', 'trip_59', 'trip_32', 'trip_78', 'trip_86', 'trip_87t'],
  trip_50: ['trip_50_51'],
  trip_51: ['trip_50_51'],
  trip_50n: ['trip_50n_51n'],
  trip_51n: ['trip_50n_51n'],
  trip_46: ['disjuntor_aberto'],
  trip_47: ['disjuntor_aberto'],
  trip_67: ['disjuntor_aberto'],
  trip_81: ['disjuntor_aberto'],
  abertura_sem_comando: ['disjuntor_aberto'],
  desalinhado: ['falha_seguranca'],
};

export type Isolamento = 'seco' | 'oleo';
export const isolamentoValido = (v: unknown): Isolamento | null => (v === 'seco' || v === 'oleo' ? v : null);
export const ehTransformador = (codigoTipo: string | null | undefined) => catalogoDoTipo(codigoTipo) === TRANSFORMADOR;

/** Alarmes padrão do tipo, sem os de óleo quando o trafo é seco. */
export function alarmesDoTipo(codigoTipo: string | null | undefined, isolamento?: Isolamento | null): AlarmeCatalogo[] {
  return catalogoDoTipo(codigoTipo).alarmes.filter((p) => !(p.oleo && isolamento === 'seco'));
}

/** "Porta aberta!" → custom_porta_aberta. */
export function codigoCustom(nome: string): string {
  const slug = nome.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `custom_${slug || 'ponto'}`.slice(0, 60);
}

export interface AlarmeEscolhido { nome: string; codigo: string; evento: EventoCadastravel; parametro: number | null }

function conferirParametro(nome: string, v: unknown, def: ParametroDoPonto | undefined): number | null {
  if (!def) return null;
  if (v === undefined || v === null || v === '') return def.padrao;
  const n = Number(v);
  if (!Number.isFinite(n) || n < def.min || n > def.max) throw new Error(`"${nome}": informe um valor de ${def.min} a ${def.max}`);
  return n;
}

/**
 * Confere e completa o que veio do cadastro: nome do catálogo ganha o código dele; o resto é custom.
 * O evento pode ser trocado pela pessoa. Lança texto pronto para a tela.
 */
const MAX_ALARMES = 80;

export function resolverAlarmes(
  itens: Array<{ nome?: unknown; evento?: unknown; parametro?: unknown }>,
  codigoTipo: string | null | undefined,
  isolamento?: Isolamento | null,
  /** Já gravados no equipamento, por nome: o código não muda ao salvar de novo, mesmo que o rótulo do catálogo mude. */
  gravados: Map<string, { codigo: string; parametro: number | null }> = new Map(),
): AlarmeEscolhido[] {
  const { alarmes, legado } = catalogoDoTipo(codigoTipo);
  const todos = [...legado, ...alarmes];
  const porNome = new Map(todos.map((x) => [x.rotulo, x]));
  const porCodigo = new Map(todos.map((x) => [x.codigo, x]));
  if (!Array.isArray(itens) || itens.length > MAX_ALARMES) throw new Error(`Informe até ${MAX_ALARMES} pontos de alarme`);
  const out = new Map<string, AlarmeEscolhido>();
  for (const i of itens) {
    const nome = String(i?.nome ?? '').trim();
    if (!nome) continue;
    if (nome.length > 100) throw new Error('O nome do ponto de alarme vai até 100 caracteres');
    const antes = gravados.get(nome);
    const padrao = porNome.get(nome) ?? porCodigo.get(antes?.codigo ?? '');
    if (padrao?.oleo && isolamento === 'seco') continue;
    const evento = (i.evento ?? padrao?.evento) as EventoCadastravel;
    if (!EVENTOS_CADASTRAVEIS.includes(evento)) throw new Error(`Escolha o evento do ponto "${nome}": Falha, Alerta ou Falta de energia`);
    const codigo = padrao?.codigo ?? (antes?.codigo.startsWith('custom_') ? antes.codigo : codigoCustom(nome));
    if (out.has(codigo)) throw new Error(`Ponto de alarme repetido: "${nome}"`);
    out.set(codigo, { nome, codigo, evento, parametro: conferirParametro(nome, i.parametro ?? antes?.parametro, padrao?.parametro) });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Origem: de onde o ponto tira o valor
// ---------------------------------------------------------------------------

/** O que se sabe do equipamento para dizer se um ponto de alarme tem origem. */
export interface FatosEquipamento {
  /** Nomes (normalizados) dos pontos de Status ligados a uma entrada na Topologia. */
  statusLigados: string[];
  temRele: boolean;
  /** Leitura do próprio equipamento, ou do aparelho ligado a ele, nos últimos 7 dias. */
  temLeitura: boolean;
  demandaConsumo: boolean;
  demandaGeracao: boolean;
  bloqueioPonta: boolean;
  /** A unidade detecta falta de energia: por regra (vê também a fase) ou por TON com nobreak. */
  faltaDaUnidade: 'regra' | 'nobreak' | null;
  /** Campos JSON com limite ativo em regras_logs_mqtt. */
  camposComLimite: string[];
  /** A usina tem fonte de irradiância e kWp: dá para calcular a energia esperada. */
  geracaoEsperada: boolean;
  /** Carregador vinculado ao OCPP. */
  temOcpp: boolean;
}

export const normalizar = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/**
 * Alarme que é o contrário de um Status já ligado: a entrada física só aceita um ponto, então
 * "Mola descarregada" é lida como "Mola carregada" = 0, sem ligar nada a mais.
 */
export const COMPLEMENTO: Record<string, RegExp> = {
  mola_descarregada: /\bmola\b.*carreg/,
  falha_seguranca: /segur/,
  pressao_baixa: /press.*ok/,
  tensao_baixa: /tens.*ok/,
};

/** Alarmes por limite: o valor vem da telemetria e o limite, das regras de alarme do equipamento. */
export const CAMPO_DO_LIMITE: Record<string, string> = {
  temperatura_alta: 'temperature.internal',
  isolamento_baixo: 'protection.insulation_resistance',
};

/** Pontos que o próprio carregador informa por OCPP. */
const DO_CARREGADOR = ['carregador_falha', 'falha_aterramento', 'sobrecorrente', 'conector_travado', 'temperatura_alta', 'conectado_sem_carregar', 'falta_energia_carregador'];

const POSICAO = /\b(aberto|fechado)\b/;

export function temOrigem(codigo: string, ligadoNaTopologia: boolean, x: FatosEquipamento, evento?: EventoCadastravel): boolean {
  if (ligadoNaTopologia) return true;
  // Falta de energia detectada na unidade vale para todo equipamento dela; a TON sozinha não vê fase.
  if (evento === 'falta_energia' && (x.faltaDaUnidade === 'regra' || (x.faltaDaUnidade === 'nobreak' && codigo !== 'falta_fase'))) return true;
  if (codigo === 'trip' || codigo.startsWith('trip_')) return x.temRele && codigo !== 'trip_temperatura' && codigo !== 'trip_oleo';
  const re = COMPLEMENTO[codigo];
  if (re) return x.statusLigados.some((n) => re.test(n));
  if (x.temOcpp && DO_CARREGADOR.includes(codigo)) return true;
  const campo = CAMPO_DO_LIMITE[codigo];
  if (campo) return x.temLeitura && x.camposComLimite.includes(campo);
  switch (codigo) {
    case 'disjuntor_aberto':
    case 'abertura_sem_comando':
      return x.temRele || x.statusLigados.some((n) => POSICAO.test(n));
    case 'ultrapassagem_consumo':
    case 'projecao_consumo':
      return x.temLeitura && x.demandaConsumo;
    case 'ultrapassagem_geracao':
    case 'projecao_geracao':
      return x.temLeitura && x.demandaGeracao;
    case 'fp_indutivo':
    case 'fp_capacitivo':
    case 'inversor_falha':
      return x.temLeitura;
    case 'geracao_baixa':
      return x.temLeitura && x.geracaoEsperada;
    case 'bloqueio_ponta':
      return x.bloqueioPonta;
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Abertura sem comando
// ---------------------------------------------------------------------------

export const JANELA_COMANDO_MS = 30_000;

/**
 * O disjuntor abriu sozinho? Não, se houve comando de abrir do NexON até 30 s antes nem se há trip
 * ligado que explique. A janela tem folga dos dois lados: começa 30 s antes da última leitura ainda
 * fechada (a abertura pode ter sido logo depois dela) e vai até 30 s depois da abertura, porque a
 * linha do comando só é gravada quando o equipamento responde. Quem chama espera esses 30 s.
 */
export function aberturaSemComando(d: { ultimoFechadoEm: number; abertoEm: number; comandosAbrir: number[]; tripAtuado: boolean }): boolean {
  if (d.tripAtuado) return false;
  const de = Math.min(d.ultimoFechadoEm, d.abertoEm) - JANELA_COMANDO_MS;
  return !d.comandosAbrir.some((t) => t >= de && t <= d.abertoEm + JANELA_COMANDO_MS);
}
