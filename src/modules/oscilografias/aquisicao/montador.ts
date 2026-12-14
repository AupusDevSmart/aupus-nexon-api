/**
 * Remontagem do bloco lido pela TON (`<base>/cmd/resp`, NEXON-219): os pedaços chegam por `start`,
 * em qualquer ordem e podem faltar; o que falta vira novo pedido `mbbloco` (até 3 rodadas).
 */
import { BlocoLeitura, hexParaRegs } from '../drivers/driver';

/** Uma mensagem da TON em `<base>/cmd/resp`. */
export interface RespostaBloco {
  cmd_id: string;
  start?: number;
  count?: number;
  hex?: string;
  fim?: boolean;
  erro?: string;
}

export class MontadorBloco {
  readonly regs: Uint16Array;
  private readonly tem: Uint8Array;
  recebidos = 0;

  constructor(readonly start: number, readonly count: number) {
    this.regs = new Uint16Array(count);
    this.tem = new Uint8Array(count);
  }

  /** Pedaços recusados (fora do bloco ou divergindo do que já chegou). */
  recusados = 0;

  /**
   * Aplica um pedaço; devolve quantos registradores novos entraram. Recusa o pedaço inteiro (0) se
   * sair do bloco ou se divergir de um registrador já recebido — o primeiro valor fica.
   */
  aplicar(start: number, hex: string): number {
    const valores = hexParaRegs(hex);
    const k0 = start - this.start;
    if (!valores.length || k0 < 0 || k0 + valores.length > this.count) {
      this.recusados++;
      return 0;
    }
    for (let i = 0; i < valores.length; i++) {
      if (this.tem[k0 + i] && this.regs[k0 + i] !== valores[i]) {
        this.recusados++;
        return 0;
      }
    }
    let novos = 0;
    for (let i = 0; i < valores.length; i++) {
      if (this.tem[k0 + i]) continue;
      this.regs[k0 + i] = valores[i];
      this.tem[k0 + i] = 1;
      novos++;
    }
    this.recebidos += novos;
    return novos;
  }

  completo(): boolean {
    return this.recebidos >= this.count;
  }

  /** Faixas que faltam, em registradores absolutos. */
  faltando(): BlocoLeitura[] {
    const out: BlocoLeitura[] = [];
    let ini = -1;
    for (let k = 0; k <= this.count; k++) {
      const falta = k < this.count && !this.tem[k];
      if (falta && ini < 0) ini = k;
      if (!falta && ini >= 0) {
        out.push({ start: this.start + ini, count: k - ini });
        ini = -1;
      }
    }
    return out;
  }
}

/** Mensagem crua do MQTT → resposta válida (ou null). */
export function lerResposta(dados: unknown): RespostaBloco | null {
  if (!dados || typeof dados !== 'object') return null;
  const d = dados as Record<string, unknown>;
  if (typeof d.cmd_id !== 'string' || !d.cmd_id) return null;
  const r: RespostaBloco = { cmd_id: d.cmd_id };
  if (typeof d.erro === 'string') r.erro = d.erro;
  if (Number.isInteger(d.start)) r.start = d.start as number;
  if (Number.isInteger(d.count)) r.count = d.count as number;
  if (typeof d.hex === 'string') r.hex = d.hex;
  if (typeof d.fim === 'boolean') r.fim = d.fim;
  return r;
}

/** Erro da TON (ack ou resp) → mensagem em pt-BR para a tela. */
export function mensagemErroTon(msg: string | null | undefined): string {
  const m = String(msg ?? '').trim();
  if (!m) return 'A TON recusou o comando.';
  if (m === 'unknown_cmd' || m === 'no_modbus_in_firmware') {
    return 'A TON ainda está com o firmware antigo: grave o firmware novo (com oscilografia) para baixar do relé.';
  }
  if (m === 'ocupado') return 'A TON já está baixando outra oscilografia. Tente de novo em instantes.';
  if (m === 'device_desconhecido') return 'A TON não conhece este relé (nome/endereço Modbus diferente do firmware gravado).';
  if (m === 'reg_nao_permitido') return 'O firmware da TON não permite escrever no registrador de seleção da oscilografia.';
  if (m === 'mbescreve_falhou') return 'O relé não aceitou a seleção da oscilografia (escrita Modbus falhou).';
  if (m === 'modbus_falhou') return 'O relé parou de responder no meio da leitura (Modbus).';
  return `A TON respondeu erro: ${m}`;
}
