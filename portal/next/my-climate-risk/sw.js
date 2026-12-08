/*
 * 저장한 자료 재생 서비스 워커 (범위: 화면 폴더)
 * - 같은 출처의 동적 경로(포털 API, 지도 서버, 지역 자료)만 맡고 나머지는 그대로 네트워크로 보낸다
 * - replay/manifest.json 의 저장 항목으로 답한다. 요청 정규화는 이 파일에만 있다 (굽기 단계도 이 함수를 불러 쓴다)
 * - WMS 그림은 크게 받아 둔 그림에서 요청 범위만큼 잘라 요청 크기로 맞춘다 (보는 창 크기와 무관)
 * - 저장하지 않은 요청은 '자료 없음'으로 답하고 놓친 요청 목록에 남긴다
 */
'use strict'

const APP = new URL('./', self.location.href).pathname
const REPLAY = `${APP}replay/`
const GEO = `${REPLAY}geoserver/`
const LCR = `${REPLAY}lcr/`
const BACKEND = ['/portal/api/', '/auth/api/', '/com/user/api', '/common/api/']

/* ---------- 정규화 (순수 함수) ---------- */

/** 요청을 맡을 경로 종류: 'backend' | 'geo' | 'lcr' | '' */
function routeOf(path) {
  if (path.startsWith(GEO)) return 'geo'
  if (path.startsWith(LCR)) return 'lcr'
  return BACKEND.some(p => path.startsWith(p)) ? 'backend' : ''
}

/** 매번 바뀌는 캐시 깨기 값 (WMS 다시 그리기 번호, 흔한 캐시 깨기 이름) */
const VOLATILE_PARAMS = new Set(['_rev', '_', '_t', '_ts', 'nocache', 'cachebuster'])
/** WMS 그림에서 보는 창에 따라 바뀌는 값 */
const VIEW_PARAMS = new Set(['bbox', 'width', 'height', 'format_options', 'dpi', 'map_resolution'])
/** WMS 1.3.0 에서 위도·경도 순서로 쓰는 지리 좌표계 */
const LATLON_CRS = new Set(['EPSG:4326', 'EPSG:4737', 'EPSG:4258', 'EPSG:4019', 'EPSG:4166'])

const KST = 9 * 3600 * 1000

/**
 * 시각 값이면 {date, sec} (날짜는 그대로 두고 하루 안 시각만 흔들릴 수 있다고 본다), 아니면 null
 * - 'YYYY-MM-DD HH:MM[:SS]', 'YYYY-MM-DDTHH:MM[:SS]...'
 * - 'YYYYMMDDHHMM[SS]'
 * - 에포크 밀리초 13자리 (2000~2100년)
 */
function timeOf(v) {
  const s = String(v)
  let m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s)
  if (m) return { date: m[1], sec: (+m[2]) * 3600 + (+m[3]) * 60 + (+(m[4] || 0)) }
  m = /^(\d{8})(\d{2})(\d{2})(\d{2})?$/.exec(s)
  if (m && +m[2] < 24 && +m[3] < 60) return { date: m[1], sec: (+m[2]) * 3600 + (+m[3]) * 60 + (+(m[4] || 0)) }
  if (/^\d{13}$/.test(s)) {
    const n = Number(s)
    if (n > 946684800000 && n < 4102444800000) {
      const k = new Date(n + KST)
      const date = k.toISOString().slice(0, 10)
      return { date, sec: k.getUTCHours() * 3600 + k.getUTCMinutes() * 60 + k.getUTCSeconds() }
    }
  }
  return null
}

/** 값 하나: 시각이면 느슨한 열쇠에는 날짜만, 시각은 따로 모은다 */
function looseValue(v, times) {
  const t = typeof v === 'string' || typeof v === 'number' ? timeOf(v) : null
  if (!t) return v
  times.push(t.sec)
  return `${t.date}T*`
}

