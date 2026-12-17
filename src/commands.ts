/**
 * /clear 与 /new 命令：在会话输入框直接创建新会话并切换过去，不经过 LLM。
 *
 * 命令通过 ctx.commands 注册（对齐 dsh-command-compact / dsh-command-goal 的
 * 全局命令平面），在 UI 命令平面执行：斜杠输入与结果文本都不提交给模型、
 * 不进入会话历史。handler 直接经 host 服务创建新会话（继承当前会话的 cwd 与
 * agent preset）、归属工作区，并复用 SwitchIntent + client 端轮询完成 UI 切换。
 *
 * commands 服务为可选：UI-less 部署（demo spine / ACP 自动化）不提供命令
 * 适配器，此时通过 ctx.inject(['commands'], ...) 静默等待，命令不注册、
 * 7 个会话工具照常可用（不因缺 commands 服务而拖垮整个插件）。
 *
 * @module dsh-tool-session/commands
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
// 引入 declaration merging：SessionProjectionMap 的 `agentPreset` 条目由 registry 包声明。
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { createSession } from './create-session.js'
import { resolveCreateTarget, type CreateTarget, type ToolDeps } from './value.js'

/** /clear、/new 的 no-arguments 用法提示（对齐 /compact 语义）。 */
const USAGE = 'Usage: /clear (no arguments)'

/**
 * 解析会话实际运行的 agent preset：读官方 `agentPreset` 会话投影（由 dsh-agent-preset-registry 注册，
 * 语义为「header.agentPreset 初始化 + agent-preset/selected 事件推进」）。
 * rosterless 部署或投影服务/key 未就绪时返回 undefined，新会话保持不挂 preset。
 *
 * 该投影取代了原先的同步事件读取（`session.snapshotEvents()`，DSH 0.1.6 起弃用）：
 * 取值语义与官方投影单元逐字一致，且判定成本由 O(日志长度) 降为 O(1)。
 */
function resolveSessionPreset(session: Session, deps: ToolDeps): string | undefined {
  // 0.2.2 起按 key 读取的 registry.stateOf 已弃用且返回 unknown。改读同一投影的 client view：
  // 官方 agentPreset 单元的 wire.view 是恒等映射（view(state) === state），因此 getProjections 的
  // values.agentPreset 与 host 侧 state 逐字一致；getProjections 只读一次性 cut，语义与弃用前等价。
  // 0.3.0-rc.3 起 snapshot/snapshotData 已标 @deprecated（Use getProjections），统一走 getProjections。
  return deps.sessionProjections()?.getProjections(session, ['agentPreset']).values.agentPreset ?? undefined
}

/**
 * 执行一次「新建会话并切换」：继承当前会话的 cwd 与 agent preset，
 * 创建新会话并归属 cwd 对应的工作区（cwd 必须是已注册工作区，否则返回错误），
 * 最后请求 UI 切换到新会话。
 */
async function executeNewSession(ctx: Context, deps: ToolDeps, invocation: CommandInvocation): Promise<CommandResult> {
  if (invocation.rawInput.trim().length > 0) {
    return { kind: 'error', text: USAGE }
  }
  if (invocation.signal.aborted) {
    return { kind: 'error', text: 'New session cancelled.' }
  }
  const session = invocation.agent.session
  if (session.header.cwd === undefined) {
    return { kind: 'error', text: 'Cannot start a new session: the current session has no working directory.' }
  }
  try {
    // 继承当前会话「实际运行」的 preset（agentPreset 投影已含创建后的选择事件），
    // rosterless 部署时为 undefined，新会话保持不挂 preset。
    const presetId = resolveSessionPreset(session, deps)
    // 与 create_session 共用同一目标解析：cwd 必须是已注册工作区（fail-closed），
    // 未注册时把原因作为命令错误文本呈现，而不是创建出「未分组」的会话。
    let target: CreateTarget
    try {
      target = await resolveCreateTarget({}, { agent: invocation.agent }, deps)
    } catch (error) {
      return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
    }
    const { sessionId } = await createSession(ctx, deps, {
      cwd: target.cwd,
      ...(target.workspace !== undefined ? { workspace: target.workspace } : {}),
      ...(presetId !== undefined ? { presetId } : {}),
      switch: true,
    })
    return { kind: 'success', text: `Started a new session: ${String(sessionId)}` }
  } catch (error) {
    if (invocation.signal.aborted) {
      return { kind: 'error', text: 'New session cancelled.' }
    }
    throw error
  }
}

/**
 * 注册 /clear 与 /new 命令。commands 服务就绪后注册；插件卸载时先反注册
 * 命令，再等待 in-flight 创建收尾（对齐 dsh-command-compact 的 teardown 顺序）。
 */
export function registerSessionCommands(ctx: Context, deps: ToolDeps): void {
  ctx.inject(['commands'], (cmdCtx) => {
    const commands = cmdCtx.commands
    const active = new Set<Promise<CommandResult>>()
    const handler = (invocation: CommandInvocation): Promise<CommandResult> => {
      const operation = executeNewSession(ctx, deps, invocation)
      active.add(operation)
      const retire = (): void => { active.delete(operation) }
      operation.then(retire, retire)
      return operation
    }
    cmdCtx.effect(function* () {
      yield async () => { await Promise.allSettled(active) }
      yield commands.register({
        name: 'clear',
        description: 'Start a new session (clears context) and switch to it',
        handler,
      })
      yield commands.register({
        name: 'new',
        description: 'Create a new session and switch to it',
        handler,
      })
    }, 'tool-session: clear/new commands')
  })
}
