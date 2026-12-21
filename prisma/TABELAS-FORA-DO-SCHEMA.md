# Tabelas que existem no banco e NAO estao neste schema

**Levantado em 2026-08-26, contra producao.**

Este banco e compartilhado. Alem dos modelos declarados em `schema.prisma`, ele
tem tabelas criadas por SQL manual — algumas de outro sistema, outras deste
monorepo mas nunca modeladas.

> **`prisma migrate diff` proporia DROPAR todas as listadas abaixo.**
> Nunca aplique um diff sem ler linha a linha e remover os DROP.

## As tabelas

| Tabela | Origem | Onde esta o DDL |
|---|---|---|
| `equipamento_io_estado` | AupusNexOn — IO da TON | `aupus-nexon-api/db/manual-migrations/2026-06-18_bi_inputs.sql` |
| `ton_bi` | AupusNexOn — entrada digital | idem |
| `ton_ai` | AupusNexOn — entrada analogica | `.../2026-08-20_ai_inputs.sql` |
| `moradores` | AupusNexOn — carregador eletrico | `.../2026-08-20_carregador_eletrico.sql` |
| `carregador_config` | idem | idem |
| `carregador_sessoes` | idem | idem |
| `carregador_pedidos_vaga` | idem | idem |
| `ocpp_charge_points`, `ocpp_transactions`, `ocpp_meter_values` (+ sequência `ocpp_transaction_seq`) | AupusNexOn — central OCPP 1.6-J dos carregadores (NEXON-130) | `.../2026-08-28_ocpp.sql` e `2026-11-18d_carregador_ocpp.sql` (este também acrescenta colunas em `carregador_config` e `carregador_sessoes`) |
| `iot_comissionamento` | AupusNexOn — comissionamento (2026-08) | `.../2026-08-25_comissionamento.sql` e `2026-08-26_comissionamento_fotos.sql` |
| `auditoria_acessos` | AupusNexOn — apps v2 (AUPU-70), trilha de acesso | `.../2026-09-28_1-logs-mqtt-trilha.sql` |
| `usuario_notificacoes`, `dispositivos_push` | idem, conta do app | `.../2026-09-28_2-usuarios-conta.sql` |
| `auth_sessoes` | idem, sessões por aparelho | `.../2026-09-28_3-auth-sessoes.sql` |
| `usuario_convites`, `usuario_unidade_permissoes` | idem, operadores | `.../2026-09-28_4-operadores-convites.sql` |
| `pivo_config`, `pivo_programacoes` | idem, pivô | `.../2026-09-28_5-pivos.sql` |
| `equipamentos_dados_dia`, `equipamentos_dados_dia_marca` | AupusNexOn — resumo diário dos gráficos de mês/ano (NEXON-28); colunas `consumida_kwh`, `injetada_kwh`, `fluxo_leituras` do gráfico do DJ de semana/mês (NEXON-219) | `.../2026-10-20d_equipamentos_dados_dia.sql` e `2026-12-14d_equipamentos_dados_dia_fluxo.sql` |
| `contas`, `conta_usuarios`, `conta_admin_plantas` | AupusNexOn — conta do cliente, membros e plantas do Administrador da conta (NEXON-152, ADR 0008) | `.../2026-11-30a_contas_usuarios.sql` |
| `mqtt_credenciais` | AupusNexOn — usuário MQTT por TON (NEXON-208) | `.../2026-12-14_mqtt_credenciais.sql` |
| `rele_oscilografias` | AupusNexOn — oscilografias do relé: bruto baixado pela TON (`osc lista/ler`) + revisão do trip do DJ (NEXON-219: DJ, origem, trip, progresso, quem abriu; NEXON-230: `metadados` com a análise do trip e a reescala); acesso só por `$queryRaw` | `.../2026-12-14b_rele_oscilografia.sql` + `.../2026-12-14e_rele_oscilografias_revisao.sql` + `.../2026-12-17_rele_osc_mapa_canais_analise.sql` |
| `rele_oscilografia_config` | AupusNexOn — cadastro do relé para a oscilografia: marco «baixar desde», mapa de canais digitais, RTP/RTC real, tensão nominal e ajuste do 78 (NEXON-230); acesso só por `$queryRaw` | `.../2026-12-14g_rele_osc_baixar_desde.sql` + `.../2026-12-17_rele_osc_mapa_canais_analise.sql` |
| `cameras_equipamentos` | AupusNexOn — equipamentos que cada câmera mostra (câmera no comando do DJ, NEXON-219); acesso só por `$queryRaw`/`$executeRaw` | `.../2026-12-14c_cameras_equipamentos.sql` |
| `notificacoes_envios` | AupusNexOn — avisos enviados por Configurações › Notificações: trava contra repetição e linha no Histórico (NEXON-247); acesso só por `$queryRaw`/`$executeRaw` | `.../2026-12-21i_notificacoes_por_ponto.sql` |
| `iot_*` (7 tabelas) | `/var/www/iot_nexon/` — outro sistema | fora deste monorepo |

