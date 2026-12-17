# Oscilografias, trip do disjuntor e câmera no comando (NEXON-219)

Contrato entre a API (`aupus-nexon-api`), o web (`AupusNexOn`) e a aquisição na TON.
A API é a dona do dado: web e apps só desenham.

## Visão geral

```
relé (URP-6000) ──Modbus──> TON ──MQTT <base>/osc──> API ──REST──> web e apps (modal do DJ, Análise do trip)
   proteção atuou (alarme) → "osc lista" ~1 min depois ┐
   52 abriu sem proteção e sem comando → em segundos   ├─> baixa a gravação mais nova primeiro ("osc ler")
   varredura de segurança (6 h) / «Baixar do relé»     ┘
                                                          └─> guarda o BRUTO em rele_oscilografias
GET /oscilografias/:id/dados ──> driver do fabricante decodifica o bruto na hora → formato normalizado
GET /oscilografias/:id/comtrade ──> COMTRADE (C37.111-1999, ASCII) do mesmo normalizado
```

Uma base só para a oscilografia do relé:

- **Transporte e guarda:** módulo `rele-oscilografia` (comandos `osc lista|ler|disparar|relogio|cancelar`
  do firmware TON1, respostas em `<base>/osc`, tabela `rele_oscilografias`). Protocolo, firmware e as
  rotas `/rele-oscilografia/*` (inalteradas) em `AupusNexOn/docs/IOT-RELE-OSCILOGRAFIA.md`.
- **Este contrato (`/oscilografias*`):** módulo `oscilografias` — rotas do web e dos apps, revisão do
  trip (nova/pendente/analisada), driver que normaliza o bruto (`drivers/*`), COMTRADE e o gatilho do trip
  (`aquisicao/`).

Parâmetros do driver trocáveis sem código em `iot_device_modelos.mapeamento.oscilografia` (o mesmo
objeto que o firmware usa; ver «Pextron URP-6000» abaixo).

## Tabela `rele_oscilografias`

Criada em `db/manual-migrations/2026-12-14b_rele_oscilografia.sql`; as colunas da revisão entram em
`2026-12-14e_rele_oscilografias_revisao.sql` (pode rodar de novo; preenche o DJ das gravações antigas
pelo `disjuntor_equipamento_id` do relé). Sem a 14e, `GET /oscilografias` devolve lista vazia e o
download do relé segue igual.

| coluna | tipo | |
| --- | --- | --- |
| id | char(26) PK | |
| rele_equipamento_id | char(26) | o relé que gravou |
| equipamento_id | char(26) null | o disjuntor (DJ). Nulo = só o relé; as rotas casam pelo relé do DJ |
| carimbo / ts_inicio | bigint / timestamp | identidade da gravação: 1ª amostra no relógio do relé (hora de parede de Brasília) |
| idx, regs, dados, soma | | posição na memória do relé, tamanho e o **bruto** (palavras big-endian) |
| status | varchar(20) | **download**: `pendente` · `baixando` · `completa` · `erro` |
| tentativas, erro | | até 3 tentativas por gravação |
| progresso | int | 0–100 durante o download (de 10 em 10 %; o valor em memória manda) |
| origem | varchar(30) | `bandeirola` · `abertura_sem_comando` · `manual` · `varredura` (busca pós-evento, varredura de 6 h ou rota do relé) |
| disparo_em | timestamp null | instante do trip detectado pela API (UTC) |
| log_mqtt_id | char(26) null | alerta `protecao_rele` em `logs_mqtt` |
| protecao_codigo / protecao_fases | varchar(10) null | ANSI (`59`) e fases (`AB`) |
| motivo | varchar(120) | «TRIP · Sobretensão (59)» (alerta de proteção mais próximo) |
| vista_em / aberta_por | timestamp / char(26) | primeira abertura da análise |
| analise | text | o **comentário** da análise (o mesmo texto da rota do relé) |
| analisada_em / analisada_por | | |
| baixada_em, created_at, updated_at | timestamp | |

Status da revisão (o que as rotas `/oscilografias*` devolvem em `status`), calculado:

