import type { ChatMsg } from '@/api/client';
import { mainApiAvailable, requestCompletion, requestViaMainApi } from '@/api/client';
import { apiSettings, engineActiveHere, getChannelForTask } from '@/api/settings';
import type { TaskType } from '@/api/settings';
import type { STMessage, WorldInfoEntry } from '@/st/context';
import { getContext, getCheckWorldInfo, getEjsTemplate, setMessageText } from '@/st/context';
import { addSummary, appendRecordTextEdits, buildSceneLocationIndex, npcId, classifyNpcPresence, deriveMemory, finalizeDelta, fmtVarOpsInline, getLeaf, invalidateSummaryAncestors, itemChangesOf, floorStateValid, leafValid, storySummaryValid, makeLeafId, pruneBrokenComps, syncItemLogFromMessage } from './apply';
import { selectKnowledgeForSummary } from './knowledge';
import { extractJsonObject } from './json';
import { clearInjection, refreshInjection, renderHistoryNodes, selectHistoryNodesBefore } from './inject';
import { buildBatchSummaryPrompt, buildBatchThinking, buildCharCardSystem, buildPersonaSystem, buildResummaryPrompt, buildSummaryPrompt, buildWorldInfoSystem, fmtItemLogInline, JAILBREAK_PROMPT, RESUMMARY_THINKING_CHECKLIST, selectRecentResolvedPlans, STATE_OUTPUT_PROTOCOL, SUMMARY_OUTPUT_PROTOCOL } from './prompts';
import { collectRecordText, profileText, type RecordTextCategory } from './recordText';
import profileCorrectionPrompt from './prompts/profile-correction.txt?raw';
import { clampToTimeTags, cleanBody, parseTimeRange, syncTimeTagRegex, writeItemLogTag, writeVarLogTag } from './timeTag';
import { renderSourceHints, type SourceExcerpt } from './sourceHints';
import { memory, recomputeDerived, scheduleLeafFlush } from './store';
import type { LeafExtra, RecordTextEdit, StoredDelta, SummaryDelta } from './types';
import { scheduleVectorIndex } from './vector';
import { invalidateRecallCache } from './vector/cache';
import { clearRecallInjection } from './vector/recall';
import { reactive, watch } from 'vue';

function llmString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function llmScalar(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
  return '';
}

function llmOptionalScalar(v: unknown): string | undefined {
  return llmScalar(v) || undefined;
}

/** 引擎运行状态(供 UI 显示) */
export const engineState = reactive({
  running: false,
  lastError: '' as string,
  stateRunning: false,
  stateError: '' as string,
  lastRunAt: 0,
});

/**
 * 单楼摘要状态(自动摘要/补摘/重摘共用;模块级单例,供 UI 跨「关窗重开」恢复对应楼层的转圈)。
 * chatId 用于隔离聊天:切到别的聊天时不把相同楼层号误显示为正在补摘。
 */
export const floorBackfillState = reactive({
  running: false,
  floor: null as number | null,
  chatId: '',
});
let floorBackfillOwnerRunId: number | null = null;

/**
 * 批量补摘运行状态(模块级单例,供 UI 跨「关窗重开」恢复进度/取消按钮)。
 * 放这里而非组件本地 ref:柏宝库窗口关闭会销毁组件、丢失本地 ref,但 batchBackfill 在本模块继续跑——
 * 关窗 ≠ 取消。重开后组件读这个单例即可恢复「补摘中 X/Y + 取消」的显示。
 */
export const batchState = reactive({
  running: false,
  done: 0,
  total: 0,
  cancelRequested: false, // 用户已点取消、等块边界生效
});

/** 请求取消正在进行的批量补摘(块边界生效,不打断进行中的块)。 */
export function cancelBatchBackfill(): void {
  if (batchState.running) batchState.cancelRequested = true;
}

let busy = false;
// 当前单楼摘要完成信号,供后台任务避开正在处理的请求。
// 无在飞摘要时为 null。在 runSummary 头尾维护。
let currentRun: Promise<void> | null = null;
let summaryRunSeq = 0;
export function currentSummaryPromise(): Promise<void> | null {
  return currentRun;
}

/** 把消息渲染成给摘要模型的文本(cleanBody:裁正文段 + 整块删噪声标签 + 时间标签转文本) */
function renderMessages(chat: STMessage[], indices: number[], name1: string, name2: string): string {
  const sources: SourceExcerpt[] = [];
  const content = indices
    .map(i => {
      const m = chat[i];
      if (!m) return '';
      // 双标:既标发言方(用户/角色),又带人名 —— 摘要正文用人名,群聊也能区分谁说的
      const tag = m.is_user ? '用户' : '角色';
      const who = m.is_user ? name1 || 'User' : m.name || name2 || 'Char';
      // cleanBody:裁剪到 <bbs_start>…</bbs_end>(剔除状态栏等正文外格式)+ 整块删噪声标签
      //（思维链/注释/物品旁注/自定义标签)+ 时间标签转可读文本。不再裸删标签。
      // 只为请求材料编号;使用聊天消息序号,同一正文在单楼与批量中保持相同来源标记。
      const body = cleanBody(m.mes).split(/\r?\n/)
        .filter(line => line.trim())
        .map((line, p) => {
          const excerpt = { source: `[M${i + 1}-P${p + 1}]`, text: line };
          sources.push(excerpt);
          return `${excerpt.source} ${excerpt.text}`;
        })
        .join('\n');
      return `【${tag}·${who}】\n${body}`;
    })
    .filter(Boolean)
    .join('\n\n');
  return content + renderSourceHints(sources);
}

/** 把去空后的分段去重、join。世界书激活各来源统一收口于此(与旧行为一致)。 */
function joinWorldInfoChunks(chunks: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of chunks) {
    const t = c?.trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out.join('\n\n').trim();
}

/**
 * 判断某条条目是否应被排除:① 整本排除(world 命中名单);② 条目名(comment)命中任一规则。
 * 规则按正则编译、**大小写不敏感**(填 mvu 命中 [MVU]);普通名字天然=包含匹配。
 * 编译失败降级为字面子串包含(大小写不敏感)——用户填了带元字符的普通名字(如「(临时)」)
 * 也不会误伤,只是退化成子串比对。
 */
function isWorldInfoEntryExcluded(entry: WorldInfoEntry): boolean {
  const world = entry.world?.trim();
  if (world && apiSettings.excludedWorldNames.includes(world)) return true;
  const comment = entry.comment?.trim();
  if (!comment) return false;
  for (const raw of apiSettings.excludedWorldInfoPatterns) {
    const pat = raw.trim();
    if (!pat) continue;
    let hit = false;
    try {
      hit = new RegExp(pat, 'i').test(comment);
    } catch {
      hit = comment.toLowerCase().includes(pat.toLowerCase()); // 非法正则 → 退化为字面子串包含
    }
    if (hit) return true;
  }
  return false;
}

/**
 * 本轮待摘文本的扫描数组(各楼正文清洗后,带人名前缀帮助关键词命中角色名)。
 * checkWorldInfo / getWorldInfoPrompt 共用。
 */
function buildScanText(chat: STMessage[], targets: number[], name1: string, name2: string): string[] {
  return targets
    .map(i => {
      const m = chat[i];
      if (!m) return '';
      const who = m.is_user ? name1 || 'User' : m.name || name2 || 'Char';
      return `${who}: ${clampToTimeTags(m.mes)}`;
    })
    .filter(Boolean);
}

// ST 内部:WI 实际预算 = world_info_budget(默认25%) × maxContext,超出即截断条目(蓝灯也不例外)。
// 摘要场景要「激活的一条都不漏」,故传一个极大的 maxContext,让预算大到不可能溢出。
// (若用户设了 world_info_budget_cap 上限,仍会被它封顶——那是用户显式的硬上限,尊重之。)
const HUGE_WI_CONTEXT = 1_000_000_000;

/**
 * 渲染世界书条目内容,让副 API 拿到「执行后」的成品而非原文:
 *   ① substituteParams 展开 {{宏}}(含 JS-Slash-Runner 经 MacrosParser 注册的自定义宏);
 *   ② 若装了 ST-Prompt-Template(提示词模板)且文本含 <% %>,调其执行器跑 EJS
 *      (如「按好感度切换人设」的条件条目)。
 * 复刻其官方 evaluateWIEntities 的顺序(先宏后 EJS)。开关 renderWorldInfoTemplates 关闭时整体跳过。
 *
 * 变量时点(floor):作为**截止楼层**传给 prepareContext 的第二参(导出接口签名是
 * (context, end),end 即 msg_id)。这样 EJS 里 getvar 读到的是**那一楼的楼层级变量快照**
 * (MVU 等按 message 级存储的框架天然对得上),而非当前最新——总结旧楼时才用当时的好感度等。
 *   - floor 省略(降级路径拿不到楼层)→ prepareContext 默认取最新楼。
 *   - 该楼变量若只在聊天级(单一最新)而无楼层快照 → 仍是最新值(优雅降级,不比原来差)。
 *
 * ⚠️ 含写变量(setvar 等)的 EJS 每次摘要会额外执行、污染状态,故给了开关让用户可关。
 * 单条失败不影响整体:退回该条上一步的文本(已展宏 / 原文),并打日志。
 */
async function renderWorldInfoContent(content: string, entry?: WorldInfoEntry, floor?: number): Promise<string> {
  if (!apiSettings.renderWorldInfoTemplates) return content;
  const ctx = getContext();
  // ① 展宏(substituteParams 不存在时保持原文)
  let text = typeof ctx?.substituteParams === 'function' ? ctx.substituteParams(content) : content;
  // ② 无 EJS 标签则无需调模板插件(省去 prepareContext/sandbox 开销)
  if (!text.includes('<%')) return text;
  const ejs = getEjsTemplate();
  if (!ejs) return text; // 未装 ST-Prompt-Template:只做了展宏
  try {
    // 第二参 end=floor:让 getvar 以「截止该楼」的变量快照求值;undefined 时接口默认取最新楼
    const env = await ejs.prepareContext({ world_info: entry }, floor);
    const out = await ejs.evalTemplate(text, env);
    if (typeof out === 'string') text = out;
  } catch (e) {
    console.log('[柏宝库] 世界书 EJS 渲染失败(退回未执行文本):', e);
  }
  return text;
}

/**
 * 降级路径:走 ST 暴露的 getWorldInfoPrompt(只拿拼好的字符串,**无法按名字过滤**)。
 * 仅当 checkWorldInfo 取不到时使用——此时排除设置不生效,但至少摘要照常带世界书,不崩。
 * 蓝灯/相关条目可能落在 before、after、depth(@深度)、作者注 任一位置,全部提取。
 */
async function fetchWorldInfoViaPrompt(scanText: string[], refFloor?: number): Promise<string> {
  const fn = getContext()?.getWorldInfoPrompt;
  if (typeof fn !== 'function') return '';
  const res = await fn(scanText, HUGE_WI_CONTEXT, true);
  if (!res) return '';
  const chunks: string[] = [];
  if (typeof res.worldInfoBefore === 'string') chunks.push(res.worldInfoBefore);
  if (typeof res.worldInfoAfter === 'string') chunks.push(res.worldInfoAfter);
  for (const d of res.worldInfoDepth ?? []) {
    for (const e of d?.entries ?? []) if (typeof e === 'string') chunks.push(e);
  }
  for (const e of res.anBefore ?? []) if (typeof e === 'string') chunks.push(e);
  for (const e of res.anAfter ?? []) if (typeof e === 'string') chunks.push(e);
  // 逐块渲染(展宏 + EJS);此路径拿不到条目对象,EJS 仅带当前状态上下文(无 world_info),但仍按 refFloor 取变量
  const rendered = await Promise.all(chunks.map(c => renderWorldInfoContent(c, undefined, refFloor)));
  return joinWorldInfoChunks(rendered);
}

