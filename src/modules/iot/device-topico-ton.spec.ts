import { IoTService } from './iot.service';

/** GYN 03/12/2026: 2 TONs no mesmo roteador; inversores da TON_UFV ganharam o tópico da TON_RELE. */
describe('tópico do device = TON que o lê (para na 1ª TON)', () => {
  const diagrama = (ufv: string) => ({
    components: [
      { id: 'r', type: 'wifi_router', props: {} },
      { id: 'tu', type: 'ton1', props: { mqtt_topic_base: ufv } },
      { id: 'tr', type: 'ton1', props: { mqtt_topic_base: 'H/GO/GYN/RELE' } },
      { id: 'i1', type: 'inversor', props: { name: 'Inversor', modbus_address: 1, catalog_id: 'x', equipamento_id: 'INV1' } },
    ],
    connections: [
      { from: { componentId: 'i1' }, to: { componentId: 'tu' } },
      { from: { componentId: 'tu' }, to: { componentId: 'r' } },
      { from: { componentId: 'tr' }, to: { componentId: 'r' } },
    ],
  });
  const montar = (atual: string | null) => {
    const updates: any[] = [];
    const tx = {
      equipamentos: {
        findFirst: jest.fn(async () => ({ id: 'INV1', topico_mqtt: atual })),
        update: jest.fn(async (a: any) => { updates.push(a); return {}; }),
      },
      iot_projetos: { findFirst: jest.fn(async () => ({ unidade_id: 'U' })) },
    };
    const svc = new IoTService({} as any, {} as any, {} as any) as any;
    return { svc, tx, updates };
  };

  it('TON do device sem tópico → NÃO herda o tópico de outra TON pelo roteador', async () => {
    const { svc, tx, updates } = montar(null);
    await svc.ensureDeviceEquipamentos(tx, 'P', diagrama(''));
    expect(updates).toHaveLength(0);
  });

  it('tópico errado herdado de outra TON do diagrama é corrigido', async () => {
    const { svc, tx, updates } = montar('H/GO/GYN/RELE/Inversor_1/data');
    await svc.ensureDeviceEquipamentos(tx, 'P', diagrama('H/GO/GYN/UFV'));
    expect(updates[0]?.data?.topico_mqtt).toBe('H/GO/GYN/UFV/Inversor_1/data');
  });

  it('tópico de firmware manual (fora do diagrama) segue intocado', async () => {
    const { svc, tx, updates } = montar('CAMPO/OUTRO/inv/data');
    await svc.ensureDeviceEquipamentos(tx, 'P', diagrama('H/GO/GYN/UFV'));
    expect(updates).toHaveLength(0);
  });
});
