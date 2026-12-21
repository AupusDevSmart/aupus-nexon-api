import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { RegrasNotificacaoService } from './regras-notificacao.service';
import { diffRegra, resumirAlteracoes, rotuloGrupos } from './regras-notificacao-auditoria';

const ponto = (codigo: string, evento: string, disponivel = true) => ({ codigo, rotulo: codigo, evento, disponivel, motivo: disponivel ? null : 'sem_origem' });
const CATALOGO: Record<string, any[]> = {
  dj: [ponto('trip_59', 'falha'), ponto('abertura_sem_comando', 'alerta'), ponto('mola_descarregada', 'alerta', false)],
  inv: [ponto('inversor_falha', 'falha'), ponto('sem_comunicacao', 'sem_comunicacao')],
};
const INFOS: Record<string, any> = {
  dj: { id: 'dj', nome: 'DJ-Geral', tipo: 'Disjuntor', unidade_id: 'u1', unidade: 'Cabine', planta_id: 'p1', planta: 'Usina 1', proprietario_id: 'dono' },
  inv: { id: 'inv', nome: 'INV-01', tipo: 'Inversor', unidade_id: 'u2', unidade: 'Usina', planta_id: 'p2', planta: 'Usina 2', proprietario_id: 'dono' },
};
const base = {
  id: 'r1', nome: 'Falhas', evento: null, itens: [{ equipamento_id: 'dj', pontos: ['trip_59'] }], eventos: ['falha'], equipamento_ids: ['dj'], planta_ids: ['p1'],
  canais: ['push', 'email'], papeis: ['admin'], usuario_ids: [], ativo: true, vale_desde: new Date(0), created_at: new Date(), updated_at: new Date(), deleted_at: null,
};
const PESSOAS = [
  { id: 'op', nome: 'Otávio', papel: 'operador', email: null, telefone: null },
  { id: 'aup', nome: 'Ana', papel: 'admin', email: null, telefone: null },
];

function montar({ plantas = null as string[] | null, equips = null as string[] | null, atual = {} } = {}) {
  const prisma = {
    regras_notificacao: {
      create: jest.fn(async ({ data }) => ({ ...base, ...data })),
      update: jest.fn(async ({ data }) => ({ ...base, ...atual, ...data })),
      findFirst: jest.fn(async () => ({ ...base, ...atual })),
    },
    usuarios: { findMany: jest.fn(async () => [{ id: 'op', nome: 'Otávio', role: 'operador' }]) },
  };
  const scope = { getScope: jest.fn(async () => plantas), getEquipamentosScope: jest.fn(async () => equips), isScoped: (s: unknown) => Array.isArray(s) };
  const auditoria = { registrar: jest.fn(async (_: any) => undefined) };
  const pontos = { porEquipamento: jest.fn(async (ids: string[]) => new Map(ids.map((i) => [i, CATALOGO[i] ?? []]))) };
  const acesso = {
    infos: jest.fn(async (ids: string[]) => new Map(ids.filter((i) => INFOS[i]).map((i) => [i, INFOS[i]]))),
    porEquipamento: jest.fn(async (infos: any[]) => new Map(infos.map((i) => [i.id, PESSOAS]))),
  };
  const service = new RegrasNotificacaoService(prisma as any, scope as any, auditoria as any, pontos as any, acesso as any);
  return { service, prisma, auditoria };
}

const admin = { id: 'u1', role: 'admin', nome: 'Ana', email: 'ana@x.com' };
const dono = { id: 'dono', role: 'proprietario', nome: 'Davi' };
const dto = (x: object = {}) => ({ nome: ' Falhas ', itens: [{ equipamento_id: 'dj', pontos: ['trip_59', 'abertura_sem_comando'] }], canais: ['push'], papeis: ['admin'], ...x });

