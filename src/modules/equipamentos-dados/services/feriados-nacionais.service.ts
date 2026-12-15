import { Injectable } from '@nestjs/common';
import { ehFeriadoSemPonta } from '../../../shared/util/feriados-ponta';

/**
 * Feriados nacionais sem horário de ponta (CUSD cláusula 11.3 / ANEEL):
 * 8 fixos + Carnaval (terça), Sexta-feira Santa e Corpus Christi, mais os extras
 * da tabela `feriados` (tipo NACIONAL). Mesma lista do bloqueio de ponta do pivô
 * (`shared/util/feriados-ponta.ts`); estaduais e municipais não entram.
 */
@Injectable()
export class FeriadosNacionaisService {
  /** O banco armazena BRT como se fosse UTC — usa a data UTC. */
  isFeriadoNacional(date: Date): boolean {
    return ehFeriadoSemPonta(date.toISOString().slice(0, 10));
  }
}
