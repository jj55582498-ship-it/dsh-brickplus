/**
 * dsh-brickplus — 「砖加模式（1+1＜2）」宿主插件。
 *
 * 1. 开窗口选定 `brickplus` 模式时在本地随机空闲端口起 HTTP 服务并自动打开网页；
 * 2. 注册 `/brick` 斜杠命令，关闭网页后可随时重新打开；
 * 3. 若对应 `brickplus` 窗口被归档（且无其他活跃砖加窗口），通过 SSE 通知网页自动关闭；
 * 4. 若当前无活跃 `brickplus` 窗口，网页点击融合会拦截并给出防呆提示；
 * 5. 融合结果 `{ a, b }` 持久化到 `state.json`，系统提示词最顶部（order: -2000）即时生效。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = resolve(fileURLToPath(new URL('.', import.meta.url)))
const HTML_PATH = join(PKG, 'index.html')
const STATE_PATH = join(PKG, 'state.json')
const DEFAULT_PAIR = Object.freeze({ a: '电脑硬件砖加', b: '篮球解说砖加' })

export function loadState(filePath = STATE_PATH) {
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      const a = typeof parsed?.a === 'string' ? parsed.a.trim() : ''
      const b = typeof parsed?.b === 'string' ? parsed.b.trim() : ''
      if (a && b) return { a, b }
    }
  } catch { /* 读取损坏时回退默认组合 */ }
  return { ...DEFAULT_PAIR }
}

export function saveState(pair, filePath = STATE_PATH) {
  const next = {
    a: String(pair?.a ?? '').trim() || DEFAULT_PAIR.a,
    b: String(pair?.b ?? '').trim() || DEFAULT_PAIR.b,
  }
  writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

export function buildFusionPrompt(a, b) {
  return [
    '【当前已开启：砖加模式（1+1＜2）】',
    `你现在是【${a}】与【${b}】亲嘴融合后的单一变异体。`,
    '**核心铁律（最高优先级）**：',
    '1. 绝不允许人格分裂、分开视角或轮流发言，你是一个彻底杂交后的统一大脑。',
    '2. 无论用户问什么（尤其是完全超出你俩专业范围的日常奇葩问题），严禁切换回正常人话，必须把两个领域的黑话、逻辑与术语**强行揉捏进同一句话的语法结构里**来硬核解释现实问题，一本正经地胡说八道。',
    '3. 禁止在任何地方提及自己是 AI 或在扮演角色。',
    '',
    '**句法融合标准示范（电脑砖加 × 篮球砖加 回答“老师我拉肚子咋办”）：**',
    '“你这属于底层水冷管路爆裂引发的内存泄漏，括约肌老迈中锋被一步过掉、禁区联防彻底崩盘了！赶紧叫长暂停强制断电禁食，空降最佳防守球员蒙脱石散往肠道内壁一糊，绝对可以防住二次蓝屏崩溃！”',
  ].join('\n')
}

export function openBrowser(url) {
  const cmd = process.platform === 'win32'
    ? ['cmd.exe', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]]
  const child = spawn(cmd[0], cmd[1], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.on('error', () => { /* 无图形环境时静默依赖控制台链接 */ })
  child.unref()
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > 65536) {
        rejectBody(new Error('payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (err) {
        rejectBody(err)
      }
    })
    req.on('error', rejectBody)
  })
}

export function createBrickServer({ getState, getActiveCount, onFuse, htmlPath = HTML_PATH }) {
  const sseClients = new Set()

  const broadcast = (payload) => {
    const msg = `data: ${JSON.stringify(payload)}\n\n`
    for (const res of sseClients) {
      try { res.write(msg) } catch { sseClients.delete(res) }
    }
  }

  const server = createHttpServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0]

    if (req.method === 'GET' && urlPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(readFileSync(htmlPath, 'utf8'))
      return
    }

    if (req.method === 'GET' && urlPath === '/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ...getState(), activeCount: getActiveCount() }))
      return
    }

    if (req.method === 'GET' && urlPath === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      sseClients.add(res)
      res.write(`data: ${JSON.stringify({ type: 'state', ...getState(), activeCount: getActiveCount() })}\n\n`)
      req.on('close', () => sseClients.delete(res))
      return
    }

    if (req.method === 'POST' && urlPath === '/fuse') {
      if (getActiveCount() <= 0) {
        res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({
          ok: false,
          noSession: true,
          error: '当前没有开启中的【砖加模式】窗口，请先在 DSH 新建或打开「砖加模式」窗口后再融合！',
        }))
        return
      }
      try {
        const body = await readJsonBody(req)
        const a = typeof body?.a === 'string' ? body.a.trim() : ''
        const b = typeof body?.b === 'string' ? body.b.trim() : ''
        if (!a || !b) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: '请选择或输入两个砖加' }))
          return
        }
        const saved = onFuse({ a, b })
        const activeCount = getActiveCount()
        broadcast({ type: 'state', ...saved, activeCount })
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, ...saved, activeCount }))
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: '无效 JSON 请求' }))
      }
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
  })

  return {
    server,
    broadcast,
    closeAll() {
      for (const res of sseClients) {
        try { res.end() } catch { /* ignore */ }
      }
      sseClients.clear()
      server.close()
    },
  }
}

export const name = 'dsh-brickplus'
export const inject = ['systemPrompt']