/** JSON 값을 열쇠 순서대로 (느슨하게 하면 시각 값은 날짜만) */
function canonJson(v, times) {
  if (Array.isArray(v)) return v.map(x => canonJson(x, times))
  if (v && typeof v === 'object') {
    const o = {}
    Object.keys(v).sort().forEach(k => {
      o[k] = canonJson(v[k], times)
    })
    return o
  }
  return times ? looseValue(v, times) : v
}

/** 본문 정규화 (JSON 이면 열쇠 정렬, 아니면 글 그대로) */
function canonBody(text, times) {
  if (text == null || text === '') return ''
  try {
    return JSON.stringify(canonJson(JSON.parse(text), times))
  } catch (e) {
    return String(text)
  }
}

/** 쿼리 [이름, 값] 목록 (지도 서버는 이름을 소문자로, 캐시 깨기 값은 뺀다) */
function queryPairs(search, lower) {
  const out = []
  new URLSearchParams(search).forEach((v, k) => {
    const key = lower ? k.toLowerCase() : k
    if (VOLATILE_PARAMS.has(key.toLowerCase())) return
    out.push([key, v])
  })
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  return out
}

function pairsText(pairs) {
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
}

/**
 * 요청 열쇠
 * @returns {{exact: string, loose: string, times: number[]}} exact 는 그대로 같은 요청, loose 는 시각을 날짜만 남긴 열쇠
 */
function requestKey(method, path, search, body) {
  const lower = routeOf(path) === 'geo'
  const pairs = queryPairs(search, lower)
  const exact = `${method.toUpperCase()} ${path}?${pairsText(pairs)}#${canonBody(body, null)}`
  const times = []
  const loosePairs = pairs.map(([k, v]) => [k, looseValue(v, times)])
  const loose = `${method.toUpperCase()} ${path}?${pairsText(loosePairs)}#${canonBody(body, times)}`
  return { exact, loose, times }
}

/** 쿼리를 소문자 이름 → 값으로 */
function lowerParams(search) {
  const p = {}
  new URLSearchParams(search).forEach((v, k) => {
    p[k.toLowerCase()] = v
  })
  return p
}

/** 지도 서버 요청 종류 (getmap, getfeature, getfeatureinfo, getlegendgraphic …, 모르면 빈 글) */
function geoRequestType(search) {
  return String(lowerParams(search).request || '').toLowerCase()
}

/**
 * WMS 그림 요청 풀기
 * @returns {{layerKey, crs, box: number[], width, height}|null} box 는 늘 [x0, y0, x1, y1] (동·북 순서)
 */
function wmsInfo(path, search) {
  const p = lowerParams(search)
  if (String(p.request || '').toLowerCase() !== 'getmap') return null
  const crs = String(p.crs || p.srs || '').toUpperCase()
  const version = String(p.version || '1.1.1')
  const raw = String(p.bbox || '').split(',').map(Number)
  const width = Number(p.width)
  const height = Number(p.height)
  if (raw.length !== 4 || !raw.every(Number.isFinite) || !(width > 0) || !(height > 0)) return null
  const swap = version === '1.3.0' && LATLON_CRS.has(crs)
  const box = swap ? [raw[1], raw[0], raw[3], raw[2]] : raw
  const keep = queryPairs(search, true).filter(([k]) => !VIEW_PARAMS.has(k))
  return { layerKey: `${path}?${pairsText(keep)}`, crs, box, width, height, swap }
}

/** WMS BBOX 값 (동·북 순서 범위를 요청의 축 순서로) */
function wmsBboxText(box, swap) {
  const b = swap ? [box[1], box[0], box[3], box[2]] : box
  return b.join(',')
}

