# Modal do Medidor da Concessionária: SSU (NEXON-246)

A API entrega as contas prontas; web, iOS e Android só desenham. Código:
`src/modules/equipamentos-dados/services/ssu-medidor.util.ts` (contas puras) e `ssu-medidor.service.ts`.
`:id` = equipamento que lê a SSU (o do vínculo "Medições"; sem vínculo, o próprio medidor).

## Sinal

- Potência/demanda: **+** rede → instalação (consumo) · **−** instalação → rede (injeção).
- Reativo: **+** vindo da rede (Q1, Q2) · **−** saindo para a rede (Q3, Q4).
- Natureza do FP: ativa e reativa no mesmo sentido = `ind`; sentidos opostos = `cap`.
- Na tela: sempre com sinal, usando "−" (U+2212). Valor que arredonda para zero não tem sinal.

## `GET /equipamentos-dados/:id/ssu` (consultar a cada 20 s)

```ts
{
  agora: ISO,                       // relógio do servidor: use a diferença para o contador
  fonte: 'minuto' | 'bloco',        // 'bloco' = gateway que só manda o intervalo fechado de 15 min
  comunicacao: { online: boolean, ultima_leitura: ISO | null },
  contratadas: { carga_kw: number | null, geracao_kw: number | null },   // null = não cadastrada
  intervalo: null | {               // null = sem comunicação
    inicio: ISO, fim: ISO,          // rótulo "Intervalo HH:MM – HH:MM"
    fecha_em: ISO,                  // instante em que o medidor fecha → "Restam"
    ultimo_kw, media_kw, projecao_kw: number | null },
  demanda: {
    sentido: 'carga' | 'geracao', contratada_kw: number | null,
    tolerancia_pct: 5 | 1, tolerancia_kw: number | null,
    pct: number | null,             // potência ÷ contratada (preenchimento)
    pct_projecao: number | null,    // posição do triângulo
    situacao: 'normal' | 'atencao' | 'alerta' | 'alarme' },
  grandezas: {
    potencia_kw, reativo_kvar: number | null,
    fp_atual: null | { valor, natureza: 'ind' | 'cap' },
    fp_apurado: null | { valor, natureza, inicio: ISO, fim: ISO } },
  avisos: Array<{ tipo: 'alerta' | 'alarme', texto: string }>   // faixas, na ordem, texto pronto
}
```

## `GET /equipamentos-dados/:id/ssu/mes` (a cada 5 min)

```ts
{
  ciclo: { referencia: 'AAAA-MM', inicio: ISO,
           total:  { posto, nome, consumida_kwh: number | null, injetada_kwh: number | null },
           postos: Array<mesma linha> },    // na ordem; "Horário reservado" só vem para irrigante
  maximos: { demanda_pos, demanda_neg, reativo_pos, reativo_neg, fp_ind, fp_cap: null | { valor, em: ISO } }
}                                           // demanda_neg e reativo_neg já vêm negativos; em = início do período
```

## `GET /equipamentos-dados/:id/ssu/analise?periodo=hoje|semana|mes|ano`

- `hoje`: `{ inicio, fim, passo_min: 5 | 15, contratadas, pontos: [{ em: ISO, kw }] }` (kw com sinal; quebrar a linha
  onde a distância entre pontos passa de 2 passos).
- demais: `{ inicio, fim, itens: [{ chave, rotulo, consumida_kwh: number | null, injetada_kwh: number | null }] }`.
  Semana (segunda a domingo) e mês por dia; ano por mês (mostrar em MWh). `null` = sem dado: sem barra, nunca zero.

## Tela (mesmo conteúdo e ordem em web e apps)

Cabeçalho → Intervalo de 15 min | Grandezas → Análise de Energia → Energia do ciclo | Máximos do mês → Histórico de eventos.
No celular os pares empilham nessa ordem.

