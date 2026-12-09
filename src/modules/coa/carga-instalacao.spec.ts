import { cargaPorInstalacao } from './carga-instalacao';

describe('cargaPorInstalacao (NEXON-185)', () => {
  it('não soma a geração de instalação sem medidor ao medidor de outra (caso Fazenda Chimarrão)', () => {
    const carga = cargaPorInstalacao([
      { geracao: 0, consumo: 0, medido: true }, // pivôs: medidores lendo 0
      { geracao: 80, consumo: 0, medido: false }, // SECADOR: inversores, medidor parado
      { geracao: 76, consumo: 0, medido: false }, // UBS: inversores, medidor parado
    ]);
    expect(carga).toBe(0);
  });

  it('instalação com geração e medidor: carga = geração + líquido', () => {
    expect(cargaPorInstalacao([{ geracao: 50, consumo: -20, medido: true }])).toBe(30);
    expect(cargaPorInstalacao([{ geracao: 10, consumo: 15.555, medido: true }])).toBe(25.56);
  });

  it('sem medidor ativo = null (os apps mostram "—")', () => {
    expect(cargaPorInstalacao([{ geracao: 156, consumo: 0, medido: false }])).toBeNull();
    expect(cargaPorInstalacao([])).toBeNull();
  });

  it('exportando mais que gera não vira carga negativa', () => {
    expect(cargaPorInstalacao([{ geracao: 0, consumo: -5, medido: true }])).toBe(0);
  });
});