| download | `vista_em` | `analisada_em` | `status` |
| --- | --- | --- | --- |
| `pendente` ou `baixando`, **com download vivo** (baixando agora ou na fila do relé) | | | `baixando` (com `progresso`) |
| `pendente` ou `baixando` fora da fila (API reiniciou, TON sem suporte, busca desligada, gravação saiu da memória do relé) | | | `erro`, `erro: "Não baixou. Baixe de novo do relé."` |
| `erro` | | | `erro` (com o `erro` gravado) |
| `completa` | nulo | nulo | `nova` |
| `completa` | preenchido | nulo | `pendente` |
| `completa` | | preenchido | `analisada` |

`nao_analisadas` = `nova` + `pendente`. `disparo_em` nas respostas = `disparo_em` da linha, senão
`ts_inicio` + 3 h (UTC), senão `created_at`. Trip **não analisado** (ponto vermelho no cabeçalho do modal)
= existe oscilografia `nova` ou `pendente`.

## Formato normalizado (`GET /oscilografias/:id/dados`)

```json
{
  "taxa_hz": 960, "freq_nominal": 60, "inicio": "2026-12-14T13:02:11.120Z",
  "inicio_falta_ms": 100.0, "abertura_ms": 183.3, "duracao_ms": 800,
  "analogicos": [
    { "id": "VA", "fase": "A", "unidade": "kV", "amostras": [0.12, 4.9, ...] },
    { "id": "IA", "fase": "A", "unidade": "A",  "amostras": [...] },
    { "id": "IN", "fase": "N", "unidade": "A",  "amostras": [...], "calculado": true }
  ],
  "digitais": [ { "id": "52", "nome": "Disjuntor fechado", "amostras": [1,1,...,0] }, ... ],
  "validado_em_bancada": false
}
```

- Decodificado do bruto a cada pedido (cache de 5 min em memória): mudar o catálogo corrige todas as gravações.
- Canais na ordem VA VB VC IA IB IC IN. Valores **primários instantâneos** (kV e A).
- Amostra `i` fica em `i * 1000 / taxa_hz` ms.
- RMS e fasores são calculados no web (DFT de um ciclo); a API não manda.
- Digitais: só os que mudaram no registro ou os nomeados no driver (52, 86, partida/trip das funções).

## Rotas (JWT + escopo do equipamento, `assertEntityInScope('equipamento', ...)`)

| rota | o que faz | auditoria |
| --- | --- | --- |
| `GET /oscilografias?equipamento_id=` | lista do DJ, mais nova primeiro: `{ itens: [{id, disparo_em, rotulo, protecao_codigo, status, origem, progresso, analisada_em, analisada_por_nome}], nao_analisadas }` | — |
| `GET /oscilografias/:id` | metadados + `comentario`, `equipamento {id,nome}`, `rotulo` («Sobretensão (59)») | — |
| `GET /oscilografias/:id/dados` | formato normalizado + `analise` + `reescala` (NEXON-230, abaixo); primeira abertura passa `nova` → `pendente` | `oscilografia_aberta` (só a primeira) |
| `PATCH /oscilografias/:id` | `{ comentario?, analisada?: boolean, reescalar?: boolean }` | `oscilografia_analisada` / `oscilografia_comentada` / `oscilografia_reescalada` |
| `GET /oscilografias/:id/comtrade` | `.zip` com `.cfg` + `.dat` (C37.111-1999 ASCII); `?ajustado=1` = com a reescala aceita e o disparo no zero da análise (nome `_ajustado`) | `oscilografia_exportada` (`ajustado`) |
| `GET /oscilografias/rele-config?equipamento_id=&oscilografia_id=` | cadastro do relé para a oscilografia: `canais` (vistos na gravação, com `origem` cadastro/template/sugestao e `sem_mapa`), `rtp_real`, `rtc_real`, `tensao_nominal_kv`, `ajuste_78_graus`, `relacoes_rele` | — |
| `PUT /oscilografias/rele-config` | `{ equipamento_id, mapa?, rtp_real?, rtc_real?, tensao_nominal_kv?, ajuste_78_graus? }` — permission `equipamentos.manage` | `oscilografia_config_rele` (diff por campo e por canal) |
| `GET /rele-oscilografia/:id/comtrade` | rota antiga da tela do relé: o **mesmo** arquivo (escopo no relé, não no DJ) | `oscilografia_exportada` |
| `POST /oscilografias/baixar` | `{ equipamento_id }` — «Baixar nova do relé»: lista a memória do relé e põe a mais nova na frente da fila; devolve `{ id, status }` (`baixando`; se a mais nova já estava no NexON, o status dela). Mesmo papel que pode comandar o DJ. | `oscilografia_baixada_manual` |

