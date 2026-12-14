# Oscilografias, trip do disjuntor e câmera no comando (NEXON-219)

Contrato entre a API (`aupus-nexon-api`), o web (`AupusNexOn`) e a aquisição na TON.
A API é a dona do dado: web e apps só desenham.

## Visão geral

```
relé (URP-6000) ──Modbus──> TON ──MQTT──> API ──REST──> web (modal do DJ, Análise do trip)
   bandeirola ativa / 52 abriu sem comando
        └─> API cria o trip (logs_mqtt) + oscilografia `baixando`
            └─> manda a TON ler o bloco de registradores (comando `mbbloco`)
                └─> TON devolve os registradores em pedaços em `<base>/cmd/resp`
                    └─> driver do fabricante decodifica → formato normalizado (JSON)
                        └─> COMTRADE (C37.111-1999, ASCII) gerado na exportação
```

Lógica única (`oscilografias/aquisicao`) + **driver por fabricante** (`oscilografias/drivers/*`).
Parâmetros do driver podem ser trocados sem código em `iot_device_modelos.mapeamento.oscilografia`
(o que precisa de validação em bancada fica lá).

## Tabela `oscilografias` (SQL manual `db/manual-migrations/2026-12-14b_oscilografias.sql`)

| coluna | tipo | |
| --- | --- | --- |
| id | char(26) PK | ULID |
| equipamento_id | char(26) | o disjuntor (DJ) |
| rele_id | char(26) null | o relé que gravou |
| log_mqtt_id | char(26) null | o trip em `logs_mqtt` |
| origem | varchar(30) | `bandeirola` · `abertura_sem_comando` · `manual` |
| status | varchar(20) | `baixando` · `nova` · `pendente` · `analisada` · `erro` |
| disparo_em | timestamptz | instante do trip (relé ou detecção) |
| protecao_codigo | varchar(10) null | ANSI, ex. `59` |
| protecao_fases | varchar(10) null | ex. `AB` |
| fabricante_driver | varchar(40) | ex. `pextron-urp6000` |
| indice_rele | int null | índice da oscilografia no relé |
| taxa_hz | numeric null | amostras por segundo |
| freq_nominal | numeric null | 60 |
| amostras | int null | |
| inicio_falta_ms | numeric null | relativo ao começo do registro |
| abertura_ms | numeric null | 52 abriu (canal digital) |
| arquivo_dados | text null | caminho relativo do JSON normalizado (`OSCILOGRAFIAS_STORAGE_DIR`) |
| progresso | int default 0 | 0–100 durante `baixando` |
| erro | text null | |
| comentario | text null | |
| aberta_em / aberta_por | timestamptz / char(26) null | primeira abertura da análise |
| analisada_em / analisada_por | timestamptz / char(26) null | |
| baixada_em, created_at, updated_at | timestamptz | |

Status para a tela: `nova` = baixada e nunca aberta · `pendente` = aberta, ainda não marcada como
analisada · `analisada`. `baixando` aparece como «Baixando do relé…» e `erro` como «Falhou».
Trip **não analisado** (ponto vermelho no cabeçalho do modal) = existe oscilografia `nova` ou `pendente`.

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

- Canais na ordem VA VB VC IA IB IC IN. Valores **primários instantâneos** (kV e A).
- Amostra `i` fica em `i * 1000 / taxa_hz` ms.
- RMS e fasores são calculados no web (DFT de um ciclo); a API não manda.
- Digitais: só os que mudaram no registro ou os nomeados no driver (52, 86, partida/trip das funções).

## Rotas (JWT + escopo do equipamento, `assertEntityInScope('equipamento', ...)`)

| rota | o que faz | auditoria |
| --- | --- | --- |
| `GET /oscilografias?equipamento_id=` | lista do DJ, mais nova primeiro: `{ itens: [{id, disparo_em, rotulo, protecao_codigo, status, origem, progresso, analisada_em, analisada_por_nome}], nao_analisadas }` | — |
| `GET /oscilografias/:id` | metadados + `comentario`, `equipamento {id,nome}`, `rotulo` («Sobretensão (59)») | — |
| `GET /oscilografias/:id/dados` | formato normalizado; primeira abertura passa `nova` → `pendente` | `oscilografia_aberta` (só a primeira) |
| `PATCH /oscilografias/:id` | `{ comentario?, analisada?: boolean }` | `oscilografia_analisada` / `oscilografia_comentada` |
| `GET /oscilografias/:id/comtrade` | `.zip` com `.cfg` + `.dat` (C37.111-1999 ASCII) | `oscilografia_exportada` |
| `POST /oscilografias/baixar` | `{ equipamento_id }` — «Baixar nova do relé»; devolve `{ id, status: 'baixando' }`. Mesmo papel que pode comandar o DJ. | `oscilografia_baixada_manual` |