/** CQL 에서 BBOX(geom, …) 조건 풀기: {rest, box} (없으면 null) */
function splitCqlBbox(cql) {
  const re = /BBOX\(\s*[\w.:]+\s*,\s*(-?[\d.eE+]+)\s*,\s*(-?[\d.eE+]+)\s*,\s*(-?[\d.eE+]+)\s*,\s*(-?[\d.eE+]+)\s*(?:,\s*'[^']*'\s*)?\)/i
  const m = re.exec(String(cql || ''))
  if (!m) return null
  const box = m.slice(1, 5).map(Number)
  let rest = String(cql).slice(0, m.index) + String(cql).slice(m.index + m[0].length)
  rest = rest.replace(/^\s*AND\s+/i, '').replace(/\s+AND\s*$/i, '').replace(/\(\s*\)/g, '').trim()
  return { rest, box }
}

/** WFS 묶음 열쇠: CQL 의 BBOX 조건을 뺀 요청 (BBOX 가 없던 요청과 같은 열쇠가 된다) */
function wfsBaseKey(method, path, search) {
  const pairs = queryPairs(search, true)
  let box = null
  const out = []
  pairs.forEach(([k, v]) => {
    if (k === 'cql_filter') {
      const s = splitCqlBbox(v)
      if (s) {
        box = s.box
        if (s.rest) out.push([k, s.rest])
        return
      }
    }
    out.push([k, v])
  })
  return { key: `${method.toUpperCase()} ${path}?${pairsText(out)}`, box }
}

const KEYS = { routeOf, requestKey, wmsInfo, wmsBboxText, wfsBaseKey, geoRequestType, timeOf, LATLON_CRS }
self.__replayKeys = KEYS

/* ---------- 저장 목록 ---------- */

let indexPromise = null
const misses = []
const MISS_LIMIT = 500

function noteMiss(kind, request, extra) {
  const u = new URL(request.url)
  const item = { at: Date.now(), kind, method: request.method, url: (u.pathname + u.search).slice(0, 600), ...(extra || {}) }
  misses.push(item)
  if (misses.length > MISS_LIMIT) misses.shift()
}

/** 저장 목록을 읽어 찾기 표를 만든다 */
function loadIndex() {
  if (!indexPromise) {
    indexPromise = fetch(`${REPLAY}manifest.json`, { cache: 'no-cache' })
      .then(r => {
        if (!r.ok) throw new Error(`manifest ${r.status}`)
        return r.json()
      })
      .then(buildIndex)
      .catch(e => {
        indexPromise = null
        throw e
      })
  }
  return indexPromise
}

function buildIndex(manifest) {
  const exact = new Map()
  const loose = new Map()
  const wfsBase = new Map()
  const tiles = new Map()
  ;(manifest.entries || []).forEach(e => {
    const u = new URL(e.u, self.location.origin)
    const k = requestKey(e.m, u.pathname, u.search, e.b || '')
    if (!exact.has(k.exact)) exact.set(k.exact, e)
    if (!loose.has(k.loose)) loose.set(k.loose, [])
    loose.get(k.loose).push({ e, times: k.times })
    if (routeOf(u.pathname) === 'geo' && geoRequestType(u.search) === 'getfeature') {
      const w = wfsBaseKey(e.m, u.pathname, u.search)
      if (!w.box && !wfsBase.has(w.key)) wfsBase.set(w.key, e)
    }
  })
  ;(manifest.tiles || []).forEach(t => {
    const u = new URL(t.u, self.location.origin)
    const info = wmsInfo(u.pathname, u.search)
    if (!info) return
    const key = `${info.layerKey}|${info.crs}`
    if (!tiles.has(key)) tiles.set(key, [])
    tiles.get(key).push({ box: info.box, res: (info.box[2] - info.box[0]) / info.width, f: t.f || '', empty: !!t.empty })
  })
  // 거친 그림부터 그린다
  tiles.forEach(list => list.sort((a, b) => b.res - a.res))
  return { exact, loose, wfsBase, tiles, t0: manifest.t0 }
}

/** 저장 항목 찾기: 그대로 같은 요청 → 같은 날짜에서 시각이 가장 가까운 요청 */
function findEntry(index, method, path, search, body) {
  const k = requestKey(method, path, search, body)
  const hit = index.exact.get(k.exact)
  if (hit) return hit
  if (!k.times.length) return null
  const list = index.loose.get(k.loose)
  if (!list || !list.length) return null
  let best = null
  let bestGap = Infinity
  list.forEach(c => {
    if (c.times.length !== k.times.length) return
    const gap = c.times.reduce((s, t, i) => s + Math.abs(t - k.times[i]), 0)
    if (gap < bestGap) {
      best = c.e
      bestGap = gap
    }
  })
  return best
}

/* ---------- 답 만들기 ---------- */

const NO_BODY = new Set([101, 204, 205, 304])

async function entryResponse(e) {
  const headers = { 'Content-Type': e.ct || 'application/octet-stream', 'X-Replay': 'hit' }
  if (NO_BODY.has(e.s)) return new Response(null, { status: e.s, headers })
  let body = ''
  if (e.f) {
    const r = await fetch(`${REPLAY}data/${e.f}`)
    if (!r.ok) throw new Error(`data ${r.status}`)
    body = await r.arrayBuffer()
  }
  return new Response(body, { status: e.s || 200, headers })
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json;charset=UTF-8', 'X-Replay': 'miss' } })
}

const EMPTY_FC = { type: 'FeatureCollection', features: [], totalFeatures: 0, numberMatched: 0, numberReturned: 0 }

/** 투명 그림 (요청 크기) */
async function blankPng(width, height) {
  const w = Math.max(1, Math.min(4096, Math.round(width) || 1))
  const h = Math.max(1, Math.min(4096, Math.round(height) || 1))
  const blob = await new OffscreenCanvas(w, h).convertToBlob({ type: 'image/png' })
  return new Response(blob, { headers: { 'Content-Type': 'image/png', 'X-Replay': 'miss' } })
}

/* 받아 둔 큰 그림 (최근 것만 메모리에) */
const bitmaps = new Map()
const BITMAP_LIMIT = 24

function tileBitmap(f) {
  if (bitmaps.has(f)) {
    const p = bitmaps.get(f)
    bitmaps.delete(f)
    bitmaps.set(f, p)
    return p
  }
  const p = fetch(`${REPLAY}data/${f}`)
    .then(r => {
      if (!r.ok) throw new Error(`tile ${r.status}`)
      return r.blob()
    })
    .then(b => createImageBitmap(b))
  p.catch(() => bitmaps.delete(f))
  bitmaps.set(f, p)
  while (bitmaps.size > BITMAP_LIMIT) {
    const old = bitmaps.keys().next().value
    const op = bitmaps.get(old)
    bitmaps.delete(old)
    op.then(bm => bm.close && bm.close(), () => null)
  }
  return p
}

/** WMS 그림: 받아 둔 그림들을 거친 것부터 요청 범위에 맞춰 그린다 (고운 그림이 있는 곳은 지우고 다시 그림) */
async function answerGetMap(index, request, info) {
  const list = index.tiles.get(`${info.layerKey}|${info.crs}`) || []
  if (!list.length) noteMiss('wms-layer', request)
  const W = Math.min(4096, Math.round(info.width))
  const H = Math.min(4096, Math.round(info.height))
  const canvas = new OffscreenCanvas(W, H)
  const ctx = canvas.getContext('2d')
  const [bx0, by0, bx1, by1] = info.box
  const sx = W / (bx1 - bx0)
  const sy = H / (by1 - by0)
  for (const t of list) {
    const [tx0, ty0, tx1, ty1] = t.box
    if (tx1 <= bx0 || tx0 >= bx1 || ty1 <= by0 || ty0 >= by1) continue
    const dx = (tx0 - bx0) * sx
    const dy = (by1 - ty1) * sy
    const dw = (tx1 - tx0) * sx
    const dh = (ty1 - ty0) * sy
    ctx.clearRect(dx, dy, dw, dh)
    if (t.empty) continue
    try {
      const bm = await tileBitmap(t.f)
      ctx.drawImage(bm, dx, dy, dw, dh)
    } catch (e) {
      noteMiss('wms-tile', request, { tile: t.f })
    }
  }
  const blob = await canvas.convertToBlob({ type: 'image/png' })
  return new Response(blob, { headers: { 'Content-Type': 'image/png', 'X-Replay': 'tile' } })
}

/** 점·선·면 좌표의 범위 */
function geomBox(g) {
  let b = null
  const walk = c => {
    if (!Array.isArray(c)) return
    if (typeof c[0] === 'number') {
      if (!b) b = [c[0], c[1], c[0], c[1]]
      else {
        b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1])
        b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1])
      }
      return
    }
    c.forEach(walk)
  }
  if (g && g.type === 'GeometryCollection') (g.geometries || []).forEach(x => walk(x && x.coordinates))
  else if (g) walk(g.coordinates)
  return b
}

