import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { novoId26 } from '../../common/cliente-info';

export type AcaoAuditoria =
  | 'convite'
  | 'convite_reenviado'
  | 'permissoes'
  | 'exportacao'
  | 'exportacao_negada'
  | 'configuracao_demanda'
  // NEXON-145 — falta de energia da TON → chamado na concessionária (objeto_tipo 'falta_energia')
  | 'falta_energia_aviso'
  | 'falta_energia_enviada'
  | 'falta_energia_protocolo'
  | 'falta_energia_falhou'
  | 'falta_energia_retorno'
  | 'falta_energia_manual'
  | 'chamado_aberto'
  | 'chamado_encaminhado'
  | 'chamado_envio'
  | 'chamado_fechado'
  // NEXON-144: chamado externo (Equatorial...) e edição/linha do tempo de qualquer chamado
  | 'chamado_editado'
  | 'chamado_status'
  | 'chamado_nota'
  | 'chamado_excluido'
  // NEXON-20 (spec de permissões, seção 8)
  | 'usuario_criado'
  | 'usuario_alterado'
  | 'senha_reenviada'
  // NEXON-151: link para o usuário criar a própria senha (convite renovado)
  | 'link_senha_enviado'
  | 'usuario_desativado'
  | 'usuario_reativado'
  | 'usuario_excluido'
  | 'papel_alterado'
  | 'vinculo_criado'
  | 'vinculo_alterado'
  | 'vinculo_removido'
  | 'operador_desativado'
  | 'operador_reativado'
  // NEXON-152 / ADR 0008 — conta (cliente) e seus membros (objeto_tipo 'conta', detalhes.conta_id)
  | 'conta_criada'
  | 'conta_alterada'
  | 'conta_membro_incluido'
  | 'conta_membro_removido'
  | 'conta_admin_plantas'
  | 'acesso_negado'
  // NEXON-25 (Configurações › Notificações)
  | 'regra_notificacao'
  // NEXON-213 — Relatórios › Notificações (objeto_tipo 'equipamento')
  | 'notificacao_equipamento'
  | 'ton_nobreak'
  // NEXON-31 (unifilar: layout e agrupamentos)
  | 'diagrama_layout'
  // NEXON-37 (config "Usina" da análise de geração, inclusive a fonte da geração)
  | 'usina_config'
  // NEXON-88 (câmeras): cadastro, agente e token, armar/desarmar, refletor/sirene/foto, config, lidos em lote
  | 'camera_cadastro'
  | 'camera_edicao'
  | 'camera_exclusao'
  | 'camera_armada'
  | 'camera_desarmada'
  | 'camera_comando'
  | 'camera_config'
  | 'camera_agente'
  | 'camera_instalacao_apagada'
  | 'camera_agente_token'
  // NEXON-108: aparelho pareado por código (agente criado sem copiar token)
  | 'camera_agente_pareado'
  | 'camera_pareamento_falha'
  | 'camera_evento_lido'
  // NEXON-108: admin apaga eventos (foto e clipe saem do disco)
  | 'camera_evento_exclusao'
  // NEXON-108: vídeo/foto de câmera baixado para a máquina (clipe de evento ou trecho do histórico)
  | 'camera_download'
  // NEXON-108: o agente achou a câmera (mesmo MAC) em outro IP e a API atualizou o cadastro
  | 'camera_ip_atualizado'
  // NEXON-255: o aparelho acertou a data e a hora da câmera (carimbo do vídeo), antes → depois
  | 'camera_relogio'
  // NEXON-108: admin viu a senha da câmera (gerada pelo cadastro automático ou digitada)
  | 'camera_senha_vista'
  // NEXON-108: atualizar / reiniciar / ler registros do aparelho pela web
  | 'camera_agente_comando'
  // NEXON-108: instalador do Raspberry novo (imagem + script do PC) pedido
  | 'camera_instalador'
  | 'camera_instalacao'
  // NEXON-108: pedido de trecho do histórico gravado no aparelho
  | 'camera_trecho_pedido'
  // NEXON-219: equipamentos que a câmera mostra (câmera no comando do disjuntor), antes → depois
  | 'camera_vinculo_alterado'
  // NEXON-103 (calibração do ângulo do pivô): gravada na TON e restaurada
  | 'pivo_calibracao'
  | 'pivo_calibracao_restaurada'
  // NEXON-130 (carregador de veículo elétrico por OCPP): comando ao carregador (iniciar, parar,
  // bloquear, liberar, destravar, reiniciar, atualizar), configuração (limites, valor do kWh) e
  // conexão OCPP (vínculo, chave, parâmetro do equipamento)
  | 'carregador_comando'
  | 'carregador_config'
  | 'carregador_ocpp'
  // NEXON-150: número de WhatsApp que recebe o boletim FV (cadastro, alteração, remoção)
  | 'fv_destinatario'
  // NEXON-184: status da planta no cadastro (ativa / protótipo / inativa)
  | 'planta_status'
  // NEXON-191: edição do cadastro do equipamento (campos e dados técnicos, ex.: "Alimenta" do disjuntor)
  | 'equipamento_cadastro'
  // NEXON-197 (tela Eventos): operador reconheceu, normalizou, silenciou ou excluiu um evento/alarme
  | 'evento_reconhecido'
  | 'evento_resolvido'
  | 'evento_silenciado'
  | 'evento_excluido'
  // NEXON-203: driver do Catálogo IoT alterado (mapeamento, inclusive o dicionário de eventos do relé)
  | 'driver_alterado'
  // NEXON-204: firmware da TON — OTA disparado (publicar, compilar-e-publicar, teste de bancada) e compilação para USB
  | 'ton_ota'
  | 'firmware_compilado'
  // NEXON-208: usuário MQTT próprio da TON criado, regerado ou com tópico trocado (nunca a senha)
  | 'mqtt_credencial'
  // NEXON-219: oscilografia do relé — primeira abertura da análise, marcada/desmarcada como analisada,
  // comentada, exportada em COMTRADE e pedida manualmente ao relé (objeto_tipo 'oscilografia')
  | 'oscilografia_aberta'
  | 'oscilografia_analisada'
  | 'oscilografia_comentada'
  | 'oscilografia_exportada'
  | 'oscilografia_baixada_manual'
  // NEXON-230: cadastro do relé para a oscilografia (mapa de canais digitais, RTP/RTC real, tensão
  // nominal, ajuste do 78; objeto_tipo 'rele_oscilografia_config') e reescala de uma oscilografia
  | 'oscilografia_config_rele'
  | 'oscilografia_reescalada';

