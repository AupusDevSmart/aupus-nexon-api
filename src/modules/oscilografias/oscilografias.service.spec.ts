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
});
