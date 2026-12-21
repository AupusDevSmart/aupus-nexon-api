-- Aupus II: detecção de falta em modo ATIVO (reclamação automática na Equatorial) e aviso às pessoas
-- escolhidas em Configurações › Notificações. Pedido explícito do usuário em 21/12/2026 para o teste em campo.
UPDATE falta_energia_regra_unidade SET modo = 'ativo', notificar = true, updated_at = now()
 WHERE unidade_id = 'cmms9jyyr0ui5jqnnewv8twae';
