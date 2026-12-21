/**
 * Tradução para a linguagem do operador (NEXON-203). Regra: nenhum texto técnico chega à tela
 * de nenhum perfil — nada de BI/BO, LoRa, lora_no_ack, TON, TON4v2, ids Modbus ou nomes crus do
 * relé. Exceção (NEXON-212): proteção atuada leva o número ANSI no fim, «Sobretensão (59)». O que não tem tradução cai num texto genérico, nunca no bruto.
 */
import type { Ator } from './historico-eventos.types';

/** Pessoa → nome; equipe Aupus vista pelo cliente → "Equipe Aupus" (decisão em NEXON-203). */
export function nomeDoAtor(ator: Ator | null | undefined, viewerAupus: boolean): string | null {
  if (!ator?.nome?.trim()) return null;
  if (ator.aupus && !viewerAupus) return 'Equipe Aupus';
  return ator.nome.trim();
}

/** Palavras que denunciam texto técnico. */
const TECNICO = /\b(TON\w*|BI\d+|BO\d+|LoRa|lora_\w+|Modbus|modbus\w*|ANSI|cmd_id|ack|r\d+\s+(on|off)|perc\s+\d|pivo\s+\w+|@|I2C)\b/i;

/** Remove trechos técnicos (parênteses com códigos, "na TON", "(BI01)") e diz se sobrou algo limpo. */
export function semJargao(texto: string | null | undefined): string | null {
  let t = String(texto ?? '').trim();
  if (!t) return null;
  t = t
    .replace(/\s*\([^)]*\)/g, '') // "(BI01)", "(r1 on @ TON4-3)", "(lora_no_ack)"
    .replace(/\s*—\s*.*$/, '') // cauda explicativa técnica depois do travessão
    .replace(/\s+(na|da|pela|pelo|à|a)\s+TON\w*/gi, '')
    .replace(/\bTON\w*\s*:?\s*/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s:·,-]+$/, '')
    .trim();
  if (!t || TECNICO.test(t)) return null;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// ─────────────────────────────── Pivô ───────────────────────────────

