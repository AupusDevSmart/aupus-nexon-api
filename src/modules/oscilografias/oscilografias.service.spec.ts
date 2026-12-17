import { zerarColunasRevisao } from '../rele-oscilografia/colunas-revisao';
import { OscilografiasService } from './oscilografias.service';

const LINHA = {
  id: 'OSC1', equipamento_id: 'DJ1', rele_id: 'RELE1', log_mqtt_id: null, origem: 'varredura', status_download: 'completa',
  disparo_em: new Date(), disparo_detectado: null, protecao_codigo: null, protecao_fases: null, catalog_id: 'pextron-urp6000',
  indice_rele: 0, carimbo: 1n, soma: 1n, progresso: 0, erro: null, motivo: null, comentario: null, aberta_em: null, aberta_por: null,
  analisada_em: null, analisada_por: null, baixada_em: new Date(), created_at: new Date(), updated_at: new Date(),
  equipamento_nome: 'DJ', aberta_por_nome: null, analisada_por_nome: null,
};

function montar() {
  const queryRaw = jest.fn(async (s: TemplateStringsArray, ..._v: unknown[]): Promise<unknown[]> => {
    const q = s.join('?');
    if (q.includes('FROM rele_oscilografias o')) return [{ ...LINHA }];
    if (q.includes('SET vista_em = now(), aberta_por')) return [{ analisada_em: null }];
    return [];
  });
  const prisma = { $queryRaw: queryRaw, $executeRaw: jest.fn(async () => 1) } as any;
  const scope = { assertEntityInScope: jest.fn(async () => undefined) } as any;
  const auditoria = { registrar: jest.fn(async () => undefined) } as any;
  const rele = { naFila: () => false, progressoAoVivo: () => null, resolver: jest.fn(async () => null) } as any;
  const svc = new OscilografiasService(prisma, scope, auditoria, rele);
  jest.spyOn(svc as any, 'normalizar').mockResolvedValue({ taxa_hz: 960 });
  return { svc, queryRaw };
}

