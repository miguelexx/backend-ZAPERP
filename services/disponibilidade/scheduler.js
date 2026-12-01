'use strict'

/**
 * Smart Status — agendador (no processo da API, mesmo padrão dos demais *Scheduler.js).
 *
 * Não guarda nada em memória: cada volta olha o relógio e o banco e reconcilia. Queda do
 * servidor no meio do almoço → ao voltar, inicia se ainda está dentro da janela, encerra se já
 * passou do retorno, e ignora períodos que terminaram. Duas execuções ao mesmo tempo são
 * inofensivas (travas no banco — ver a migration).
 */

const supabase = require('../../config/supabase')
const { fusoDaEmpresa } = require('./fuso')
const { EVENTOS } = require('./constantes')
const { moduloLigado, tabelaAusente, normalizarConfig, CONFIG_COLS } = require('./gate')
const { toMs, janelaAtual, proximaJanela } = require('./regras')
const { carregarAtendentes } = require('./configService')
const { listarSessoesAtivas, encerrarAusencia, notificarMudanca } = require('./sessaoService')
const { listarUsuarios, ehAdmin, dividemSetor } = require('./acesso')
const { auditar, emitirUsuario } = require('./suporte')

const MIN_MS = 60 * 1000
const AVISO_RETORNO_MS = 5 * MIN_MS

let iniciado = false
let timer = null
let rodando = false
let avisouAusente = false

async function listarEmpresasAtivas() {
  const { data, error } = await supabase.from('disponibilidade_config').select(CONFIG_COLS).eq('ativo', true).limit(1000)
  if (error) throw error
  return (data || []).map((row) => ({ company_id: Number(row.company_id), ...normalizarConfig(row) }))
}

/** a) retornos vencidos e aviso de retorno próximo */
async function tratarRetornos(company_id, sessoes, usuarios, { io, agora }) {
  const ativos = new Set(usuarios.map((u) => u.id))
  const abertas = []
  for (const s of sessoes) {
    if (s.usuario_id == null || !ativos.has(Number(s.usuario_id))) {
      // Usuário desativado/removido: ninguém conseguiria encerrar esta ausência pela tela.
      if (await encerrarAusencia({ company_id, usuario_id: s.usuario_id, motivo: 'usuario_desativado', sessao: s, io, silencioso: true, agora })) continue
    }
    const retorno = toMs(s.retorno_previsto)
    if (Number.isFinite(retorno) && retorno <= agora.getTime() && s.retorno_automatico !== false) {
      const fechada = await encerrarAusencia({
        company_id,
        usuario_id: s.usuario_id,
        motivo: 'retorno_automatico',
        sessao: s,
        io,
        agora,
      })
      if (fechada) continue
    }
    abertas.push(s)
    const falta = retorno - agora.getTime()
    if (Number.isFinite(retorno) && falta > 0 && falta <= AVISO_RETORNO_MS && !s.aviso_retorno_em && toMs(s.inicio) < agora.getTime() - 2 * MIN_MS) {
      const { data } = await supabase
        .from('disponibilidade_sessoes')
        .update({ aviso_retorno_em: agora.toISOString() })
        .eq('company_id', company_id)
        .eq('id', s.id)
        .eq('status', 'ativa')
        .is('aviso_retorno_em', null)
        .select('id')
      if (data?.length) {
        emitirUsuario(io, s.usuario_id, EVENTOS.AVISO, {
          company_id,
          tipo: 'retorno_proximo',
          minutos: Math.max(1, Math.ceil(falta / MIN_MS)),
          retorno_previsto: new Date(retorno).toISOString(),
        })
      }
    }
  }
  return abertas
}

/** Uma vez por período: quem não consegue gravar `lembrete_em` não avisa. */
async function reivindicarLembrete(company_id, usuario_id, chave, agora) {
  const { data, error } = await supabase
    .from('disponibilidade_periodos')
    .update({ lembrete_em: agora.toISOString() })
    .eq('company_id', company_id)
    .eq('usuario_id', usuario_id)
    .eq('chave', chave)
    .is('lembrete_em', null)
    .is('consumido_em', null)
    .select('chave')
  if (error) throw error
  if (data?.length) return true
  const { error: e2 } = await supabase
    .from('disponibilidade_periodos')
    .insert({ company_id, usuario_id, chave, lembrete_em: agora.toISOString() })
  if (!e2) return true
  if (String(e2.code) === '23505') return false
  throw e2
}

