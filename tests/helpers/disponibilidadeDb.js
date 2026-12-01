'use strict'

/**
 * Banco de teste do Smart Status, com DOIS motores e a mesma suíte:
 *
 *  - padrão: em memória (hermético), imitando defaults, UNIQUE e as 3 funções SQL;
 *  - `SMART_STATUS_TEST_PG=postgres://…`: Postgres REAL e DESCARTÁVEL, com a migration
 *    20261201120000 aplicada de verdade (o schema `public` é recriado — nunca aponte para um
 *    banco que importe; a URL precisa ser de 127.0.0.1).
 *
 * Expõe só o subconjunto do supabase-js que o código usa.
 */

const fs = require('fs')
const path = require('path')

const PG_URL = process.env.SMART_STATUS_TEST_PG || ''
const MIGRATION = path.join(__dirname, '../../supabase/migrations/20261201120000_smart_status_disponibilidade.sql')

const TABELAS_BASE = ['empresas', 'usuarios', 'departamentos', 'usuario_departamentos', 'clientes', 'conversas', 'mensagens', 'usuario_permissoes', 'ia_config', 'historico_atendimentos']
const TABELAS = [
  'disponibilidade_config', 'disponibilidade_usuario', 'disponibilidade_horarios', 'disponibilidade_mensagens',
  'disponibilidade_sessoes', 'disponibilidade_periodos', 'disponibilidade_atendimentos', 'disponibilidade_respostas',
  'disponibilidade_cobertura', 'disponibilidade_auditoria',
]

function builder(exec, table) {
  const st = { table, op: 'select', cols: '*', filters: [], order: [], limit: null, range: null, mode: 'many', returning: false, payload: null, onConflict: null, count: false, head: false, or: null }
  const add = (op) => (c, v) => { st.filters.push([op, c, v]); return b }
  const b = {
    select(cols, o = {}) { if (st.op === 'select') { st.count = !!o.count; st.head = !!o.head } else st.returning = true; st.cols = cols || '*'; return b },
    insert(p) { st.op = 'insert'; st.payload = p; return b },
    update(p) { st.op = 'update'; st.payload = p; return b },
    upsert(p, o) { st.op = 'upsert'; st.payload = p; st.onConflict = o?.onConflict; return b },
    eq: add('eq'), neq: add('neq'), gt: add('gt'), gte: add('gte'), lt: add('lt'), lte: add('lte'), in: add('in'), is: add('is'),
    not(c, op, v) { st.filters.push([`not_${op}`, c, v]); return b },
    or(expr) { st.or = expr; return b },
    order(c, o) { st.order.push([c, o?.ascending !== false]); return b },
    limit(n) { st.limit = n; return b },
    range(a, z) { st.range = [a, z]; return b },
    maybeSingle() { st.mode = 'maybe'; return b },
    single() { st.mode = 'single'; return b },
    then(res, rej) { return Promise.resolve().then(() => exec(st)).then((r) => moldar(r, st)).then(res, rej) },
  }
  return b
}

function moldar({ rows, error, count }, st) {
  if (error) return { data: null, error, count: null }
  if (st.head) return { data: null, error: null, count }
  if (st.op !== 'select' && !st.returning) return { data: null, error: null }
  if (st.mode === 'many') return { data: rows, error: null, count }
  if (rows.length > 1) return { data: null, error: { code: 'PGRST116', message: 'multiple rows' } }
  if (st.mode === 'single' && rows.length === 0) return { data: null, error: { code: 'PGRST116', message: 'no rows' } }
  return { data: rows[0] || null, error: null }
}

// ---------------------------------------------------------------------------
// Motor em memória
// ---------------------------------------------------------------------------

