/**
 * Relé de proteção que publica leituras referidas ao SECUNDÁRIO de TC/TP junto com as próprias
 * relações (URP6000: `rtc_fn` = reg 0060, `rtp` = reg 0062). O manual (cap. 20) manda o mestre
 * multiplicar: corrente × RTC, tensão × RTP, potência × RTC × RTP. Aplicado na chegada para que
 * tudo que lê `equipamentos_dados` (tela, alarmes, relatórios, oscilografia) veja o primário.
 *
 * Muta e devolve `dados`. Idempotente pelo marcador `_rel` (replay de buffer não multiplica 2×).
 * Sem `rtc_fn`/`rtp` válidos (firmware antigo, outros equipamentos) não mexe em nada.
 */
const CORRENTES = ['ia', 'ib', 'ic', 'in'];
const TENSOES = ['va', 'vb', 'vc'];
const POTENCIAS = ['pa_total', 'pr_total'];

const relacao = (v: unknown): number | null => {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) && n >= 1 && n <= 10000 ? Math.round(n) : null;
};

export function aplicarRelacoesRele<T extends Record<string, any>>(dados: T): T & { _rel?: { rtc: number; rtp: number } } {
  if (!dados || typeof dados !== 'object' || dados._rel) return dados;
  const rtc = relacao(dados.rtc_fn);
  const rtp = relacao(dados.rtp);
  if (rtc == null || rtp == null) return dados;
  const mult = (chaves: string[], k: number) => {
    for (const c of chaves) {
      const n = Number(dados[c]);
      if (dados[c] != null && dados[c] !== '' && Number.isFinite(n)) (dados as any)[c] = n * k;
    }
  };
  mult(CORRENTES, rtc);
  mult(TENSOES, rtp);
  mult(POTENCIAS, rtc * rtp);
  (dados as any)._rel = { rtc, rtp };
  return dados;
}
