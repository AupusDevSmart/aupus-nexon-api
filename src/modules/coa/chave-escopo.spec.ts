import { chaveDoEscopo } from './chave-escopo';

describe('chaveDoEscopo', () => {
  const acesso = (x: Record<string, string[]> = {}) => ({
    equipamentos: new Set(x.equipamentos ?? ['e1']), unidades: new Set(x.unidades ?? ['u1']), plantas: new Set(['p1']),
    verRs: new Set(x.verRs ?? []), verGeracao: new Set(x.verGeracao ?? []),
  });

  it('mesmas plantas em outra ordem = mesma chave', () => {
    expect(chaveDoEscopo(['b', 'a'], null)).toBe(chaveDoEscopo(['a', 'b'], null));
  });

  it('sem planta nenhuma nunca cai na visão global', () => {
    expect(chaveDoEscopo([], null)).not.toBe(chaveDoEscopo(null, null));
  });

  it('operador não divide com o dono da planta nem com operador de outro acesso', () => {
    const chaves = [
      chaveDoEscopo(['p1'], null),
      chaveDoEscopo(['p1'], acesso()),
      chaveDoEscopo(['p1'], acesso({ equipamentos: ['e1', 'e2'] })),
      chaveDoEscopo(['p1'], acesso({ verRs: ['e1'] })),
      chaveDoEscopo(['p1'], acesso({ verGeracao: ['e1'] })),
    ];
    expect(new Set(chaves).size).toBe(chaves.length);
  });
});
