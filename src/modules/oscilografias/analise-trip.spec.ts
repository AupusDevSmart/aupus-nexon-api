import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { analisarTrip } from './analise-trip';
import { mesclarConfig, regsDoBruto } from './drivers';
import { pextronUrp6000 } from './drivers/pextron-urp6000';
import { normalizarMapa, resolverMapa, sugerirCanal, templateUrp6000 } from './mapa-canais';
import type { OscilografiaNormalizada } from './oscilografia.types';

/**
 * Caso real do card NEXON-230: DJ-MED (Pextron URP-6000), 14/12/2026 15:20:13.522, TRIP 78 (salto
 * vetorial). Bruto de produção (`rele_oscilografias` 775288b7…). Esperado, com zero no TRIP 78
 * (amostra 433 contando de 1 = 450 ms do início): distúrbio −88,5 ms, partida 59B −67,7 ms, corrente
 * zera +55 a +67 ms, 52 aberto +120,8 ms, fim do TRIP +215,6 ms; salto −67,5° nas 3 fases, ciclo de
 * 19,80 ms, frequência depois ~61,3 Hz caindo.
 */
const bruto = gunzipSync(readFileSync(join(__dirname, '__fixtures__', 'urp6000-dj-med-2026-12-14T15-20-13-522.bin.gz')));
const dados = pextronUrp6000.decodificar(
  regsDoBruto(bruto),
  mesclarConfig(pextronUrp6000, { bytes_invertidos: true, regs_por_amostra: 16, amostras_por_ciclo: 16 }, { rtc: 80, rtp: 120 }),
  {},
);
const mapa = resolverMapa(null, 'pextron-urp6000');

describe('análise do trip — caso real DJ-MED 14/12/2026 (TRIP 78)', () => {
  const a = analisarTrip(dados, { mapa, ajuste_78_graus: 10 });
  const rel = (tipo: string) => {
    const e = a.eventos.find((x) => x.tipo === tipo);
    return e ? Math.round((e.ms - a.zero.ms) * 10) / 10 : null;
  };

  it('zero no TRIP 78 (amostra 432 = 450 ms)', () => {
    expect(a.zero).toMatchObject({ tipo: 'trip', rotulo: 'TRIP 78', amostra: 432, ms: 450, funcao: '78', canal: '78' });
  });

  it('linha do tempo relativa ao TRIP', () => {
    expect(rel('disturbio')).toBe(-88.5);
    expect(rel('partida')).toBe(-67.7);
    expect(rel('trip')).toBe(0);
    expect(rel('abertura_real')).toBeGreaterThanOrEqual(55);
    expect(rel('abertura_real')).toBeLessThanOrEqual(67);
    expect(rel('dj_aberto')).toBe(120.8);
    expect(rel('fim_trip')).toBe(215.6);
    expect(a.eventos.find((e) => e.tipo === 'partida')?.rotulo).toBe('Partida 59B');
  });

  it('tempos do disjuntor pela corrente, não pelo 52', () => {
    expect(a.tempos.disturbio_trip_ms).toBe(88.5);
    expect(a.tempos.trip_abertura_ms).toBeGreaterThanOrEqual(55);
    expect(a.tempos.trip_abertura_ms).toBeLessThanOrEqual(67);
    // O 52 indicou ~60 ms depois da corrente zerar.
    expect(a.tempos.abertura_52_ms).toBeGreaterThan(50);
    expect(a.tempos.abertura_52_ms).toBeLessThan(70);
    expect(a.tempos.disjuntor_lento).toBe(false);
  });

  it('salto vetorial −67,5° nas 3 fases, ciclo de 19,8 ms e frequência depois', () => {
    const s = a.salto!;
    expect(s.fases.map((f) => f.fase)).toEqual(['A', 'B', 'C']);
    for (const f of s.fases) {
      expect(Math.abs(f.graus - -67.5)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(f.ciclo_ms! - 19.8)).toBeLessThanOrEqual(0.1);
    }
    expect(s.graus).toBe(-67.5);
    expect(s.ciclo_nominal_ms).toBe(16.67);
    expect(Math.abs(s.delta_ms! - 3.13)).toBeLessThanOrEqual(0.1);
    const max = Math.max(...s.freq_pos.slice(0, 4).map((f) => f.hz));
    expect(max).toBeGreaterThan(61);
    expect(max).toBeLessThan(61.6);
    expect(s.freq_pos[s.freq_pos.length - 1].hz).toBeLessThan(60.6);
    expect(s.ajuste_graus).toBe(10);
  });

  it('trip 78 não é por falta; canais com nome curto e cor do mapa', () => {
    expect(a.trip_por_falta).toBe(false);
    expect(a.canais).toEqual([
      expect.objectContaining({ canal: '52', nome_curto: '52 fechado', tipo: 'ESTADO_DJ', cor: 'verde', mapeado: true }),
      expect.objectContaining({ canal: '78', nome_curto: 'TRIP 78', tipo: 'TRIP', cor: 'vermelho', mapeado: true }),
      expect.objectContaining({ canal: 'P59B', nome_curto: 'Partida 59B', tipo: 'PARTIDA', fase: 'B', cor: 'ambar', mapeado: true }),
    ]);
  });

  it('avisos: salto de 3 amostras exatas e TC grande para a carga', () => {
    const cod = a.avisos.map((x) => x.codigo);
    expect(cod).toContain('salto_amostragem');
    expect(a.avisos.find((x) => x.codigo === 'salto_amostragem')?.texto).toMatch(/3 amostras/);
    expect(cod).toContain('corrente_grosseira');
    expect(cod).not.toContain('canal_sem_mapa');
  });

  it('tensão fora da nominal cadastrada avisa RTP; dentro, não', () => {
    const v = dados.analogicos.find((c) => c.id === 'VA')!;
    let s = 0;
    for (let i = 300; i < 316; i++) s += v.amostras[i] ** 2;
    const fn = Math.sqrt(s / 16);
    expect(analisarTrip(dados, { mapa, tensao_nominal_kv: 13.8 }).avisos.map((x) => x.codigo)).toContain('tensao_fora');
    expect(analisarTrip(dados, { mapa, tensao_nominal_kv: fn * Math.sqrt(3) }).avisos.map((x) => x.codigo)).not.toContain('tensao_fora');
  });
});

