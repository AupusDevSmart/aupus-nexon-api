import { montarEventosPivo, tituloIrrigacao, type SeqPivo } from './montar-pivo';
import { montarEventosDisjuntor, motivoProtecoes, tituloTrip, type CmdDisjuntor } from './montar-disjuntor';
import { montarEventosInversor, partesAjuste } from './montar-inversor';
import { montarEventosAlertas } from './montar-alertas';
import { completarMarcador, motivoPivo, nomeDoAtor, passoPivo, polirLinhaDoTempo, semJargao, traduzirCodigoRele } from './traducao';
import { validateMapeamento } from '../iot-catalog/mapping-validation';
import type { EventoHistorico } from './historico-eventos.types';

const JARGAO = /\b(TON\w*|BI\d+|BO\d+|LoRa|lora_\w+|[Mm]odbus|ANSI|r[áa]dio)\b|\b(27|50|51|59|67|78|81|86)\s*·/;
const textos = (e: EventoHistorico) => [e.titulo, e.origem, e.etiqueta?.texto ?? '', ...e.linha_do_tempo.map((p) => p.texto), ...(e.resumo ?? []).map((r) => r.valor)];
const semJargaoEm = (evs: EventoHistorico[]) => evs.flatMap(textos).filter((t) => JARGAO.test(t));

const lucas = { id: 'u1', nome: 'Lucas Gabriel', aupus: false };
const diego = { id: 'u2', nome: 'Diego Santana', aupus: false };
const equipeAupus = { id: 'u9', nome: 'Analista Aupus', aupus: true };
const eqPivo = { id: 'p1', nome: 'Pivo 11', local: 'Fazenda', tipo: 'pivo' as const };
const eqDj = { id: 'd1', nome: 'DJ-MED', local: 'Cabine', tipo: 'disjuntor' as const };
const eqInv = { id: 'i1', nome: 'Inversor 1', local: 'UFV', tipo: 'inversor' as const };
const ctxPivo = { equipamento: eqPivo, viewerAupus: false, lamina100: 3.8, tempoVolta100h: 10, girandoAgora: null };
const t = (hhmmss: string) => new Date(`2026-12-11T${hhmmss}.000Z`);

const irr = (dir: 'Avanço' | 'Reverso', semAgua: boolean, percentual = 50) => ({
  modo: 'simples', config: { direcao: dir, percentual, lamina: null, semAgua, canhao: false, faixasCanhao: [] }, parada: { tipo: 'porVoltas', voltas: 1 },
});

describe('tradução', () => {
  it('nunca devolve texto técnico do pivô', () => {
    expect(motivoPivo('TON recusou o comando: lora_no_ack')).toBe('O pivô não respondeu ao comando');
    expect(motivoPivo('Pivô parou pela TON: Segurança atuou (BI05)')).toBe('A segurança do pivô atuou');
    expect(motivoPivo('A TON não ligou: A TON já está com uma irrigação em curso')).toBe('Já havia uma irrigação em andamento');
    expect(passoPivo('Bombeamento ON (BO01) e válvula ON — aguardando pressão (BI01)')).toBe('Bomba ligada · aguardando pressão');
    expect(passoPivo('Enviando a configuração do pivô para a TON')).toBeNull();
    expect(passoPivo('Sem confirmação do rádio, mas a TON está partindo')).toBe('O pivô confirmou depois · partindo');
    expect(passoPivo('Percentímetro 60% (ajuste do painel do pivô)')).toBe('Velocidade ajustada no painel: 60%');
  });

  it('semJargao recusa o que sobrar de técnico', () => {
    expect(semJargao('Válvula ON: TON recusou (lora_no_ack)')).not.toMatch(JARGAO);
    expect(semJargao('lora_no_ack')).toBeNull();
    expect(semJargao('Pivô parou pela TON: Queda de pressão (BI01)')).toBe('Pivô parou: Queda de pressão');
  });

  it('equipe Aupus aparece como "Equipe Aupus" para o cliente e pelo nome para a Aupus', () => {
    expect(nomeDoAtor(equipeAupus, false)).toBe('Equipe Aupus');
    expect(nomeDoAtor(equipeAupus, true)).toBe('Analista Aupus');
    expect(nomeDoAtor(lucas, false)).toBe('Lucas Gabriel');
  });

  it('dicionário do driver vale antes do padrão', () => {
    expect(traduzirCodigoRele('59')?.texto).toBe('Sobretensão');
    expect(traduzirCodigoRele('59', { '59': { texto: 'Tensão alta na rede' } })?.texto).toBe('Tensão alta na rede');
    expect(traduzirCodigoRele('x99')).toBeNull();
    expect(traduzirCodigoRele('86')?.mostrar).toBe(false);
  });
});