/** b) início automático e lembretes */
async function tratarAgenda(company_id, config, sessoesAbertas, usuarios, { io, agora, timezone }) {
  const { data, error } = await supabase
    .from('disponibilidade_usuario')
    .select('usuario_id')
    .eq('company_id', company_id)
    .eq('automacao_ativa', true)
    .or('modo.eq.automatico,lembrete_ativo.eq.true')
    .limit(1000)
  if (error) throw error
  const porId = new Map(usuarios.map((u) => [u.id, u]))
  const ids = (data || []).map((r) => Number(r.usuario_id)).filter((id) => porId.has(id))
  if (!ids.length) return 0
  const atendentes = await carregarAtendentes(company_id, ids)
  const ausentes = new Set(sessoesAbertas.map((s) => Number(s.usuario_id)))
  let iniciadas = 0

  // Períodos já tratados: evita chamar a função do banco a cada volta durante todo o almoço.
  // É só economia — a trava de verdade é a função.
  const emJanela = new Map()
  for (const id of ids) {
    const j = janelaAtual(atendentes.get(id).horarios, agora, timezone)
    if (j) emJanela.set(id, j)
  }
  const tratados = new Set()
  if (emJanela.size) {
    const { data: feitos, error: e1 } = await supabase
      .from('disponibilidade_periodos')
      .select('usuario_id, chave')
      .eq('company_id', company_id)
      .in('chave', [...new Set([...emJanela.values()].map((j) => j.chave))])
      .not('consumido_em', 'is', null)
      .limit(1000)
    if (e1) throw e1
    for (const f of feitos || []) tratados.add(`${Number(f.usuario_id)}|${f.chave}`)
  }

  for (const id of ids) {
    const { config: pref, horarios } = atendentes.get(id)
    try {
      const janela = emJanela.get(id) || null
      if (janela && tratados.has(`${id}|${janela.chave}`)) continue
      if (janela && pref.modo === 'automatico' && config.permite_automatico) {
        const u = porId.get(id)
        const dep = u.departamentos[0] || null
        const { data: sessaoId, error: errRpc } = await supabase.rpc('disponibilidade_abrir_automatica', {
          p_company_id: company_id,
          p_usuario_id: id,
          p_chave: janela.chave,
          p_inicio: agora.toISOString(),
          p_retorno: janela.fim.toISOString(),
          p_retorno_automatico: pref.retorno_automatico !== false,
          p_usuario_nome: u.nome,
          p_departamento_id: dep?.id ?? null,
          p_departamento_nome: dep?.nome ?? null,
        })
        if (errRpc) throw errRpc
        if (sessaoId) {
          iniciadas += 1
          ausentes.add(id)
          await auditar({
            company_id,
            usuario_id: id,
            sessao_id: sessaoId,
            acao: 'ausencia_iniciada',
            detalhes: { tipo: 'almoco', origem: 'automatica', retorno_previsto: janela.fim.toISOString() },
          })
          notificarMudanca(io, company_id, id, 'iniciada', { automatica: true })
          emitirUsuario(io, id, EVENTOS.AVISO, {
            company_id,
            tipo: 'almoco_iniciado',
            retorno_previsto: janela.fim.toISOString(),
          })
        }
        continue
      }
      if (pref.lembrete_ativo && !ausentes.has(id)) {
        const prox = proximaJanela(horarios, agora, timezone)
        const falta = prox ? prox.inicio.getTime() - agora.getTime() : Infinity
        if (falta > 0 && falta <= pref.lembrete_antecedencia_min * MIN_MS) {
          if (await reivindicarLembrete(company_id, id, prox.chave, agora)) {
            emitirUsuario(io, id, EVENTOS.AVISO, {
              company_id,
              tipo: 'almoco_proximo',
              minutos: Math.max(1, Math.ceil(falta / MIN_MS)),
              inicio: prox.inicio.toISOString(),
              automatico: pref.modo === 'automatico' && config.permite_automatico,
            })
          }
        }
      }
    } catch (e) {
      // Um atendente com problema não trava os outros.
      console.warn('[disponibilidade] agenda:', { company_id, usuario_id: id, erro: e?.message || String(e) })
    }
  }
  return iniciadas
}

