// 选项顺序编排：让正确答案在 A/B/C/D 之间均衡分布，而不是永远排在第一个。
//
// 背景：提示词示例里 answer 一直写成 A，模型有样学样；判断题的 options 又是写死的
// ['正确','错误']，于是界面上「A 就是对的」。生成侧和展示侧都没有任何洗牌逻辑。
//
// 约定：answer 存选项原文（见 server.mjs 里 applyPolishedText 的注释），
// 所以重排只动 options 顺序，answer 文本不用改，判分天然还是对的。
//
// 分布策略用「批次配额」而不是纯随机：每 N 题把 N 个位置各用一次，顺序每轮重新随机。
// 纯随机在小样本下照样会偏，用户连着做十道题还是可能全是 A。

const LETTERS = 'ABCDEF';
const MAX_OPTIONS = 6;

// 「以上都对 / 都不正确」这类选项带全局指代，语义上必须留在最后一位，不参与位置轮转。
const TAIL_RE = /^(以上|上述)|以上(都|均|全)|都(不对|不正确|不是)|全(都)?(不对|不正确)/;

// 题干或解析里若出现「A. xxx」式的行内字母清单，重排会让清单和新字母错位。
// 这种题保持原顺序：宁可分布不均衡，也不能让解析指向错的选项。
const INLINE_LIST_RE = /^[ \t]*[A-F][.、)．]/m;

// 解析里的字母引用：「选项B」「答案是C」「选D」。只认前面带这些关键词的，
// 避免把「A 股」「维生素 B」这类正常文字改坏。
const LETTER_REF_RE = /(选项|答案[是为]?|选)\s*([A-F])(?![A-Za-z0-9])/g;

// 句首或分句后的裸字母（「B 把利息计入本金」）：和「A 股」「维生素 B」这类正常词无法区分，
// 重排后必然指错，而字母重写只覆盖带关键词的引用。命中就放弃这一题的位置均衡。
const BARE_LETTER_RE = /(?:^|[。；，、：！？\n])\s*([A-F])(?![A-Za-z0-9])/g;

export function hasBareLetterRef(text, optionCount) {
  for (const m of String(text ?? '').matchAll(BARE_LETTER_RE)) {
    const idx = LETTERS.indexOf(m[1]);
    if (idx >= 0 && idx < optionCount) return true;
  }
  return false;
}

export function isTailOption(text) {
  const s = String(text ?? '').trim();
  return s.length > 0 && s.length <= 20 && TAIL_RE.test(s);
}

export function hasInlineLetterList(text) {
  return INLINE_LIST_RE.test(String(text ?? ''));
}

