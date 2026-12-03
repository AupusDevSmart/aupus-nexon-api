import { IoTService } from './iot.service';

/** TON excluída do diagrama (03/12/2026, GYN): sai do cadastro e solta BO/BI/AI no mesmo save. */
describe('TON excluída do diagrama', () => {
  const montar = (opts: { tipo?: string; emOutro?: number } = {}) => {
    const exec: string[] = [];
    const tx = {
      $queryRaw: jest.fn(async (s: TemplateStringsArray) => {
        const sql = s.join('?');
        if (sql.includes('FROM equipamentos e')) return opts.tipo === undefined ? [{ tipo: 'TON4V2', nome: 'TON' }] : opts.tipo ? [{ tipo: opts.tipo, nome: null }] : [];
        if (sql.includes('FROM iot_projetos')) return [{ n: opts.emOutro ?? 0 }];
        return [];
      }),
      $executeRaw: jest.fn(async (s: TemplateStringsArray) => { exec.push(s.join('?')); return 1; }),
    };
    const svc = new IoTService({} as any, {} as any, {} as any) as any;
    return { svc, tx, exec };
  };

  it('solta BO/BI/AI e o espelho, e tira a TON do cadastro sem MAC/tópico', async () => {
    const { svc, tx, exec } = montar();
    expect(await svc.aposentarTonsRemovidas(tx, 'PRJ', ['T4V2 '])).toEqual(['T4V2']);
    for (const t of ['ton_bo', 'ton_bi', 'ton_ai']) expect(exec.some((q) => q.startsWith(`UPDATE ${t} SET equipamento_ponto_id = NULL`))).toBe(true);
    expect(exec.some((q) => q.includes('UPDATE iot_vinculos') && q.includes('fonte_equipamento_id'))).toBe(true);
    expect(exec.find((q) => q.startsWith('UPDATE equipamentos'))).toMatch(/deleted_at = now\(\), mac_address = NULL, topico_mqtt = NULL/);
  });

  it('não toca TON que segue em outro projeto, nem equipamento que não é TON', async () => {
    const outro = montar({ emOutro: 1 });
    expect(await outro.svc.aposentarTonsRemovidas(outro.tx, 'PRJ', ['T'])).toEqual([]);
    expect(outro.exec).toHaveLength(0);
    const rele = montar({ tipo: 'RELE' });
    expect(await rele.svc.aposentarTonsRemovidas(rele.tx, 'PRJ', ['R'])).toEqual([]);
    expect(rele.exec).toHaveLength(0);
  });

  it('TONs do diagrama pelo equipamento_id (só nós ton*)', () => {
    const { svc } = montar();
    const ids = svc.tonEquipIds({ components: [
      { id: 'a', type: 'ton4v2', props: { equipamento_id: 'X' } },
      { id: 'b', type: 'ton1', props: { equipamento_id: 'Y' } },
      { id: 'c', type: 'rele_protecao', props: { equipamento_id: 'Z' } },
    ] });
    expect([...ids].sort()).toEqual(['X', 'Y']);
  });
});
