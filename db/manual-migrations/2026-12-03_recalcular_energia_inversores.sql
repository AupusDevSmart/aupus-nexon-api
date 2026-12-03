-- Energia do inversor passou a vir do contador TOTAL (AgregadoDiarioService.energiaInversores).
-- O resumo diário guardado dos inversores foi calculado pela regra antiga (MAX daily_yield):
-- apagar faz cada dia ser recalculado com a regra nova no próximo acesso ao gráfico de mês/ano.
-- Só cache — nenhum dado de leitura é tocado. (~8,3 mil linhas em 03/12/2026)
DELETE FROM equipamentos_dados_dia d
USING equipamentos e, tipos_equipamentos t
WHERE e.id = d.equipamento_id
  AND t.id = e.tipo_equipamento_id
  AND t.codigo = 'INVERSOR';
