'use strict'

/**
 * Smart Status — fuso da empresa, ESTRITO.
 *
 * `helpers/empresaTimezone` devolve Brasília quando a leitura falha (ótimo para uma tela). Para
 * um agendador isso seria um erro caro: uma falha de 1 segundo no banco faria o almoço de uma
 * empresa de Manaus começar uma hora antes e consumiria o período do dia. Aqui falha = exceção:
 * quem chama pula a volta e tenta na próxima. Sem linha/UF configurada continua sendo Brasília.
 */

const supabase = require('../../config/supabase')
const { DEFAULT_TIMEZONE, normalizeUf, resolveTimezone, resolveTimezoneForUf, timezoneLabel } = require('../../helpers/brazilTimezones')

const cache = require('../../helpers/shortTtlCache').create({ name: 'disponibilidadeFuso', ttlMs: 30_000, max: 500 })

async function lerFuso(company_id) {
  const { data, error } = await supabase.from('ia_config').select('config').eq('company_id', Number(company_id)).maybeSingle()
  if (error) throw new Error(`fuso da empresa indisponível: ${error.message || error}`)
  const ct = data?.config && typeof data.config === 'object' && data.config.chatbot_triage ? data.config.chatbot_triage : {}
  const uf = normalizeUf(ct.estado) || ''
  const timezone = uf ? resolveTimezoneForUf(uf, ct.timezone) : resolveTimezone(ct.timezone, DEFAULT_TIMEZONE)
  return { timezone, timezone_label: timezoneLabel(timezone) || timezone }
}

/** @returns {Promise<{timezone: string, timezone_label: string}>} lança se não conseguir ler */
function fusoDaEmpresa(company_id) {
  return cache.wrap(company_id, '', () => lerFuso(company_id))
}

module.exports = { fusoDaEmpresa, _cache: cache }
