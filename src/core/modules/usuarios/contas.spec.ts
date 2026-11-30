import { capacidades, isGestorConta, papelCanonico, podeCadastrar } from '../auth/papeis';
import { avaliarGestao, CasoGestao } from './regras-gestao-usuario';
import { mesclarPorAlcance } from './vinculos-operador.util';
import { papelCarregador } from '../../../modules/carregador-eletrico/carregador.util';

const caso = (c: Partial<CasoGestao>): CasoGestao => ({
  autor: 'admin_conta',
  acao: 'editar',
  proprio: false,
  alvo: 'operador',
  alvoLigadoAoAutor: true,
  ...c,
});

describe('contas de cliente (ADR 0008)', () => {
  it('papéis novos: Administrador da conta e Morador', () => {
    expect(papelCanonico('admin_conta')).toBe('admin_conta');
    expect(papelCanonico('morador')).toBe('morador');
    expect(isGestorConta('proprietario')).toBe(true);
    expect(isGestorConta('admin_conta')).toBe(true);
    expect(isGestorConta('admin')).toBe(false);
  });

  it('quem cadastra quem dentro da conta', () => {
    expect(podeCadastrar('proprietario', 'admin_conta')).toBe(true);
    expect(podeCadastrar('proprietario', 'operador')).toBe(true);
    expect(podeCadastrar('proprietario', 'morador')).toBe(true);
    expect(podeCadastrar('proprietario', 'proprietario')).toBe(false);
    expect(podeCadastrar('admin_conta', 'operador')).toBe(true);
    expect(podeCadastrar('admin_conta', 'morador')).toBe(true);
    expect(podeCadastrar('admin_conta', 'admin_conta')).toBe(false);
    expect(podeCadastrar('admin_conta', 'proprietario')).toBe(false);
    expect(podeCadastrar('operador', 'morador')).toBe(false);
    expect(podeCadastrar('morador', 'morador')).toBe(false);
    expect(podeCadastrar('admin', 'admin_conta')).toBe(true);
  });

  it('Administrador da conta tem os poderes do proprietário, sem ser global', () => {
    const a = capacidades('admin_conta');
    const p = capacidades('proprietario');
    expect(a.global).toBe(false);
    expect(a.configTecnica).toBe(false);
    expect(a.gerirAcessoOperador).toBe(p.gerirAcessoOperador);
    expect(a.comandar).toBe(true);
    expect(a.verUnifilar).toBe(p.verUnifilar);
    expect(a.cadastra).toEqual(['operador', 'morador']);
  });

  it('Morador não tem capacidade de gestão', () => {
    const m = capacidades('morador');
    expect(m.comandar).toBe(false);
    expect(m.gerirAcessoOperador).toBe(false);
    expect(m.cadastra).toEqual([]);
  });

  it('Administrador da conta gere operador e morador da conta, não outro administrador', () => {
    expect(avaliarGestao(caso({}))).toBeNull();
    expect(avaliarGestao(caso({ alvo: 'morador' }))).toBeNull();
    expect(avaliarGestao(caso({ alvoLigadoAoAutor: false }))).toBe('Usuário fora do escopo');
    expect(avaliarGestao(caso({ alvo: 'admin_conta' }))).toMatch(/Administrador/);
    expect(avaliarGestao(caso({ acao: 'ver', alvo: 'admin_conta' }))).toBe('Usuário fora do escopo');
    expect(avaliarGestao(caso({ autor: 'proprietario', alvo: 'admin_conta' }))).toBeNull();
    expect(avaliarGestao(caso({ autor: 'proprietario', acao: 'ver', alvo: 'admin_conta' }))).toBeNull();
  });

  it('carregador: Administrador da conta age como dono; papel morador é morador', () => {
    expect(papelCarregador('admin_conta', false)).toBe('proprietario');
    expect(papelCarregador('morador', false)).toBe('morador');
  });

  describe('vínculo gravado pelo Administrador da conta', () => {
    const doDono = [
      { id: 'E1', unidade_id: 'U1', planta_id: 'PA' },
      { id: 'E2', unidade_id: 'U1', planta_id: 'PA' },
      { id: 'E3', unidade_id: 'U2', planta_id: 'PB' },
    ];
    const atual = { equipamentos: [{ equipamentoId: 'E3', verRs: true }], unidadesGeracao: ['U2'] };

    it('mexe só nas plantas dele e mantém o resto do vínculo', () => {
      const m = mesclarPorAlcance(['PA'], doDono, atual, new Map([['E1', false]]), ['U1']);
      expect(m.negados).toEqual([]);
      expect([...m.equipamentos]).toEqual([['E1', false], ['E3', true]]);
      expect(m.unidadesGeracao.sort()).toEqual(['U1', 'U2']);
    });

    it('não consegue tirar o que está fora do alcance dele', () => {
      const m = mesclarPorAlcance(['PA'], doDono, atual, new Map(), []);
      expect([...m.equipamentos.keys()]).toEqual(['E3']);
      expect(m.unidadesGeracao).toEqual(['U2']);
    });

    it('equipamento novo fora das plantas dele é negado', () => {
      const m = mesclarPorAlcance(['PA'], doDono, null, new Map([['E3', false]]), []);
      expect(m.negados).toEqual(['E3']);
    });
  });
});
