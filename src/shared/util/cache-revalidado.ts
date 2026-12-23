/**
 * Cache em memória para cálculo caro pedido por várias telas ao mesmo tempo (NEXON-253).
 *
 * - até `frescoMs`: devolve o guardado;
 * - até `velhoMs`: devolve o guardado na hora e recalcula em segundo plano;
 * - depois disso, ou sem nada guardado: espera o cálculo.
 *
 * Pedidos iguais simultâneos dividem um cálculo só (o app chega a abrir com três). Falha não
 * é guardada: quem esperava recebe o erro, e a revalidação em segundo plano mantém o anterior.
 */
export class CacheRevalidado<T> {
  private readonly guardados = new Map<string, { em: number; valor: T }>();
  private readonly emAndamento = new Map<string, Promise<T>>();

  constructor(
    private readonly frescoMs: number,
    private readonly velhoMs: number,
    private readonly aoFalhar: (e: unknown) => void = () => undefined,
  ) {}

  async obter(chave: string, calcular: () => Promise<T>): Promise<T> {
    const c = this.guardados.get(chave);
    const idade = c ? Date.now() - c.em : Infinity;
    if (c && idade < this.frescoMs) return c.valor;
    const calculo = this.recalcular(chave, calcular);
    if (!c || idade >= this.velhoMs) return calculo;
    calculo.catch(this.aoFalhar);
    return c.valor;
  }

  /** Calcula agora e guarda, dividindo o cálculo que já estiver em andamento. */
  recalcular(chave: string, calcular: () => Promise<T>): Promise<T> {
    const atual = this.emAndamento.get(chave);
    if (atual) return atual;
    const p = (async () => {
      try {
        const valor = await calcular();
        this.limpar();
        this.guardados.set(chave, { em: Date.now(), valor });
        return valor;
      } finally {
        this.emAndamento.delete(chave);
      }
    })();
    this.emAndamento.set(chave, p);
    return p;
  }

  private limpar(): void {
    const limite = Date.now() - this.velhoMs;
    for (const [k, v] of this.guardados) if (v.em < limite) this.guardados.delete(k);
  }
}
