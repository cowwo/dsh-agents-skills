// dsh-agents-skills · 宿主半入口
//
// 一个插件注册两个 Service（Cordis 允许，`dsh-api-session-controller` 就是三个）：
//   - `globalAgent`：全局 Agent 提示词 `$DSH_HOME/AGENTS.md` 的读 / 写；
//   - `skillsPanel`：技能面板（列表、来源仓库差异、装删更新、搜索），并挂上独立页路由。
//
// 两个 Service 的方法体都只做转发：真正的逻辑在 `lib/agent.js`、`lib/skills.js`、
// `lib/page.js` 的模块级函数里——Remote 方法跑在**影子接收者**上，碰私有成员会在
// 执行前抛 `TypeError: Receiver must be an instance of class ...`。

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { readAgentFile, writeAgentFile } from './agent.js'
import { DEFAULT_PAGE_PATH, createPageHandler } from './page.js'
import { addSubscription, checkRepos, messageOf, readSkill, readSubscriptions, runAction, searchSkills, skillsOverview } from './skills.js'

/**
 * 独立页当前的挂载路径；没挂上（没有 webServer，或注册冲突被吞掉）时为空串。
 *
 * 放模块级而不是服务实例上：Remote 方法跑在**影子接收者**上，读 `this.xxx` 有风险，
 * 而模块级状态两边读到的都是同一份。
 */
let mountedPagePath = ''

/**
 * 主题偏好的来源：`settings` 服务的注入上下文；服务不在（或注入没回调）时为 null，
 * 此时独立页回退 `system`。
 */
let settingsContext = null

/** DSH 主题设置的命名空间与字段（与 dsh-client-ui-theme 一致）。 */
const THEME_NAMESPACE = 'ui-theme'
/** 合法的主题偏好；其余值一律回退 system。 */
const THEME_PREFERENCES = ['light', 'dark', 'system']

/**
 * 读 DSH 的主题偏好（Host 用户设置 `ui-theme.preference`）。
 *
 * 官方插件的做法是 `ctx.inject(['settings'], child => ...)`；独立页是 Host 半的 SSR，
 * 每个请求现读一次，用户改主题后下一个请求就生效。任何一步取不到都回退 `system`
 * （页面里那份 token 会保留 `@media (prefers-color-scheme: dark)`，交给浏览器解）。
 * @returns {'light' | 'dark' | 'system'} 主题偏好。
 */
function readThemePreference() {
  const context = settingsContext
  if (context === null) return 'system'
  try {
    const settings = context.get('settings')
    if (settings === undefined || settings === null || typeof settings.describe !== 'function') return 'system'
    const rows = settings.describe()
    if (!Array.isArray(rows)) return 'system'
    const row = rows.find((item) => item !== null && typeof item === 'object' && item.ns === THEME_NAMESPACE)
    const value = row !== undefined && row.value !== null && typeof row.value === 'object' ? row.value.preference : undefined
    return THEME_PREFERENCES.includes(value) ? value : 'system'
  } catch {
    return 'system'
  }
}

/**
 * 解析独立页路径：只接受本站的绝对路径。
 * @param {unknown} config - 插件行配置。
 * @returns {string} 以 `/` 开头、不含空白与 `?` 的路径。
 */