1. **Cabeçalho**: "Medidor Concessionária: SSU", engrenagem e fechar. Sem subtítulo, sem selos.
2. **Intervalo de 15 min**: "Intervalo HH:MM – HH:MM" e "Restam X min"; abaixo de 1 min, "Restam X s", a cada segundo
   (minutos arredondados para cima; em zero, consultar de novo). kW e kvar com 1 casa; kWh sem casas a partir de 100; MWh com 2.
   Três valores em kW com sinal: Último intervalo, Média do intervalo, Projeção do intervalo.
   - Barra em escala 0–120%: preenchimento `pct` com o "NN%" dentro; linha sólida em 100%; tracejada em
     100 + `tolerancia_pct`; triângulo acima da barra em `pct_projecao` (some quando null). Valor fora da escala para na ponta.
   - Abaixo: "**Demanda contratada de geração** · X kW" ou "**… de carga** · X kW".
   - Cor por `situacao`: normal = azul (carga) / verde (geração); atencao e alerta = âmbar; alarme = vermelho.
   - `avisos`: faixa âmbar (alerta) ou vermelha (alarme) com o texto da API.
3. **Grandezas** 2×2: Potência ("i": "− injetando na rede · + consumindo da rede"), Reativo ("i": "− saindo para a rede ·
   + vindo da rede"), FP atual, FP apurado ("hora 15:00 – 16:00"). FP com 2 casas (3 quando arredondaria para 1,00) e "ind."/"cap.".
4. **Análise de Energia**: recolhível (aberta na web, recolhida nos apps); abas Hoje · Semana · Mês · Ano. Hoje em linha 0–24 h, consumo acima (azul claro) e
   injeção abaixo (verde claro), tracejadas da contratada de carga (+) e geração (−), cursor com hora, kW e sentido.
   Demais em barras duplas Injetada (verde) e Consumida (azul); toque destaca e mostra "período · Injetada X · Consumida Y".
   Legenda centralizada embaixo.
5. **Energia do ciclo**: mês de referência, totais e tabela Posto · Consumida (kWh) · Injetada (kWh), rodapé Total.
6. **Máximos do mês** 3×2: Máx. demanda (+), Máx. demanda (−), Máx. reativo (+), Máx. reativo (−), Menor FP ind., Menor FP cap.
   Cada um com "i" que mostra data e hora; a data não fica visível.
7. **Histórico de eventos**: últimos 3 (`GET /historico-eventos?equipamentoId=…&limit=3&dias=90`): data/hora · título ·
   Normal/Alerta/Alarme e "Ver todos ›" filtrado pelo equipamento. `marcador = erro` ou `criticidade = alta` = Alarme;
   `marcador = alerta` ou `criticidade = media` = Alerta; demais = Normal. Evento encerrado (`fim_em`) mantém a classificação.

**Sem comunicação** (`online = false`): no lugar de "Restam", "Sem comunicação · última leitura há X"; valores ao vivo "—",
nunca 0; barra cinza vazia. **Contratada não cadastrada** (`demanda.contratada_kw = null`): "Demanda contratada não
cadastrada", sem %, marcas ou avisos daquele sentido.

## Regras das contas

- Intervalo pelo relógio do medidor (contagem regressiva da SSU). Medidor de 5 min fecha três blocos por intervalo.
- Projeção = (energia acumulada + potência média do último minuto × tempo restante) ÷ 15 min.
- Tolerância: 5% carga, 1% geração. Ultrapassagem = média do intervalo **fechado** acima da tolerância do próprio sentido;
  vai para o Histórico (`montar-medidor.ts`), intervalos seguidos num evento só. É calculada das leituras com a
  contratada cadastrada hoje, sem gravação à parte.
- Máx. demanda: maior média de 15 min do registrador de cada sentido, nunca instantâneo. Menor FP: hora cheia com pelo
  menos meia hora medida e 0,5 kW médios.
- Ciclo = mês civil: o cadastro ainda não tem a data de leitura da distribuidora.
- Horário reservado só para unidade marcada como irrigante; nas demais a energia dessa janela é fora de ponta.
- Bloco guardado por gateway offline chega com `timestamp_dados` = chegada. Aqui e no fechamento diário vale a hora da
  medição (`dados.time`); a varredura do resumo diário apaga também o dia medido, para recalcular.