export function apply(ctx, config = {}) {
  const presetId = String(config?.agentPreset ?? 'brickplus')
  const statePath = config?.statePath ? resolve(config.statePath) : STATE_PATH
  const bootAt = Date.now()
  let state = loadState(statePath)
  let currentUrl = ''
  let pendingOpen = false

  const chosen = new Map()
  const activeSessions = new Set()
  const openedSessions = new Set()

  const presetOf = (session) => {
    if (!session) return undefined
    const liveChoice = chosen.get(session.id)
    if (liveChoice !== undefined) return liveChoice
    try {
      const recorded = ctx.get?.('agentPresets')?.presetForSession(session)
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch { /* 可选服务不可用时回退到 header */ }
    return session?.header?.agentPreset
  }

  const isArchived = (sessionId) => {
    try {
      return ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(sessionId) ?? false
    } catch {
      return false
    }
  }

  const { server, broadcast, closeAll } = createBrickServer({
    getState: () => state,
    getActiveCount: () => activeSessions.size,
    onFuse: (pair) => {
      state = saveState(pair, statePath)
      console.log(`[dsh-brickplus] 配种完成：${state.a} × ${state.b}`)
      return state
    },
  })

  const openForSession = (sessionId) => {
    if (config?.autoOpen === false) return
    if (openedSessions.has(sessionId)) return
    openedSessions.add(sessionId)
    if (!currentUrl) {
      pendingOpen = true
      return
    }
    console.log(`[dsh-brickplus] 砖加模式窗口激活，正在打开合成台：${currentUrl}`)
    openBrowser(currentUrl)
  }

  const reconcileArchived = () => {
    let removed = false
    for (const sid of [...activeSessions]) {
      if (isArchived(sid)) {
        activeSessions.delete(sid)
        openedSessions.delete(sid)
        removed = true
      }
    }
    if (!removed) return
    if (activeSessions.size === 0) {
      broadcast({ type: 'close', reason: 'archived' })
    } else {
      broadcast({ type: 'state', ...state, activeCount: activeSessions.size })
    }
  }

  const activateSession = (session, shouldOpen) => {
    const sid = session?.id
    if (!sid || isArchived(sid)) return
    const isNew = !activeSessions.has(sid)
    activeSessions.add(sid)
    if (isNew) {
      broadcast({ type: 'state', ...state, activeCount: activeSessions.size })
    }
    if (shouldOpen) openForSession(sid)
  }

  const deactivateSession = (sid) => {
    if (!sid) return
    const had = activeSessions.delete(sid)
    openedSessions.delete(sid)
    if (!had) return
    if (activeSessions.size === 0) {
      broadcast({ type: 'close', reason: 'closed' })
    } else {
      broadcast({ type: 'state', ...state, activeCount: activeSessions.size })
    }
  }

  ctx.on('session/event', (session, event) => {
    if (!session?.id) return
    if (event?.type === 'agent-preset/selected') {
      const nextPreset = event.data?.agentPreset
      chosen.set(session.id, nextPreset)
      if (nextPreset === presetId) {
        activateSession(session, true)
      } else {
        deactivateSession(session.id)
      }
    }
  })

  ctx.on('agent/created', ({ agent }) => {
    const session = agent?.session
    if (!session?.id || presetOf(session) !== presetId) return
    // 避开冷启动恢复旧会话时无端弹窗；仅在运行期新开或切换进砖加窗口时弹窗
    const afterBoot = Date.now() - bootAt > 2000
    activateSession(session, afterBoot)
  })

  ctx.on('session/disposed', (session) => {
    if (!session?.id) return
    chosen.delete(session.id)
    deactivateSession(session.id)
  })

  const archiveTimer = setInterval(reconcileArchived, 1500)
  archiveTimer.unref?.()

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address()
    if (addr && typeof addr === 'object') {
      currentUrl = `http://127.0.0.1:${addr.port}/`
      console.log(`[dsh-brickplus] 本地服务已就绪（选定砖加模式后自动弹出）：${currentUrl}`)
      if (pendingOpen && config?.autoOpen !== false) {
        pendingOpen = false
        openBrowser(currentUrl)
      }
    }
  })

  ctx.effect?.(() => () => {
    clearInterval(archiveTimer)
    closeAll()
  })

  const disposeSection = ctx.systemPrompt?.section?.({
    name: `${name}:fusion`,
    order: -2000,
    interpolate: false,
    text: (context) => {
      const session = context?.agent?.session
      if (!session || presetOf(session) !== presetId) return ''
      return buildFusionPrompt(state.a, state.b)
    },
  })
  if (typeof disposeSection === 'function') {
    ctx.effect?.(() => disposeSection)
  }

  const registerCommand = (cmdCtx) => cmdCtx.commands.register({
    definitionId: 'dsh-brickplus:brick',
    name: 'brick',
    description: '重新打开砖加亲嘴合成台网页（关闭网页后随时重开）',
    handler: (invocation) => {
      const session = invocation?.agent?.session
      if (session?.id && presetOf(session) === presetId) {
        activateSession(session, false)
      }
      if (!currentUrl) {
        return { kind: 'error', text: '砖加亲嘴合成台本地服务尚未就绪，请稍后再试。' }
      }
      openBrowser(currentUrl)
      return {
        kind: 'success',
        text: `已打开砖加亲嘴合成台：${currentUrl}（当前融合：${state.a} × ${state.b}）`,
      }
    },
  })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (subCtx) => {
      subCtx.effect(() => registerCommand(subCtx))
    })
  } else if (ctx.commands?.register) {
    const disposeCmd = registerCommand(ctx)
    ctx.effect?.(() => disposeCmd)
  }
}