`rotulo` usa o mesmo dicionário do histórico (`rotuloProtecao`, driver do relé primeiro): «Sobretensão (59)».
Sem proteção identificada: «Abertura sem comando» (origem `manual`: «Baixada do relé»; origem `varredura`:
o `motivo` sem «TRIP · », senão «Registro do relé»); código fora do dicionário: «Proteção (NN)».

- `dados` e `comtrade` com status `baixando` ou `erro` → **409** com a mensagem para a tela.
- `PATCH`: só quem tem configuração operacional (dono, administrador da conta, operador, Aupus);
  senão 403 «Somente leitura para este perfil». Marcar uma `nova` já conta como aberta.
- `POST /oscilografias/baixar` → **202**; exige `equipamentos.acionar_ponto` + escopo do DJ + `comandar`
  na instalação (`usuario_unidade_permissoes`, 403 `SEM_PERMISSAO_UNIDADE`), igual ao acionar ponto.
  Menos de 60 s desde o início/fim do último pedido do DJ → **429** «Aguarde um minuto para baixar
  outra oscilografia deste disjuntor.» (auditado como `erro`). Responde quando a TON devolve a lista
  (até 45 s): sem lista → **503**; relé sem gravação → **400**; relé já baixando outra → devolve a que
  está baixando. Dois cliques juntos = um pedido (reserva por relé). Aquisição automática em curso no
  relé: responde na hora com a linha que está baixando, ou espera no máximo 45 s (depois **503**).
  Auditoria leva `situacao`: `nova` · `em_andamento` · `ja_no_nexon`.
- `GET /oscilografias` antes do SQL 14e aplicado devolve lista vazia (o modal não quebra).

### Análise do trip (NEXON-230, `analise-trip.ts` + `mapa-canais.ts`)

O bruto do relé não muda. A análise é calculada do normalizado e guardada em `rele_oscilografias.metadados`
(`{analise, chave, calculado_em, reescala}`), refeita quando muda o algoritmo (`VERSAO_ANALISE`), a gravação,
o cadastro do relé ou a reescala. Tempos em ms desde a 1ª amostra; a tela subtrai o zero.

- **Mapa de canais** (`rele_oscilografia_config.mapa_digitais`): `{canal, ponto, descricao, tipo, funcao, fase, contato, nome_curto, cor}`,
  tipo `TRIP | PARTIDA | ESTADO_DJ | COMANDO_ABRIR | COMANDO_FECHAR | BLOQUEIO_86 | OUTRO`. Efetivo = template do
  modelo (URP-6000: tabela de pontos do driver) + o salvo (ganha canal a canal). Canal em nenhum dos dois = OUTRO
  com aviso `canal_sem_mapa`; o nome só serve para a **sugestão** no cadastro (a lógica usa só o tipo).
- **Zero**: 1ª borda 0→1 de canal TRIP → senão de PARTIDA → senão o disparo (`inicio_falta_ms`). `analise.zero = {tipo, rotulo, amostra, ms, funcao, canal}`.
- **Eventos**: `disturbio`, `partida`, `trip`, `comando_abrir`, `abertura_real`, `dj_aberto` (52a 1→0 / 52b 0→1), `fim_trip`, `disparo`.
- **Distúrbio**: 1ª amostra (2 seguidas) em que `|x[i] − x[i−N]|` passa de 10% do pico, nas tensões (corrente só com degrau ≤ 5% do pico).
- **Abertura real**: 1ª amostra a partir da qual o RMS de 1 ciclo das 3 correntes fica < max(10% do RMS antes do evento, 1,2 degrau).
- **Tempos**: distúrbio→TRIP, TRIP→abertura real (`disjuntor_lento` > 100 ms), abertura real→52.
- **Salto (78)**: ângulo da DFT de 1 ciclo referida a 60 Hz, ciclo que termina antes do distúrbio × 1º ciclo inteiro depois;
  ciclo alterado por cruzamentos ascendentes (interpolação, histerese de 30% do pico); frequência ciclo a ciclo depois.