function criarMemoria() {
  const db = {}
  let seq = 1000
  const agora = () => new Date().toISOString()
  const DEFAULTS = {
    disponibilidade_config: () => ({ ativo: false, permite_horarios_proprios: true, permite_mensagens_proprias: true, permite_manual: true, permite_automatico: true, permite_prorrogacao: true, permite_alterar_retorno: true, modo_filas: 'manter', notificar_retorno: true, alerta_cobertura: false, alerta_cobertura_intervalo_min: 60, sla_considerar_ausencias: false, mensagens: {} }),
    disponibilidade_usuario: () => ({ automacao_ativa: true, modo: 'manual', retorno_automatico: true, lembrete_ativo: false, lembrete_antecedencia_min: 5, permite_prorrogar: true, expor_motivo: false, personalizado_rotulo: null, personalizado_cor: null, bloqueado_gestor: false }),
    disponibilidade_horarios: () => ({ ativo: true }),
    disponibilidade_mensagens: () => ({ ativa: false, texto: null }),
    disponibilidade_sessoes: () => ({ status: 'ativa', inicio: agora(), retorno_automatico: true, retorno_ajustado: false, prorrogacoes: 0, minutos_prorrogados: 0, clientes_mensagens: 0, respostas_enviadas: 0, fim: null, retorno_previsto: null, aviso_retorno_em: null, retorno_visto_em: null, motivo_fim: null, chave_periodo: null, rotulo: null, cor: null }),
    disponibilidade_periodos: () => ({ lembrete_em: null, consumido_em: null, motivo: null, adiado_ate: null }),
    disponibilidade_atendimentos: () => ({ total_mensagens: 1, resolvida_em: null, resolvida_motivo: null }),
    disponibilidade_respostas: () => ({ estado: 'reservada', tentativas: 1, mensagem_id: null, erro: null, criado_em: agora() }),
    disponibilidade_cobertura: () => ({ descoberto: false, ultimo_alerta_em: null }),
    disponibilidade_auditoria: () => ({ detalhes: {}, criado_em: agora() }),
    mensagens: () => ({ criado_em: agora(), autor_usuario_id: null, whatsapp_id: null }),
    conversas: () => ({ atendente_id: null, departamento_id: null, cliente_id: null, tipo: 'cliente', aguardando_cliente_desde: null, whatsapp_instance_id: null, chat_lid: null, nome_contato_cache: null }),
    usuarios: () => ({ ativo: true, departamento_id: null }),
  }
  const UNICOS = {
    disponibilidade_config: [['company_id']],
    disponibilidade_usuario: [['company_id', 'usuario_id']],
    disponibilidade_horarios: [['company_id', 'usuario_id', 'dia_semana']],
    disponibilidade_mensagens: [['company_id', 'usuario_id', 'tipo']],
    disponibilidade_sessoes: [['company_id', 'usuario_id', { status: 'ativa' }]],
    disponibilidade_periodos: [['company_id', 'usuario_id', 'chave']],
    disponibilidade_atendimentos: [['sessao_id', 'conversa_id']],
    disponibilidade_respostas: [['sessao_id', 'conversa_id']],
    disponibilidade_cobertura: [['company_id', 'departamento_id']],
    mensagens: [['conversa_id', 'whatsapp_id', { whatsapp_id: '*' }]],
  }
  const ms = (v) => { const s = String(v); return new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`).getTime() }
  const cmp = (a, b) => {
    if (typeof a === 'number' || /^-?\d+$/.test(String(a))) return Number(a) - Number(b)
    return ms(a) - ms(b)
  }
  const passa = (row, [op, c, v]) => {
    const x = row[c]
    switch (op) {
      case 'eq': return x != null && String(x) === String(v)
      case 'neq': return x != null && String(x) !== String(v)
      case 'in': return x != null && v.map(String).includes(String(x))
      case 'is': return (x ?? null) === v
      case 'not_is': return (x ?? null) !== v
      case 'gt': return x != null && cmp(x, v) > 0
      case 'gte': return x != null && cmp(x, v) >= 0
      case 'lt': return x != null && cmp(x, v) < 0
      case 'lte': return x != null && cmp(x, v) <= 0
      default: throw new Error(`filtro não suportado: ${op}`)
    }
  }
  const casa = (row, st) =>
    st.filters.every((f) => passa(row, f)) &&
    (!st.or || st.or.split(',').some((p) => { const [c, op, v] = p.split('.'); return passa(row, [op, c, v === 'true' ? true : v]) }))
  const conflito = (table, row, ignorar) => {
    for (const chave of UNICOS[table] || []) {
      const cond = chave.find((k) => typeof k === 'object')
      const cols = chave.filter((k) => typeof k === 'string')
      const vale = (r) => !cond || Object.entries(cond).every(([k, v]) => (v === '*' ? r[k] != null : r[k] === v))
      if (!vale(row)) continue
      const outro = (db[table] || []).find((r) => r !== ignorar && vale(r) && cols.every((k) => String(r[k]) === String(row[k])))
      if (outro) return outro
    }
    return null
  }
  const dup = () => ({ rows: [], error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
  const clone = (r) => JSON.parse(JSON.stringify(r))
  const ausente = (t) => estado.tabelasAusentes && t.startsWith('disponibilidade_')
  const estado = { tabelasAusentes: false }

  function exec(st) {
    if (ausente(st.table)) return { rows: [], error: { code: 'PGRST205', message: `Could not find the table 'public.${st.table}' in the schema cache` } }
    const rows = (db[st.table] ||= [])
    const nova = (p) => ({ id: seq++, ...(DEFAULTS[st.table]?.() || {}), ...p })
    if (st.op === 'insert') {
      const lista = (Array.isArray(st.payload) ? st.payload : [st.payload]).map(nova)
      if (lista.some((r) => conflito(st.table, r))) return dup()
      rows.push(...lista)
      return { rows: clone(lista) }
    }
    if (st.op === 'upsert') {
      const cols = st.onConflict.split(',')
      const out = []
      for (const p of Array.isArray(st.payload) ? st.payload : [st.payload]) {
        let r = rows.find((x) => cols.every((k) => String(x[k]) === String(p[k])))
        if (r) Object.assign(r, p)
        else rows.push((r = nova(p)))
        out.push(r)
      }
      return { rows: clone(out) }
    }
    let alvo = rows.filter((r) => casa(r, st))
    if (st.op === 'update') {
      for (const r of alvo) if (conflito(st.table, { ...r, ...st.payload }, r)) return dup()
      alvo.forEach((r) => Object.assign(r, st.payload))
      return { rows: clone(alvo) }
    }
    const count = alvo.length
    for (const [c, asc] of [...st.order].reverse()) {
      alvo = [...alvo].sort((a, z) => {
        const x = a[c], y = z[c]
        const d = typeof x === 'string' && !/^\d{4}-\d\d-\d\dT/.test(x) ? String(x).localeCompare(String(y)) : cmp(x, y)
        return (d || 0) * (asc ? 1 : -1)
      })
    }
    if (st.range) alvo = alvo.slice(st.range[0], st.range[1] + 1)
    if (st.limit != null) alvo = alvo.slice(0, st.limit)
    return { rows: clone(alvo), count }
  }

  const RPC = {
    disponibilidade_abrir_automatica(p) {
      const per = (db.disponibilidade_periodos ||= [])
      let linha = per.find((x) => x.company_id === p.p_company_id && x.usuario_id === p.p_usuario_id && x.chave === p.p_chave)
      if (linha && (linha.consumido_em || (linha.adiado_ate && ms(linha.adiado_ate) > ms(p.p_inicio)))) return null
      if (!linha) per.push((linha = { company_id: p.p_company_id, usuario_id: p.p_usuario_id, chave: p.p_chave, ...DEFAULTS.disponibilidade_periodos() }))
      Object.assign(linha, { consumido_em: agora(), motivo: 'inicio_automatico' })
      const row = { id: seq++, ...DEFAULTS.disponibilidade_sessoes(), company_id: p.p_company_id, usuario_id: p.p_usuario_id, usuario_nome: p.p_usuario_nome, departamento_id: p.p_departamento_id, departamento_nome: p.p_departamento_nome, tipo: 'almoco', origem: 'automatica', chave_periodo: p.p_chave, inicio: p.p_inicio, retorno_previsto: p.p_retorno, retorno_automatico: p.p_retorno_automatico }
      if (conflito('disponibilidade_sessoes', row)) { linha.motivo = 'ausencia_manual_em_andamento'; return null }
      ;(db.disponibilidade_sessoes ||= []).push(row)
      return row.id
    },
    disponibilidade_registrar_inbound(p) {
      const s = (db.disponibilidade_sessoes || []).find((x) => x.id === p.p_sessao_id && x.company_id === p.p_company_id && x.status === 'ativa')
      const c = (db.conversas || []).find((x) => x.id === p.p_conversa_id && x.company_id === p.p_company_id)
      if (!s || !c) return null
      const ats = (db.disponibilidade_atendimentos ||= [])
      const a = ats.find((x) => x.sessao_id === s.id && x.conversa_id === c.id)
      if (a) Object.assign(a, { total_mensagens: a.total_mensagens + 1, ultima_msg_em: ms(a.ultima_msg_em) > ms(p.p_em) ? a.ultima_msg_em : p.p_em, resolvida_em: null, resolvida_motivo: null })
      else ats.push({ id: seq++, company_id: p.p_company_id, sessao_id: s.id, usuario_id: p.p_usuario_id, conversa_id: c.id, primeira_msg_em: p.p_em, ultima_msg_em: p.p_em, ...DEFAULTS.disponibilidade_atendimentos() })
      return null
    },
    disponibilidade_resolver(p) {
      let n = 0
      for (const x of p.p_itens) {
        const a = (db.disponibilidade_atendimentos || []).find((y) => y.id === x.id && y.company_id === p.p_company_id && !y.resolvida_em && ms(y.ultima_msg_em) === ms(x.ultima))
        if (a) { Object.assign(a, { resolvida_em: x.em, resolvida_motivo: x.motivo }); n += 1 }
      }
      return n
    },
    disponibilidade_encerrar(p) {
      const s = (db.disponibilidade_sessoes || []).find((x) => x.id === p.p_sessao_id && x.company_id === p.p_company_id && x.status === 'ativa')
      if (!s) return []
      const n = Date.now()
      Object.assign(s, {
        status: 'encerrada', fim: new Date(Math.max(n, ms(s.inicio))).toISOString(), motivo_fim: p.p_motivo, encerrado_por: p.p_encerrado_por,
        clientes_mensagens: (db.disponibilidade_atendimentos || []).filter((a) => a.sessao_id === s.id).length,
        respostas_enviadas: (db.disponibilidade_respostas || []).filter((r) => r.sessao_id === s.id && ['enviada', 'incerta'].includes(r.estado)).length,
      })
      return [s]
    },
  }

  return {
    nome: 'memoria',
    estado,
    client: {
      from: (t) => builder(exec, t),
      rpc: async (nome, p) => {
        if (ausente('disponibilidade_x')) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
        const r = RPC[nome](p)
        return { data: r == null ? null : clone(r), error: null }
      },
    },
    async preparar() {},
    async limpar() { for (const k of Object.keys(db)) db[k] = []; estado.tabelasAusentes = false },
    async inserir(t, row) { const r = exec({ ...builderVazio(t), op: 'insert', payload: row }); if (r.error) throw new Error(r.error.message); return r.rows[0] },
    async ler(t, f = {}) { return clone((db[t] || []).filter((r) => Object.entries(f).every(([k, v]) => String(r[k]) === String(v)))) },
    async atualizar(t, f, patch) { for (const r of (db[t] || []).filter((x) => Object.entries(f).every(([k, v]) => String(x[k]) === String(v)))) Object.assign(r, patch) },
    async fechar() {},
  }
}

function builderVazio(table) {
  return { table, filters: [], order: [], or: null, range: null, limit: null }
}

// ---------------------------------------------------------------------------
// Motor Postgres real
// ---------------------------------------------------------------------------

function criarPg(url) {
  if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) throw new Error('SMART_STATUS_TEST_PG precisa apontar para 127.0.0.1')
  const { Pool, types } = require('pg')
  types.setTypeParser(1184, (v) => new Date(v).toISOString()) // timestamptz
  types.setTypeParser(1114, (v) => v.replace(' ', 'T')) // timestamp sem fuso, como o PostgREST
  types.setTypeParser(20, Number)
  const pool = new Pool({ connectionString: url, max: 10, options: '-c TimeZone=UTC' })
  const estado = { tabelasAusentes: false }
  const id = (c) => `"${c.replace(/[^a-z0-9_]/gi, '')}"`
  const val = (v) => (v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v)

  function where(st, params) {
    const conds = st.filters.map(([op, c, v]) => {
      const p = (x) => { params.push(x); return `$${params.length}` }
      const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }
      if (OPS[op]) return `${id(c)} ${OPS[op]} ${p(v)}`
      if (op === 'in') return v.length ? `${id(c)} IN (${v.map(p).join(',')})` : 'false'
      if (op === 'is') return `${id(c)} IS ${v === null ? 'NULL' : String(v)}`
      if (op === 'not_is') return `${id(c)} IS NOT NULL`
      throw new Error(op)
    })
    if (st.or) {
      conds.push(`(${st.or.split(',').map((e) => { const [c, , v] = e.split('.'); params.push(v); return `${id(c)} = $${params.length}` }).join(' OR ')})`)
    }
    return conds.length ? ` WHERE ${conds.join(' AND ')}` : ''
  }

  async function exec(st) {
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
      const count = rows[0]?.__n != null ? Number(rows[0].__n) : 0
      return { rows: rows.map(({ __n, ...r }) => r), count }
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
        const ks = Object.keys(p)
        try {
          const { rows } = await pool.query(`SELECT * FROM public.${id(nome)}(${ks.map((k, i) => `${id(k)} => $${i + 1}`).join(',')})`, ks.map((k) => (k === 'p_itens' ? JSON.stringify(p[k]) : p[k])))
          if (['disponibilidade_abrir_automatica', 'disponibilidade_resolver'].includes(nome)) return { data: rows[0]?.[nome] ?? null, error: null }
          if (nome === 'disponibilidade_registrar_inbound') return { data: null, error: null }
          return { data: rows, error: null }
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
        CREATE TABLE departamentos (id serial PRIMARY KEY, nome text NOT NULL, company_id int);
        CREATE TABLE usuarios (id serial PRIMARY KEY, nome varchar NOT NULL, perfil varchar, ativo boolean DEFAULT true, company_id int, departamento_id int);
        CREATE TABLE usuario_departamentos (id bigserial PRIMARY KEY, usuario_id int, departamento_id int, company_id int);
        CREATE TABLE clientes (id serial PRIMARY KEY, company_id int, nome text, pushname text, telefone text);
        CREATE TABLE conversas (id serial PRIMARY KEY, company_id int, telefone varchar NOT NULL, chat_lid text, cliente_id int, atendente_id int, departamento_id int, status_atendimento text, tipo text DEFAULT 'cliente', nome_contato_cache text, foto_perfil_contato_cache text, whatsapp_instance_id int, ultima_atividade timestamptz, aguardando_cliente_desde timestamptz, atendente_atribuido_em timestamptz);
        CREATE TABLE mensagens (id serial PRIMARY KEY, conversa_id int NOT NULL REFERENCES conversas(id), company_id int, texto text NOT NULL, criado_em timestamp DEFAULT (now() AT TIME ZONE 'UTC'), status varchar, status_mensagem text, whatsapp_id varchar, provider_queue_id text, whatsapp_instance_id int, direcao text NOT NULL DEFAULT 'in', tipo text DEFAULT 'texto', autor_usuario_id bigint);
        CREATE UNIQUE INDEX ux_msg ON mensagens (conversa_id, whatsapp_id) WHERE whatsapp_id IS NOT NULL;
        CREATE TABLE usuario_permissoes (id serial PRIMARY KEY, usuario_id int, company_id int, permissao_codigo text, concedido boolean);
        CREATE TABLE ia_config (id serial PRIMARY KEY, company_id int UNIQUE, config jsonb);
        CREATE TABLE historico_atendimentos (id serial PRIMARY KEY, conversa_id int, usuario_id int, acao text, observacao text);
      `)
      const sql = fs.readFileSync(MIGRATION, 'utf8')
      await pool.query(sql)
      await pool.query(sql) // idempotente: rodar duas vezes não pode falhar
    },
    async limpar() { await pool.query(`TRUNCATE ${[...TABELAS, ...TABELAS_BASE].map((t) => `public.${t}`).join(',')} RESTART IDENTITY CASCADE`) },
    async inserir(t, row) {
      const r = await exec({ ...builderVazio(t), op: 'insert', payload: row })
      if (r.error) throw new Error(`${t}: ${r.error.message}`)
      return r.rows[0]
    },
    async ler(t, f = {}) { return (await exec({ ...builderVazio(t), op: 'select', filters: Object.entries(f).map(([k, v]) => ['eq', k, v]) })).rows },
    async atualizar(t, f, patch) { const r = await exec({ ...builderVazio(t), op: 'update', payload: patch, filters: Object.entries(f).map(([k, v]) => ['eq', k, v]) }); if (r.error) throw new Error(r.error.message) },
    async fechar() { await pool.end() },
  }
}

module.exports = { criarBanco: () => (PG_URL ? criarPg(PG_URL) : criarMemoria()) }
