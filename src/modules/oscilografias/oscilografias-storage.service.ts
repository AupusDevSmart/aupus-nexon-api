import { Injectable, Logger } from '@nestjs/common';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import type { OscilografiaNormalizada } from './oscilografia.types';

/**
 * JSON normalizado das oscilografias (NEXON-219) em OSCILOGRAFIAS_STORAGE_DIR (padrão
 * ./storage/oscilografias), fora de ./uploads. Caminho relativo gravado em
 * oscilografias.arquivo_dados: `<equipamento_id>/<oscilografia_id>.json`. Só sai por rota autenticada.
 */
@Injectable()
export class OscilografiasStorageService {
  private readonly logger = new Logger(OscilografiasStorageService.name);

  dir(): string {
    return resolve(process.env.OSCILOGRAFIAS_STORAGE_DIR || './storage/oscilografias');
  }

  caminho(equipamentoId: string, oscilografiaId: string): string {
    return `${this.idSeguro(equipamentoId)}/${this.idSeguro(oscilografiaId)}.json`;
  }

  /** Caminho absoluto, garantido dentro da pasta de storage. */
  absoluto(rel: string): string {
    const base = this.dir();
    const abs = resolve(base, rel);
    const r = relative(base, abs);
    if (!r || r.startsWith('..') || resolve(base, r) !== abs) throw new Error(`caminho fora do storage: ${rel}`);
    return abs;
  }

  private idSeguro(id: string): string {
    const v = String(id ?? '').trim();
    if (!/^[A-Za-z0-9]{1,26}$/.test(v)) throw new Error(`id inválido para arquivo: ${id}`);
    return v;
  }

  /** Grava em temporário e renomeia: quem lê nunca vê JSON pela metade. Devolve o caminho relativo. */
  async salvar(equipamentoId: string, oscilografiaId: string, dados: OscilografiaNormalizada): Promise<string> {
    const rel = this.caminho(equipamentoId, oscilografiaId);
    const abs = this.absoluto(rel);
    await mkdir(dirname(abs), { recursive: true });
    const tmp = join(dirname(abs), `.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(dados));
      await rename(tmp, abs);
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
    return rel;
  }

  /** null = arquivo não existe (ou caminho inválido). */
  async ler(rel: string | null | undefined): Promise<OscilografiaNormalizada | null> {
    if (!rel) return null;
    let texto: string;
    try {
      texto = await readFile(this.absoluto(rel), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.logger.warn(`[oscilografias] não leu ${rel}: ${(e as Error).message}`);
      return null;
    }
    return JSON.parse(texto) as OscilografiaNormalizada;
  }

  async remover(rel: string | null | undefined): Promise<void> {
    if (!rel) return;
    try {
      await unlink(this.absoluto(rel));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.logger.warn(`[oscilografias] não removeu ${rel}: ${(e as Error).message}`);
    }
  }
}