`rotulo` usa o mesmo dicionário do histórico (`rotuloProtecao`, driver do relé primeiro): «Sobretensão (59)».
Sem proteção identificada: «Abertura sem comando» (origem `manual`: «Baixada do relé»); código fora do
dicionário: «Proteção (NN)».

- `dados` e `comtrade` com status `baixando` ou `erro` → **409** com a mensagem para a tela.
- `PATCH`: só quem tem configuração operacional (dono, administrador da conta, operador, Aupus);
  senão 403 «Somente leitura para este perfil». Marcar uma `nova` já conta como aberta.
- `POST /oscilografias/baixar` → **202**; exige `equipamentos.acionar_ponto` + escopo do DJ + `comandar`
  na instalação (`usuario_unidade_permissoes`, 403 `SEM_PERMISSAO_UNIDADE`), igual ao acionar ponto.
  Menos de 60 s desde o início/fim da última aquisição do DJ → **429** «Aguarde um minuto para baixar
  outra oscilografia deste disjuntor.» (auditado como `erro`).
- `GET /oscilografias` antes do SQL aplicado devolve lista vazia (o modal não quebra).

### COMTRADE (`oscilografias/comtrade.ts`)

C37.111-1999 ASCII, CRLF, só ASCII (acentos e vírgulas saem dos nomes). `station_name` = nome do DJ,
`rec_dev_id` = driver. Analógicos com valor primário: por canal `a = max|x| / 99998`, `b = 0`, `.dat` com
inteiros (`x = a·n`), 99999 = amostra faltando, `primary,secondary,PS` = `1,1,P`. Digitais 0/1, estado
normal = primeira amostra. Uma taxa (`nrates 1`), tempo do `.dat` em µs (`timemult 1`). Datas no horário
de Brasília (UTC−3): 1ª = primeiro ponto, 2ª = disparo (`inicio + inicio_falta_ms`). Zip: `<DJ>_<aaaammdd>_<hhmmss>.zip`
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
- `oscilografia_id`: a oscilografia cujo `log_mqtt_id` é o log do trip (alerta `protecao_rele` ou `trip`); senão a do
  mesmo DJ (`equipamento_id`) com `disparo_em` a ±2 min do trip ou da abertura sem comando. Sem a tabela → `null`.

## Aquisição na TON (firmware TON1 e TON-V2)

Código: `src/modules/oscilografias/aquisicao/` (serviço, remontagem, gatilho) e `drivers/` (um por
fabricante, registro por `catalog_id`). Firmware: `AupusNexOn/public/iot-firmware-generator.ton-v2.js` e `iot-firmware-generator.v2.js` (TON1,
mesmo código: `_oscCfg`, `_genOscMain`, `_genOscRtu`, `_genOscTcp`), `IOT_SCRIPTS_VERSION = '20261214b-oscilografia'`.

### Comandos novos no `<base>/cmd` (dentro do envelope `{cmd_id, cmd}`)

```json
{ "device": "RELE1", "addr": 1, "mbbloco": { "fn": 3, "start": 35000, "count": 12288, "por_msg": 256 } }
{ "device": "RELE1", "addr": 1, "mbescreve": { "reg": 796, "valor": 3 } }
```

- **Só existem no firmware de TON com WiFi/MQTT e com relé que grava oscilografia** (catálogo com
  `oscilografia` ou `catalog_id = pextron-urp6000`). Os demais firmwares saem byte-idênticos.
  O único URP6000 cadastrado hoje (HELCIO/GO/GYN/RELE) está numa TON1: o firmware dele muda.
- `mbbloco`: `fn` 3 ou 4, `count` 1…16.384, `por_msg` ≤ 256 (registradores por mensagem), `bloco`
  opcional (por transação Modbus, padrão e teto 64; 125 só com device MBAP puro). Ack `ok` ao aceitar
  (`mbbloco_<start>_<count>`). Uma leitura por vez: a segunda recebe ack `error` `ocupado`.
- A TON faz **uma transação Modbus por volta do loop** (passo de 20 ms), intercalada com a leitura
  normal, e publica em `<base>/cmd/resp` (sem fila no SD):
  `{ "cmd_id", "start", "count", "hex": "0A1B...", "fim": bool }` (4 hex por registrador, ≤ ~1,1 kB).
  Falha Modbus num pedaço: até 3 novas tentativas (a 1ª refaz o handshake do URP6000), depois
  `{ "cmd_id", "erro": "modbus_falhou" | "device_desconhecido", "start" }` e para. MQTT caiu = cancela
  (a API pede de novo o que faltou). Não há segundo ack no fim: o fim é o `"fim": true`.