- **Avisos**: `salto_amostragem` (múltiplo exato de 360°/N sem transitório), `tensao_fora` (±30% da nominal FN ou FF),
  `corrente_grosseira` (degrau > 10% do RMS de carga), `canal_sem_mapa`, `disjuntor_lento`, `corrente_baixa`, `relacao_diferente`.
- **Reescala**: RTP/RTC real do cadastro ≠ a que escalou a gravação (`relacoes`) → `reescala.sugerida`
  (`fator = real / usado`); `PATCH {reescalar:true}` grava em `metadados.reescala` e o `/dados` já sai reescalado.
- Caso de teste: `__fixtures__/urp6000-dj-med-2026-12-14T15-20-13-522.bin.gz` (TRIP 78), `analise-trip.spec.ts`.

### COMTRADE (`oscilografias/comtrade.ts`)

Único escritor (o antigo `rele-oscilografia/comtrade.ts` saiu em 14/12/2026: tempo em degraus de 1 ms pelo
carimbo do relé a 960 Hz, correntes em contagens sem avisar, bits «Bit 6/13/91»).
C37.111-1999 ASCII, CRLF, só ASCII (acentos e vírgulas saem dos nomes). `station_name` = nome do DJ,
`rec_dev_id` = driver. Analógicos `VA VB VC IA IB IC IN` (+ `IG`, `VS`) com a fase; `IN` calculado leva
`IA+IB+IC` no ccbm. Valor primário: por canal `a = max|x| / 99998`, `b = 0`, `.dat` com
inteiros (`x = a·n`), 99999 = amostra faltando, `primary,secondary,PS` = `1,1,P`. Canal com escala `manual`
(1/128 × RTC/RTP, não conferida) vai em contagens do relé: unidade `cnt`, `a = 1`. Digitais `<código> <nome>`
do driver, 0/1, estado normal = primeira amostra. Uma taxa (`nrates 1`), tempo do `.dat` = `round(i·10⁶/taxa)` µs
(`timemult 1`). Datas no horário de Brasília (UTC−3): 1ª = primeiro ponto, 2ª = disparo (`inicio + inicio_falta_ms`;
a norma não tem data de fim: fim = 1ª + (n−1)/taxa). Regressão com a gravação real do DJ-MED em
`comtrade-real.spec.ts` (bruto em `__fixtures__/`). Zip: `<DJ>_<aaaammdd>_<hhmmss>.zip`
com `.cfg` + `.dat` (ZIP store próprio em `zip.ts`, sem dependência).

## Gráfico do DJ: `GET /equipamentos-dados/:id/fluxo?periodo=dia|semana|mes&data=YYYY-MM-DD`

`:id` é o medidor do DJ (PM) ou, sem PM, o relé. Potência positiva = consumida, negativa = injetada
(convenção a confirmar em bancada).

- `dia`: `{ equipamento_id, periodo, inicio, fim, pontos: [{ em, consumida_kw, injetada_kw }], totais: { consumida_kwh, injetada_kwh } }` — 288 pontos a cada 5 min (`em` ISO UTC, início do balde, 00:00 de Brasília em diante), os dois sempre ≥ 0.
- `semana` (segunda a domingo) / `mes` (dia 1 ao último): `{ equipamento_id, periodo, inicio, fim, dias: [{ dia, consumida_kwh, injetada_kwh }], totais }`.
- `inicio`/`fim` = dias locais `YYYY-MM-DD` (fim incluso). `data` padrão = hoje em Brasília; data futura ou antes de 2020 = 400.
- Futuro **e** balde/dia sem leitura vêm com `null` (gráfico mostra lacuna, não zero). `totais` = soma do que tem leitura (`null` se nada).
- Fonte: `equipamentos_dados`, `potencia_ativa_kw` (senão `dados.Pt` / 1000). kW do ponto = média do balde; kWh = integral
  da potência (cada leitura vale até a próxima, no máximo 5 min, igual ao `energia-dia`). Escopo: `assertEntityInScope('equipamento', :id)`.
