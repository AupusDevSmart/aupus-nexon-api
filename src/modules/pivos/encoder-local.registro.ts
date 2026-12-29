/**
 * Encoders de pivô com a chave em LOCAL (BI07 = 0): nesse modo a TON não lê o encoder, então ficar
 * sem dados é o esperado (29/12/2026, Pivô 11: alarme "Encoder sem comunicação" aberto 5 dias com
 * o pivô no manual).
 *
 * Quem sabe a chave é o PivoAnguloAlarmeService (tick de 30 s); quem precisa é o alarme de
 * comunicação (outro módulo). Registro em memória, sem DI, no mesmo processo. Marca velha (o tick
 * parou, o pivô saiu da Configuração) deixa de valer.
 */
const VALIDADE_MS = 3 * 60_000;
const emLocal = new Map<string, number>();   // encoder equipamento_id (trim) -> marcado em

export function marcarEncoderLocal(encoderId: string, local: boolean, agora = Date.now()): void {
  const id = String(encoderId ?? '').trim();
  if (!id) return;
  if (local) emLocal.set(id, agora); else emLocal.delete(id);
}

export function encoderEmLocal(encoderId: string, agora = Date.now()): boolean {
  const em = emLocal.get(String(encoderId ?? '').trim());
  return em !== undefined && agora - em <= VALIDADE_MS;
}

/** Só para testes. */
export function limparEncodersLocal(): void {
  emLocal.clear();
}