/** c) setor sem ninguém disponível — avisa os gestores do setor, com intervalo mínimo */
async function tratarCobertura(company_id, config, usuarios, { io, agora }) {
  if (!config.alerta_cobertura) return 0
  const ausentes = new Set((await listarSessoesAtivas(company_id)).map((s) => Number(s.usuario_id)))
  const setores = new Map()
  for (const u of usuarios) {
    for (const d of u.departamentos) {
      if (!setores.has(d.id)) setores.set(d.id, { ...d, total: 0, disponiveis: 0 })
      const s = setores.get(d.id)
      s.total += 1
      if (!ausentes.has(u.id)) s.disponiveis += 1
    }
  }
  const descobertos = [...setores.values()].filter((s) => s.total > 0 && s.disponiveis === 0)

  const { data: linhas, error } = await supabase
    .from('disponibilidade_cobertura')
    .select('departamento_id, descoberto, ultimo_alerta_em')
    .eq('company_id', company_id)
    .limit(1000)
  if (error) throw error
  const estado = new Map((linhas || []).map((l) => [Number(l.departamento_id), l]))

  const cobertosDeNovo = (linhas || [])
    .filter((l) => l.descoberto && !descobertos.some((d) => d.id === Number(l.departamento_id)))
    .map((l) => Number(l.departamento_id))
  if (cobertosDeNovo.length) {
    await supabase.from('disponibilidade_cobertura').update({ descoberto: false }).eq('company_id', company_id).in('departamento_id', cobertosDeNovo)
  }

  const limite = agora.getTime() - config.alerta_cobertura_intervalo_min * MIN_MS
  let alertas = 0
  for (const setor of descobertos) {
    const ant = estado.get(setor.id)
    // O intervalo vale SEMPRE (mesmo que o setor tenha ficado coberto por um instante).
    if (ant?.ultimo_alerta_em && toMs(ant.ultimo_alerta_em) > limite) {
      if (!ant.descoberto) {
        await supabase.from('disponibilidade_cobertura').update({ descoberto: true }).eq('company_id', company_id).eq('departamento_id', setor.id)
      }
      continue
    }
    const { error: e2 } = await supabase
      .from('disponibilidade_cobertura')
      .upsert(
        { company_id, departamento_id: setor.id, descoberto: true, ultimo_alerta_em: agora.toISOString() },
        { onConflict: 'company_id,departamento_id' }
      )
    if (e2) throw e2
    alertas += 1
    await auditar({ company_id, acao: 'setor_sem_cobertura', detalhes: { departamento_id: setor.id, departamento: setor.nome, atendentes: setor.total } })
    for (const g of usuarios) {
      const gestor = ehAdmin(g.perfil) || (g.perfil === 'supervisor' && dividemSetor(g, { departamentos: [setor] }))
      if (gestor) {
        emitirUsuario(io, g.id, EVENTOS.AVISO, { company_id, tipo: 'sem_cobertura', departamento: setor.nome, atendentes: setor.total })
      }
    }
  }
  return alertas
}

async function processarEmpresa(config, { io = null, agora = new Date() } = {}) {
  const { company_id } = config
  const { timezone } = await fusoDaEmpresa(company_id)
  const usuarios = await listarUsuarios(company_id)
  const sessoes = await listarSessoesAtivas(company_id)
  const abertas = await tratarRetornos(company_id, sessoes, usuarios, { io, agora })
  const iniciadas = await tratarAgenda(company_id, config, abertas, usuarios, { io, agora, timezone })
  const alertas = await tratarCobertura(company_id, config, usuarios, { io, agora })
  return { encerradas: sessoes.length - abertas.length, iniciadas, alertas }
}

async function rodarCiclo(io = null, agora = new Date()) {
  if (!moduloLigado()) return { desligado: true }
  if (rodando) return { pulado: true }
  rodando = true
  try {
    let empresas
    try {
      empresas = await listarEmpresasAtivas()
    } catch (e) {
      if (!tabelaAusente(e)) throw e
      if (!avisouAusente) {
        avisouAusente = true
        console.warn('[disponibilidade] tabelas ausentes — aplique a migration 20261201120000_smart_status_disponibilidade.sql')
      }
      return { indisponivel: true }
    }
    const total = { empresas: empresas.length, encerradas: 0, iniciadas: 0, alertas: 0 }
    for (const config of empresas) {
      try {
        const r = await processarEmpresa(config, { io, agora })
        total.encerradas += r.encerradas
        total.iniciadas += r.iniciadas
        total.alertas += r.alertas
      } catch (e) {
        console.warn('[disponibilidade] empresa', config.company_id, e?.message || e)
      }
    }
    return total
  } catch (e) {
    console.warn('[disponibilidade] ciclo:', e?.message || e)
    return { erro: true }
  } finally {
    rodando = false
  }
}

function intervaloMs() {
  const raw = Number(process.env.SMART_STATUS_INTERVAL_SECONDS)
  const s = Number.isFinite(raw) && raw > 0 ? raw : 30
  return Math.max(10, Math.min(300, Math.round(s))) * 1000
}

function startDisponibilidadeScheduler(io = null) {
  if (iniciado) return
  iniciado = true
  timer = setInterval(() => rodarCiclo(io).catch(() => {}), intervaloMs())
  if (typeof timer.unref === 'function') timer.unref()
  const primeiro = setTimeout(() => rodarCiclo(io).catch(() => {}), 15 * 1000)
  if (typeof primeiro.unref === 'function') primeiro.unref()
  console.log('[disponibilidade] agendador iniciado', { intervaloSegundos: intervaloMs() / 1000, ligado: moduloLigado() })
}

module.exports = { startDisponibilidadeScheduler, rodarCiclo, processarEmpresa }
