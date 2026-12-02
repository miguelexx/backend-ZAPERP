'use strict'

/**
 * Follow-up Inteligente — porta de entrada. TUDO desligado por padrão, em três camadas:
 *
 *   1) `FOLLOWUP_ENABLED` no ambiente (ausente = DESLIGADO, em todas as empresas);
 *   2) `followup_config.ativo` por empresa (nasce false) e o módulo de orçamento ativo;
 *   3) envio de verdade só com `modo = 'real'` E a empresa liberada em
 *      `FOLLOWUP_ENVIO_REAL_COMPANY_IDS` (ids, ou `*` para todas). Fora dela, tudo é observação.
 *      Com `*`, quem decide é o gestor de cada empresa, na tela (que pede confirmação).
 *
 * Tabela ausente (migration não aplicada) = desligado, nunca erro.
 */

const supabase = require('../../config/supabase')
const { getBooleanEnv } = require('../../config/env')
const { tabelaAusente } = require('../disponibilidade/gate')
const { CONFIG_PADRAO, MODOS, FollowupError } = require('./constantes')

const cache = require('../../helpers/shortTtlCache').create({ name: 'followupConfig', ttlMs: 30_000, max: 500 })

const CONFIG_COLS =
  'company_id, ativo, ativado_em, modo, espera_min, carencia_vendedor_min, mensagem, somente_horario_comercial, limite_diario, intervalo_envio_seg, atualizado_em'

function moduloLigado() {
  return getBooleanEnv('FOLLOWUP_ENABLED', false)
}

function envioRealLiberado(companyId) {
  const lista = String(process.env.FOLLOWUP_ENVIO_REAL_COMPANY_IDS || '').split(/[,;\s]+/).filter(Boolean)
  if (lista.some((x) => ['*', 'todas'].includes(x.toLowerCase()))) return true
  return lista.some((x) => Number(x) === Number(companyId))
}

function cid(companyId) {
  const n = Number(companyId)
  if (!Number.isInteger(n) || n <= 0) throw new FollowupError('Empresa inválida.', 400)
  return n
}

function normalizarConfig(row) {
  if (!row) return { ...CONFIG_PADRAO, instalado: true, configurada: false }
  const int = (v, padrao) => (Number.isInteger(Number(v)) && v != null ? Number(v) : padrao)
  return {
    ativo: row.ativo === true,
    ativado_em: row.ativado_em || null,
    modo: MODOS.includes(row.modo) ? row.modo : 'observacao',
    espera_min: int(row.espera_min, CONFIG_PADRAO.espera_min),
    carencia_vendedor_min: int(row.carencia_vendedor_min, CONFIG_PADRAO.carencia_vendedor_min),
    mensagem: row.mensagem || null,
    somente_horario_comercial: row.somente_horario_comercial !== false,
    limite_diario: int(row.limite_diario, CONFIG_PADRAO.limite_diario),
    intervalo_envio_seg: int(row.intervalo_envio_seg, CONFIG_PADRAO.intervalo_envio_seg),
    atualizado_em: row.atualizado_em || null,
    instalado: true,
    configurada: true,
  }
}

/** Config direto do banco (sem cache: quem decide envio lê o estado atual). */
async function lerConfig(companyId) {
  const { data, error } = await supabase.from('followup_config').select(CONFIG_COLS).eq('company_id', cid(companyId)).maybeSingle()
  if (error) {
    if (tabelaAusente(error)) return { ...CONFIG_PADRAO, instalado: false, configurada: false }
    throw error
  }
  return normalizarConfig(data)
}

/** Modo que vale de fato agora: real só com a chave do servidor liberando esta empresa. */
function modoEfetivo(companyId, config) {
  return config?.modo === 'real' && envioRealLiberado(companyId) ? 'real' : 'observacao'
}

/**
 * A empresa JÁ configurou o follow-up alguma vez? Só interpreta mensagens antigas (métricas e
 * "última mensagem"). Cache curto, nunca lança; erro = não configurada (comportamento original).
 */
async function empresaConfigurou(companyId) {
  try {
    return !!(await cache.wrap(companyId, '', () => lerConfig(companyId)))?.configurada
  } catch {
    return false
  }
}

const invalidarConfig = (companyId) => cache.invalidate(companyId)

module.exports = {
  CONFIG_COLS,
  moduloLigado,
  envioRealLiberado,
  modoEfetivo,
  cid,
  normalizarConfig,
  lerConfig,
  empresaConfigurou,
  invalidarConfig,
  tabelaAusente,
  _cache: cache,
}