- `mbescreve` (FC06): **só registrador da lista branca**. Driver conhecido (URP6000) = lista fixa do
  driver (796, valor 0…15); `mapeamento.oscilografia.regs_escrita` (`[796]` ou
  `[{ "reg": 796, "min": 0, "max": 15 }]`) só **estreita** (interseção), nunca alarga. Modelo sem driver
  conhecido = lista do catálogo, no máximo 4 registradores. A API confere a mesma lista antes de mandar.
  Fora da lista: ack `error` `reg_nao_permitido`.
  Recusado com `ocupado` durante um `mbbloco`. Relé de proteção: nunca escrita livre.
- Transporte: RS485 direto (ModbusMaster, ≤ 64 por transação, handshake 136/2 do URP6000 quando a
  última transação tem mais de 500 ms), conversor USR em RTU transparente (≤ 64; FC06 em RTU+CRC
  com conferência do eco) ou Modbus TCP (MBAP, ≤ 125).
- Firmware antigo responde `unknown_cmd` → a tela mostra «A TON ainda está com o firmware antigo».

### API (`OscilografiaAquisicaoService.solicitar(equipamentoId, origem, user, ctx?)`)

1. Resolve o relé a partir do DJ (ou do próprio relé): componente `rele_protecao` ligado ao DJ por
   `iot_vinculos` (modbus_bi/bo) ou `io_config.bi/bo`; TON pela mesma busca do comando do relé
   (BFS no diagrama até a TON com tópico habilitado); nome/endereço Modbus do `props`; driver pelo
   `catalog_id`; parâmetros = defaults do driver + `props.tc_ratio/tp_ratio` + `mapeamento.oscilografia`.
   Só relés de diagramas IoT da mesma unidade (ou planta) do equipamento; ordem: o próprio relé, vínculo
   `iot_vinculos` DJ↔relé, `io_config.bi`, `io_config.bo`. TC/TP do relé ganham do catálogo.
   Sem relé, sem TON ou modelo sem driver → 400 com a frase do motivo.
2. Dedupe: automática não abre outra do mesmo DJ em 2 min (`existeRecente`); manual sempre pode;
   se já há uma baixando do DJ, devolve a mesma (reserva síncrona: dois cliques juntos = uma). Uma
   aquisição por TON de cada vez (fila em memória, só anda no fim real da anterior, mesmo após prazo).
   `cmd/resp` só vale do tópico da TON alvo e dentro da faixa pedida; ack `ocupado` → espera 3 s e
   tenta de novo (até 5×). Linhas presas em `baixando`: na subida (> 2 min) e a cada 5 min (> 3 min)
   viram `erro`.
3. Assíncrono (prazo total 90 s): `mbbloco` de 1 registrador no índice → `mbescreve` da seleção →
   espera `espera_selecao_ms` → `mbbloco` do bloco → remonta por `start` → pede de novo as faixas que
   faltaram (até 3 rodadas; 20 s sem pedaço novo encerra a rodada) → driver → `concluir`. Progresso
   de 10 em 10 %. Qualquer falha → `falhar(id, frase em pt-BR)`.
4. Ao concluir, liga ao trip: se `log_mqtt_id` veio nulo, procura o alarme `protecao_rele` do relé em
   `logs_mqtt` de 1 min antes a 2 min depois do disparo.

`MqttService`: `publishCommand(..., { cmdId })` deixa escolher o `cmd_id`; `assinarRespostas(base)`
assina `<base>/cmd/resp` (reassinado na reconexão); mensagens de `/cmd/resp` saem no evento `cmd_resp`.

### Gatilho automático — **só com `OSCILOGRAFIA_AUTO=1`** no `.env` da API

Desligado por padrão: produção fica quieta até as TONs com relé receberem o firmware novo.
Ouve o evento `equipamento_dados` (telemetria já processada) e, só para telemetria com bandeirola:

- bandeirola (`f27…`, `f50…`, `f51…`, `f59…`, `f67…`, `f32…`, `f46`, `f47`, `f78`, `f81`, `f86`, `fba`)
  passando de 0 para 1 → `solicitar(relé, 'bandeirola', null, { protecaoCodigo, protecaoFases })`
  (função na frente do 86/fba);
