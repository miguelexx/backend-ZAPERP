'use strict'

/**
 * Smart Status — porta de entrada (feature flag em dois níveis):
 *
 *   1) `SMART_STATUS_ENABLED=false` no ambiente desliga TUDO, em todas as empresas, na hora.
 *   2) `disponibilidade_config.ativo` por empresa (nasce false; sem linha = desligado).
 *
 * Com qualquer um desligado, o fluxo original do ZapERP roda intacto: sem agendamento, sem
 * resposta automática e sem filtro de distribuição. Nada é apagado.
 *
 * Lido no caminho quente do inbound, então a config da empresa fica em cache curto. Tabela
 * ausente (migration não aplicada) = desligado, nunca erro.
 */

const supabase = require('../../config/supabase')
const { getBooleanEnv } = require('../../config/env')
const { CONFIG_PADRAO, MODOS_FILA, DisponibilidadeError } = require('./constantes')

const cache = require('../../helpers/shortTtlCache').create({ name: 'disponibilidadeConfig', ttlMs: 15_000, max: 500 })

const CONFIG_COLS =
  'company_id, ativo, permite_horarios_proprios, permite_mensagens_proprias, permite_manual, permite_automatico, permite_prorrogacao, permite_alterar_retorno, modo_filas, notificar_retorno, alerta_cobertura, alerta_cobertura_intervalo_min, sla_considerar_ausencias, mensagens, atualizado_em'

function moduloLigado() {
  return getBooleanEnv('SMART_STATUS_ENABLED', true)
}

function tabelaAusente(error) {
  if (!error) return false
  const code = String(error.code || '')
  if (code === '42P01' || code === 'PGRST205' || code === 'PGRST202' || code === '42883') return true
  return /schema cache|could not find the (table|function)|relation .* does not exist/i.test(String(error.message || ''))
}

function cid(companyId) {
  const n = Number(companyId)
  if (!Number.isInteger(n) || n <= 0) throw new DisponibilidadeError('Empresa inválida.', 400)
  return n
}

function normalizarConfig(row) {
  if (!row) return { ...CONFIG_PADRAO, mensagens: {}, instalado: true, configurada: false }
  return {
    ativo: row.ativo === true,
    permite_horarios_proprios: row.permite_horarios_proprios !== false,
    permite_mensagens_proprias: row.permite_mensagens_proprias !== false,
    permite_manual: row.permite_manual !== false,
    permite_automatico: row.permite_automatico !== false,
    permite_prorrogacao: row.permite_prorrogacao !== false,
    permite_alterar_retorno: row.permite_alterar_retorno !== false,
    modo_filas: MODOS_FILA.includes(row.modo_filas) ? row.modo_filas : 'manter',
    notificar_retorno: row.notificar_retorno !== false,
    alerta_cobertura: row.alerta_cobertura === true,
    alerta_cobertura_intervalo_min: Number(row.alerta_cobertura_intervalo_min) || 60,
    sla_considerar_ausencias: row.sla_considerar_ausencias === true,
    mensagens: row.mensagens && typeof row.mensagens === 'object' && !Array.isArray(row.mensagens) ? row.mensagens : {},
    atualizado_em: row.atualizado_em || null,
    instalado: true,
    configurada: true,
  }
}

/** Config da empresa direto do banco. Tabela ausente → { instalado:false, ativo:false }. */
async function lerConfig(companyId) {
  const company_id = cid(companyId)
  const { data, error } = await supabase
    .from('disponibilidade_config')
    .select(CONFIG_COLS)
    .eq('company_id', company_id)
    .maybeSingle()
  if (error) {
    if (tabelaAusente(error)) return { ...CONFIG_PADRAO, mensagens: {}, instalado: false, configurada: false }
    throw error
  }
  return normalizarConfig(data)
}

function lerConfigCache(companyId) {
  return cache.wrap(companyId, '', () => lerConfig(companyId))
}

/** A funcionalidade está valendo para esta empresa? Nunca lança (erro = desligada). */
async function empresaAtiva(companyId) {
  if (!moduloLigado()) return null
  try {
    const config = await lerConfigCache(companyId)
    return config?.instalado && config.ativo ? config : null
  } catch (e) {
    console.warn('[disponibilidade] config:', e?.message || e)
    return null
  }
}

/**
 * A empresa JÁ configurou o Smart Status alguma vez (mesmo que desligado agora)? Usado só para
 * interpretar respostas automáticas antigas — não dispara nada. Nunca lança.
 */
async function empresaConfigurou(companyId) {
  try {
    const config = await lerConfigCache(companyId)
    return !!config?.configurada
  } catch {
    return false
  }
}

function invalidarConfig(companyId) {
  cache.invalidate(companyId)
}

module.exports = {
  CONFIG_COLS,
  moduloLigado,
  tabelaAusente,
  cid,
  normalizarConfig,
  lerConfig,
  empresaAtiva,
  empresaConfigurou,
  invalidarConfig,
  _cache: cache,
}
