import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as mqtt from 'mqtt';
import { PrismaService } from '@/core';

/**
 * Usuário e senha MQTT próprios de cada TON (NEXON-208).
 *
 * - Gerados na primeira compilação do firmware da TON (OTA ou USB) e reaproveitados depois.
 * - A senha fica cifrada (AES-256-GCM, chave `MQTT_CRED_SECRET`) para entrar no `config.h` a
 *   cada compilação; o broker recebe só o hash `$7$` (PBKDF2-SHA512, formato do mosquitto_passwd).
 * - O broker (aupus-nexon) busca usuários + tópicos a cada minuto em
 *   `GET /mqtt/broker/credenciais` (deploy/mosquitto/sync.py) e monta passwd e ACL:
 *   a TON só lê e escreve em `<tópico base>/#`.
 * - A senha nunca vai para log, auditoria ou resposta da API; só para o firmware compilado.
 */

/** Tópico base aceito na ACL: níveis sem curinga, sem `$`, sem espaço (mesma regra do sync.py). */
export const TOPICO_BASE_RE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+){0,9}$/;
const USUARIO_RE = /^ton-[0-9a-z]{6,40}$/;
const DEF_USER_RE = /^#define[ \t]+MQTT_USER[ \t]+""[ \t]*$/m;
const DEF_PASS_RE = /^#define[ \t]+MQTT_PASS[ \t]+""[ \t]*$/m;
const DEF_BASE_RE = /^#define[ \t]+MQTT_TOPIC_BASE[ \t]+"([^"\\\n]*)"[ \t]*$/m;
const ITERACOES = 101; // o mesmo do mosquitto_passwd 2.0

export type StatusCredencial =
  | 'ok' // usuário/senha gravados no firmware
  | 'sem_equipamento' // compilação sem TON (USB sem equipamento_id)
  | 'desligado' // MQTT_CRED_SECRET ausente: firmware segue anônimo
  | 'sem_config' // projeto sem os #define do gerador (firmware antigo/outro)
  | 'topico_divergente' // MQTT_TOPIC_BASE do firmware ≠ tópico do equipamento
  | 'topico_invalido' // tópico com caractere que a ACL não aceita
  | 'topico_sobreposto' // tópico dentro do de outra TON (ou ao contrário): a ACL daria acesso a ela
  | 'revogado' // credencial revogada à mão: não volta sozinha
  | 'chave_trocada' // senha guardada não decifra (MQTT_CRED_SECRET trocado): não regera sozinha
  | 'erro'; // falha ao gravar a credencial (ex.: SQL não aplicado): segue anônimo

export interface ResultadoCredencial {
  status: StatusCredencial;
  usuario?: string;
  topicoBase?: string;
  /**
   * Quando a credencial mudou nesta compilação: 'criada', 'topico_alterado' ou
   * 'senha_pendente' (troca de senha pedida: o firmware sai com o usuário/senha novos).
   */
  mudanca?: 'criada' | 'topico_alterado' | 'senha_pendente';
  /** O firmware leva a credencial pendente (troca de senha em andamento). */
  pendente?: boolean;
  topicoAnterior?: string | null;
  /** Só para o OTA conferir no broker antes de publicar. Nunca devolver ao cliente. */
  senha?: string;
}

interface LinhaCredencial {
  usuario: string;
  senha_cifrada: string;
  topico_base: string;
  topico_anterior: string | null;
  revogada: boolean;
  geracao: number;
  troca_pedida: boolean;
  pendente_usuario: string | null;
  pendente_senha_cifrada: string | null;
}

interface LinhaBroker {
  id: string;
  desde: Date | null;
  usuario: string;
  senha_hash: string;
  topico_base: string;
  topico_anterior: string | null;
  pendente_usuario: string | null;
  pendente_hash: string | null;
}

class CredencialIndisponivel extends Error {
  constructor(readonly status: 'revogado' | 'chave_trocada', msg: string) {
    super(msg);
  }
}

export interface TopicoOcupado {
  equipamentoId: string;
  topico: string;
  /** TON (ou credencial de TON): ocupa o tópico como dona, de qualquer planta. */
  ton: boolean;
  planta: string | null;
  /** Veio de mqtt_credenciais (tópico de ACL de outra TON): nunca é exceção. */
  credencial?: boolean;
  /**
   * Desde quando ocupa: última alteração do equipamento ou da credencial (troca de tópico conta).
   * Na dúvida, quem mudou por último perde: mantém no ar a TON que já estava.
   */
  desde?: Date | null;
}

