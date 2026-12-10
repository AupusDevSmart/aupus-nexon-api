import { LogsMqttService } from './logs-mqtt.service';

/** NEXON-197: reconhecer vira evento próprio (quem reconheceu) e grava auditoria — só na 1ª vez. */
describe('LogsMqttService.reconhecer', () => {
  const evento = {
    id: 'log1                      ',
    tipo: 'alerta',
    equipamento_id: 'eq1                       ',
    mensagem: 'Rele: 78 · Salto vetorial atuada',
    severidade: 'CRITICA',
    created_at: new Date('2026-12-10T10:24:44Z'),
    usuario_id: null,
    dados_snapshot: { kind: 'protecao_rele', codigo: '78' },
  };

  function montar(linhasMarcadas: number) {
    const prisma: any = {
      logs_mqtt: {
        findUnique: jest.fn().mockResolvedValue(evento),
        create: jest.fn().mockResolvedValue({ id: 'novo' }),
      },
      equipamentos: {
        findUnique: jest.fn().mockResolvedValue({ nome: 'Rele', tag: 'RL', planta_id: null, unidade_id: 'un1', unidade: { planta_id: 'pl1' } }),
      },
      $executeRaw: jest.fn().mockResolvedValue(linhasMarcadas),
    };
    const scope: any = { assertEntityInScope: jest.fn(), acessoPorEquipamento: jest.fn().mockResolvedValue(false) };
    const auditoria: any = { registrar: jest.fn() };
    return { svc: new LogsMqttService(prisma, scope, auditoria), prisma, auditoria };
  }

  const user: any = { id: 'u1', nome: 'Diego', role: 'super_admin' };

  it('primeiro reconhecimento cria evento com quem reconheceu e audita', async () => {
    const { svc, prisma, auditoria } = montar(1);
    const r = await svc.reconhecer('log1', user, { dispositivo: 'Chrome no macOS', ip: '1.2.3.4' } as any);
    expect(r).toEqual({ ok: true, reconhecido_por: 'Diego' });
    const criado = prisma.logs_mqtt.create.mock.calls[0][0].data;
    expect(criado.tipo).toBe('reconhecimento');
    expect(criado.usuario_id).toBe('u1');
    expect(criado.mensagem).toBe('Reconhecido por Diego: Rele: 78 · Salto vetorial atuada');
    expect(criado.dados_snapshot.evento_id).toBe('log1');
    const aud = auditoria.registrar.mock.calls[0][0];
    expect(aud.acao).toBe('evento_reconhecido');
    expect(aud.objetoTipo).toBe('log_mqtt');
    expect(aud.objetoId).toBe('log1');
    expect(aud.plantaIds).toEqual(['pl1']);
    expect(aud.unidadeIds).toEqual(['un1']);
    expect(aud.dispositivo).toBe('Chrome no macOS');
  });

  it('já reconhecido: não duplica evento nem auditoria', async () => {
    const { svc, prisma, auditoria } = montar(0);
    await svc.reconhecer('log1', user);
    expect(prisma.logs_mqtt.create).not.toHaveBeenCalled();
    expect(auditoria.registrar).not.toHaveBeenCalled();
  });

  it('comando reconhecido não vira evento (não vaza comando de outro usuário)', async () => {
    const { svc, prisma } = montar(1);
    prisma.logs_mqtt.findUnique.mockResolvedValue({ ...evento, tipo: 'comando', usuario_id: 'u1' });
    await svc.reconhecer('log1', user);
    expect(prisma.logs_mqtt.create).not.toHaveBeenCalled();
  });
});
