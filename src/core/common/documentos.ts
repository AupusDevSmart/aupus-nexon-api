import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsOptional, ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

/**
 * Telefone e CPF/CNPJ: mesma regra do web (`AupusNexOn/src/lib/documentos.ts`).
 * O banco guarda só dígitos; telefone sem o 55 do país.
 */

export const somenteDigitos = (v: unknown): string => (typeof v === 'string' ? v.replace(/\D/g, '') : '');

export function cpfValido(valor: unknown): boolean {
  const n = somenteDigitos(valor);
  if (n.length !== 11 || /^(\d)\1+$/.test(n)) return false;
  const dv = (base: string, peso: number) => {
    let soma = 0;
    for (let i = 0; i < base.length; i++) soma += Number(base[i]) * (peso - i);
    const r = 11 - (soma % 11);
    return r >= 10 ? 0 : r;
  };
  return dv(n.slice(0, 9), 10) === Number(n[9]) && dv(n.slice(0, 10), 11) === Number(n[10]);
}

export function cnpjValido(valor: unknown): boolean {
  const n = somenteDigitos(valor);
  if (n.length !== 14 || /^(\d)\1+$/.test(n)) return false;
  const dv = (base: string) => {
    let soma = 0;
    let peso = base.length - 7;
    for (let i = 0; i < base.length; i++) {
      soma += Number(base[i]) * peso;
      peso = peso === 2 ? 9 : peso - 1;
    }
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return dv(n.slice(0, 12)) === Number(n[12]) && dv(n.slice(0, 13)) === Number(n[13]);
}

export const cpfCnpjValido = (valor: unknown): boolean => {
  const n = somenteDigitos(valor);
  return n.length === 11 ? cpfValido(n) : n.length === 14 ? cnpjValido(n) : false;
};

/** Dígitos do telefone sem o 55 do país. */
export function normalizarTelefoneBr(valor: unknown): string {
  let d = somenteDigitos(valor);
  if (d.length > 11 && d.startsWith('55')) d = d.slice(2);
  return d;
}

/** DDD (11–99) + 8 dígitos (fixo) ou 9 + 8 dígitos (celular). */
export function telefoneValido(valor: unknown): boolean {
  const d = normalizarTelefoneBr(valor);
  if (d.length !== 10 && d.length !== 11) return false;
  if (d[0] === '0' || d[1] === '0') return false;
  if (d.length === 11 && d[2] !== '9') return false;
  return true;
}

/** Mensagem para quem chamou a API, ou null se ok. Vazio é ok. */
export function erroCpfCnpj(valor: unknown): string | null {
  const n = somenteDigitos(valor);
  if (!n) return null;
  if (n.length !== 11 && n.length !== 14) return 'CPF/CNPJ deve ter 11 (CPF) ou 14 (CNPJ) dígitos';
  return cpfCnpjValido(n) ? null : n.length === 11 ? 'CPF inválido' : 'CNPJ inválido';
}

export function erroTelefone(valor: unknown): string | null {
  const d = normalizarTelefoneBr(valor);
  if (!d) return null;
  return telefoneValido(d) ? null : 'Telefone inválido: informe DDD + número (10 ou 11 dígitos)';
}

// ------------------------------------------------------------ Decorators

const vazioOuDigitos = (normalizar: (v: unknown) => string) =>
  Transform(({ value }) => {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'string') return value;
    const d = normalizar(value);
    return d === '' ? null : d;
  });

/** Campo opcional de telefone: guarda só dígitos (sem 55); vazio vira null. */
export function TelefoneBr(opcoes?: ValidationOptions) {
  return applyDecorators(
    vazioOuDigitos(normalizarTelefoneBr),
    IsOptional(),
    ValidateBy(
      { name: 'telefoneBr', validator: { validate: (v) => typeof v === 'string' && telefoneValido(v),
        defaultMessage: buildMessage(() => 'Telefone inválido: informe DDD + número (10 ou 11 dígitos)') } },
      opcoes,
    ),
  );
}

/** Campo opcional de CPF ou CNPJ: guarda só dígitos; confere os dígitos verificadores; vazio vira null. */
export function CpfCnpj(opcoes?: ValidationOptions) {
  return applyDecorators(
    vazioOuDigitos(somenteDigitos),
    IsOptional(),
    ValidateBy(
      { name: 'cpfCnpj', validator: { validate: (v) => typeof v === 'string' && cpfCnpjValido(v),
        defaultMessage: buildMessage((_, args) => erroCpfCnpj(args?.value) ?? 'CPF/CNPJ inválido') } },
      opcoes,
    ),
  );
}

/** Só confere os dígitos verificadores (aceita com ou sem máscara), sem mudar o valor. */
export function DigitosCpfCnpj(opcoes?: ValidationOptions) {
  return ValidateBy(
    { name: 'digitosCpfCnpj', validator: { validate: (v) => typeof v === 'string' && cpfCnpjValido(v),
      defaultMessage: buildMessage((_, args) => erroCpfCnpj(args?.value) ?? 'CPF/CNPJ inválido') } },
    opcoes,
  );
}