// 世界书条目插入位置枚举(对齐 ST world_info_position;未知值归入「其他」排最后,不丢条目)
const WI_POSITION_BEFORE = 0;
const WI_POSITION_AT_DEPTH = 4;

// 桶序:复刻 ST 主提示词中各类条目出现的先后(openai.js populateChatCompletion 的加入顺序):
// worldInfoBefore(0 角色前) → worldInfoAfter(1 角色后) → 作者注前(2) → 作者注后(3) → @深度(4) → EM上(5) → EM下(6)
// 出口(outlet,7)由 PromptManager 模板位置决定,无固定先后,归入「其他」排末尾。
const WI_BUCKET_ORDER: Record<number, number> = {
  0: 0, // before 角色前
  1: 1, // after 角色后
  2: 2, // ANTop 作者注前
  3: 3, // ANBottom 作者注后
  4: 4, // atDepth @深度
  5: 5, // EMTop EM 上锚
  6: 6, // EMBottom EM 下锚
  7: 99, // outlet 出口:无固定位置,统一归入其他
};

/** ST 新建条目的默认 Order(world-info.js newWorldInfoEntryDefinition.order.default) */
const WI_DEFAULT_ORDER = 100;

/** ST 新建条目的默认深度(newWorldInfoEntryDefinition.depth.default = DEFAULT_DEPTH) */
const WI_DEFAULT_DEPTH = 4;

/**
 * 把激活条目排成 ST 主提示词同款顺序(桶内 order 升序 + 桶间按出现先后):
 * ST 内部(world-info.js 末段)是「按 order 降序遍历 + unshift 头插」→ 等效同位置内 order 升序;
 * 我们拿到的 allActivatedEntries 是扫描命中顺序(Set/Map 插入序),不含这一步,故在此复刻。
 * 桶间顺序按它们进入主提示词的先后(角色前 → 角色后 → 作者注前/后 → @深度 → EM);
 * @深度桶内再按 depth 降序(深度大的在提示词里更早出现)后按 order 升序。
 * position/order/depth 缺失时用 ST 默认值(0/100/4)兑底;未知 position 归入「其他」排末尾。
 */
function sortWorldInfoEntriesLikeST(entries: WorldInfoEntry[]): WorldInfoEntry[] {
  return [...entries].sort((a, b) => {
    const pa = WI_BUCKET_ORDER[Number(a.position ?? WI_POSITION_BEFORE)] ?? 99;
    const pb = WI_BUCKET_ORDER[Number(b.position ?? WI_POSITION_BEFORE)] ?? 99;
    if (pa !== pb) return pa - pb;
    // 同为 @深度:深度大的先出现(提示词里离对话更远)
    if (pa === WI_BUCKET_ORDER[WI_POSITION_AT_DEPTH]) {
      const da = Number(a.depth ?? WI_DEFAULT_DEPTH);
      const db = Number(b.depth ?? WI_DEFAULT_DEPTH);
      if (da !== db) return db - da;
    }
    // 桶内:order 升序(ST 的降序遍历+头插等效结果);非数字/缺失按默认 100
    const oa = Number.isFinite(a.order as number) ? Number(a.order) : WI_DEFAULT_ORDER;
    const ob = Number.isFinite(b.order as number) ? Number(b.order) : WI_DEFAULT_ORDER;
    return oa - ob;
  });
}

/**
 * 按本轮待摘文本激活世界书条目(关键词触发 + constant 蓝灯),过滤后返回设定文本。
 * 优先走 checkWorldInfo:它返回**条目对象**(带 world/comment),据此按「整本排除」+「条目名规则」
 * 过滤掉不需要的条目(如全局挂载的附加知识书)。激活逻辑(扫描深度/递归/预算)全在其内部,不碰。
 * checkWorldInfo 取不到(旧版/路径变动)→ 降级到 getWorldInfoPrompt(不过滤,但摘要照常带书,不崩)。
 * 无激活条目 / 角色卡无世界书 / 出错 → 返回空串(不影响摘要正常运行)。
 */
async function fetchWorldInfo(chat: STMessage[], targets: number[], name1: string, name2: string): Promise<string> {
  const scanText = buildScanText(chat, targets, name1, name2);
  if (!scanText.length) return '';
  // 变量时点代表楼:取本批**最后一个 target 楼**(= 这段剧情结束时的状态,与「总结这段发生了什么」最匹配)。
  // targets 为升序 chat 索引;空则 undefined(降级取最新)。EJS 里 getvar 据此读该楼的历史变量快照。
  const refFloor = targets.length ? targets[targets.length - 1] : undefined;
  try {
    const check = await getCheckWorldInfo();
    if (!check) return await fetchWorldInfoViaPrompt(scanText, refFloor); // 降级:拿不到条目对象,无从过滤

    const res = await check(scanText, HUGE_WI_CONTEXT, true);
    const activated = res?.allActivatedEntries;
    if (!activated) return '';
    // allActivatedEntries 可能是 Set<entry> 或 Map<key,entry>,统一取 values;
    // 再排成 ST 主提示词同款顺序(扫描命中序不含排序,见 sortWorldInfoEntriesLikeST)
    const entries = sortWorldInfoEntriesLikeST(
      activated instanceof Map ? [...activated.values()] : [...activated],
    );
    // 逐条渲染(展宏 + 执行 EJS),让「按好感度切换人设」等动态条目拿到成品而非原文;变量按 refFloor 取历史值
    const chunks = await Promise.all(
      entries
        .filter(e => e && !isWorldInfoEntryExcluded(e))
        .map(e => renderWorldInfoContent(typeof e.content === 'string' ? e.content : '', e, refFloor)),
    );
    return joinWorldInfoChunks(chunks);
  } catch (e) {
    console.log('[柏宝库] 世界书激活失败(降级为不带设定):', e);
    return '';
  }
}

/**
 * 取当前角色卡的人设字段(description / personality / scenario)。
 * 有些卡把人设写在角色描述而非世界书里,摘要也需据此理解角色言行。
 *   - 三个字段都尝试,空的自动跳过(现代卡常只填 description);
 *   - 字段里可能含 {{char}}/{{user}} 宏,用 substituteParams 展开;
 *   - 群聊(characterId 为空)暂不带——多成员合并逻辑复杂,后续再做。
 * 取不到角色 / 全空 → 返回空串(降级,不影响摘要)。
 */
function fetchCharCard(): string {
  const ctx = getContext();
  if (!ctx || ctx.groupId) return ''; // 群聊暂不带
  const idx = ctx.characterId;
  if (idx === undefined || idx === null || idx === '') return '';
  const ch = ctx.characters?.[Number(idx)] as Record<string, unknown> | undefined;
  if (!ch) return '';
  const sub = typeof ctx.substituteParams === 'function' ? ctx.substituteParams : (s: string) => s;
  const fields: Array<[string, string]> = [
    ['描述', String(ch.description ?? '')],
    ['性格', String(ch.personality ?? '')],
    ['情景', String(ch.scenario ?? '')],
  ];
  const parts: string[] = [];
  for (const [label, raw] of fields) {
    const t = sub(raw).trim();
    if (t) parts.push(`【${label}】\n${t}`);
  }
  return parts.join('\n\n').trim();
}

/**
 * 取当前用户人设(persona / 用户设定)。
 * 走 ST 稳定宏 {{persona}}(= power_user.persona_description),substituteParams 展开即得;
 * 不去翻 power_user 全局,保持「只通过 context 接触宿主」。
 * 用途:摘要副API原本只知道角色卡({{char}} 一方),不知道主角({{user}})是谁,
 * 写 summary、判断「NPC 与 user 的互动」时缺一块。带上 persona 补齐这一侧。
 * 群聊同样适用(persona 独立于角色,不按 groupId 早退);未设置 persona / 取不到 → 空串(降级)。
 */
function fetchUserPersona(): string {
  const ctx = getContext();
  if (!ctx || typeof ctx.substituteParams !== 'function') return '';
  return ctx.substituteParams('{{persona}}').trim();
}

// 提示楼正文里的固定句,既给用户看,也用作旧数据兼容识别与末楼去重哨兵。
const BACKLOG_NOTICE_SENTINEL = '本次生成已拦截';

/** 是否柏宝库自己插入的积压提示楼。正文识别只用于兼容升级前尚未带专用标记的旧提示楼。 */
function isBacklogNotice(m: STMessage | undefined): boolean {
  if (!m || m.is_user) return false;
  if (m.extra?.bbs_internal_notice === 'backlog') return true;
  return (m.name === '柏宝书' || m.name === '柏宝库')
    && typeof m.mes === 'string' && m.mes.includes(BACKLOG_NOTICE_SENTINEL);
}

/**
 * 把积压提示楼标成内部楼层:
 *  - bbs_internal_notice:明确身份,避免靠正文长期判断;
 *  - bbs_omit:复用现有「彻底不参与记忆」通道,确保即便旧提示楼曾被误摘,其叶子也不再重放/注入。
 * 返回是否改动过 chat,调用方据此重算与落盘。
 */
function normalizeBacklogNotices(chat: STMessage[]): boolean {
  let changed = false;
  for (const m of chat) {
    if (!isBacklogNotice(m)) continue;
    if (m.extra?.bbs_internal_notice === 'backlog' && m.extra?.bbs_omit === true) continue;
    m.extra = { ...(m.extra ?? {}), bbs_internal_notice: 'backlog', bbs_omit: true };
    changed = true;
  }
  if (changed) {
    recomputeDerived();
    scheduleLeafFlush();
  }
  return changed;
}

/**
 * 是否「可追踪的 AI 楼层」。与「是否对主 LLM 可见」解耦——隐藏与否都要算,只要它是真实的 AI 回复。
 *
 * 关键区分:`is_system=true` 有两种来源,不能一概排除:
 *   ① 被隐藏的真实 AI 回复(我们 /hide 的 → 带 extra.bbs_hidden;或用户/别的扩展 /hide 的 → 无标记)
 *      —— 这些是角色的真实发言,**必须算 AI 楼**,否则隐藏过的楼就漏摘(用户实测痛点)。
 *   ② ST 原生系统楼(/sys、/comment、叙事注入等)—— 这些带 extra.type,**不算**。
 * 据此:非用户、有正文、且不是「带 type 的原生系统楼」即为 AI 楼。普通可见回复 is_system=false 自然命中。
 */
export function isAiFloor(m: STMessage | undefined): boolean {
  // 番外楼(bbs_omit):对引擎彻底不存在——不摘、不总结、不重放、不注入、不隐藏计数。
  // 放在最前面短路,凌驾于所有其它判定(含 bbs_hidden)。
  if (m?.extra?.bbs_omit) return false;
  return isRealAiReply(m);
}

/**
 * 是否「真实的 AI 回复楼」——只看消息本身的物理性质,**不看番外标记**。
 * 与 isAiFloor 的区别:番外楼仍是真实 AI 回复(isRealAiReply=true),只是被引擎排除(isAiFloor=false)。
 * 楼内锚点要挂在所有真实 AI 回复上(含已标番外者,否则无从取消番外),故用它而非 isAiFloor。
 */
export function isRealAiReply(m: STMessage | undefined): boolean {
  if (!m || m.is_user) return false;
  if (typeof m.mes !== 'string' || !m.mes.trim()) return false;
  if (isBacklogNotice(m)) return false; // 插件内部提示楼不是剧情正文,不挂楼内面板、不参与记忆
  // ST 原生系统楼带 extra.type(narrator/sys 等);真实回复(可见或被 /hide)无 type。
  if (m.is_system && m.extra?.type) return false;
  return true;
}

/**
 * 求「保留窗口」的起点索引:从这条消息起(含)都发全文,之前的可摘要/隐藏。
 * 对齐 Horae 的 _resolveAutoSummaryKeepStart——keepRecent 现在数的是 **AI 消息条数**。
 *   - 无 AI 楼 → 0(不隐藏)
 *   - keep<=0 → chat.length(全部可摘要)
 *   - AI 楼数 <= keep → 0(全保留)
 *   - 否则 → 倒数第 keep 个 AI 楼的索引
 */
