import {
  classificarLog,
  configPadrao,
  eventosDoTipo,
  faltaProntaParaEnviar,
  familiaDoEquipamento,
  funcaoAnsi,
  lembreteVencido,
  mensagemFalta,
  mensagemRetorno,
  montarMensagem,
  sentidoDoComando,
} from './notificacoes-equipamento.regras';

// 14h32 em Brasília = 17h32 UTC
const T = new Date('2026-12-19T17:32:00Z');
const min = (n: number) => new Date(T.getTime() + n * 60_000);

describe('notificações por equipamento (NEXON-213)', () => {
  describe('eventos por tipo', () => {
    it('DJ lista proteção, comandos, sem comunicação e falha', () => {
      expect(eventosDoTipo('disjuntor', false)).toEqual([
        'abertura_protecao',
        'abertura_comando',
        'fechamento_comando',
        'sem_comunicacao',
        'falha',
      ]);
    });

    it('falta de energia só aparece em TON com nobreak', () => {
      expect(eventosDoTipo('ton', false)).not.toContain('falta_energia');
      expect(eventosDoTipo('ton', true)[0]).toBe('falta_energia');
      expect(eventosDoTipo('disjuntor', true)).not.toContain('falta_energia');
    });

    it('família pelo cadastro', () => {
      expect(familiaDoEquipamento({ codigo: 'DISJUNTOR_MT' })).toBe('disjuntor');
      expect(familiaDoEquipamento({ codigo: 'TON1' })).toBe('ton');
      expect(familiaDoEquipamento({ texto: 'TON v2' })).toBe('ton');
      expect(familiaDoEquipamento({ nome: 'Relé de proteção' })).toBe('rele');
      expect(familiaDoEquipamento({ codigo: 'INVERSOR' })).toBe('outro');
    });
  });

  describe('padrão do push (spec app v1 4.7)', () => {
    it('Falha, sem comunicação e DJ aberto por proteção vêm marcados para quem tem acesso', () => {
      for (const ev of ['falha', 'sem_comunicacao', 'abertura_protecao'] as const) {
        const c = configPadrao(ev, ['a', 'b']);
        expect(c).toMatchObject({ ativo: true, canais: ['push'], usuario_ids: ['a', 'b'], lembrete: false, lembrete_min: 60, padrao: true });
      }
    });

    it('comando e falta de energia começam desligados', () => {
      expect(configPadrao('abertura_comando', ['a']).ativo).toBe(false);
      expect(configPadrao('falta_energia', ['a'])).toMatchObject({ ativo: false, canais: [], usuario_ids: [] });
    });
  });

  describe('classificação do logs_mqtt', () => {
    const base = { severidade: null, status: null, comando_semantico: null, snapshot: null };
    it('separa proteção, sem comunicação, falha e comando', () => {
      expect(classificarLog({ ...base, tipo: 'alerta', snapshot: { kind: 'protecao_rele', codigo: '59' } })).toBe('abertura_protecao');
      expect(classificarLog({ ...base, tipo: 'alerta', snapshot: { kind: 'protecao_rele', codigo: '86_painel' } })).toBeNull();
      expect(classificarLog({ ...base, tipo: 'alerta', severidade: 'ALTA', snapshot: { origem: 'comunicacao' } })).toBe('sem_comunicacao');
      expect(classificarLog({ ...base, tipo: 'alerta', severidade: 'CRITICA' })).toBe('falha');
      expect(classificarLog({ ...base, tipo: 'alerta', severidade: 'MEDIA' })).toBeNull();
      expect(classificarLog({ ...base, tipo: 'comando', status: 'ok', comando_semantico: 'DJ MT · Abrir' })).toBe('abertura_comando');
      expect(classificarLog({ ...base, tipo: 'comando', status: 'timeout', comando_semantico: 'DJ MT · Abrir' })).toBeNull();
    });

    it('sentido do comando pelo ponto', () => {
      expect(sentidoDoComando('DJ 1 · Fechar')).toBe('fechamento_comando');
      expect(sentidoDoComando('DJ 1 · Comando OFF')).toBe('abertura_comando');
      expect(sentidoDoComando('Pivô · Sentido horário')).toBeNull();
    });
  });

  describe('mensagem', () => {
    it('formato fixo: equipamento · evento · causa · horário · status', () => {
      expect(funcaoAnsi('59')).toBe('59 (sobretensão)');
      expect(
        montarMensagem({ evento: 'abertura_protecao', equipamento: 'DJ MT', instalacao: 'SE 1', em: T, causa: funcaoAnsi('59') }),
      ).toBe('DJ MT – SE 1 · Abriu por proteção 59 (sobretensão) · 14h32 · Status: aberto');
      expect(montarMensagem({ evento: 'fechamento_comando', equipamento: 'DJ MT', em: T, causa: 'Ana' })).toBe(
        'DJ MT · Fechou por comando de Ana · 14h32 · Status: fechado',
      );
    });

    it('falta com protocolo, fallback sem número e retorno', () => {
      expect(mensagemFalta({ instalacao: 'Fazenda X', inicio: T, distribuidora: 'Equatorial', protocolo: '123' })).toBe(
        'A energia da Fazenda X acabou às 14h32. Não se preocupe, já abrimos o protocolo junto à Equatorial: nº 123.',
      );
      expect(mensagemFalta({ instalacao: 'Fazenda X', inicio: T, situacao: ['DJ MT aberto'] })).toBe(
        'A energia da Fazenda X acabou às 14h32. Não foi possível abrir o protocolo automaticamente.\nSituação: DJ MT aberto.',
      );
      expect(mensagemRetorno({ instalacao: 'Fazenda X', inicio: T, fim: min(128), protocolo: '123' })).toBe(
        'Fazenda X: energia restabelecida às 16h40 · 2 h 08 sem energia · Protocolo nº 123',
      );
    });
  });

  describe('tempo', () => {
    it('protocolo: espera até 5 min, a não ser que a abertura falhe', () => {
      expect(faltaProntaParaEnviar({ status: 'NO_ROBO', protocolo: null }, T, min(4))).toBe(false);
      expect(faltaProntaParaEnviar({ status: 'NO_ROBO', protocolo: null }, T, min(5))).toBe(true);
      expect(faltaProntaParaEnviar({ status: 'PROTOCOLO', protocolo: '9' }, T, T)).toBe(true);
      expect(faltaProntaParaEnviar({ status: 'FALHOU', protocolo: null }, T, T)).toBe(true);
      expect(faltaProntaParaEnviar({ status: 'CANCELADO', protocolo: null }, T, min(60))).toBe(false);
    });

    it('lembrete pelo intervalo desde o último envio', () => {
      expect(lembreteVencido(T, 60, min(59))).toBe(false);
      expect(lembreteVencido(T, 60, min(60))).toBe(true);
      expect(lembreteVencido(null, 60, min(600))).toBe(false);
    });
  });
});
