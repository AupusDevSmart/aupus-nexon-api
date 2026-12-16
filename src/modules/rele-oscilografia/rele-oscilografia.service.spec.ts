import { ReleOscilografiaService } from './rele-oscilografia.service';

/**
 * Fluxo do download: lista → linhas pendentes → "osc ler" uma por vez → pedaços → fim (soma) →
 * pedaço perdido é pedido de novo só na faixa que faltou → grava o bruto. E a memória que girou
 * (idx mudou de gravação entre a lista e o download) não sobrescreve a linha errada.
 */

const REGS = 960; // janela pequena no teste (2 mensagens de 480)
const CAR_A = Date.UTC(2026, 11, 13, 14, 32, 17, 427);
const CAR_B = Date.UTC(2026, 11, 5, 14, 32, 18, 0);

function janela(carimbo: number, semente: number): Buffer {
  const b = Buffer.alloc(REGS * 2);
  for (let i = 0; i < REGS; i++) b.writeUInt16BE((i * 7 + semente) & 0xffff, i * 2);
  b.writeUInt16BE(carimbo % 0x10000, 0);
  b.writeUInt16BE(Math.floor(carimbo / 0x10000) % 0x10000, 2);
  b.writeUInt16BE(Math.floor(carimbo / 0x100000000), 4);
  return b;
}
const hexDe = (b: Buffer, off: number, n: number) => b.subarray(off * 2, (off + n) * 2).toString('hex');
const soma = (b: Buffer, off: number, fim: number) => { let s = 0; for (let i = off; i < fim; i++) s = (s + b.readUInt16BE(i * 2)) >>> 0; return s; };

function montar() {
  const linhas = new Map<string, any>();
  let seq = 0;
  const prisma: any = {
    $queryRaw: jest.fn(async (s: TemplateStringsArray, ...v: any[]) => {
      const q = s.join('?');
      if (q.includes('SELECT 1 AS n FROM logs_mqtt')) return prisma.semTrip ? [] : [{ n: 1 }];
      if (q.includes('SELECT 1 AS n FROM equipamentos_dados')) return prisma.djJaAberto ? [] : [{ n: 1 }];
      if (q.includes('INSERT INTO rele_oscilografias')) {
        const car = Number(v[6]);
        let r = [...linhas.values()].find((x) => x.carimbo === car);
        if (!r) { r = { id: `os${++seq}`, carimbo: car, idx: v[8], regs: v[9], status: 'pendente', tentativas: 0 }; linhas.set(r.id, r); }
        else r.idx = v[8];
        return [{ id: r.id, status: r.status, tentativas: r.tentativas }];
      }
      if (q.includes('SELECT TRIM(id) AS id, status, ts_inicio')) {
        const r = [...linhas.values()].find((x) => x.carimbo === Number(v[2]));
        return r ? [{ id: r.id, status: r.status, ts_inicio: null, vista_em: null, analisada_em: null, criada: true }] : [];
      }
      if (q.includes('SELECT idx, carimbo, regs, status FROM rele_oscilografias')) {
        const r = linhas.get(v[0]);
        return r ? [{ idx: r.idx, carimbo: BigInt(r.carimbo), regs: r.regs, status: r.status }] : [];
      }
      return [];
    }),
    $executeRaw: jest.fn(async (s: TemplateStringsArray, ...v: any[]) => {
      const q = s.join('?');
      if (q.includes("AND status = 'erro'")) { for (const r of linhas.values()) if (r.status === 'erro') Object.assign(r, { status: 'pendente', tentativas: 0 }); }
      else if (q.includes("SET status = 'baixando'")) { const r = linhas.get(v[0]); r.status = 'baixando'; r.tentativas++; }
      else if (q.includes("SET status = 'completa', dados")) { const r = linhas.get(v[2]); r.status = 'completa'; r.dados = v[0]; }
      else if (q.includes("SET status = 'pendente'") && q.includes("status = 'baixando'")) { const r = linhas.get(v[0]); if (r?.status === 'baixando') r.status = 'pendente'; }
      else if (q.includes('INSERT INTO rele_oscilografias')) {
        const car = Number(v[6]);
        const r = [...linhas.values()].find((x) => x.carimbo === car) ?? { id: `os${++seq}`, carimbo: car };
        Object.assign(r, { status: 'completa', dados: v[10], idx: v[8] }); linhas.set(r.id, r);
      }
      return 1;
    }),
  };
  const comandos: string[] = [];
  let job = 0;
  const cmd: any = { comandoTon: jest.fn(async (p: any) => { comandos.push(p.cmd); return { status: 'ok', msg: p.cmd.startsWith('osc lista') ? `osc_lista_iniciada ${++job}` : `osc_ler_iniciada ${++job}`, latency_ms: 5 }; }) };
  const mqtt: any = { setOscHook: jest.fn(), isConnected: () => true };
  const scope: any = { assertEntityInScope: jest.fn(async () => undefined) };
  const svc = new ReleOscilografiaService(prisma, scope, mqtt, cmd);
  const rele = { releId: 'rele-1', djId: 'dj-1', nome: 'Rele', dev: 'Rele', addr: 1, catalogId: 'pextron-urp6000', tonId: 'ton-1', tonNome: 'TON1_RELE', cfg: { regs: REGS } };
  jest.spyOn(svc as any, 'resolver').mockResolvedValue(rele);
  jest.spyOn(svc as any, 'releDaMensagem').mockResolvedValue(rele);
  const tick = () => new Promise((r) => setImmediate(r));
  const enviar = (d: any) => svc.receber('ton-1', { dev: 'Rele', addr: 1, ...d });
  return { svc, linhas, comandos, enviar, tick, ultimoJob: () => job, cmd, rele, prisma };
}

