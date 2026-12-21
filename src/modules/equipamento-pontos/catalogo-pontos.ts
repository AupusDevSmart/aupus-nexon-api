/**
 * NEXON-248 — pontos padrão por tipo de equipamento (fonte única do cadastro, das Notificações e do
 * Histórico). Status = estado, não notifica. Alarme = ocorrência notificável, sempre num dos 4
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

export interface AlarmeCatalogo {
  codigo: string;
  rotulo: string;
  evento: EventoCadastravel;
  /** Só existe em trafo a óleo: fica oculto quando o isolamento é seco. */
  oleo?: boolean;
}

export interface CatalogoTipo {
  /** Somados aos pontos nativos do tipo (tipos_equipamentos.propriedades_schema). */
  comando: string[];
  status: string[];
  /** Aparecem desmarcados mesmo no cadastro novo ("se houver"). */
  opcionais: string[];
  /** O NexON já calcula ou comanda sem ponto próprio: a tela mostra, não grava. */
  automaticos: string[];
  alarmes: AlarmeCatalogo[];
  /** Tipo da spec: o cadastro novo já abre com o SCS e os pontos marcados. */
  premarcar: boolean;
}

const f = (codigo: string, rotulo: string): AlarmeCatalogo => ({ codigo, rotulo, evento: 'falha' });
const a = (codigo: string, rotulo: string): AlarmeCatalogo => ({ codigo, rotulo, evento: 'alerta' });
const e = (codigo: string, rotulo: string): AlarmeCatalogo => ({ codigo, rotulo, evento: 'falta_energia' });

/** Funções ANSI que o relé publica (mesmos códigos de protecao-rele-alarme.service.ts). */
const TRIPS_ANSI: AlarmeCatalogo[] = [
  f('trip_50', 'Sobrecorrente instantânea (50)'),
  f('trip_51', 'Sobrecorrente temporizada (51)'),
  f('trip_50n', 'Sobrecorrente instantânea de neutro (50N)'),
  f('trip_51n', 'Sobrecorrente temporizada de neutro (51N)'),
  f('trip_27', 'Subtensão (27)'),
  f('trip_59', 'Sobretensão (59)'),
  f('trip_32', 'Potência direcional (32)'),
  f('trip_46', 'Desequilíbrio de corrente (46)'),
  f('trip_47', 'Sequência de fase (47)'),
  f('trip_67', 'Sobrecorrente direcional (67)'),
  f('trip_78', 'Oscilação de potência (78)'),
  f('trip_81', 'Frequência (81)'),
  f('trip_86', 'Bloqueio por trip (86)'),
];

const VAZIO = { comando: [], status: [], opcionais: [], automaticos: [] };

const DISJUNTOR: CatalogoTipo = {
  ...VAZIO,
  // Reset nunca fecha o disjuntor (NEXON-217): a trava é a de intertravamento-rele.ts, pelo nome do ponto.
  comando: ['Reset da proteção'],
  alarmes: [
    f('trip', 'Trip'),
    ...TRIPS_ANSI,
    f('falha_rele', 'Falha do relé'),
    a('mola_descarregada', 'Mola descarregada'),
    a('abertura_sem_comando', 'Abertura sem comando'),
    e('falta_tensao_comando', 'Falta de tensão de comando'),
  ],
  premarcar: true,
};

const MEDIDOR: CatalogoTipo = {
  ...VAZIO,
  status: ['Posto tarifário'],
  alarmes: [
    f('ultrapassagem_consumo', 'Ultrapassagem de demanda · consumo'),
    f('ultrapassagem_geracao', 'Ultrapassagem de demanda · geração'),
    a('projecao_consumo', 'Projeção acima da tolerância · consumo'),
    a('projecao_geracao', 'Projeção acima da tolerância · geração'),
    a('fp_indutivo', 'FP indutivo abaixo de 0,92'),
    a('fp_capacitivo', 'FP capacitivo abaixo de 0,92'),
    e('falta_tensao', 'Falta de tensão'),
    e('falta_fase', 'Falta de fase'),
  ],
  premarcar: true,
};

const INVERSOR: CatalogoTipo = {
  ...VAZIO,
  comando: ['Liga/desliga', 'Limite de potência', 'FP/reativo'],
  status: ['Gerando', 'Parado', 'Limitado'],
  alarmes: [
    f('inversor_falha', 'Inversor em falha'),
    f('isolamento_baixo', 'Isolamento baixo'),
    a('temperatura_alta', 'Temperatura alta'),
    a('geracao_baixa', 'Geração abaixo do esperado'),
    e('rede_ausente', 'Rede ausente'),
  ],
  premarcar: true,
};

