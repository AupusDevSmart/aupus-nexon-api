import {
  ERRO_NAO_BAIXOU,
  erroRevisao,
  naoAnalisada,
  progressoValido,
  rotuloOscilografia,
  statusAoAbrir,
  statusAoMarcar,
  statusRevisao,
  TransicaoInvalida,
} from './oscilografias-regras';

describe('oscilografias — rótulo', () => {
  it('proteção do dicionário leva o número ANSI', () => {
    expect(rotuloOscilografia('59', 'bandeirola')).toBe('Sobretensão (59)');
    expect(rotuloOscilografia(' 51 ', 'bandeirola')).toBe('Sobrecorrente (51)');
  });
  it('sem proteção: «Abertura sem comando»; pedido manual: «Baixada do relé»', () => {
    expect(rotuloOscilografia(null, 'abertura_sem_comando')).toBe('Abertura sem comando');
    expect(rotuloOscilografia('', 'bandeirola')).toBe('Abertura sem comando');
    expect(rotuloOscilografia(null, 'manual')).toBe('Baixada do relé');
  });
  it('dicionário do driver vale primeiro; código desconhecido não vira texto bruto', () => {
    expect(rotuloOscilografia('59', 'bandeirola', { '59': { texto: 'Sobretensão de fase' } })).toBe('Sobretensão de fase (59)');
    expect(rotuloOscilografia('99', 'bandeirola')).toBe('Proteção (99)');
  });
});

describe('oscilografias — status', () => {
  it('primeira abertura: nova → pendente; os outros ficam', () => {
    expect(statusAoAbrir('nova')).toBe('pendente');
    expect(statusAoAbrir('pendente')).toBe('pendente');
    expect(statusAoAbrir('analisada')).toBe('analisada');
    expect(statusAoAbrir('baixando')).toBe('baixando');
  });
  it('marcar e desmarcar analisada', () => {
    expect(statusAoMarcar('nova', true)).toBe('analisada');
    expect(statusAoMarcar('pendente', true)).toBe('analisada');
    expect(statusAoMarcar('analisada', true)).toBe('analisada');
    expect(statusAoMarcar('analisada', false)).toBe('pendente');
    expect(statusAoMarcar('pendente', false)).toBe('pendente');
    expect(statusAoMarcar('nova', false)).toBe('nova');
  });
  it('baixando e erro não se marcam', () => {
    expect(() => statusAoMarcar('baixando', true)).toThrow(TransicaoInvalida);
    expect(() => statusAoMarcar('erro', true)).toThrow(TransicaoInvalida);
  });
  it('não analisada = nova ou pendente', () => {
    expect(['baixando', 'nova', 'pendente', 'analisada', 'erro'].filter(naoAnalisada)).toEqual(['nova', 'pendente']);
  });
  it('progresso inteiro de 0 a 100', () => {
    expect(progressoValido(-3)).toBe(0);
    expect(progressoValido(42.6)).toBe(43);
    expect(progressoValido(180)).toBe(100);
    expect(progressoValido(NaN)).toBe(0);
  });
});

describe('oscilografias — status da revisão sobre o download do relé', () => {
  it('pendente/baixando do relé = baixando só com download vivo; parada fora da fila = erro', () => {
    expect(statusRevisao({ status: 'pendente' }, true)).toBe('baixando');
    expect(statusRevisao({ status: 'baixando', vista_em: new Date() }, true)).toBe('baixando');
    expect(statusRevisao({ status: 'pendente' }, false)).toBe('erro');
    expect(statusRevisao({ status: 'baixando' })).toBe('erro');
    expect(statusRevisao({ status: 'erro', analisada_em: new Date() }, true)).toBe('erro');
  });
  it('mensagem do erro: a gravada, ou «Não baixou. Baixe de novo do relé.» para a parada', () => {
    expect(erroRevisao({ status: 'pendente', erro: 'antigo' }, 'erro')).toBe(ERRO_NAO_BAIXOU);
    expect(ERRO_NAO_BAIXOU).toBe('Não baixou. Baixe de novo do relé.');
    expect(erroRevisao({ status: 'erro', erro: 'TON: timeout' }, 'erro')).toBe('TON: timeout');
    expect(erroRevisao({ status: 'pendente', erro: 'x' }, 'baixando')).toBeNull();
  });
  it('completa: nova (nunca aberta) → pendente (aberta) → analisada', () => {
    expect(statusRevisao({ status: 'completa', vista_em: null, analisada_em: null })).toBe('nova');
    expect(statusRevisao({ status: 'completa', vista_em: new Date(), analisada_em: null })).toBe('pendente');
    expect(statusRevisao({ status: 'completa', vista_em: new Date(), analisada_em: new Date() })).toBe('analisada');
    expect(statusRevisao({ status: 'completa', vista_em: null, analisada_em: new Date() })).toBe('analisada');
  });
  it('rótulo da varredura: motivo do relé sem «TRIP · », senão «Registro do relé»', () => {
    expect(rotuloOscilografia(null, 'varredura', null, 'TRIP · Sobretensão (59)')).toBe('Sobretensão (59)');
    expect(rotuloOscilografia(null, 'varredura', null, null)).toBe('Registro do relé');
    expect(rotuloOscilografia('59', 'varredura', null, 'Registro do relé')).toBe('Sobretensão (59)');
  });
});