describe('zero e mapa', () => {
  const base = (digitais: OscilografiaNormalizada['digitais']): OscilografiaNormalizada => ({
    ...dados,
    digitais,
  });
  const d78 = dados.digitais.find((c) => c.id === '78')!;
  const dP = dados.digitais.find((c) => c.id === 'P59B')!;

  it('sem TRIP: zero na partida', () => {
    const a = analisarTrip(base([dP]), { mapa });
    expect(a.zero).toMatchObject({ tipo: 'partida', rotulo: 'Partida 59B', amostra: 367 });
  });

  it('sem TRIP nem partida: zero no disparo da oscilografia', () => {
    const a = analisarTrip(base([]), { mapa });
    expect(a.zero.tipo).toBe('disparo');
    expect(a.zero.ms).toBe(Math.round(dados.inicio_falta_ms! * 100) / 100);
  });

  it('canal fora do mapa: vira OUTRO, não manda no zero e avisa', () => {
    const a = analisarTrip(base([{ ...d78, id: 'X1', nome: 'Trip qualquer' }]), { mapa });
    expect(a.zero.tipo).toBe('disparo');
    expect(a.canais[0]).toMatchObject({ canal: 'X1', tipo: 'OUTRO', mapeado: false });
    expect(a.avisos.map((x) => x.codigo)).toContain('canal_sem_mapa');
  });

  it('mapa salvo ganha do template, canal a canal', () => {
    const salvo = normalizarMapa([{ canal: '78', tipo: 'OUTRO', nome_curto: 'Bobina' }]);
    const a = analisarTrip(dados, { mapa: resolverMapa(salvo, 'pextron-urp6000') });
    expect(a.zero.tipo).toBe('partida');
    expect(a.canais.find((c) => c.canal === '78')).toMatchObject({ nome_curto: 'Bobina', tipo: 'OUTRO', cor: 'cinza' });
  });

  it('template URP-6000 e sugestão pelo nome', () => {
    const t = templateUrp6000();
    expect(t.find((c) => c.canal === '78')).toMatchObject({ tipo: 'TRIP', funcao: '78', nome_curto: 'TRIP 78', ponto: 65 });
    expect(t.find((c) => c.canal === '51A')).toMatchObject({ tipo: 'TRIP', funcao: '51', fase: 'A' });
    expect(t.find((c) => c.canal === 'P59B')).toMatchObject({ tipo: 'PARTIDA', funcao: '59', fase: 'B' });
    expect(t.find((c) => c.canal === '62BF')).toMatchObject({ tipo: 'TRIP', funcao: '50BF' });
    expect(t.find((c) => c.canal === 'CLOSE')).toMatchObject({ tipo: 'COMANDO_FECHAR' });
    expect(sugerirCanal('IN3', 'Trip salto vetorial (78)')).toMatchObject({ tipo: 'TRIP', funcao: '78', nome_curto: 'TRIP 78' });
    expect(sugerirCanal('IN1', '52b disjuntor aberto')).toMatchObject({ tipo: 'ESTADO_DJ', contato: 'b' });
    expect(sugerirCanal('IN9', 'Entrada livre')).toMatchObject({ tipo: 'OUTRO' });
  });

  it('normalizarMapa descarta tipo/cor inválidos e limita textos', () => {
    const m = normalizarMapa([{ canal: ' 78 ', tipo: 'XPTO', cor: '#f00', nome_curto: 'x'.repeat(99), fase: 'Z' }, 'lixo', { tipo: 'TRIP' }]);
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ canal: '78', tipo: 'OUTRO', cor: 'cinza', fase: null });
    expect(m[0].nome_curto).toHaveLength(24);
  });
});