- `semana`/`mes` vêm do resumo diário `equipamentos_dados_dia` (ADR 0003, `AgregadoDiarioService.fluxoPorDia`), não das
  leituras: dia fechado lido da tabela (colunas `consumida_kwh`, `injetada_kwh`, `fluxo_leituras` da migração
  `2026-12-14d_equipamentos_dados_dia_fluxo.sql`; o que falta é calculado uma vez e guardado), ontem e hoje na hora, leitura
  atrasada apaga o dia na varredura de 5 min. Mesma integração do `dia` (a última leitura do dia usa a seguinte, até 5 min):
  o total do dia bate com a barra do dia na semana/mês. Sem a migração, calcula na hora sem guardar.

## Câmera no comando

- Vínculo câmera ↔ equipamento que ela mostra: tabela `cameras_equipamentos (camera_id, equipamento_id)`
  (SQL manual `2026-12-14c_cameras_equipamentos.sql`). Editado no cadastro da câmera
  (`equipamentos_vigiados: string[]` no POST/PATCH da câmera, lista completa; mesma unidade ou planta da câmera;
  auditoria `camera_vinculo_alterado` com `antes`/`depois`). `GET /cameras/:id` devolve `equipamentos_vigiados: string[]`.
- `GET /cameras/do-equipamento/:equipamentoId` → `[{ id, nome, online }]` (escopo do equipamento; só câmeras de
  unidades que a pessoa vê; `online` = `status === 'online'` e ativa). Banco sem a tabela → `[]`.
- `GET /cameras/:id/stream` ganha `webrtc_url` (WHEP, `/midia/webrtc/cam-<id>/whep?token=...`)
  quando `CAMERAS_WEBRTC=1`. O web tenta WebRTC (< 1 s) e cai para HLS se falhar. Câmera fora do ar
  nunca bloqueia o comando. Servidor: `NexON/docs/cameras/servidor` (MediaMTX `webrtc: true` em 127.0.0.1:8889,
  nginx `/midia/webrtc/`, ICE na 8189 UDP/TCP). Detalhes do WHEP em `NexON/docs/cameras/API-CAMERAS.md`.

## Histórico de eventos (campos novos, `docs/HISTORICO-EVENTOS.md`)

- `marcador`: `'erro' | 'ok' | 'alerta' | 'neutro'` — cor da bolinha da linha: trip = vermelho,
  DJ fechado = verde, falta de energia = amarelo, demais = cinza.
- Trip do relé (proteção junto da abertura, ou alarme de TRIP do SOE): título «TRIP · Sobretensão (59)»;
  várias proteções → a primeira + «+N»; sem proteção traduzida → «TRIP».
- `chamado.protocolo`: protocolo da concessionária, quando houver (falta de energia).
- `oscilografia_id` (de `rele_oscilografias`): a oscilografia cujo `log_mqtt_id` é o log do trip (alerta `protecao_rele`
  ou `trip`); senão a do mesmo DJ (`equipamento_id`, ou do relé do DJ quando a linha ainda não tem DJ) com `disparo_em`
  (senão `ts_inicio` + 3 h) a ±2 min do trip ou da abertura sem comando. Sem a tabela ou as colunas da 14e → `null`.

## Aquisição

Transporte = o do relé (`ReleOscilografiaService`, protocolo completo em
`AupusNexOn/docs/IOT-RELE-OSCILOGRAFIA.md`): `osc lista <addr>` → `<base>/osc {osc:"lista"}` com o carimbo de
cada gravação → o que o NexON não tem vira linha `pendente` → `osc ler <addr> <idx>` uma por vez por relé
→ pedaços `{osc:"dados"}` → `{osc:"fim", soma}` → confere cobertura, soma e carimbo → grava o bruto.
A fila do relé baixa a **mais nova primeiro** (maior carimbo, na frente do que já estava na fila).
Um `osc lista` por relé de cada vez: quem pedir com uma lista em curso espera a mesma resposta (se o
envio de quem começou falhou, tenta o próprio). Um `osc ler` por gravação: a linha que está começando é
marcada antes de qualquer consulta.

