import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OscilografiaNormalizada } from './oscilografia.types';
import {
  naoAnalisada,
  progressoValido,
  resumoNormalizada,
  rotuloOscilografia,
  statusAoAbrir,
  statusAoMarcar,
  TransicaoInvalida,
} from './oscilografias-regras';
import { OscilografiasStorageService } from './oscilografias-storage.service';

const dados = (): OscilografiaNormalizada => ({
  taxa_hz: 960,
  freq_nominal: 60,
  inicio: '2026-12-14T13:02:11.120Z',
  inicio_falta_ms: 100,
  abertura_ms: 183.3,
  duracao_ms: 4.2,
  analogicos: [
    { id: 'VA', fase: 'A', unidade: 'kV', amostras: [0.1, 0.2, 0.3, 0.4] },
    { id: 'IA', fase: 'A', unidade: 'A', amostras: [1, 2, 3] },
  ],
  digitais: [{ id: '52', nome: 'Disjuntor fechado', amostras: [1, 1, 0, 0] }],
  validado_em_bancada: false,
});

describe('oscilografias — rótulo', () => {
  it('proteção do dicionário leva o número ANSI', () => {
    expect(rotuloOscilografia('59', 'bandeirola')).toBe('Sobretensão (59)');
    expect(rotuloOscilografia(' 51 ', 'bandeirola')).toBe('Sobrecorrente (51)');
  });
  it('sem proteção: «Abertura sem comando»; pedido manual: «Baixada do relé»', () => {
    expect(rotuloOscilografia(null, 'abertura_sem_comando')).toBe('Abertura sem comando');
    expect(rotuloOscilografia('', 'bandeirola')).toBe('Abertura sem comando');
    expect(rotuloOscilografia(null, 'manual')).toBe('Baixada do relé');
  });
  it('dicionário do driver vale primeiro; código desconhecido não vira texto bruto', () => {
    expect(rotuloOscilografia('59', 'bandeirola', { '59': { texto: 'Sobretensão de fase' } })).toBe('Sobretensão de fase (59)');
    expect(rotuloOscilografia('99', 'bandeirola')).toBe('Proteção (99)');
  });
});

describe('oscilografias — status', () => {
  it('primeira abertura: nova → pendente; os outros ficam', () => {
    expect(statusAoAbrir('nova')).toBe('pendente');
    expect(statusAoAbrir('pendente')).toBe('pendente');
    expect(statusAoAbrir('analisada')).toBe('analisada');
    expect(statusAoAbrir('baixando')).toBe('baixando');
  });
  it('marcar e desmarcar analisada', () => {
    expect(statusAoMarcar('nova', true)).toBe('analisada');
    expect(statusAoMarcar('pendente', true)).toBe('analisada');
    expect(statusAoMarcar('analisada', true)).toBe('analisada');
    expect(statusAoMarcar('analisada', false)).toBe('pendente');
    expect(statusAoMarcar('pendente', false)).toBe('pendente');
    expect(statusAoMarcar('nova', false)).toBe('nova');
  });
  it('baixando e erro não se marcam', () => {
    expect(() => statusAoMarcar('baixando', true)).toThrow(TransicaoInvalida);
    expect(() => statusAoMarcar('erro', true)).toThrow(TransicaoInvalida);
  });
  it('não analisada = nova ou pendente', () => {
    expect(['baixando', 'nova', 'pendente', 'analisada', 'erro'].filter(naoAnalisada)).toEqual(['nova', 'pendente']);
  });
  it('progresso inteiro de 0 a 100', () => {
    expect(progressoValido(-3)).toBe(0);
    expect(progressoValido(42.6)).toBe(43);
    expect(progressoValido(180)).toBe(100);
    expect(progressoValido(NaN)).toBe(0);
  });
});

describe('oscilografias — resumo do JSON', () => {
  it('extrai taxa, amostras (maior canal) e tempos', () => {
    expect(resumoNormalizada(dados())).toEqual({ taxa_hz: 960, freq_nominal: 60, amostras: 4, inicio_falta_ms: 100, abertura_ms: 183.3 });
  });
  it('recusa JSON sem o mínimo', () => {
    expect(() => resumoNormalizada({ ...dados(), taxa_hz: 0 })).toThrow(/taxa_hz/);
    expect(() => resumoNormalizada({ ...dados(), analogicos: [] })).toThrow(/analógicos/);
    expect(() => resumoNormalizada({ ...dados(), inicio: 'ontem' })).toThrow(/inicio/);
  });
});

describe('OscilografiasStorageService', () => {
  let dir: string;
  const antes = process.env.OSCILOGRAFIAS_STORAGE_DIR;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'osc-'));
    process.env.OSCILOGRAFIAS_STORAGE_DIR = dir;
  });
  afterEach(async () => {
    process.env.OSCILOGRAFIAS_STORAGE_DIR = antes;
    await rm(dir, { recursive: true, force: true });
  });

  it('salva em <equipamento>/<id>.json sem deixar temporário e lê de volta', async () => {
    const s = new OscilografiasStorageService();
    const rel = await s.salvar('01kabcdef0123456789abcdefg', 'osc0001', dados());
    expect(rel).toBe('01kabcdef0123456789abcdefg/osc0001.json');
    expect(await readdir(join(dir, '01kabcdef0123456789abcdefg'))).toEqual(['osc0001.json']);
    expect(JSON.parse(await readFile(join(dir, rel), 'utf8'))).toEqual(dados());
    expect(await s.ler(rel)).toEqual(dados());
    expect(await s.ler('nao/existe.json')).toBeNull();
    await s.remover(rel);
    expect(await s.ler(rel)).toBeNull();
  });

  it('não sai da pasta (ids e caminhos maliciosos)', async () => {
    const s = new OscilografiasStorageService();
    await expect(s.salvar('../etc', 'x', dados())).rejects.toThrow(/id inválido/);
    await expect(s.salvar('eq', '../../x', dados())).rejects.toThrow(/id inválido/);
    expect(() => s.absoluto('../fora.json')).toThrow(/fora do storage/);
    expect(() => s.absoluto('/etc/passwd')).toThrow(/fora do storage/);
    expect(await s.ler('../fora.json')).toBeNull();
  });
});
