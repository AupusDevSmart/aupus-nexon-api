import { pbkdf2Sync } from 'crypto';
import {
  MqttCredenciaisService,
  conflitoDeTopico,
  hashMosquitto,
  localizarConfigMqtt,
  usuarioMqttDaTon,
} from './mqtt-credenciais.service';

const CONFIG_H = [
  '#define MQTT_SERVER         "72.60.158.163"',
  '#define MQTT_PORT           1883',
  '#define MQTT_USER           ""',
  '#define MQTT_PASS           ""',
  'extern char MQTT_CLIENT_ID[20];',
  '#define MQTT_TOPIC_BASE     "AUPUS/GO/SEDE/RELE"',
].join('\n');

const SEGREDO = 'x'.repeat(40);

function montar(opts: { topico?: string | null; linha?: any; env?: Record<string, string>; ocupados?: any[]; creds?: any[] } = {}) {
  const env: Record<string, string> = { MQTT_CRED_SECRET: SEGREDO, MQTT_BROKER_SYNC_TOKEN: 't'.repeat(40), ...opts.env };
  const config: any = { get: (k: string) => env[k] };
  // Banco de mentira com uma linha só: o serviço relê depois de gravar.
  let linha: any = opts.linha ? { revogada: false, ...opts.linha } : null;
  const executeRaw = jest.fn().mockImplementation((sql: TemplateStringsArray, ...v: any[]) => {
    const q = sql.join('?');
    if (q.includes('pendente_usuario = ?')) {
      if (linha && !linha.pendente_usuario && linha.troca_pedida) {
        linha = { ...linha, pendente_usuario: v[0], pendente_senha_cifrada: v[1], pendente_hash: v[2] };
        return Promise.resolve(1);
      }
      return Promise.resolve(0);
    } else if (q.includes('INSERT')) {
      if (!linha) linha = { usuario: v[1], senha_cifrada: v[2], topico_base: v[4], topico_anterior: null, revogada: false };
    } else if (q.includes('senha_cifrada =')) {
      if (linha && linha.senha_cifrada === v[v.length - 1]) linha = { ...linha, senha_cifrada: v[1], topico_base: v[5], revogada: false };
    } else if (q.includes('topico_anterior = topico_base')) {
      linha = { ...linha, topico_anterior: linha.topico_base, topico_base: v[0] };
    }
    return Promise.resolve(1);
  });
  const queryRaw = jest.fn().mockImplementation((sql: TemplateStringsArray) => {
    const q = sql.join('?');
    if (q.includes("ILIKE 'TON%'")) return Promise.resolve(opts.ocupados ?? []);
    if (q.includes('interval')) return Promise.resolve(opts.creds ?? []);
    return Promise.resolve(linha ? [linha] : []);
  });
  const prisma: any = {
    equipamentos: { findUnique: jest.fn().mockResolvedValue(opts.topico === null ? null : { topico_mqtt: opts.topico ?? 'AUPUS/GO/SEDE/RELE' }) },
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
  };
  return { svc: new MqttCredenciaisService(prisma, config), executeRaw, queryRaw, linhaAtual: () => linha };
}

/** Valores interpolados no tagged template do Prisma ($executeRaw`...${v}...`). */
const valores = (mock: jest.Mock, chamada = 0) => mock.mock.calls[chamada].slice(1);

describe('hashMosquitto', () => {
  it('gera $7$101$<salt>$<pbkdf2-sha512> que confere com a senha', () => {
    const h = hashMosquitto('segredo-123');
    const [, tipo, iter, salt, dk] = h.split('$');
    expect(tipo).toBe('7');
    expect(iter).toBe('101');
    expect(Buffer.from(salt, 'base64')).toHaveLength(12);
    const esperado = pbkdf2Sync('segredo-123', Buffer.from(salt, 'base64'), 101, 64, 'sha512').toString('base64');
    expect(dk).toBe(esperado);
  });
});