/** Motivo de parada/falha do pivô (texto gravado em `pivo_sequencias.erro` ou na trilha). */
const MOTIVOS_PIVO: Array<[RegExp, string]> = [
  [/parada programada atingida|concluida\b/i, 'Parada programada atingida'],
  [/desligado pelo operador|comando_operador/i, 'Desligado pelo operador'],
  [/j[áa] est[áa] com uma irriga[çc][ãa]o|j[áa] est[áa] girando|pivo_ja_ligado|pivo_pivo_girando/i, 'Já havia uma irrigação em andamento'],
  [/queda de press[ãa]o|queda_pressao/i, 'Queda de pressão'],
  [/press[ãa]o n[ãa]o subiu|sem press[ãa]o|pressostato|pressao_nao_subiu/i, 'A pressão não subiu'],
  [/bomba n[ãa]o confirmou/i, 'A bomba não ligou'],
  [/n[ãa]o confirmou\s+"?girando|n[ãa]o confirmou o sentido|nao_girou/i, 'O pivô não começou a girar'],
  [/condi[çc][ãa]o de partida|condicao_partida/i, 'Sem tensão ou segurança no painel para partir'],
  [/sem permissivo/i, 'O painel não liberou a partida (bomba, tensão ou pressão)'],
  [/sem tens[ãa]o|\btensao\b/i, 'Falta de tensão no pivô'],
  [/seguran[çc]a atuou|\bseguranca\b/i, 'A segurança do pivô atuou'],
  [/reiniciou com o piv[ôo] ligado|reinicio_slave/i, 'Queda de energia no controle com o pivô ligado'],
  [/parou sem comando|lado_caiu/i, 'O pivô parou sem comando'],
  [/rel[ée]s da TON sem controle|falha_reles/i, 'Falha no controle do pivô'],
  [/servidor reiniciado/i, 'O sistema reiniciou durante o comando'],
  [/fora da janela|COMANDO_FORA_JANELA/i, 'Fora do horário permitido'],
  [/hor[áa]rio de ponta|BLOQUEADO_PONTA/i, 'Horário de ponta'],
  [/remoto|BLOQUEADO_REMOTO/i, 'Painel em modo local'],
  [/sem permiss[ãa]o|SEM_PERMISSAO/i, 'Usuário sem permissão'],
  [/encoder|[âa]ngulo/i, 'Sem leitura do ângulo'],
  [/configura[çc][ãa]o do piv[ôo]|pivo cfg|pivo_sem_config|io_incompleto/i, 'Configuração do pivô incompleta'],
  [/lora_no_ack|n[ãa]o respondeu|sem resposta|timeout|sem ack/i, 'O pivô não respondeu ao comando'],
];

export function motivoPivo(texto: string | null | undefined): string {
  const t = String(texto ?? '');
  for (const [re, txt] of MOTIVOS_PIVO) if (re.test(t)) return txt;
  return semJargao(t) ?? 'Motivo não informado';
}

/** O motivo é o fim normal (não é falha)? */
export function motivoPivoNormal(texto: string | null | undefined): boolean {
  return /parada programada atingida|concluida\b/i.test(String(texto ?? ''));
}

/** O comando nem chegou ao pivô (sem resposta)? → "Sem confirmação". */
export function semRespostaPivo(texto: string | null | undefined): boolean {
  return /lora_no_ack|n[ãa]o respondeu|sem resposta|timeout|sem ack/i.test(String(texto ?? ''));
}

/** Passo gravado em `pivo_sequencias.passos[].msg` → linha do tempo. null = passo interno, não mostrar. */
const PASSOS_PIVO: Array<[RegExp, string | null | ((m: RegExpExecArray) => string)]> = [
  [/sem confirma[çc][ãa]o do r[áa]dio, mas .*partindo/i, 'O pivô confirmou depois · partindo'],
  [/sem confirma[çc][ãa]o do r[áa]dio, mas .*parad/i, 'O pivô confirmou depois · parado'],
  [/n[ãa]o respondeu ao desligar/i, 'O pivô não respondeu à parada · bomba desligada'],
  [/percent[íi]metro.*n[ãa]o aplicou/i, 'Velocidade não aplicada: o pivô não respondeu'],
  [/percent[íi]metro\s+(\d+(?:[.,]\d+)?)%.*painel/i, (m) => `Velocidade ajustada no painel: ${m[1].replace('.', ',')}%`],
  [/percent[íi]metro\s+(\d+(?:[.,]\d+)?)%\s+aplicado/i, (m) => `Velocidade de ${m[1].replace('.', ',')}% aplicada`],
  [/percent[íi]metro desligado/i, null],
  [/piv[ôo] n[ãa]o confirmou parada/i, 'O pivô não confirmou a parada'],
  [/giro n[ãa]o confirmado/i, 'O pivô não começou a girar · parada de segurança enviada'],
  [/canh[ãa]o n[ãa]o confirmou/i, 'O canhão não confirmou'],
  [/girar sem [áa]gua/i, 'Movendo a seco: a bomba não liga'],
  [/enviando a configura|configura[çc][ãa]o aplicada|bomba remota configurada|configurando a bomba remota|sem bi de confirma|sem status cadastrado|conferindo a tens|interrompida pelo desligar|desligar enviado [àa]|comando girar \w+ enviado|comando desligar enviado|sa[íi]da mantida/i, null],
  [/plano enviado/i, 'Pivô recebeu o comando'],
  [/comando ligar bomba enviado/i, 'Comando para ligar a bomba enviado'],
  [/aguardando permissivo/i, 'Aguardando liberação do painel'],
  [/permissivo.*confirmado/i, 'Painel liberou a partida'],
  [/aguardando pressuriza|aguardando pressostato/i, 'Aguardando pressão'],
  [/pressuriza[çc][ãa]o conclu|press[ãa]o confirmada/i, 'Pressão OK'],
  [/bombeamento off|bomba desligada|sa[íi]da ligar desligada/i, 'Bomba desligada'],
  [/bombeamento on/i, 'Bomba ligada · aguardando pressão'],
  [/bomba (j[áa] )?ligada/i, 'Bomba ligada'],
  [/girar (direita|esquerda) on.*aguardando o giro|press[ãa]o ok/i, 'Pressão OK · aguardando o giro'],
  [/parte a[ée]rea liberada|libera_aerea/i, 'Torres liberadas · aguardando tensão e segurança'],
  [/tempo morto|fockink/i, 'Aguardando o tempo de partida das torres'],
  [/seguran[çc]a ok/i, 'Segurança OK'],
  [/giro confirmado|piv[ôo] irrigando|piv[ôo] girando/i, 'Pivô girando'],
  [/canh[ãa]o (on|confirmado ligado|ligado)/i, 'Canhão ligado'],
  [/canh[ãa]o (off|confirmado desligado|desligado)/i, 'Canhão desligado'],
  [/v[áa]lvula (aberta|on)/i, 'Válvula aberta'],
  [/v[áa]lvula (fechada|off)/i, 'Válvula fechada'],
  [/j[áa] estava parado/i, 'O pivô já estava parado'],
  [/parada executada|todas as sa[íi]das|piv[ôo] parado|sa[íi]das de giro desligadas/i, 'Pivô parado'],
];

/** O passo mostra que o pivô confirmou depois de ficar sem resposta. */
export function passoConfirmouDepois(msg: string | null | undefined): boolean {
  return /sem confirma[çc][ãa]o do r[áa]dio, mas/i.test(String(msg ?? ''));
}

export function passoPivo(msg: string | null | undefined): string | null {
  const t = String(msg ?? '');
  if (!t.trim()) return null;
  for (const [re, txt] of PASSOS_PIVO) {
    const m = re.exec(t);
    if (!m) continue;
    return typeof txt === 'function' ? txt(m) : txt;
  }
  if (/recusou|n[ãa]o aplicou|n[ãa]o respondeu|lora_no_ack|falha|n[ãa]o confirmou|n[ãa]o ligou|sem press[ãa]o|sem permissivo/i.test(t)) return motivoPivo(t);
  return semJargao(t);
}

/** Ajuste no meio da irrigação (linha de comando do pivô em logs_mqtt). null = linha interna/técnica. */
export function ajustePivo(semantico: string | null | undefined, mensagem: string | null | undefined): string | null {
  const s = `${semantico ?? ''} ${mensagem ?? ''}`;
  if (/canh[ãa]o ligado|canh[ãa]o on/i.test(s)) return 'Canhão ligado';
  if (/canh[ãa]o desligado|canh[ãa]o off/i.test(s)) return 'Canhão desligado';
  const perc = /percent[íi]metro\s+(\d+(?:[.,]\d+)?)\s*%/i.exec(s);
  if (perc) return `Velocidade alterada para ${perc[1].replace('.', ',')}%`;
  const reinicio = /reiniciar com novas op[çc][õo]es\s*·?\s*[^→]*→\s*(.+)$/i.exec(String(mensagem ?? ''));
  if (reinicio) return `Irrigação ajustada: ${semJargao(reinicio[1]) ?? 'nova configuração'}`;
  return null;
}

// ─────────────────────────────── Relé de proteção ───────────────────────────────

export type TipoEventoRele = 'protecao' | 'estado' | 'alarme' | 'interno';

export interface EntradaDicionarioRele {
  texto: string;
  tipo: TipoEventoRele;
  mostrar: boolean;
}

/**
 * Dicionário padrão (fallback). O driver do equipamento (iot_device_modelos.mapeamento.eventos_rele)
 * pode trocar texto, tipo e mostrar/ocultar de cada código — ele vale primeiro.
 */
export const DICIONARIO_RELE_PADRAO: Record<string, EntradaDicionarioRele> = {
  '27': { texto: 'Subtensão', tipo: 'protecao', mostrar: true },
  '59': { texto: 'Sobretensão', tipo: 'protecao', mostrar: true },
  '50': { texto: 'Sobrecorrente instantânea', tipo: 'protecao', mostrar: true },
  '51': { texto: 'Sobrecorrente', tipo: 'protecao', mostrar: true },
  '67': { texto: 'Sobrecorrente direcional', tipo: 'protecao', mostrar: true },
  '32': { texto: 'Potência reversa', tipo: 'protecao', mostrar: true },
  '46': { texto: 'Desequilíbrio de corrente', tipo: 'protecao', mostrar: true },
  '47': { texto: 'Sequência de fase invertida', tipo: 'protecao', mostrar: true },
  '78': { texto: 'Salto vetorial', tipo: 'protecao', mostrar: true },
  '87t': { texto: 'Diferencial do transformador (87T)', tipo: 'protecao', mostrar: true },
  '81': { texto: 'Frequência fora da faixa', tipo: 'protecao', mostrar: true },
  '86': { texto: 'Bloqueio de religamento', tipo: 'interno', mostrar: false },
  '86_painel': { texto: 'Bloqueio acionado no painel', tipo: 'estado', mostrar: true },
  fba: { texto: 'Falha na bobina de abertura', tipo: 'alarme', mostrar: true },
};

export type DicionarioRele = Record<string, Partial<EntradaDicionarioRele>>;

/** Código do relé → entrada do dicionário (driver primeiro, depois o padrão). null = sem tradução. */
export function traduzirCodigoRele(codigo: string, driver?: DicionarioRele | null): EntradaDicionarioRele | null {
  const c = String(codigo ?? '').trim();
  const base = DICIONARIO_RELE_PADRAO[c];
  const doDriver = driver?.[c];
  if (!base && !doDriver?.texto) return null;
  return {
    texto: String(doDriver?.texto ?? base?.texto ?? '').trim(),
    tipo: (doDriver?.tipo ?? base?.tipo ?? 'protecao') as TipoEventoRele,
    mostrar: doDriver?.mostrar ?? base?.mostrar ?? true,
  };
}

/**
 * Rótulo de proteção atuada com o número da tabela ANSI (NEXON-212): «Sobretensão (59)».
 * Só para tipo `protecao` com código numérico; texto do driver que já traz o número fica como está.
 */
export function rotuloProtecao(codigo: string, entrada: EntradaDicionarioRele): string {
  const c = String(codigo ?? '').trim();
  if (entrada.tipo !== 'protecao' || !/^\d+$/.test(c) || new RegExp(`\\b${c}\\b`).test(entrada.texto)) return entrada.texto;
  return `${entrada.texto} (${c})`;
}

export const RELE_SEM_DESCRICAO = 'Evento do relé sem descrição';

/** "fases": ["A","B"] → "fases A e B". */
export function textoFases(fases: string[] | null | undefined): string {
  const f = (fases ?? []).filter((x) => /^[ABCN]$/i.test(x)).map((x) => x.toUpperCase());
  if (!f.length) return '';
  if (f.length === 1) return `fase ${f[0]}`;
  return `fases ${f.slice(0, -1).join(', ')} e ${f[f.length - 1]}`;
}

// ─────────────────────────────── Comandos do disjuntor ───────────────────────────────

export type AcaoDisjuntor = 'fechar' | 'abrir' | 'rearme';

export function acaoDisjuntor(semantico: string | null | undefined): AcaoDisjuntor | null {
  const s = String(semantico ?? '');
  if (/reset|rearm/i.test(s)) return 'rearme';
  if (/abrir|open|desligar/i.test(s)) return 'abrir';
  if (/fechar|close|ligar/i.test(s)) return 'fechar';
  return null;
}

export const TITULO_ACAO_DISJUNTOR: Record<AcaoDisjuntor, string> = {
  fechar: 'Fechar disjuntor',
  abrir: 'Abrir disjuntor',
  rearme: 'Rearme da proteção',
};

// ─────────────────────────────── Duração ───────────────────────────────

/** 3725000 → "1 h 02 min"; 45000 → "45 s". */
export function textoDuracao(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return m ? `${h} h ${String(m).padStart(2, '0')} min` : `${h} h`;
  const d = Math.floor(h / 24);
  const hr = h % 24;
  return hr ? `${d} d ${hr} h` : `${d} d`;
}

/** 1234.5 → "1.234,5" (pt-BR). */
export function numeroBR(v: number, casas = 1): string {
  return v.toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });
}