Sem o SQL 14e, a API confere as colunas uma vez na subida (de novo a cada 10 min enquanto faltarem) e
pula tudo que as usa — `/oscilografias` vazio, histórico sem `oscilografia_id` —, sem erro por chamada.

`OscilografiaAquisicaoService.solicitar(equipamentoId, origem, user, ctx?)` (rota manual e gatilho):

1. Relé pelo DJ (ou o próprio relé): `ReleOscilografiaService.resolver` — componente `rele_protecao` com
   `disjuntor_equipamento_id` = DJ ou ligado por `iot_vinculos` (modbus_bi/bo), modelo com `oscilografia`
   no catálogo, nome/endereço Modbus e TON pela BFS do diagrama. Sem isso → 400.
2. Reserva por relé (dois pedidos juntos = um); manual: 60 s por DJ (429).
3. `baixarMaisNova`: relé já baixando → manual devolve a que está em curso; gatilho espera a fila
   esvaziar (até 5 min). Lista (manual espera 45 s, gatilho 90 s), pega a de maior carimbo e põe na frente
   da fila; se ela tinha esgotado as tentativas (`erro`) e o pedido é de pessoa, zera e baixa de novo.
4. Marca a linha (só o que está vazio): DJ, `origem` (gravação nova, ou `varredura` virando a do trip),
   `disparo_em`, `log_mqtt_id`, `protecao_codigo/fases`.
5. Ao completar, `marcarMotivo` + `ligarAoTrip`: alerta `protecao_rele` do relé em `logs_mqtt` de 1 min antes
   a 2 min depois de `disparo_em` (sem ele, ±15 min do carimbo do relé) → `log_mqtt_id` e o código ANSI.

Robustez: download parado 2 min → tenta de novo (3 tentativas). Na subida da API, tudo que estava
`baixando` volta para `pendente` (a próxima lista retoma); com a API no ar, linha presa em `baixando` sem
download em memória por mais de 3 min (varredura a cada 5 min) volta a `pendente`, ou `erro` se esgotou
as tentativas. «Baixar do relé» dá novas tentativas às que estavam em `erro`. TON sem o firmware de
oscilografia (`unknown_cmd`) → 6 h sem a busca automática; TON ocupada (`osc_ocupada`) → varredura tenta
de novo em 3 min.

### Buscas automáticas — `RELE_OSC_AUTO` (ligado por padrão; `off` desliga todas)

- **Proteção atuou** (trip por bandeirola): o `ProtecaoReleAlarmeService` emite `rele.protecao_atuada` e o
  `ReleOscilografiaService` lista a memória ~1 min depois (o relé termina os ciclos pós-falta); várias
  funções juntas = uma busca. A linha fica com origem `varredura`; o rótulo e o `log_mqtt_id` vêm do
  alerta de proteção ao completar.
- **DJ abriu sem proteção e sem comando** (aqui, `aquisicao/`): `MqttService.setReleTelemetriaHook` entrega a
  telemetria crua; DJ fechado → aberto (campos `aberto`/`fechado` do vínculo do relé), nenhuma bandeirola
  subindo nos 2 min, nenhuma busca pós-evento agendada e nenhuma linha `comando` do DJ em `logs_mqtt` entre
  15 s antes e 5 s depois → `solicitar(relé, 'abertura_sem_comando', …)` 5 s depois, pela mesma fila
  (um `osc lista` por relé). A gravação só vira «a do trip» se for nova nesta lista ou se o carimbo do relé
  estiver a ±2 min; senão lista de novo uma vez 1 min depois e, sem novidade, não marca nada. Debounce por
  relé: uma lista a cada 2 min; repetindo (posição piscando), o intervalo dobra até 30 min. Síncrono, só
  memória, nunca lança; a 1ª leitura de cada relé só vira referência.
- **Varredura de segurança** a cada 6 h (`RELE_OSC_VARREDURA_H`): pega o que não vira alarme.

### Pextron URP-6000 (`drivers/pextron-urp6000.ts`)

Confirmado no manual (URP600X v9.68 r01, `AupusNexOn/docs/URP 6000_Manuais/`):