describe('RegrasNotificacaoService (NEXON-247)', () => {
  it('deriva eventos, equipamentos e plantas dos pontos e grava na trilha', async () => {
    const { service, prisma, auditoria } = montar();
    await service.create(dto({ itens: [{ equipamento_id: 'dj', pontos: ['trip_59'] }, { equipamento_id: 'inv', pontos: ['sem_comunicacao'] }] }), admin);
    const data = prisma.regras_notificacao.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ nome: 'Falhas', eventos: ['falha', 'sem_comunicacao'], equipamento_ids: ['dj', 'inv'], planta_ids: ['p1', 'p2'] });
    const r = auditoria.registrar.mock.calls[0][0];
    expect(r.acao).toBe('regra_notificacao');
    expect(r.plantaIds).toEqual(['p1', 'p2']);
    expect(r.mensagem).toContain('Notificação criada — Falhas: Falha, Sem comunicação · DJ-Geral, INV-01 (Usina 1, Usina 2)');
    expect(r.detalhes.notificacao.equipamentos[0].pontos).toEqual(['trip_59']);
  });

  it('recusa ponto que não é do tipo do equipamento e ponto sem origem', async () => {
    const { service } = montar();
    await expect(service.create(dto({ itens: [{ equipamento_id: 'dj', pontos: ['inversor_falha'] }] }), admin)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create(dto({ itens: [{ equipamento_id: 'dj', pontos: ['mola_descarregada'] }] }), admin)).rejects.toThrow('sem origem');
  });

  it('ponto que perdeu a origem depois de salvo não impede a edição', async () => {
    const itens = [{ equipamento_id: 'dj', pontos: ['mola_descarregada'] }];
    const { service, prisma } = montar({ atual: { itens } });
    await service.update('r1', { itens: [{ equipamento_id: 'dj', pontos: ['mola_descarregada', 'trip_59'] }] }, admin);
    expect(prisma.regras_notificacao.update).toHaveBeenCalled();
  });

  it('exige quem recebe', async () => {
    await expect(montar().service.create(dto({ papeis: [] }), admin)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('pessoa sem acesso aos equipamentos é recusada', async () => {
    const { service } = montar();
    await expect(service.create(dto({ usuario_ids: ['estranho'] }), admin)).rejects.toThrow('sem acesso');
    await expect(service.create(dto({ usuario_ids: ['op'] }), admin)).resolves.toBeTruthy();
  });

  it('quem tem escopo só usa equipamento dele e não inclui a equipe Aupus', async () => {
    const { service } = montar({ plantas: ['p1'] });
    await expect(service.create(dto({ itens: [{ equipamento_id: 'inv', pontos: ['inversor_falha'] }], papeis: ['operador'] }), dono)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.create(dto({ papeis: ['admin'] }), dono)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.create(dto({ papeis: ['operador'], usuario_ids: ['aup'] }), dono)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create(dto({ papeis: ['operador'] }), dono)).resolves.toBeTruthy();
    const { pessoas, grupos } = await service.destinatariosPossiveis(['dj'], dono);
    expect(pessoas.map((p) => p.id)).toEqual(['op']);
    expect(grupos.map((g) => g.id)).toEqual(['operadores']);
  });

  it('notificação com equipamento não liberado ao operador não abre', async () => {
    await expect(montar({ plantas: ['p1'], equips: ['outro'] }).service.findOne('r1', { id: 'op', role: 'operador' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('edição audita só o que mudou; trocar pontos ou religar reinicia a validade', async () => {
    const { service, prisma, auditoria } = montar();
    await service.update('r1', { canais: ['email', 'push'] }, admin);
    expect(prisma.regras_notificacao.update).not.toHaveBeenCalled();
    await service.update('r1', { ativo: false, canais: ['whatsapp'] }, admin);
    expect(auditoria.registrar.mock.calls[0][0].detalhes.campos_alterados).toEqual(['canais', 'ativo']);
    expect(auditoria.registrar.mock.calls[0][0].mensagem).toContain('canais: WhatsApp; desativada');
    expect(prisma.regras_notificacao.update.mock.calls[0][0].data.vale_desde).toBeUndefined();
    await service.update('r1', { itens: [{ equipamento_id: 'dj', pontos: ['abertura_sem_comando'] }] }, admin);
    expect(prisma.regras_notificacao.update.mock.calls[1][0].data.vale_desde).toBeInstanceOf(Date);
  });

  it('exclusão é lógica e auditada', async () => {
    const { service, auditoria, prisma } = montar();
    await service.remove('r1', admin);
    expect(prisma.regras_notificacao.update.mock.calls[0][0].data.deleted_at).toBeInstanceOf(Date);
    expect(auditoria.registrar.mock.calls[0][0].mensagem).toContain('excluida');
  });
});

describe('auditoria da notificação', () => {
  it('compara listas e itens sem ordem', () => {
    expect(diffRegra({ canais: ['a', 'b'], itens: [{ equipamento_id: 'x', pontos: ['1', '2'] }] }, { canais: ['b', 'a'], itens: [{ equipamento_id: 'x', pontos: ['2', '1'] }] })).toEqual([]);
    expect(resumirAlteracoes(diffRegra({ itens: [] }, { itens: [{ equipamento_id: 'x', pontos: ['1'] }] }))).toBe('equipamentos e pontos');
  });
  it('todos os grupos = Todos', () => {
    expect(rotuloGrupos(['admin', 'operador', 'proprietario', 'analista_automacao'])).toEqual(['Todos']);
    expect(rotuloGrupos(['analista_operacao'])).toEqual(['Analistas']);
  });
});