describe('pivô', () => {
  it('título: Irrigação/Movendo a seco · Direita/Esquerda · modo · %', () => {
    expect(tituloIrrigacao('girar_esquerda', irr('Reverso', false) as any)).toBe('Irrigação · Esquerda · 1 volta · 50%');
    expect(tituloIrrigacao('girar_direita', irr('Avanço', true) as any)).toBe('Movendo a seco · Direita · 1 volta');
    // com lâmina a 100% do pivô, mostra a lâmina (mm) no lugar do %
    expect(tituloIrrigacao('girar_esquerda', irr('Reverso', false) as any, 3.8)).toBe('Irrigação · Esquerda · 1 volta · 7,6 mm');
  });

  it('um evento por irrigação: partida + parada de outra pessoa, com resumo', () => {
    const seqs: SeqPivo[] = [
      { id: 's1', acao: 'girar_esquerda', status: 'concluida', origem: 'manual', usuario: lucas, erro: null, created_at: t('18:44:25'), finished_at: t('18:47:44'), irrigacao: irr('Reverso', false),
        passos: [{ t: '2026-12-11T18:44:28.000Z', ok: true, msg: 'Plano enviado à TON — parada: 1 volta(s)' }, { t: '2026-12-11T18:47:44.000Z', ok: true, msg: 'Pivô irrigando — a TON acompanha as paradas' }] },
      { id: 's2', acao: 'desligar', status: 'concluida', origem: 'manual', usuario: diego, erro: null, created_at: t('18:52:14'), finished_at: t('18:52:16'), irrigacao: null,
        passos: [{ t: '2026-12-11T18:52:16.000Z', ok: true, msg: 'Parada executada pela TON — Desligar pedido por Diego' }] },
    ];
    const evs = montarEventosPivo(seqs, [], ctxPivo).map((m) => m.evento);
    expect(evs).toHaveLength(1);
    const e = evs[0];
    expect(e.titulo).toBe('Irrigação · Esquerda · 1 volta · 7,6 mm');
    // cabeçalho: quem parou (NEXON-206); linha do tempo: quem ligou e quem desligou, mesmo depois de polir
    expect(e.origem).toBe('Diego Santana');
    expect(e.confirmacao).toBe('confirmado');
    expect(e.etiqueta).toEqual({ texto: 'Parado pelo operador', tom: 'neutro' });
    const polido = polirLinhaDoTempo(e);
    expect(polido.linha_do_tempo.find((p) => p.texto === 'Comando ligar')?.quem).toBe('Lucas Gabriel');
    expect(polido.linha_do_tempo.find((p) => p.texto === 'Comando desligar')?.quem).toBe('Diego Santana');
    expect(e.resumo?.map((r) => r.rotulo)).toEqual(['Duração', 'Graus percorridos', 'Lâmina']);
    // avisos de Operação (NEXON-250)
    expect(e.operacoes?.map((o) => [o.ponto, o.frase, o.quem?.nome, o.confirmado_em?.slice(11, 19)])).toEqual([
      ['cmd_ligar', 'ligar: Irrigação · Esquerda · 1 volta · 7,6 mm', 'Lucas Gabriel', '18:44:28'],
      ['est_irrigando', 'Pivô irrigando', 'Lucas Gabriel', undefined],
      ['cmd_desligar', 'desligar', 'Diego Santana', '18:52:16'],
      ['est_parado_operador', 'Pivô parado pelo operador', 'Diego Santana', undefined],
    ]);
    expect(semJargaoEm(evs)).toEqual([]);
  });

  it('parada automática nunca leva nome de pessoa', () => {
    const seqs: SeqPivo[] = [
      { id: 's1', acao: 'girar_direita', status: 'concluida', origem: 'manual', usuario: diego, erro: null, created_at: t('17:33:14'), finished_at: t('17:33:46'), irrigacao: irr('Avanço', true),
        passos: [{ t: '2026-12-11T17:33:46.000Z', ok: true, msg: 'Sem confirmação do rádio, mas a TON está partindo' }, { t: '2026-12-11T17:33:46.000Z', ok: true, msg: 'Pivô girando direita' }] },
      { id: 's2', acao: 'desligar', status: 'concluida', origem: 'parada', usuario: diego, erro: 'Pivô parou pela TON: Segurança atuou (BI05)', created_at: t('17:34:31'), finished_at: t('17:34:31'), irrigacao: null,
        passos: [{ t: '2026-12-11T17:34:31.000Z', ok: false, msg: 'Pivô parou pela TON: Segurança atuou (BI05)' }] },
    ];
    const [e] = montarEventosPivo(seqs, [], ctxPivo).map((m) => m.evento);
    expect(e.categoria).toBe('parada_automatica');
    expect(e.etiqueta?.texto).toBe('Parada automática');
    expect(e.confirmacao).toBe('confirmado_atrasado');
    const parada = e.linha_do_tempo.find((p) => p.texto.startsWith('Parada automática'));
    expect(parada?.quem).toBeUndefined();
    expect(semJargaoEm([e])).toEqual([]);
  });

  it('sem resposta = Não iniciada + Sem confirmação; parada sozinha vira evento próprio', () => {
    const seqs: SeqPivo[] = [
      { id: 's1', acao: 'girar_direita', status: 'falhou', origem: 'manual', usuario: lucas, erro: 'TON recusou o comando: lora_no_ack', created_at: t('12:00:00'), finished_at: t('12:00:40'), irrigacao: irr('Avanço', false), passos: [] },
      { id: 's2', acao: 'desligar', status: 'concluida', origem: 'parada', usuario: null, erro: 'Pivô parou pela TON: Queda de pressão (BI01)', created_at: t('14:18:37'), finished_at: t('14:18:37'), irrigacao: null, passos: [] },
    ];
    const evs = montarEventosPivo(seqs, [], ctxPivo).map((m) => m.evento);
    const naoIniciada = evs.find((e) => e.id === 'pivo:s1')!;
    expect(naoIniciada.confirmacao).toBe('sem_confirmacao');
    expect(naoIniciada.etiqueta?.texto).toBe('Não iniciada');
    expect(naoIniciada.linha_do_tempo.some((p) => p.texto === 'O pivô não respondeu ao comando' && p.tom === 'erro')).toBe(true);
    const parou = evs.find((e) => e.id === 'pivo:s2')!;
    expect(parou.origem).toBe('Sistema');
    expect(parou.etiqueta?.texto).toBe('Parada automática');
  });

  it('agendamento: origem "Agendamento de Fulano"', () => {
    const seqs: SeqPivo[] = [{ id: 's1', acao: 'girar_direita', status: 'executando', origem: 'agendada', usuario: lucas, erro: null, created_at: t('10:00:00'), finished_at: null, irrigacao: irr('Avanço', false), passos: [] }];
    const [e] = montarEventosPivo(seqs, [], ctxPivo).map((m) => m.evento);
    expect(e.origem).toBe('Agendamento de Lucas Gabriel');
    expect(e.etiqueta?.texto).toBe('Em andamento');
  });
});

