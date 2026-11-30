function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Link para o usuário criar a própria senha (NEXON-151). Serve a qualquer papel:
 * quem gere o usuário (equipe Aupus, super usuário ou Administrador da conta)
 * manda o link de novo quando o primeiro e-mail se perdeu ou a senha foi esquecida.
 */
export function getLinkSenhaEmailHtml(
  nome: string,
  link: string,
  frontendUrl: string,
  expiraEmDias: number,
  enviadoPor: string | null,
): string {
  const logoUrl = `${frontendUrl}/logoaupus.png`;
  const quem = enviadoPor ? `${esc(enviadoPor)} enviou para você` : 'Enviamos para você';
  return `
<!DOCTYPE html>
<html lang="pt-BR">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Crie sua senha - NexON</title></head>
<body style="margin:0;padding:0;background-color:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f5f7;padding:40px 0;">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;">
        <tr><td style="background-color:#1a1a2e;padding:32px 40px;border-radius:8px 8px 0 0;text-align:center;">
          <img src="${logoUrl}" alt="Aupus" width="140" style="display:block;margin:0 auto;" />
        </td></tr>
        <tr><td style="background-color:#ffffff;padding:40px;border-radius:0 0 8px 8px;color:#1f2937;">
          <p style="font-size:18px;margin:0 0 16px;">Olá, ${esc(nome)}!</p>
          <p style="font-size:15px;line-height:1.6;margin:0 0 24px;">${quem} o link para criar a sua senha do NexON. Clique no botão abaixo e escolha a senha que vai usar para entrar no sistema e nos apps.</p>
          <p style="text-align:center;margin:0 0 24px;">
            <a href="${link}" style="display:inline-block;background-color:#177A3C;color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:6px;font-weight:600;">Criar minha senha</a>
          </p>
          <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:0 0 12px;">O link vale por ${expiraEmDias} dia(s) e só pode ser usado uma vez. Se você não esperava este e-mail, ignore: nada muda na sua conta.</p>
          <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:0;">Se o botão não funcionar, copie o endereço:<br><span style="word-break:break-all;">${link}</span></p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}
