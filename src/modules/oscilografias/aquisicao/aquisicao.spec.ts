import { EventEmitter } from 'events';
import { mesclarConfig, pextronUrp6000 } from '../drivers';
import { OscilografiaAquisicaoService, AlvoRele } from './aquisicao.service';
import { DetectorTrip, temBandeirola } from './gatilho';
import { MontadorBloco, mensagemErroTon } from './montador';

const hex = (vals: number[]) => vals.map((v) => v.toString(16).padStart(4, '0').toUpperCase()).join('');

describe('MontadorBloco', () => {
  it('remonta fora de ordem e lista o que falta', () => {
    const m = new MontadorBloco(100, 10);
    m.aplicar(106, hex([6, 7, 8, 9]));
    m.aplicar(100, hex([0, 1]));
    expect(m.aplicar(99, hex([5, 5]))).toBe(0); // metade fora do bloco: recusado inteiro
    expect(m.aplicar(100, hex([9, 9, 2]))).toBe(0); // diverge do que já chegou: recusado
    expect(m.recusados).toBe(2);
    expect(m.faltando()).toEqual([{ start: 102, count: 4 }]);
    expect(m.completo()).toBe(false);
    m.aplicar(102, hex([2, 3, 4, 5]));
    expect(m.completo()).toBe(true);
    expect(Array.from(m.regs)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('erro da TON vira frase em pt-BR', () => {
    expect(mensagemErroTon('unknown_cmd')).toMatch(/firmware antigo/);
    expect(mensagemErroTon('ocupado')).toMatch(/já está baixando/);
  });
});

describe('DetectorTrip', () => {
  it('bandeirola 0→1 dispara; 1ª leitura só vira referência', () => {
    const d = new DetectorTrip();
    expect(d.avaliar('R', { f59a: 1, f86: 1 })).toEqual([]); // já estava em pé quando a API subiu
    expect(d.avaliar('R', { f59a: 0, f59b: 0, f86: 0 })).toEqual([]);
    expect(d.avaliar('R', { f59a: 1, f59b: 1, f86: 1, ia: 3 })).toEqual([{ tipo: 'bandeirola', codigo: '59', fases: 'AB' }]);
    expect(d.avaliar('R', { f59a: 1, f59b: 1, f86: 1 })).toEqual([]);
  });

  it('DJ fechado → aberto acusa abertura', () => {
    const d = new DetectorTrip();
    const campos = { aberto: 'dj_aberto', fechado: 'dj_fechado' };
    expect(d.avaliar('R', { f27a: 0, dj_fechado: 1 }, campos)).toEqual([]);
    expect(d.avaliar('R', { f27a: 0, ia: 1 }, campos)).toEqual([]); // sem posição na mensagem
    expect(d.avaliar('R', { f27a: 0, dj_fechado: 0 }, campos)).toEqual([{ tipo: 'abertura' }]);
    expect(d.avaliar('R', { f27a: 0, dj_fechado: 0 }, campos)).toEqual([]);
  });

  it('só olha telemetria de relé', () => {
    expect(temBandeirola({ ia: 1, va: 2 })).toBe(false);
    expect(temBandeirola({ fba: 0 })).toBe(true);
  });
});

/** TON de mentira: responde ack e manda o bloco em pedaços (opcionalmente perdendo um). */
class TonFake extends EventEmitter {
  enviados: any[] = [];
  perderUmaVez = new Set<number>();
  ackErro: string | null = null;
  /** Quantas vezes o próximo mbbloco recebe ack `ocupado`. */
  ocupadoVezes = 0;
  /** Não responde nenhum pedaço (TON muda). */
  muda = false;
  /** Outra TON responde com o mesmo cmd_id e lixo antes da verdadeira. */
  intrusa = false;
  respErro: string | null = null;
  memoria = new Map<number, number>();
  isConnected() { return true; }
  assinarRespostas = jest.fn();
  async publishCommand(topico: string, cmd: any, opts: { cmdId?: string } = {}) {
    this.enviados.push(cmd);
    const cmd_id = opts.cmdId ?? 'x';
    const topic = `${topico}/cmd/resp`;
    if (this.ackErro) return { cmd_id, status: 'error', msg: this.ackErro, ts: 0 };
    if (cmd.mbbloco && this.ocupadoVezes > 0) {
      this.ocupadoVezes--;
      return { cmd_id, status: 'error', msg: 'ocupado', ts: 0 };
    }
    if (cmd.mbbloco && !this.muda) {
      const { start, count, por_msg } = cmd.mbbloco;
      setImmediate(() => {
        if (this.respErro) return this.emit('cmd_resp', { topic, dados: { cmd_id, erro: this.respErro } });
        if (this.intrusa) {
          const n = Math.min(por_msg, count);
          this.emit('cmd_resp', { topic: 'OUTRA/TON/cmd/resp', dados: { cmd_id, start, count: n, hex: hex(Array(n).fill(0xbeef)), fim: false } });
          this.emit('cmd_resp', { topic: 'OUTRA/TON/cmd/resp', dados: { cmd_id, erro: 'modbus_falhou' } });
        }
        for (let s = start; s < start + count; s += por_msg) {
          const n = Math.min(por_msg, start + count - s);
          const fim = s + n >= start + count;
          if (this.perderUmaVez.delete(s) && !fim) continue;
          const vals = Array.from({ length: n }, (_, i) => this.memoria.get(s + i) ?? 0);
          this.emit('cmd_resp', { topic, dados: { cmd_id, start: s, count: n, hex: hex(vals), fim } });
        }
      });
    }
    return { cmd_id, status: 'ok', msg: '', ts: 0 };
  }
}

function montar(cfgExtra: Record<string, unknown> = {}) {
  const ton = new TonFake();
  const osc = {
    criarBaixando: jest.fn().mockResolvedValue({ id: 'OSC1' }),
    atualizarProgresso: jest.fn().mockResolvedValue(undefined),
    concluir: jest.fn().mockResolvedValue(undefined),
    falhar: jest.fn().mockResolvedValue(undefined),
    existeRecente: jest.fn().mockResolvedValue(false),
  };
  const prisma = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(0) };
  const svc = new OscilografiaAquisicaoService(prisma as any, ton as any, osc as any);
  svc.esperaOcupadoMs = 5;
  svc.onModuleInit();
  const alvo: AlvoRele = {
    djId: 'DJ1', releEquipId: 'REL1', deviceNome: 'RELE1', deviceAddr: 1, tonTopico: 'AUPUS/TON4', tonNome: 'TON4',
    catalogId: 'pextron-urp6000', driver: pextronUrp6000, cfg: mesclarConfig(pextronUrp6000, { espera_selecao_ms: 0, ...cfgExtra }),
  };
  jest.spyOn(svc, 'resolverAlvo').mockResolvedValue(alvo);
  return { ton, osc, svc, prisma };
}

const esperar = async (fn: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout no teste');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('OscilografiaAquisicaoService', () => {
  it('quantidade → seleção → bloco (com releitura do que faltou) → driver → concluir', async () => {
    const { ton, osc, svc } = montar();
    ton.memoria.set(785, 3);
    for (let i = 0; i < 768; i++) ton.memoria.set(35000 + i * 16 + 11, 1 << 6); // 52 fechado
    ton.perderUmaVez.add(35000 + 256); // 2ª mensagem some na 1ª rodada

    const r = await svc.solicitar('DJ1', 'manual', { id: 'U1' });
    expect(r).toEqual({ id: 'OSC1', status: 'baixando' });
    await esperar(() => osc.concluir.mock.calls.length > 0 || osc.falhar.mock.calls.length > 0);
    expect(osc.falhar).not.toHaveBeenCalled();

    expect(ton.enviados[0]).toEqual({ device: 'RELE1', addr: 1, mbbloco: { fn: 3, start: 785, count: 1, por_msg: 256 } });
    expect(ton.enviados[1]).toEqual({ device: 'RELE1', addr: 1, mbescreve: { reg: 796, valor: 2 } });
    expect(ton.enviados[2].mbbloco).toEqual({ fn: 3, start: 35000, count: 12288, por_msg: 256 });
    expect(ton.enviados[3].mbbloco).toEqual({ fn: 3, start: 35256, count: 256, por_msg: 256 }); // releitura
    expect(osc.criarBaixando).toHaveBeenCalledWith(expect.objectContaining({ equipamentoId: 'DJ1', releId: 'REL1', origem: 'manual', driver: 'pextron-urp6000' }));
    const dados = osc.concluir.mock.calls[0][1];
    expect(dados.analogicos).toHaveLength(7);
    expect(dados.digitais.find((d: any) => d.id === '52').amostras.every((v: number) => v === 1)).toBe(true);
    expect(osc.atualizarProgresso).toHaveBeenCalled();
  });

  it('firmware antigo (ack unknown_cmd) → erro claro', async () => {
    const { ton, osc, svc } = montar();
    ton.ackErro = 'unknown_cmd';
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.falhar.mock.calls.length > 0);
    expect(osc.falhar.mock.calls[0][1]).toMatch(/firmware antigo/);
  });

  it('relé sem oscilografia gravada → erro', async () => {
    const { osc, svc } = montar();
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.falhar.mock.calls.length > 0);
    expect(osc.falhar.mock.calls[0][1]).toMatch(/não tem oscilografia/);
  });

  it('erro Modbus da TON no meio da leitura → falhar', async () => {
    const { ton, osc, svc } = montar();
    ton.respErro = 'modbus_falhou';
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.falhar.mock.calls.length > 0);
    expect(osc.falhar.mock.calls[0][1]).toMatch(/parou de responder/);
  });

  it('automática não repete o mesmo DJ em 2 min; manual sim', async () => {
    const { osc, svc } = montar();
    osc.existeRecente.mockResolvedValue(true);
    await expect(svc.solicitar('DJ1', 'bandeirola', null)).rejects.toThrow(/últimos 2 minutos/);
    await expect(svc.solicitar('DJ1', 'manual', null)).resolves.toEqual({ id: 'OSC1', status: 'baixando' });
    await esperar(() => osc.falhar.mock.calls.length > 0);
  });

  const comOscilografia = (ton: TonFake) => {
    ton.memoria.set(785, 3);
    for (let i = 0; i < 768; i++) ton.memoria.set(35000 + i * 16 + 11, 1 << 6);
  };

  it('resposta de outra TON com o mesmo cmd_id é ignorada', async () => {
    const { ton, osc, svc } = montar();
    comOscilografia(ton);
    ton.intrusa = true;
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.concluir.mock.calls.length > 0 || osc.falhar.mock.calls.length > 0);
    expect(osc.falhar).not.toHaveBeenCalled();
    const dados = osc.concluir.mock.calls[0][1];
    expect(dados.digitais.find((d: any) => d.id === '52').amostras.every((v: number) => v === 1)).toBe(true);
  });

  it('manual de novo no mesmo DJ antes de 1 min → 429 em pt-BR', async () => {
    const { osc, svc } = montar();
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.falhar.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 10));
    const e = await svc.solicitar('DJ1', 'manual', null).catch((x) => x);
    expect(e.getStatus?.()).toBe(429);
    expect(e.message).toBe('Aguarde um minuto para baixar outra oscilografia deste disjuntor.');
    expect(osc.criarBaixando).toHaveBeenCalledTimes(1);
  });

  it('dois pedidos juntos no mesmo DJ viram uma aquisição só', async () => {
    const { ton, osc, svc } = montar();
    comOscilografia(ton);
    const [a, b] = await Promise.all([svc.solicitar('DJ1', 'manual', null), svc.solicitar('DJ1', 'manual', null)]);
    expect(a.id).toBe('OSC1');
    expect(b.id).toBe('OSC1');
    expect(osc.criarBaixando).toHaveBeenCalledTimes(1);
    await esperar(() => osc.concluir.mock.calls.length > 0);
  });

  it('TON ocupada (ack) → espera e tenta de novo', async () => {
    const { ton, osc, svc } = montar();
    comOscilografia(ton);
    ton.ocupadoVezes = 2;
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.concluir.mock.calls.length > 0 || osc.falhar.mock.calls.length > 0);
    expect(osc.falhar).not.toHaveBeenCalled();
    expect(ton.enviados.filter((c) => c.mbbloco?.start === 785)).toHaveLength(3);
  });

  it('ocupado mais de 5 vezes → falha', async () => {
    const { ton, osc, svc } = montar();
    ton.ocupadoVezes = 99;
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.falhar.mock.calls.length > 0);
    expect(osc.falhar.mock.calls[0][1]).toMatch(/já está baixando/);
    expect(ton.enviados).toHaveLength(6);
  });

  it('seleção fora da lista branca efetiva → não escreve e falha', async () => {
    const { ton, osc, svc } = montar({ regs_escrita: [{ reg: 796, min: 0, max: 1 }] });
    comOscilografia(ton); // mais nova = índice 2
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.falhar.mock.calls.length > 0);
    expect(osc.falhar.mock.calls[0][1]).toMatch(/fora da lista branca/);
    expect(ton.enviados.some((c) => c.mbescreve)).toBe(false);
  });

  it('prazo estourado: marca erro, aborta a espera e só então solta a fila da TON', async () => {
    const { ton, osc, svc } = montar();
    ton.muda = true;
    svc.prazoTotalMs = 30;
    await svc.solicitar('DJ1', 'manual', null);
    await esperar(() => osc.falhar.mock.calls.length > 0);
    expect(osc.falhar.mock.calls[0][1]).toMatch(/Tempo esgotado/);
    await esperar(() => (svc as any).filaPorTon.size === 0);
    expect((svc as any).emCurso.size).toBe(0);
  });

  it('na subida marca como erro o que ficou em baixando; sem a tabela fica quieto', async () => {
    const { svc, prisma } = montar();
    const sql = prisma.$executeRaw.mock.calls[0];
    expect(sql[0].join('?')).toMatch(/status = 'erro'.*status = 'baixando' AND updated_at < now\(\) - make_interval/s);
    expect(sql).toContain('A API reiniciou durante a leitura; baixe de novo.');
    expect(sql).toContain(2);
    prisma.$executeRaw.mockRejectedValueOnce(new Error('relation "oscilografias" does not exist'));
    await expect(svc.varrerPresas(3, 'x')).resolves.toBe(0);
    svc.onModuleDestroy();
  });
});