const PIVO: CatalogoTipo = {
  ...VAZIO,
  // A automação acha as saídas e entradas do pivô pelo NOME do ponto (Bombeamento, Tensao_ok…), que
  // continuam nativas. Estes são calculados a partir delas: como ponto, confundiriam a automação.
  automaticos: ['Ligar', 'Desligar', 'Irrigando', 'Parado', 'Molhado/Seco', 'Sentido'],
  alarmes: [
    f('falha_seguranca', 'Falha de segurança'),
    a('pressao_baixa', 'Pressão baixa'),
    a('desalinhado', 'Desalinhado'),
    a('bloqueio_ponta', 'Bloqueio por horário de ponta'),
    e('falta_energia_painel', 'Falta de energia no painel'),
  ],
  premarcar: true,
};

const TRANSFORMADOR: CatalogoTipo = {
  ...VAZIO,
  status: ['Ventilação forçada ligada'],
  opcionais: ['Ventilação forçada ligada'],
  alarmes: [
    f('trip_temperatura', 'Trip de temperatura'),
    { ...f('trip_oleo', 'Trip de óleo'), oleo: true },
    a('alarme_temperatura', 'Alarme de temperatura'),
    { ...a('alarme_oleo', 'Alarme de óleo'), oleo: true },
    e('falta_tensao_secundario', 'Falta de tensão no secundário'),
  ],
  premarcar: true,
};

/** Tipo sem lista própria: os 4 eventos valem, com o mínimo de Falha e Falta de energia. */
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
  return OUTROS;
}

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

export interface AlarmeEscolhido { nome: string; codigo: string; evento: EventoCadastravel }

/**
 * Confere e completa o que veio do cadastro: nome do catálogo ganha o código dele; o resto é custom.
 * O evento pode ser trocado pela pessoa. Lança texto pronto para a tela.
 */
const MAX_ALARMES = 80;

export function resolverAlarmes(
  itens: Array<{ nome?: unknown; evento?: unknown }>,
  codigoTipo: string | null | undefined,
  isolamento?: Isolamento | null,
): AlarmeEscolhido[] {
  const porNome = new Map(catalogoDoTipo(codigoTipo).alarmes.map((p) => [p.rotulo, p]));
  if (!Array.isArray(itens) || itens.length > MAX_ALARMES) throw new Error(`Informe até ${MAX_ALARMES} pontos de alarme`);
  const out = new Map<string, AlarmeEscolhido>();
  for (const i of itens) {
    const nome = String(i?.nome ?? '').trim();
    if (!nome) continue;
    if (nome.length > 100) throw new Error('O nome do ponto de alarme vai até 100 caracteres');
    const padrao = porNome.get(nome);
    if (padrao?.oleo && isolamento === 'seco') continue;
    const evento = (i.evento ?? padrao?.evento) as EventoCadastravel;
    if (!EVENTOS_CADASTRAVEIS.includes(evento)) throw new Error(`Escolha o evento do ponto "${nome}": Falha, Alerta ou Falta de energia`);
    const codigo = padrao?.codigo ?? codigoCustom(nome);
    if (out.has(codigo)) throw new Error(`Ponto de alarme repetido: "${nome}"`);
    out.set(codigo, { nome, codigo, evento });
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
  falta_energia_painel: /tens.*ok/,
};

/** Alarmes por limite: o valor vem da telemetria e o limite, das regras de alarme do equipamento. */
export const CAMPO_DO_LIMITE: Record<string, string> = {
  temperatura_alta: 'temperature.internal',
  isolamento_baixo: 'protection.insulation_resistance',
};

const POSICAO = /\b(aberto|fechado)\b/;

export function temOrigem(codigo: string, ligadoNaTopologia: boolean, x: FatosEquipamento, evento?: EventoCadastravel): boolean {
  if (ligadoNaTopologia) return true;
  // Falta de energia detectada na unidade vale para todo equipamento dela; a TON sozinha não vê fase.
  if (evento === 'falta_energia' && (x.faltaDaUnidade === 'regra' || (x.faltaDaUnidade === 'nobreak' && codigo !== 'falta_fase'))) return true;
  if (codigo === 'trip' || codigo.startsWith('trip_')) return x.temRele && codigo !== 'trip_temperatura' && codigo !== 'trip_oleo';
  const re = COMPLEMENTO[codigo];
  if (re) return x.statusLigados.some((n) => re.test(n));
  const campo = CAMPO_DO_LIMITE[codigo];
  if (campo) return x.temLeitura && x.camposComLimite.includes(campo);
  switch (codigo) {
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
