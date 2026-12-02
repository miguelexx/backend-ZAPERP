'use strict'

/**
 * Follow-up Inteligente — agendador. Sem estado em memória: cada volta reconcilia o banco com o
 * relógio, então reiniciar o servidor não perde nem repete nada. Não depende de navegador aberto.
 */

const supabase = require('../../config/supabase')
const gate = require('./gate')
const fatos = require('./fatos')
const { detectarEnvios } = require('./deteccaoService')
const { avaliarProgramados, registrarRespostas } = require('./avaliacaoService')
const { processarVencido } = require('./envioService')
const { emitirMudou, registrarEvento } = require('./suporte')
const { inicioDoDia, toMs } = require('./regras')

/** Teto POR NÚMERO a cada volta: um número cheio nunca toma a vez dos outros. */
const MAX_POR_CANAL = 5

let timer = null
let iniciado = false
let rodando = false
let avisouAusente = false

/** Todas as que já configuraram: a desligada ainda precisa registrar respostas do que já saiu. */
async function listarEmpresas() {
  const { data, error } = await supabase.from('followup_config').select(gate.CONFIG_COLS)
  if (error) throw error
  return data || []
}

async function recuperarReservas(company_id) {
  const { data, error } = await supabase.rpc('followup_recuperar', { p_company_id: Number(company_id) })
  if (error) throw error
  const linhas = Array.isArray(data) ? data : data ? [data] : []
  for (const a of linhas) {
    await registrarEvento({ company_id, acompanhamento_id: a.id, tipo: a.estado === 'programado' ? 'recuperado' : a.estado, detalhes: { motivo: 'reserva_abandonada' } })
  }
  return linhas.length
}

async function consultarVaga(company_id, canal, horario, agora) {
  const { data, error } = await supabase.rpc('followup_vaga', {
    p_company_id: company_id, p_canal: Number(canal), p_dia_inicio: inicioDoDia(agora, horario.timezone).toISOString(),
  })
  if (error) throw error
  return data || 'ok'
}

/** Limite diário do número: todos os que aguardam nele recuam juntos, com o motivo visível. */
async function esperarAmanha(company_id, fila) {
  for (let i = 0; i < fila.length; i += 200) {
    const { error } = await supabase
      .from('followup_acompanhamentos')
      .update({ espera_motivo: 'limite_diario', tentar_apos: new Date(Date.now() + 30 * 60_000).toISOString(), atualizado_em: new Date().toISOString() })
      .eq('company_id', company_id).eq('estado', 'programado').in('id', fila.slice(i, i + 200).map((a) => Number(a.id)))
    if (error) throw error
  }
}

async function processarEmpresa(row, { io = null, agora = () => new Date() } = {}) {
  const company_id = Number(row.company_id)
  const config = gate.normalizarConfig(row)
  const total = { iniciados: 0, cancelados: 0, respostas: 0, recuperados: 0, enviados: 0, simulados: 0, falhas: 0 }
  total.recuperados = await recuperarReservas(company_id)
  // Desligada ou sem o módulo de orçamento: não inicia nem envia; só registra respostas do que já saiu.
  const { orcamentoWmHabilitado } = require('../../helpers/orcamentoWmFlag')
  if (!config.ativo || !(await orcamentoWmHabilitado(company_id))) {
    total.respostas = await registrarRespostas(company_id, { io, agora: agora() })
    if (total.respostas || total.recuperados) emitirMudou(io, company_id)
    return total
  }

  const horario = await fatos.contextoDeHorario(company_id) // sem fuso confiável, lança e pula a volta
  const participantes = await fatos.participantes(company_id)
  total.iniciados = await detectarEnvios(company_id, config, { agora: agora(), horario, participantes })
  const { mudou, vivos } = await avaliarProgramados(company_id, { io, agora: agora(), participantes, config })
  total.cancelados = mudou

  const vencidos = vivos
    .filter((a) => toMs(a.programado_para) <= agora().getTime() && !(toMs(a.tentar_apos) > agora().getTime()))
    .sort((a, b) => toMs(a.programado_para) - toMs(b.programado_para) || a.id - b.id)
  const porCanal = new Map()
  for (const a of vencidos) {
    if (!porCanal.has(a.canal_chave)) porCanal.set(a.canal_chave, [])
    porCanal.get(a.canal_chave).push(a)
  }
  let seguiu = 0
  for (const [canal, fila] of porCanal) {
    // Sem vaga no número, nem pergunta ao WhatsApp: os reais esperam, os de observação seguem.
    const real = (a) => a.modo === 'real' && gate.modoEfetivo(company_id, config) === 'real'
    const vaga = fila.some(real) ? await consultarVaga(company_id, canal, horario, agora()) : 'ok'
    if (vaga === 'limite') await esperarAmanha(company_id, fila.filter(real))
    for (const a of (vaga === 'ok' ? fila : fila.filter((x) => !real(x))).slice(0, MAX_POR_CANAL)) {
      const r = await processarVencido(a, { horario, participantes, io, agora })
      if (r.resultado === 'enviado') total.enviados += 1
      else if (r.resultado === 'simulado') total.simulados += 1
      else if (['falhou', 'incerto'].includes(r.resultado)) total.falhas += 1
      else if (r.resultado === 'cancelado') total.cancelados += 1
      if (!['perdido', 'segurado'].includes(r.resultado)) seguiu += 1
      // Saiu (ou pode ter saído) um: este número descansa até a próxima volta.
      if (['enviado', 'incerto', 'falhou'].includes(r.resultado) || ['intervalo', 'limite_diario'].includes(r.motivo)) break
    }
  }
  total.respostas = await registrarRespostas(company_id, { io, agora: agora() })
  if (seguiu || Object.values(total).some((n) => n > 0)) emitirMudou(io, company_id)
  return total
}

async function rodarCiclo(io = null, agora = () => new Date()) {
  if (!gate.moduloLigado()) return { desligado: true }
  if (rodando) return { pulado: true }
  rodando = true
  try {
    let empresas
    try {
      empresas = await listarEmpresas()
    } catch (e) {
      if (!gate.tabelaAusente(e)) throw e
      if (!avisouAusente) {
        avisouAusente = true
        console.warn('[followup] tabelas ausentes — aplique a migration 20261202120000_followup_inteligente.sql')
      }
      return { indisponivel: true }
    }
    const resumo = { empresas: empresas.length }
    for (const row of empresas) {
      try {
        const r = await processarEmpresa(row, { io, agora })
        for (const [k, v] of Object.entries(r)) resumo[k] = (resumo[k] || 0) + v
      } catch (e) {
        console.warn('[followup] empresa', row.company_id, e?.message || e)
      }
    }
    return resumo
  } catch (e) {
    console.warn('[followup] ciclo:', e?.message || e)
    return { erro: true }
  } finally {
    rodando = false
  }
}

function intervaloMs() {
  const raw = Number(process.env.FOLLOWUP_INTERVAL_SECONDS)
  const s = Number.isFinite(raw) && raw > 0 ? raw : 30
  return Math.max(15, Math.min(300, Math.round(s))) * 1000
}

function startFollowupScheduler(io = null) {
  if (iniciado) return
  iniciado = true
  timer = setInterval(() => rodarCiclo(io).catch(() => {}), intervaloMs())
  if (typeof timer.unref === 'function') timer.unref()
  console.log('[followup] agendador iniciado', { intervaloSegundos: intervaloMs() / 1000, ligado: gate.moduloLigado() })
}

module.exports = { startFollowupScheduler, rodarCiclo, processarEmpresa }
