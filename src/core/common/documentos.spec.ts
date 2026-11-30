import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CpfCnpj, cpfCnpjValido, DigitosCpfCnpj, erroCpfCnpj, erroTelefone, TelefoneBr, telefoneValido } from './documentos';

class Dto {
  @TelefoneBr() telefone?: string | null;
  @CpfCnpj() cpfCnpj?: string | null;
}
class DtoPlanta {
  @DigitosCpfCnpj() cnpj?: string;
}

const erros = async (cls: any, body: object) =>
  (await validate(plainToInstance(cls, body) as object)).map((e) => e.property);

describe('documentos (NEXON-150)', () => {
  it('confere CPF e CNPJ pelos dígitos verificadores', () => {
    expect(cpfCnpjValido('529.982.247-25')).toBe(true);
    expect(cpfCnpjValido('52998224726')).toBe(false);
    expect(cpfCnpjValido('11.222.333/0001-81')).toBe(true);
    expect(cpfCnpjValido('11222333000182')).toBe(false);
    expect(cpfCnpjValido('00000000000')).toBe(false);
    expect(erroCpfCnpj('123')).toMatch(/11 \(CPF\) ou 14/);
  });

  it('confere telefone com DDD, com ou sem 55', () => {
    expect(telefoneValido('(62) 99999-8888')).toBe(true);
    expect(telefoneValido('6233334444')).toBe(true);
    expect(telefoneValido('+55 62 99999-8888')).toBe(true);
    expect(telefoneValido('62899998888')).toBe(false);
    expect(erroTelefone('')).toBeNull();
  });

  it('DTO guarda só dígitos e recusa inválido', async () => {
    const ok = plainToInstance(Dto, { telefone: '+55 (62) 99999-8888', cpfCnpj: '529.982.247-25' });
    expect(await validate(ok)).toHaveLength(0);
    expect(ok.telefone).toBe('62999998888');
    expect(ok.cpfCnpj).toBe('52998224725');
    expect(await erros(Dto, { telefone: '9999', cpfCnpj: '111.111.111-11' })).toEqual(['telefone', 'cpfCnpj']);
  });

  it('vazio vira null e passa (campo opcional)', async () => {
    const v = plainToInstance(Dto, { telefone: '  ', cpfCnpj: '' });
    expect(await validate(v)).toHaveLength(0);
    expect(v.telefone).toBeNull();
    expect(v.cpfCnpj).toBeNull();
  });

  it('planta: aceita máscara mas exige dígito verificador', async () => {
    expect(await erros(DtoPlanta, { cnpj: '11.222.333/0001-81' })).toEqual([]);
    expect(await erros(DtoPlanta, { cnpj: '12.345.678/0001-90' })).toEqual(['cnpj']);
  });
});
