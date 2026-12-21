# Histórico de eventos (NEXON-203)

Substitui o card "Registros" dos modais (pivô, cabine/disjuntor, inversor) e a tela
"Alarmes e eventos" do Supervisório. A API entrega tudo **pronto para mostrar**: um evento por
comando ou ocorrência, já em linguagem do operador. Web, iOS e Android só desenham — não
traduzem, não agrupam, não filtram texto. Corrigir um texto = mudar a API (sem versão nova de app).

Código: `src/modules/historico-eventos/` (montagem pura em `montar-*.ts`, textos em `traducao.ts`).

## Rotas

Ambas autenticadas; resposta no envelope padrão `{ success, data }`.

### `GET /historico-eventos`

| Parâmetro | Padrão | O quê |
| --- | --- | --- |
| `equipamentoId` | — | Um equipamento (modal). Sem ele: tela geral, tudo que a pessoa pode ver. |
| `ate` | agora | Cursor ISO: eventos que começaram antes disto. Use o `proximo` da página anterior. |
| `dias` | 30 (equipamento) / 7 (geral) | Tamanho da janela: até 90 no equipamento, até 31 na tela geral. |
| `limit` | 30 | 1 a 100. |

`data`: `{ eventos: Evento[], proximo: string | null }`. `proximo` = passe em `ate` para "Ver mais";
`null` = acabou (limite de 180 dias).

### `GET /historico-eventos/resumo`

`data`: `{ eventos_hoje, paradas_automaticas_hoje, comandos_sem_confirmacao_hoje, sem_comunicacao_agora }`
— os quatro cards da tela geral, com a mesma visibilidade da lista.

## Evento

```ts
{
  id: string;                 // estável: use como chave da linha (abrir/recolher sobrevive ao refresh)
  em: string;                 // início (ISO UTC) → mostrar em horário de Brasília
  fim_em: string | null;
  equipamento: { id, nome, local: string | null, tipo: 'pivo' | 'disjuntor' | 'inversor' | 'medidor' };
  categoria: 'comando' | 'parada_automatica' | 'alarme' | 'energia' | 'painel' | 'comunicacao';
  titulo: string;             // "Irrigação · Esquerda · 1 volta · 50%", "Fechar disjuntor", "Reativo · 0 % → 50 %"
  etiqueta: { texto: string, tom: 'andamento' | 'ok' | 'alerta' | 'erro' | 'neutro' } | null;
  origem: string;             // "Lucas Gabriel", "Agendamento de Fulano", "Sistema", "Painel local",
                              // "Concessionária", "Alarme do inversor", "Proteção do relé", "Equipe Aupus"
  confirmacao: 'confirmado' | 'confirmado_atrasado' | 'sem_confirmacao' | null;
  criticidade: 'alta' | 'media' | null;
  linha_do_tempo: Array<{ em: string, texto: string, quem?: string | null, tom?: 'ok' | 'alerta' | 'erro' | null }>;
  resumo: Array<{ rotulo: string, valor: string }> | null;   // pivô finalizado, falha do inversor
  chamado: { id, numero: number | null, titulo: string | null, status: string | null,
             protocolo: string | null } | null;   // protocolo da concessionária (falta de energia), quando houver
  marcador: 'erro' | 'ok' | 'alerta' | 'neutro';            // cor da bolinha da linha (NEXON-219)
  oscilografia_id: string | null;                           // oscilografia do relé ligada ao trip (NEXON-219)
}
```

Campos novos do NEXON-219 só foram **acrescentados**: app antigo ignora e continua funcionando.

## Como desenhar (igual em web, iOS e Android)

- Linha: hora · título · etiqueta (bolinha da cor do `tom` + texto curto, sem fundo colorido; o motivo vai só na linha do tempo) · origem · selo de confirmação · seta.
  No modal **não** repetir o nome do equipamento; na tela geral, mostrar `equipamento.nome` + `local`.
- Selo: `confirmado` = ✓✓ "Confirmado" (só o ícone); `sem_confirmacao` = ⚠ "Sem confirmação"; `null` = nada.
  A API não manda mais `confirmado_atrasado` (vira `confirmado`); o atraso fica na linha do tempo.
  Cliente antigo que ainda receber `confirmado_atrasado` trata igual a `confirmado`.
- `criticidade`: `alta` = "Alta" (bolinha vermelha), `media` = "Média" (bolinha amarela), junto da etiqueta.
- Seta abre/recolhe a `linha_do_tempo` (hora + texto + "por {quem}" quando houver; cor pelo `tom`),
  depois o `resumo` (rótulo: valor) e, se houver, "Chamado nº {numero}".
