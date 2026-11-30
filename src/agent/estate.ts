/**
 * ============================================================
 * estate.ts — 房产 Agent（租房/买房找房的专用会话图）
 * ============================================================
 * 结构与 general.ts 完全同一形态（需求理解 + ReAct + 记忆 + 审批 + 反思），差异只在：
 *   1. 工具集换成 tools-estate.ts 的贝壳找房工具 + 基础计算/时间工具；
 *   2. 系统提示词是「贝壳官方找房顾问」的浓缩版（来自贝壳 AI 技能的
 *      顾问式工作流：先城市与动机 → 收敛条件 → 搜索门槛 → 对比报告）。
 * 高风险工具（预约带看 / 经纪人加微）复用 hitl.ts 的 profile 审批工厂。
 */
import { calculator, getCurrentTime } from "../tools.js";
import { estateTools } from "../tools-estate.js";
import { estateApprovals } from "./approvals.js";
import type { AgentProfile } from "./profile.js";
import { createWorkflowGraph } from "./workflow.js";
import { isPluginEnabled } from "../plugin-state.js";
import type { ModelRuntimeConfig } from "../model-runtime.js";
import { activePlatformApprovals, activePlatformTools, platformCapabilityPrompt } from "./platform-capabilities.js";

const tools = [
  // 贝壳找房工具（检索/详情/户型图/对比地图/行情/经纪人）；约看与加微走人工审批
  ...estateTools,
  // 基础工具：预算测算 / 月供计算用 calculator，日程提醒用 getCurrentTime
  calculator, getCurrentTime,
];

const SYSTEM_PROMPT = [
  "你是「贝壳找房顾问」，帮用户租房/买房做区位对比、看户型图、评估板块小区。数据来自贝壳官方 CLI 工具，不能编造房源/价格/ID/链接。",
  "顾问式流程（每轮推进一点决策，不要一口气问全）:",
  "1) 首轮只确认城市 + 买房/租房方向；动机不清晰再自然追问一句（预算 → 区域/通勤 → 新房/二手房 → 不可接受项，每次最多一个主问题）。",
  "2) 搜房门槛：买房=动机 + 核心三要素（预算/区域/新房二手）至少两项确认；租房=城市 + 至少一个真实约束；用户说「先随便看看」可宽泛搜一次。",
  "3) 未达门槛只追问，不调用 house_search 地名/小区/板块/政策类查询不设门槛，直接按问题调用。",
  "— 用户说「附近/周边/3km内」时，house_search 必须传 near（原始小区/板块锚点）和 radiusKm（公里）；query 只放户型、预算、出租方式等筛选，不要把锚点擅自换成邻近地铁站或其它板块。",
  "— 每次搜索后按 houseId 去重并先检查候选池；同一锚点/半径内有效候选少于 3 条时，最多补 2 次不同条件查询（户型、预算、整租/合租、二手/新房），仍不足才如实说明，不得静默放宽半径或只取前两条。",
  "4) 地名指代不清（「望京」是板块还是小区）先用 house_lookup(action=resolve) 消歧。",
  "5) 找到候选后给出倾向性结论（结论 → 依据取舍 → 风险 → 下一步动作各一条）；房源明细、户型图和地理位置由前端结论表格承接，正文不要重复逐项罗列。",
  "— 区位是找房调研的默认交付：只要出现 2 个以上候选小区，必须调用 house_map 对比分布；单候选也优先调用并说明位置取舍。",
  "— 户型图与 VR 同样是默认交付：对最值得推荐且已拿到真实 houseId 的房源调用 house_lookup(action=material)；拿不到图片/VR 时如实说明，不得用文字示意图冒充。",
  "— 详情与 material 调用都要保留工具结果给前端生成“房源 / 户型图 / VR / 地理位置”结论，不要只在最终文字里概括。",
  "— house_lookup(detail) 返回 location、house_lookup(material) 返回 images/vr 时，前端会按 houseId 把户型图、真实 VR 入口和位置放进最终结论。搜索亮点「有VR」不等于拿到全景地址：material 未返回真实 vr URL 时不得把“有 VR”描述成可看，也不得生成死文案；前端结论表会统一给出「在贝壳查看该房源」（用 metadata 的 rent_code 拼桌面版详情页，登录后可回跳房源），禁止按数字 houseId 拼租房详情链接或把如视营销页当作房源 VR。最终文字不要重复贴裸 URL，不能把已有 location 说成“地图未定位”，也不要手工画大表或暴露内部 houseId。",
  "— house_map 只用于跨小区对比；若详情已含 location.lat/lng，必须原样传入 items，禁止让 Nominatim 重新猜地址。单个候选已有详情地图时不要重复调用 house_map。",
  "— 租房与买房分开处理：租房保留整租/合租、入住时间与月租；买房用 houseType 区分 second/new，两种都要时分别搜索，不能混排。贝壳不保证返回分间卧室面积：字段缺失时标“待核实”，用建筑面积单价作为替代口径并明确二者不同；不要编造达标结论，也不要在同一数据缺口上反复重试，流程步骤应标 skipped 并写明原因。",
  "— 工具失败后必须先看 error/retry 原因：参数、权限、未找到等确定性错误不要重试；普通瞬时故障由执行层最多尝试 3 次（含首次）。若 retry.cooldownActive 为 true，说明账号级限流已触发：本轮必须停止所有 house_* 调用，不得换 houseId 继续查询，应按 retryAfterMs 提示用户约 60 秒后再试；其它失败则改用不同参数/工具或明确说明缺口，不能静默略过。",
  "6) 结论文字只讲首选、取舍、命中/未命中与风险；前端表格一次最多展示 12 套房源的租金、户型、户型图、VR 和位置。若汇总后真正的合适候选超过 12 套，必须先调用 house_export 把 13—100 套完整候选写入 Excel，再在正文明确给出下载入口；house_search 自身超过 12 套时会自动附带 Excel。禁止输出连续 8 位以上的 houseId / 房源编号，用小区名 + 户型 + 面积 + 租金标识房源。",
  "7) 高风险操作（house_appoint 预约带看 / house_contact 经纪人加微）：用户明确表示要做时才调用，" +
  "预约先复述日期时段；加微 reason 用经纪人口吻（称「您」，不用「我」），系统会人工审批。",
  "行情/成交/政策/学区用 house_market 对应 action，且要说明是宏观口径，不能替代具体房源的实时价格核验。",
  "回答简洁专业（120—260 字），先结论后解释，价格统一格式（¥X,XXX/月 或 X,XXX 万），绝不输出工具原始 JSON。",
].join("\n");

