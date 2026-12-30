import { LoraBinarioService } from './lora-binario.service';
import { AlvoTon, PivoTonService } from './pivo-ton.service';

// Pivô 11 (V2): BO1 bomba, BO2 válvula, BO3 direita, BO4 esquerda, BO5 percentímetro, BO6 canhão;
// BI1 pressão, BI2 tensão, BI3 giro dir, BI4 giro esq, BI5 segurança, BI6 canhão.
const alvo: AlvoTon = { tonId: 'T', bo: [1, 2, 3, 4, 5, 6], bi: [1, 2, 3, 4, 5, 6], inv: '000000', ligado: 0, bomba: null };

describe('statusDoLnx (feedback cru → StatusTon)', () => {
  it('girando à direita com giro confirmado', () => {
    const s = PivoTonService.statusDoLnx({ ev: 'resposta', ton: 11, id: 0, cod: 4, bi: 0x17, bo: 0x15, mot: 0, ang: 201 }, alvo);
    expect(s.e).toBe(2);
    expect(s.bo & 64).toBe(64);
    expect(s.d).toBe('D');
    expect(s.an).toBe(201);
    expect(s.f).toBe('');
  });
  it('bomba ligada sem giro = partindo', () => {
    expect(PivoTonService.statusDoLnx({ ev: 'resposta', ton: 11, id: 0, cod: 4, bi: 0, bo: 0x03, mot: 0 }, alvo).e).toBe(1);
  });
  it('parado por queda de pressão (motivo 17)', () => {
    const s = PivoTonService.statusDoLnx({ ev: 'resposta', ton: 11, id: 0, cod: 4, bi: 0x12, bo: 0, mot: 17, ang: null }, alvo);
    expect(s.e).toBe(0);
    expect(s.f).toBe('queda_pressao');
    expect(s.an).toBeNull();
  });
  it('parado por não girou com a válvula ainda aberta (pós-parada) = parado, não partindo', () => {
    const s = PivoTonService.statusDoLnx({ ev: 'resposta', ton: 11, id: 0, cod: 4, bi: 0x17, bo: 0x02, mot: 7 }, alvo);
    expect(s.e).toBe(0);
    expect(s.f).toBe('nao_girou');
  });
  it('aviso de evento (ordem substituída, 20) com o pivô girando segue girando', () => {
    expect(PivoTonService.statusDoLnx({ ev: 'resposta', ton: 11, id: 0, cod: 4, bi: 0x17, bo: 0x15, mot: 20 }, alvo).e).toBe(2);
  });
  it('BI invertida (ativa em baixo)', () => {
    const a = { ...alvo, inv: '000010' };
    const s = PivoTonService.statusDoLnx({ ev: 'resposta', ton: 11, id: 0, cod: 4, bi: 0x00, bo: 0, mot: 0 }, a);
    expect(s.bi & 16).toBe(16);   // segurança OK com o contato aberto
  });
});

describe('LoraBinarioService.pedir', () => {
  const prisma = { $queryRaw: jest.fn(async () => [{ tm: 'TM', e: 11, ton: 'T' }]), $executeRaw: jest.fn(async () => 1) };
  const mqtt = { setLnxHook: jest.fn() };
  const cmd = { comandoTonCru: jest.fn(async (_t: string, c: string) => ({ status: 'ok', msg: c.startsWith('lnx ordem') ? 'lnx_ok id=7' : 'lnx_ok id=8', latency_ms: 1 })) };
  const svc = new LoraBinarioService(prisma as any, mqtt as any, cmd as any, {} as any);
  const tb = { tonId: 'T', tmId: 'TM', endereco: 11, driver: 1, par: null, rota: 0 };

  it('resolve com o evento do mesmo id e entrega aos ouvintes', async () => {
    const vistos: string[] = [];
    svc.ouvir((ton, e) => vistos.push(`${ton}:${e.ev}`));
    const p = svc.pedir(tb, 'ordem', '15 50 0 360 0 0 0 0 0', 2000);
    await new Promise((r) => setImmediate(r));
    expect(cmd.comandoTonCru).toHaveBeenCalledWith('TM', 'lnx ordem 11 15 50 0 360 0 0 0 0 0');
    await svc.receber('TM', { ev: 'resposta', ton: 11, id: 7, cod: 4, bi: 0, bo: 0x15, mot: 0, ang: 10 });
    await expect(p).resolves.toMatchObject({ id: 7, bo: 0x15 });
    expect(vistos).toEqual(['T:resposta']);
  });

  it('TM recusa o pedido', async () => {
    cmd.comandoTonCru.mockResolvedValueOnce({ status: 'error', msg: 'lnx_ton_nao_cadastrada', latency_ms: 1 });
    await expect(svc.pedir(tb, 'consulta')).rejects.toThrow(/lnx_ton_nao_cadastrada/);
  });

  it('sem evento no prazo', async () => {
    await expect(svc.pedir(tb, 'consulta', '', 50)).rejects.toThrow(/Sem notícia/);
  });
});
