import type { AcessoOperador, PlantaScope } from '@/core';

const lista = (ids: Iterable<string>) => [...ids].sort().join(',');

/**
 * Chave de cache de quem enxerga o quê: duas pessoas só dividem o resultado com as mesmas
 * plantas e, no caso do operador, os mesmos equipamentos, instalações e permissões extras.
 */
export function chaveDoEscopo(plantas: PlantaScope, acesso: AcessoOperador | null): string {
  const p = plantas === null ? 'global' : `plantas:${lista(plantas)}`;
  if (!acesso) return p;
  return `${p}|op:${[acesso.equipamentos, acesso.unidades, acesso.verRs, acesso.verGeracao].map(lista).join(';')}`;
}