- DJ fechado → aberto (campos `aberto`/`fechado` do relé, mesma origem do `statusFonteDoDisjuntor`)
  sem linha `comando` do DJ em `logs_mqtt` entre 15 s antes e 5 s depois → `'abertura_sem_comando'`.

A primeira leitura de cada relé só vira referência (reinício da API não dispara). Debounce de 2 min
por relé, em memória. Nunca lança para dentro do MQTT. Com mais de uma instância da API, o dedupe
por banco reduz mas não elimina pedido duplo (a TON recusa o segundo com `ocupado`).

### Pextron URP-6000 (`drivers/pextron-urp6000.ts`)

Confirmado no manual (URP600X v9.68 r01, `AupusNexOn/docs/URP 6000_Manuais/`):

| item | fonte | valor |
| --- | --- | --- |
| quantidade em memória | cap. 20, tab. 20.30 | registrador **785** (0x0311), R, 0…15 |
| seleção | cap. 20, tab. 20.30 | registrador **796** (0x031C), RR/WR (RAM), 0…15 |
| bloco de dados | cap. 20, tab. 20.33 | **35.000 (0x88B8) … 47.287 (0xB8B7)** = 12.288 registradores. O cap. 21 (tab. 21.4) diz «42.287», mas o hexa e a conta (768 × 16) dão 47.287 |
| amostragem | cap. 21.2 e tab. 20.33 | 48 ciclos × **16 amostras/ciclo** → 960 Hz em 60 Hz, 800 ms, 768 amostras |
| layout da amostra (16 regs) | tab. 20.33 | REG 0–2 time DNP3 (D0…D47); REG 3–6 **IA IB IC ID** (D0–D11); REG 7–10 **VA VB VC VAS** (D0–D11); D12–D15 dos REG 3–10 = parâmetros 80…111; REG 11–15 = parâmetros 0…79 |
| significado dos bits | tab. 20.58/20.59 + 20.38–20.40 | «parâmetro N» = ponto N do objeto 01 DNP3; ponto **6 = disjuntor 52 (1 = fechado)**; 17–65 trips, 70–111 partidas |
| escala | tab. 20.58/20.59 (DNP3 obj. 31) | × 1/128 × RTC (A) e × 1/128 × RTP (V) |
| pré-falta | tab. 20.33 vs cap. 21.2 | «2 ciclos» numa, «4 a 23 ciclos» na outra — o driver não depende disso (acha a falta nos dados) |

Suposições (padrão do driver, sobrescrevíveis em `mapeamento.oscilografia`; `validado_em_bancada: false`):

- `indice_mais_nova: "quantidade_menos_1"` (a mais nova é quantidade − 1; alternativas `"zero"`, `"valor"`).
- `formato_amostra: "c2_12"` (12 bits em complemento de 2; alternativas `"offset_12"`, `"sem_sinal_12"`)
  e `escala_corrente`/`escala_tensao` = 1/128 também na Modbus. Conferir em bancada comparando o RMS
  do 1º ciclo com a medição do relé (registradores 700…).
- Bit D0 do REG 11 = parâmetro 0 (LSB primeiro); D12 do REG 3 = parâmetro 80. `layout` e `bit_52` trocáveis.
- Time DNP3 = ms desde 1970 em UTC (`relogio_utc: false` = relógio em hora de Brasília). Fora de
  2020…amanhã, `inicio` = disparo − início da falta.
- `espera_selecao_ms: 500` entre escrever o 796 e ler o bloco.
- IN = IA + IB + IC (calculado). A corrente D (sensor de terra) só entra como `IG` com `canal_terra: true`.
- `inicio_falta_ms` = 1ª amostra com qualquer bit de trip/partida em 1; sem bit, 1ª amostra (após o
  1º ciclo) com |I| > 2 × RMS do 1º ciclo. `abertura_ms` = bit 52 de 1 para 0.
- Digitais no JSON: 52 sempre; trips/partidas que acenderam; demais só se mudaram no registro.
- RTC/RTP: `props.tc_ratio`/`props.tp_ratio` do relé no diagrama (padrão 1); `rtc`/`rtp` no mapeamento ganham.

Exemplo de override (`iot_device_modelos.mapeamento.oscilografia`):

```json
{ "regs_escrita": [{ "reg": 796, "min": 0, "max": 15 }], "indice_mais_nova": "zero",
  "formato_amostra": "offset_12", "espera_selecao_ms": 800, "validado_em_bancada": true }
```

`regs_escrita` também vai para o firmware (lista branca do FC06): mudou, regravar a TON.
