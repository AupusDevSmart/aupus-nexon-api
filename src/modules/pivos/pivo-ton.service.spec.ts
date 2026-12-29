import { BadGatewayException } from '@nestjs/common';
import { PivoTonService, idCurto, trechosSemCanhao, comandoCanhao, MAX_TRECHOS_CANHAO } from './pivo-ton.service';

/** Sequência na TON (Fase 3, docs/IOT-PIVO-TON-LOCAL.md): mapa de I/O, plano e acompanhamento. */

const LAB = [
  { tipo: 'comando', nome: 'Bombeamento', bo_ton: 'T', bo: 1 },
  { tipo: 'comando', nome: 'Valvula', bo_ton: 'T', bo: 2 },
  { tipo: 'comando', nome: 'Girar_direita', bo_ton: 'T', bo: 3 },
  { tipo: 'comando', nome: 'Girar_esquerda', bo_ton: 'T', bo: 4 },
  { tipo: 'comando', nome: 'Percentimetro', bo_ton: 'T', bo: 5 },
  { tipo: 'comando', nome: 'Canhao', bo_ton: 'T', bo: 6 },
  { tipo: 'status', nome: 'Pressao_ok', bi_ton: 'T', bi: 1, inv: false },
  { tipo: 'status', nome: 'Tensao_ok', bi_ton: 'T', bi: 2, inv: false },
  { tipo: 'status', nome: 'Girando_direita', bi_ton: 'T', bi: 3, inv: false },
  { tipo: 'status', nome: 'Girando_esquerda', bi_ton: 'T', bi: 4, inv: false },
  { tipo: 'status', nome: 'Seguranca', bi_ton: 'T', bi: 5, inv: true },
  { tipo: 'status', nome: 'Canhao_ligado', bi_ton: 'T', bi: 6, inv: false },
];

function montar(pontos: any[], resposta: (cmd: string) => string | Error, bomba?: { de: string; pontos: any[] }) {
  const cmds: string[] = [];
  const prisma = {
    $queryRaw: jest.fn(async (s: TemplateStringsArray) => {
      const sql = s.join('?');
      if (sql.includes("bombeamento->>'bomba_de'")) return bomba ? [{ de: bomba.de }] : [];
      if (sql.includes('FROM equipamento_pontos') && sql.includes('mac_address') && !sql.includes('bo_mac')) return bomba?.pontos ?? [];
      if (sql.includes('FROM equipamento_pontos')) return pontos.map((p) => ({ bo_ton: null, bo: null, bi_ton: null, bi: null, inv: null, ...p }));
      return [];
    }),
    $executeRaw: jest.fn(async () => 1),
  };
  const mqtt = { setPivoHooks: jest.fn() };
  const cmd = {
    comandoTon: jest.fn(async (p: { cmd: string; ackOk?: RegExp }) => {
      cmds.push(p.cmd);
      const r = resposta(p.cmd);
      if (r instanceof Error) throw r;
      if (p.ackOk && !p.ackOk.test(r)) throw new BadGatewayException({ message: `TON não aplicou "${p.cmd}": ${r} (firmware sem suporte? regrave a TON)` });
      return { status: 'ok', msg: r, latency_ms: 10 };
    }),
  };
  const lora = { tonBinaria: jest.fn(async () => null), ouvir: jest.fn(), pedir: jest.fn() };
  const svc = new PivoTonService(prisma as any, mqtt as any, cmd as any, lora as any);
  return { svc, cmds };
}

const respostaPadrao = (c: string) =>
  c === 'pivo status' ? 'pivo_st 0 0 -1 nenhuma a0 r00 i0 x0 o00'
  : c.startsWith('pivo cfg') ? 'pivo_cfg_ok k0000'
  : c.startsWith('pivo ligar') ? 'pivo_ligando'
  : c.startsWith('pivo desligar') ? 'pivo_parada_executada'
  : c.startsWith('pivo bomba') ? `pivo_bomba_ok ${c.slice(11)}`
  : 'unknown_cmd';

function exec(seqId: string, acao: 'girar_direita' | 'girar_esquerda' | 'desligar', irr: any = null) {
  const passos: string[] = [];
  const fins: Array<[string, string | undefined]> = [];
  return {
    passos, fins,
    x: {
      pivoId: 'PIV', seqId, acao, irr, ctl: { cancelar: false }, reiniciar: false,
      sequencia: { pressurizacao_s: 10, confirma_giro_s: 30, confirma_bomba_s: 30 }, cicloPercS: 60, tempoVolta100h: 6, anguloAtual: null,
      passo: async (_e: string, m: string) => { passos.push(m); },
      fim: async (s: any, e?: string) => { fins.push([s, e]); },
    },
  };
}