describe('cabine (disjuntor)', () => {
  const ctx = { equipamento: eqDj, viewerAupus: false, temPosicao: true, dicionario: null };
  const cmd = (id: string, hh: string, sem: string, status = 'ok', usuario = lucas): CmdDisjuntor => ({ id, created_at: t(hh), status, semantico: sem, mensagem: sem, usuario });

  it('confirmação = retorno de posição; reenvio agrupado em um evento', () => {
    const evs = montarEventosDisjuntor(
      [cmd('c1', '12:16:00', 'DJ-MED · Fechar', 'timeout'), cmd('c2', '12:16:30', 'DJ-MED · Fechar', 'ok')],
      [{ em: t('12:16:40'), fechado: true }],
      [], [], ctx,
    );
    expect(evs).toHaveLength(1);
    expect(evs[0].titulo).toBe('Fechar disjuntor');
    expect(evs[0].confirmacao).toBe('confirmado');
    expect(evs[0].linha_do_tempo.some((p) => /reenviado/.test(p.texto))).toBe(true);
  });

  it('Fechar e Reset recusados pelo intertravamento (NEXON-217): evento próprio, com o motivo', () => {
    const m = (x: string) => `DJ-MED · Fechar: ${x}`;
    const evs = montarEventosDisjuntor(
      [
        { ...cmd('b1', '11:35:26', 'DJ-MED · Fechar', 'bloqueado'), mensagem: m('Proteção atuada no relé (59): fechamento bloqueado. Normalize a condição e faça o reset no painel antes de fechar.') },
        { ...cmd('b2', '11:35:40', 'DJ-MED · Fechar', 'bloqueado'), mensagem: m('86 bloqueado: fechamento bloqueado até o reset do relé no painel.') },
        { ...cmd('b3', '11:36:25', 'DJ-MED · Reset', 'bloqueado'), mensagem: 'DJ-MED · Reset: Reset remoto do relé bloqueado por segurança até a validação em bancada e em campo. Faça o reset no painel do relé.' },
      ],
      [{ em: t('11:00:00'), fechado: false }], [], [], ctx,
    );
    expect(evs.find((e) => e.id === 'dj:b1')?.etiqueta?.texto).toBe('Não executado · Proteção atuada (59)');
    expect(evs.find((e) => e.id === 'dj:b2')?.etiqueta?.texto).toBe('Não executado · 86 bloqueado');
    expect(evs.find((e) => e.id === 'dj:b3')?.etiqueta?.texto).toBe('Não executado · Reset remoto bloqueado por segurança');
    expect(evs.find((e) => e.id === 'dj:b1')?.linha_do_tempo.some((p) => /reenviado/.test(p.texto))).toBe(false);
  });

  it('troca da chave Local/Remoto vira evento com a hora da troca', () => {
    const evs = montarEventosDisjuntor([], [], [], [], {
      ...ctx,
      modos: [
        { em: t('16:15:56'), modo: 'Local', anterior: 'Remoto' },
        { em: t('16:16:20'), modo: 'Remoto', anterior: 'Local' },
      ],
    });
    expect(evs.map((e) => e.titulo)).toEqual(['Comando passou para Remoto', 'Comando passou para Local']);
    expect(evs[1].em).toBe(t('16:15:56').toISOString());
    expect(evs[1].marcador).toBe('alerta');
    expect(evs[1].linha_do_tempo[0].texto).toContain('Remoto → Local');
  });

  it('ack sem mudar de posição = "Disjuntor não mudou de posição"', () => {
    const evs = montarEventosDisjuntor([cmd('c1', '12:00:00', 'DJ-MED · Fechar')], [{ em: t('11:00:00'), fechado: false }], [], [], ctx);
    const e = evs.find((x) => x.id === 'dj:c1')!;
    expect(e.confirmacao).toBe('sem_confirmacao');
    expect(e.etiqueta?.texto).toBe('Disjuntor não mudou de posição');
  });

  it('abertura com proteção = TRIP com motivo traduzido (NEXON-219)', () => {
    const evs = montarEventosDisjuntor(
      [cmd('r1', '12:14:43', 'DJ-MED · Reset')],
      [{ em: t('10:24:02'), fechado: false }],
      [
        { id: 'a1', em: t('10:24:44'), codigo: '78', fases: [], normalizado_em: t('12:14:58') },
        { id: 'a2', em: t('10:24:44'), codigo: '86', fases: [], normalizado_em: t('12:14:58') },
        { id: 'a3', em: t('10:24:44'), codigo: '86_painel', fases: [], normalizado_em: t('12:14:58') },
      ],
      [], ctx,
    );
    const desl = evs.find((e) => e.categoria === 'parada_automatica')!;
    expect(desl.titulo).toBe('TRIP · Salto vetorial (78)');
    expect(desl.marcador).toBe('erro');
    expect(desl.origem).toBe('Proteção do relé');
    expect(desl.etiqueta?.tom).toBe('ok');
    const rearme = evs.find((e) => e.id === 'dj:r1')!;
    expect(rearme.titulo).toBe('Rearme da proteção');
    expect(rearme.confirmacao).toBe('confirmado');
    expect(semJargaoEm(evs)).toEqual([]);
  });

  it('abertura sem comando nem proteção = "Disjuntor aberto no painel"; falta de energia = Concessionária', () => {
    const evs = montarEventosDisjuntor([], [{ em: t('14:29:16'), fechado: false }, { em: t('16:00:00'), fechado: false }], [],
      [{ id: 'f1', inicio: t('15:58:00'), fim: t('16:40:00'), protocolo: '123', chamado: null }], ctx);
    expect(evs.find((e) => e.titulo === 'Disjuntor aberto no painel')?.origem).toBe('Painel local');
    const falta = evs.find((e) => e.id === 'falta:f1')!;
    expect(falta.origem).toBe('Concessionária');
    expect(falta.etiqueta?.texto).toBe('Energia voltou · 42 min');
    expect(falta.linha_do_tempo.some((p) => p.texto === 'Disjuntor abriu')).toBe(true);
    expect(evs.filter((e) => e.categoria === 'painel')).toHaveLength(1);
  });

  it('marcador: fechou = ok, trip = erro, falta de energia = alerta, abertura no painel = neutro', () => {
    const evs = montarEventosDisjuntor(
      [cmd('c1', '12:16:00', 'DJ-MED · Fechar'), cmd('c2', '13:00:00', 'DJ-MED · Abrir')],
      [{ em: t('12:16:10'), fechado: true }, { em: t('13:00:05'), fechado: false }, { em: t('14:00:00'), fechado: false }, { em: t('14:30:00'), fechado: true }],
      [],
      [{ id: 'f1', inicio: t('15:58:00'), fim: null, protocolo: '987654', chamado: { id: 'ch1', numero: 7, titulo: null, status: 'ABERTO', protocolo: null } }],
      ctx,
    );
    expect(evs.find((e) => e.id === 'dj:c1')!.marcador).toBe('ok');
    expect(evs.find((e) => e.id === 'dj:c2')!.marcador).toBe('neutro');
    expect(evs.find((e) => e.titulo === 'Disjuntor fechado no painel')!.marcador).toBe('ok');
    expect(evs.find((e) => e.titulo === 'Disjuntor aberto no painel')!.marcador).toBe('neutro');
    const falta = evs.find((e) => e.id === 'falta:f1')!;
    expect(falta.marcador).toBe('alerta');
    expect(falta.chamado?.protocolo).toBe('987654');
    // sem leitura de posição: Fechar confirmado pelo relé também é verde
    const [semPos] = montarEventosDisjuntor([cmd('c3', '12:00:00', 'DJ-MED · Fechar')], [], [], [], { ...ctx, temPosicao: false });
    expect(semPos.marcador).toBe('ok');
  });

  it('título do trip: primeira proteção + «+N»; sem proteção traduzida = «TRIP»', () => {
    const p = (codigo: string, fases: string[] = []) => ({ id: codigo, em: t('10:00:00'), codigo, fases, normalizado_em: null });
    expect(tituloTrip([p('59', ['A'])], null)).toBe('TRIP · Sobretensão (59)');
    expect(tituloTrip([p('59'), p('27'), p('86_painel')], null)).toBe('TRIP · Sobretensão (59) +1');
    expect(tituloTrip([p('zz9')], null)).toBe('TRIP');
  });

  it('trip do SOE: abertura sem proteção vira «TRIP»; proteção sem abertura + trip vira trip; sobra vira evento', () => {
    const evs = montarEventosDisjuntor(
      [],
      [{ em: t('10:00:05'), fechado: false }],
      [{ id: 'pr1', em: t('11:00:00'), codigo: '59', fases: ['A'], normalizado_em: null }],
      [],
      { ...ctx, tripsSoe: [{ id: 's1', em: t('10:00:00') }, { id: 's2', em: t('11:00:02') }, { id: 's3', em: t('12:00:00') }] },
    );
    expect(evs.find((e) => e.id === 'trip:s1')!.titulo).toBe('TRIP');
    const prot = evs.find((e) => e.id === 'prot:pr1')!;
    expect(prot.titulo).toBe('TRIP · Sobretensão (59)');
    expect(prot.categoria).toBe('parada_automatica');
    expect(evs.find((e) => e.id === 'trip:s3')!.marcador).toBe('erro');
    expect(evs.filter((e) => e.categoria === 'parada_automatica')).toHaveLength(3);
    expect(semJargaoEm(evs)).toEqual([]);
  });

  it('oscilografia: pelo log do trip, senão a do DJ a ±2 min; proteção sem trip continua «Proteção do relé atuou»', () => {
    const evs = montarEventosDisjuntor(
      [],
      [{ em: t('10:00:05'), fechado: false }, { em: t('12:00:00'), fechado: false }],
      [
        { id: 'pr1', em: t('10:00:00'), codigo: '59', fases: [], normalizado_em: null },
        { id: 'pr2', em: t('15:00:00'), codigo: '27', fases: [], normalizado_em: null },
      ],
      [],
      {
        ...ctx,
        oscilografias: [
          { id: 'o-hora', log_mqtt_id: null, disparo_em: t('12:01:30') },
          { id: 'o-log', log_mqtt_id: 'pr1', disparo_em: t('09:30:00') },
          { id: 'o-longe', log_mqtt_id: null, disparo_em: t('15:10:00') },
        ],
      },
    );
    expect(evs.find((e) => e.id === 'prot:pr1')!.oscilografia_id).toBe('o-log');
    expect(evs.find((e) => e.titulo === 'Disjuntor aberto no painel')!.oscilografia_id).toBe('o-hora');
    const alarme = evs.find((e) => e.id === 'prot:pr2')!;
    expect(alarme.titulo).toBe('Proteção do relé atuou · Subtensão (27)');
    expect(alarme.marcador).toBe('erro');
    expect(alarme.oscilografia_id).toBeNull();
  });

  it('código sem tradução: texto genérico', () => {
    // NEXON-212: proteção atuada leva o número ANSI; texto do driver com o número não duplica
    expect(motivoProtecoes([{ id: 'p', em: t('10:00:00'), codigo: '59', fases: ['A', 'B'], normalizado_em: null }], null).texto).toBe('Sobretensão (59) nas fases A e B');
    expect(motivoProtecoes([{ id: 'p', em: t('10:00:00'), codigo: '78', fases: [], normalizado_em: null }], null).texto).toBe('Salto vetorial (78)');
    expect(motivoProtecoes([{ id: 'p', em: t('10:00:00'), codigo: '59', fases: [], normalizado_em: null }], { '59': { texto: 'Tensão alta (59)' } }).texto).toBe('Tensão alta (59)');
    expect(motivoProtecoes([{ id: 'x', em: t('10:00:00'), codigo: 'zz9', fases: [], normalizado_em: null }], null)).toEqual({ texto: 'Evento do relé sem descrição', semTraducao: true, painel: false });
  });
});

