import { crc32 as crc32Node } from 'node:zlib';
import { crc32, criarZip } from './zip';

/** Lê o ZIP pelo diretório central (como os descompactadores fazem). */
function lerZip(buf: Buffer): Array<{ nome: string; dados: Buffer; crc: number }> {
  const fim = buf.length - 22;
  expect(buf.readUInt32LE(fim)).toBe(0x06054b50);
  const total = buf.readUInt16LE(fim + 10);
  const tamDir = buf.readUInt32LE(fim + 12);
  let p = buf.readUInt32LE(fim + 16);
  expect(p + tamDir).toBe(fim);
  const saida: Array<{ nome: string; dados: Buffer; crc: number }> = [];
  for (let i = 0; i < total; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    expect(buf.readUInt16LE(p + 10)).toBe(0); // store
    const crc = buf.readUInt32LE(p + 16);
    const tam = buf.readUInt32LE(p + 20);
    expect(buf.readUInt32LE(p + 24)).toBe(tam);
    const nl = buf.readUInt16LE(p + 28);
    const nome = buf.toString('ascii', p + 46, p + 46 + nl);
    const off = buf.readUInt32LE(p + 42);
    expect(buf.readUInt32LE(off)).toBe(0x04034b50);
    expect(buf.readUInt32LE(off + 14)).toBe(crc);
    const nlLocal = buf.readUInt16LE(off + 26);
    expect(buf.toString('ascii', off + 30, off + 30 + nlLocal)).toBe(nome);
    const ini = off + 30 + nlLocal + buf.readUInt16LE(off + 28);
    saida.push({ nome, dados: buf.subarray(ini, ini + tam), crc });
    p += 46 + nl;
  }
  return saida;
}

describe('zip (store)', () => {
  it('crc32 igual ao do zlib', () => {
    for (const s of ['', 'a', '123456789', 'COMTRADE\r\n1,2,3\r\n'.repeat(500)]) {
      expect(crc32(Buffer.from(s))).toBe(crc32Node(Buffer.from(s)));
    }
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('dois arquivos: diretório central, offsets, CRC e conteúdo batem', () => {
    const cfg = 'DJ,NexON,1999\r\n9,7A,2D\r\n';
    const dat = '1,0,10,-20\r\n2,1042,11,-21\r\n';
    const zip = criarZip(
      [
        { nome: 'DJ_20261214.cfg', conteudo: cfg },
        { nome: 'DJ_20261214.dat', conteudo: Buffer.from(dat) },
      ],
      new Date(2026, 11, 14, 10, 2, 11),
    );
    const arqs = lerZip(zip);
    expect(arqs.map((a) => a.nome)).toEqual(['DJ_20261214.cfg', 'DJ_20261214.dat']);
    expect(arqs[0].dados.toString()).toBe(cfg);
    expect(arqs[1].dados.toString()).toBe(dat);
    for (const a of arqs) expect(a.crc).toBe(crc32Node(a.dados));
  });

  it('zip vazio é válido', () => {
    expect(lerZip(criarZip([]))).toEqual([]);
  });
});
