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
  | 'erro'; // falha ao gravar a credencial (ex.: SQL não aplicado): segue anônimo

export interface ResultadoCredencial {
  status: StatusCredencial;
  usuario?: string;
  topicoBase?: string;
  /** 'criada' | 'regerada' | 'topico_alterado' quando a credencial mudou nesta compilação. */
  mudanca?: 'criada' | 'regerada' | 'topico_alterado';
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
}

export function usuarioMqttDaTon(equipamentoId: string): string {
  return `ton-${equipamentoId.trim().toLowerCase()}`;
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

  /** '' se não decifra (chave trocada): a credencial é regerada na próxima compilação. */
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
      const outra = await this.sobreposicao(id, topico, cfg.base);
      if (outra) {
        this.logger.warn(`[mqtt-cred] ${id}: tópico "${cfg.base}" sobrepõe "${outra}" de outra TON; segue anônimo`);
        return { files, credencial: { status: 'topico_sobreposto', topicoBase: cfg.base } };
      }
      cred = await this.garantir(id, cfg.base);
    } catch (e) {
      this.logger.error(`[mqtt-cred] ${id}: credencial não gravada, firmware segue anônimo: ${(e as Error).message}`);
      return { files, credencial: { status: 'erro', topicoBase: cfg.base } };
    }
    const conteudo = files[cfg.arquivo]
      .replace(DEF_USER_RE, `#define MQTT_USER           "${cred.usuario}"`)
      .replace(DEF_PASS_RE, `#define MQTT_PASS           "${cred.senha}"`);
    return { files: { ...files, [cfg.arquivo]: conteudo }, credencial: { status: 'ok', topicoBase: cfg.base, ...cred } };
  }

  /**
   * A ACL dá `<base>/#`: se o tópico de outra TON estiver dentro dele (ou o dela contiver o nosso),
   * esta TON leria e comandaria a outra. Exceção: `<base>/satellite/...` são os satélites LoRa que
   * este gateway republica (não entram no MQTT).
   */
  private async sobreposicao(id: string, topico: string, base: string): Promise<string | null> {
    const r = await this.prisma.$queryRaw<Array<{ t: string }>>`
      SELECT TRIM(topico_mqtt) AS t FROM equipamentos
      WHERE deleted_at IS NULL AND id <> ${id}::bpchar AND tipo_equipamento ILIKE 'TON%'
        AND COALESCE(TRIM(topico_mqtt), '') <> ''
        AND (TRIM(topico_mqtt) = ${topico}
             OR starts_with(${topico}, TRIM(topico_mqtt) || '/')
             OR (starts_with(TRIM(topico_mqtt), ${topico} || '/')
                 AND NOT starts_with(TRIM(topico_mqtt), ${topico} || '/satellite/')))
      UNION ALL
      SELECT topico_base AS t FROM mqtt_credenciais
      WHERE equipamento_id <> ${id}::bpchar AND revogado_em IS NULL
        AND (topico_base = ${base} OR starts_with(${base}, topico_base || '/') OR starts_with(topico_base, ${base} || '/'))
      LIMIT 1`;
    return r[0]?.t ?? null;
  }

  /**
   * Cria (ou reaproveita) a credencial da TON e acompanha a troca de tópico base.
   * Duas compilações ao mesmo tempo: só uma grava (INSERT ... DO NOTHING / UPDATE condicional) e
   * as duas usam o que ficou no banco, para o firmware nunca levar uma senha que o broker não terá.
   */
  private async garantir(
    equipamentoId: string,
    base: string,
  ): Promise<Pick<ResultadoCredencial, 'mudanca' | 'topicoAnterior'> & { usuario: string; senha: string }> {
    const usuario = usuarioMqttDaTon(equipamentoId);
    const ler = async () => (await this.prisma.$queryRaw<LinhaCredencial[]>`
      SELECT usuario, senha_cifrada, topico_base, topico_anterior, revogado_em IS NOT NULL AS revogada
      FROM mqtt_credenciais WHERE equipamento_id = ${equipamentoId}::bpchar`)[0];
    const atual = await ler();
    const senhaAtual = atual && !atual.revogada ? this.decifrar(atual.senha_cifrada) : '';

    if (atual && senhaAtual) {
      if (atual.topico_base === base) return { usuario, senha: senhaAtual };
      // Tópico mudou: a ACL mantém o anterior até a próxima troca (a TON roda o firmware velho até o OTA terminar).
      await this.prisma.$executeRaw`
        UPDATE mqtt_credenciais SET topico_anterior = topico_base, topico_base = ${base}, atualizado_em = now()
        WHERE equipamento_id = ${equipamentoId}::bpchar AND topico_base <> ${base}`;
      return { usuario, senha: senhaAtual, mudanca: 'topico_alterado', topicoAnterior: atual.topico_base };
    }

    // 18 bytes → 24 caracteres base64url (A-Z a-z 0-9 - _): cabe no #define sem escape.
    const senha = randomBytes(18).toString('base64url');
    if (!atual) {
      await this.prisma.$executeRaw`
        INSERT INTO mqtt_credenciais (equipamento_id, usuario, senha_cifrada, senha_hash, topico_base)
        VALUES (${equipamentoId}::bpchar, ${usuario}, ${this.cifrar(senha)}, ${hashMosquitto(senha)}, ${base})
        ON CONFLICT (equipamento_id) DO NOTHING`;
    } else {
      // Revogada ou não decifra (chave trocada): senha nova, só se ninguém trocou antes.
      await this.prisma.$executeRaw`
        UPDATE mqtt_credenciais SET usuario = ${usuario}, senha_cifrada = ${this.cifrar(senha)},
          senha_hash = ${hashMosquitto(senha)}, topico_anterior = NULLIF(topico_base, ${base}),
          topico_base = ${base}, revogado_em = NULL, atualizado_em = now()
        WHERE equipamento_id = ${equipamentoId}::bpchar AND senha_cifrada = ${atual.senha_cifrada}`;
    }
    const final = await ler();
    const senhaFinal = final && !final.revogada ? this.decifrar(final.senha_cifrada) : '';
    if (!senhaFinal) throw new Error(`credencial MQTT de ${equipamentoId} não gravou`);
    if (senhaFinal !== senha) return { usuario, senha: senhaFinal }; // outra compilação gravou primeiro
    return { usuario, senha, mudanca: atual ? 'regerada' : 'criada', topicoAnterior: atual?.topico_base ?? null };
  }

  /**
   * Confere no broker que a TON vai conseguir entrar com essa senha antes de mandar o firmware
   * (o broker sincroniza a cada minuto). Tenta até `prazoMs`.
   */
  async aguardarNoBroker(usuario: string, senha: string, prazoMs = 150_000): Promise<boolean> {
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
        c.once('connect', () => fim1(true));
        c.once('error', () => fim1(false));
        c.once('close', () => fim1(false));
      });
      if (ok) return true;
      if (Date.now() + 10_000 > fim) return false;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  /** O que o broker precisa: usuário, hash e tópicos liberados. Linha fora do padrão fica de fora. */
  async listarParaBroker(): Promise<Array<{ usuario: string; hash: string; topicos: string[] }>> {
    const linhas = await this.prisma.$queryRaw<Array<{ usuario: string; senha_hash: string; topico_base: string; topico_anterior: string | null }>>`
      SELECT c.usuario, c.senha_hash, c.topico_base, c.topico_anterior
      FROM mqtt_credenciais c
      JOIN equipamentos e ON e.id = c.equipamento_id
      WHERE c.revogado_em IS NULL AND e.deleted_at IS NULL
      ORDER BY c.usuario`;
    return linhas
      .filter((l) => USUARIO_RE.test(l.usuario) && TOPICO_BASE_RE.test(l.topico_base))
      .map((l) => ({
        usuario: l.usuario,
        hash: l.senha_hash,
        topicos: [l.topico_base, l.topico_anterior].filter(
          (t): t is string => !!t && TOPICO_BASE_RE.test(t),
        ).filter((t, i, a) => a.indexOf(t) === i),
      }));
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