export interface RegistroAcesso {
  autorId: string | null;
  alvoUsuarioId: string | null;
  acao: AcaoAuditoria;
  mensagem: string;
  /** Antes → depois e o resto do contexto; vai em `detalhes` (jsonb). */
  detalhes?: Record<string, unknown>;
  plantaIds?: string[];
  unidadeIds?: string[];
  dispositivo?: string | null;
  /** Facilitadores de busca: o que foi mexido (usuario, vinculo, equipamento, rota...). */
  objetoTipo?: string | null;
  objetoId?: string | null;
  /** 'ok' | 'negado' | 'erro'. */
  resultado?: 'ok' | 'negado' | 'erro';
  /** Nomes gravados junto: o log continua legível se o usuário for desativado (PER-44). */
  autorNome?: string | null;
  alvoNome?: string | null;
  rota?: string | null;
}

/**
 * Trilha de ACESSO (auditoria_acessos) — aparece em GET /logs-mqtt?tipo=acesso
 * ("Permissões alteradas", com autor e horário). Também guarda as exportações de
 * dados (acao 'exportacao' / 'exportacao_negada', ver ExportacaoAuditoriaService),
 * cadastro de usuário, papel, vínculo de operador e tentativa negada (403).
 *
 * Tabela só-inserção (trigger do SQL 2026-10-20c): ninguém edita nem exclui.
 * Falha ao gravar só loga: a ação já foi feita e não volta atrás por causa da trilha.
 */
@Injectable()
export class AuditoriaAcessosService {
  private readonly logger = new Logger(AuditoriaAcessosService.name);
  /** false depois que o INSERT com as colunas novas falhou por coluna ausente (SQL não aplicado). */
  private colunasNovas = true;

  constructor(private readonly prisma: PrismaService) {}

  async registrar(r: RegistroAcesso): Promise<void> {
    const id = novoId26();
    const autor = r.autorId?.trim() || null;
    const alvo = r.alvoUsuarioId?.trim() || null;
    const mensagem = r.mensagem.slice(0, 500);
    const detalhes = JSON.stringify(r.detalhes ?? {});
    const plantas = (r.plantaIds ?? []).filter(Boolean).map((x) => x.trim());
    const unidades = (r.unidadeIds ?? []).filter(Boolean).map((x) => x.trim());
    const dispositivo = r.dispositivo?.slice(0, 120) ?? null;
    try {
      if (this.colunasNovas) {
        try {
          await this.prisma.$executeRaw`
            INSERT INTO auditoria_acessos
              (id, autor_id, alvo_usuario_id, acao, mensagem, detalhes, planta_ids, unidade_ids, dispositivo,
               objeto_tipo, objeto_id, resultado, autor_nome, alvo_nome, rota, created_at)
            VALUES
              (${id}, ${autor}, ${alvo}, ${r.acao}, ${mensagem}, ${detalhes}::jsonb,
               ${plantas}::text[], ${unidades}::text[], ${dispositivo},
               ${r.objetoTipo?.slice(0, 40) ?? null}, ${r.objetoId?.trim().slice(0, 60) ?? null},
               ${r.resultado ?? 'ok'}, ${r.autorNome?.slice(0, 255) ?? null}, ${r.alvoNome?.slice(0, 255) ?? null},
               ${r.rota?.slice(0, 255) ?? null}, now())`;
          return;
        } catch (e) {
          if (!/column .* does not exist/i.test((e as Error).message ?? '')) throw e;
          this.colunasNovas = false;
          this.logger.warn('[auditoria] colunas novas ausentes (SQL 2026-10-20c não aplicado): gravando no formato antigo');
        }
      }
      await this.prisma.$executeRaw`
        INSERT INTO auditoria_acessos
          (id, autor_id, alvo_usuario_id, acao, mensagem, detalhes, planta_ids, unidade_ids, dispositivo, created_at)
        VALUES
          (${id}, ${autor}, ${alvo}, ${r.acao}, ${mensagem}, ${detalhes}::jsonb,
           ${plantas}::text[], ${unidades}::text[], ${dispositivo}, now())`;
    } catch (e) {
      this.logger.warn(`[auditoria] acesso não registrado (${r.acao}): ${(e as Error).message}`);
    }
  }
}
