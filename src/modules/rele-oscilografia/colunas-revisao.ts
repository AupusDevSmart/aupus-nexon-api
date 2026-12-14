import { Logger } from '@nestjs/common';

/**
 * Colunas da revisão do trip em `rele_oscilografias` (SQL manual 2026-12-14e, NEXON-219). Sem elas,
 * o download do relé segue igual e tudo de /oscilografias e do histórico que as usa fica de fora —
 * sem tentar a consulta e sem aviso a cada chamada. Conferido uma vez (na subida); ausente, confere
 * de novo a cada 10 min (a migração pode entrar com a API no ar).
 */
const COLUNAS = ['equipamento_id', 'log_mqtt_id', 'origem', 'disparo_em', 'protecao_codigo', 'protecao_fases', 'progresso', 'aberta_por'];
const RECHECAR_MS = 10 * 60_000;
const logger = new Logger('ReleOscilografia');

let estado: { ok: boolean; em: number } | null = null;
let consulta: Promise<boolean> | null = null;

type ComQueryRaw = { $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> };

export function temColunasRevisao(prisma: ComQueryRaw): Promise<boolean> {
  if (estado && (estado.ok || Date.now() - estado.em < RECHECAR_MS)) return Promise.resolve(estado.ok);
  if (!consulta) {
    consulta = (prisma.$queryRaw`
      SELECT COUNT(*)::int AS n FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'rele_oscilografias'
         AND column_name = ANY(${COLUNAS}::text[])` as Promise<Array<{ n: number }>>)
      .then((r) => Number(r?.[0]?.n) === COLUNAS.length)
      .catch(() => false)
      .then((ok) => {
        const antes = estado?.ok;
        estado = { ok, em: Date.now() };
        consulta = null;
        if (!ok && antes === undefined) logger.warn('[osc] sem as colunas da revisão: aplicar db/manual-migrations/2026-12-14e_rele_oscilografias_revisao.sql');
        return ok;
      });
  }
  return consulta;
}

/** Já conferido e presente (caminho quente, síncrono: progresso do download). */
export function colunasRevisaoPresentes(): boolean {
  return estado?.ok === true;
}

/** Só para testes. */
export function zerarColunasRevisao(valor?: boolean): void {
  estado = valor === undefined ? null : { ok: valor, em: Date.now() };
  consulta = null;
}