const itemDe = (idx: number, c: number) => [idx, 1, c % 0x10000, Math.floor(c / 0x10000) % 0x10000, Math.floor(c / 0x100000000)];

describe('oscilografia — fluxo do download', () => {
  it('lista → baixa as duas novas; pedaço perdido é pedido de novo só na faixa que faltou', async () => {
    const m = montar();
    const A = janela(CAR_A, 1), B = janela(CAR_B, 2);
    const p = m.svc.baixarDoRele('dj-1');
    await m.tick();
    expect(m.comandos).toEqual(['osc lista 1']);
    await m.enviar({ osc: 'lista', job: 1, qtd: 2, hab: 256, trip: 0, part: 0, itens: [itemDe(0, CAR_A), itemDe(1, CAR_B), [2, 1, 0, 0, 0]] });
    await expect(p).resolves.toMatchObject({ iniciado: true, na_memoria: 2 });
    await m.tick();
    expect(m.comandos[1]).toBe('osc ler 1 0');

    // 1ª rodada: o 2º pedaço (480..959) se perde
    await m.enviar({ osc: 'inicio', job: m.ultimoJob(), idx: 0, off: 0, fim: REGS });
    await m.enviar({ osc: 'dados', job: m.ultimoJob(), idx: 0, off: 0, n: 480, hex: hexDe(A, 0, 480) });
    await m.enviar({ osc: 'fim', job: m.ultimoJob(), idx: 0, off: 0, fim: REGS, soma: soma(A, 0, REGS) });
    await m.tick();
    expect(m.comandos[2]).toBe('osc ler 1 0 480 480');
    await m.enviar({ osc: 'dados', job: m.ultimoJob(), idx: 0, off: 480, n: 480, hex: hexDe(A, 480, 480) });
    await m.enviar({ osc: 'fim', job: m.ultimoJob(), idx: 0, off: 480, fim: REGS, soma: soma(A, 480, REGS) });
    await m.tick();
    const la = [...m.linhas.values()].find((x) => x.carimbo === CAR_A);
    expect(la.status).toBe('completa');
    expect(Buffer.compare(la.dados, A)).toBe(0);

    // segue a fila: a 2ª
    expect(m.comandos[3]).toBe('osc ler 1 1');
    for (const off of [0, 480]) await m.enviar({ osc: 'dados', job: m.ultimoJob(), idx: 1, off, n: 480, hex: hexDe(B, off, 480) });
    await m.enviar({ osc: 'fim', job: m.ultimoJob(), idx: 1, off: 0, fim: REGS, soma: soma(B, 0, REGS) });
    await m.tick();
    const lb = [...m.linhas.values()].find((x) => x.carimbo === CAR_B);
    expect(lb.status).toBe('completa');
    expect(Buffer.compare(lb.dados, B)).toBe(0);
    expect(m.comandos).toHaveLength(4);
  });

  it('gravação sem trip por perto (partida, teste) não vira linha nem download', async () => {
    const m = montar();
    m.prisma.semTrip = true;
    const p = m.svc.baixarDoRele('dj-1');
    await m.tick();
    await m.enviar({ osc: 'lista', job: 1, qtd: 2, hab: 256, trip: 0, part: 0, itens: [itemDe(0, CAR_A), itemDe(1, CAR_B)] });
    await p.catch(() => undefined); await m.tick();
    expect(m.linhas.size).toBe(0);
    expect(m.comandos).toEqual(['osc lista 1']);
  });

  it('proteção atuando com o DJ já aberto (sem abertura real) não vira linha nem download', async () => {
    const m = montar();
    m.prisma.djJaAberto = true;
    const p = m.svc.baixarDoRele('dj-1');
    await m.tick();
    await m.enviar({ osc: 'lista', job: 1, qtd: 2, hab: 256, trip: 0, part: 0, itens: [itemDe(0, CAR_A), itemDe(1, CAR_B)] });
    await p.catch(() => undefined); await m.tick();
    expect(m.linhas.size).toBe(0);
    expect(m.comandos).toEqual(['osc lista 1']);
  });

  it('soma errada: descarta a faixa e pede de novo', async () => {
    const m = montar();
    const A = janela(CAR_A, 3);
    const p = m.svc.baixarDoRele('dj-1');
    await m.tick();
    await m.enviar({ osc: 'lista', itens: [itemDe(0, CAR_A)] });
    await p; await m.tick();
    for (const off of [0, 480]) await m.enviar({ osc: 'dados', idx: 0, off, n: 480, hex: hexDe(A, off, 480) });
    await m.enviar({ osc: 'fim', idx: 0, off: 0, fim: REGS, soma: soma(A, 0, REGS) + 1 });
    await m.tick();
    expect(m.comandos[2]).toBe('osc ler 1 0');
  });

  it('memória girou: o idx trouxe outra gravação → guarda pelo carimbo dela, não na linha pedida', async () => {
    const m = montar();
    const outra = janela(CAR_B, 9);
    const p = m.svc.baixarDoRele('dj-1');
    await m.tick();
    await m.enviar({ osc: 'lista', itens: [itemDe(0, CAR_A)] });
    await p; await m.tick();
    for (const off of [0, 480]) await m.enviar({ osc: 'dados', idx: 0, off, n: 480, hex: hexDe(outra, off, 480) });
    await m.enviar({ osc: 'fim', idx: 0, off: 0, fim: REGS, soma: soma(outra, 0, REGS) });
    await m.tick();
    const la = [...m.linhas.values()].find((x) => x.carimbo === CAR_A);
    const lb = [...m.linhas.values()].find((x) => x.carimbo === CAR_B);
    expect(la.status).toBe('pendente');
    expect(lb.status).toBe('completa');
    expect(Buffer.compare(lb.dados, outra)).toBe(0);
  });

  it('TON sem resposta à lista: erro claro, sem travar', async () => {
    jest.useFakeTimers();
    try {
      const m = montar();
      const p = m.svc.baixarDoRele('dj-1');
      for (let i = 0; i < 10; i++) await Promise.resolve();
      jest.advanceTimersByTime(91_000);
      await expect(p).rejects.toThrow(/não devolveu a lista/);
    } finally { jest.useRealTimers(); }
  });

  it('"Baixar do relé" dá nova chance ao que tinha desistido (erro)', async () => {
    const m = montar();
    m.linhas.set('osX', { id: 'osX', carimbo: CAR_A, idx: 0, regs: REGS, status: 'erro', tentativas: 3 });
    const p = m.svc.baixarDoRele('dj-1');
    await m.tick();
    await m.enviar({ osc: 'lista', itens: [itemDe(0, CAR_A)] });
    await p; await m.tick();
    expect(m.linhas.get('osX').status).toBe('baixando');
    expect(m.comandos[1]).toBe('osc ler 1 0');
  });

  it('proteção atuou: lista a memória 1 min depois, uma vez só por relé', async () => {
    jest.useFakeTimers();
    try {
      const m = montar();
      m.svc.aoAtuarProtecao({ releId: 'rele-1', codigo: '59' });
      m.svc.aoAtuarProtecao({ releId: 'rele-1', codigo: '59a' });
      jest.advanceTimersByTime(59_000);
      expect(m.comandos).toEqual([]);
      jest.advanceTimersByTime(2_000);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(m.comandos).toEqual(['osc lista 1']);
      m.svc.onModuleDestroy();
    } finally { jest.useRealTimers(); }
  });
});