function resolvePagePath(config) {
  const raw = config !== null && typeof config === 'object' && typeof config.skillsPagePath === 'string'
    ? config.skillsPagePath.trim()
    : ''
  if (raw.length === 0) return DEFAULT_PAGE_PATH
  if (!raw.startsWith('/') || raw.length > 100 || /[\s?#]/.test(raw)) return DEFAULT_PAGE_PATH
  return raw
}

/**
 * 读写用户全局 Agent 提示词文件（`$DSH_HOME/AGENTS.md`）——预设会在每个新会话的
 * 第一次请求里把它注入给模型。设置页、独立页与模型共用 `lib/agent.js` 这一条代码路径。
 *
 * 两个方法都不碰 `this`、不用私有成员，所以 Typert Gateway 能在影子接收者上调用。
 */
export class GlobalAgentService extends TypertRemoteService {
  /**
   * @param {object} ctx - owning Cordis context.
   * @param {object} config - plugin row config (unused).
   */
  constructor(ctx, config) {
    super(ctx, 'globalAgent')
    // 技能面板是同一个包的第二个 Service：Cordis 允许一个插件注册多个服务，
    // 与 dsh-api-session-controller 的 SessionController 同一套写法。
    ctx.plugin(SkillsPanelService)
  }

  /**
   * 读取全局提示词文件，不创建它。
   * @param {Record<string, never>} request - unused.
   * @returns {Promise<object>} 当前文件状态。
   */
  async read(request) {
    return await readAgentFile()
  }

  /**
   * 整体替换全局提示词文件，覆盖前先备份旧内容。
   * @param {{ content: string }} request - 新的全文。
   * @returns {Promise<object>} 写入后的状态。
   */
  async write(request) {
    const content = request !== null && typeof request === 'object' ? request.content : undefined
    return await writeAgentFile(content)
  }
}

/**
 * 订阅一个来源仓库：先登记进本地清单（一次文件写，基本不会失败），再**尽力**检查一次
 * 它的新增 / 可更新 / 已移除，把结论并进页面提示里的 summary。
 *
 * 检查是加分项：网络、限流、仓库不存在都不该让「订阅」这个动作失败——清单已经写进去了。
 * @param {unknown} source - 用户输入，形如 `owner/repo` 或 GitHub URL。
 * @returns {Promise<{ ok: boolean, kind: string, source: string, summary: string, error: string }>} 结果。
 */
async function subscribeRepo(source) {
  const added = await addSubscription(source)
  if (!added.ok) return added
  try {
    const delta = await checkRepos({ sources: [added.source] })
    const repo = Array.isArray(delta.repos) ? delta.repos.find((item) => item.source === added.source) : undefined
    if (repo === undefined) return { ...added, summary: added.summary + '；检查没有返回结果' }
    if (repo.mode === 'failed') return { ...added, summary: added.summary + '；检查失败：' + repo.error }
    const count = (list) => (Array.isArray(list) ? list.length : 0)
    const news = count(repo.newSkills)
    const updatable = count(repo.updatable)
    const orphans = count(repo.orphan)
    const pending = news + updatable + orphans
    return {
      ...added,
      summary: added.summary + (pending === 0
        ? '；检查通过：没有待办'
        : '；检查：新增 ' + String(news) + ' · 可更新 ' + String(updatable) + ' · 已移除 ' + String(orphans) + '（点「检查更新」看明细）'),
    }
  } catch (error) {
    return { ...added, summary: added.summary + '；检查失败：' + messageOf(error) }
  }
}

/**
 * 技能面板的宿主半：读磁盘与锁文件、算仓库差异、把装/删/更新转交给 `npx skills`，
 * 并把独立页挂在宿主自己的 Web 路由上。
 *
 * 与 {@link GlobalAgentService} 一样，业务逻辑全在模块级函数里，方法体只做转发。
 */
export class SkillsPanelService extends TypertRemoteService {
  /**
   * @param {object} ctx - owning Cordis context.
   * @param {object} config - plugin row config（`skillsPagePath` 可改独立页路径）。
   */
  constructor(ctx, config) {
    super(ctx, 'skillsPanel')
    const pagePath = resolvePagePath(config)
    // 主题偏好：跟 DSH 的用户设置（ns=`ui-theme`）走，独立页 SSR 时按它三路渲染。
    // `ctx.inject` 在非 settings 宿主里不会回调，`settingsContext` 保持 null → 回退 system。
    ctx.inject(['settings'], (settingsCtx) => {
      settingsContext = settingsCtx
      settingsCtx.effect(() => () => {
        if (settingsContext === settingsCtx) settingsContext = null
      }, 'dsh-agents-skills: theme preference reader')
    })
    // 独立页挂在宿主自己的 Web 路由上。`ctx.inject` 在非 Web 宿主里不会回调，
    // 于是插件照常加载、只是没有这个页面。
    ctx.inject(['webServer'], (webCtx) => {
      const handler = createPageHandler({
        pagePath,
        // 主题偏好：每次渲染现读，读不到回退 system（见 readThemePreference）。
        theme: readThemePreference,
        overview: () => skillsOverview({ pagePath: mountedPagePath }),
        check: checkRepos,
        search: searchSkills,
        action: runAction,
        subscribe: subscribeRepo,
        subscriptions: readSubscriptions,
        agentRead: readAgentFile,
        agentWrite: writeAgentFile,
      })
      // 门禁交给宿主：`auth: 'required'` 做 Host/Origin 栅栏 + 浏览器 cookie（与聊天界面同一道），
      // 处理器再用 peer.principal.kind 只放行 owner。`connection.requestRejection` 已从 DSH 移除
      // （升级指南 v0.2.2-rc.2/connection-page-peer 改用 admit / 路由 auth），插件不再重复准入。
      const route = {
        kind: 'exact',
        path: pagePath,
        auth: 'required',
        handler: (req, res, peer) => {
          if (peer?.principal?.kind !== 'owner') {
            res.writeHead(403, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
            res.end('禁止访问\n')
            return
          }
          return handler(req, res)
        },
      }
      webCtx.effect(() => {
        const dispose = webCtx.webServer.register(route)
        mountedPagePath = pagePath
        return () => {
          mountedPagePath = ''
          dispose()
        }
      }, 'dsh-agents-skills: agents&skills page route')
    })
  }

  /**
   * 首屏：已安装技能 + 来源仓库分组 + 环境提示，纯本地零网络。
   * @param {Record<string, never>} request - unused.
   * @returns {Promise<object>} view state.
   */
  async overview(request) {
    return await skillsOverview({ pagePath: mountedPagePath })
  }

  /**
   * 检查来源仓库的新增 / 可更新 / 已移除，每个仓库一次 GitHub 请求。
   * @param {{ sources?: string[] }} request - repos to check; empty means every source in the lock file.
   * @returns {Promise<object>} per-repo delta.
   */
  async check(request) {
    return await checkRepos(request)
  }

  /**
   * 搜索 skills.sh 生态（转发 `npx skills find`）。
   * @param {{ query?: string }} request - keyword.
   * @returns {Promise<object>} search results.
   */
  async search(request) {
    return await searchSkills(request)
  }

  /**
   * 安装 / 卸载 / 更新，并在执行后回磁盘与锁文件核对。
   * @param {{ kind?: string, source?: string, skills?: string[], name?: string }} request - action.
   * @returns {Promise<object>} action result.
   */
  async action(request) {
    return await runAction(request)
  }

  /**
   * 读技能正文：本地按名字，远程按仓库 + 路径。
   * @param {{ name?: string, source?: string, path?: string }} request - locator.
   * @returns {Promise<object>} body state.
   */
  async read(request) {
    return await readSkill(request)
  }
}

export default GlobalAgentService