/**
 * A ACL dá `<t>/#` à TON `dono`. Devolve o tópico de outro equipamento que ela alcançaria (ou que
 * alcançaria o dela), ou null. Não conta: equipamento da mesma planta que não é TON (medidor, pivô e
 * bomba da própria TON moram em `<base>/...` ou dividem o tópico) e `<t>/satellite/...` (satélites
 * LoRa que o próprio gateway republica). `TESTE/<t>` é comparado também sem o prefixo.
 */
export function conflitoDeTopico(
  t: string,
  dono: { id: string; planta: string | null; desde?: Date | null },
  ocupados: TopicoOcupado[],
): string | null {
  const formas = t.startsWith('TESTE/') ? [t, t.slice(6)] : [t];
  for (const o of ocupados) {
    if (o.equipamentoId === dono.id) continue;
    const mesmaPlanta = o.planta === dono.planta;
    if (!o.ton && mesmaPlanta) continue;
    // Quem chegou depois não tira o tópico de quem já estava (a TON cairia em campo): o cadastro
    // já recusa tópico sobreposto de outra planta, isto só cobre dado antigo e corrida.
    if (dono.desde && o.desde && o.desde > dono.desde) continue;
    const satelite = !o.credencial && mesmaPlanta;
    for (const x of formas) {
      if (o.topico === x || x.startsWith(`${o.topico}/`)) return o.topico;
      if (o.topico.startsWith(`${x}/`) && !(satelite && o.topico.startsWith(`${x}/satellite/`))) return o.topico;
    }
  }
  return null;
}

/** Geração 1: `ton-<id>`; troca de senha n: `ton-<id>g<n>` (usuário novo convive com o atual no broker). */
export function usuarioMqttDaTon(equipamentoId: string, geracao = 1): string {
  const u = `ton-${equipamentoId.trim().toLowerCase()}`;
  return geracao > 1 ? `${u}g${geracao}` : u;
}

/** Hash no formato do mosquitto_passwd 2.0: `$7$<iter>$<salt b64>$<pbkdf2-sha512 b64>`. */
export function hashMosquitto(senha: string, salt: Buffer = randomBytes(12), iteracoes = ITERACOES): string {
  const dk = pbkdf2Sync(senha, salt, iteracoes, 64, 'sha512');
  return `$7$${iteracoes}$${salt.toString('base64')}$${dk.toString('base64')}`;
}

/** Acha o config.h do gerador (os três #define) e devolve o caminho e o tópico base compilado. */
export function localizarConfigMqtt(files: Record<string, string>): { arquivo: string; base: string } | null {
  for (const [arquivo, conteudo] of Object.entries(files ?? {})) {
    if (typeof conteudo !== 'string') continue;
    if (!DEF_USER_RE.test(conteudo) || !DEF_PASS_RE.test(conteudo)) continue;
    const m = DEF_BASE_RE.exec(conteudo);
    if (m) return { arquivo, base: m[1] };
  }
  return null;
}