/**
 * Tira da linha do tempo o que repete outra parte do evento (NEXON-203, revisão de UI):
 * - "por Fulano" quando Fulano já é a origem do evento (menos em "Comando ligar/desligar" do pivô,
 *   que sempre diz quem mandou — NEXON-206);
 * - "Pivô recebeu o comando" quando o passo "O pivô confirmou depois" já disse isso;
 * - passo com o mesmo texto e tom de outro: fica o último (o estado que valeu).
 * Também: confirmação que chegou depois aparece só como "confirmado" (pedido do Lucas, NEXON-203);
 * o atraso continua visível na linha do tempo ("O pivô confirmou depois").
 */
const COMANDO_COM_AUTOR = /^Comando (ligar|desligar)$/;

export function polirLinhaDoTempo<T extends { origem: string; linha_do_tempo: { em: string; texto: string; quem?: string | null; tom?: string | null }[] }>(ev: T): T {
  const confirmouDepois = ev.linha_do_tempo.some((p) => /^O pivô confirmou depois/.test(p.texto));
  const ultimo = new Map<string, number>();
  ev.linha_do_tempo.forEach((p, i) => ultimo.set(`${p.tom ?? ''}|${p.texto}`, i));
  const c = ev as { confirmacao?: string | null };
  if (c.confirmacao === 'confirmado_atrasado') c.confirmacao = 'confirmado';
  ev.linha_do_tempo = ev.linha_do_tempo
    .filter((p, i) => ultimo.get(`${p.tom ?? ''}|${p.texto}`) === i)
    .filter((p) => !(confirmouDepois && p.texto === 'Pivô recebeu o comando'))
    .map((p) => (p.quem && p.quem === ev.origem && !COMANDO_COM_AUTOR.test(p.texto) ? { ...p, quem: undefined } : p));
  return ev;
}

/**
 * Cor da bolinha (NEXON-219) quando o montador não decidiu: parada automática = erro,
 * falta de energia = alerta, selo de erro = erro; o resto cinza.
 */
export function completarMarcador<T extends { categoria: string; marcador: 'erro' | 'ok' | 'alerta' | 'neutro'; etiqueta: { tom: string } | null }>(ev: T): T {
  if (ev.marcador !== 'neutro') return ev;
  if (ev.categoria === 'parada_automatica') ev.marcador = 'erro';
  else if (ev.categoria === 'energia') ev.marcador = 'alerta';
  // Comando recusado/não executado é "demais" (cinza), não trip.
  else if (ev.etiqueta?.tom === 'erro' && ev.categoria !== 'comando') ev.marcador = 'erro';
  return ev;
}