export function resolveKeepStart(chat: STMessage[]): number {
  const keep = Math.max(0, Math.floor(apiSettings.keepRecent) || 0);
  const aiIdx: number[] = [];
  for (let i = 0; i < chat.length; i++) {
    if (isAiFloor(chat[i])) aiIdx.push(i);
  }
  if (aiIdx.length === 0) return 0;
  if (keep <= 0) return chat.length;
  if (aiIdx.length <= keep) return 0;
  return aiIdx[aiIdx.length - keep];
}

/** 当前森林里的导入历史覆盖范围。节点即使已被更高层总结收纳,其接管范围仍然有效。 */
function importedHistoryRanges(): Array<[number, number]> {
  return memory.summaries
    .filter(s => s.imported && Number.isFinite(s.importedFloorEnd))
    .map(s => {
      const start = Math.max(0, Math.floor(s.importedFloorStart ?? 0));
      const end = Math.max(start, Math.floor(s.importedFloorEnd ?? start));
      return [start, end] as [number, number];
    });
}

function floorInImportedRanges(floor: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => floor >= start && floor <= end);
}

function importedHistoryCovers(floor: number): boolean {
  return floorInImportedRanges(floor, importedHistoryRanges());
}

/**
 * 找出"待摘要"的 AI 楼层:AI 楼且没有有效叶子(无叶 / 陈旧)。由旧到新。
 * 新消息、regenerate 新 swipe、编辑过的楼,都因 leafValid=false 自然落入。
 */
export function pendingAiFloors(chat: STMessage[]): number[] {
  const out: number[] = [];
  const imported = importedHistoryRanges();
  for (let i = 0; i < chat.length; i++) {
    if (floorInImportedRanges(i, imported)) continue;
    if (isAiFloor(chat[i]) && !storySummaryValid(chat[i])) out.push(i);
  }
  return out;
}

export function pendingStateFloors(chat: STMessage[], endExclusive = chat.length): number[] {
  const imported = importedHistoryRanges();
  const pending: number[] = [];
  for (let i = 0; i < endExclusive; i++) {
    if (isAiFloor(chat[i]) && !floorStateValid(chat[i]) && !floorInImportedRanges(i, imported)) pending.push(i);
  }
  return pending;
}

function isCurrentChat(chat: STMessage[], chatId: string | undefined): boolean {
  const ctx = getContext();
  return ctx?.chat === chat && ctx.getCurrentChatId?.() === chatId;
}

/** 翻页、重生成和续写时,保留宿主正在操作的末尾楼,包括保留数设为 0 时。 */
function protectedAiFloor(chat: STMessage[], type: string | undefined): number {
  if (type !== 'swipe' && type !== 'regenerate' && type !== 'continue') return -1;
  const last = chat.findLastIndex(message => !!message && !message.extra?.bbs_omit && !isBacklogNotice(message));
  return isAiFloor(chat[last]) ? last : -1;
}

interface AutoSummaryRun {
  chat: STMessage[];
  chatId: string;
  targets: Set<STMessage>;
  promise: Promise<void>;
}

let autoSummaryRun: AutoSummaryRun | null = null;

/** 收集触发当时已定稿且超出保留窗口的楼层。生成路径只启动任务,不等待它。 */
export function startAutomaticSummary(type?: string): Promise<void> | undefined {
  if (type === 'continue' || type === 'quiet' || type === 'impersonate') return;
  if (!engineActiveHere() || !apiSettings.autoSummaryEnabled) return;
  const ctx = getContext();
  const chatId = ctx?.getCurrentChatId?.();
  if (!ctx?.chat || !chatId) return;

  const chat = ctx.chat;
  const protectedFloor = protectedAiFloor(chat, type);
  const keepStart = resolveKeepStart(chat);
  const targets = pendingAiFloors(chat)
    .filter(floor => floor < keepStart && floor !== protectedFloor)
    .map(floor => chat[floor]);

  if (autoSummaryRun?.chat === chat && autoSummaryRun.chatId === chatId) {
    if (protectedFloor >= 0) autoSummaryRun.targets.delete(chat[protectedFloor]);
    for (const target of targets) autoSummaryRun.targets.add(target);
    return autoSummaryRun.promise;
  }
  if (targets.length === 0) return;

  const pending = new Set(targets);
  const promise = summarizeOutsideWindow(chat, chatId, pending).catch(e => {
    engineState.lastError = e instanceof Error ? e.message : String(e);
  }).finally(() => {
    if (autoSummaryRun?.promise === promise) autoSummaryRun = null;
  });
  autoSummaryRun = { chat, chatId, targets: pending, promise };
  return promise;
}

async function summarizeOutsideWindow(chat: STMessage[], chatId: string, targets: Set<STMessage>): Promise<void> {
  await currentSummaryPromise();

  while (isCurrentChat(chat, chatId) && engineActiveHere() && apiSettings.autoSummaryEnabled && !busy) {
    const keepStart = resolveKeepStart(chat);
    const floor = pendingAiFloors(chat).find(i => i < keepStart && targets.has(chat[i]));
    if (floor === undefined) return;
    const message = chat[floor];
    targets.delete(message);
    await runSummary(floor, { background: true });
    // 后一楼读前一楼的状态增量。请求失败时,下一轮再从缺口补起。
    if (chat[floor] === message && !storySummaryValid(message)) return;
  }
}

let stateRun: AutoSummaryRun | null = null;

/** 新回复定稿后按楼序整理状态。手动整理只入队用户指定的楼。 */
export function organizeFloor(floor: number, automatic = false): Promise<void> | undefined {
  if (!engineActiveHere() || (automatic && !apiSettings.autoSummaryEnabled)) return;
  const ctx = getContext();
  const chatId = ctx?.getCurrentChatId?.();
  if (!ctx?.chat || !chatId || !isAiFloor(ctx.chat[floor])) return;
  const chat = ctx.chat;
  const targets = automatic
    ? pendingStateFloors(chat, floor + 1).map(i => chat[i])
    : floorStateValid(chat[floor]) || importedHistoryCovers(floor) ? [] : [chat[floor]];
  if (stateRun?.chat === chat && stateRun.chatId === chatId) {
    for (const target of targets) stateRun.targets.add(target);
    return stateRun.promise;
  }
  if (!targets.length) return;

  const pending = new Set(targets);
  engineState.stateError = '';
  engineState.stateRunning = true;
  const promise = processStateUpdates(chat, chatId, pending, automatic).catch(e => {
    if (isCurrentChat(chat, chatId)) engineState.stateError = e instanceof Error ? e.message : String(e);
  }).finally(() => {
    if (stateRun?.promise === promise) {
      stateRun = null;
      engineState.stateRunning = false;
    }
  });
  stateRun = { chat, chatId, targets: pending, promise };
  return promise;
}

async function processStateUpdates(chat: STMessage[], chatId: string, targets: Set<STMessage>, automatic: boolean): Promise<void> {
  const sender = resolveSender('summary', true);
  if ('error' in sender) throw new Error(sender.error);
  while (isCurrentChat(chat, chatId) && engineActiveHere() && (!automatic || apiSettings.autoSummaryEnabled)) {
    const floor = pendingStateFloors(chat).find(i => targets.has(chat[i]));
    if (floor === undefined) return;
    const message = chat[floor];
    await requestFloorMemory(chat, floor, sender, { task: 'state' });
    targets.delete(message);
  }
}

/** 摘要后的统一收尾:同步滑动隐藏 + 刷新注入(自动隐藏已并入摘要流程,不再有独立开关) */
function afterSummaryHideAndInject(chat: STMessage[], protectedFloor = -1): void {
  syncWindowHiddenState(chat, protectedFloor);
  refreshInjection();
}

/**
 * 对外的「检测一次隐藏」:按当前叶子覆盖情况同步滑动窗口隐藏 + 刷新注入。
 * 供迁移等批量写入叶子后调用,复用摘要收尾同一套逻辑;守卫与摘要流程一致
 * (引擎在此聊天不生效 / 自动摘要关闭则不隐藏,仅刷新注入)。force=true 供用户主动导入/删除
 * 旧总结时立即同步覆盖范围,不受自动摘要开关影响。
 */
export async function syncHiddenNow(force = false): Promise<void> {
  const chat = getContext()?.chat ?? [];
  if (force || (engineActiveHere() && apiSettings.autoSummaryEnabled)) {
    afterSummaryHideAndInject(chat);
  } else {
    refreshInjection();
  }
}

/**
 * 全量补摘:给所有「无有效叶子」的 AI 楼逐个生成摘要。
 * 供手动全量补摘使用,包括最新 AI 楼。
 */
export async function checkAutoSummary(): Promise<void> {
  console.log('[柏宝库] checkAutoSummary(手动全量) 进入', { enabled: apiSettings.autoSummaryEnabled, busy });
  if (!engineActiveHere()) { console.log('[柏宝库] 早退:插件总开关关闭或当前角色被排除'); return; }
  if (!apiSettings.autoSummaryEnabled) { console.log('[柏宝库] 早退:自动摘要未开启'); return; }
  if (busy) { console.log('[柏宝库] 早退:busy 锁'); return; }

  const ctx = getContext();
  if (!ctx) { console.log('[柏宝库] 早退:无 ctx'); return; }
  const chat = ctx.chat ?? [];
  if (chat.length === 0) { console.log('[柏宝库] 早退:chat 为空'); return; }

  const chatId = ctx.getCurrentChatId?.();
  const floors = pendingAiFloors(chat);
  console.log('[柏宝库] 待摘要楼层 =', floors);
  for (const floor of floors) {
    if (!isCurrentChat(chat, chatId)) return;
    await runSummary(floor);
  }
  if (isCurrentChat(chat, chatId)) afterSummaryHideAndInject(chat);
}

/**
 * 手动对单个楼层补摘(摘要页「未摘要楼层」列表逐楼点击)。
 * 与自动触发解耦:不看 autoSummaryEnabled,只要总开关开着就执行;摘完跑收尾(隐藏+注入)。
 */
export async function summarizeFloor(floor: number): Promise<void> {
  if (!engineActiveHere()) return;
  if (busy) return;
  const ctx = getContext();
  if (!ctx) return;
  const chat = ctx.chat ?? [];
  if (importedHistoryCovers(floor)) return;
  if (!isAiFloor(chat[floor]) || storySummaryValid(chat[floor])) return;
  const chatId = ctx.getCurrentChatId?.();
  await runSummary(floor);
  if (isCurrentChat(chat, chatId)) afterSummaryHideAndInject(chat);
}

/**
 * 手动重新生成某楼现有摘要。
 * 旧叶子保留到新请求成功后才替换;失败时原摘要与派生状态不变。
 * 重摘保留叶子 id,避免后续计划引用失效;包含该叶子的上层总结会在落叶时失效移除。
 * 此操作只重做当前叶子,不额外触发上层总结请求。
 */
export async function regenerateFloor(floor: number): Promise<boolean> {
  if (!engineActiveHere()) return false;
  if (busy) return false;
  const ctx = getContext();
  if (!ctx) return false;
  const chat = ctx.chat ?? [];
  if (!isAiFloor(chat[floor]) || !storySummaryValid(chat[floor])) return false;
  const chatId = ctx.getCurrentChatId?.();
  const oldLeaf = getLeaf(chat[floor]);
  if (!oldLeaf) return false;

  try {
    await runSummary(floor, { replaceLeaf: oldLeaf, checkResummary: false });
    return isCurrentChat(chat, chatId) && getLeaf(chat[floor]) !== oldLeaf && !engineState.lastError;
  } finally {
    if (isCurrentChat(chat, chatId)) afterSummaryHideAndInject(chat);
  }
}