@Injectable()
export class MqttCredenciaisService {
  private readonly logger = new Logger(MqttCredenciaisService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /** Sem `MQTT_CRED_SECRET` (≥ 32 caracteres) o recurso fica desligado e o firmware segue anônimo. */
  habilitado(): boolean {
    return (this.config.get<string>('MQTT_CRED_SECRET') ?? '').length >= 32;
  }

  private chave(): Buffer {
    return createHash('sha256').update(this.config.get<string>('MQTT_CRED_SECRET') ?? '').digest();
  }

  private cifrar(texto: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.chave(), iv);
    const ct = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
    return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${ct.toString('base64url')}`;
  }

  /** '' se não decifra (chave trocada). */
  private decifrar(cifrado: string | null | undefined): string {
    const [ver, iv, tag, ct] = (cifrado ?? '').split('.');
    if (ver !== 'v1' || !iv || !tag || ct === undefined) return '';
    try {
      const d = createDecipheriv('aes-256-gcm', this.chave(), Buffer.from(iv, 'base64url'));
      d.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
    } catch {
      return '';
    }
  }

  /**
   * Grava usuário/senha da TON no `config.h` do projeto. Devolve os arquivos (cópia) e o que
   * aconteceu. Qualquer caso fora do padrão devolve os arquivos intactos (firmware anônimo,
   * como hoje): nunca impede a compilação.
   */
  async injetar(
    equipamentoId: string | null | undefined,
    files: Record<string, string>,
  ): Promise<{ files: Record<string, string>; credencial: ResultadoCredencial }> {
    const id = equipamentoId?.trim();
    if (!id) return { files, credencial: { status: 'sem_equipamento' } };
    if (!this.habilitado()) return { files, credencial: { status: 'desligado' } };

    const cfg = localizarConfigMqtt(files);
    if (!cfg) return { files, credencial: { status: 'sem_config' } };

    const eq = await this.prisma.equipamentos.findUnique({ where: { id }, select: { topico_mqtt: true } });
    const topico = eq?.topico_mqtt?.trim().replace(/\/+$/, '') ?? '';
    if (!topico || (cfg.base !== topico && cfg.base !== `TESTE/${topico}`)) {
      this.logger.warn(`[mqtt-cred] ${id}: firmware com base "${cfg.base}" ≠ tópico "${topico}"; segue anônimo`);
      return { files, credencial: { status: 'topico_divergente', topicoBase: cfg.base } };
    }
    if (!TOPICO_BASE_RE.test(cfg.base)) {
      return { files, credencial: { status: 'topico_invalido', topicoBase: cfg.base } };
    }

    let cred: Awaited<ReturnType<MqttCredenciaisService['garantir']>>;
    try {
      const { ocupados, plantaDe, creds } = await this.mapaDeTopicos();
      const desde = creds.find((c) => c.id === id)?.desde ?? null;
      const outra = conflitoDeTopico(cfg.base, { id, planta: plantaDe.get(id) ?? null, desde }, ocupados);
      if (outra) {
        this.logger.warn(`[mqtt-cred] ${id}: tópico "${cfg.base}" sobrepõe "${outra}" de outro equipamento; segue anônimo`);
        return { files, credencial: { status: 'topico_sobreposto', topicoBase: cfg.base } };
      }
      cred = await this.garantir(id, cfg.base);
    } catch (e) {
      const status = e instanceof CredencialIndisponivel ? e.status : 'erro';
      this.logger.error(`[mqtt-cred] ${id}: sem credencial (${status}), firmware segue anônimo: ${(e as Error).message}`);
      return { files, credencial: { status, topicoBase: cfg.base } };
    }
    const conteudo = files[cfg.arquivo]
      .replace(DEF_USER_RE, `#define MQTT_USER           "${cred.usuario}"`)
      .replace(DEF_PASS_RE, `#define MQTT_PASS           "${cred.senha}"`);
    return { files: { ...files, [cfg.arquivo]: conteudo }, credencial: { status: 'ok', topicoBase: cfg.base, ...cred } };
  }

  /**
   * Tudo que ocupa tópico hoje: equipamentos com tópico (com a planta) e as credenciais ativas das
   * TONs (tópico atual e o anterior ainda válido). Base da checagem de sobreposição.
   */
  private async mapaDeTopicos(): Promise<{ ocupados: TopicoOcupado[]; plantaDe: Map<string, string | null>; creds: LinhaBroker[] }> {
    const eqs = await this.prisma.$queryRaw<Array<{ id: string; topico: string; ton: boolean; planta: string | null; desde: Date | null }>>`
      SELECT TRIM(e.id) AS id, TRIM(e.topico_mqtt) AS topico, (e.tipo_equipamento ILIKE 'TON%') AS ton, TRIM(pl.id) AS planta,
             e.updated_at AS desde
      FROM equipamentos e
      LEFT JOIN equipamentos pai ON pai.id = e.equipamento_pai_id
      LEFT JOIN unidades un ON un.id = COALESCE(e.unidade_id, pai.unidade_id)
      LEFT JOIN plantas pl ON pl.id = un.planta_id
      WHERE e.deleted_at IS NULL AND COALESCE(TRIM(e.topico_mqtt), '') <> ''`;
    const creds = await this.prisma.$queryRaw<LinhaBroker[]>`
      SELECT TRIM(c.equipamento_id) AS id, c.usuario, c.senha_hash, c.topico_base, c.atualizado_em AS desde,
             c.pendente_usuario, c.pendente_hash,
             CASE WHEN c.atualizado_em > now() - interval '7 days' THEN c.topico_anterior END AS topico_anterior
      FROM mqtt_credenciais c
      JOIN equipamentos e ON e.id = c.equipamento_id
      WHERE c.revogado_em IS NULL AND e.deleted_at IS NULL
      ORDER BY c.usuario`;
    const plantaDe = new Map(eqs.map((e) => [e.id, e.planta] as const));
    const ocupados: TopicoOcupado[] = eqs.map((e) => ({
      equipamentoId: e.id, topico: e.topico.replace(/\/+$/, ''), ton: !!e.ton, planta: e.planta, desde: e.desde,
    }));
    for (const c of creds) {
      for (const t of [c.topico_base, c.topico_anterior]) {
        if (t) ocupados.push({ equipamentoId: c.id, topico: t, ton: true, planta: plantaDe.get(c.id) ?? null, credencial: true, desde: c.desde });
      }
    }
    return { ocupados, plantaDe, creds };
  }

