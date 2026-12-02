'use strict'

/**
 * Banco de teste do Follow-up Inteligente, com DOIS motores e a mesma suíte:
 *
 *  - padrão: em memória (hermético), imitando defaults, índices únicos e as funções SQL;
 *  - `FOLLOWUP_TEST_PG=postgres://…`: Postgres REAL e DESCARTÁVEL com as migrations aplicadas
 *    (travas, índices parciais e concorrência de verdade). O schema `public` é RECRIADO — por isso
 *    a URL precisa ser de 127.0.0.1/localhost e o banco precisa ter "followup_test" no nome.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const PG_URL = process.env.FOLLOWUP_TEST_PG || ''
const MIGRATIONS = ['20261020120000_wm_orcamentos.sql', '20261202120000_followup_inteligente.sql'].map((f) =>
  path.join(__dirname, '../../supabase/migrations', f)
)
const TABELAS = [
  'followup_eventos', 'followup_acompanhamentos', 'followup_usuario', 'followup_config', 'wm_orcamento_operacoes', 'wm_orcamento_integracoes',
  'atendimentos', 'usuario_departamentos', 'contato_opt_out', 'disparo_exclusoes', 'mensagens', 'conversas', 'clientes', 'usuario_permissoes', 'ia_config', 'usuarios', 'empresas',
]

/** "col.ilike.*x*,col2.not.is.null" → filtros no formato interno. */
const partesOr = (e) => e.split(',').map((p) => { const [c, op, ...v] = p.split('.'); return op === 'not' ? ['not_is', c, null] : [op, c, v.join('.')] })

function builder(exec, table) {
  const st = { table, op: 'select', filters: [], order: [], limit: null, range: null, mode: 'many', returning: false, payload: null, onConflict: null, head: false, or: null }
  const add = (op) => (c, v) => { st.filters.push([op, c, v]); return b }
  const b = {
    select(cols, o = {}) { if (st.op === 'select') st.head = !!o.head; else st.returning = true; return b },
    insert(p) { st.op = 'insert'; st.payload = p; return b },
    update(p) { st.op = 'update'; st.payload = p; return b },
    upsert(p, o) { st.op = 'upsert'; st.payload = p; st.onConflict = o?.onConflict; return b },
    eq: add('eq'), neq: add('neq'), gt: add('gt'), gte: add('gte'), lt: add('lt'), lte: add('lte'), in: add('in'), is: add('is'),
    not(c, op, v) { st.filters.push([`not_${op}`, c, v]); return b },
    or(e) { st.or = e; return b },
    order(c, o) { st.order.push([c, o?.ascending !== false]); return b },
    limit(n) { st.limit = n; return b },
    range(a, z) { st.range = [a, z]; return b },
    maybeSingle() { st.mode = 'maybe'; return b },
    single() { st.mode = 'single'; return b },
    then(res, rej) {
      return Promise.resolve().then(() => exec(st)).then(({ rows, error, count }) => {
        if (error) return { data: null, error, count: null }
        if (st.head) return { data: null, error: null, count }
        if (st.op !== 'select' && !st.returning) return { data: null, error: null }
        if (st.mode === 'many') return { data: rows, error: null, count }
        if (rows.length > 1 || (st.mode === 'single' && rows.length === 0)) return { data: null, error: { code: 'PGRST116', message: 'rows' } }
        return { data: rows[0] || null, error: null }
      }).then(res, rej)
    },
  }
  return b
}

// ---------------------------------------------------------------------------
// Memória
// ---------------------------------------------------------------------------