function shuffled(count, random) {
  const arr = Array.from({ length: count }, (_, i) => i);
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// 答案可能是字母（模型/导入题库约定）、选项原文或数字序号，统一解析成下标。
// 与 server.mjs 的 answerIndex 同语义，这里独立实现一份，确保模块不反向依赖主文件。
export function resolveAnswerIndex(answer, options) {
  const opts = Array.isArray(options) ? options : [];
  const raw = String(answer ?? '').trim();
  if (!raw || !opts.length) return -1;
  const exact = opts.findIndex((o) => String(o).trim() === raw);
  if (exact >= 0) return exact;
  const allSingleLetters = opts.every((o) => /^[A-Za-z]$/.test(String(o).trim()));
  if (/^[A-Fa-f]$/.test(raw) && !allSingleLetters) {
    const i = LETTERS.indexOf(raw.toUpperCase());
    return i >= 0 && i < opts.length ? i : -1;
  }
  if (/^\d+$/.test(raw)) {
    const i = Number(raw) - 1;
    return i >= 0 && i < opts.length ? i : -1;
  }
  return -1;
}

export function remapLetterRefs(text, oldToNew) {
  let hits = 0;
  let missed = 0;
  const out = String(text ?? '').replace(LETTER_REF_RE, (m, lead, letter) => {
    const from = LETTERS.indexOf(letter);
    const to = oldToNew[from];
    if (!Number.isInteger(to)) { missed += 1; return m; }
    hits += 1;
    return lead + LETTERS[to];
  });
  return { text: out, hits, missed };
}

// 批次配额取位：每 count 题把 0..count-1 各用一次，每轮排列重新随机。
// 状态放在 setting 表（read/write 由调用方注入），重启和重排脚本共用同一条配额链。
export function createPositionPicker({ read, write, random = Math.random, keyPrefix = 'answer_pos' }) {
  return function pick(count) {
    if (!Number.isInteger(count) || count < 2 || count > MAX_OPTIONS) return 0;
    const key = `${keyPrefix}_${count}`;
    let state = null;
    try { state = JSON.parse(read(key) || 'null'); } catch { state = null; }
    const valid = state
      && Array.isArray(state.perm) && state.perm.length === count
      && Number.isInteger(state.i) && state.i >= 0 && state.i < count
      && new Set(state.perm).size === count
      && state.perm.every((n) => Number.isInteger(n) && n >= 0 && n < count);
    if (!valid) state = { perm: shuffled(count, random), i: 0 };
    const pos = state.perm[state.i];
    state.i += 1;
    if (state.i >= count) {
      // 一轮用完，换新排列；保证任意连续 count 题覆盖每个位置恰好一次。
      state.perm = shuffled(count, random);
      state.i = 0;
    }
    write(key, JSON.stringify(state));
    if (process.env.QW_POS_LOG) console.error('[pos]', key, '->', pos, 'next', state.i);
    return pos;
  };
}

// 主入口：返回排好序的 options、归一后的 answer、同步改写字母引用的题干与解析。
// pick(count) 返回目标位置；type 为 order 或选项不足时原样返回。
export function arrangeQuestion(q, pick) {
  const type = String(q?.type ?? '');
  const options = Array.isArray(q?.options) ? q.options.map((o) => String(o)).slice(0, MAX_OPTIONS) : [];
  const stem = String(q?.stem ?? '');
  const explanation = String(q?.explanation ?? '');
  const base = { type, options, stem, explanation, answer: q?.answer, moved: false, reason: '', refs: 0, missed: 0 };

  if (type === 'order') return { ...base, reason: 'order' };
  if (options.length < 2) return { ...base, reason: 'too-few-options' };

  const idx = resolveAnswerIndex(q?.answer, options);
  if (idx < 0) return { ...base, reason: 'answer-not-found' };
  const answer = options[idx];

  if (hasInlineLetterList(`${stem}\n${explanation}`)) return { ...base, answer, reason: 'inline-letter-list' };
  if (hasBareLetterRef(`${stem}\n${explanation}`, options.length)) return { ...base, answer, reason: 'bare-letter-ref' };

  const items = options.map((text, oldIndex) => ({ text, oldIndex }));
  const tail = items.filter((it) => isTailOption(it.text));
  const movable = items.filter((it) => !isTailOption(it.text));
  const ansPos = movable.findIndex((it) => it.oldIndex === idx);

  let target = -1;
  if (ansPos >= 0 && movable.length >= 2) {
    target = Math.min(Math.max(pick(movable.length), 0), movable.length - 1);
  }

  const ordered = [];
  if (ansPos >= 0) {
    const rest = movable.filter((_, i) => i !== ansPos);
    let r = 0;
    for (let i = 0; i < movable.length; i++) ordered.push(i === target ? movable[ansPos] : rest[r++]);
  } else {
    // 正确答案本身就是「以上都对」这类收尾选项，位置由语义决定，不参与轮转。
    ordered.push(...movable);
  }
  ordered.push(...tail);

  const oldToNew = new Array(options.length).fill(null);
  ordered.forEach((it, newIndex) => { oldToNew[it.oldIndex] = newIndex; });

  const movedStem = remapLetterRefs(stem, oldToNew);
  const movedExp = remapLetterRefs(explanation, oldToNew);

  return {
    type,
    options: ordered.map((it) => it.text),
    answer,
    stem: movedStem.text,
    explanation: movedExp.text,
    moved: ordered.some((it, i) => it.oldIndex !== i),
    reason: 'arranged',
    refs: movedStem.hits + movedExp.hits,
    missed: movedStem.missed + movedExp.missed,
  };
}