| item | fonte | valor |
| --- | --- | --- |
| janela da gravação | cap. 20, tab. 20.33 | **35.000 … 47.287** = 12.288 registradores (768 amostras × 16) |
| amostragem | cap. 21.2 e tab. 20.33 | 48 ciclos × **16 amostras/ciclo** → 960 Hz em 60 Hz, 800 ms |
| layout da amostra (16 regs) | tab. 20.33 | REG 0–2 time DNP3 (D0…D47); REG 3–6 **IA IB IC ID** (D0–D11); REG 7–10 **VA VB VC VAS** (D0–D11); D12–D15 dos REG 3–10 = parâmetros 80…111; REG 11–15 = parâmetros 0…79 |
| significado dos bits | tab. 20.58/20.59 + 20.38–20.40 | «parâmetro N» = ponto N do objeto 01 DNP3; ponto **6 = disjuntor 52 (1 = fechado)**; 17–65 trips, 70–111 partidas |
| escala | tab. 20.58/20.59 (DNP3 obj. 31) | × 1/128 × RTC (A) e × 1/128 × RTP (V) |

Um decodificador para o normalizado; as peças que o manual não fecha vêm do decodificador do relé
(`rele-oscilografia/osc-decoder.ts`, as mesmas funções):

- **Formato dos 12 bits:** `formato_amostra` (`c2_12` · `offset_12` · `sem_sinal_12`) → `escala.formato`
  (`complemento2` · `deslocamento`) → `auto` (o que deixa a onda contínua).
- **Escala por canal:** `escala.fatores` do catálogo (unidade primária por contagem, `{"ia": 0.31}`) →
  estimada pela leitura do relé (RMS do 1º ciclo ≥ 20 contagens × medição; leitura sem `_rel` está no
  secundário e é multiplicada por RTC/RTP) → 1/128 × RTC/RTP (`escala: manual`; RTC/RTP que o próprio relé
  publica — `_rel`/`rtc_fn`/`rtp` da leitura mais perto da gravação —, senão `props.tc_ratio/tp_ratio` do
  diagrama, senão `rtc`/`rtp` do catálogo, senão 1). A leitura passou na frente do 1/128 em 14/12/2026: na
  gravação real do DJ-MED (12/12) VA tinha 355 contagens RMS com o relé lendo 126,6 V secundários
  (0,357 V/contagem); 1/128 daria 2,8 V. Cada canal leva `escala`, `fator` e `contagens` (as contagens não
  saem em `/dados`).
- **Relógio:** carimbos plausíveis e crescentes; hora de parede de Brasília (`relogio_utc: true` se o relé
  estiver em UTC). Sem relógio válido, `inicio` = disparo − início da falta.
- **Bytes trocados:** `bytes_invertidos: true` (URP6000, SQL `2026-12-14d_urp6000_osc_bytes_invertidos.sql`)
  desinverte cada registrador antes de tudo; o carimbo bruto continua sendo a identidade da gravação.
- **Bits:** nome do catálogo (`bits`, `{"6": "52 fechado"}`) → tabela do objeto 01. Ponto fora da tabela
  só entra se mudou, como `bit<N>`.
- `inicio_falta_ms` = 1ª amostra com bit de trip/partida em 1 → 1ª amostra (após o 1º ciclo) com
  |I| > 2 × RMS do 1º ciclo → 1ª mudança de bit. `abertura_ms` = bit 52 de 1 para 0.
- IN = IA + IB + IC (calculado). A corrente D (sensor de terra) só entra como `IG` com `canal_terra: true`.
- Digitais no JSON: 52 sempre; trips/partidas que acenderam; demais só se mudaram no registro.
- `validado_em_bancada: false` até a 1ª gravação real ser conferida contra o app da Pextron.

A rota do relé (`GET /rele-oscilografia/:id`) continua com o formato próprio dela (fasores, `escala_fonte`,
`t_ms`), do `decodificar` de `osc-decoder.ts`; formato da amostra e relógio são as mesmas funções.

Exemplo de override (`iot_device_modelos.mapeamento.oscilografia`, junto das chaves do firmware):

```json
{ "escala": { "formato": "complemento2", "fatores": { "ia": 0.3125 } }, "bits": { "6": "52 fechado" },
  "relogio_utc": false, "canal_terra": true, "validado_em_bancada": true }
```