/** Status da TON no formato de 12/11 (spec 7.3, compacto). */
const ST = (et: number, p = 0, mo = 0, extra: any = {}) => ({ o: 'x', i: 18, et, p, an: null, gp: 0, al: 360, pm: 600, mo, at: 0, d: 'D', a: 1, bo: 0, ...extra });
const ENC = { resolucao: 360, invertido: false, zero: 0 };
const IRR = (parada: any, extra: any = {}) => ({ modo: 'simples', config: { direcao: 'Avanço', percentual: 60, semAgua: false, canhao: false, ...extra }, parada });

describe('PivoTonService', () => {
  it('alvo: mapa por papel dos pontos do padrão (com polaridade) na TON das BOs', async () => {
    const { svc } = montar(LAB, respostaPadrao);
    expect(await svc.alvo('PIV')).toEqual({ tonId: 'T', bo: [1, 2, 3, 4, 5, 6], bi: [1, 2, 3, 4, 5, 6], inv: '000010', ligado: 0, bomba: null });
  });

  // 03/12/2026, Pivô 11: cabo até a bomba rompido — a bomba é do SoftStarter_3 na TON do bombeamento.
  const SOFT = [
    { nome: 'Ligar', ton: 'TB', bo: 1, pulso_ms: 1000, mac: '28:37:2F:9D:82:C0' },
    { nome: 'Desligar', ton: 'TB', bo: 2, pulso_ms: 1000, mac: '28:37:2F:9D:82:C0' },
  ];
  it('alvo: bomba de outro equipamento em OUTRA TON → bomba remota (BO01 do pivô fora do mapa)', async () => {
    const { svc } = montar(LAB, respostaPadrao, { de: 'SOFT', pontos: SOFT });
    expect(await svc.alvo('PIV')).toEqual({ tonId: 'T', bo: [0, 2, 3, 4, 5, 6], bi: [1, 2, 3, 4, 5, 6], inv: '000010', ligado: 0,
      bomba: { mac: '28:37:2F:9D:82:C0', liga: 1, desliga: 2, pulso: 1000 } });
    // na mesma TON do pivô: bomba local com a BO do dono
    const mesma = SOFT.map((p) => ({ ...p, ton: 'T', bo: p.bo + 6 }));
    expect((await montar(LAB, respostaPadrao, { de: 'SOFT', pontos: mesma }).svc.alvo('PIV'))!.bo[0]).toBe(7);
    // sem Desligar ou TON sem MAC: não dá para a TON comandar → servidor
    expect(await montar(LAB, respostaPadrao, { de: 'SOFT', pontos: SOFT.slice(0, 1) }).svc.alvo('PIV')).toBeNull();
    expect(await montar(LAB, respostaPadrao, { de: 'SOFT', pontos: SOFT.map((p) => ({ ...p, mac: null })) }).svc.alvo('PIV')).toBeNull();
  });

  // 08/12/2026, Pivô 11: o cabo único de ligar/segurança rompeu — a BO01 da TON da bomba fica ALTA
  // enquanto o pivô quer a bomba (Ligar com pulso_ms = 0) e não há Desligar.
  it('alvo: Ligar mantido (pulso 0) na TON da bomba → bomba remota mantida, sem Desligar', async () => {
    const mantido = [{ nome: 'Ligar', ton: 'TB', bo: 1, pulso_ms: 0, mac: '28:37:2F:9D:82:C0' }];
    expect((await montar(LAB, respostaPadrao, { de: 'SOFT', pontos: mantido }).svc.alvo('PIV'))!.bomba)
      .toEqual({ mac: '28:37:2F:9D:82:C0', liga: 1, desliga: 0, pulso: 0 });
    const m = montar(LAB, respostaPadrao, { de: 'SOFT', pontos: mantido });
    const alvo = (await m.svc.alvo('PIV'))!;
    await (m.svc as any).garantirConfig(exec('01KXYZABCDEFGH12345678ABCD', 'girar_direita').x, alvo);
    expect(m.cmds.filter((c) => c.startsWith('pivo bomba'))).toEqual(['pivo bomba 28:37:2F:9D:82:C0 1 0 0']);
  });

  // 08/12/2026 (decisão do usuário): tudo pelo modal do PIVÔ — o Bombeamento do próprio Pivô 11 vai na
  // BO01 da TON do bombeamento (outra TON), ON/OFF. Sem equipamento de bomba (SS só visual).
  it('alvo: Bombeamento do pivô em OUTRA TON (ON/OFF) → bomba remota mantida; com pulso → servidor', async () => {
    const remoto = LAB.map((p) => (p.nome === 'Bombeamento' ? { ...p, bo_ton: 'TB', bo: 1, pulso_ms: 0, bo_mac: '28:37:2F:9D:82:C0' } : p));
    expect(await montar(remoto, respostaPadrao).svc.alvo('PIV')).toEqual({ tonId: 'T', bo: [0, 2, 3, 4, 5, 6], bi: [1, 2, 3, 4, 5, 6], inv: '000010', ligado: 0,
      bomba: { mac: '28:37:2F:9D:82:C0', liga: 1, desliga: 0, pulso: 0 } });
    const comPulso = remoto.map((p) => (p.nome === 'Bombeamento' ? { ...p, pulso_ms: 1000 } : p));
    expect(await montar(comPulso, respostaPadrao).svc.alvo('PIV')).toBeNull();
    const semMac = remoto.map((p) => (p.nome === 'Bombeamento' ? { ...p, bo_mac: null } : p));
    expect(await montar(semMac, respostaPadrao).svc.alvo('PIV')).toBeNull();
  });

  it('garantirBomba: manda "pivo bomba" uma vez antes do cfg; sem bomba remota não manda nada (firmware antigo)', async () => {
    const { svc, cmds } = montar(LAB, respostaPadrao, { de: 'SOFT', pontos: SOFT });
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('01KXYZABCDEFGH12345678ABCD', 'girar_direita');
    await (svc as any).garantirConfig(e.x, alvo);
    await (svc as any).garantirConfig(e.x, alvo);
    expect(cmds.filter((c) => c.startsWith('pivo bomba'))).toEqual(['pivo bomba 28:37:2F:9D:82:C0 1 2 1000']);
    // tirou a bomba remota: "pivo bomba 0"
    await (svc as any).garantirConfig(e.x, { ...alvo, bomba: null });
    expect(cmds.filter((c) => c.startsWith('pivo bomba')).pop()).toBe('pivo bomba 0');

    const local = montar(LAB, respostaPadrao);
    await (local.svc as any).garantirConfig(e.x, (await local.svc.alvo('PIV'))!);
    expect(local.cmds.some((c) => c.startsWith('pivo bomba'))).toBe(false);
    // a TON diz que tem bomba remota (b1) e o cadastro não: remove
    const b1 = montar(LAB, (c) => (c === 'pivo status' ? 'pivo_st 0 0 -1 nenhuma a0 k0000 r00 i0 x0 o00 b1' : respostaPadrao(c)));
    await (b1.svc as any).garantirConfig(e.x, (await b1.svc.alvo('PIV'))!);
    expect(b1.cmds).toContain('pivo bomba 0');
  });

  it('garantirBomba: firmware sem o comando → mensagem de regravar', async () => {
    const { svc } = montar(LAB, (c) => (c.startsWith('pivo bomba') ? 'pivo_cmd_desconhecido' : respostaPadrao(c)), { de: 'SOFT', pontos: SOFT });
    const alvo = (await svc.alvo('PIV'))!;
    await expect((svc as any).garantirConfig(exec('01KXYZABCDEFGH12345678ABCD', 'girar_direita').x, alvo)).rejects.toThrow(/regrave a TON do pivô/);
  });

  it('alvo: BOs em duas TONs ou firmware antigo (sem "pivo status") → null (segue no servidor)', async () => {
    const duas = LAB.map((p) => (p.nome === 'Canhao' ? { ...p, bo_ton: 'OUTRA' } : p));
    expect(await montar(duas, respostaPadrao).svc.alvo('PIV')).toBeNull();
    const { svc, cmds } = montar(LAB, (c) => (c === 'pivo status' ? 'unknown_cmd' : 'x'));
    expect(await svc.alvo('PIV')).toBeNull();
    expect(await svc.alvo('PIV')).toBeNull();
    expect(cmds.filter((c) => c === 'pivo status')).toHaveLength(1);   // cache: não pergunta de novo
  });

  it('montarLigar com encoder: só GRAUS (voltas × 360; ângulo final → graus no sentido); sem parada e tempo não existem', () => {
    const { svc } = montar(LAB, respostaPadrao);
    const id = '01KXYZABCDEFGH12345678ABCD';
    const m = (acao: any, parada: any, extra: any = {}, ang: number | null = null) => {
      const e = exec(id, acao, IRR(parada, extra)); (e.x as any).anguloAtual = ang;
      return svc.montarLigar(e.x as any, ENC).cmd;
    };
    expect(m('girar_direita', { tipo: 'porVoltas', voltas: 1 })).toBe(`pivo ligar ${idCurto(id)} d 1 600 0 g 360`);
    expect(m('girar_direita', { tipo: 'porVoltas', voltas: 2.5 })).toMatch(/ g 900$/);
    expect(m('girar_direita', { tipo: 'porAngulo', angulo: 100 }, {}, 10)).toMatch(/ g 90$/);
    expect(m('girar_esquerda', { tipo: 'porAngulo', angulo: 350 }, {}, 20)).toMatch(/ e .* g 30$/);
    // "Andar X°" (12/11): o valor é o quanto andar, a partir de onde está, nos dois sentidos
    expect(m('girar_direita', { tipo: 'porGraus', graus: 30 }, {}, 165.8)).toMatch(/ d .* g 30$/);
    expect(m('girar_esquerda', { tipo: 'porGraus', graus: 30 }, {}, 165.8)).toMatch(/ e .* g 30$/);
    expect(() => m('girar_direita', { tipo: 'semParar' })).toThrow(/sem parada/);
    expect(() => m('girar_direita', { tipo: 'porTempo', minutos: 30 })).toThrow(/tempo não existe/);
    // canhão com faixa (liga 200 → desliga 100 na calibração): OFF dentro de [100, 200]
    const f = m('girar_direita', { tipo: 'porVoltas', voltas: 1 }, { canhao: true, faixasCanhao: [{ liga: 200, desliga: 100 }] });
    expect(f).toMatch(/ d 1 600 1 g 360 f 100 200$/);
    expect(f.length).toBeLessThan(60);   // cabe no pacote LoRa com o envelope
    // a tela do Lab (16/11): sem irrigar 346°–162° = ligado 162 → 346
    expect(m('girar_direita', { tipo: 'porVoltas', voltas: 1 }, { canhao: true, faixasCanhao: [{ liga: 162, desliga: 346 }] })).toMatch(/ g 360 f 346 162$/);
    // vários trechos, o pior caso (4 trechos, voltas 50) cabe no envelope LoRa (~118 B + comando ≤ 200)
    const quatro = [{ liga: 0, desliga: 50 }, { liga: 90, desliga: 140 }, { liga: 180, desliga: 230 }, { liga: 270, desliga: 320 }];
    const c4 = m('girar_direita', { tipo: 'porVoltas', voltas: 50 }, { canhao: true, percentual: 100, faixasCanhao: quatro });
    expect(c4).toMatch(/ f 50 90 140 180 230 270 320 0$/);
    expect(c4.length).toBeLessThanOrEqual(80);
    // canhão desligado: os trechos não vão
    expect(m('girar_direita', { tipo: 'porVoltas', voltas: 1 }, { canhao: false, faixasCanhao: quatro })).not.toMatch(/ f /);
    // trechos sem encoder: recusa (irrigaria onde não pode)
    const e = exec(id, 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }, { canhao: true, faixasCanhao: [{ liga: 10, desliga: 20 }] }));
    expect(() => svc.montarLigar(e.x as any, null)).toThrow(/encoder calibrado/);
  });

  it('trechosSemCanhao: complemento das ligadas, nos graus do encoder (zero, sentido, resolução)', () => {
    expect(trechosSemCanhao([], ENC)).toEqual([]);
    expect(trechosSemCanhao([{ liga: 300, desliga: 100 }, { liga: 150, desliga: 200 }], ENC)).toEqual([[200, 300], [100, 150]]);
    // zero 90: ângulo calibrado 100 = 10° do encoder
    expect(trechosSemCanhao([{ liga: 200, desliga: 100 }], { ...ENC, zero: 90 })).toEqual([[10, 110]]);
    // invertido: [100, 200] calibrado vira [160, 260] no encoder (sentido crescente dele)
    expect(trechosSemCanhao([{ liga: 200, desliga: 100 }], { ...ENC, invertido: true })).toEqual([[160, 260]]);
    // resolução 1024: a TON trabalha em graus (bruto × 360 / res) — não em contagens
    expect(trechosSemCanhao([{ liga: 200, desliga: 100 }], { ...ENC, resolucao: 1024 })).toEqual([[100, 200]]);
    const cinco = [0, 60, 120, 180, 240].map((a) => ({ liga: a, desliga: a + 30 }));
    expect(() => trechosSemCanhao(cinco, ENC)).toThrow(new RegExp(`até ${MAX_TRECHOS_CANHAO} trechos`));
  });

  it('comandoCanhao: sem faixas mantém os trechos da TON; lista troca; vazia limpa', () => {
    expect(comandoCanhao(true, undefined, null)).toBe('pivo canhao 1');
    expect(comandoCanhao(false, [{ liga: 1, desliga: 2 }], ENC)).toBe('pivo canhao 0');
    expect(comandoCanhao(true, [{ liga: 162, desliga: 346 }], ENC)).toBe('pivo canhao 1 f 346 162');
    expect(comandoCanhao(true, [], null)).toBe('pivo canhao 1 f');
    expect(() => comandoCanhao(true, [{ liga: 162, desliga: 346 }], null)).toThrow(/encoder/);
  });

  it('montarLigar sem encoder (provisório): tempo estimado; sem parada recusado', () => {
    const { svc } = montar(LAB, respostaPadrao);
    const id = '01KXYZABCDEFGH12345678ABCD';
    const m = (parada: any, extra: any = {}) => svc.montarLigar(exec(id, 'girar_direita', IRR(parada, extra)).x as any, null).cmd;
    expect(m({ tipo: 'porTempo', minutos: 90 })).toMatch(/ d 1 600 0 t 5400$/);
    expect(m({ tipo: 'porVoltas', voltas: 1 })).toMatch(/ t 36000$/);   // 6 h × 100/60
    expect(m({ tipo: 'porTempo', minutos: 5 }, { semAgua: true, canhao: true })).toMatch(/ d 0 1000 0 t 300$/);
    expect(() => m({ tipo: 'semParar' })).toThrow(/sem parada/);
  });

  it('ligar: manda a configuração uma vez (tempos novos, encoder bruto), o plano, e conclui com a TON girando', async () => {
    const { svc, cmds } = montar(LAB, respostaPadrao);
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('SEQ00000000000000000000AAAA', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => {
      svc.receberEvento('T', { t: 'passo', x: 'bomba_ligada', e: 'aguardando_pressao', id: 'outraaaa' });
      svc.receberEvento('T', { t: 'passo', x: 'bomba_ligada', e: 'aguardando_pressao', id: idCurto('SEQ00000000000000000000AAAA') });
      svc.receberStatus('T', ST(2));
    }, 300);
    await svc.executar(e.x as any, alvo);
    expect(cmds).toContain('pivo cfg 123456 123456 000010 10 30 5 0 0 0 30 600 60 0');   // um comando só
    expect(cmds).toContain(`pivo ligar ${idCurto('SEQ00000000000000000000AAAA')} d 1 600 0 t 1800`);
    expect(e.passos.filter((m) => /Bombeamento ON/.test(m))).toHaveLength(1);
    expect(e.fins).toEqual([['concluida', undefined]]);
    const e2 = exec('SEQ00000000000000000000BBBB', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => svc.receberStatus('T', ST(2)), 300);
    await svc.executar(e2.x as any, alvo);
    expect(cmds.filter((c) => /^pivo cfg/.test(c))).toHaveLength(1);   // config igual: não reenvia
  });

  it('CRC16 igual ao da TON (glue pivo.cpp, conferido no simulador do firmware)', () => {
    const { crc16 } = require('./pivo-ton.service');
    expect(crc16('123456 123456 000000 60 30 5 0 0 0 30 600 60 0')).toBe('FAED');
  });

  it('config: a TON já tem a mesma (CRC no ack do status) → nada é enviado', async () => {
    const args = '123456 123456 000010 10 30 5 0 0 0 30 600 60 0';
    const { crc16 } = require('./pivo-ton.service');
    const { svc, cmds } = montar(LAB, (c) => (c === 'pivo status' ? `pivo_st 0 0 -1 nenhuma a0 k${crc16(args)} r00 i0 x0 o00` : respostaPadrao(c)));
    const alvo = (await svc.alvo('PIV'))!;   // o alvo() pergunta o status e guarda o CRC
    const e = exec('SEQ00000000000000000000HHHH', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => svc.receberStatus('T', ST(2)), 300);
    await svc.executar(e.x as any, alvo);
    expect(cmds.filter((c) => /^pivo cfg/.test(c))).toHaveLength(0);
    expect(cmds.filter((c) => /^pivo ligar/.test(c))).toHaveLength(1);
  });

  it('satélite (sem eventos): os passos saem do código de passo do status', async () => {
    const { svc } = montar(LAB, respostaPadrao);
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('SEQ00000000000000000000GGGG', 'girar_esquerda', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => svc.receberStatus('T', ST(1, 1)), 200);
    setTimeout(() => svc.receberStatus('T', ST(1, 2)), 1000);
    setTimeout(() => svc.receberStatus('T', ST(2, 0)), 1800);
    await svc.executar(e.x as any, alvo);
    expect(e.passos.filter((m) => /Bombeamento ON|girar esquerda ON/i.test(m))).toHaveLength(2);
    expect(e.fins).toEqual([['concluida', undefined]]);
  });

  it('reiniciar (NEXON-201): desliga pela TON e só depois manda o plano novo', async () => {
    const { svc, cmds } = montar(LAB, respostaPadrao);
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('SEQ00000000000000000000FFFF', 'girar_esquerda', IRR({ tipo: 'porTempo', minutos: 30 }));
    (e.x as any).reiniciar = true;
    setTimeout(() => svc.receberStatus('T', ST(2)), 300);
    await svc.executar(e.x as any, alvo);
    const iDes = cmds.indexOf('pivo desligar'), iLig = cmds.findIndex((c) => c.startsWith('pivo ligar'));
    expect(iDes).toBeGreaterThanOrEqual(0);
    expect(iLig).toBeGreaterThan(iDes);
    expect(e.passos.some((m) => /religando com as novas opções/.test(m))).toBe(true);
    expect(e.fins).toEqual([['concluida', undefined]]);
  });

  it('ligar: recusa da TON vira mensagem clara (condição de partida)', async () => {
    const { svc } = montar(LAB, (c) => (c.startsWith('pivo ligar') ? 'pivo_condicao_partida' : respostaPadrao(c)));
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('SEQ00000000000000000000CCCC', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    await svc.executar(e.x as any, alvo);
    expect(e.fins).toEqual([['falhou', 'A TON não ligou: Condição de partida não OK: tensão (BI02) ou segurança (BI05) em 0']]);
  });

  it('ligar: "já ligado" na repetição (ack do 1º envio perdido) com a TON partindo → segue como sucesso', async () => {
    let ligou = false;
    const { svc } = montar(LAB, (c) => {
      if (c.startsWith('pivo ligar')) { ligou = true; return 'pivo_ja_ligado'; }
      if (c === 'pivo status' && ligou) return 'pivo_st 1 1 600 nenhuma a0 r00 i0 x0 o03 b0';
      return respostaPadrao(c);
    });
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('SEQ00000000000000000000EEEE', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => svc.receberStatus('T', ST(2)), 1500);
    await svc.executar(e.x as any, alvo);
    expect(e.passos.some((m) => /1º envio do Ligar chegou/.test(m))).toBe(true);
    expect(e.fins).toEqual([['concluida', undefined]]);
  });

  // 29/12/2026 (Pivô 11, 19/12 10:11): o estado também se perdeu no rádio e a partida dava falha com o pivô girando.
  it('ligar: "já ligado" na repetição e o estado não volta pelo rádio → segue acompanhando (não falha na hora)', async () => {
    let mandou = false;
    const { svc } = montar(LAB, (c) => {
      if (c.startsWith('pivo ligar')) { mandou = true; return 'pivo_ja_ligado'; }
      if (c === 'pivo status' && mandou) return new BadGatewayException({ message: 'sem ack pelo LoRa' });
      return respostaPadrao(c);
    });
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('SEQ00000000000000000000E2E2', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => svc.receberStatus('T', ST(2)), 21_500);   // depois da espera de 20 s do estadoPeloRadio
    await svc.executar(e.x as any, alvo);
    expect(e.passos.some((m) => /estado ainda não voltou pelo rádio; acompanhando/.test(m))).toBe(true);
    expect(e.fins).toEqual([['concluida', undefined]]);
  }, 45_000);

  it('ligar: "já ligado" e a TON responde PARADA → recusa', async () => {
    const { svc } = montar(LAB, (c) => (c.startsWith('pivo ligar') ? 'pivo_ja_ligado' : respostaPadrao(c)));
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('SEQ00000000000000000000E3E3', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    await svc.executar(e.x as any, alvo);
    expect(e.fins).toEqual([['falhou', 'A TON não ligou: A TON já está com uma irrigação em curso']]);
  }, 45_000);

  it('ligar: "já ligado" com a TON JÁ girando antes do Ligar → recusa de verdade', async () => {
    const { svc } = montar(LAB, (c) => (c.startsWith('pivo ligar') ? 'pivo_ja_ligado' : respostaPadrao(c)));
    const alvo = (await svc.alvo('PIV'))!;
    svc.receberStatus('T', ST(2));
    const e = exec('SEQ00000000000000000000FFFF', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    await svc.executar(e.x as any, alvo);
    expect(e.fins).toEqual([['falhou', 'A TON não ligou: A TON já está com uma irrigação em curso']]);
  });

  it('ligar: a TON parou na partida (pressão não subiu) encerra com o motivo', async () => {
    const { svc } = montar(LAB, respostaPadrao);
    const alvo = (await svc.alvo('PIV'))!;
    const e = exec('SEQ00000000000000000000DDDD', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => svc.receberStatus('T', ST(1, 1)), 200);
    setTimeout(() => svc.receberStatus('T', ST(0, 0, 4)), 3500);
    await svc.executar(e.x as any, alvo);
    expect(e.fins).toEqual([['falhou', 'Falha na TON: A pressão não subiu no tempo de espera (BI01)']]);
  });

  // 24/12/2026, Pivô 11: a parada anterior (queda de pressão) chegou atrasada pelo rádio DEPOIS do Ligar aceito e a
  // partida virou "falhou" com o pivô irrigando 37 min.
  it('ligar: status atrasado da parada anterior não vira falha — pergunta à TON', async () => {
    const { svc, cmds } = montar(LAB, (c) => (c === 'pivo status' ? 'pivo_st 1 1 600 nenhuma a0' : respostaPadrao(c)));
    const alvo = (await svc.alvo('PIV'))!;
    svc.receberStatus('T', ST(0, 0, 3));
    const e = exec('SEQ00000000000000000000PVXI', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => svc.receberStatus('T', ST(0, 0, 3)), 3200);
    setTimeout(() => svc.receberStatus('T', ST(2)), 5500);
    const antes = cmds.filter((c) => c === 'pivo status').length;
    await svc.executar(e.x as any, alvo);
    expect(e.fins).toEqual([['concluida', undefined]]);
    expect(cmds.filter((c) => c === 'pivo status').length).toBeGreaterThan(antes);
  }, 15_000);

  it('ligar: mesma parada de antes, confirmada pela TON, é falha de verdade', async () => {
    let ligou = false;
    const { svc } = montar(LAB, (c) => { if (c.startsWith('pivo ligar')) ligou = true; return c === 'pivo status' && ligou ? 'pivo_st 0 0 0 queda_pressao a0' : respostaPadrao(c); });
    const alvo = (await svc.alvo('PIV'))!;
    svc.receberStatus('T', ST(0, 0, 3));
    const e = exec('SEQ00000000000000000000QPRE', 'girar_direita', IRR({ tipo: 'porTempo', minutos: 30 }));
    setTimeout(() => svc.receberStatus('T', ST(0, 0, 3)), 3200);
    await svc.executar(e.x as any, alvo);
    expect(e.fins).toEqual([['falhou', 'Falha na TON: Queda de pressão (BI01)']]);
  }, 15_000);

  describe('consulta imediata ao abrir a ficha (NEXON-257)', () => {
    it('pergunta uma vez só para várias fichas e espera o quadro com entradas e saídas', async () => {
      const { svc, cmds } = montar(LAB, respostaPadrao);
      setTimeout(() => svc.receberStatus('T', ST(2, 0, 0, { i: 0b111, bo: 0b100 })), 600);
      expect(await Promise.all([svc.consultar('PIV', 'T'), svc.consultar('PIV', 'T')])).toEqual([true, true]);
      expect(cmds.filter((c) => c === 'pivo status')).toHaveLength(1);
      expect(svc.statusDaTon('T')).toMatchObject({ e: 2, bi: 0b111, bo: 0b100 });
      expect(svc.statusDaTon('T')!.quadro_em).toBeInstanceOf(Date);
      expect(await svc.consultar('PIV', 'T')).toBe(true);   // quadro fresco: nem pergunta
      expect(cmds.filter((c) => c === 'pivo status')).toHaveLength(1);
    });
    it('sem resposta: false', async () => {
      const { svc } = montar(LAB, () => new BadGatewayException({ message: 'lora_no_ack' }));
      expect(await svc.consultar('PIV', 'T')).toBe(false);
    });
    it('o ack traz a etapa, mas não envelhece nem renova as entradas', async () => {
      const { svc } = montar(LAB, respostaPadrao);
      await svc.lerEstadoPeloAck('PIV', 'T');
      expect(svc.statusDaTon('T')!.quadro_em).toBeNull();
    });
  });

  it('desligar: a TON desliga tudo na hora e confirma no ack', async () => {
    const { svc, cmds } = montar(LAB, respostaPadrao);
    const e = exec('SEQ00000000000000000000EEEE', 'desligar');
    await svc.executar(e.x as any, (await svc.alvo('PIV'))!);
    expect(cmds).toContain('pivo desligar');
    expect(e.passos.some((m) => /Parada executada/.test(m))).toBe(true);
    expect(e.fins).toEqual([['concluida', undefined]]);
  });

  it('parada sozinha da TON (sem sequência acompanhando) avisa quem registra na trilha', () => {
    const { svc } = montar(LAB, respostaPadrao);
    const visto: any[] = [];
    svc.aoPararSozinho = (t, m, f) => visto.push([t, m, f]);
    svc.receberEvento('T', { t: 'parado', x: 'concluida', e: 'parado', id: 'abc' });
    svc.receberEvento('T', { t: 'parado', x: 'concluida', e: 'parado', id: 'abc' });   // repetido: avisa 1x
    svc.receberEvento('T2', { t: 'parado', x: 'seguranca', e: 'parado', id: 'abc' });
    expect(visto).toEqual([['T', 'concluida', false], ['T2', 'seguranca', true]]);
  });

  it('satélite: a ida a PARADO pelo status também avisa, com o motivo; status traz alertas decodificados', () => {
    const { svc } = montar(LAB, respostaPadrao);
    const visto: any[] = [];
    svc.aoPararSozinho = (t, m, f) => visto.push([t, m, f]);
    svc.receberStatus('T', ST(2, 0, 0, { at: 3 }));
    expect(svc.statusDaTon('T')!.alertas).toEqual({ erro_posicao: true, falha_canhao: true, reinicios_repetidos: false, bomba_remota_sem_resposta: false });
    svc.receberStatus('T', ST(2, 0, 0, { at: 8 }));
    expect(svc.statusDaTon('T')!.alertas.bomba_remota_sem_resposta).toBe(true);
    svc.receberStatus('T', ST(0, 0, 3));
    svc.receberStatus('T', ST(0, 0, 3));
    expect(visto).toEqual([['T', 'queda_pressao', true]]);
    expect(svc.statusDaTon('T')!.motivo_texto).toBe('Queda de pressão (BI01)');
  });

  it('normalizar: formato posicional do LoRa (s = et,p,i,bo,an,gp,al,pm,mo,at,d,a,o) = mesmo que o JSON com chaves', () => {
    const a = PivoTonService.normalizar({ s: '2,0,63,127,359,90,360,500,7,2,E,1,z5dfmnz1' })!;
    expect(a).toEqual(PivoTonService.normalizar({ o: 'z5dfmnz1', i: 63, et: 2, p: 0, an: 359, gp: 90, al: 360, pm: 500, mo: 7, at: 2, d: 'E', a: 1, bo: 127 }));
    const b = PivoTonService.normalizar({ s: '0,0,16,0,,0,0,-1,11,0,D,1,' })!;
    expect(b).toMatchObject({ e: 0, an: null, pm: -1, f: 'falha_reles', o: '', bi: 16 });
    expect(PivoTonService.normalizar({ s: 'lixo' })).toBeNull();
  });

  it('LoRa binário: o feedback da SL grava as BIs cruas em equipamento_io_estado (travas do Ligar leem dali)', async () => {
    const { svc } = montar(LAB, respostaPadrao);
    const prisma = (svc as any).prisma;
    await (svc as any).receberLnx('SL1', { ev: 'resposta', cod: 4, ton: 1, bi: 0b1000101, bo: 0, mot: 0 });
    const call = prisma.$executeRaw.mock.calls.find((c: any[]) => c[0].join('?').includes('equipamento_io_estado'));
    expect(call).toBeTruthy();
    expect(call[1]).toBe('SL1');
    expect(JSON.parse(call[2])).toEqual({ d1: 1, d2: 0, d3: 1, d4: 0, d5: 0, d6: 0, d7: 1, d8: 0 });
    prisma.$executeRaw.mockClear();
    await (svc as any).receberLnx('SL1', { ev: 'resposta', cod: 4, ton: 1, mot: 0 });   // sem bi: não grava
    await (svc as any).receberLnx('SL1', { ev: 'ack', cod: 1, ton: 1, bi: 3 });          // não é feedback
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});