  /**
   * Cria ou reaproveita a credencial da TON e acompanha a troca de tópico base. Nunca regera
   * sozinha (senha nova derrubaria a TON em campo antes de ela receber o firmware novo):
   * - não decifra (MQTT_CRED_SECRET trocado) → erro `chave_trocada`;
   * - revogada → `revogado`, não reativa.
   * Duas compilações ao mesmo tempo: INSERT ... DO NOTHING e as duas usam o que ficou no banco.
   */
  private async garantir(
    equipamentoId: string,
    base: string,
  ): Promise<Pick<ResultadoCredencial, 'mudanca' | 'topicoAnterior' | 'pendente'> & { usuario: string; senha: string }> {
    const usuario = usuarioMqttDaTon(equipamentoId);
    const ler = async () => (await this.prisma.$queryRaw<LinhaCredencial[]>`
      SELECT usuario, senha_cifrada, topico_base, topico_anterior, revogado_em IS NOT NULL AS revogada,
             geracao, troca_pedida_em IS NOT NULL AS troca_pedida, pendente_usuario, pendente_senha_cifrada
      FROM mqtt_credenciais WHERE equipamento_id = ${equipamentoId}::bpchar`)[0];
    const atual = await ler();

    if (atual) {
      if (atual.revogada) throw new CredencialIndisponivel('revogado', 'credencial revogada');
      const senhaAtual = this.decifrar(atual.senha_cifrada);
      if (!senhaAtual) throw new CredencialIndisponivel('chave_trocada', 'senha guardada não decifra com o MQTT_CRED_SECRET atual');
      // Troca de senha (NEXON-222): o firmware sai com a credencial pendente; a atual segue valendo
      // no broker até a TON voltar rodando o firmware novo (confirmarFirmware).
      const troca = await this.credencialPendente(equipamentoId, atual);
      const acesso = troca ?? { usuario: atual.usuario, senha: senhaAtual };
      if (atual.topico_base === base) return { ...acesso, ...(troca?.criada ? { mudanca: 'senha_pendente' as const } : {}) };
      // Tópico mudou: a ACL mantém o anterior por 7 dias (a TON roda o firmware velho até o OTA terminar).
      await this.prisma.$executeRaw`
        UPDATE mqtt_credenciais SET topico_anterior = topico_base, topico_base = ${base}, atualizado_em = now()
        WHERE equipamento_id = ${equipamentoId}::bpchar AND topico_base <> ${base}`;
      return { ...acesso, mudanca: 'topico_alterado', topicoAnterior: atual.topico_base };
    }

    // 18 bytes → 24 caracteres base64url (A-Z a-z 0-9 - _): cabe no #define sem escape.
    const senha = randomBytes(18).toString('base64url');
    await this.prisma.$executeRaw`
      INSERT INTO mqtt_credenciais (equipamento_id, usuario, senha_cifrada, senha_hash, topico_base)
      VALUES (${equipamentoId}::bpchar, ${usuario}, ${this.cifrar(senha)}, ${hashMosquitto(senha)}, ${base})
      ON CONFLICT (equipamento_id) DO NOTHING`;
    const final = await ler();
    const senhaFinal = final && !final.revogada ? this.decifrar(final.senha_cifrada) : '';
    if (!senhaFinal) throw new Error(`credencial MQTT de ${equipamentoId} não gravou`);
    if (senhaFinal !== senha) return { usuario, senha: senhaFinal }; // outra compilação gravou primeiro
    return { usuario, senha, mudanca: 'criada', topicoAnterior: null };
  }

