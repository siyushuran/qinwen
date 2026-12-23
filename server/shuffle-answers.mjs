// 存量题重排：把已有题目的正确答案从「总在 A」摊到 A/B/C/D。
//
// 用法：
//   node server/shuffle-answers.mjs --dry-run            # 只看当前分布，不写库
//   node server/shuffle-answers.mjs                      # 重排默认库 server/data/qingwen.db
//   node server/shuffle-answers.mjs --db /path/qingwen.db
//
// 说明：
// - 只动 options 顺序，answer 仍是选项原文，作答记录与掌握度不受影响。
// - 配额状态写在 setting 表（answer_pos_*），与线上出题共用同一条配额链，
//   所以重排后再出的新题会接着轮转，不会重新从 A 开始。
// - 运行前先备份 qingwen.db / -wal / -shm。脚本可重复执行，每次都会重新均衡。
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { arrangeQuestion, createPositionPicker, resolveAnswerIndex } from './option-order.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const dbPath = path.resolve(value('--db', process.env.QW_DB || path.join(__dirname, 'data', 'qingwen.db')));
const dryRun = flag('--dry-run');
const limit = Number(value('--limit', '0')) || 0;

if (!fs.existsSync(dbPath)) {
  console.error(`数据库不存在：${dbPath}`);
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
const parseOptions = (raw) => {
  if (Array.isArray(raw)) return raw;
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
};

function distribution(rows) {
  const counts = [0, 0, 0, 0, 0, 0];
  let total = 0;
  let unlocated = 0;
  let width = 0;
  for (const r of rows) {
    const opts = parseOptions(r.options);
    width = Math.max(width, opts.length);
    const idx = resolveAnswerIndex(r.answer, opts);
    if (idx < 0) { unlocated += 1; continue; }
    if (idx < counts.length) counts[idx] += 1;
    total += 1;
  }
  const pct = (n) => (total ? ((n / total) * 100).toFixed(1) + '%' : '-');
  return {
    total,
    unlocated,
    text: counts.slice(0, Math.max(width, 2)).map((n, i) => `${String.fromCharCode(65 + i)}=${n} (${pct(n)})`).join('  '),
  };
}

const rows = db.prepare("SELECT id, type, stem, options, answer, explanation FROM question WHERE type IN ('single','judge') ORDER BY id").all();
const before = distribution(rows);
console.log(`库：${dbPath}`);
console.log(`题量：${rows.length}（可定位 ${before.total}，定位失败 ${before.unlocated}）`);
console.log(`重排前：${before.text}`);
if (dryRun) {
  console.log('--dry-run：只读，不写库');
  process.exit(0);
}
if (!rows.length) {
  console.log('没有需要重排的题目');
  process.exit(0);
}

// 与线上同一个配额实现，状态落到 setting 表
const pick = createPositionPicker({
  read: (key) => db.prepare('SELECT value FROM setting WHERE key = ?').get(key)?.value ?? null,
  write: (key, val) => db.prepare('INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(val)),
});

const update = db.prepare('UPDATE question SET stem = ?, options = ?, answer = ?, explanation = ? WHERE id = ?');
const skipped = new Map();
let changed = 0;
let touched = 0;
const target = limit > 0 ? rows.slice(0, limit) : rows;

db.exec('BEGIN');
try {
  for (const r of target) {
    const out = arrangeQuestion({
      type: r.type,
      options: parseOptions(r.options),
      answer: r.answer,
      stem: r.stem,
      explanation: r.explanation,
    }, pick);
    if (out.reason !== 'arranged') {
      // 答案本身就是收尾选项、含行内字母清单或数据异常：保序，只统计原因
      skipped.set(out.reason, (skipped.get(out.reason) || 0) + 1);
      continue;
    }
    const same = JSON.stringify(parseOptions(r.options)) === JSON.stringify(out.options)
      && r.answer === out.answer && r.stem === out.stem && r.explanation === out.explanation;
    if (same) continue;
    update.run(out.stem, JSON.stringify(out.options), out.answer, out.explanation, r.id);
    changed += 1;
    touched += 1;
    if (touched % 200 === 0) {
      db.exec('COMMIT');
      db.exec('BEGIN');
    }
  }
  db.exec('COMMIT');
} catch (e) {
  try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
  console.error('重排失败，已回滚：', e.message);
  process.exit(1);
}

const afterRows = db.prepare("SELECT id, type, options, answer FROM question WHERE type IN ('single','judge') ORDER BY id").all();
const after = distribution(afterRows);
console.log(`重排后：${after.text}`);
console.log(`已更新 ${changed} 题${limit > 0 ? `（本次只处理前 ${limit} 题）` : ''}`);
if (skipped.size) {
  const label = { order: '排序题', 'inline-letter-list': '含行内字母清单', 'bare-letter-ref': '解析含裸字母引用（重排会指错）', 'answer-not-found': '答案定位失败', 'too-few-options': '选项不足' };
  console.log('按规则保序：' + [...skipped.entries()].map(([k, n]) => `${label[k] || k} ${n}`).join('，'));
}
const moved = after.total - before.total;
if (moved !== 0) console.log(`提示：可定位题数变化 ${moved}（答案原文归一后可能修复了脏数据）`);