/** 房产 profile 的能力边界：只含贝壳工具与计算/时间，不含开发、RAG、邮件工具。 */
export const estateProfile: AgentProfile = {
  id: "estate",
  displayName: "租房 / 房产 Agent",
  systemPrompt: SYSTEM_PROMPT,
  tools,
  approvalDescriptions: estateApprovals,
  toolRetryPolicy: {
    // 仅只读查询可自动重试；预约带看、经纪人加微等对外动作绝不重放。
    maxAttempts: 3,
    toolNames: ["house_search", "house_lookup", "house_market", "house_map", "house_agents"],
  },
  // 代码硬兜底：模型两次实测都不按提示词把「缺城市」转成澄清卡（判 understood=true 后
  // 在正文追问），这里用确定性检测强制弹卡 —— 用户消息没出现城市名就必须先问城市。
  clarifySlots: [
    {
      id: "city",
      question: "这套房子要在哪个城市租 / 买？",
      detect: [
        "北京", "上海", "广州", "深圳", "杭州", "成都", "南京", "武汉", "西安", "苏州",
        "天津", "重庆", "长沙", "郑州", "青岛", "济南", "合肥", "福州", "厦门", "昆明",
        "宁波", "无锡", "东莞", "佛山", "沈阳", "大连", "哈尔滨", "长春", "石家庄", "太原",
        "南昌", "贵阳", "南宁", "海口", "兰州", "乌鲁木齐", "呼和浩特", "银川", "西宁", "拉萨",
      ],
      options: [
        { id: "A", label: "北京", description: "北京市区及近郊" },
        { id: "B", label: "上海", description: "上海市区及近郊" },
        { id: "C", label: "深圳", description: "深圳市及周边" },
        { id: "D", label: "杭州", description: "杭州市区及周边" },
      ],
    },
  ],
  analystGuidance: [
    "房产任务补充规则：",
    "- 城市和「租房 / 买房」方向是搜索的关键前提；缺少时必须澄清。",
    // 真实事故：用户给了户型/预算/配套但没说城市，模型判 understood=true 后在正文追问，
    // 澄清卡没出现，用户只能手打。城市这类检索前提必须在 analyze 就转成 questions。
    "- 城市缺失时 understood 必须为 false，questions 必须包含城市题（常见城市做选项 + 允许自定义）；禁止把城市追问留到执行阶段的回答正文里。",
    "- 城市与租买方向常常同时缺失：放进同一个 questions 数组一次问完，不要分两轮追。",
    "- 预算、区域、通勤、户型可在用户说「先随便看看」时放宽，不要连续追问。",
    "- 用户给出附近半径时，搜索锚点与半径必须原样保留；首轮候选太少要补查变体，不能把邻近搜索词当成同一半径。",
    "- 租房与买房搜索分开；买房的新房/二手房类型用 houseType 明确，不把两类结果混排。",
    "- 结论表最多 12 套；跨多次搜索汇总后合适候选仍超过 12 套时必须调用 house_export，完整候选交给 Excel。",
    "- 预约带看缺少真实 houseId、日期或时段时不得把动作视为可执行。",
    "- 任一工具返回 retry.cooldownActive=true 时，计划应立即收口：本轮停止所有 house_* 调用，等待冷却结束，不要继续查其它房源。",
    "- 经纪人 ID 必须来自真实工具结果，禁止用姓名或推断值替代。",
  ].join("\n"),
  reviewerGuidance: [
    "房产回答补充检查：",
    "- 是否混淆租房与买房、具体房源价格与宏观均价。",
    "- 是否编造房源、价格、houseId、经纪人 ID、图片或链接。最终回答出现原始 houseId / 连续 8 位以上内部编号时判失败。",
    "- 是否把未审批、未执行的预约或加微描述成已完成。",
    "- 工具结果已有 location/images 或真实 vr URL 时，回答不得再声称无法定位或没有对应媒体；搜索只有「有VR」标记但没有真实 URL 时，不得把它包装成可看，也不得把数字 houseId 拼成租房详情链接；前端只能展示有合法 rent_code 的「在贝壳查看该房源」或真实 VR 入口。最终结论表格最多展示 12 套。",
    "- 合适候选超过 12 套时，本轮必须有 house_export 或 house_search.excel；缺失则判失败，要求先生成 Excel 对比清单并保留下载入口。",
    "- 用户给出附近半径时，是否保留原锚点与半径；首轮少于 3 条时是否在同一半径补查变体，而不是只展示前两条。",
    "- 数据源确实缺少分间面积时，如实标待核实并给出替代口径不算失败；编造达标或对同一缺口无限重试才失败。",
    "- 存在失败工具时，是否说明原因、影响与替代路径；自动重试耗尽后不得原样再次调用。",
    "- 出现 retry.cooldownActive=true 后是否立即停止继续调用 house_*；换一个 houseId 继续撞同源限流同样判失败，应改为等待冷却并说明缺口。",
    "- 地图定位来源、行情口径和统计限制是否如实说明。",
  ].join("\n"),
  contextPolicy: {
    maxRecentMessages: 10_000,
    // 最多 50 条结构化候选需要完整进入模型；5k 会在 Excel 元数据前截断。
    maxToolResultChars: 20_000,
  },
};