describe('inversor', () => {
  it('ajuste mostra antes → depois', () => {
    expect(partesAjuste('Inversor 1 · Limite de potência = 80 %', 'Inversor 1')).toEqual({ rotulo: 'Limite de potência', valor: '80 %' });
    const base = { status: 'ok', mensagem: '', usuario: lucas };
    const evs = montarEventosInversor([
      { ...base, id: 'c1', created_at: t('10:00:00'), semantico: 'Inversor 1 · Limite de potência = 100 %', tecnico: 'setpoint inv@1/sp_p=1000' },
      { ...base, id: 'c2', created_at: t('11:00:00'), semantico: 'Inversor 1 · Limite de potência = 80 %', tecnico: 'setpoint inv@1/sp_p=800' },
    ], [], { equipamento: eqInv, viewerAupus: false });
    expect(evs[0].titulo).toBe('Limite de potência · 100 % → 80 %');
    expect(evs[0].confirmacao).toBe('confirmado');
  });

  it('falha mostra criticidade e chamado', () => {
    const [e] = montarEventosInversor([], [{ ini: t('10:00:00'), fim: t('11:30:00'), tipo: 'falha', perdaKwh: null, perdaReais: null, chamado: { id: 'ch', numero: 42, titulo: null, status: null, protocolo: null } }], { equipamento: eqInv, viewerAupus: false });
    expect(e.titulo).toBe('Falha no inversor');
    expect(e.criticidade).toBe('alta');
    expect(e.origem).toBe('Alarme do inversor');
    expect(e.linha_do_tempo.some((p) => p.texto === 'Chamado aberto nº 42')).toBe(true);
  });
});

