'use strict'

/** Smart Status — auditoria e emissão realtime. Falha aqui nunca derruba a operação principal. */

const supabase = require('../../config/supabase')

async function auditar({ company_id, usuario_id = null, autor_id = null, sessao_id = null, acao, detalhes = {} }) {
  try {
    const { error } = await supabase.from('disponibilidade_auditoria').insert({
      company_id: Number(company_id),
      usuario_id: usuario_id != null ? Number(usuario_id) : null,
      autor_id: autor_id != null ? Number(autor_id) : null,
      sessao_id: sessao_id != null ? Number(sessao_id) : null,
      acao,
      detalhes: detalhes && typeof detalhes === 'object' ? detalhes : {},
    })
    if (error) console.warn('[disponibilidade] auditoria:', error.message)
  } catch (e) {
    console.warn('[disponibilidade] auditoria:', e?.message || e)
  }
}

function emitirUsuario(io, usuarioId, evento, payload) {
  try {
    if (io && usuarioId) io.to(`usuario_${Number(usuarioId)}`).emit(evento, payload)
  } catch (e) {
    console.warn('[disponibilidade] emit usuario:', e?.message || e)
  }
}

/** Para a empresa vai só o "mudou": nunca o motivo da ausência (quem pode ver busca pela API). */
function emitirEmpresa(io, companyId, evento, payload) {
  try {
    if (io && companyId) io.to(`empresa_${Number(companyId)}`).emit(evento, { company_id: Number(companyId), ...payload })
  } catch (e) {
    console.warn('[disponibilidade] emit empresa:', e?.message || e)
  }
}

module.exports = { auditar, emitirUsuario, emitirEmpresa }