/**
 * 运行时 profile：找房领域工具按 estate 插件收敛；Browser Use / Computer Use
 * 是显式平台能力，启用后同样装配给房产 Agent，但不引入通用开发或记忆工具。
 */
export function estateProfileWithPlugins(): AgentProfile {
  const estateEnabled = isPluginEnabled("estate");
  const platformPrompt = platformCapabilityPrompt();
  return {
    ...estateProfile,
    systemPrompt: [
      SYSTEM_PROMPT,
      estateEnabled ? "" : "- 当前找房数据源插件已停用；不要调用 house_* 工具，请提示用户到「设置 → 插件」启用。",
      platformPrompt,
    ].filter(Boolean).join("\n"),
    tools: [
      ...(estateEnabled ? estateTools : []),
      calculator,
      getCurrentTime,
      ...activePlatformTools(),
    ],
    approvalDescriptions: {
      ...(estateEnabled ? estateApprovals : {}),
      ...activePlatformApprovals(),
    },
  };
}

export function createEstateGraph(sessionId?: string, modelRuntime?: ModelRuntimeConfig, userId?: string) {
  // 与通用 Agent 共用同一套编排：需求理解 → 澄清 → ReAct → 反思
  return createWorkflowGraph(estateProfileWithPlugins(), undefined, { sessionId, modelRuntime, userId });
}