describe('alarmes', () => {
  it('o mesmo "sem comunicação" repetido todo dia vira uma linha', () => {
    const snap = { origem: 'comunicacao', desde: '2026-06-10T21:09:44.000Z', volta_em: null };
    const evs = montarEventosAlertas([
      { id: 'a', created_at: t('11:00:00'), severidade: 'ALTA', mensagem: 'Inversor 1 sem comunicação', snapshot: snap, resolvido_em: null, regra_nome: null },
      { id: 'b', created_at: new Date('2026-12-10T11:00:00Z'), severidade: 'ALTA', mensagem: 'Inversor 1 sem comunicação', snapshot: snap, resolvido_em: null, regra_nome: null },
    ], eqInv, 'Alarme do inversor');
    expect(evs).toHaveLength(1);
    expect(evs[0].titulo).toBe('Sem comunicação');
  });
});

describe('validação do dicionário no driver', () => {
  it('aceita o formato e recusa tipo inválido', () => {
    expect(validateMapeamento({ eventos_rele: { '59': { texto: 'Sobretensão', tipo: 'protecao', mostrar: true } } })).toEqual([]);
    expect(validateMapeamento({ eventos_rele: { '59': { tipo: 'outro' } } }).length).toBe(1);
    expect(validateMapeamento({ eventos_rele: [] }).length).toBe(1);
  });
});