  /**
   * Credencial pendente da troca de senha: reaproveita a que já existe (OTA anterior que não
   * confirmou) ou, com a troca pedida, gera usuário (`ton-<id>g<n+1>`) e senha novos. Sem troca
   * pedida nem pendente: null (firmware sai com a atual).
   */
  private async credencialPendente(
    equipamentoId: string,
    atual: LinhaCredencial,
  ): Promise<{ usuario: string; senha: string; pendente: true; criada?: boolean } | null> {
    if (atual.pendente_usuario) {
      const senha = this.decifrar(atual.pendente_senha_cifrada);
      if (!senha) throw new CredencialIndisponivel('chave_trocada', 'senha pendente não decifra com o MQTT_CRED_SECRET atual');
      return { usuario: atual.pendente_usuario, senha, pendente: true };
    }
    if (!atual.troca_pedida) return null;
    const usuario = usuarioMqttDaTon(equipamentoId, (atual.geracao ?? 1) + 1);
    const senha = randomBytes(18).toString('base64url');
    const n = await this.prisma.$executeRaw`
      UPDATE mqtt_credenciais SET pendente_usuario = ${usuario}, pendente_senha_cifrada = ${this.cifrar(senha)},
        pendente_hash = ${hashMosquitto(senha)}, pendente_desde = now(), atualizado_em = now()
      WHERE equipamento_id = ${equipamentoId}::bpchar AND pendente_usuario IS NULL AND troca_pedida_em IS NOT NULL`;
    if (n === 1) return { usuario, senha, pendente: true, criada: true };
    // Outra compilação gravou a pendente primeiro: usa a dela.
    const r = (await this.prisma.$queryRaw<Array<{ u: string | null; s: string | null }>>`
      SELECT pendente_usuario AS u, pendente_senha_cifrada AS s FROM mqtt_credenciais WHERE equipamento_id = ${equipamentoId}::bpchar`)[0];
    const s = this.decifrar(r?.s);
    if (!r?.u || !s) throw new Error(`credencial pendente de ${equipamentoId} não gravou`);
    return { usuario: r.u, senha: s, pendente: true };
  }

  /**
   * Pede a troca de senha das TONs informadas. Nada muda no broker agora: a próxima compilação de
   * cada TON gera a credencial pendente. Devolve as TONs marcadas (sem credencial ou revogada: fora).
   */
  async pedirTrocaDeSenha(equipamentoIds: string[]): Promise<Array<{ equipamentoId: string; usuario: string }>> {
    const ids = equipamentoIds.map((i) => i.trim()).filter(Boolean);
    if (!ids.length) return [];
    const linhas = await this.prisma.$queryRaw<Array<{ id: string; usuario: string }>>`
      UPDATE mqtt_credenciais SET troca_pedida_em = COALESCE(troca_pedida_em, now()), atualizado_em = now()
      WHERE revogado_em IS NULL AND TRIM(equipamento_id) = ANY(${ids}::text[])
      RETURNING TRIM(equipamento_id) AS id, usuario`;
    return linhas.map((l) => ({ equipamentoId: l.id, usuario: l.usuario }));
  }

  /**
   * A TON voltou rodando o firmware gravado (OTA ou USB confirmado). Se esse firmware foi compilado
   * com a credencial pendente (compilação depois de `pendente_desde`), ela vira a atual e a antiga
   * sai do broker na próxima sincronização. Devolve a troca feita, ou null.
   */
  async confirmarFirmware(
    equipamentoId: string,
    compiladoEm: Date,
  ): Promise<{ usuario: string; usuarioAnterior: string } | null> {
    const r = await this.prisma.$queryRaw<Array<{ usuario: string; anterior: string }>>`
      UPDATE mqtt_credenciais c SET
        usuario = c.pendente_usuario, senha_cifrada = c.pendente_senha_cifrada, senha_hash = c.pendente_hash,
        geracao = c.geracao + 1, trocada_em = now(), troca_pedida_em = NULL,
        pendente_usuario = NULL, pendente_senha_cifrada = NULL, pendente_hash = NULL, pendente_desde = NULL,
        atualizado_em = now()
      FROM (SELECT equipamento_id, usuario AS anterior FROM mqtt_credenciais WHERE equipamento_id = ${equipamentoId.trim()}::bpchar FOR UPDATE) a
      WHERE c.equipamento_id = a.equipamento_id AND c.pendente_usuario IS NOT NULL AND c.pendente_desde <= ${compiladoEm}
      RETURNING c.usuario, a.anterior`;
    return r[0] ? { usuario: r[0].usuario, usuarioAnterior: r[0].anterior } : null;
  }