describe('oscilografia — pedidos juntos no mesmo relé', () => {
  it('lista em curso: o 2º pedido espera a mesma resposta (um "osc lista" só)', async () => {
    const m = montar();
    const a = m.svc.baixarMaisNova(m.rele as any, {});
    const b = m.svc.baixarDoRele('dj-1');
    await m.tick(); await m.tick();
    expect(m.comandos.filter((c) => c.startsWith('osc lista'))).toEqual(['osc lista 1']);
    await m.enviar({ osc: 'lista', itens: [itemDe(0, CAR_A)] });
    await expect(a).resolves.toMatchObject({ status: 'baixando', criada: true });
    await expect(b).resolves.toMatchObject({ iniciado: true });
  });

  it('a mais nova logo depois da lista: um "osc ler" por idx (sem corrida com a fila)', async () => {
    const m = montar();
    const a = m.svc.baixarMaisNova(m.rele as any, {});
    await m.tick();
    await m.enviar({ osc: 'lista', itens: [itemDe(0, CAR_B), itemDe(1, CAR_A)] });
    const r = await a;
    await m.tick(); await m.tick();
    const lers = m.comandos.filter((c) => c.startsWith('osc ler'));
    expect(lers).toEqual(['osc ler 1 1']); // mais nova (CAR_A, idx 1) primeiro, uma vez só
    expect(r.status).toBe('baixando');
    expect(m.svc.naFila(r.rowId)).toBe(true);
  });

  it('envio da lista falhou para quem começou: quem só esperava tenta o próprio envio', async () => {
    const m = montar();
    const original = m.cmd.comandoTon.getMockImplementation();
    let falhou = false;
    m.cmd.comandoTon.mockImplementation(async (p: any) => {
      if (!falhou && p.cmd.startsWith('osc lista')) { falhou = true; await m.tick(); throw new Error('TON sem resposta'); }
      return original(p);
    });
    const a = m.svc.baixarMaisNova(m.rele as any, { esperaListaMs: 60_000 });
    const b = m.svc.baixarMaisNova(m.rele as any, { esperaListaMs: 60_000 });
    await expect(a).rejects.toThrow(/TON sem resposta/);
    await m.tick(); await m.tick();
    expect(m.comandos.filter((c) => c.startsWith('osc lista'))).toEqual(['osc lista 1']);
    await m.enviar({ osc: 'lista', itens: [itemDe(0, CAR_A)] });
    await expect(b).resolves.toMatchObject({ criada: true });
  });
});

