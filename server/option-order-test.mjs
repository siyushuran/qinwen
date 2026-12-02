// 选项顺序编排单测：不启服务，直接验证配额取位与重排语义。
// 运行：node server/option-order-test.mjs
import {
  arrangeQuestion, createPositionPicker, isTailOption, remapLetterRefs, resolveAnswerIndex,
} from './option-order.mjs';

const assert = (cond, msg) => { if (!cond) throw new Error('断言失败：' + msg); };

// 内存 KV 模拟 setting 表
function makePicker(random = Math.random) {
  const store = new Map();
  return {
    store,
    pick: createPositionPicker({
      read: (k) => store.get(k) ?? null,
      write: (k, v) => store.set(k, v),
      random,
    }),
  };
}

// 1) 配额：连续 40 次 count=4，每个位置恰好 10 次，且每 4 次是一个完整排列
{
  const { pick } = makePicker();
  const counts = [0, 0, 0, 0];
  for (let i = 0; i < 40; i++) {
    const pos = pick(4);
    assert(pos >= 0 && pos < 4, '取位在范围内');
    counts[pos] += 1;
  }
  assert(counts.every((n) => n === 10), `4 位置各 10 次，实际 ${counts.join('/')}`);

  // 每连续 4 题必须覆盖 4 个不同位置
  const { pick: pick2 } = makePicker();
  for (let round = 0; round < 10; round++) {
    const seen = new Set([pick2(4), pick2(4), pick2(4), pick2(4)]);
    assert(seen.size === 4, `第 ${round + 1} 轮覆盖 4 个位置`);
  }
}

// 2) 判断题也均衡：20 次 count=2 各 10 次
{
  const { pick } = makePicker();
  const counts = [0, 0];
  for (let i = 0; i < 20; i++) counts[pick(2)] += 1;
  assert(counts[0] === 10 && counts[1] === 10, `判断题 10/10，实际 ${counts.join('/')}`);
}

// 3) 状态持久：同一个 picker 跨轮次连续，不重置；坏状态能自愈
{
  const { pick, store } = makePicker();
  pick(4);
  const saved = JSON.parse(store.get('answer_pos_4'));
  assert(saved.i === 1, '配额指针落库');
  store.set('answer_pos_4', '{"perm":[9],"i":-1}');
  const pos = pick(4);
  assert(pos >= 0 && pos < 4, '坏配额状态自动重建');
}

// 4) 单选题 40 道，答案位置严格各 10 次，且答案能按原文定位
{
  const { pick } = makePicker();
  const counts = [0, 0, 0, 0];
  let movedCount = 0;
  for (let i = 0; i < 40; i++) {
    const src = {
      type: 'single',
      stem: `第 ${i} 题`,
      options: ['正确项', '干扰一', '干扰二', '干扰三'],
      answer: '正确项',
      explanation: '解析',
    };
    const out = arrangeQuestion(src, pick);
    if (out.moved) movedCount += 1;
    const pos = resolveAnswerIndex(out.answer, out.options);
    assert(pos >= 0, '重排后答案仍可定位');
    assert(out.options[pos] === '正确项', '重排后答案原文不变');
    assert(new Set(out.options).size === 4, '选项不丢失不重复');
    counts[pos] += 1;
  }
  assert(counts.every((n) => n === 10), `答案位置各 10 次，实际 ${counts.join('/')}`);
  assert(movedCount >= 30, `多数题确实换了位置，实际 ${movedCount}/40`);
}

// 5) 字母答案归一成原文（题库导入与判断题常见）
{
  const { pick } = makePicker();
  const out = arrangeQuestion({ type: 'judge', options: ['正确', '错误'], answer: 'A', explanation: '' }, pick);
  assert(out.answer === '正确', '字母 A 归一成「正确」');
  const single = arrangeQuestion({ type: 'single', options: ['甲', '乙', '丙'], answer: 'C' }, pick);
  assert(single.answer === '丙', '字母 C 归一成「丙」');
}

// 6) 「以上都对」固定最后一位，答案位置不落到它后面
{
  const { pick } = makePicker();
  for (let i = 0; i < 12; i++) {
    const out = arrangeQuestion({
      type: 'single',
      stem: '哪个说法对？',
      options: ['说法甲', '说法乙', '以上都对', '说法丙'],
      answer: i % 2 ? '以上都对' : '说法甲',
      explanation: '',
    }, pick);
    assert(isTailOption(out.options[3]), '以上都对留在最后');
    assert(out.options.filter((o) => o === '以上都对').length === 1, '收尾选项只有一份');
    assert(resolveAnswerIndex(out.answer, out.options) >= 0, '答案可定位');
  }
}

// 7) 行内字母清单不打乱，避免解析错位
{
  const { pick } = makePicker();
  const src = { type: 'single', stem: '选出正确的一项：\nA. 甲\nB. 乙', options: ['甲', '乙', '丙'], answer: '甲' };
  const out = arrangeQuestion(src, pick);
  assert(out.moved === false && out.reason === 'inline-letter-list', '含字母清单的题保持原序');
  assert(out.options.join('|') === '甲|乙|丙', '原序不变');
}

// 8) 解析字母引用跟随重排替换
{
  const out = remapLetterRefs('选项A 的说法不对，答案是 B，选 C 也可以', { 0: 2, 1: 0, 2: 1 });
  assert(out.text === '选项C 的说法不对，答案是A，选B 也可以', `字母引用应重写，实际「${out.text}」`);
  assert(out.missed === 0, '没有漏映射');
  // 正常文字不被误伤
  const keep = remapLetterRefs('A 股和维生素 B 都与本题无关', { 0: 1 });
  assert(keep.text === 'A 股和维生素 B 都与本题无关', '普通字母不误改');
  // 越界映射计入 missed，不静默吞掉
  const over = remapLetterRefs('选项D 不在选项里', { 0: 1 });
  assert(over.missed === 1, '越界引用被记为 missed');
}

// 9) 排序题与脏数据不处理
{
  const { pick } = makePicker();
  const order = arrangeQuestion({ type: 'order', options: ['b', 'a'], answer: ['a', 'b'] }, pick);
  assert(order.moved === false && order.reason === 'order', '排序题不重排');
  const few = arrangeQuestion({ type: 'single', options: ['只有一个'], answer: '只有一个' }, pick);
  assert(few.moved === false && few.reason === 'too-few-options', '选项不足不重排');
  const missing = arrangeQuestion({ type: 'single', options: ['甲', '乙'], answer: '丙' }, pick);
  assert(missing.moved === false && missing.reason === 'answer-not-found', '答案定位失败不重排');
  const empty = arrangeQuestion(null, pick);
  assert(empty.moved === false, '空输入不抛错');
}

console.log('OPTION-ORDER OK: 配额轮转、答案归一、收尾选项、字母引用重写均正确');
