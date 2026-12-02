// 答案位置巡检：确认正确项在 A/B/C/D 之间真的摊开了。
//
// 用法：
//   node server/verify-answer-order.mjs                     # 默认 server/data/qingwen.db
//   node server/verify-answer-order.mjs --db /path/qingwen.db
//   node server/verify-answer-order.mjs --out report.json   # 同时写一份 JSON 报告
//
// 退出码 0 = 分布达标，1 = 仍然偏斜（部署后自检、CI 都能用）。
// 阈值分题型：单选看每个位置 15%~35%；判断只看「正确/错误」两侧 35%~65%。
// 样本太少时不套百分比（十几道题怎么排都会偏），只要求每个位置都出现过。
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { resolveAnswerIndex } from './option-order.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const value = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const dbPath = path.resolve(value('--db', process.env.QW_DB || path.join(__dirname, 'data', 'qingwen.db')));
if (!fs.existsSync(dbPath)) {
  console.error(`数据库不存在：${dbPath}`);
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare("SELECT id, type, options, answer FROM question WHERE type IN ('single','judge')").all();
const parseOptions = (raw) => {
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
};

const groups = { single: [], judge: [] };
let unlocated = 0;
for (const r of rows) {
  const opts = parseOptions(r.options);
  const idx = resolveAnswerIndex(r.answer, opts);
  if (idx < 0) { unlocated += 1; continue; }
  groups[r.type]?.push({ idx, width: opts.length });
}

const report = { db: dbPath, total: rows.length, unlocated, groups: {} };
const failures = [];

for (const [type, items] of Object.entries(groups)) {
  if (!items.length) { report.groups[type] = { total: 0 }; continue; }
  const width = Math.max(...items.map((x) => x.width));
  const counts = new Array(width).fill(0);
  for (const it of items) if (it.idx < width) counts[it.idx] += 1;
  const total = items.length;
  const shares = counts.map((n) => Number((n / total).toFixed(4)));
  report.groups[type] = { total, width, counts, shares };
  const smallSample = total < (type === 'judge' ? 20 : 40);
  const [lo, hi] = type === 'judge' ? [0.35, 0.65] : [0.15, 0.35];
  for (let i = 0; i < width; i++) {
    if (smallSample) {
      if (counts[i] === 0) failures.push(`${type} 位置 ${String.fromCharCode(65 + i)} 一次都没出现`);
      else if (counts[i] / total > 0.6) failures.push(`${type} 位置 ${String.fromCharCode(65 + i)} 占 ${(counts[i] / total * 100).toFixed(1)}%，样本少也过于集中`);
    } else if (shares[i] < lo || shares[i] > hi) {
      failures.push(`${type} 位置 ${String.fromCharCode(65 + i)} 占 ${(shares[i] * 100).toFixed(1)}%，应在 ${lo * 100}%~${hi * 100}%`);
    }
  }
}

console.log(`题量 ${report.total}（定位失败 ${unlocated}）`);
for (const [type, g] of Object.entries(report.groups)) {
  if (!g.total) { console.log(`${type}: 无题目`); continue; }
  console.log(`${type}: ${g.total} 题  ` + g.counts.map((n, i) => `${String.fromCharCode(65 + i)}=${n}(${(g.shares[i] * 100).toFixed(1)}%)`).join('  '));
}

const out = value('--out', '') || process.env.ANSWER_ORDER_OUT || '';
if (out) {
  fs.writeFileSync(path.resolve(out), JSON.stringify(report, null, 2));
  console.log(`报告已写入 ${path.resolve(out)}`);
}

if (failures.length) {
  console.error('分布不达标：\n- ' + failures.slice(0, 8).join('\n- '));
  process.exit(1);
}
console.log('ANSWER-ORDER OK: 正确项位置分布达标');