describe('localizarConfigMqtt', () => {
  it('acha o config.h do gerador e o tópico base compilado', () => {
    expect(localizarConfigMqtt({ 'src/main.cpp': 'int x;', 'include/config.h': CONFIG_H })).toEqual({
      arquivo: 'include/config.h',
      base: 'AUPUS/GO/SEDE/RELE',
    });
  });
  it('ignora projeto que já tem usuário ou não tem os #define', () => {
    expect(localizarConfigMqtt({ 'include/config.h': CONFIG_H.replace('MQTT_USER           ""', 'MQTT_USER "x"') })).toBeNull();
    expect(localizarConfigMqtt({ 'src/main.cpp': 'int x;' })).toBeNull();
  });
});

describe('MqttCredenciaisService.injetar', () => {
  const files = { 'include/config.h': CONFIG_H, 'src/main.cpp': 'void setup(){}' };

  it('cria a credencial na primeira compilação e grava usuário/senha no config.h', async () => {
    const { svc, executeRaw } = montar();
    const r = await svc.injetar('cmabc123def456ghi789jkl0 ', files);
    expect(r.credencial.status).toBe('ok');
    expect(r.credencial.mudanca).toBe('criada');
    expect(r.credencial.usuario).toBe('ton-cmabc123def456ghi789jkl0');
    expect(r.credencial.senha).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(r.files['include/config.h']).toContain(`#define MQTT_USER           "ton-cmabc123def456ghi789jkl0"`);
    expect(r.files['include/config.h']).toContain(`#define MQTT_PASS           "${r.credencial.senha}"`);
    expect(r.files['src/main.cpp']).toBe(files['src/main.cpp']);
    expect(files['include/config.h']).toBe(CONFIG_H); // não muta a entrada
    const [id, usuario, cifrada, hash, base] = valores(executeRaw);
    expect([id, usuario, base]).toEqual(['cmabc123def456ghi789jkl0', 'ton-cmabc123def456ghi789jkl0', 'AUPUS/GO/SEDE/RELE']);
    expect(cifrada).not.toContain(r.credencial.senha);
    expect(hash).toMatch(/^\$7\$101\$/);
  });

  it('reaproveita a senha guardada na compilação seguinte', async () => {
    const primeiro = montar();
    const r1 = await primeiro.svc.injetar('T1aaaaaa', files);
    const cifrada = valores(primeiro.executeRaw)[2];
    const { svc, executeRaw } = montar({ linha: { usuario: 'ton-t1aaaaaa', senha_cifrada: cifrada, topico_base: 'AUPUS/GO/SEDE/RELE', topico_anterior: null } });
    const r2 = await svc.injetar('T1aaaaaa', files);
    expect(r2.credencial.senha).toBe(r1.credencial.senha);
    expect(r2.credencial.mudanca).toBeUndefined();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('tópico do equipamento mudou: guarda o anterior para a ACL', async () => {
    const primeiro = montar();
    await primeiro.svc.injetar('T1aaaaaa', files);
    const cifrada = valores(primeiro.executeRaw)[2];
    const { svc, executeRaw } = montar({ linha: { usuario: 'ton-t1aaaaaa', senha_cifrada: cifrada, topico_base: 'AUPUS/GO/VELHO', topico_anterior: null } });
    const r = await svc.injetar('T1aaaaaa', files);
    expect(r.credencial).toMatchObject({ status: 'ok', mudanca: 'topico_alterado', topicoAnterior: 'AUPUS/GO/VELHO' });
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it('senha guardada que não decifra (chave trocada): não regera (derrubaria a TON em campo)', async () => {
    const { svc, executeRaw } = montar({ linha: { usuario: 'ton-t1aaaaaa', senha_cifrada: 'v1.a.b.c', topico_base: 'AUPUS/GO/SEDE/RELE', topico_anterior: null } });
    const r = await svc.injetar('T1aaaaaa', files);
    expect(r.credencial.status).toBe('chave_trocada');
    expect(r.files).toBe(files);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('duas compilações ao mesmo tempo: a segunda usa a senha que ficou no banco', async () => {
    const { svc, executeRaw } = montar();
    // Outra compilação grava entre a leitura e o INSERT deste: o INSERT vira DO NOTHING.
    const outra = montar();
    const rOutra = await outra.svc.injetar('T1aaaaaa', files);
    const linhaOutra = outra.linhaAtual();
    let primeiraLeitura = true;
    (svc as any).prisma.$queryRaw = jest.fn().mockImplementation((sql: TemplateStringsArray) => {
      const q = sql.join('?');
      if (q.includes("ILIKE 'TON%'") || q.includes('interval')) return Promise.resolve([]);
      if (primeiraLeitura) { primeiraLeitura = false; return Promise.resolve([]); }
      return Promise.resolve([linhaOutra]);
    });
    const r = await svc.injetar('T1aaaaaa', files);
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(r.credencial.senha).toBe(rOutra.credencial.senha);
    expect(r.credencial.mudanca).toBeUndefined();
  });

  it('credencial revogada não volta sozinha', async () => {
    const primeiro = montar();
    await primeiro.svc.injetar('T1aaaaaa', files);
    const { svc, executeRaw } = montar({ linha: { ...primeiro.linhaAtual(), revogada: true } });
    const r = await svc.injetar('T1aaaaaa', files);
    expect(r.credencial.status).toBe('revogado');
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('erro no banco: firmware segue anônimo e a compilação continua', async () => {
    const { svc } = montar();
    (svc as any).prisma.$queryRaw = jest.fn().mockRejectedValue(new Error('relation "mqtt_credenciais" does not exist'));
    const r = await svc.injetar('T1aaaaaa', files);
    expect(r.credencial.status).toBe('erro');
    expect(r.files).toBe(files);
  });

  it('aceita o modo Simular (TESTE/<base>)', async () => {
    const { svc } = montar();
    const r = await svc.injetar('T1aaaaaa', { 'include/config.h': CONFIG_H.replace('"AUPUS/GO', '"TESTE/AUPUS/GO') });
    expect(r.credencial).toMatchObject({ status: 'ok', topicoBase: 'TESTE/AUPUS/GO/SEDE/RELE' });
  });

  it.each([
    ['sem equipamento', { id: '' }, 'sem_equipamento'],
    ['sem MQTT_CRED_SECRET', { env: { MQTT_CRED_SECRET: '' } }, 'desligado'],
    ['tópico diferente do firmware', { topico: 'OUTRA/PLANTA' }, 'topico_divergente'],
    ['equipamento inexistente', { topico: null }, 'topico_divergente'],
  ])('%s: firmware segue anônimo e intacto', async (_n, o: any, status) => {
    const { svc, executeRaw } = montar(o);
    const r = await svc.injetar(o.id ?? 'T1aaaaaa', files);
    expect(r.credencial.status).toBe(status);
    expect(r.files).toBe(files);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('tópico que cobre (ou fica dentro de) outra TON: anônimo, sem credencial', async () => {
    const { svc, executeRaw } = montar({ ocupados: [
      { id: 'T1aaaaaa', topico: 'AUPUS/GO/SEDE/RELE', ton: true, planta: 'P1' },
      { id: 'T2bbbbbb', topico: 'AUPUS/GO/SEDE/RELE/OUTRA', ton: true, planta: 'P2' },
    ] });
    const r = await svc.injetar('T1aaaaaa', files);
    expect(r.credencial.status).toBe('topico_sobreposto');
    expect(r.files).toBe(files);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('tópico com caractere que a ACL não aceita: anônimo', async () => {
    const { svc } = montar({ topico: 'AUPUS/GO/SEDE RELE' });
    const r = await svc.injetar('T1aaaaaa', { 'include/config.h': CONFIG_H.replace('SEDE/RELE', 'SEDE RELE') });
    expect(r.credencial.status).toBe('topico_invalido');
  });
});

describe('MqttCredenciaisService troca de senha (NEXON-222)', () => {
  const files = { 'include/config.h': CONFIG_H };
  async function credencialAtual() {
    const p = montar();
    const r = await p.svc.injetar('T1aaaaaa', files);
    return { senha: r.credencial.senha!, cifrada: valores(p.executeRaw)[2] };
  }

  it('troca pedida: firmware sai com usuário e senha novos (pendente), a atual segue no banco', async () => {
    const { senha, cifrada } = await credencialAtual();
    const { svc, linhaAtual } = montar({ linha: {
      usuario: 'ton-t1aaaaaa', senha_cifrada: cifrada, topico_base: 'AUPUS/GO/SEDE/RELE', topico_anterior: null, geracao: 1, troca_pedida: true,
    } });
    const r = await svc.injetar('T1aaaaaa', files);
    expect(r.credencial).toMatchObject({ status: 'ok', usuario: 'ton-t1aaaaaag2', pendente: true, mudanca: 'senha_pendente' });
    expect(r.credencial.senha).not.toBe(senha);
    expect(r.files['include/config.h']).toContain('"ton-t1aaaaaag2"');
    expect(linhaAtual().usuario).toBe('ton-t1aaaaaa');
    expect(linhaAtual().pendente_hash).toMatch(/^\$7\$101\$/);
  });

  it('pendente já existe (OTA anterior não confirmou): reaproveita, não gera outra', async () => {
    const { cifrada } = await credencialAtual();
    const p1 = montar({ linha: { usuario: 'ton-t1aaaaaa', senha_cifrada: cifrada, topico_base: 'AUPUS/GO/SEDE/RELE', geracao: 1, troca_pedida: true } });
    const r1 = await p1.svc.injetar('T1aaaaaa', files);
    const { svc, executeRaw } = montar({ linha: { ...p1.linhaAtual() } });
    const r2 = await svc.injetar('T1aaaaaa', files);
    expect(r2.credencial).toMatchObject({ usuario: 'ton-t1aaaaaag2', senha: r1.credencial.senha, pendente: true });
    expect(r2.credencial.mudanca).toBeUndefined();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('sem troca pedida: segue com a atual', async () => {
    const { senha, cifrada } = await credencialAtual();
    const { svc } = montar({ linha: { usuario: 'ton-t1aaaaaa', senha_cifrada: cifrada, topico_base: 'AUPUS/GO/SEDE/RELE', geracao: 1, troca_pedida: false } });
    const r = await svc.injetar('T1aaaaaa', files);
    expect(r.credencial).toMatchObject({ usuario: 'ton-t1aaaaaa', senha });
    expect(r.credencial.pendente).toBeUndefined();
  });

  it('broker: pendente entra junto da atual, com os mesmos tópicos', async () => {
    const { svc } = montar({ creds: [{
      id: 'T1aaaaaa', usuario: 'ton-t1aaaaaa', senha_hash: '$7$101$YQ==$Yg==', topico_base: 'AUPUS/GO/SEDE/RELE', topico_anterior: null,
      pendente_usuario: 'ton-t1aaaaaag2', pendente_hash: '$7$101$Yw==$ZA==',
    }] });
    expect(await svc.listarParaBroker()).toEqual([
      { usuario: 'ton-t1aaaaaa', hash: '$7$101$YQ==$Yg==', topicos: ['AUPUS/GO/SEDE/RELE'] },
      { usuario: 'ton-t1aaaaaag2', hash: '$7$101$Yw==$ZA==', topicos: ['AUPUS/GO/SEDE/RELE'] },
    ]);
  });

  it('usuário da geração n: ton-<id>g<n>', () => {
    expect(usuarioMqttDaTon('T1aaaaaa', 1)).toBe('ton-t1aaaaaa');
    expect(usuarioMqttDaTon('T1aaaaaa', 3)).toBe('ton-t1aaaaaag3');
  });
});

describe('conflitoDeTopico', () => {
  const dono = { id: 'T1', planta: 'P1' };
  it.each([
    ['outra TON dentro do nosso tópico', { equipamentoId: 'T2', topico: 'A/B/C', ton: true, planta: 'P1' }, 'A/B/C'],
    ['nosso tópico dentro do de outra TON', { equipamentoId: 'T2', topico: 'A', ton: true, planta: 'P1' }, 'A'],
    ['outra TON com o mesmo tópico', { equipamentoId: 'T2', topico: 'A/B', ton: true, planta: 'P1' }, 'A/B'],
    ['medidor de outra planta dentro do nosso tópico', { equipamentoId: 'M9', topico: 'A/B/med_1/data', ton: false, planta: 'P2' }, 'A/B/med_1/data'],
    ['medidor da mesma planta (da própria TON)', { equipamentoId: 'M1', topico: 'A/B/med_1/data', ton: false, planta: 'P1' }, null],
    ['pivô da mesma planta no mesmo tópico', { equipamentoId: 'V1', topico: 'A/B', ton: false, planta: 'P1' }, null],
    ['satélite LoRa do próprio gateway', { equipamentoId: 'S1', topico: 'A/B/satellite/98:A3', ton: true, planta: 'P1' }, null],
    ['tópico só com prefixo em comum de texto', { equipamentoId: 'T2', topico: 'A/BC', ton: true, planta: 'P2' }, null],
  ])('%s', (_n, o, esperado) => {
    expect(conflitoDeTopico('A/B', dono, [o])).toBe(esperado);
  });
  it('satélite só é exceção se for da mesma planta e não for credencial de outra TON', () => {
    const sat = { equipamentoId: 'S1', topico: 'A/B/satellite/X', ton: true };
    expect(conflitoDeTopico('A/B', dono, [{ ...sat, planta: 'P2' }])).toBe('A/B/satellite/X');
    expect(conflitoDeTopico('A/B', dono, [{ ...sat, planta: 'P1', credencial: true }])).toBe('A/B/satellite/X');
  });
  it('quem chegou depois não tira o tópico de quem já estava', () => {
    const antigo = { ...dono, desde: new Date('2026-12-01') };
    const novo = { equipamentoId: 'M9', topico: 'A/B/x', ton: false, planta: 'P2', desde: new Date('2026-12-10') };
    expect(conflitoDeTopico('A/B', antigo, [novo])).toBeNull();
    expect(conflitoDeTopico('A/B', antigo, [{ ...novo, desde: new Date('2026-11-01') }])).toBe('A/B/x');
  });
  it('modo Simular compara também sem o TESTE/', () => {
    expect(conflitoDeTopico('TESTE/A/B', dono, [{ equipamentoId: 'T2', topico: 'A/B/C', ton: true, planta: 'P1' }])).toBe('A/B/C');
  });
});

describe('MqttCredenciaisService broker', () => {
  it('lista usuário, hash e tópicos; tira tópico fora do padrão ou sobreposto', async () => {
    const h = '$7$101$a$b';
    const { svc } = montar({
      ocupados: [
        { id: 'T1aaaaaa', topico: 'A/B', ton: true, planta: 'P1' },
        { id: 'T4aaaaaa', topico: 'X/Y/Z', ton: true, planta: 'P2' },
      ],
      creds: [
        { id: 'T1aaaaaa', usuario: 'ton-t1aaaaaa', senha_hash: h, topico_base: 'A/B', topico_anterior: 'A/C' },
        { id: 'T2aaaaaa', usuario: 'ton-t2aaaaaa', senha_hash: h, topico_base: 'A/#', topico_anterior: null },
        { id: 'R', usuario: 'root', senha_hash: h, topico_base: 'A/D', topico_anterior: null },
        { id: 'T3aaaaaa', usuario: 'ton-t3aaaaaa', senha_hash: h, topico_base: 'A/E', topico_anterior: 'A/E' },
        { id: 'T5aaaaaa', usuario: 'ton-t5aaaaaa', senha_hash: h, topico_base: 'X/Y', topico_anterior: null },
      ],
    });
    expect(await svc.listarParaBroker()).toEqual([
      { usuario: 'ton-t1aaaaaa', hash: h, topicos: ['A/B', 'A/C'] },
      { usuario: 'ton-t3aaaaaa', hash: h, topicos: ['A/E'] },
    ]);
  });

  it('token do broker: exige o configurado (>= 32) e confere', () => {
    expect(montar().svc.tokenDoBrokerValido('t'.repeat(40))).toBe(true);
    expect(montar().svc.tokenDoBrokerValido('errado')).toBe(false);
    expect(montar().svc.tokenDoBrokerValido(undefined)).toBe(false);
    expect(montar({ env: { MQTT_BROKER_SYNC_TOKEN: 'curto' } }).svc.tokenDoBrokerValido('curto')).toBe(false);
  });

  it('usuário MQTT da TON: ton-<id> em minúsculas, sem espaço do char(26)', () => {
    expect(usuarioMqttDaTon('CMABC123 ')).toBe('ton-cmabc123');
  });
});