describe('marcador padrão', () => {
  it('parada automática = erro, energia = alerta, selo de erro = erro (menos comando recusado), resto neutro', () => {
    const ev = (categoria: string, tom: string | null, marcador: 'erro' | 'ok' | 'alerta' | 'neutro' = 'neutro') => ({ categoria, marcador, etiqueta: tom ? { tom } : null });
    expect(completarMarcador(ev('parada_automatica', null)).marcador).toBe('erro');
    expect(completarMarcador(ev('energia', 'ok')).marcador).toBe('alerta');
    expect(completarMarcador(ev('comando', 'erro')).marcador).toBe('neutro');
    expect(completarMarcador(ev('alarme', 'erro')).marcador).toBe('erro');
    expect(completarMarcador(ev('comunicacao', 'alerta')).marcador).toBe('neutro');
    expect(completarMarcador(ev('comando', 'erro', 'ok')).marcador).toBe('ok');
  });
});

describe('linha do tempo sem repetição', () => {
  it('tira "por" igual à origem, recebido duplicado e passo repetido', () => {
    const ev = polirLinhaDoTempo({
      origem: 'Diego',
      linha_do_tempo: [
        { em: '2026-12-11T10:00:00Z', texto: 'Comando enviado', quem: 'Diego' },
        { em: '2026-12-11T10:00:01Z', texto: 'Pivô parado' },
        { em: '2026-12-11T10:00:05Z', texto: 'O pivô confirmou depois · partindo' },
        { em: '2026-12-11T10:00:06Z', texto: 'Pivô recebeu o comando' },
        { em: '2026-12-11T10:05:00Z', texto: 'Comando de parada', quem: 'Lucas' },
        { em: '2026-12-11T10:05:02Z', texto: 'Pivô parado' },
      ],
    });
    expect(polirLinhaDoTempo({ origem: 'x', confirmacao: 'confirmado_atrasado', linha_do_tempo: [] }).confirmacao).toBe('confirmado');
    expect(ev.linha_do_tempo.map((p) => [p.texto, p.quem ?? null])).toEqual([
      ['Comando enviado', null],
      ['O pivô confirmou depois · partindo', null],
      ['Comando de parada', 'Lucas'],
      ['Pivô parado', null],
    ]);
  });
});
