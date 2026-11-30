import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { UsuariosService } from './usuarios.service';

jest.mock('bcryptjs', () => ({ hash: jest.fn().mockResolvedValue('hash-token'), compare: jest.fn() }));
jest.mock('nanoid', () => ({ customAlphabet: jest.fn(() => jest.fn(() => 'convite26')) }));

describe('NEXON-151 — link para criar senha', () => {
  const usuario = { id: 'u1 ', nome: 'Diego', email: 'diego@exemplo.com', status: 'Ativo', is_active: true, role: 'operador' };
  let prisma: any;
  let mail: any;
  let auditoria: any;
  let contas: any;
  let service: UsuariosService;

  beforeEach(() => {
    prisma = {
      usuarios: { findFirst: jest.fn().mockResolvedValue(usuario), update: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'p1' }]),
      $transaction: jest.fn().mockResolvedValue([]),
    };
    mail = {
      linkRedefinirSenha: jest.fn((t: string, e: string) => `https://nexon/redefinir-senha?token=${t}&email=${e}`),
      sendLinkSenhaEmail: jest.fn().mockResolvedValue({ enviado: true }),
    };
    auditoria = { registrar: jest.fn() };
    contas = {
      contasDoMembro: jest.fn().mockResolvedValue([{ conta_id: 'c1', papel: 'admin' }]),
      plantasDoAdmin: jest.fn().mockResolvedValue(['p2']),
    };
    service = new UsuariosService(prisma, {} as any, {} as any, mail, auditoria, undefined, contas);
    jest.spyOn(service, 'assertPodeGerir').mockResolvedValue({ papel: 'operador', role: 'operador' });
  });

  it('gera convite novo, cancela os anteriores, manda o e-mail e audita com conta e planta', async () => {
    const r = await service.enviarLinkCriarSenha('u1', { id: 'adm', nome: 'Ana' });
    expect(service.assertPodeGerir).toHaveBeenCalledWith({ id: 'adm', nome: 'Ana' }, 'u1', 'senha');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // cancela antigos + insere novo
    expect(mail.sendLinkSenhaEmail).toHaveBeenCalledWith('diego@exemplo.com', 'Diego', expect.stringContaining('/redefinir-senha?token='), 7, 'Ana');
    expect(r).toEqual(expect.objectContaining({ enviado: true, email: 'diego@exemplo.com', link: expect.stringContaining('token=') }));
    expect(prisma.usuarios.update).not.toHaveBeenCalled(); // senha atual segue valendo
    expect(auditoria.registrar).toHaveBeenCalledWith(expect.objectContaining({
      acao: 'link_senha_enviado', autorId: 'adm', alvoUsuarioId: 'u1', objetoTipo: 'usuario', resultado: 'ok',
      plantaIds: expect.arrayContaining(['p1', 'p2']),
      detalhes: expect.objectContaining({ enviado: true, email_destino: 'diego@exemplo.com', conta_ids: ['c1'], convite_id: 'convite26' }),
    }));
  });

  it('e-mail que falha ainda devolve o link e audita como erro', async () => {
    mail.sendLinkSenhaEmail.mockResolvedValue({ enviado: false, erro: 'timeout' });
    const r = await service.enviarLinkCriarSenha('u1', { id: 'adm' });
    expect(r.enviado).toBe(false);
    expect(r.link).toContain('token=');
    expect(auditoria.registrar).toHaveBeenCalledWith(expect.objectContaining({
      resultado: 'erro', detalhes: expect.objectContaining({ enviado: false, erro: 'timeout' }),
    }));
  });

  it('usuário que nunca entrou (convite pendente) recebe mesmo inativo', async () => {
    prisma.usuarios.findFirst.mockResolvedValueOnce({ ...usuario, status: 'Inativo', is_active: false });
    prisma.$queryRaw.mockResolvedValueOnce([{ ok: true }]);
    await expect(service.enviarLinkCriarSenha('u1', { id: 'adm' })).resolves.toEqual(expect.objectContaining({ enviado: true }));
  });

  it('recusa desativado de propósito, sem e-mail, inexistente ou fora do escopo', async () => {
    prisma.usuarios.findFirst.mockResolvedValueOnce({ ...usuario, status: 'Inativo', is_active: false });
    prisma.$queryRaw.mockResolvedValueOnce([{ ok: false }]);
    await expect(service.enviarLinkCriarSenha('u1', { id: 'adm' })).rejects.toBeInstanceOf(BadRequestException);
    prisma.usuarios.findFirst.mockResolvedValueOnce({ ...usuario, email: '' });
    await expect(service.enviarLinkCriarSenha('u1', { id: 'adm' })).rejects.toBeInstanceOf(BadRequestException);
    prisma.usuarios.findFirst.mockResolvedValueOnce(null);
    await expect(service.enviarLinkCriarSenha('u1', { id: 'adm' })).rejects.toBeInstanceOf(NotFoundException);
    (service.assertPodeGerir as jest.Mock).mockRejectedValueOnce(new ForbiddenException('fora'));
    await expect(service.enviarLinkCriarSenha('u1', { id: 'adm' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(mail.sendLinkSenhaEmail).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