/**
 * 标记 / 取消标记某楼为「番外」(小剧场/番外篇,与主线剧情无关)。
 * 番外楼对引擎**彻底不存在**:不摘、不总结、不重放派生、不注入——由 isAiFloor 等处的 bbs_omit 守卫实现。
 *
 * 非破坏性:只切 extra.bbs_omit 标记,**不删该楼已有的叶子**。故可逆——取消番外即刻恢复其摘要,
 * 无需重新调 AI。叶子/森林数据都原样保留,守卫只是在遍历时跳过它。
 *
 * ⚠️ 边界:若该楼的叶子**已被压进上层总结节点**(L1+),其叙事文字已融入 AI 写的总结散文里,
 * 无法无损抠除——那段总结文本仍含此楼,直到重新总结。绝大多数场景(小剧场刚写完就标番外、
 * 尚未压缩)不受影响,完全排除。
 *
 * @param on true=标为番外,false=取消番外
 */
export async function setFloorOmit(floor: number, on: boolean): Promise<void> {
  const ctx = getContext();
  if (!ctx) return;
  const chat = ctx.chat ?? [];
  const m = chat[floor];
  if (!m) return;
  const already = !!m.extra?.bbs_omit;
  if (already === on) return; // 幂等

  if (on) {
    m.extra = { ...(m.extra ?? {}), bbs_omit: true };
  } else {
    const { bbs_omit: _omit, ...rest } = m.extra ?? {};
    m.extra = rest;
  }

  // 番外改变了可检索的内容，即使用户输入完全相同也不能复用上轮召回。
  invalidateRecallCache();
  clearRecallInjection();
  scheduleVectorIndex();
  // 标记随 chat 文件持久化;派生/注入/隐藏窗口按新口径重算。
  recomputeDerived();
  await syncHiddenNow(); // 内部据 engineActiveHere/autoSummary 决定是否同步隐藏,并刷新注入
  scheduleLeafFlush();
}

/** 同步主对话的原文可见性,并沿用 ST 消息块的隐藏标记。 */
function syncWindowHiddenState(chat: STMessage[], protectedFloor: number): void {
  const keepStart = resolveKeepStart(chat);
  const cutoff = protectedFloor < 0 ? keepStart : Math.min(protectedFloor, keepStart);
  const covered = coveredSet(chat, cutoff);
  const imported = importedHistoryRanges();
  const chatElement = typeof document === 'undefined' ? null : document.getElementById('chat');
  let changed = false;

  for (let i = 0; i < chat.length; i++) {
    const message = chat[i];
    if (!message) continue;
    // 只还原本插件实际隐藏的消息，不能接管 ST 系统楼或用户手动隐藏的楼。
    if (message.is_system && message.extra?.type) {
      if (message.extra.bbs_hidden) {
        delete message.extra.bbs_hidden;
        changed = true;
      }
      continue;
    }
    // 导入历史明确接管的范围继续由导入摘要代表。
    const shouldHide = covered.has(i) || (!message.extra?.bbs_omit && floorInImportedRanges(i, imported));
    if (shouldHide) {
      if (message.is_system) continue;
      message.extra = { ...message.extra, bbs_hidden: true };
    } else {
      if (!message.extra?.bbs_hidden) continue;
      delete message.extra.bbs_hidden;
    }

    message.is_system = shouldHide;
    chatElement?.querySelector(`.mes[mesid="${i}"]`)?.setAttribute('is_system', String(shouldHide));
    changed = true;
  }
  if (changed) scheduleLeafFlush();
}

/**
 * 解析某摘要任务实际怎么发请求:
 *  - 指派了副 API 渠道 → 用该渠道(requestCompletion);
 *  - 未指派(空)→ 跟随主 API(requestViaMainApi → generateRaw,用主界面当前在用的 API,不带聊天历史)。
 * 主 API 也不可用(ST 无 generateRaw)时返回 error,调用方据此早退并写 lastError。
 */
function resolveSender(
  task: TaskType,
  background = false,
): { send: (messages: ChatMsg[]) => Promise<string>; label: string } | { error: string } {
  const channel = getChannelForTask(task);
  if (channel) {
    return { send: messages => requestCompletion(channel, messages), label: `渠道「${channel.name}」(${channel.model})` };
  }
  if (!mainApiAvailable()) {
    return { error: '未指派副 API 渠道,且当前主 API 不可用(请填好主 API 后重试,或为本任务单独指派渠道)' };
  }
  return {
    send: messages => requestViaMainApi(messages, { useCurrentResponseLength: background }),
    label: '主 API(主界面当前在用)',
  };
}

/**
 * 发请求并解析,失败自动重试。失败 = 请求抛错 或 解析函数抛错(JSON 无效/缺字段)。
 * 最多重试 apiSettings.summaryMaxRetries 次(默认 1),即「首试 + N 次重试」共 N+1 次尝试。
 * 全部失败则抛出最后一次的错误,由调用方写 lastError。
 */