- Sem filtros e sem rodapé de contagem. "Ver mais" pelo `proximo`.
- `marcador` = bolinha no começo da linha: `erro` vermelho, `ok` verde, `alerta` amarelo, `neutro` cinza.
- `oscilografia_id` preenchido → botão "Ver oscilografia" na linha (abre a Análise do trip,
  `GET /oscilografias/:id`). `chamado.protocolo` → "Protocolo {protocolo}" junto do chamado.

## Regras que a API já aplica

- Nada técnico para nenhum perfil: BI/BO, LoRa, TON, ids Modbus, códigos ANSI e nomes crus do
  relé são traduzidos ou omitidos (`traducao.ts`).
- Visibilidade = a da lista de equipamentos (`getScope` + `getEquipamentosScope`). Operador vê os
  eventos dos equipamentos liberados, inclusive comandos de outras pessoas nesses equipamentos.
- Quem é da Aupus e comandou equipamento de cliente aparece como "Equipe Aupus" para o cliente.
- Parada automática nunca leva nome de pessoa.
- `marcador`: trip / proteção atuada / parada automática = `erro`; disjuntor fechado (posição mudou
  para fechado, comando Fechar confirmado ou fechado no painel) = `ok`; falta de energia = `alerta`;
  nos demais, selo de erro = `erro`, senão `neutro`. Vale para todos os tipos de equipamento.
- Trip do relé (proteção no mesmo instante da abertura, ou alarme de TRIP do SOE): título
  «TRIP · Sobretensão (59)» (mais de uma proteção: a primeira + «+N»; sem proteção traduzida: «TRIP»).
  O motivo com as fases fica na linha do tempo. O rótulo é o mesmo de `rotuloProtecao`.
- `oscilografia_id`: oscilografia (`rele_oscilografias`) cujo `log_mqtt_id` é o log do trip; senão a do
  mesmo disjuntor (ou do relé dele, se a linha ainda não tem DJ) com `disparo_em` (senão `ts_inicio` + 3 h)
  a ±2 min do trip/abertura sem comando. Banco sem a tabela ou sem o SQL 2026-12-14e → `null`.
- `chamado.protocolo`: `chamados.protocolo`, senão `falta_energia_eventos.protocolo`.
- Confirmação do disjuntor = mudou de posição (retorno lido do relé); do pivô = o pivô respondeu
  (mesmo quando respondeu depois do "sem resposta"); do inversor = a TON gravou o valor.

- Medidor da concessionária (NEXON-246): «Ultrapassagem da demanda de geração · −301,0 kW», etiqueta «Alarme», quando a
  média de 15 min fechada passa da tolerância (5% carga, 1% geração). Calculado das leituras; ver `MEDIDOR-SSU.md`.

## Avisos enviados (NEXON-247)

- Configurações › Notificações dispara daqui: `AvisosService` (30 s) lê `paraAvisos()`, a mesma montagem da lista. O campo
  interno `pontos` de cada evento (códigos de `catalogo-pontos.ts`) diz o que ele representa e não sai na API.
  Evento novo só avisa se o montador preencher `pontos`.
- O aviso enviado vira um passo do evento («Aviso enviado por WhatsApp (2 pessoas)»); sem o evento na lista, uma linha própria.
- Desligar todos os envios: `NOTIFICACOES_DESLIGADAS=1` no ambiente da API.

## Dicionário do relé (no driver)

`iot_device_modelos.mapeamento.eventos_rele` — editado no cadastro do modelo (Catálogo IoT):

```json
{ "eventos_rele": { "59": { "texto": "Sobretensão", "tipo": "protecao", "mostrar": true },
                    "86": { "texto": "Bloqueio de religamento", "tipo": "interno", "mostrar": false } } }
```

`tipo`: `protecao` | `estado` | `alarme` | `interno`. Vale primeiro o do driver, depois o padrão em
`DICIONARIO_RELE_PADRAO`. Registros do mesmo instante (< 5 s) viram um evento. Código sem tradução:
"Evento do relé sem descrição" para todos e um aviso só para a equipe Aupus.

### Operação (NEXON-250)

Comando e estado também avisam. O montador preenche `operacoes` no evento (interno, não sai na API) e
`operacao.ts` transforma em avisos: envio, retorno (confirmado, com atraso) ou sem confirmação, este como
Alerta. O prazo do retorno é o do cadastro (`equipamento_pontos.parametro` do comando); sem ele, o do tipo.
Mudança de estado que não é evento do Histórico (inversor, posto tarifário, carregador, entrada da TON) sai
de `estados-operacao.service.ts`. `regras_notificacao.origens` filtra só Operação.
