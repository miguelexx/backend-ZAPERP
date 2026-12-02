'use strict'

/** Follow-up Inteligente — auditoria, emissão realtime e transição de estado com trava otimista. */

const supabase = require('../../config/supabase')
const { EVENTOS } = require('./constantes')

/** Falha aqui nunca derruba a operação principal. */
async function registrarEvento({ company_id, acompanhamento_id = null, autor_id = null, tipo, detalhes = {} }) {
  try {
    const { error } = await supabase.from('followup_eventos').insert({
      company_id: Number(company_id),
      acompanhamento_id: acompanhamento_id != null ? Number(acompanhamento_id) : null,
      autor_id: autor_id != null ? Number(autor_id) : null,
      tipo,
      detalhes: detalhes && typeof detalhes === 'object' ? detalhes : {},
    })
    if (error) console.warn('[followup] evento:', error.message)
  } catch (e) {
    console.warn('[followup] evento:', e?.message || e)
  }
}

/**
 * Muda o estado SÓ se a linha ainda estiver em `de`. Devolve a linha, ou null se outra execução
 * (ou uma pessoa) chegou antes — quem recebe null não faz mais nada.
 */
async function transicionar(acomp, de, patch, { evento = null, autor_id = null, detalhes = {}, mesmoPrazo = false } = {}) {
  let q = supabase
    .from('followup_acompanhamentos')
    .update({ ...patch, atualizado_em: new Date().toISOString() })
    .eq('company_id', Number(acomp.company_id))
    .eq('id', Number(acomp.id))
    .eq('estado', de)
  // Alguém reprogramou enquanto decidíamos: a decisão era sobre o prazo antigo e não vale mais.
  if (mesmoPrazo) q = q.eq('programado_para', acomp.programado_para)
  if (de === 'enviando' && acomp.lease_token) q = q.eq('lease_token', acomp.lease_token)
  const { data, error } = await q.select('*').maybeSingle()
  if (error) throw error
  if (data && evento) await registrarEvento({ company_id: acomp.company_id, acompanhamento_id: acomp.id, autor_id, tipo: evento, detalhes })
  return data || null
}

function emitir(io, sala, evento, payload) {
  try {
    if (io && sala) io.to(sala).emit(evento, payload)
  } catch (e) {
    console.warn('[followup] emit:', e?.message || e)
  }
}

/** Para a empresa vai só "mudou": o conteúdo quem pode ver busca pela API. */
const emitirMudou = (io, companyId) => emitir(io, `empresa_${Number(companyId)}`, EVENTOS.MUDOU, { company_id: Number(companyId) })
const emitirUsuario = (io, usuarioId, evento, payload) => (usuarioId ? emitir(io, `usuario_${Number(usuarioId)}`, evento, payload) : undefined)

module.exports = { registrarEvento, transicionar, emitirMudou, emitirUsuario }
