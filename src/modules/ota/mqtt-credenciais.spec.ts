import { pbkdf2Sync } from 'crypto';
import {
  MqttCredenciaisService,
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

function montar(opts: { topico?: string | null; linha?: any; env?: Record<string, string> } = {}) {
  const env: Record<string, string> = { MQTT_CRED_SECRET: SEGREDO, MQTT_BROKER_SYNC_TOKEN: 't'.repeat(40), ...opts.env };
  const config: any = { get: (k: string) => env[k] };
  const executeRaw = jest.fn().mockResolvedValue(1);
  const queryRaw = jest.fn().mockResolvedValue(opts.linha ? [opts.linha] : []);
  const prisma: any = {
    equipamentos: { findUnique: jest.fn().mockResolvedValue(opts.topico === null ? null : { topico_mqtt: opts.topico ?? 'AUPUS/GO/SEDE/RELE' }) },
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
  };
  return { svc: new MqttCredenciaisService(prisma, config), executeRaw, queryRaw };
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

  it('senha guardada que não decifra (chave trocada) é regerada', async () => {
    const { svc } = montar({ linha: { usuario: 'ton-t1aaaaaa', senha_cifrada: 'v1.a.b.c', topico_base: 'AUPUS/GO/SEDE/RELE', topico_anterior: null } });
    const r = await svc.injetar('T1aaaaaa', files);
    expect(r.credencial.mudanca).toBe('regerada');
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

  it('tópico com caractere que a ACL não aceita: anônimo', async () => {
    const { svc } = montar({ topico: 'AUPUS/GO/SEDE RELE' });
    const r = await svc.injetar('T1aaaaaa', { 'include/config.h': CONFIG_H.replace('SEDE/RELE', 'SEDE RELE') });
    expect(r.credencial.status).toBe('topico_invalido');
  });
});

describe('MqttCredenciaisService broker', () => {
  it('lista usuário, hash e tópicos (atual + anterior), sem linha fora do padrão', async () => {
    const { svc, queryRaw } = montar();
    queryRaw.mockResolvedValueOnce([
      { usuario: 'ton-t1aaaaaa', senha_hash: '$7$101$a$b', topico_base: 'A/B', topico_anterior: 'A/C' },
      { usuario: 'ton-t2aaaaaa', senha_hash: '$7$101$a$b', topico_base: 'A/#', topico_anterior: null },
      { usuario: 'root', senha_hash: '$7$101$a$b', topico_base: 'A/D', topico_anterior: null },
      { usuario: 'ton-t3aaaaaa', senha_hash: '$7$101$a$b', topico_base: 'A/E', topico_anterior: 'A/E' },
    ]);
    expect(await svc.listarParaBroker()).toEqual([
      { usuario: 'ton-t1aaaaaa', hash: '$7$101$a$b', topicos: ['A/B', 'A/C'] },
      { usuario: 'ton-t3aaaaaa', hash: '$7$101$a$b', topicos: ['A/E'] },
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