describe('OscilografiasService', () => {
  beforeEach(() => zerarColunasRevisao(true));
  afterAll(() => zerarColunasRevisao());

  it('1ª abertura com usuário sem id grava aberta_por nulo (nunca "" — FK de usuarios)', async () => {
    const { svc, queryRaw } = montar();
    await svc.dados('OSC1', { id: '  ', role: 'admin' } as any);
    const upd = queryRaw.mock.calls.find((c) => (c[0] as TemplateStringsArray).join('?').includes('SET vista_em = now(), aberta_por'))!;
    expect(upd).toBeTruthy();
    expect(upd[1]).toBeNull();
  });

  it('sem as colunas da 14e: lista vazia, sem consultar a tabela', async () => {
    zerarColunasRevisao(false);
    const { svc, queryRaw } = montar();
    expect(await svc.listar('DJ1')).toEqual({ itens: [], nao_analisadas: 0 });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('/rele-oscilografia/:id/comtrade: mesmo arquivo de /oscilografias/:id/comtrade, escopo no relé', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-14T19:00:00Z'));
    try {
      const { svc } = montar();
      const scope = (svc as any).scope.assertEntityInScope as jest.Mock;
      (svc as any).normalizar.mockResolvedValue({
        taxa_hz: 960, freq_nominal: 60, inicio: '2026-12-12T19:09:48.634Z', inicio_falta_ms: 1, abertura_ms: null, duracao_ms: 2,
        analogicos: [{ id: 'VA', fase: 'A', unidade: 'kV', amostras: [1, -1] }], digitais: [], validado_em_bancada: false,
      });
      const user = { id: 'U1', role: 'admin' } as any;
      const novo = await svc.comtrade('OSC1', user);
      expect(scope).toHaveBeenLastCalledWith('equipamento', 'DJ1', user);
      const antigo = await svc.comtradeDoRele('OSC1', user);
      expect(scope).toHaveBeenLastCalledWith('equipamento', 'RELE1', user);
      expect(antigo.nome).toBe('DJ_20261212_160948.zip');
      expect(antigo.zip.equals(novo.zip)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('pendente do relé fora da fila aparece como erro «Não baixou…»', async () => {
    const { svc, queryRaw } = montar();
    queryRaw.mockImplementation(async (s: TemplateStringsArray): Promise<unknown[]> => {
      const q = s.join('?');
      if (q.includes('FROM rele_oscilografias o')) return [{ ...LINHA, status_download: 'pendente', erro: 'antigo' }];
      return [];
    });
    const d = await svc.obter('OSC1');
    expect(d).toMatchObject({ status: 'erro', erro: 'Não baixou. Baixe de novo do relé.', nao_analisada: false });
  });

  // ------------------------------------------------------------------ NEXON-230
  const NORMALIZADO = {
    taxa_hz: 960, freq_nominal: 60, inicio: '2026-12-14T18:20:13.522Z', inicio_falta_ms: 10, abertura_ms: null, duracao_ms: 20,
    analogicos: [
      { id: 'VA', fase: 'A', unidade: 'kV', amostras: [1, -1] },
      { id: 'IA', fase: 'A', unidade: 'A', amostras: [10, -10], fator: 0.5 },
    ],
    digitais: [{ id: '78', nome: 'Trip salto vetorial (78)', amostras: [0, 1] }],
    validado_em_bancada: false,
    relacoes: { rtp: 120, rtc: 80 },
  };

  function comConfig(cfg: Record<string, unknown> | null, metadados: Record<string, unknown> | null = null) {
    const m = montar();
    (m.svc as any).normalizar.mockResolvedValue(NORMALIZADO);
    m.queryRaw.mockImplementation(async (s: TemplateStringsArray): Promise<unknown[]> => {
      const q = s.join('?');
      if (q.includes('FROM rele_oscilografias o')) return [{ ...LINHA, aberta_em: new Date() }];
      if (q.includes('FROM rele_oscilografia_config')) return cfg ? [cfg] : [];
      if (q.includes('SELECT metadados AS m')) return [{ m: metadados }];
      return [];
    });
    return m;
  }

  it('/dados traz a análise (zero no TRIP 78 pelo template) e grava o metadado', async () => {
    const { svc } = comConfig(null);
    const d = await svc.dados('OSC1', { id: 'U1', role: 'admin' } as any);
    expect(d.analise.zero).toMatchObject({ tipo: 'trip', rotulo: 'TRIP 78', amostra: 1 });
    expect(d.reescala).toEqual({ aplicada: null, sugerida: null });
    const exec = (svc as any).prisma.$executeRaw as jest.Mock;
    const grava = exec.mock.calls.find((c) => (c[0] as TemplateStringsArray).join('?').includes('SET metadados ='));
    expect(grava).toBeTruthy();
    expect(JSON.parse(grava[1] as string)).toMatchObject({ chave: expect.any(String), analise: { zero: { rotulo: 'TRIP 78' } } });
  });

  it('RTP real diferente da do relé: sugere reescala; aceita, multiplica as tensões e audita', async () => {
    const cfg = { mapa: null, rtp_real: 70, rtc_real: null, tensao_nominal_kv: null, ajuste_78_graus: null, updated_at: null, atualizado_por_nome: null };
    const { svc } = comConfig(cfg);
    const d = await svc.dados('OSC1', { id: 'U1', role: 'admin' } as any);
    expect(d.reescala.sugerida).toMatchObject({ fator_tensao: 0.583333, fator_corrente: 1, rtp_usado: 120, rtp_real: 70 });
    expect(d.analise.avisos.map((a) => a.codigo)).toContain('relacao_diferente');
    expect(d.analogicos[0].amostras).toEqual([1, -1]);

    await svc.atualizar('OSC1', { reescalar: true }, { id: 'U1', role: 'admin', nome: 'Ana' } as any);
    const exec = (svc as any).prisma.$executeRaw as jest.Mock;
    const upd = exec.mock.calls.find((c) => (c[0] as TemplateStringsArray).join('?').includes("'{reescala}'"));
    expect(JSON.parse(upd[1] as string)).toMatchObject({ fator_tensao: 0.583333, por: 'U1', por_nome: 'Ana' });
    const aud = (svc as any).auditoria.registrar as jest.Mock;
    expect(aud).toHaveBeenCalledWith(expect.objectContaining({ acao: 'oscilografia_reescalada', objetoId: 'OSC1' }));

    const { svc: s2 } = comConfig(cfg, { reescala: { fator_tensao: 0.5, fator_corrente: 1, rtp_usado: 120, rtp_real: 60, rtc_usado: 80, rtc_real: null, em: 'x', por: 'U1', por_nome: 'Ana' } });
    const d2 = await s2.dados('OSC1', { id: 'U1', role: 'admin' } as any);
    expect(d2.analogicos[0].amostras).toEqual([0.5, -0.5]);
    expect(d2.analogicos[1].amostras).toEqual([10, -10]);
    expect(d2.reescala.aplicada).toMatchObject({ fator_tensao: 0.5, por_nome: 'Ana' });
  });

  it('reescalar sem RTP/RTC real no cadastro: 400', async () => {
    const { svc } = comConfig(null);
    await expect(svc.atualizar('OSC1', { reescalar: true }, { id: 'U1', role: 'admin' } as any)).rejects.toThrow(/nada a reescalar/);
  });

  it('salvar cadastro do relé: grava só o válido e audita o que mudou por canal', async () => {
    const { svc } = comConfig(null);
    (svc as any).rele.resolver.mockResolvedValue({ releId: 'RELE1', nome: 'URP DJ-MED', catalogId: 'pextron-urp6000' });
    const user = { id: 'U1', role: 'admin', nome: 'Ana' } as any;
    await svc.salvarConfigRele(
      { equipamento_id: 'DJ1', mapa: [{ canal: '78', tipo: 'TRIP', funcao: '78', nome_curto: 'TRIP 78', cor: 'vermelho', descricao: 'x' }], rtp_real: 70 },
      user,
    );
    const exec = (svc as any).prisma.$executeRaw as jest.Mock;
    const ins = exec.mock.calls.find((c) => (c[0] as TemplateStringsArray).join('?').includes('INSERT INTO rele_oscilografia_config'));
    expect(ins[1]).toBe('RELE1');
    expect(JSON.parse(ins[2] as string)[0]).toMatchObject({ canal: '78', tipo: 'TRIP' });
    expect(ins[3]).toBe(70);
    const aud = (svc as any).auditoria.registrar as jest.Mock;
    const reg = aud.mock.calls.find((c) => c[0].acao === 'oscilografia_config_rele')[0];
    expect(reg).toMatchObject({ objetoTipo: 'rele_oscilografia_config', objetoId: 'RELE1' });
    expect(reg.mensagem).toMatch(/Ana alterou o cadastro de oscilografia do relé URP DJ-MED/);
    expect(reg.detalhes.canais_alterados).toEqual(['78']);
    expect(reg.detalhes.mudancas).toEqual(expect.arrayContaining([{ campo: 'rtp_real', antes: null, depois: 70 }]));
  });
});