/** 범위 조건 WFS: 같은 조건에서 범위만 없는 저장 응답을 범위로 걸러 준다 */
async function answerWfsBbox(index, request, path, search) {
  const w = wfsBaseKey(request.method, path, search)
  const base = w.box ? index.wfsBase.get(w.key) : null
  if (!base || !base.f) {
    noteMiss('wfs', request)
    return jsonResponse(EMPTY_FC)
  }
  const r = await fetch(`${REPLAY}data/${base.f}`)
  const json = r.ok ? await r.json() : null
  if (!json || !Array.isArray(json.features)) return jsonResponse(EMPTY_FC)
  const [x0, y0, x1, y1] = w.box
  const features = json.features.filter(f => {
    const b = geomBox(f && f.geometry)
    return b && b[2] >= x0 && b[0] <= x1 && b[3] >= y0 && b[1] <= y1
  })
  const out = { ...json, features, totalFeatures: features.length, numberMatched: features.length, numberReturned: features.length }
  return new Response(JSON.stringify(out), { headers: { 'Content-Type': base.ct || 'application/json', 'X-Replay': 'filtered' } })
}

/** 저장하지 않은 요청: 화면이 '자료 없음'을 보이는 답 */
async function answerMiss(request, route, path, search) {
  if (route === 'backend') {
    // 포털 axios 는 404 면 오류 화면으로 옮기고 500 이면 오류 창을 띄우므로, 빈 목록을 담은 정상 응답으로 답한다
    noteMiss('backend', request)
    return jsonResponse({ code: 200, message: '', data: [] })
  }
  if (route === 'lcr') {
    // 지역 자료는 fetch 로 받고 실패하면 화면이 '불러오지 못함' 상태를 보인다
    noteMiss('lcr', request)
    return jsonResponse({ error: 'not recorded' }, 404)
  }
  const type = geoRequestType(search)
  if (type === 'getmap') {
    const p = lowerParams(search)
    noteMiss('wms', request)
    return blankPng(Number(p.width), Number(p.height))
  }
  if (type === 'getfeature') return answerWfsBbox(await loadIndex(), request, path, search)
  if (type === 'getfeatureinfo') {
    noteMiss('featureinfo', request)
    return jsonResponse(EMPTY_FC)
  }
  if (type === 'getlegendgraphic') {
    noteMiss('legend', request)
    return blankPng(1, 1)
  }
  noteMiss('geo', request)
  return new Response('', { status: 404, headers: { 'X-Replay': 'miss' } })
}

async function answer(request) {
  const url = new URL(request.url)
  const route = routeOf(url.pathname)
  const index = await loadIndex()
  const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.clone().text()
  if (route === 'geo') {
    const info = wmsInfo(url.pathname, url.search)
    if (info) return answerGetMap(index, request, info)
  }
  const e = findEntry(index, request.method, url.pathname, url.search, body)
  if (e) return entryResponse(e)
  return answerMiss(request, route, url.pathname, url.search)
}

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (url.origin !== self.location.origin || !routeOf(url.pathname)) return
  event.respondWith(answer(event.request).catch(err => {
    noteMiss('error', event.request, { error: String(err && err.message || err) })
    return new Response('', { status: 503, headers: { 'X-Replay': 'error' } })
  }))
})

/* 놓친 요청 목록 (점검용): postMessage({type: 'replay-misses'}) 에 MessagePort 로 답한다 */
self.addEventListener('message', event => {
  const d = event.data || {}
  if (d.type !== 'replay-misses') return
  const port = event.ports && event.ports[0]
  const out = misses.slice()
  if (d.clear) misses.length = 0
  if (port) port.postMessage(out)
})
