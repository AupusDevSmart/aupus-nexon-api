import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { spawn } from 'child_process';
import { existsSync, promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { PrismaService, ScopedUser } from '@/core';
import { capacidades, papelCanonico } from '@/core/modules/auth/papeis';

/** Endereço fixo do manual (vai impresso no QR: NÃO mudar depois de imprimir). */
export const MANUAL_SMART_TON_URL = process.env.MANUAL_SMART_TON_URL || 'https://nexon.aupusenergia.com.br/manual/smart-ton';

export interface TonInventario {
  seq: number;
  tipo: number;
  versao: 'V1' | 'V2';
  mac: string;
  observacao: string | null;
  criado_em: Date;
  impresso_em: Date | null;
  /** Placa com defeito (marcada no cadastro ou depois). */
  defeito: boolean;
  defeito_obs: string | null;
  defeito_em: Date | null;
  /** SN do cadastro: "3 - V1 - 00015 - 28:37:2F:9D:8E:08". */
  sn_completo: string;
  /** SN da etiqueta: "TS 3-000015" (V2: "TS 300-000015"). */
  sn_etiqueta: string;
  /** Onde está instalada (equipamento TON com esse MAC), se houver. */
  equipamento: { id: string; nome: string; unidade: string | null; planta: string | null } | null;
}

const normMac = (m: string) => {
  const h = String(m ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (h.length !== 12) throw new BadRequestException(`MAC inválido: ${m}`);
  return h.match(/.{2}/g)!.join(':');
};
const seq6 = (n: number) => String(n).padStart(6, '0');
const snEtiqueta = (tipo: number, versao: string, seq: number) =>
  `TS ${tipo}${versao === 'V2' ? '00' : ''}-${String(seq).padStart(6, '0')}`;

// Mesmo parser de gera_i8.py --lote: coluna SN COMPLETO ou linha "SEQ  TON n  Vx  MAC".
const RE_SN = /\b([1-4])\s*-\s*(V[12])\s*-\s*(\d{1,6})\s*-\s*((?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})/g;
const RE_LINHA = /^\s*(\d{1,6})\s+TON\s*([1-4])\s+(V[12])\s+((?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})/gm;

@Injectable()
export class TonInventarioService {
  constructor(private readonly prisma: PrismaService) {}

  assertPode(user?: ScopedUser) {
    if (!capacidades(papelCanonico(user?.role)).cadastroTecnico) {
      throw new ForbiddenException('Apenas administradores e analistas de automação gerenciam as TONs.');
    }
  }

  async listar(): Promise<TonInventario[]> {
    const rows = await this.prisma.$queryRaw<any[]>`
      SELECT t.seq, t.tipo, t.versao, t.mac, t.observacao, t.criado_em, t.impresso_em,
             t.defeito, t.defeito_obs, t.defeito_em,
             e.id AS eq_id, e.nome AS eq_nome, u.nome AS unidade, p.nome AS planta
      FROM ton_inventario t
      LEFT JOIN LATERAL (
        SELECT TRIM(e.id) AS id, e.nome, e.unidade_id FROM equipamentos e
        WHERE UPPER(TRIM(e.mac_address)) = t.mac AND e.deleted_at IS NULL
        ORDER BY e.updated_at DESC NULLS LAST LIMIT 1
      ) e ON true
      LEFT JOIN unidades u ON u.id = e.unidade_id
      LEFT JOIN plantas p ON p.id = u.planta_id
      ORDER BY t.seq`;
    return rows.map((r) => ({
      seq: r.seq, tipo: r.tipo, versao: r.versao, mac: r.mac, observacao: r.observacao,
      criado_em: r.criado_em, impresso_em: r.impresso_em,
      defeito: !!r.defeito, defeito_obs: r.defeito_obs ?? null, defeito_em: r.defeito_em ?? null,
      sn_completo: `${r.tipo} - ${r.versao} - ${seq6(r.seq)} - ${r.mac}`,
      sn_etiqueta: snEtiqueta(r.tipo, r.versao, r.seq),
      equipamento: r.eq_id ? { id: r.eq_id, nome: r.eq_nome, unidade: r.unidade?.trim() ?? null, planta: r.planta?.trim() ?? null } : null,
    }));
  }

  async proximoSeq(): Promise<number> {
    const [r] = await this.prisma.$queryRaw<Array<{ n: number }>>`SELECT COALESCE(MAX(seq), 0)::int + 1 AS n FROM ton_inventario`;
    return r.n;
  }

  async criar(d: { tipo: number; versao: string; mac: string; seq?: number; observacao?: string; defeito?: boolean; defeito_obs?: string }, user?: ScopedUser) {
    const mac = normMac(d.mac);
    const [jaMac] = await this.prisma.$queryRaw<any[]>`SELECT seq FROM ton_inventario WHERE mac = ${mac}`;
    if (jaMac) throw new ConflictException(`Este MAC já está cadastrado (SN ${seq6(jaMac.seq)}).`);
    if (d.seq != null) {
      const [jaSeq] = await this.prisma.$queryRaw<any[]>`SELECT mac FROM ton_inventario WHERE seq = ${d.seq}`;
      if (jaSeq) throw new ConflictException(`O SN ${seq6(d.seq)} já é da TON ${jaSeq.mac}.`);
    }
    // Sem seq: próximo da sequência. Corrida entre dois cadastros simultâneos cai na PK e tenta de novo.
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      const seq = d.seq ?? (await this.proximoSeq());
      try {
        await this.prisma.$executeRaw`
          INSERT INTO ton_inventario (seq, tipo, versao, mac, observacao, criado_por, defeito, defeito_obs, defeito_em)
          VALUES (${seq}, ${d.tipo}, ${d.versao}, ${mac}, ${d.observacao?.trim() || null}, ${user?.id ?? null},
                  ${!!d.defeito}, ${d.defeito ? d.defeito_obs?.trim() || null : null}, ${d.defeito ? new Date() : null})`;
        return (await this.listar()).find((t) => t.seq === seq)!;
      } catch (e: any) {
        if (d.seq == null && /ton_inventario_pkey/.test(String(e?.message))) continue;
        throw e;
      }
    }
    throw new ConflictException('Não foi possível reservar o próximo SN. Tente de novo.');
  }

  /** Importa a tabela copiada do mac-scanner (ou do Excel). Não sobrescreve: só insere o que é novo. */
  async importar(texto: string, user?: ScopedUser) {
    const achados = new Map<number, { tipo: number; versao: string; seq: number; mac: string }>();
    const add = (t: string, v: string, q: string, m: string) => {
      const seq = parseInt(q, 10);
      if (!achados.has(seq)) achados.set(seq, { tipo: +t, versao: v.toUpperCase(), seq, mac: m.toUpperCase() });
    };
    for (const m of texto.matchAll(RE_SN)) add(m[1], m[2], m[3], m[4]);
    if (!achados.size) for (const m of texto.matchAll(RE_LINHA)) add(m[2], m[3], m[1], m[4]);
    if (!achados.size) throw new BadRequestException('Nenhuma TON encontrada no texto. Cole as linhas da tabela do scanner (SEQ … SN COMPLETO).');

    const existentes = await this.prisma.$queryRaw<Array<{ seq: number; mac: string; tipo: number; versao: string }>>`
      SELECT seq, mac, tipo, versao FROM ton_inventario`;
    const porSeq = new Map(existentes.map((e) => [e.seq, e]));
    const porMac = new Map(existentes.map((e) => [e.mac, e]));
    const inseridos: number[] = [];
    const iguais: number[] = [];
    const conflitos: string[] = [];
    for (const a of achados.values()) {
      const s = porSeq.get(a.seq), m = porMac.get(a.mac);
      if (s && s.mac === a.mac) { iguais.push(a.seq); continue; }
      if (s) { conflitos.push(`SN ${seq6(a.seq)}: no NexON é ${s.mac}, no texto ${a.mac}`); continue; }
      if (m) { conflitos.push(`MAC ${a.mac}: no NexON é SN ${seq6(m.seq)}, no texto ${seq6(a.seq)}`); continue; }
      await this.prisma.$executeRaw`
        INSERT INTO ton_inventario (seq, tipo, versao, mac, criado_por)
        VALUES (${a.seq}, ${a.tipo}, ${a.versao}, ${a.mac}, ${user?.id ?? null})`;
      porSeq.set(a.seq, a as any); porMac.set(a.mac, a as any);
      inseridos.push(a.seq);
    }
    return { lidos: achados.size, inseridos: inseridos.length, ja_existiam: iguais.length, conflitos };
  }

  /** Marca/desmarca defeito. Desmarcar limpa a descrição. */
  async marcarDefeito(seq: number, defeito: boolean, obs?: string) {
    const n = await this.prisma.$executeRaw`
      UPDATE ton_inventario
         SET defeito = ${defeito},
             defeito_obs = ${defeito ? obs?.trim() || null : null},
             defeito_em = CASE WHEN ${defeito}::boolean THEN COALESCE(defeito_em, now()) ELSE NULL END
       WHERE seq = ${seq}`;
    if (!n) throw new NotFoundException(`SN ${seq6(seq)} não encontrado.`);
    return (await this.listar()).find((t) => t.seq === seq)!;
  }

  async remover(seq: number) {
    const n = await this.prisma.$executeRaw`DELETE FROM ton_inventario WHERE seq = ${seq}`;
    if (!n) throw new NotFoundException(`SN ${seq6(seq)} não encontrado.`);
    return { ok: true };
  }

  /** PDF 1 bit (203 dpi) das etiquetas A, folhas 72 x 210 mm da Elgin i8 — gerado pelos scripts de tools/etiquetas-ton. */
  async gerarEtiquetas(seqs: number[], porFolha: 9 | 12 = 12, defeitos?: Record<string, string>): Promise<Buffer> {
    const unicos = [...new Set(seqs)];
    const rows = await this.prisma.$queryRaw<Array<{ seq: number; tipo: number; versao: string; mac: string; defeito: boolean; defeito_obs: string | null }>>`
      SELECT seq, tipo, versao, mac, defeito, defeito_obs FROM ton_inventario WHERE seq = ANY(${unicos}::int[])`;
    const porSeq = new Map(rows.map((r) => [r.seq, r]));
    const faltando = unicos.filter((s) => !porSeq.has(s));
    if (faltando.length) throw new NotFoundException(`SN não cadastrado: ${faltando.map(seq6).join(', ')}`);
    // Tarja "DEFEITO:" na etiqueta: texto pedido na tela > observação do cadastro; vazio = sem tarja.
    const itens = unicos.map((s) => {
      const r = porSeq.get(s)!; // na ordem pedida
      const pedido = defeitos && Object.prototype.hasOwnProperty.call(defeitos, String(s)) ? String(defeitos[String(s)] ?? '') : undefined;
      const txt = (pedido ?? (r.defeito ? r.defeito_obs?.trim() || 'NÃO USAR' : '')).trim().slice(0, 80);
      return { seq: r.seq, tipo: r.tipo, versao: r.versao, mac: r.mac, defeito: txt || null };
    });

    const dir = this.dirFerramenta();
    const py = join(dir, '.venv', 'bin', 'python');
    const destino = join(tmpdir(), `etiquetas-ton-${process.pid}-${Date.now()}.pdf`);
    const entrada = JSON.stringify({ itens, por_folha: porFolha, manual_url: MANUAL_SMART_TON_URL });
    await new Promise<void>((ok, falha) => {
      const p = spawn(py, [join(dir, 'gerar_web.py'), destino], { cwd: dir });
      let err = '';
      const t = setTimeout(() => { p.kill('SIGKILL'); falha(new Error('gerador de etiquetas demorou demais')); }, 120_000);
      p.stderr.on('data', (b) => { err += b.toString(); });
      p.on('error', (e) => { clearTimeout(t); falha(e); });
      p.on('close', (code) => { clearTimeout(t); code === 0 ? ok() : falha(new Error(`gerador saiu com ${code}: ${err.slice(-500)}`)); });
      p.stdin.end(entrada);
    });
    try {
      const pdf = await fs.readFile(destino);
      await this.prisma.$executeRaw`UPDATE ton_inventario SET impresso_em = now() WHERE seq = ANY(${unicos}::int[])`;
      return pdf;
    } finally {
      await fs.unlink(destino).catch(() => undefined);
    }
  }

  private dirFerramenta(): string {
    const candidatos = [
      resolve(process.cwd(), 'tools', 'etiquetas-ton'),
      resolve(__dirname, '..', '..', '..', '..', 'tools', 'etiquetas-ton'), // dist/src/modules/x
      resolve(__dirname, '..', '..', '..', 'tools', 'etiquetas-ton'),       // src/modules/x (ts-node)
    ];
    const d = candidatos.find((c) => existsSync(join(c, 'gerar_web.py')));
    if (!d) throw new Error('tools/etiquetas-ton não encontrado');
    return d;
  }
}
