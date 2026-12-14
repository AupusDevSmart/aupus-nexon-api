import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ContasClienteService } from './contas-cliente.service';

/** NEXON-224: adicionar no proprietário um usuário que já existe em outro. */
describe('adicionar usuário existente (NEXON-224)', () => {
  const CONTA = { id: 'C2', nome: 'Fazenda B', documento: null, titular_id: 'T2', ativo: true };
  const req = { id: 'T2', nome: 'Titular B', role: 'proprietario' } as any;

  function montar(opts: { papel?: string; contas?: Array<{ conta_id: string; papel: string }>; usuario?: any } = {}) {
    const usuario = opts.usuario === undefined
      ? { id: 'U1 ', nome: 'João', email: 'joao@x.com', telefone: '62999990000' }
      : opts.usuario;
    const prisma: any = {
      usuarios: {
        findFirst: jest.fn().mockResolvedValue(usuario),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const scope: any = { getConta: jest.fn().mockResolvedValue({ contaId: 'C2', papel: 'titular', plantas: null }), invalidarAcesso: jest.fn() };
    const repo: any = {
      porId: jest.fn().mockResolvedValue(CONTA),
      contasDoMembro: jest.fn().mockResolvedValue(opts.contas ?? [{ conta_id: 'C1', papel: 'operador' }]),
      plantasDoTitular: jest.fn().mockResolvedValue(['P1']),
      incluirMembro: jest.fn().mockResolvedValue(undefined),
    };
    const usuarios: any = { papelDoUsuario: jest.fn().mockResolvedValue({ papel: opts.papel ?? 'operador', role: null }), create: jest.fn() };
    const auditoria: any = { registrar: jest.fn().mockResolvedValue(undefined) };
    const svc = new ContasClienteService(prisma, scope, repo, usuarios, {} as any, auditoria, {} as any);
    return { svc, prisma, repo, usuarios, auditoria };
  }

  it('busca por e-mail devolve os dados para preencher e quantos outros proprietários ele tem', async () => {
    const { svc } = montar();
    const r = await svc.buscarPorEmail('C2', ' JOAO@x.com ', req);
    expect(r).toMatchObject({ existe: true, id: 'U1', nome: 'João', papel: 'operador', jaNaConta: false, outrosProprietarios: 1, podeAdicionar: true });
  });

  it('e-mail sem usuário: não existe', async () => {
    const { svc } = montar({ usuario: null });
    expect(await svc.buscarPorEmail('C2', 'novo@x.com', req)).toEqual({ existe: false });
  });

  it('administrador de outro proprietário não é adicionado por aqui', async () => {
    const { svc } = montar({ papel: 'admin_conta' });
    const r = await svc.buscarPorEmail('C2', 'joao@x.com', req);
    expect(r.podeAdicionar).toBe(false);
    expect(r.motivo).toMatch(/Aupus/);
    expect(r.nome).toBeUndefined();
    expect(r.telefone).toBeUndefined();
  });

  it('quem não pode cadastrar não busca', async () => {
    const { svc } = montar();
    await expect(svc.buscarPorEmail('C2', 'joao@x.com', { ...req, role: 'operador' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('mesmos dados: adiciona sem mexer no cadastro', async () => {
    const { svc, prisma, repo, auditoria } = montar();
    const r = await svc.criarMembro('C2', { nome: 'João', email: 'joao@x.com', telefone: '(62) 99999-0000', papel: 'operador' }, req);
    expect(r).toMatchObject({ id: 'U1', existente: true });
    expect(prisma.usuarios.update).not.toHaveBeenCalled();
    expect(auditoria.registrar).not.toHaveBeenCalled();
    expect(repo.incluirMembro).toHaveBeenCalled();
  });

  it('dados mudados sem aceite: recusa e não adiciona', async () => {
    const { svc, prisma, repo } = montar();
    await expect(svc.criarMembro('C2', { nome: 'João Silva', email: 'joao@x.com', papel: 'operador' }, req)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.usuarios.update).not.toHaveBeenCalled();
    expect(repo.incluirMembro).not.toHaveBeenCalled();
  });

  it('dados mudados com aceite: altera o cadastro e grava na trilha os proprietários afetados', async () => {
    const { svc, prisma, auditoria } = montar();
    await svc.criarMembro('C2', { nome: 'João Silva', email: 'joao@x.com', papel: 'operador', atualizarDados: true }, req);
    expect(prisma.usuarios.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'U1' }, data: expect.objectContaining({ nome: 'João Silva' }) }));
    const reg = auditoria.registrar.mock.calls[0][0];
    expect(reg.acao).toBe('usuario_alterado');
    expect(reg.detalhes.antes.nome).toBe('João');
    expect(reg.detalhes.contas_afetadas).toEqual(['C2', 'C1']);
  });
});
