'use strict'

/**
 * Smart Status — efeito da ausência na DISTRIBUIÇÃO AUTOMÁTICA (round robin / menor carga).
 *
 *  - manter       : não mexe em nada (padrão).
 *  - bloquear     : ausentes não recebem. Se todos estiverem ausentes, ninguém é sorteado e a
 *                   conversa fica na fila do setor, visível para todos (igual ao modo 'fila').
 *  - redistribuir : sorteia só entre os disponíveis; se não houver nenhum, vale a regra original.
 *
 * Não toca em conversas já atribuídas, em transferências manuais, em "assumir" nem na fila.
 * Qualquer falha devolve a lista original: nunca deixar uma conversa sem dono por erro daqui.
 */

const { empresaAtiva } = require('./gate')
const { listarSessoesAtivas } = require('./sessaoService')
const { sessaoVencida } = require('./regras')

async function filtrarUsuariosParaDistribuicao(companyId, userIds) {
  const lista = Array.isArray(userIds) ? userIds : []
  if (lista.length === 0) return lista
  try {
    const config = await empresaAtiva(companyId)
    if (!config || config.modo_filas === 'manter') return lista
    const ausentes = new Set((await listarSessoesAtivas(companyId, lista)).filter((s) => !sessaoVencida(s)).map((s) => Number(s.usuario_id)))
    if (ausentes.size === 0) return lista
    const disponiveis = lista.filter((id) => !ausentes.has(Number(id)))
    if (disponiveis.length === 0 && config.modo_filas === 'redistribuir') return lista
    return disponiveis
  } catch (e) {
    console.warn('[disponibilidade] distribuição:', e?.message || e)
    return lista
  }
}

module.exports = { filtrarUsuariosParaDistribuicao }