Total: **28 tabelas** que o diff nao reconhece (15 levantadas em 2026-08-26 + 8 do AUPU-70 + 2 do NEXON-28 + 3 do NEXON-152).
Colunas fora do schema em tabelas modeladas: `logs_mqtt` (trilha: dispositivo, reconhecido_*, resolvido_*, silenciado_ate) e `usuarios` (senha_alterada_em, cmd_janela) — ver os mesmos SQL.

### Cuidado com o prefixo `iot_`

`iot_comissionamento` **nao** e do `/var/www/iot_nexon/`. E deste monorepo, do
AupusNexOn, e so compartilha o prefixo. Tratar todo `iot_*` como "sistema dos
outros" leva a conclusao errada nos dois sentidos: ignorar uma tabela que e nossa
e deveria estar modelada, ou adotar as que nao sao.

Confirmado em producao em 2026-08-26 (so SELECT): a tabela existe, com o indice
unico `uq_iot_comissionamento_equip` e a coluna `fotos` (jsonb) do segundo
arquivo. 12 colunas, 0 linhas. Nada pendente de aplicar — os dois SQL ja rodaram.

Ainda **nao esta modelada aqui**, e nao da para modelar de memoria: o DDL vive num
arquivo nao commitado no servidor, e ler a lista de colunas nao garante tipo,
tamanho nem nulidade. Modelar quando o NexOn tiver a janela dele, pelo caminho de
introspeccao descrito no fim deste documento.

## A inconsistencia do ton_bo

`ton_bo` **esta** no schema; `ton_bi` e `ton_ai` **nao**. Os tres sao a mesma
familia — saida digital, entrada digital e entrada analogica da TON — e foram
criados pelo mesmo caminho.

Nao ha razao tecnica para a diferenca; e acidente. Enquanto durar, o diff trata
irmaos de formas opostas: preserva um e propoe dropar os outros dois.

## Por que nao estao modeladas

O SQL foi escrito a mao, direto no servidor, e o codigo as acessa por
`$queryRaw` / `$executeRaw` — nunca pelo client tipado. O cabecalho de
`2026-08-20_ai_inputs.sql` explica a escolha da epoca: o `schema.prisma` vive num
pacote git hardlinkado ao store do pnpm, e o CLI do Prisma nao esta instalado
naquele servico.

O comentario daquele arquivo diz que `prisma migrate deploy` nunca dropa tabela
fora do schema, e conclui que e seguro. **E verdade sobre o `migrate deploy` —
mas ninguem aqui roda `migrate deploy`.** O fluxo deste monorepo e
`migrate diff` + apply seletivo, e e esse que enxerga tabela orfa como coisa a
remover. A garantia do comentario e sobre um comando que nao esta no caminho.

## DEV e PROD divergem

**Nenhuma destas tabelas existe em dev**, exceto `ton_bo` e as `iot_*`. Elas
nasceram direto em producao.

Consequencias praticas:

1. Rodar `migrate diff` contra **dev** nao acusa nada — o diff sai limpo e da
   falsa seguranca. O estrago so aparece se o mesmo diff for rodado contra prod.
2. As rotas do TON AI e do carregador **nao funcionam em dev**: o codigo faz
   `$queryRaw` numa tabela que nao existe ali.

Para realinhar o dev, aplicar os tres arquivos de
`aupus-nexon-api/db/manual-migrations/` — sao todos `IF NOT EXISTS` e aditivos.

## A correcao de raiz

Modelar as sete tabelas deste monorepo aqui no `schema.prisma`. As `iot_*` ja
foram modeladas por esse motivo e pararam de aparecer no diff — o precedente
existe e funcionou.

O caminho: aplicar os SQL em dev, `prisma db pull` para uma copia descartavel do
schema, e trazer os modelos introspectados para ca. Introspectar da o tipo exato
de cada coluna, o que ler o DDL a mao nao garante.

As `iot_*` continuam sendo caso a parte: sao de outro sistema, e modelar aqui foi
defesa contra o DROP, nao adocao.