  /**
   * Antes de mandar o firmware: o broker já aceita a senha E a ACL já libera `<base>/#` para ela
   * (o broker sincroniza a cada minuto; na troca de tópico a senha já existe, mas a ACL ainda não).
   * Tenta até `prazoMs`.
   */
  async aguardarNoBroker(usuario: string, senha: string, base: string, prazoMs = 90_000): Promise<boolean> {
    const host = this.config.get<string>('MQTT_HOST') || 'localhost';
    const port = Number(this.config.get<string>('MQTT_PORT') || 1883);
    const fim = Date.now() + prazoMs;
    for (;;) {
      const ok = await new Promise<boolean>((resolve) => {
        const c = mqtt.connect(`mqtt://${host}:${port}`, {
          clientId: `nexon-credcheck-${randomBytes(4).toString('hex')}`,
          username: usuario,
          password: senha,
          clean: true,
          reconnectPeriod: 0,
          connectTimeout: 8_000,
        });
        let feito = false;
        const fim1 = (r: boolean) => {
          if (feito) return;
          feito = true;
          c.end(true);
          resolve(r);
        };
        // Mosquitto 2.0 aceita a inscrição mesmo com a ACL negando (só não entrega): a prova é
        // publicar e receber a própria mensagem em <base>/...
        const sonda = `${base}/nexon-acl-check/${randomBytes(4).toString('hex')}`;
        const nonce = randomBytes(8).toString('hex');
        c.on('message', (topico, msg) => {
          if (topico === sonda && msg.toString() === nonce) fim1(true);
        });
        c.once('connect', () => {
          c.subscribe(sonda, { qos: 1 }, (err) => {
            if (err) return fim1(false);
            c.publish(sonda, nonce, { qos: 1 });
            setTimeout(() => fim1(false), 3_000).unref();
          });
        });
        c.once('error', () => fim1(false));
        c.once('close', () => fim1(false));
        setTimeout(() => fim1(false), 12_000).unref();
      });
      if (ok) return true;
      if (Date.now() + 10_000 > fim) return false;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  /**
   * O que o broker precisa: usuário, hash e tópicos liberados. É a palavra final da ACL: refaz a
   * checagem de sobreposição a cada minuto (pega corrida entre compilações e tópico trocado
   * depois). Tópico que sobrepõe outro equipamento sai da lista; usuário sem tópico sai também.
   */
  async listarParaBroker(): Promise<Array<{ usuario: string; hash: string; topicos: string[] }>> {
    const { ocupados, plantaDe, creds } = await this.mapaDeTopicos();
    const saida: Array<{ usuario: string; hash: string; topicos: string[] }> = [];
    for (const c of creds) {
      if (!USUARIO_RE.test(c.usuario)) continue;
      const topicos: string[] = [];
      for (const t of [c.topico_base, c.topico_anterior]) {
        if (!t || !TOPICO_BASE_RE.test(t) || topicos.includes(t)) continue;
        const outra = conflitoDeTopico(t, { id: c.id, planta: plantaDe.get(c.id) ?? null, desde: c.desde }, ocupados);
        if (outra) {
          this.logger.error(`[mqtt-cred] ${c.usuario}: "${t}" sobrepõe "${outra}", que já estava lá; fora da ACL`);
          continue;
        }
        topicos.push(t);
      }
      if (!topicos.length) continue;
      saida.push({ usuario: c.usuario, hash: c.senha_hash, topicos });
      // Troca de senha em andamento: o usuário novo vale junto do atual, com a mesma ACL.
      if (c.pendente_usuario && c.pendente_hash && USUARIO_RE.test(c.pendente_usuario)) {
        saida.push({ usuario: c.pendente_usuario, hash: c.pendente_hash, topicos });
      }
    }
    return saida;
  }

  /** Token do broker (`MQTT_BROKER_SYNC_TOKEN`, ≥ 32 caracteres), comparado em tempo constante. */
  tokenDoBrokerValido(token: string | undefined): boolean {
    const esperado = this.config.get<string>('MQTT_BROKER_SYNC_TOKEN') ?? '';
    if (esperado.length < 32 || !token) return false;
    const a = createHash('sha256').update(token).digest();
    const b = createHash('sha256').update(esperado).digest();
    return timingSafeEqual(a, b);
  }
}