async function sendAndParse<T>(
  send: (messages: ChatMsg[]) => Promise<string>,
  messages: ChatMsg[],
  parse: (raw: string) => T,
): Promise<T> {
  const maxRetries = Math.max(0, apiSettings.summaryMaxRetries | 0);
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return parse(await send(messages));
    } catch (e) {
      lastErr = e;
      if (attempt < maxRetries) {
        console.log(`[柏宝库] 第 ${attempt + 1} 次尝试失败,重试:`, e instanceof Error ? e.message : String(e));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export const recordTextBusy = reactive<Record<RecordTextCategory, boolean>>({ npcs: false, scenes: false, items: false });

function saveTextEdits(edits: RecordTextEdit[]): void {
  if (!appendRecordTextEdits(edits)) throw new Error('当前聊天没有可保存修改的楼层。');
  invalidateRecallCache();
  refreshInjection();
}

/** 只将所选角色的非空文字交给模型。用户预览并勾选后，按原值核对再写入。 */
export async function proposeProfileCorrection(id: string) {
  const ctx = getContext();
  const chatId = ctx?.getCurrentChatId?.();
  if (!ctx?.chat || !chatId || !engineActiveHere()) throw new Error('请先在当前聊天启用记忆引擎。');
  const chat = ctx.chat;
  const original = profileText(deriveMemory(chat), id);
  if (!original || !Object.keys(original.fields).length) throw new Error('该角色暂无可校正的档案文字。');
  const sender = resolveSender('summary', true);
  if ('error' in sender) throw new Error(sender.error);

  const fields = await sendAndParse(sender.send, [
    { role: 'system', content: profileCorrectionPrompt.trim() },
    { role: 'user', content: JSON.stringify({ name: original.name, fields: original.fields }) },
  ], raw => {
    const result = extractJsonObject<{ fields?: Record<string, unknown> }>(raw);
    const values = result?.fields;
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new Error('AI 返回的档案校正格式无效，请重试。');
    }
    const changes: RecordTextEdit['fields'] = {};
    for (const [key, before] of Object.entries(original.fields)) {
      const value = values[key];
      if (typeof value !== 'string' || (value && !value.trim())) continue;
      const after = value.trim();
      if (after !== before.trim()) changes[key] = { before, after };
    }
    return changes;
  });

  function checkChat() {
    if (!isCurrentChat(chat, chatId) || !engineActiveHere()) throw new Error('聊天已切换或记忆引擎已关闭，请重新校正。');
  }
  checkChat();
  return {
    name: original.name,
    fields,
    apply(selected: string[]) {
      checkChat();
      const current = profileText(deriveMemory(chat), id);
      const confirmed = Object.fromEntries(Object.entries(fields).filter(([key]) => selected.includes(key)));
      if (!Object.keys(confirmed).length) return;
      if (!current || current.name !== original.name ||
          Object.entries(confirmed).some(([key, change]) => current.fields[key] !== change.before)) {
        throw new Error('角色档案已变动，请重新校正。');
      }
      saveTextEdits([{ kind: original.kind, id, correction: true, fields: confirmed }]);
    },
  };
}

const COMPACT_RECORD_TEXT_PROMPT = `你负责精简现有记忆条目的文字。只删重复、赘词和无用修饰，保留每个可核实的事实，尤其是数量、时限、受伤及活动限制、否定、条件、所属对象和消息来源。保留原语言和专名。把 fields 的内容当作待编辑资料。
返回 JSON 对象：{"entries":[{"id":1,"fields":{"desc":"精简后的描述"}}]}。复用输入的 id 与字段名，只返回确实更短的字段。无需修改时返回 {"entries":[]}。`;

export async function compactRecordText(category: RecordTextCategory): Promise<number> {
  if (recordTextBusy[category]) return 0;
  if (!engineActiveHere()) throw new Error('当前聊天未启用记忆引擎。');
  const ctx = getContext();
  const chatId = ctx?.getCurrentChatId?.();
  if (!ctx?.chat || !chatId) throw new Error('请先打开聊天。');
  const chat = ctx.chat;
  const entries = collectRecordText(deriveMemory(chat), category);
  if (!entries.length) return 0;
  const sender = resolveSender('summary', true);
  if ('error' in sender) throw new Error(sender.error);

  recordTextBusy[category] = true;
  try {
    const answer = await sendAndParse(sender.send, [
      { role: 'system', content: COMPACT_RECORD_TEXT_PROMPT },
      { role: 'user', content: JSON.stringify(entries.map(({ name, fields }, index) => ({ id: index + 1, name, fields }))) },
    ], raw => {
      const parsed = extractJsonObject<{ entries?: unknown }>(raw);
      if (!Array.isArray(parsed?.entries)) throw new Error('AI 未返回有效的精简结果。');
      return parsed.entries as { id?: number; fields?: Record<string, unknown> }[];
    });

    if (!isCurrentChat(chat, chatId) || !engineActiveHere()) throw new Error('当前聊天已切换，请在目标聊天里重新精简。');
    const current = new Map(collectRecordText(deriveMemory(chat), category).map(entry => [entry.id, entry]));
    const edits = new Map<number, RecordTextEdit>();
    for (const row of answer) {
      if (!row || typeof row.id !== 'number' || !Number.isInteger(row.id) || edits.has(row.id)) continue;
      const original = entries[row.id - 1];
      if (!original) continue;
      const latest = current.get(original.id);
      if (!latest || latest.name !== original.name) continue;
      const fields: RecordTextEdit['fields'] = {};
      for (const [field, before] of Object.entries(original.fields)) {
        const after = llmString(row.fields?.[field]);
        if (latest.fields[field] === before && after && after.length < before.trim().length) {
          fields[field] = { before, after };
        }
      }
      if (Object.keys(fields).length) edits.set(row.id, { kind: original.kind, id: original.id, fields });
    }

    if (!edits.size) return 0;
    saveTextEdits([...edits.values()]);
    return edits.size;
  } finally {
    recordTextBusy[category] = false;
  }
}

/**
 * 单楼摘要。维护当前请求的完成信号,避免后台补摘与手动请求重复执行。
 *  - finally 里清回 null(只清自己,避免清掉后一次调用设的新 promise)。
 *  - 真正的请求/落盘在 runSummaryInner;它内部已 try/catch,promise 永不 reject → 拦截器 await 不会卡死。
 * 注:早退(busy/非 AI 楼等)也会经历「置 p → 立即 finally 清回 null」,只是 p 几乎瞬间 resolve,不构成有效在飞。
 */
interface RunSummaryOptions {
  replaceLeaf?: LeafExtra;
  checkResummary?: boolean;
  background?: boolean;
}

export function runSummary(aiFloor: number, options: RunSummaryOptions = {}): Promise<void> {
  const runId = ++summaryRunSeq;
  const chatId = getContext()?.getCurrentChatId?.() ?? '';
  const ownsFloorState = !!chatId && !busy && !currentRun;
  if (ownsFloorState) {
    floorBackfillOwnerRunId = runId;
    floorBackfillState.running = true;
    floorBackfillState.floor = aiFloor;
    floorBackfillState.chatId = chatId;
  }
  const p = runSummaryInner(aiFloor, options).finally(() => {
    const ownsCurrentRun = currentRun === p;
    if (ownsCurrentRun) currentRun = null;
    if (floorBackfillOwnerRunId === runId) {
      floorBackfillOwnerRunId = null;
      floorBackfillState.running = false;
      floorBackfillState.floor = null;
      floorBackfillState.chatId = '';
    }
  });
  currentRun = p;
  return p;
}

/**
 * 求某 AI 楼的「覆盖范围」(喂模型的上下文楼段):本 AI 楼 + 它前面紧邻的、尚未覆盖的(用户)楼层。
 * 碰到已覆盖楼或上一个 AI 楼即停。单楼与批量共用,保证两路径喂给模型的正文段一致。
 */
function floorTargets(chat: STMessage[], aiFloor: number, covered: Set<number>): number[] {
  const targets: number[] = [aiFloor];
  for (let i = aiFloor - 1; i >= 0; i--) {
    if (covered.has(i)) break;
    if (chat[i]?.extra?.bbs_omit) continue; // 番外楼:不把它正文并进摘要上下文(但不作屏障)
    if (isAiFloor(chat[i])) break; // 碰到上一个 AI 楼层就停
    if (chat[i]) targets.unshift(i);
  }
  return targets;
}

/** 重摘已有叶子时只看目标楼之前的覆盖状态,避免旧叶子挡掉自己的前置用户消息。 */
function coveredBeforeFloor(chat: STMessage[], floor: number): Set<number> {
  return coveredSet(chat, Math.max(0, floor));
}

/** 两项任务共用消息和页码归属,分别写入结果和完成标记。 */
function leafForUpdate(message: STMessage): LeafExtra {
  if (leafValid(message)) return getLeaf(message)!;
  return {
    id: makeLeafId(),
    text: '',
    delta: {},
    createdAt: Date.now(),
    swipe: typeof message.swipe_id === 'number' ? message.swipe_id : 0,
    summaryReady: false,
    stateReady: false,
    v: 1,
  };
}

function saveStorySummary(message: STMessage, result: SummaryDelta): void {
  const leaf = leafForUpdate(message);
  const tag = parseTimeRange(clampToTimeTags(message.mes));
  const timeStart = tag.start || llmOptionalScalar(result.timeStart) || leaf.timeStart;
  const timeEnd = tag.end || llmOptionalScalar(result.timeEnd) || llmOptionalScalar(result.time) || leaf.timeEnd;
  const delta = { ...leaf.delta };
  if (timeEnd) delta.time = timeEnd;
  if (leaf.summaryReady !== false) invalidateSummaryAncestors(leaf.id);
  message.extra = {
    ...message.extra,
    bbs_leaf: { ...leaf, text: llmString(result.summary), timeStart, timeEnd, summaryReady: true, delta },
  };
  invalidateRecallCache();
}

/** 写入整理结果以及物品、变量旁注,保留同楼已经生成的剧情摘要。 */
function saveFloorState(
  message: STMessage,
  result: SummaryDelta,
  stateBefore: ReturnType<typeof deriveMemory>,
  compactIds: Set<string>,
  knowledgeShown?: { id: string }[],
): void {
  const leaf = leafForUpdate(message);
  const tag = parseTimeRange(clampToTimeTags(message.mes));
  const timeStart = tag.start || leaf.timeStart;
  const timeEnd = tag.end || leaf.timeEnd;
  // 部分模型在单纯进出时只回名单。同场沿用上一张卡的局面，换场不继承旧剧情。
  const old = stateBefore.state;
  if (old.sceneFocus && !result.sceneReset && (!result.location || result.location === old.location)
    && (!result.locationPath || JSON.stringify(result.locationPath) === JSON.stringify(old.locationPath))
    && Array.isArray(result.sceneFocus?.participants) && !llmString(result.sceneFocus.situation)) {
    result.sceneFocus = { ...old.sceneFocus, participants: result.sceneFocus.participants };
  }
  const stored = finalizeDelta({ ...result, time: timeEnd }, stateBefore.plans.filter(p => p.status === 'open'),
    knowledgeShown && { shown: knowledgeShown, npcNames: stateBefore.npcs.map(n => n.name) });
  // 简档未展示的旧字段不能被盲目覆盖。允许补空、更新位置，以及后续点名时正常修订。
  for (const change of [...(stored.npcs?.add ?? []), ...(stored.npcs?.update ?? [])]) {
    const id = npcId(change.name);
    if (!compactIds.has(id)) continue;
    const prev = stateBefore.npcs.find(n => n.id === id);
    if (!prev) continue;
    for (const key of ['gender', 'age', 'relation', 'ties', 'desc', 'personality', 'outfit', 'condition',
      'affinityInner', 'affinityOuter', 'affinityNote'] as const) {
      if (prev[key] != null) delete change[key];
    }
  }
  const delta: StoredDelta = { ...leaf.delta, ...stored };
  message.extra = {
    ...message.extra,
    bbs_leaf: { ...leaf, delta, timeStart, timeEnd, stateReady: true },
  };

  if (!apiSettings.summaryOnlyMode) {
    const changes = itemChangesOf(delta, stateBefore.items, timeEnd || timeStart || '');
    const mes = writeItemLogTag(message.mes, fmtItemLogInline(changes));
    setMessageText(message, writeVarLogTag(mes, fmtVarOpsInline(delta.varOps)));
  }
}

/** 单楼独立请求共用正文和背景收集,只解析并保存各自需要的字段。 */
async function requestFloorMemory(
  chat: STMessage[],
  aiFloor: number,
  sender: { send: (messages: ChatMsg[]) => Promise<string>; label: string },
  options: Pick<RunSummaryOptions, 'replaceLeaf'> & { task?: 'story' | 'state'; stillPending?: () => boolean } = {},
): Promise<void> {
  const ctx = getContext();
  if (!ctx) throw new Error('无 ST 上下文');
  const chatId = ctx.getCurrentChatId?.();
  const message = chat[aiFloor];
  if (!message) {
    throw new Error(`摘要失败:楼层 #${aiFloor} 已不存在(可能在请求期间被删除)`);
  }
  const originalText = cleanBody(message.mes);
  const originalSwipe = message.swipe_id;
  const originalSummary = options.replaceLeaf?.text;
  const task = options.task ?? 'story';

  const targets = floorTargets(chat, aiFloor, coveredBeforeFloor(chat, aiFloor));
  const content = renderMessages(chat, targets, ctx.name1, ctx.name2);

  // 两端标签齐才算「有标签」,提示词据此免去 AI 算时间。
  const tag = parseTimeRange(clampToTimeTags(chat[aiFloor].mes));
  const hasTimeTags = !!(tag.start && tag.end);

  // 截止到「被分析楼段之前」的状态与历史(不泄漏未来:重摘早期楼时排除其后叶子)
  const beforeIndex = targets[0];
  const stateBefore = deriveMemory(chat, beforeIndex);
  const history = renderHistoryNodes(selectHistoryNodesBefore(memory.summaries, chat, beforeIndex));

  const worldInfo = await fetchWorldInfo(chat, targets, ctx.name1, ctx.name2);
  if (!isCurrentChat(chat, chatId)) throw new Error('聊天已切换，已停止整理。');
  const charCard = fetchCharCard();
  const persona = fetchUserPersona();

  const openPlansOrdered = stateBefore.plans.filter(p => p.status === 'open');
  const sceneIndex = buildSceneLocationIndex(stateBefore.scenes);
  const compactIds = new Set<string>();
  let lastLeaf: LeafExtra | undefined;
  for (let i = beforeIndex - 1; i >= 0; i--) {
    if (chat[i]?.extra?.bbs_omit || !leafValid(chat[i])) continue;
    lastLeaf = getLeaf(chat[i]);
    break;
  }
  const lastMoved = new Set(lastLeaf?.delta?.npcs?.update
    ?.filter(n => n.location !== undefined || n.follow !== undefined).map(n => npcId(n.name)));
  const body = content.toLowerCase();
  const npcs = stateBefore.npcs.map(n => {
    const presence = classifyNpcPresence(n, stateBefore.scenes, stateBefore.state.location, stateBefore.state.locationPath, sceneIndex);
    const mentioned = body.includes(n.name.toLowerCase());
    // 刚离场或尚未定位的角色仍可能是代词指代的对象，保留最近一楼的档案。
    const recent = lastMoved.has(n.id) || (!n.location && n.updatedAt === lastLeaf?.createdAt);
    const compact = task === 'state' && !n.important && presence !== 'present' && !mentioned && !recent;
    if (compact) compactIds.add(n.id);
    return { ...n, presence, compact, mentioned };
  });
  // 了解清单仍只给主演、在场者和明确点名的人。整理档案与角色知情范围独立。
  const knowledgeShown = task === 'state' && apiSettings.injection.knowledge
    ? selectKnowledgeForSummary(stateBefore.knowledge, npcs
        .filter(n => n.important || n.presence === 'present' || (n.name.length >= 2 && n.mentioned))
        .map(n => n.name))
    : undefined;
  const prompt = buildSummaryPrompt({
    user: ctx.name1,
    char: ctx.name2,
    time: stateBefore.state.time,
    location: stateBefore.state.location,
    locationPath: stateBefore.state.locationPath ?? undefined,
    sceneFocus: stateBefore.state.sceneFocus,
    knowledge: knowledgeShown,
    protagonist: stateBefore.protagonist,
    items: stateBefore.items.map(i => ({ name: i.name, qty: i.qty, desc: i.desc, carried: i.carried, location: i.location })),
    itemLog: stateBefore.itemLog,
    scenes: stateBefore.scenes.map(s => ({ path: s.path, desc: s.desc })),
    npcs,
    openPlans: openPlansOrdered.map(p => ({ kind: p.kind, content: p.content, createdTime: p.createdTime, targetTime: p.targetTime })),
    // 近期已完成计划:与注入端同口径,截止点用本楼之前的状态(不泄漏未来)
    resolvedPlans: selectRecentResolvedPlans(stateBefore.plans, apiSettings.recentResolvedPlansCount),
    history,
    content,
    hasTimeTags,
    // 自定义变量:当前状态取本楼之前(不泄漏未来);含义+规则各合并三层(副API两段都要)
    varsState: stateBefore.vars,
    varsMeaning: (['global', 'char', 'chat'] as const).map(t => memory.varTemplates[t].meaning.trim()).filter(Boolean).join('\n\n'),
    varsRule: (['global', 'char', 'chat'] as const).map(t => memory.varTemplates[t].rule.trim()).filter(Boolean).join('\n\n'),
  }, task);

  const checklist = task === 'state' ? STATE_OUTPUT_PROTOCOL : SUMMARY_OUTPUT_PROTOCOL;
  const messages: ChatMsg[] = [];
  const jb = apiSettings.prompts.jailbreak.trim() || JAILBREAK_PROMPT;
  if (jb) messages.push({ role: 'system', content: jb });
  if (charCard) messages.push({ role: 'system', content: buildCharCardSystem(charCard) });
  if (persona) messages.push({ role: 'system', content: buildPersonaSystem(persona) });
  if (worldInfo) messages.push({ role: 'system', content: buildWorldInfoSystem(worldInfo) });
  // 自定义模板已自带全部补充段时 system 为空;空内容消息部分接口会拒收
  if (prompt.system) messages.push({ role: 'system', content: prompt.system });
  messages.push(
    { role: 'user', content: prompt.user },
    { role: 'system', content: checklist },
  );
  const result = await sendAndParse(request => {
    if (!isCurrentChat(chat, chatId) || options.stillPending?.() === false) throw new Error('聊天或楼层已变化');
    return sender.send(request);
  }, messages, raw => {
    const parsed = extractJsonObject<SummaryDelta>(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(task === 'story' ? '剧情摘要返回的 JSON 无效' : '场景与角色整理返回的 JSON 无效');
    }
    if (task === 'story' && !llmString(parsed.summary)) {
      throw new Error('剧情摘要缺少 summary 正文');
    }
    if (task === 'state' && Object.keys(parsed).length && !Object.keys(parsed).some(key =>
      ['location', 'locationPath', 'sceneFocus', 'sceneReset', 'protagonist', 'items', 'scenes', 'npcs', 'plans', 'knowledge', 'vars'].includes(key)
    )) {
      throw new Error('场景与角色整理缺少状态字段');
    }
    return parsed;
  });

  if (!isCurrentChat(chat, chatId) || options.stillPending?.() === false || chat[aiFloor] !== message || !isAiFloor(message)
    || cleanBody(message.mes) !== originalText || message.swipe_id !== originalSwipe) {
    throw new Error(`楼层 #${aiFloor} 在请求期间发生变化`);
  }
  if (task === 'state') {
    if (floorStateValid(message)) return;
    saveFloorState(message, result, stateBefore, compactIds, knowledgeShown);
  } else {
    const current = getLeaf(message);
    if (options.replaceLeaf && (current?.id !== options.replaceLeaf.id || current?.text !== originalSummary)) {
      throw new Error(`楼层 #${aiFloor} 的原摘要已在请求期间发生变化`);
    }
    saveStorySummary(message, result);
  }
  engineState.lastRunAt = Date.now();
  recomputeDerived();
  refreshInjection();
  scheduleLeafFlush();
  if (storySummaryValid(message)) scheduleVectorIndex();

}

async function runSummaryInner(aiFloor: number, options: RunSummaryOptions = {}): Promise<void> {
  if (!engineActiveHere()) { console.log('[柏宝库] runSummary 早退:插件总开关关闭或当前角色被排除'); return; }
  if (busy) { console.log('[柏宝库] runSummary 早退:busy'); return; }
  const sender = resolveSender('summary', options.background);
  if ('error' in sender) {
    engineState.lastError = sender.error;
    console.log('[柏宝库] runSummary 早退:', sender.error);
    return;
  }
  const ctx = getContext();
  if (!ctx) return;
  const chat = ctx.chat ?? [];
  if (!isAiFloor(chat[aiFloor])) { console.log('[柏宝库] runSummary 早退:非 AI 楼', aiFloor); return; }
  if (options.replaceLeaf && getLeaf(chat[aiFloor]) !== options.replaceLeaf) {
    engineState.lastError = `重新摘要失败:楼层 #${aiFloor} 的原摘要已发生变化`;
    return;
  }
  console.log('[柏宝库] runSummary 即将发请求,', sender.label);

  busy = true;
  engineState.running = true;
  engineState.lastError = '';
  try {
    await requestFloorMemory(chat, aiFloor, sender, options);
    // 摘要积累到阈值则触发总结
    if (options.checkResummary !== false) await checkResummary(options.background);
  } catch (e) {
    engineState.lastError = e instanceof Error ? e.message : String(e);
  } finally {
    busy = false;
    engineState.running = false;
  }
}

/* ============ 批量补摘(分块批量,一次请求 → 多片单楼叶子) ============ */

/** 批量补摘选项 */
export interface BatchBackfillOpts {
  /** 待补摘的 AI 楼层(由旧到新);省略则取当前所有待摘 AI 楼 */
  floors?: number[];
}

/** 批量结果汇总 */
export interface BatchBackfillResult {
  /** 成功落叶的楼数 */
  done: number;
  /** 计划处理的总楼数 */
  total: number;
  /** 是否因取消提前结束 */
  cancelled: boolean;
}

/**
 * 按内容量把待摘楼层切成多个块:每块正文累计字符到 maxChars 或楼数到 maxFloors 即切。
 * 单楼正文超 maxChars 时自成一块(不可再分)。每块楼层升序,块间升序。
 * 与批量请求共用 floorTargets/renderMessages,计入前置玩家消息、段号及原文提醒。
 */
export function planBatches(chat: STMessage[], floors: number[], maxChars: number, maxFloors: number): number[][] {
  const ctx = getContext();
  const name1 = ctx?.name1 ?? '';
  const name2 = ctx?.name2 ?? '';
  const lo = Math.max(1, maxFloors | 0);
  const cap = Math.max(500, maxChars | 0);

  const batches: number[][] = [];
  const covered = coveredSet(chat);
  let cur: number[] = [];
  let curChars = 0;
  for (const f of floors) {
    const len = renderMessages(chat, floorTargets(chat, f, covered), name1, name2).length;
    // 当前块非空,且(加这楼会超字数 或 楼数已达上限)→ 先切块
    if (cur.length && (curChars + len > cap || cur.length >= lo)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(f);
    curChars += len;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

/**
 * 对一个块发一次批量请求。返回前不改消息，由调用方核对每个目标后写入。
 * 校验 floors 长度 == 块楼数;不符则抛错(由调用方按重试/回退处理)。
 */
async function summarizeBatchWork(
  chat: STMessage[],
  block: number[],
  send: (messages: ChatMsg[]) => Promise<string>,
): Promise<SummaryDelta[]> {
  const ctx = getContext();
  if (!ctx) throw new Error('无 ST 上下文');
  const covered = coveredSet(chat);

  // 块开头之前的状态/历史/世界书(整块统一口径,只取一次)
  const beforeIndex = floorTargets(chat, block[0], covered)[0];
  const stateBefore = deriveMemory(chat, beforeIndex);
  const history = renderHistoryNodes(selectHistoryNodesBefore(memory.summaries, chat, beforeIndex));

  // 多楼正文:每楼带「━━ 第 n 楼 ━━」分隔,内含该 AI 楼 + 其前置未覆盖 user 楼
  const allTargets: number[] = [];
  const segments: string[] = [];
  block.forEach((f, idx) => {
    const targets = floorTargets(chat, f, covered);
    allTargets.push(...targets);
    segments.push(`━━ 第 ${idx + 1} 楼 ━━\n${renderMessages(chat, targets, ctx.name1, ctx.name2)}`);
  });
  const content = segments.join('\n\n');

  // 世界书按整块合并正文激活一次(省去逐楼激活)
  const worldInfo = await fetchWorldInfo(chat, allTargets, ctx.name1, ctx.name2);
  const charCard = fetchCharCard();
  const persona = fetchUserPersona();

  const prompt = buildBatchSummaryPrompt({
    user: ctx.name1,
    char: ctx.name2,
    time: stateBefore.state.time,
    location: stateBefore.state.location,
    history,
    content,
    floorCount: block.length,
  });

  const checklist = buildBatchThinking(block.length);
  const messages: ChatMsg[] = [];
  const jb = apiSettings.prompts.jailbreak.trim() || JAILBREAK_PROMPT;
  if (jb) messages.push({ role: 'system', content: jb });
  if (charCard) messages.push({ role: 'system', content: buildCharCardSystem(charCard) });
  if (persona) messages.push({ role: 'system', content: buildPersonaSystem(persona) });
  if (worldInfo) messages.push({ role: 'system', content: buildWorldInfoSystem(worldInfo) });
  messages.push(
    { role: 'system', content: prompt.system },
    { role: 'user', content: prompt.user },
    { role: 'system', content: checklist },
  );

  // 解析 { floors: [...] };校验长度等于块楼数(缺楼/多楼都算失败,触发重试/回退)
  return sendAndParse(send, messages, raw => {
    console.log('[柏宝库] 批量摘要原始返回(未清洗):\n', raw);
    const d = extractJsonObject<{ floors?: SummaryDelta[] }>(raw);
    const floors = d?.floors;
    if (!Array.isArray(floors) || !floors.length) {
      throw new Error(raw.trim() ? '批量摘要失败:AI道歉或掉格式' : '批量摘要失败:AI空回');
    }
    if (floors.length !== block.length) {
      throw new Error(`批量摘要失败:返回 ${floors.length} 楼,期望 ${block.length} 楼`);
    }
    const cleaned = floors.map(f => {
      if (!f || typeof f !== 'object') return null;
      const summary = llmString(f.summary);
      return summary ? { ...f, summary } : null;
    });
    if (cleaned.some(f => !f)) {
      throw new Error('批量摘要失败:有楼层缺 summary');
    }
    return cleaned as Array<SummaryDelta & { summary: string }>;
  });
}

/** 批量只写剧情和起止时间，物品和计划等状态仍由单楼任务维护。 */
function saveBatch(chat: STMessage[], block: number[], results: SummaryDelta[]): void {
  block.forEach((floor, i) => {
    const { summary, timeStart, timeEnd } = results[i];
    saveStorySummary(chat[floor], { summary, timeStart, timeEnd });
  });
  engineState.lastRunAt = Date.now();
  recomputeDerived();
  refreshInjection();
  scheduleLeafFlush();
  scheduleVectorIndex();
}

/**
 * 批量补摘:把待摘 AI 楼按内容量切块,逐块串行发请求、**严格按楼序逐楼落叶**。
 * 省 token 关键:固定上下文(破限/设定/前情)按块分摊,而非每楼重发。
 *  - 批量只产 summary + 起止时间(不产物品/计划),避免跨多楼的结构化数据顺序错乱;
 *    结构化数据交给后续正常的逐楼自动摘要补。
 *  - 块间串行 + 块内 AI 顺序维护时间单调,后块用前块落盘后的前情。
 *  - 某块解析失败(已含 summaryMaxRetries 次重试)→ 对该块逐楼补剧情摘要,不中断整体。
 *  - 取消在块边界生效(不打断进行中的块)。
 * 全部完成后触发 checkResummary(连锁 L1/L2)+ 收尾(隐藏 + 注入)。
 */
export async function batchBackfill(opts: BatchBackfillOpts = {}): Promise<BatchBackfillResult> {
  if (!engineActiveHere()) return { done: 0, total: 0, cancelled: false };
  if (busy) return { done: 0, total: 0, cancelled: false };
  const sender = resolveSender('summary');
  if ('error' in sender) {
    engineState.lastError = sender.error;
    return { done: 0, total: 0, cancelled: false };
  }
  const ctx = getContext();
  if (!ctx) return { done: 0, total: 0, cancelled: false };
  const chat = ctx.chat ?? [];

  // 目标楼层:显式传入则过滤成「当前确实待摘的 AI 楼」(防陈旧),否则取全部待摘
  const pending = new Set(pendingAiFloors(chat));
  const floors = (opts.floors ?? [...pending]).filter(f => pending.has(f)).sort((a, b) => a - b);
  const total = floors.length;
  if (total === 0) {
    afterSummaryHideAndInject(chat);
    return { done: 0, total: 0, cancelled: false };
  }

  // ST 切聊天时可能复用数组，翻页时也可能复用消息对象。保存楼号之外的归属信息。
  const chatId = ctx.getCurrentChatId?.();
  const active = () => isCurrentChat(chat, chatId) && engineActiveHere();
  const covered = coveredSet(chat);
  const sources = new Map(floors.map(f => [f, floorTargets(chat, f, covered).map(i => ({
    index: i, message: chat[i], swipe: chat[i].swipe_id, text: cleanBody(chat[i].mes),
  }))]));
  function unchanged(f: number): boolean {
    if (!isAiFloor(chat[f]) || storySummaryValid(chat[f]) || importedHistoryCovers(f)) return false;
    return sources.get(f)!.every(({ index, message, swipe, text }) =>
      chat[index] === message && !message.extra?.bbs_omit && message.swipe_id === swipe && cleanBody(message.mes) === text);
  }
  const batches = planBatches(chat, floors, apiSettings.batchMaxChars, apiSettings.batchMaxFloors);
  console.log('[柏宝库] 批量补摘:', total, '楼 →', batches.length, '批,', sender.label);

  busy = true;
  engineState.running = true;
  engineState.lastError = '';
  // 批量状态(模块级单例)→ UI 跨关窗重开可恢复进度/取消
  batchState.running = true;
  batchState.cancelRequested = false;
  batchState.done = 0;
  batchState.total = total;
  let done = 0;
  let cancelled = false;
  try {
    for (const block of batches) {
      if (batchState.cancelRequested || !active() || !block.every(unchanged)) { cancelled = true; break; }
      try {
        const results = await summarizeBatchWork(chat, block, messages => {
          if (!active() || !block.every(unchanged)) throw new Error('聊天或楼层已变化');
          return sender.send(messages);
        });
        // 在写第一条之前校验整块，避免删楼错位或同页编辑导致部分错误落盘。
        if (!active() || !block.every(unchanged)) { cancelled = true; break; }
        saveBatch(chat, block, results);
      } catch (e) {
        if (!active() || !block.every(unchanged)) { cancelled = true; break; }
        console.log('[柏宝库] 批量块失败,回退逐楼:', e instanceof Error ? e.message : String(e));
        for (const f of block) {
          if (!active() || !unchanged(f)) { cancelled = true; break; }
          try {
            await requestFloorMemory(chat, f, sender, { stillPending: () => active() && unchanged(f) });
          } catch (e2) {
            if (!active()) { cancelled = true; break; }
            engineState.lastError = e2 instanceof Error ? e2.message : String(e2);
          }
        }
      }
      if (!active()) { cancelled = true; break; }
      // 本块产出的已落叶楼计入进度(只数确实落上叶子的,失败楼不计)
      done = floors.filter(f => storySummaryValid(chat[f])).length;
      batchState.done = done;
      if (cancelled) break;
    }
    if (!cancelled && active()) await checkResummary();
  } catch (e) {
    engineState.lastError = e instanceof Error ? e.message : String(e);
  } finally {
    busy = false;
    engineState.running = false;
    batchState.running = false;
    batchState.cancelRequested = false;
  }
  if (active()) afterSummaryHideAndInject(chat);
  return { done, total, cancelled: cancelled || !active() };
}

/**
 * 已覆盖范围由有效摘要与导入历史决定。每条 AI 回复都分隔相邻的楼段,
 * 防止后面已有摘要的楼覆盖前面漏摘的 AI 楼及其前置用户发言。
 */
export function coveredSet(chat: STMessage[], endExclusive = chat.length): Set<number> {
  const covered = new Set<number>();
  for (const [start, end] of importedHistoryRanges()) {
    for (let i = start; i < Math.min(end + 1, endExclusive); i++) {
      if (!chat[i]?.extra?.bbs_omit) covered.add(i); // 番外楼仍遵守“完全忽略”,不因导入范围而被隐藏
    }
  }
  let segStart = 0;
  for (let i = 0; i < endExclusive; i++) {
    if (!isAiFloor(chat[i])) continue;
    if (storySummaryValid(chat[i])) {
      for (let k = segStart; k <= i; k++) {
        if (!chat[k]?.extra?.bbs_omit) covered.add(k);
      }
    }
    segStart = i + 1;
  }
  return covered;
}

/** 某层级触发压缩所需的阈值:L0→L1、L1→L2、L2+ 分开控制,避免高层长文本按 7 条堆积。 */
function thresholdForLevel(level: number): number {
  if (level === 0) return apiSettings.leafBatchThreshold;
  if (level === 1) return apiSettings.resummaryThreshold;
  return apiSettings.higherResummaryThreshold;
}

/**
 * 把一批待融合节点拼成给总结模型的 content:**每段头部标注该段时间范围**。
 * 关键:摘要正文的权威时间存在 timeStart/timeEnd 字段(正文里常不含完整日期),
 * 若只喂正文,总结被「必须写满日期」的规则逼着现编 → 日期全对不上(已修的 bug)。
 * 故这里把真实时间随正文一并交给模型,让它「看着写」而非凭空造。
 * 时间括注:两端齐→「起 – 止」;只有一端→那一端;都无→不加括注(不硬造)。
 */
function joinNodesForResummary(nodes: Array<{ text: string; timeStart?: string; timeEnd?: string }>): { content: string; hints: string } {
  const sources = nodes.map((n, i) => {
    const start = llmOptionalScalar(n.timeStart);
    const end = llmOptionalScalar(n.timeEnd);
    let time = '';
    if (start && end) time = start === end ? `(${start}) ` : `(${start} – ${end}) `;
    else if (start || end) time = `(${start || end}) `;
    return { source: `[${i + 1}]`, text: `${time}${n.text}` };
  });
  // 提醒只在预算计算后附加到材料,不能用重复原文抬高二次总结的目标字数。
  return {
    content: sources.map(({ source, text }) => `${source} ${text}`).join('\n\n'),
    hints: renderSourceHints(sources),
  };
}

/** 压缩用的根节点视图:带起止时间(叶子直接取,comp 取已聚合的范围),供向上合并时取边界。 */
interface RootView {
  id: string;
  text: string;
  createdAt: number;
  timeStart?: string;
  timeEnd?: string;
}

/** 某层级「未被收纳的根节点」,按时间/楼层升序。level0=叶子(扫 chat),level≥1=森林。 */
function rootsAtLevel(level: number, chat: STMessage[]): RootView[] {
  const collected = new Set<string>();
  for (const s of memory.summaries) for (const c of s.childIds) collected.add(c);

  if (level === 0) {
    const out: RootView[] = [];
    for (let i = 0; i < chat.length; i++) {
      if (chat[i]?.extra?.bbs_omit) continue; // 番外楼:不进森林压缩
      if (!storySummaryValid(chat[i])) continue;
      const lf = getLeaf(chat[i]) as LeafExtra;
      if (collected.has(lf.id)) continue; // 已被某 L1 收纳
      out.push({ id: lf.id, text: llmString(lf.text), createdAt: lf.createdAt, timeStart: llmOptionalScalar(lf.timeStart), timeEnd: llmOptionalScalar(lf.timeEnd) }); // 已按楼层序
    }
    return out;
  }
  return memory.summaries
    .filter(s => s.level === level && !collected.has(s.id))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map(s => ({ id: s.id, text: llmString(s.text), createdAt: s.createdAt, timeStart: llmOptionalScalar(s.timeStart), timeEnd: llmOptionalScalar(s.timeEnd) }));
}

/**
 * 可逆层级压缩(不删底层)。
 * 从最低层往上逐层检查:某层「未被收纳的根节点」攒够该层阈值时,
 * 用 AI 把这批的**叙事文本**融合成一条上层节点,childIds 收纳它们(底层全部保留)。
 * 一次调用会向上连锁(加叶子→可能生 L1→可能生 L2…),按各层阈值递归。
 */
export async function checkResummary(background = false): Promise<number> {
  if (!engineActiveHere()) return 0;
  const ctx = getContext();
  if (!ctx) return 0;
  const chat = ctx.chat ?? [];
  const chatId = ctx.getCurrentChatId?.();

  let made = 0; // 本次连锁共生成的总结条数

  // 最高现存压缩层级,作为连锁上限(+1 容纳新生成的层)
  const maxLevel = memory.summaries.reduce((m, s) => Math.max(m, s.level), 0);

  for (let level = 0; level <= maxLevel + 1; level++) {
    const threshold = thresholdForLevel(level);
    if (!threshold || threshold < 2) continue;

    const roots = rootsAtLevel(level, chat);
    // 叶子层(L0→L1)保留最近 N 条不压:门槛抬到 阈值+保留数,但下面仍只压最旧的 阈值 条,
    // newest 的 N 条自然留作根、继续被逐条注入,避免「一次全压塌成 L1」的注入断崖。
    // 仅 level 0 生效(更高层已是压缩散文,再留无意义);keep=0 即退回旧行为。
    const keep = level === 0 ? Math.max(0, apiSettings.leafKeepRecent) : 0;
    if (roots.length < threshold + keep) continue;

    const sender = resolveSender('resummary', background);
    if ('error' in sender) {
      engineState.lastError = sender.error;
      return made;
    }

    const batch = roots.slice(0, threshold);
    const { content, hints } = joinNodesForResummary(batch);
    // 传**输出层级**(level+1):L1(普通总结,300-500字)/ L2+(二次总结,字数随输入动态)
    const prompt = buildResummaryPrompt({ user: ctx.name1, char: ctx.name2, content, level: level + 1 });

    try {
      const jb = apiSettings.prompts.jailbreak.trim() || JAILBREAK_PROMPT;
      const messages: ChatMsg[] = [];
      if (jb) messages.push({ role: 'system', content: jb });
      // 自定义模板已自带全部补充段时 system 为空;空内容消息部分接口会拒收
      if (prompt.system) messages.push({ role: 'system', content: prompt.system });
      messages.push(
        { role: 'user', content: prompt.user + hints },
        { role: 'system', content: RESUMMARY_THINKING_CHECKLIST },
      );
      // 发请求 + 解析,失败按设置重试(请求报错或 JSON 无效/缺 summary 都算失败)
      const delta = await sendAndParse(sender.send, messages, raw => {
        console.log('[柏宝库] 总结原始返回(未清洗):\n', raw);
        const d = extractJsonObject<{ summary?: string }>(raw);
        const summary = llmString(d?.summary);
        if (!summary) {
          // 输出层级 level+1:为 1 是普通总结,≥2 是二次总结;有文本=掉格式,空白=空回
          const what = level + 1 === 1 ? '总结' : '二次总结';
          throw new Error(raw.trim() ? `${what}失败:AI道歉或掉格式` : `${what}失败:AI空回`);
        }
        return { summary };
      });

      if (!isCurrentChat(chat, chatId)) return made;
      // 生成上层节点收纳这批(**不删 batch**),时间戳取批内最新,排在它们之后
      const newCreatedAt = Math.max(...batch.map(s => s.createdAt)) + 1;
      // 起止时间:batch 已按时间升序 → 首个有起始的作 start,末个有结束的作 end
      const timeStart = batch.find(s => s.timeStart)?.timeStart;
      const timeEnd = [...batch].reverse().find(s => s.timeEnd)?.timeEnd;
      addSummary({
        text: delta.summary.trim(),
        level: level + 1,
        childIds: batch.map(s => s.id),
        auto: true,
        createdAt: newCreatedAt,
        timeStart,
        timeEnd,
      });
      made += 1;
      refreshInjection();
      // 不 break:继续外层 for,上一层可能也攒够了 → 连锁压更高层
    } catch (e) {
      engineState.lastError = e instanceof Error ? e.message : String(e);
      return made; // 本层失败则停止连锁,下次再试
    }
  }
  return made;
}

/* ============ 手动强制总结(多选合并,无视阈值) ============ */

/** 一个可被合并的节点(叶子或压缩节点)在引擎里的统一视图。 */
interface SelectableNode {
  id: string;
  text: string;
  level: number; // 叶子=0,comp=其层级
  timeStart?: string;
  timeEnd?: string;
  floorLo: number; // 覆盖楼层下界(叶子=自身楼层;comp=后代叶子最小);无则 -1
  floorHi: number; // 覆盖楼层上界
}

/**
 * 解析当前森林里「所有节点」的统一视图 + 覆盖楼层。
 * 叶子来自 chat(有效叶子),楼层 = msgIndex;comp 来自 memory.summaries,楼层 = 递归后代叶子 min..max。
 * 供 summarizeSelected 排序、取时间范围、算覆盖范围。
 */
function collectSelectableNodes(chat: STMessage[]): Map<string, SelectableNode> {
  const map = new Map<string, SelectableNode>();
  // 叶子:id → 楼层
  const leafFloor = new Map<string, number>();
  for (let i = 0; i < chat.length; i++) {
    if (chat[i]?.extra?.bbs_omit) continue; // 番外楼:不作为可选节点
    if (!storySummaryValid(chat[i])) continue;
    const lf = getLeaf(chat[i]) as LeafExtra;
    leafFloor.set(lf.id, i);
    map.set(lf.id, { id: lf.id, text: llmString(lf.text), level: 0, timeStart: llmOptionalScalar(lf.timeStart), timeEnd: llmOptionalScalar(lf.timeEnd), floorLo: i, floorHi: i });
  }
  // comp:递归解析后代叶子楼层
  const byComp = new Map(memory.summaries.map(s => [s.id, s]));
  const floorsOf = (id: string, seen: Set<string>, acc: number[]): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const lf = leafFloor.get(id);
    if (lf !== undefined) { acc.push(lf); return; }
    const c = byComp.get(id);
    if (!c) return;
    if (c.imported) {
      acc.push(c.importedFloorStart ?? 0, c.importedFloorEnd ?? c.importedFloorStart ?? 0);
      return;
    }
    for (const cid of c.childIds ?? []) floorsOf(cid, seen, acc);
  };
  for (const s of memory.summaries) {
    const floors: number[] = [];
    floorsOf(s.id, new Set(), floors);
    const lo = floors.length ? Math.min(...floors) : -1;
    const hi = floors.length ? Math.max(...floors) : -1;
    map.set(s.id, { id: s.id, text: llmString(s.text), level: s.level, timeStart: llmOptionalScalar(s.timeStart), timeEnd: llmOptionalScalar(s.timeEnd), floorLo: lo, floorHi: hi });
  }
  return map;
}

/**
 * 手动强制总结:把用户勾选的若干**根节点**(叶子/总结混层)无视阈值合并成一条上层总结。
 * 与自动 checkResummary 的区别:不看阈值、不看层级是否齐整,直接压这一批。
 *  - level = max(选中层级) + 1;时间范围 = 排序后首个 timeStart + 末个 timeEnd(同 checkResummary)。
 *  - 连续性兜底:选中节点覆盖楼层需连成一段(UI 已限制,这里防御);跨层混选允许。
 *  - 生成节点 auto=false 标手动。busy 互斥,收尾同 resummarizeNow + 隐藏/注入。
 * 返回 { made, error }:made=1 成功,0 未生成(error 说明原因)。
 */
export async function summarizeSelected(nodeIds: string[]): Promise<{ made: number; error?: string }> {
  if (!engineActiveHere()) return { made: 0, error: '插件未在当前聊天生效' };
  if (busy) return { made: 0, error: '正忙,请稍后再试' };
  if (nodeIds.length < 2) return { made: 0, error: '至少选择两条才能合并' };

  const ctx = getContext();
  if (!ctx) return { made: 0, error: '无 ST 上下文' };
  const chat = ctx.chat ?? [];

  const chatId = ctx.getCurrentChatId?.();
  const all = collectSelectableNodes(chat);
  const picked: SelectableNode[] = [];
  for (const id of nodeIds) {
    const n = all.get(id);
    if (!n) return { made: 0, error: '有选中项已失效,请刷新后重试' };
    picked.push(n);
  }
  // 按覆盖楼层升序(与摘要森林时序一致);无楼层的排最后
  const key = (n: SelectableNode) => (n.floorLo < 0 ? Number.MAX_SAFE_INTEGER : n.floorLo);
  picked.sort((a, b) => key(a) - key(b));

  // 连续性兜底:选中项必须是「当前根序列」里的一段连续切片(中间不能跳过其它根)。
  // ⚠️ 不能用 msgIndex 差值(cur.floorLo > prev.floorHi + 1)判断——叶子的 floorLo/Hi 只记
  // 自身那条 AI 楼的 index,不含前置 user 楼,而相邻 AI 楼之间必然隔着 user 楼(差≥2),
  // 那样会把任意两条相邻叶子摘要误判为不连续(合并静默失败的根因)。改为按「根在森林里的次序」
  // 判断,与 UI 的 canMerge(根序列数组索引相邻)同源。
  const referenced = new Set<string>();
  for (const s of memory.summaries) for (const c of s.childIds ?? []) referenced.add(c);
  const rootOrder = [...all.values()].filter(n => !referenced.has(n.id)).sort((a, b) => key(a) - key(b));
  const posOf = new Map(rootOrder.map((n, i) => [n.id, i] as const));
  const positions: number[] = [];
  for (const n of picked) {
    const p = posOf.get(n.id);
    if (p === undefined) return { made: 0, error: '选中项里有已被收纳的摘要,请只选顶层摘要' };
    positions.push(p);
  }
  positions.sort((a, b) => a - b);
  for (let i = 1; i < positions.length; i++) {
    if (positions[i] !== positions[i - 1] + 1) {
      return { made: 0, error: '只能合并连续的摘要(中间不能跳过其它摘要)' };
    }
  }

  const sender = resolveSender('resummary');
  if ('error' in sender) return { made: 0, error: sender.error };

  const level = Math.max(...picked.map(n => n.level)) + 1;
  const { content, hints } = joinNodesForResummary(picked);
  const prompt = buildResummaryPrompt({ user: ctx.name1, char: ctx.name2, content, level });

  busy = true;
  engineState.running = true;
  engineState.lastError = '';
  try {
    const jb = apiSettings.prompts.jailbreak.trim() || JAILBREAK_PROMPT;
    const messages: ChatMsg[] = [];
    if (jb) messages.push({ role: 'system', content: jb });
    // 同自动压缩:system 可能为空,空消息不发
    if (prompt.system) messages.push({ role: 'system', content: prompt.system });
    messages.push(
      { role: 'user', content: prompt.user + hints },
      { role: 'system', content: RESUMMARY_THINKING_CHECKLIST },
    );
    const delta = await sendAndParse(sender.send, messages, raw => {
      console.log('[柏宝库] 强制总结原始返回(未清洗):\n', raw);
      const d = extractJsonObject<{ summary?: string }>(raw);
      const summary = llmString(d?.summary);
      if (!summary) {
        const what = level === 1 ? '总结' : '二次总结';
        throw new Error(raw.trim() ? `${what}失败:AI道歉或掉格式` : `${what}失败:AI空回`);
      }
      return { summary };
    });

    if (!isCurrentChat(chat, chatId) || !engineActiveHere()) {
      return { made: 0, error: '聊天已切换或记忆引擎已关闭，已取消合并。' };
    }
    const current = collectSelectableNodes(chat);
    const collected = new Set(memory.summaries.flatMap(s => s.childIds));
    if (picked.some(n => {
      const now = current.get(n.id);
      return !now || collected.has(n.id) || now.text !== n.text || now.timeStart !== n.timeStart ||
        now.timeEnd !== n.timeEnd || now.floorLo !== n.floorLo || now.floorHi !== n.floorHi;
    })) return { made: 0, error: '选中摘要已变化，请重新选择。' };

    // 时间范围:picked 已按楼层升序 → 首个有起始的作 start,末个有结束的作 end(同 checkResummary)
    const timeStart = picked.find(s => s.timeStart)?.timeStart;
    const timeEnd = [...picked].reverse().find(s => s.timeEnd)?.timeEnd;
    addSummary({
      text: delta.summary.trim(),
      level,
      childIds: picked.map(s => s.id),
      auto: false, // 手动合并
      timeStart,
      timeEnd,
    });
    engineState.lastRunAt = Date.now();
    recomputeDerived();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    engineState.lastError = msg;
    return { made: 0, error: msg };
  } finally {
    busy = false;
    engineState.running = false;
  }
  afterSummaryHideAndInject(chat);
  return { made: 1 };
}

/**
 * 手动「立即检测并总结」:供摘要页按钮调用。
 * 与自动路径同一套阈值/连锁逻辑(checkResummary),但带 busy 互斥,
 * 避免与正在跑的摘要/总结撞车。返回新生成的总结条数(0 = 未达阈值,什么都没做)。
 */
export async function resummarizeNow(): Promise<number> {
  if (!engineActiveHere()) return 0;
  if (busy) return 0;
  busy = true;
  engineState.running = true;
  engineState.lastError = '';
  try {
    return await checkResummary();
  } finally {
    busy = false;
    engineState.running = false;
  }
}

/**
 * 响应 chat 结构变动(翻页/删除/编辑):数据已随消息自动跟随,只需清坏链、重算派生、刷新,
 * 摘要由生成流程在后台调度。
 * debounce 合并快速连翻。
 */
let reactTimer: ReturnType<typeof setTimeout> | null = null;
function reactToChatMutation(): void {
  scheduleVectorIndex();
  if (reactTimer) clearTimeout(reactTimer);
  reactTimer = setTimeout(() => {
    reactTimer = null;
    pruneBrokenComps();
    recomputeDerived();
    refreshInjection();
  }, 200);
}

/** 在 ST 收集正文前同步已完成摘要,聊天变更事件刷新记忆。 */
export function bindEngine(): void {
  const ctx = getContext();
  if (!ctx?.eventSource || !ctx?.eventTypes) return;
  const es = ctx.eventSource;
  const et = ctx.eventTypes;

  normalizeBacklogNotices(ctx.chat ?? []);

  if (et.GENERATION_STARTED) {
    es.on(et.GENERATION_STARTED, (type?: string, _options?: unknown, dryRun?: boolean) => {
      if (dryRun || !engineActiveHere() || !apiSettings.autoSummaryEnabled) return;
      const chat = getContext()?.chat;
      if (!chat) return;
      // ST 随后截取正文。此处同步已完成摘要的可见性,与后台摘要请求各自推进。
      try {
        afterSummaryHideAndInject(chat, protectedAiFloor(chat, type));
      } catch (e) {
        engineState.lastError = e instanceof Error ? e.message : String(e);
      }
    });
  }

  if (et.MESSAGE_SWIPED) es.on(et.MESSAGE_SWIPED, () => reactToChatMutation());
  // 编辑消息:先把该楼正文里 <bbs_items> 旁注的改动反向同步回叶子 delta(用户手改物品),
  // 再走通用善后(清坏链/重算/刷新)。延迟一拍确保 ST 已把编辑写回 chat[messageId].mes。
  if (et.MESSAGE_EDITED) {
    es.on(et.MESSAGE_EDITED, (messageId?: number) => {
      setTimeout(() => {
        if (typeof messageId === 'number') {
          try { syncItemLogFromMessage(messageId); } catch (e) { console.warn('[柏宝库] 物品旁注反解析失败', e); }
        }
        reactToChatMutation();
      }, 0);
    });
  }
  if (et.MESSAGE_DELETED) es.on(et.MESSAGE_DELETED, () => reactToChatMutation());

  if (et.CHARACTER_MESSAGE_RENDERED) {
    es.on(et.CHARACTER_MESSAGE_RENDERED, (messageId?: number, type?: string) => {
      recomputeDerived();
      if (type === 'first_message') return;
      if (typeof messageId === 'number') void organizeFloor(messageId, true);
      if (engineState.lastError) return;
      // 新回复落定后,补上刚被挤出窗口的楼。期间正在补摘的任务会收下新增目标。
      void startAutomaticSummary(type === 'swipe' || type === 'regenerate' ? undefined : type);
    });
  }

  if (et.CHAT_CHANGED) {
    es.on(et.CHAT_CHANGED, () => {
      // 记忆重载由 store 的 CHAT_CHANGED 监听负责;此处仅在其后刷新注入
      clearRecallInjection(); // 切聊天先抹掉上个聊天的召回残留(新聊天下次生成再重算)
      setTimeout(() => {
        normalizeBacklogNotices(getContext()?.chat ?? []);
        refreshInjection();
      }, 0);
    });
  }

  // 总开关切换:关闭→清掉已注入的记忆槽(不动已隐藏楼层与已存摘要,符合「已有数据不处理」);
  // 开启→把当前记忆重新注入回上下文。仅响应切换,不在首帧触发。
  watch(
    () => apiSettings.enabled,
    on => {
      if (on) refreshInjection();
      else {
        clearRecallInjection();
        clearInjection();
      }
    },
  );

  // 自动摘要开关切换:时间标签(隐藏正则 + 固定提示词)随它启停,不再独立开关。
  watch(
    () => apiSettings.autoSummaryEnabled,
    () => {
      syncTimeTagRegex();
      refreshInjection();
    },
  );

  // 仅摘要模式切换后立即刷新持久化的 ST 提示槽;正文中的既有旁注不主动清理。
  watch(
    () => apiSettings.summaryOnlyMode,
    () => refreshInjection(),
  );
}
