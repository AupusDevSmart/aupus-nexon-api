import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { getWelcomeEmailHtml } from './templates/welcome.template';
import { getPasswordResetEmailHtml } from './templates/password-reset.template';
import { getConviteOperadorEmailHtml } from './templates/convite-operador.template';
import { getLinkSenhaEmailHtml } from './templates/link-senha.template';

@Injectable()
export class MailService implements OnModuleInit {
  private readonly logger = new Logger(MailService.name);
  private transporter: nodemailer.Transporter | null = null;
  private fromAddress: string;
  private frontendUrl: string;

  constructor(private configService: ConfigService) {}

  onModuleInit() {
    const host = this.configService.get<string>('SMTP_HOST');
    const port = this.configService.get<number>('SMTP_PORT', 587);
    const secure = this.configService.get<string>('SMTP_SECURE', 'false') === 'true';
    const user = this.configService.get<string>('SMTP_USER');
    const pass = this.configService.get<string>('SMTP_PASS');
    const fromName = this.configService.get<string>('SMTP_FROM_NAME', 'Aupus');
    const fromEmail = this.configService.get<string>('SMTP_FROM_EMAIL', user || '');

    this.fromAddress = `"${fromName}" <${fromEmail}>`;
    this.frontendUrl = this.configService.get<string>('FRONTEND_URL', 'http://localhost:5173');

    if (!host || !user || !pass) {
      this.logger.warn('SMTP not configured. Emails will not be sent.');
      return;
    }

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user, pass },
    });

    this.logger.log(`Mail service initialized (${host}:${port})`);
  }

  async sendWelcomeEmail(to: string, nome: string, senhaTemporaria: string): Promise<void> {
    if (!this.transporter) {
      this.logger.warn(`SMTP not configured. Skipping welcome email to ${to}`);
      return;
    }

    try {
      const loginUrl = `${this.frontendUrl}/login`;
      const html = getWelcomeEmailHtml(nome, senhaTemporaria, loginUrl, this.frontendUrl);

      await this.transporter.sendMail({
        from: this.fromAddress,
        to,
        subject: 'Bem-vindo ao Aupus - Dados de Acesso',
        html,
      });

      this.logger.log(`Welcome email sent to ${to}`);
    } catch (error) {
      this.logger.error(`Failed to send welcome email to ${to}: ${error.message}`);
    }
  }

  /**
   * Reenvia ao usuário uma senha nova gerada pelo administrador (NEXON-129).
   * Diferente do boas-vindas, devolve se o envio deu certo: a tela precisa saber
   * se o e-mail saiu para avisar quem clicou.
   */
  async sendSenhaReenviadaEmail(
    to: string,
    nome: string,
    senhaTemporaria: string,
  ): Promise<{ enviado: boolean; erro?: string }> {
    if (!this.transporter) {
      this.logger.warn(`SMTP not configured. Skipping password resend email to ${to}`);
      return { enviado: false, erro: 'SMTP não configurado' };
    }
    try {
      const loginUrl = `${this.frontendUrl}/login`;
      const html = getWelcomeEmailHtml(nome, senhaTemporaria, loginUrl, this.frontendUrl, {
        reenvio: true,
        email: to,
      });
      await this.transporter.sendMail({
        from: this.fromAddress,
        to,
        subject: 'Aupus NexON - Nova senha de acesso',
        html,
      });
      this.logger.log(`Password resend email sent to ${to}`);
      return { enviado: true };
    } catch (error) {
      this.logger.error(`Failed to send password resend email to ${to}: ${error.message}`);
      return { enviado: false, erro: String(error?.message ?? error).slice(0, 300) };
    }
  }

  /**
   * Envia email de redefinicao de senha com link temporario.
   * @param to Email do destinatario
   * @param nome Nome do usuario
   * @param token Token bruto (sera embutido na URL; o hash fica no banco)
   * @param email Email do usuario (necessario para o lookup do token no reset)
   * @param expiraEmMinutos Validade do link em minutos (default 60)
   */
  async sendPasswordResetEmail(
    to: string,
    nome: string,
    token: string,
    email: string,
    expiraEmMinutos = 60,
  ): Promise<void> {
    if (!this.transporter) {
      this.logger.warn(`SMTP not configured. Skipping password reset email to ${to}`);
      return;
    }

    try {
      const resetUrl = `${this.frontendUrl}/redefinir-senha?token=${token}&email=${encodeURIComponent(email)}`;
      const html = getPasswordResetEmailHtml(nome, resetUrl, this.frontendUrl, expiraEmMinutos);

      await this.transporter.sendMail({
        from: this.fromAddress,
        to,
        subject: 'Redefinição de senha - Aupus',
        html,
      });

      this.logger.log(`Password reset email sent to ${to}`);
    } catch (error) {
      this.logger.error(`Failed to send password reset email to ${to}: ${error.message}`);
    }
  }

  /**
   * Link de redefinição (mesma rota do "esqueci minha senha") — usado também
   * pelo convite de operador: aceitar o convite = definir a senha.
   */
  linkRedefinirSenha(token: string, email: string): string {
    return `${this.frontendUrl}/redefinir-senha?token=${token}&email=${encodeURIComponent(email)}`;
  }

  /** Convite de operador. SMTP ausente → só loga (nunca falha o convite). */
  async sendConviteOperadorEmail(
    to: string,
    nome: string,
    link: string,
    expiraEmDias: number,
    convidadoPor: string | null,
  ): Promise<boolean> {
    if (!this.transporter) {
      this.logger.warn(`SMTP not configured. Skipping invite email to ${to}`);
      return false;
    }
    try {
      const html = getConviteOperadorEmailHtml(nome, link, this.frontendUrl, expiraEmDias, convidadoPor);
      await this.transporter.sendMail({
        from: this.fromAddress,
        to,
        subject: 'Convite para o NexON - Aupus',
        html,
      });
      this.logger.log(`Invite email sent to ${to}`);
      return true;
    } catch (error) {
      this.logger.error(`Failed to send invite email to ${to}: ${error.message}`);
      return false;
    }
  }

  /**
   * Link para criar a senha (NEXON-151). Devolve se saiu, para a tela avisar
   * quem mandou e o audit log gravar a falha. Nunca lança.
   */
  async sendLinkSenhaEmail(
    to: string,
    nome: string,
    link: string,
    expiraEmDias: number,
    enviadoPor: string | null,
  ): Promise<{ enviado: boolean; erro?: string }> {
    if (!this.transporter) {
      this.logger.warn(`SMTP not configured. Skipping password link email to ${to}`);
      return { enviado: false, erro: 'SMTP não configurado' };
    }
    try {
      const html = getLinkSenhaEmailHtml(nome, link, this.frontendUrl, expiraEmDias, enviadoPor);
      await this.transporter.sendMail({
        from: this.fromAddress,
        to,
        subject: 'Aupus NexON - Crie sua senha de acesso',
        html,
      });
      this.logger.log(`Password link email sent to ${to}`);
      return { enviado: true };
    } catch (error) {
      this.logger.error(`Failed to send password link email to ${to}: ${error.message}`);
      return { enviado: false, erro: String(error?.message ?? error).slice(0, 300) };
    }
  }

  /** Aviso simples (texto curto em HTML). Sem SMTP → false, nunca lança. */
  async sendAviso(to: string, subject: string, html: string): Promise<boolean> {
    if (!this.transporter || !to) return false;
    try {
      await this.transporter.sendMail({ from: this.fromAddress, to, subject, html });
      return true;
    } catch (error) {
      this.logger.error(`Failed to send notice to ${to}: ${error.message}`);
      return false;
    }
  }
}
