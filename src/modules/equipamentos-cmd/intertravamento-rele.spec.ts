import { avaliarIntertravamento, ContextoIntertravamento, idsLiberados, protecoesAtuadas, resetRemotoLiberado } from './intertravamento-rele';

const agora = new Date('2026-12-13T11:35:26Z');
// Leitura real do DJ-MED às 11:35:15 de 13/12 (59 atuada, 86 liberado, seletora em Remoto, DJ aberto).
const leitura13dez = {
  dados: { dj_aberto: 1, dj_fechado: 0, f59a: 1, f59b: 1, f59c: 1, f59n: 0, f27a: 0, f86: 0, fba: 0, lib_86: 1, sel_local: 0, sel_remoto: 1 },
  em: new Date('2026-12-13T11:35:15Z'),
};
const normal = { ...leitura13dez, dados: { ...leitura13dez.dados, f59a: 0, f59b: 0, f59c: 0 } };
const base: ContextoIntertravamento = {
  nomePonto: 'Fechar',
  boId: 'fechar_rl3_direto',
  coil: 42,
  coilsFechar: [],
  ehDisjuntorOuRele: true,
  resetLiberado: false,
  leitura: normal,
  agora,
};

describe('avaliarIntertravamento (NEXON-217)', () => {
  it('caso de 13/12: Fechar com a 59 atuada → FECHAR_PROTECAO_ATUADA', () => {
    const r = avaliarIntertravamento({ ...base, leitura: leitura13dez });
    expect(r?.code).toBe('FECHAR_PROTECAO_ATUADA');
    expect(r?.message).toContain('59');
  });

  it('DJ com a trava de proteção liberada (teste 18/12): 59 atuada não trava, 86 continua travando', () => {
    expect(avaliarIntertravamento({ ...base, leitura: leitura13dez, protecaoLiberada: true })?.code).not.toBe('FECHAR_PROTECAO_ATUADA');
    const com86 = { ...leitura13dez, dados: { ...leitura13dez.dados, lib_86: 0 } };
    expect(avaliarIntertravamento({ ...base, leitura: com86, protecaoLiberada: true })?.code).toBe('FECHAR_86_BLOQUEADO');
  });

  it('Fechar com tudo normal e seletora em Remoto → libera', () => {
    expect(avaliarIntertravamento(base)).toBeNull();
  });

  it('Fechar sem leitura ou com leitura de 5 min ou mais → FECHAR_SEM_LEITURA_RELE', () => {
    expect(avaliarIntertravamento({ ...base, leitura: null })?.code).toBe('FECHAR_SEM_LEITURA_RELE');
    const velha = { ...normal, em: new Date(agora.getTime() - 5 * 60 * 1000) };
    expect(avaliarIntertravamento({ ...base, leitura: velha })?.code).toBe('FECHAR_SEM_LEITURA_RELE');
  });

  it('Fechar com 86 bloqueado, seletora Local ou Desligado → bloqueia', () => {
    const com = (x: Record<string, unknown>) => ({ ...base, leitura: { ...normal, dados: { ...normal.dados, ...x } } });
    expect(avaliarIntertravamento(com({ lib_86: 0 }))?.code).toBe('FECHAR_86_BLOQUEADO');
    expect(avaliarIntertravamento(com({ sel_local: 1, sel_remoto: 0 }))?.code).toBe('FECHAR_SELETORA_LOCAL');
    expect(avaliarIntertravamento(com({ sel_local: 0, sel_remoto: 0 }))?.code).toBe('FECHAR_SELETORA_DESLIGADO');
  });

  it('toda função de proteção trava o Fechar (50/51, 27, 59, 81, 86, bobina…)', () => {
    for (const k of ['f50a', 'f51n', 'f27b', 'f59c', 'f81', 'f86', 'f67a', 'f32b', 'f46', 'f47', 'f78', 'fba']) {
      const r = avaliarIntertravamento({ ...base, leitura: { ...normal, dados: { ...normal.dados, [k]: 1 } } });
      expect(r?.code).toBe('FECHAR_PROTECAO_ATUADA');
    }
  });

  it('Reset remoto bloqueado em todas as instalações enquanto não liberado', () => {
    const reset = { ...base, nomePonto: 'Reset', boId: 'reset', coil: 48, coilsFechar: [42] };
    expect(avaliarIntertravamento(reset)?.code).toBe('RESET_REMOTO_BLOQUEADO');
    expect(avaliarIntertravamento({ ...reset, nomePonto: 'Rearme do relé', boId: null })?.code).toBe('RESET_REMOTO_BLOQUEADO');
    expect(avaliarIntertravamento({ ...reset, resetLiberado: true })).toBeNull();
  });

  it('Reset remoto liberado por padrão (14/12); só o DJ/relé em RELE_RESET_REMOTO_BLOQUEADO fica travado', () => {
    const antes = process.env.RELE_RESET_REMOTO_BLOQUEADO;
    try {
      delete process.env.RELE_RESET_REMOTO_BLOQUEADO;
      expect(resetRemotoLiberado('dj-1', ['rele-1'])).toBe(true);
      process.env.RELE_RESET_REMOTO_BLOQUEADO = 'outro, rele-1';
      expect(resetRemotoLiberado('dj-1', ['rele-1'])).toBe(false);
      expect(resetRemotoLiberado('dj-2', ['rele-2'])).toBe(true);
    } finally {
      if (antes === undefined) delete process.env.RELE_RESET_REMOTO_BLOQUEADO; else process.env.RELE_RESET_REMOTO_BLOQUEADO = antes;
    }
  });

  it('Reset nunca vira fechamento: coil de fechar ou bo_id de fechar → RELE_MAPEAMENTO_SUSPEITO, mesmo liberado', () => {
    const reset = { ...base, nomePonto: 'Reset', resetLiberado: true };
    expect(avaliarIntertravamento({ ...reset, boId: 'fechar_rl3_direto', coil: 42 })?.code).toBe('RELE_MAPEAMENTO_SUSPEITO');
    expect(avaliarIntertravamento({ ...reset, boId: 'reset', coil: 42, coilsFechar: [42] })?.code).toBe('RELE_MAPEAMENTO_SUSPEITO');
    expect(avaliarIntertravamento({ ...reset, nomePonto: 'Reset e Fechar', boId: 'reset', coil: 48 })?.code).toBe('RELE_MAPEAMENTO_SUSPEITO');
    expect(avaliarIntertravamento({ ...base, nomePonto: 'Abrir', boId: 'fechar', coil: 51 })?.code).toBe('RELE_MAPEAMENTO_SUSPEITO');
  });

  it('"Ligar" fecha e passa pela trava; "Desligar" é abrir', () => {
    expect(avaliarIntertravamento({ ...base, nomePonto: 'Ligar DJ', boId: null, leitura: leitura13dez })?.code).toBe('FECHAR_PROTECAO_ATUADA');
    expect(avaliarIntertravamento({ ...base, nomePonto: 'Desligar', boId: 'desligar', leitura: leitura13dez })).toBeNull();
  });

  it('Abrir nunca é travado aqui, mesmo com proteção atuada ou sem leitura', () => {
    const abrir = { ...base, nomePonto: 'Abrir', boId: 'abrir', coil: 52, coilsFechar: [42] };
    expect(avaliarIntertravamento({ ...abrir, leitura: leitura13dez })).toBeNull();
    expect(avaliarIntertravamento({ ...abrir, leitura: null })).toBeNull();
  });

  it('fora de disjuntor/relé não interfere; DJ sem relé ligado segue as travas de antes', () => {
    expect(avaliarIntertravamento({ ...base, nomePonto: 'Reset', ehDisjuntorOuRele: false })).toBeNull();
    expect(avaliarIntertravamento({ ...base, leitura: undefined })).toBeNull();
  });
});

describe('protecoesAtuadas / idsLiberados', () => {
  it('lista as funções atuadas sem repetir fase', () => {
    expect(protecoesAtuadas(leitura13dez.dados)).toEqual(['59']);
    expect(protecoesAtuadas({ f51a: 1, f51n: 1, f27c: '1', lib_86: 0 })).toEqual(['27', '51']);
    expect(protecoesAtuadas(null)).toEqual([]);
  });

  it('lê a lista de liberados do env', () => {
    expect([...idsLiberados(' a1 , b2;c3 ')]).toEqual(['a1', 'b2', 'c3']);
    expect(idsLiberados(undefined).size).toBe(0);
  });
});
