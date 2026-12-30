import { AVISO_LOCAL, situacaoDoPivo, type DadosSituacao } from './pivo-situacao.util';

/** NEXON-257: estado, origem e botão do pivô calculados no servidor. */
const AGORA = Date.parse('2026-12-24T20:15:00Z');
const PARADO = { direita: 0, esquerda: 0, desligado: null, erro: null } as const;
const DIREITA = { direita: 1, esquerda: 0, desligado: null, erro: null } as const;
const sit = (x: Partial<DadosSituacao> = {}) => situacaoDoPivo({
  agora: AGORA, status: PARADO, temStatus: true, lidoEm: new Date(AGORA - 20_000), presumido: false, irrigacao: null, ton: null, sequencia: null,
  entradas: { pressao: 1, tensao: 1, alinhamento: 1 }, libera: false, remoto: { tem: true, valor: 1 }, bombaLigada: false,
  emUsoPor: null, retomaPonta: null, agendada: false, comandaGiro: true, ...x,
});
const IRR = { percentual: 50, semAgua: false, direcao: 'Avanço' };
const seq = (x: object = {}) => ({ acao: 'girar_direita', status: 'concluida', erro: null, em: new Date(AGORA - 3_600_000), ultimoPasso: null, ...x });

describe('situacaoDoPivo', () => {
  it('parado em remoto: «Pronto para ligar» e Ligar ativo', () => {
    expect(sit()).toMatchObject({ estado: 'parado', texto: 'Parado · Pronto para ligar', origem: null, chave: 'remoto', botao: { acao: 'ligar', rotulo: 'Ligar', ativo: true, aviso: null } });
  });

  it('irrigando pelo NexON: um botão só, «Desligar / Modificar»', () => {
    expect(sit({ status: DIREITA, irrigacao: IRR, ton: { e: 2, bo: 0b100111, pm: 500 } })).toMatchObject({
      estado: 'operando', origem: 'nexon', sentido: 'direita', percentual: 50, com_agua: true, texto: 'Irrigando · Direita · 50% · Molhado',
      botao: { acao: 'desligar_modificar', rotulo: 'Desligar / Modificar', ativo: true, aviso: null },
    });
  });

  // Pivô 11, 24/12/2026: a partida ficou «falhou» com o pivô irrigando — a ficha dizia Parado e oferecia Ligar.
  it('girando com a última partida marcada como falha: operando, sem Ligar', () => {
    const r = sit({ status: DIREITA, bombaLigada: true, ton: { e: 2, bo: 0b100, pm: 500 }, sequencia: seq({ status: 'falhou', erro: 'Falha na TON: Queda de pressão (BI01)' }) });
    expect(r).toMatchObject({ estado: 'operando', origem: 'nexon', texto: 'Irrigando · Direita · 50% · Molhado', detalhe: null });
    expect(r.botao.acao).toBe('desligar_modificar');
  });

  it('giro sem BO de sentido da TON = ligado no painel; o percentual não é inventado', () => {
    expect(sit({ status: { ...PARADO, esquerda: 1 }, ton: { e: 0, bo: 0, pm: 500 } }))
      .toMatchObject({ estado: 'operando', origem: 'painel', percentual: null, texto: 'Irrigando · Esquerda · Molhado' });
  });

  it.each([[PARADO, 'ligar', 'Ligar', 'Parado · Chave em Local'], [DIREITA, 'desligar_modificar', 'Desligar / Modificar', 'Irrigando · Direita · Molhado']] as const)(
    'chave em Local: botão inativo com o aviso (parado ou operando)', (status, acao, rotulo, texto) => {
      expect(sit({ status, remoto: { tem: true, valor: 0 } })).toMatchObject({ chave: 'local', texto, botao: { acao, rotulo, ativo: false, aviso: AVISO_LOCAL } });
    });

  it('sem leitura da chave: não liga, mas deixa desligar', () => {
    expect(sit({ remoto: { tem: true, valor: null } }).botao).toMatchObject({ acao: 'ligar', ativo: false });
    expect(sit({ status: DIREITA, remoto: { tem: true, valor: null } }).botao).toMatchObject({ acao: 'desligar_modificar', ativo: true });
  });

  it('sem notícia há mais de 5 min: sem comunicação; parado não liga, operando ainda desliga', () => {
    const velha = new Date(AGORA - 6 * 60_000);
    expect(sit({ lidoEm: velha })).toMatchObject({ estado: 'sem_comunicacao', texto: 'Pivô sem comunicação', botao: { acao: 'ligar', ativo: false } });
    expect(sit({ lidoEm: velha, status: DIREITA })).toMatchObject({ estado: 'sem_comunicacao', operando: true, botao: { acao: 'desligar_modificar', ativo: true } });
  });

  it('pivô sem entradas de status: vale o que o NexON comandou', () => {
    const nada = { direita: null, esquerda: null, desligado: null, erro: null };
    expect(sit({ status: nada, temStatus: false, lidoEm: null })).toMatchObject({ estado: 'parado', texto: 'Parado · Pronto para ligar' });
    expect(sit({ status: nada, temStatus: false, lidoEm: null, irrigacao: IRR })).toMatchObject({ estado: 'operando', sentido: 'direita', origem: 'nexon' });
  });

  it('partida e parada em andamento', () => {
    expect(sit({ sequencia: seq({ status: 'executando', ultimoPasso: 'Aguardando pressurização (120s)' }), irrigacao: IRR }))
      .toMatchObject({ estado: 'ligando', texto: 'Aguardando pressurização · Bomba ainda desligada', botao: { acao: 'desligar_modificar', ativo: true } });
    expect(sit({ sequencia: seq({ em: new Date(AGORA - 60_000) }), irrigacao: null }).estado).toBe('parado');   // a TON já parou sozinha
    expect(sit({ status: DIREITA, sequencia: seq({ acao: 'desligar', status: 'executando' }) })).toMatchObject({ estado: 'desligando', botao: { ativo: false } });
    expect(sit({ bombaLigada: true, sequencia: seq({ acao: 'desligar', em: new Date(AGORA - 60_000) }) }).texto).toBe('Desligando… aguardando a bomba desligar');
  });

  it('parado com a bomba rodando nunca é «Parado» seco', () => {
    expect(sit({ bombaLigada: true })).toMatchObject({ tom: 'warn', texto: 'Parado · Bomba ligada, confira no painel' });
    expect(sit({ bombaLigada: true }).botao).toEqual({ acao: 'desligar_bomba', rotulo: 'Desligar bomba', ativo: true, aviso: null });
  });

  it('partida que falhou: Parado com o motivo na linha de baixo', () => {
    expect(sit({ sequencia: seq({ status: 'falhou', erro: 'A TON não ligou: Condição de partida não OK: tensão (BI02)' }) }))
      .toMatchObject({ texto: 'Parado · Pronto para ligar', detalhe: 'Última partida falhou às 16:15 · Condição de partida não OK: tensão' });
  });

  it('impedimentos do Ligar aparecem no texto e no aviso', () => {
    expect(sit({ entradas: { pressao: 0, tensao: 0, alinhamento: 1 } })).toMatchObject({ texto: 'Parado · Sem tensão', botao: { ativo: false } });
    expect(sit({ emUsoPor: 'PIVO 3', bombaLigada: true })).toMatchObject({ texto: 'Parado · Bomba em uso pelo PIVO 3', botao: { ativo: false } });
    expect(sit({ entradas: { pressao: 0, tensao: 1, alinhamento: 0 }, libera: true }).botao.ativo).toBe(true);
    expect(sit({ agendada: true }).botao).toMatchObject({ acao: 'cancelar_agendamento', ativo: true });
  });
});
