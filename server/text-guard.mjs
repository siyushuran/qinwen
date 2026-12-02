// 生成文字护栏。把 human-writing 的硬禁令做成可执行检查。
// 用途「模型生成 → 跑一遍 → 命中就重写一次」，落在题目、解析和子模板所有文案上。
// 同时收进常见 AI 腔（模板腔、洞察路标、空泛升华），覆盖去味意图。

const HARD_STOPS = ['说白了', '说穿了', '先说结论'];

const HARD_JARGON = [
  '赋能', '抓手', '商业闭环', '价值闭环', '能力沉淀', '拉通', '底层逻辑', '顶层设计',
  '认知跃迁', '价值释放', '能力建设', '降本增效', '内容矩阵', '全链路', '组合拳',
  '打开想象空间', '结构性机会', '关键命题', '深层逻辑', '技术底座', '公共底座',
  '技术主权', '单点风险', '主脊柱', '材料锚点', '认知增量', '迭代闭环',
];

const ROAD_SIGNS = [
  '更微妙的是', '还有一层', '只说对了一半', '值得注意的是', '需要指出的是', '从某种意义上说',
];

// 模板腔和空泛升华，属于去味时要压掉的部分
const AI_TICKS = [
  '综上所述', '总而言之', '在这个背景下', '众所周知', '随着技术的发展',
  '不难看出', '显而易见', '事实上，', '从某种程度上讲', '让我们',
];

const PIVOTS = [
  /(?:并)?不是[^。！？\n]{0,90}而是/,
  /并非[^。！？\n]{0,90}而是/,
  /不在于[^。！？\n]{0,90}而在于/,
  /与其说[^。！？\n]{0,90}(?:不如|毋宁|倒不如)/,
  /[。！？!?]\s*而是/,
  /表面(?:上)?[^。！？\n]{0,90}(?:其实|实际|实则)/,
  /看似[^。！？\n]{0,90}(?:其实|实际|实则)/,
  /(?:总|一直|曾|都)?以为[^！？\n]{2,60}?(?:其实|才发现|才明白|才知道|后来才)/,
  /回头(?:看|一看)?才(?:发现|明白|知道)/,
  /答案(?:是否定的|恰恰相反)|恰恰相反/,
  /真正[^，。！？\n]{0,16}的(?:，)?是/,
];

const NOMINALIZATIONS = [
  /进行(?:了|一次|一场|着)?[^。，！？\n]{0,10}(?:调整|优化|升级|分析|讨论|沟通|梳理|复盘|迭代|探索|尝试|思考|规划|布局)/,
  /实现了?[^。，！？\n]{0,14}的?[^。，！？\n]{0,6}(?:提升|增长|突破|转变|跃升|落地)/,
  /完成了?对[^。，！？\n]{0,16}的/,
  /起到了?[^。，！？\n]{0,12}的?作用/,
];

// 数字冒号是比例或时刻，保留；中文冒号一律视为提示性冒号
function punctuationIssues(text) {
  const out = [];
  if (text.includes('：')) out.push('中文冒号');
  if (text.includes('—') || text.includes('–')) out.push('破折号');
  const plain = text.replace(/\d+:\d+/g, '');
  if (plain.includes(':')) out.push('英文冒号');
  return out;
}

// 检查一段给用户看的文字，返回命中的问题列表。空数组表示通过。
export function checkProse(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const issues = [];
  for (const w of HARD_STOPS) if (text.includes(w)) issues.push(`硬停词 ${w}`);
  for (const w of HARD_JARGON) if (text.includes(w)) issues.push(`黑话 ${w}`);
  for (const w of ROAD_SIGNS) if (text.includes(w)) issues.push(`路标 ${w}`);
  for (const w of AI_TICKS) if (text.includes(w)) issues.push(`模板腔 ${w}`);
  for (const re of PIVOTS) if (re.test(text)) issues.push('翻案句');
  for (const re of NOMINALIZATIONS) if (re.test(text)) issues.push('名词化');
  issues.push(...punctuationIssues(text));
  return [...new Set(issues)];
}

// 检查一个 JSON 产物里所有面向用户的字符串字段。
export function scanGenerated(obj, fields) {
  const out = [];
  if (!obj || typeof obj !== 'object') return out;
  const want = new Set(fields || []);
  const walk = (node, pathStr) => {
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${pathStr}[${i}]`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      const p = pathStr ? `${pathStr}.${k}` : k;
      if (typeof v === 'string' && (!want.size || want.has(k))) {
        const issues = checkProse(v);
        if (issues.length) out.push({ field: p, issues, value: v.slice(0, 80) });
      } else if (v && typeof v === 'object') {
        walk(v, p);
      }
    }
  };
  walk(obj, '');
  return out;
}

// 生成后过一遍。命中就再生成一次，仍命中则把问题回报出去，由调用方决定降级。
export async function generateChecked(generate, fields, maxRetry = 1) {
  let payload = await generate();
  let issues = scanGenerated(payload, fields);
  for (let i = 0; i < maxRetry && issues.length; i++) {
    payload = await generate();
    issues = scanGenerated(payload, fields);
  }
  return { payload, issues };
}
