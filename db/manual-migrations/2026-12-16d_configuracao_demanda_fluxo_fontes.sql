-- Painel Demanda/Fluxo do sinóptico: fontes PRÓPRIAS de Geração, Carga e Rede (o gráfico de demanda
-- segue com equipamentos_ids). NULL = não configurado → o painel usa a regra automática por categoria.
-- Formato: {"geracao": [ids], "carga": [ids], "rede": [ids]} (ids de equipamentos da própria unidade).
ALTER TABLE configuracao_demanda ADD COLUMN IF NOT EXISTS fluxo_fontes jsonb NULL;