function criarMemoria() {
  const db = {}
  let seq = 1000
  const agora = () => new Date().toISOString()
  const ms = (v) => { if (v == null) return NaN; const s = String(v); return new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`).getTime() }
  const ehData = (v) => /^\d{4}-\d\d-\d\d[T ]/.test(String(v))
  const DEFAULTS = {
    followup_config: () => ({ ativo: false, ativado_em: null, modo: 'observacao', espera_min: 240, carencia_vendedor_min: 10, mensagem: null, somente_horario_comercial: true, limite_diario: 50, intervalo_envio_seg: 60 }),
    followup_usuario: () => ({ ativo: false }),
    followup_acompanhamentos: () => ({ vinculo: 'automatico', estado: 'programado', motivo: null, espera_motivo: null, tentar_apos: null, lease_token: null, lease_ate: null, reservado_em: null, requisicao_em: null, followup_enviado_em: null, mensagem_followup_id: null, texto: null, resposta_em: null, resposta_mensagem_id: null, resposta_notificada_em: null, resposta_vista_em: null, encerrado_em: null, encerrado_por: null, reprogramado_por: null, criado_em: agora() }),
    followup_eventos: () => ({ detalhes: {}, criado_em: agora(), acompanhamento_id: null, autor_id: null }),
    wm_orcamento_operacoes: () => ({ id: crypto.randomUUID(), estado: 'PREPARADO', criado_em: agora() }),
    mensagens: () => ({ criado_em: agora().replace('Z', ''), autor_usuario_id: null, whatsapp_id: null, status: null, status_mensagem: null, nome_arquivo: null, apagada_para_todos: false, tipo: 'texto' }),
    conversas: () => ({ atendente_id: null, departamento_id: null, cliente_id: null, tipo: 'cliente', whatsapp_instance_id: null, chat_lid: null, nome_contato_cache: null }),
    usuarios: () => ({ ativo: true }),
  }
  const ATIVO = (r) => ['programado', 'enviando'].includes(r.estado)
  const UNICOS = {
    followup_config: [[['company_id'], () => true]],
    followup_usuario: [[['company_id', 'usuario_id'], () => true]],
    followup_acompanhamentos: [[['operacao_id'], (r) => r.operacao_id != null], [['company_id', 'canal_chave', 'contato_chave'], ATIVO]],
    mensagens: [[['conversa_id', 'whatsapp_id'], (r) => r.whatsapp_id != null]],
  }
  const conflito = (t, row, ignorar) =>
    (UNICOS[t] || []).some(([cols, vale]) => vale(row) && (db[t] || []).some((r) => r !== ignorar && vale(r) && cols.every((k) => String(r[k]) === String(row[k]))))
  const cmp = (a, b) => (ehData(a) || ehData(b) ? ms(a) - ms(b) : Number(a) - Number(b))
  const igual = (x, v) => (ehData(x) && ehData(v) ? ms(x) === ms(v) : String(x) === String(v))
  const passa = (row, [op, c, v]) => {
    const x = row[c] === undefined ? null : row[c]
    switch (op) {
      case 'eq': return x != null && igual(x, v)
      case 'neq': return x != null && !igual(x, v)
      case 'in': return x != null && v.map(String).includes(String(x))
      case 'is': return x === v
      case 'not_is': return x !== v
      case 'gt': return x != null && cmp(x, v) > 0
      case 'gte': return x != null && cmp(x, v) >= 0
      case 'lt': return x != null && cmp(x, v) < 0
      case 'lte': return x != null && cmp(x, v) <= 0
      case 'ilike': return x != null && String(x).toLowerCase().includes(String(v).replace(/\*/g, '').toLowerCase())
      default: throw new Error(`filtro não suportado: ${op}`)
    }
  }
  const casa = (row, st) => st.filters.every((f) => passa(row, f)) && (!st.or || partesOr(st.or).some((f) => passa(row, f)))
  const clone = (r) => JSON.parse(JSON.stringify(r))
  const estado = { tabelasAusentes: false, falhar: null }
  const ausente = (t) => estado.tabelasAusentes && t.startsWith('followup_')
  const DUP = { rows: [], error: { code: '23505', message: 'duplicate key value violates unique constraint' } }

  function exec(st) {
    if (ausente(st.table)) return { rows: [], error: { code: 'PGRST205', message: `Could not find the table 'public.${st.table}' in the schema cache` } }
    if (estado.falhar?.(st)) return { rows: [], error: { code: '57014', message: 'falha simulada de leitura' } }
    const rows = (db[st.table] ||= [])
    const nova = (p) => ({ id: seq++, ...(DEFAULTS[st.table]?.() || {}), ...p })
    if (st.op === 'insert') {
      const lista = (Array.isArray(st.payload) ? st.payload : [st.payload]).map(nova)
      if (lista.some((r) => conflito(st.table, r))) return DUP
      rows.push(...lista)
      return { rows: clone(lista) }
    }
    if (st.op === 'upsert') {
      const cols = st.onConflict.split(',')
      const out = (Array.isArray(st.payload) ? st.payload : [st.payload]).map((p) => {
        let r = rows.find((x) => cols.every((k) => String(x[k]) === String(p[k])))
        if (r) Object.assign(r, p)
        else rows.push((r = nova(p)))
        return r
      })
      return { rows: clone(out) }
    }
    let alvo = rows.filter((r) => casa(r, st))
    if (st.op === 'update') {
      for (const r of alvo) if (conflito(st.table, { ...r, ...st.payload }, r)) return DUP
      alvo.forEach((r) => Object.assign(r, st.payload))
      return { rows: clone(alvo) }
    }
    const count = alvo.length
    for (const [c, asc] of [...st.order].reverse()) {
      alvo = [...alvo].sort((a, z) => {
        const x = a[c], y = z[c]
        const d = typeof x === 'string' && !ehData(x) ? String(x).localeCompare(String(y)) : cmp(x, y)
        return (d || 0) * (asc ? 1 : -1)
      })
    }
    if (st.range) alvo = alvo.slice(st.range[0], st.range[1] + 1)
    if (st.limit != null) alvo = alvo.slice(0, st.limit)
    return { rows: clone(alvo), count }
  }

  const evento = (company_id, acompanhamento_id, tipo, detalhes = {}, autor_id = null) =>
    (db.followup_eventos ||= []).push({ id: seq++, company_id, acompanhamento_id, autor_id, tipo, detalhes, criado_em: agora() })
  const A = () => (db.followup_acompanhamentos ||= [])
  const cfgDe = (c) => (db.followup_config || []).find((x) => x.company_id === c)
  const RPC = {
    followup_definir_ativo({ p_company_id: c, p_ativo, p_autor }) {
      let cfg = cfgDe(c)
      if (!cfg) (db.followup_config ||= []).push((cfg = { company_id: c, ...DEFAULTS.followup_config() }))
      const antes = cfg.ativo
      cfg.ativo = p_ativo
      if (p_ativo && !antes) cfg.ativado_em = agora()
      let n = 0
      if (!p_ativo) for (const a of A().filter((x) => x.company_id === c && x.estado === 'programado')) { n += 1; Object.assign(a, { estado: 'cancelado_sistema', motivo: 'desativado', encerrado_em: agora() }) }
      if (antes !== p_ativo) evento(c, null, p_ativo ? 'ativado' : 'desativado', { cancelados: n }, p_autor)
      return n
    },
    followup_iniciar({ p_company_id: c, p }) {
      const cfg = cfgDe(c)
      if (!cfg?.ativo || !cfg.ativado_em) return { acao: 'desligado' }
      const op = (db.wm_orcamento_operacoes || []).find((o) => o.id === p.operacao_id && o.company_id === c && o.estado === 'CRIADO')
      if (!op || ms(op.criado_em) < ms(cfg.ativado_em) || ms(p.enviado_em) < ms(cfg.ativado_em)) return { acao: 'antigo' }
      if (!(db.followup_usuario || []).some((u) => u.company_id === c && u.usuario_id === p.usuario_id && u.ativo)) return { acao: 'atendente_inativo' }
      const ja = A().find((a) => a.operacao_id === p.operacao_id)
      if (ja) return { acao: 'existe', id: ja.id }
      const canal = p.whatsapp_instance_id ?? 0
      let { estado: est = 'programado', motivo = null } = p
      const doContato = A().filter((a) => a.company_id === c && a.canal_chave === canal && a.contato_chave === p.contato_chave)
      if (est === 'programado') {
        const at = doContato.find(ATIVO)
        if (at?.estado === 'enviando') return { acao: 'ocupado', id: at.id }
        const maisNovo = doContato.some((a) => ms(a.enviado_em) > ms(p.enviado_em) || (ms(a.enviado_em) === ms(p.enviado_em) && !['programado', 'substituido'].includes(a.estado)))
        if (maisNovo) { est = 'substituido'; motivo = 'novo_orcamento' } else if (at) { Object.assign(at, { estado: 'substituido', motivo: 'novo_orcamento', encerrado_em: agora() }); evento(c, at.id, 'substituido') }
      }
      const { autor_id, ...resto } = p
      const row = { id: seq++, ...DEFAULTS.followup_acompanhamentos(), expira_em: new Date(ms(p.programado_para) + 864e5).toISOString(), ...resto, company_id: c, canal_chave: canal, carencia_min: cfg.carencia_vendedor_min, estado: est, motivo, encerrado_em: est === 'programado' ? null : agora() }
      A().push(row)
      evento(c, row.id, est, {}, autor_id)
      return { acao: 'criado', id: row.id, estado: est }
    },
    followup_reservar({ p_company_id: c, p_id, p_token, p_lease_seg, p_dia_inicio }) {
      const cfg = cfgDe(c)
      if (!cfg?.ativo || cfg.modo !== 'real') return 'nao'
      const a = A().find((x) => x.id === p_id && x.company_id === c && x.estado === 'programado' && x.modo === 'real' && ms(x.programado_para) <= Date.now() && ms(x.expira_em) > Date.now() && ms(x.enviado_em) >= ms(cfg.ativado_em))
      if (!a) return 'nao'
      const saidas = A().filter((x) => x.company_id === c && x.canal_chave === a.canal_chave && ['enviando', 'enviado', 'incerto'].includes(x.estado))
      if (saidas.filter((x) => ms(x.reservado_em) >= ms(p_dia_inicio)).length >= cfg.limite_diario) return 'limite'
      if (saidas.some((x) => ms(x.reservado_em) > Date.now() - cfg.intervalo_envio_seg * 1000)) return 'intervalo'
      Object.assign(a, { estado: 'enviando', lease_token: p_token, lease_ate: new Date(Date.now() + p_lease_seg * 1000).toISOString(), reservado_em: agora(), requisicao_em: null, espera_motivo: null })
      return 'ok'
    },
    followup_vaga({ p_company_id: c, p_canal, p_dia_inicio }) {
      const cfg = cfgDe(c)
      if (!cfg) return 'ok'
      const saidas = A().filter((x) => x.company_id === c && x.canal_chave === p_canal && ['enviando', 'enviado', 'incerto'].includes(x.estado))
      if (saidas.filter((x) => ms(x.reservado_em) >= ms(p_dia_inicio)).length >= cfg.limite_diario) return 'limite'
      return saidas.some((x) => ms(x.reservado_em) > Date.now() - cfg.intervalo_envio_seg * 1000) ? 'intervalo' : 'ok'
    },
    followup_autorizar_requisicao({ p_company_id: c, p_id, p_token }) {
      const cfg = cfgDe(c)
      const a = A().find((x) => x.id === p_id && x.company_id === c && x.estado === 'enviando' && x.lease_token === p_token && ms(x.lease_ate) > Date.now())
      if (!a || !cfg?.ativo || cfg.modo !== 'real' || ms(a.enviado_em) < ms(cfg.ativado_em)) return false
      if (!(db.followup_usuario || []).some((u) => u.company_id === c && u.usuario_id === a.usuario_id && u.ativo)) return false
      const base = ms(a.enviado_em)
      const conv = (db.conversas || []).find((x) => x.id === a.conversa_id && x.company_id === c)
      const convs = new Set([a.conversa_id, ...(db.conversas || []).filter((x) => x.company_id === c && conv?.cliente_id != null && x.cliente_id === conv.cliente_id).map((x) => x.id)])
      if ((db.mensagens || []).some((m) => m.company_id === c && convs.has(m.conversa_id) && m.direcao === 'in' && m.id !== a.mensagem_orcamento_id && ms(m.criado_em) >= base - 5000 && (ms(m.criado_em) > base || m.id > (a.mensagem_orcamento_id || 0)))) return false
      a.requisicao_em ||= agora()
      return true
    },
    followup_recuperar({ p_company_id: c }) {
      const cfg = cfgDe(c)
      const out = cfg ? A().filter((x) => x.company_id === c && x.estado === 'enviando' && ms(x.lease_ate) < Date.now()) : []
      for (const a of out) {
        const saiu = a.requisicao_em != null
        const volta = !saiu && cfg.ativo && ms(a.enviado_em) >= ms(cfg.ativado_em)
        Object.assign(a, { estado: saiu ? 'incerto' : volta ? 'programado' : 'cancelado_sistema', motivo: saiu ? 'interrompido_no_envio' : volta ? a.motivo : 'desativado', followup_enviado_em: a.requisicao_em, encerrado_em: volta ? null : agora(), lease_token: null, lease_ate: null, reservado_em: saiu ? a.reservado_em : null })
      }
      return clone(out)
    },
    followup_indicadores({ p_company_id: c, p_usuario_id: u, p_desde }) {
      const b = A().filter((a) => a.company_id === c && (u == null || a.usuario_id === u))
      const p = b.filter((a) => p_desde == null || ms(a.enviado_em) >= ms(p_desde))
      const n = (l, ...e) => l.filter((a) => e.includes(a.estado)).length
      const aguardando = b.filter((a) => ['enviado', 'incerto'].includes(a.estado) && !a.resposta_em && ms(a.followup_enviado_em) >= Date.now() - 7 * 864e5).length
      return {
        em_acompanhamento: n(b, 'programado', 'enviando') + aguardando, programados: n(b, 'programado', 'enviando'), aguardando_resposta: aguardando,
        enviados: n(p, 'enviado'), simulados: n(p, 'simulado'), cancelados_resposta: n(p, 'respondido'), cancelados_manual: n(p, 'cancelado_manual'),
        cancelados_retomada: n(p, 'cancelado_retomada'), cancelados_sistema: n(p, 'cancelado_sistema'), substituidos: n(p, 'substituido'), expirados: n(p, 'expirado'),
        falhas: n(p, 'falhou'), incertos: n(p, 'incerto'),
        respondidos_apos: p.filter((a) => a.estado === 'enviado' && a.resposta_em && ms(a.resposta_em) <= ms(a.followup_enviado_em) + 7 * 864e5).length, total: b.length,
      }
    },
  }

  return {
    nome: 'memoria',
    estado,
    client: {
      from: (t) => builder(exec, t),
      rpc: async (nome, p) => {
        if (ausente('followup_x')) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
        await null
        const r = RPC[nome](JSON.parse(JSON.stringify(p)))
        return { data: r == null ? null : clone(r), error: null }
      },
    },
    async preparar() {},
    async limpar() { for (const k of Object.keys(db)) db[k] = []; Object.assign(estado, { tabelasAusentes: false, falhar: null }) },
    async inserir(t, row) { const r = exec({ table: t, op: 'insert', payload: row, filters: [] }); if (r.error) throw new Error(r.error.message); return r.rows[0] },
    async ler(t, f = {}) { return clone((db[t] || []).filter((r) => Object.entries(f).every(([k, v]) => String(r[k]) === String(v)))) },
    async atualizar(t, f, patch) { for (const r of (db[t] || []).filter((x) => Object.entries(f).every(([k, v]) => String(x[k]) === String(v)))) Object.assign(r, patch) },
    async fechar() {},
  }
}

// ---------------------------------------------------------------------------
// Postgres real
// ---------------------------------------------------------------------------

function criarPg(url) {
  if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url) || !/followup_test/.test(url)) throw new Error('FOLLOWUP_TEST_PG precisa ser 127.0.0.1 e um banco followup_test')
  const { Pool, types } = require('pg')
  types.setTypeParser(1184, (v) => new Date(v).toISOString())
  types.setTypeParser(1114, (v) => v.replace(' ', 'T')) // timestamp sem fuso, como o PostgREST
  types.setTypeParser(20, Number)
  types.setTypeParser(1700, Number)
  const pool = new Pool({ connectionString: url, max: 12, options: '-c TimeZone=UTC' })
  const estado = { tabelasAusentes: false, falhar: null }
  const id = (c) => `"${c.replace(/[^a-z0-9_]/gi, '')}"`
  const val = (v) => (v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v)
  const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }

  function where(st, params) {
    const p = (x) => { params.push(x); return `$${params.length}` }
    const um = ([op, c, v]) => {
      if (OPS[op]) return `${id(c)} ${OPS[op]} ${p(v)}`
      if (op === 'in') return v.length ? `${id(c)} IN (${v.map(p).join(',')})` : 'false'
      if (op === 'is') return `${id(c)} IS ${v === null ? 'NULL' : String(v)}`
      if (op === 'not_is') return `${id(c)} IS NOT NULL`
      if (op === 'ilike') return `${id(c)} ILIKE ${p(String(v).replace(/\*/g, '%'))}`
      throw new Error(op)
    }
    const conds = st.filters.map(um)
    if (st.or) conds.push(`(${partesOr(st.or).map(um).join(' OR ')})`)
    return conds.length ? ` WHERE ${conds.join(' AND ')}` : ''
  }

  async function exec(st) {
    if (estado.tabelasAusentes && st.table.startsWith('followup_')) return { rows: [], error: { code: '42P01', message: 'relation does not exist' } }
    if (estado.falhar?.(st)) return { rows: [], error: { code: '57014', message: 'falha simulada de leitura' } }
    const params = []
    const t = `public.${id(st.table)}`
    let sql
    if (st.op === 'insert' || st.op === 'upsert') {
      const lista = Array.isArray(st.payload) ? st.payload : [st.payload]
      const cols = [...new Set(lista.flatMap((r) => Object.keys(r)))]
      const vals = lista.map((r) => `(${cols.map((c) => { if (r[c] === undefined) return 'DEFAULT'; params.push(val(r[c])); return `$${params.length}` }).join(',')})`)
      sql = `INSERT INTO ${t} (${cols.map(id).join(',')}) VALUES ${vals.join(',')}`
      if (st.op === 'upsert') {
        const chave = st.onConflict.split(',')
        sql += ` ON CONFLICT (${chave.map(id).join(',')}) DO UPDATE SET ${cols.filter((c) => !chave.includes(c)).map((c) => `${id(c)}=EXCLUDED.${id(c)}`).join(',')}`
      }
      sql += ' RETURNING *'
    } else if (st.op === 'update') {
      const sets = Object.entries(st.payload).map(([k, v]) => { params.push(val(v)); return `${id(k)}=$${params.length}` })
      sql = `UPDATE ${t} SET ${sets.join(',')}${where(st, params)} RETURNING *`
    } else {
      sql = `SELECT *, count(*) OVER() AS __n FROM ${t}${where(st, params)}`
      if (st.order.length) sql += ` ORDER BY ${st.order.map(([c, a]) => `${id(c)} ${a ? 'ASC' : 'DESC'}`).join(',')}`
      if (st.range) sql += ` LIMIT ${st.range[1] - st.range[0] + 1} OFFSET ${st.range[0]}`
      else if (st.limit != null) sql += ` LIMIT ${Number(st.limit)}`
    }
    try {
      const { rows } = await pool.query(sql, params)
      return { rows: rows.map(({ __n, ...r }) => r), count: rows[0]?.__n != null ? Number(rows[0].__n) : 0 }
    } catch (e) {
      return { rows: [], error: { code: e.code, message: e.message } }
    }
  }

  return {
    nome: 'postgres',
    estado,
    pool,
    client: {
      from: (t) => builder(exec, t),
      rpc: async (nome, p) => {
        if (estado.tabelasAusentes) return { data: null, error: { code: '42883', message: 'function does not exist' } }
        const ks = Object.keys(p)
        try {
          const { rows } = await pool.query(`SELECT * FROM public.${id(nome)}(${ks.map((k, i) => `${id(k)} => $${i + 1}`).join(',')})`, ks.map((k) => val(p[k])))
          return { data: nome === 'followup_recuperar' ? rows : rows[0]?.[nome] ?? null, error: null }
        } catch (e) {
          return { data: null, error: { code: e.code, message: e.message } }
        }
      },
    },
    async preparar() {
      await pool.query(`
        DROP SCHEMA public CASCADE; CREATE SCHEMA public;
        DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
        DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
        DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
        CREATE TABLE empresas (id serial PRIMARY KEY, nome varchar NOT NULL);
        CREATE TABLE usuarios (id serial PRIMARY KEY, nome varchar NOT NULL, perfil varchar, ativo boolean DEFAULT true, company_id int);
        CREATE TABLE clientes (id serial PRIMARY KEY, company_id int, nome text, pushname text, telefone text);
        CREATE TABLE conversas (id serial PRIMARY KEY, company_id int, telefone varchar NOT NULL, chat_lid text, cliente_id int, atendente_id int, departamento_id int, status_atendimento text, tipo text DEFAULT 'cliente', nome_contato_cache text, whatsapp_instance_id int, ultima_atividade timestamptz, aguardando_cliente_desde timestamptz);
        CREATE TABLE mensagens (id serial PRIMARY KEY, conversa_id int NOT NULL REFERENCES conversas(id), company_id int, texto text, criado_em timestamp DEFAULT (now() AT TIME ZONE 'UTC'), status varchar, status_mensagem text, whatsapp_id varchar, provider_queue_id text, whatsapp_instance_id int, direcao text NOT NULL DEFAULT 'in', tipo text DEFAULT 'texto', nome_arquivo text, autor_usuario_id bigint, apagada_para_todos boolean NOT NULL DEFAULT false);
        CREATE UNIQUE INDEX ux_msg ON mensagens (conversa_id, whatsapp_id) WHERE whatsapp_id IS NOT NULL;
        CREATE TABLE atendimentos (id serial PRIMARY KEY, company_id int, conversa_id int, acao text, de_usuario_id int, criado_em timestamptz DEFAULT now());
        CREATE TABLE usuario_departamentos (id serial PRIMARY KEY, company_id int, usuario_id int, departamento_id int);
        CREATE TABLE contato_opt_out (id serial PRIMARY KEY, company_id int, cliente_id int, telefone text);
        CREATE TABLE disparo_exclusoes (id serial PRIMARY KEY, company_id int, telefone_normalizado text, ativo boolean DEFAULT true);
        CREATE TABLE usuario_permissoes (id serial PRIMARY KEY, usuario_id int, company_id int, permissao_codigo text, concedido boolean);
        CREATE TABLE ia_config (id serial PRIMARY KEY, company_id int UNIQUE, config jsonb);
      `)
      for (const f of MIGRATIONS) {
        const sql = fs.readFileSync(f, 'utf8')
        await pool.query(sql)
        await pool.query(sql) // idempotente: rodar duas vezes não pode falhar
      }
    },
    async limpar() {
      Object.assign(estado, { tabelasAusentes: false, falhar: null })
      await pool.query(`TRUNCATE ${TABELAS.map((t) => `public.${t}`).join(',')} RESTART IDENTITY CASCADE`)
    },
    async inserir(t, row) { const r = await exec({ table: t, op: 'insert', payload: row, filters: [], order: [] }); if (r.error) throw new Error(`${t}: ${r.error.message}`); return r.rows[0] },
    async ler(t, f = {}) { const r = await exec({ table: t, op: 'select', order: [], filters: Object.entries(f).map(([k, v]) => ['eq', k, v]) }); if (r.error) throw new Error(r.error.message); return r.rows },
    async atualizar(t, f, patch) { const r = await exec({ table: t, op: 'update', payload: patch, order: [], filters: Object.entries(f).map(([k, v]) => ['eq', k, v]) }); if (r.error) throw new Error(r.error.message) },
    async fechar() { await pool.end() },
  }
}

module.exports = { criarBanco: () => (PG_URL ? criarPg(PG_URL) : criarMemoria()) }
