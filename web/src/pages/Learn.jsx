import React, { useEffect, useLayoutEffect, useRef, useState, useMemo } from 'react';
import { api, streamChat, toast } from '../api.js';
import { navigate } from '../App.jsx';
import Highlightable from '../components/Highlightable.jsx';
import { useRequestGuard } from '../hooks/useRequestGuard.js';

const ERROR_TAGS = ['概念不清', '计算失误', '审题偏差', '纯手滑'];
const DIFF_LABEL = { 1: '入门', 2: '基础', 3: '进阶', 4: '挑战', 5: '硬核' };
const DIFF_DESC = {
  1: '识记·辨认即可',
  2: '理解·辨析概念',
  3: '应用·具体场景',
  4: '分析·多步推理',
  5: '综合·反例迁移',
};
const BRIDGE_LABEL = {
  auto: '自动选桥', analogy: '结构类比', transfer: '方法迁移', contrast: '边界对照', counterexample: '反例检验',
};

export default function Learn({ domainId, focusNode, focusQuestion, mode }) {
  const isReview = mode === 'review'; // 从今日复习队列进来：下一题走复习清单
  const [domain, setDomain] = useState(null);
  const [challenge, setChallenge] = useState(null);
  const [nodes, setNodes] = useState([]);
  const [question, setQuestion] = useState(null);
  const [phase, setPhase] = useState('idle'); // idle | asking | ready | judging | done
  const [selected, setSelected] = useState(null);
  const [orderDraft, setOrderDraft] = useState([]); // 排序题：用户点选出的顺序
  const [result, setResult] = useState(null);
  const [errorTags, setErrorTags] = useState([]);
  const [tagsSaved, setTagsSaved] = useState(false);
  const [followups, setFollowups] = useState([]);
  const [chat, setChat] = useState([]);
  const [chatInput, setChatInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  // 提示阶梯：1 只给线索（模型手上没有答案）/ 2 给一步关键线索 / 3 才允许说破。
  // 默认停在 1，用户必须自己点「再给一点」，避免追问面板变成代答员。
  const [hintLevel, setHintLevel] = useState(1);
  const [stance, setStance] = useState(''); // 提问前先写自己的思路，作为批改依据
  const [chatMode, setChatMode] = useState('hint'); // hint | feynman（我讲一遍，AI 只挑漏洞）
  // 在途的追问流：切题/卸载必须中断它，否则旧答案会写进新题面板，streaming 还会把按钮卡住
  const chatAbortRef = useRef(null);
  const resetChatState = () => {
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    setStreaming(false);
    setChat([]); setHintLevel(1); setStance(''); setChatMode('hint'); setChatInput('');
  };
  const [theory, setTheory] = useState(null); // 当前知识点的理论卡，按需加载
  const [theoryOpen, setTheoryOpen] = useState(false);
  const theoryGuard = useRequestGuard(); // 切题时作废在途请求，旧响应不能覆盖新题的理论卡
  const challengeGuard = useRequestGuard({ single: true }); // 防连点综合挑战
  // 切题时重置理论卡：让在途的旧请求作废
  const resetTheory = () => { theoryGuard.invalidate(); setTheory(null); setTheoryOpen(false); };
  const [difficulty, setDifficulty] = useState(1);
  const [autoDifficulty, setAutoDifficulty] = useState(() => localStorage.getItem('qw_auto_difficulty') !== '0');
  const autoRef = useRef(autoDifficulty);
  autoRef.current = autoDifficulty;
  const [advice, setAdvice] = useState(null); // 该知识点的自适应难度建议
  const adviceGuard = useRequestGuard(); // 建议请求：答完与切知识点会各发一次，旧响应不能覆盖新建议
  const chatEndRef = useRef(null);
  const questionCardRef = useRef(null);
  const cardHeightRef = useRef(0); // 切题前卡片高度，出题动画期间占位，避免页面骤缩把滚动位置弹回顶部
  const askStartRef = useRef(0);
  const seenIdsRef = useRef([]); // 本轮已见过的题目，「出下一题」用它避免重复
  const [highlights, setHighlights] = useState([]); // 当前题目的划线
  const hlRef = useRef([]); // 每次 ask 后刷新，避免闭包拿到旧值
  // 跨领域组题：主节点记账，关联节点只进题干/解析
  const [crossOpen, setCrossOpen] = useState(false);
  const [crossCandidates, setCrossCandidates] = useState([]);
  const [crossPrimary, setCrossPrimary] = useState(null);
  const [crossSelected, setCrossSelected] = useState([]);
  const [crossBridge, setCrossBridge] = useState('auto');
  const [crossKw, setCrossKw] = useState('');
  const [crossConfig, setCrossConfig] = useState(null);

  const loadHighlights = async () => {
    try {
      const r = await api('/api/highlights?limit=500');
      hlRef.current = r.items || [];
      setHighlights(hlRef.current);
    } catch { /* 划线加载失败不影响做题 */ }
  };

  const loadDomain = async () => {
    seenIdsRef.current = [];
    setSelected(null); setOrderDraft([]); setResult(null); setErrorTags([]); setFollowups([]); resetChatState(); setTagsSaved(false);
    setCrossConfig(null); setCrossOpen(false);
    try {
      const data = await api(`/api/domains/${domainId}`);
      const active = data.nodes.filter(n => n.status === 'active');
      setDomain(data.domain);
      setChallenge(data.challenge || null);
      setNodes(active);
      loadCandidates(0); // 题目上的关联知识点名称直接用这份清单，不必等打开面板

      // 直达指定题目：错题本「重练这题」，加载时就亮出这道题而不是另出一道
      if (focusQuestion) {
        try {
          const r = await api(`/api/questions/${focusQuestion}`);
          const q = r.question;
          if (q && active.some(n => n.id === q.node_id) && (!focusNode || q.node_id === Number(focusNode))) {
            seenIdsRef.current = [q.id];
            setOrderDraft([]);
            resetTheory();
            setQuestion(q);
            setDifficulty(q.difficulty || 1);
            askStartRef.current = Date.now();
            setPhase('ready');
            return;
          }
        } catch (e) { toast('指定题目不可用，已切到该知识点练习', 'err'); }
      }
      // 直达指定知识点：地图/复习页点节点
      const focused = active.find(n => n.id === Number(focusNode));
      if (focused) {
        const p = data.progress;
        ask(focused.id, autoRef.current ? null : (p?.node_id === focused.id && p.difficulty ? p.difficulty : difficulty));
        return;
      }
      // 接着上次的进度练：优先回到上次知识点；上次那题已作答则跳过，避免又从第一题/旧题开始
      const p = data.progress;
      const target = active.find(n => n.id === p?.node_id) || active[0];
      if (target) {
        const excludeIds = p?.question_id && p.node_id === target.id && p.answered ? [p.question_id] : [];
        ask(target.id, autoRef.current ? null : (p?.difficulty || difficulty), { fresh: excludeIds.length > 0, excludeIds });
      }
    } catch (e) { toast(e.message, 'err'); }
  };
  useEffect(() => { loadDomain(); loadHighlights(); }, [domainId, focusNode, focusQuestion]);
  // 离开页面时中断在途的追问流，别让它继续往已卸载的组件写状态
  useEffect(() => () => { chatAbortRef.current?.abort(); }, []);

  const loadAdvice = (nodeId) => {
    if (!nodeId) return Promise.resolve(null);
    return adviceGuard.run(
      () => api(`/api/difficulty/advice?node_id=${nodeId}&domain_id=${domainId}`),
      { onSuccess: setAdvice, onError: () => {} }, // 建议条失败不打扰用户
    );
  };

  useEffect(() => { chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [chat]);

  // 新题就绪后定位到题干：切题时结果/追问面板卸载会让页面变短，浏览器会把视口弹到顶部
  useLayoutEffect(() => {
    if (phase !== 'ready' || !question || !questionCardRef.current) return;
    const top = questionCardRef.current.getBoundingClientRect().top;
    if (top < 0 || top > window.innerHeight * 0.6) {
      questionCardRef.current.scrollIntoView({ block: 'start', behavior: 'auto' });
    }
  }, [phase, question?.id]);

  const nodeNameOf = (id) => nodes.find(n => n.id === id)?.name
    || crossCandidates.find(n => n.id === id)?.name || `#${id}`;
  const groupedCandidates = useMemo(() => {
    const kw = crossKw.trim().toLowerCase();
    const rows = crossCandidates.filter(n => !kw
      || `${n.name} ${n.domain_name} ${n.parent_name || ''}`.toLowerCase().includes(kw));
    const byDomain = {};
    for (const n of rows) (byDomain[n.domain_name] ||= []).push(n);
    return Object.entries(byDomain);
  }, [crossCandidates, crossKw]);

  // 按来源类型/文本筛选当前题的划线，供题干/讲解/追问各自高亮
  const hlFor = (source, text) => hlRef.current.filter(h =>
    h.question_id === question?.id && h.source === source && text && h.text && text.includes(h.text)
  );
  // 理论卡按知识点缓存（同一节点的不同题目拿到的是同一份），所以它的划线只认 node_id。
  // 若沿用 hlFor 的 question_id 条件，换个题再看理论卡，之前的划线就不见了。
  const hlForNode = (source, text) => hlRef.current.filter(h =>
    h.node_id === question?.node_id && h.source === source && text && h.text && text.includes(h.text)
  );
  const hlMeta = (source) => ({
    source,
    question_id: question?.id || null,
    node_id: question?.node_id || null,
    domain_id: Number(domainId) || null,
  });
  const onHlAdded = (item) => { hlRef.current = [item, ...hlRef.current]; setHighlights(hlRef.current); };

  const loadCandidates = async (primaryId) => {
    try {
      // 没有主节点时就不带 exclude_id：0 不是合法 ID，不能被当成「排除 0 号」
      const qs = Number(primaryId) > 0 ? `?exclude_id=${primaryId}` : '';
      const r = await api(`/api/nodes/candidates${qs}`);
      setCrossCandidates(r.nodes || []);
    } catch (e) { toast(e.message, 'err'); }
  };
  const openCross = () => {
    const pid = Number(crossPrimary || question?.node_id || nodes[0]?.id || 0);
    if (!pid) return;
    setCrossPrimary(pid);
    setCrossSelected([]); setCrossKw(''); setCrossOpen(true);
    loadCandidates(pid);
  };
  const crossOpts = () => crossConfig
    ? { relatedNodeIds: crossConfig.ids, bridgeType: crossConfig.bridgeType }
    : {};

  const ask = async (nodeId, diff = null, opts = {}) => {
    const relIds = (opts.relatedNodeIds || []).map(Number).filter(n => n > 0).slice(0, 3);
    setCrossConfig(relIds.length
      ? { primaryId: Number(nodeId), ids: relIds, bridgeType: opts.bridgeType || 'auto' }
      : null);
    cardHeightRef.current = questionCardRef.current?.offsetHeight || 0;
    setPhase('asking');
    setSelected(null); setOrderDraft([]); setResult(null); setErrorTags([]); setFollowups([]); resetChatState(); setTagsSaved(false);
    askStartRef.current = Date.now();
    // 没显式指定难度且开了自动调档时，先按该知识点的真实作答记录定档
    let useDiff = diff;
    if (useDiff == null) {
      if (autoRef.current) {
        const a = await loadAdvice(nodeId);
        if (a?.recommended) useDiff = a.recommended;
      }
      if (useDiff == null) useDiff = difficulty;
    }
    setDifficulty(useDiff);
    const excludeIds = [...new Set([...(opts.excludeIds || []), ...seenIdsRef.current])];
    try {
      const data = await api('/api/questions', {
        method: 'POST',
        body: JSON.stringify({
          node_id: Number(nodeId),
          difficulty: useDiff,
          ...(opts.type ? { type: opts.type } : {}),
          ...(relIds.length ? { related_node_ids: relIds, bridge_type: opts.bridgeType || 'auto' } : {}),
          ...(opts.regenerate ? { regenerate: true } : {}),
          ...(opts.fresh || excludeIds.length || relIds.length ? { force_new: true, exclude_ids: excludeIds } : {}),
        }),
      });
      setQuestion(data.question);
      resetTheory();
      if (data.question?.id && !seenIdsRef.current.includes(data.question.id)) {
        seenIdsRef.current = [...seenIdsRef.current, data.question.id];
      }
      setPhase('ready');
    } catch (e) {
      setPhase('idle');
      toast(e.message, 'err');
    }
  };

  const startChallenge = () => {
    if (!challenge?.unlocked) return;
    setPhase('asking');
    return challengeGuard.run(
      () => api('/api/challenge/question', {
        method: 'POST', body: JSON.stringify({ domain_id: Number(domainId), seq: challenge.ready_count }),
      }),
      {
        onSuccess: (data) => {
          setQuestion(data.question);
          resetTheory();
          setSelected(null); setOrderDraft([]); setResult(null); resetChatState();
          askStartRef.current = Date.now();
          setPhase('ready');
          toast(`综合挑战 · ${data.primary.name} × ${data.related.name}`, 'ok');
        },
        onError: (e) => {
          toast(e.message || '综合题生成失败', 'err');
          setPhase('idle');
        },
      },
    );
  };

  const loadTheory = () => {
    if (!question?.node_id || theory) return;
    return theoryGuard.run(
      () => api(`/api/nodes/${question.node_id}/theory`),
      {
        onSuccess: (data) => setTheory(data.card),
        onError: (e) => toast(e.message || '理论卡加载失败', 'err'),
      },
    );
  };

  const submitAnswer = async () => {
    if (!question || phase !== 'ready') return;
    const isOrder = question.type === 'order';
    const answerPayload = isOrder ? JSON.stringify(orderDraft) : selected;
    if (!answerPayload || (isOrder && orderDraft.length !== (question.options || []).length)) return;
    setPhase('judging');
    try {
      const data = await api('/api/attempts', {
        method: 'POST',
        body: JSON.stringify({ question_id: question.id, answer: answerPayload, duration_ms: Date.now() - askStartRef.current, error_tags: errorTags }),
      });
      setResult(data);
      setPhase('done');
      if (autoRef.current) loadAdvice(question.node_id); // 刚答完就更新下一题的建议档位
    } catch (e) {
      toast(e.message, 'err');
      setPhase('ready');
    }
  };

  const saveTags = async () => {
    if (!result?.attempt_id) return;
    try {
      await api(`/api/attempts/${result.attempt_id}/error-tags`, {
        method: 'POST',
        body: JSON.stringify({ error_tags: errorTags }),
      });
      setTagsSaved(true);
      toast('错因已记录', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };

  // opts: { text, level }。直接绑定 onClick 时会传事件对象，这里统一忽略。
  const sendChat = async (opts) => {
    const o = opts && typeof opts === 'object' && !opts.nativeEvent ? opts : {};
    const text = (o.text ?? chatInput).trim();
    if (!text || streaming || !question) return;
    const feynman = chatMode === 'feynman';
    const level = feynman ? null : (o.level ?? hintLevel);
    if (!feynman && level !== hintLevel) setHintLevel(level);
    const history = chat.map(c => ({ role: c.role, content: c.content }));
    const next = [...chat, { role: 'user', content: text }];
    setChat(next);
    setChatInput('');
    setStreaming(true);
    let acc = '';
    const payload = { question_id: question.id, content: text, history, mode: feynman ? 'feynman' : 'hint' };
    if (!feynman) {
      payload.hint_level = level;
      if (stance.trim()) payload.stance = stance.trim();
    }
    // 每次追问一条流：切题时 resetChatState 会 abort 它，回调里再按身份兜一层，
    // 避免在途的旧流把上一题的回答写进新题面板。
    const ctrl = new AbortController();
    chatAbortRef.current = ctrl;
    const live = () => chatAbortRef.current === ctrl;
    await streamChat(
      payload,
      (delta) => { if (!live()) return; acc += delta; setChat([...next, { role: 'assistant', content: acc }]); },
      () => {
        if (!live()) return;
        chatAbortRef.current = null;
        setStreaming(false);
        // 讲完一遍就退回普通追问，避免下一句又被当成讲解去诊断
        if (feynman) setChatMode('hint');
      },
      (e) => {
        if (!live()) return;
        chatAbortRef.current = null;
        setStreaming(false);
        toast(`追问失败：${e.message}`, 'err');
      },
      ctrl.signal,
    );
  };
  // 提示升级：不给按钮就没法逐级放开，但每级都要用户自己点一次
  const askHigherHint = () => {
    if (streaming || hintLevel >= 3) return;
    sendChat({ text: '再给我一点提示', level: hintLevel + 1 });
  };

  const chooseDifficulty = (d, fromAdvice = false) => {
    if (d === difficulty) return;
    if (fromAdvice) {
      // 采纳建议即进入自动模式；否则只换这一题，下一题又按手动档走，看起来像建议没生效
      if (!autoRef.current) {
        setAutoDifficulty(true);
        localStorage.setItem('qw_auto_difficulty', '1');
        toast('已采纳建议并开启自动调档', 'ok');
      }
    } else if (autoRef.current) {
      // 手动点档位即退出自动调档，避免下一次出题又跳回建议档
      setAutoDifficulty(false);
      localStorage.setItem('qw_auto_difficulty', '0');
      toast('已切到手动调档，点「自动」可恢复', '');
    }
    setDifficulty(d);
    // 正在做题时立即按新难度重新生成，跳过旧难度缓存；idle 状态只记下选择
    if (question && phase !== 'asking') ask(question.node_id, d, { fresh: true, regenerate: true });
  };
  const toggleAuto = () => {
    const next = !autoDifficulty;
    setAutoDifficulty(next);
    localStorage.setItem('qw_auto_difficulty', next ? '1' : '0');
    if (next && question) loadAdvice(question.node_id);
    toast(next ? '已开启自动调档' : '已关闭自动调档', 'ok');
  };
  const nextQuestion = () => {
    if (!question || nodes.length === 0) return;
    const idx = nodes.findIndex(n => n.id === question.node_id);
    // 按知识点顺序推进、到末尾回到开头；只有一个知识点时就在原知识点出新题
    const target = idx >= 0 && nodes.length > 1 ? nodes[(idx + 1) % nodes.length] : nodes[0];
    ask(target.id, autoRef.current ? null : difficulty, { fresh: true });
  };

  // 复习队列：实时重拉到期清单，刚答过的点已被推后到期会自动移出；空了就回复习页
  const nextReviewQuestion = async () => {
    try {
      const r = await api('/api/review');
      const next = (r.due || [])[0];
      if (!next?.question?.id) {
        toast('今日复习已完成', 'ok');
        navigate('/review?done=1');
        return;
      }
      navigate(`/learn/${next.domain_id}?q=${next.question.id}&node=${next.id}&mode=review`);
    } catch (e) {
      toast(e.message || '加载下一道复习题失败', 'err');
    }
  };
  const nextSimilar = () => {
    const node = nodes.find(n => n.id === question.node_id);
    ask(node.id, autoRef.current ? null : Math.min(5, difficulty + 1));
  };
  const nextNew = () => {
    const others = nodes.filter(n => n.id !== question.node_id);
    const target = others[Math.floor(Math.random() * others.length)] || nodes[0];
    ask(target.id, autoRef.current ? null : difficulty, { fresh: true });
  };
  const skip = () => {
    const others = nodes.filter(n => n.id !== question.node_id);
    const target = others[Math.floor(Math.random() * others.length)] || nodes[0];
    ask(target.id, Math.max(1, difficulty - 1));
  };

  if (!domain) return <div className="card enter"><p className="muted center" style={{ padding: 30 }}>正在载入<span className="dots"></span></p></div>;

  return (
    <>
      {/* 领域导航条 */}
      <div className="card enter tight">
        <div className="row between">
          <div className="row" style={{ gap: 8 }}>
            <button className="btn ghost sm" onClick={() => navigate('/')}>← 领域</button>
            <strong>{domain.name}</strong>
          </div>
          <button className={`btn sm ${challenge?.unlocked ? 'primary' : 'ghost'}`}
            disabled={!challenge?.unlocked || challengeGuard.busy} onClick={startChallenge}
            title={challenge?.unlocked ? '从已熟悉的知识点出跨章综合题' : challenge?.reason || '综合挑战未解锁'}>
            {challengeGuard.busy ? '正在出题…' : challenge?.unlocked ? '🏆 综合挑战' : `🔒 综合挑战 ${challenge?.ready_count || 0}/${challenge?.need_nodes || 3}`}
          </button>
          <button className="btn ghost sm" disabled={!nodes.length} title="让两个领域的知识互相充当情境与工具"
            onClick={openCross}>🔗 跨领域</button>
          <button className="btn ghost sm" onClick={() => navigate(`/map/${domainId}`)}>知识地图</button>
        </div>
        <div className="row mt8" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="muted small" style={{ flexShrink: 0 }}>难度</span>
          {[1, 2, 3, 4, 5].map(d => (
            <button key={d} className={`chip ${difficulty === d ? 'on' : ''}`}
              style={{ padding: '4px 12px', fontSize: '.82em' }}
              title={`${d} 档 · ${DIFF_LABEL[d]}：${DIFF_DESC[d]}`}
              onClick={() => chooseDifficulty(d)}>{d}</button>
          ))}
          <span className="muted small">{DIFF_LABEL[difficulty]} · {DIFF_DESC[difficulty]}</span>
          <button className={`chip ${autoDifficulty ? 'on' : ''}`} style={{ padding: '4px 10px', fontSize: '.8em' }}
            title="根据最近作答自动调整难度：连对升档、连错降档" onClick={toggleAuto}>🤖 自动</button>
        </div>
        {advice && (
          <div className="row mt8" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="chip" style={{ background: 'var(--grad-soft)' }}>
              {advice.phase === 'calibrating' ? '定档中' : '自适应'} · {advice.scope === 'domain' ? '领域' : '本知识点'} {advice.samples} 题样本
            </span>
            <span className="muted small grow" style={{ minWidth: 120 }}>{advice.reason}</span>
            <button className="btn sm" disabled={advice.recommended === difficulty}
              title={advice.recommended === difficulty ? '当前已是建议档位' : '按建议档位重新出题'}
              onClick={() => chooseDifficulty(advice.recommended, true)}>按建议 {advice.recommended} 档出题</button>
          </div>
        )}
      </div>

      {/* 题目卡 */}
      <div ref={questionCardRef} className="card enter-d1" style={{ scrollMarginTop: 12 }}>
        {phase === 'asking' && (
          <div className="center" style={{ padding: '36px 10px', minHeight: Math.max(0, cardHeightRef.current - 36) || undefined }}>
            <div className="pulse-ring" style={{ width: 56, height: 56, borderRadius: '50%', margin: '0 auto 14px', background: 'var(--grad-soft)', display: 'grid', placeItems: 'center', fontSize: '1.6em' }}>
              <span className="think-orb">🧠</span>
            </div>
            <p>小问正在打草稿<span className="dots"></span></p>
            <div className="column" style={{ display: 'flex', flexDirection: 'column', gap: 8, width: 'min(100%, 260px)', margin: '16px auto 0' }}>
              <div className="skeleton" style={{ height: 14, width: '90%' }} />
              <div className="skeleton" style={{ height: 14, width: '70%' }} />
              <div className="skeleton" style={{ height: 14, width: '82%' }} />
            </div>
            <p className="muted small mt12">前半程屏幕不动是在构思，不是卡住</p>
          </div>
        )}

        {phase !== 'asking' && question && (
          <>
            <div className="row between mb12" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="chip" style={{ background: 'var(--grad-soft)' }}>{question.type === 'order' ? '排序题' : question.type === 'judge' ? '判断题' : '单选题'} · 难度 {question.difficulty}</span>
              <span className="muted small">{isReview ? '🔁 复习队列 · ' : ''}{nodeNameOf(question.node_id)}</span>
            </div>
            {(question.related_node_ids || []).length > 0 && (
              <div className="cross-ribbon mb12">
                <span>🔗 跨领域</span>
                <span>{BRIDGE_LABEL[question.bridge_type] || '知识迁移'}</span>
                <span className="grow">主：{nodeNameOf(question.node_id)} × 关联：{question.related_node_ids.map(nodeNameOf).join('、')}</span>
              </div>
            )}
            <div className="row" style={{ gap: 8, marginBottom: 10 }}>
              <button className="btn ghost sm" onClick={() => { setTheoryOpen(!theoryOpen); if (!theory) loadTheory(); }}>
                {theoryOpen ? '收起理论卡' : theory ? '看理论卡' : '先看理论'}
              </button>
              <span className="muted small" style={{ alignSelf: 'center' }}>想不起来再看，先试着答更记得住</span>
            </div>
            {theoryOpen && (
              <div className="card tight mb12" style={{ background: 'var(--surface-2)' }}>
                {theory ? (
                  <>
                    <p className="small muted mb8">理论卡 · {theory.source === 'material' ? '依据你的资料' : '通用解释'}</p>
                    <Highlightable text={theory.content} highlights={hlForNode('theory', theory.content)}
                      meta={hlMeta('theory')} onAdded={onHlAdded}
                      style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7, fontSize: '.95em' }} />
                  </>
                ) : <p className="small muted">正在准备这份说明<span className="dots"></span></p>}
              </div>
            )}
            <Highlightable text={question.stem} highlights={hlFor('stem', question.stem)} meta={hlMeta('stem')} onAdded={onHlAdded}
              className="hl-stem" style={{ fontSize: '1.1em', lineHeight: 1.6, marginBottom: 14 }} />
            {/* 作答区 */}
            {phase === 'ready' && question.type === 'order' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <p className="small muted">按正确顺序依次点击，点错了可以撤回重排</p>
                <div className="order-slots">
                  {orderDraft.length === 0 && <span className="muted small">你的顺序：（还没选）</span>}
                  {orderDraft.map((s, i) => (
                    <button key={i} className="order-slot" title="点击撤回"
                      onClick={() => setOrderDraft(orderDraft.filter((_, j) => j !== i))}>
                      <span className="key">{i + 1}</span><span className="grow">{s}</span><span className="muted">✕</span>
                    </button>
                  ))}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {(question.options || []).map((opt, i) => {
                    const used = orderDraft.includes(String(opt));
                    return (
                      <button key={i} className={`option ${used ? 'selected' : ''}`} disabled={used}
                        onClick={() => setOrderDraft([...orderDraft, String(opt)])}>
                        <span className="key">{String.fromCharCode(65 + i)}</span>
                        <span className="grow">{opt}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="row" style={{ gap: 8 }}>
                  {orderDraft.length > 0 && <button className="btn sm" onClick={() => setOrderDraft([])}>清空重排</button>}
                  {orderDraft.length === (question.options || []).length && (
                    <button className="btn primary grow" onClick={submitAnswer}>提交作答</button>
                  )}
                </div>
              </div>
            )}
            {phase === 'ready' && question.type !== 'order' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {(Array.isArray(question.options) ? question.options : []).map((opt, i) => (
                  <button key={i} className={`option ${selected === String(opt) ? 'selected' : ''}`}
                    onClick={() => setSelected(String(opt))}>
                    <span className="key">{String.fromCharCode(65 + i)}</span>
                    <span className="grow">{opt}</span>
                  </button>
                ))}
                {selected && (
                  <button className="btn primary block enter" onClick={submitAnswer}>提交作答</button>
                )}
              </div>
            )}

            {/* 判定结果 + 讲解 */}
            {phase === 'judging' && (
              <p className="center muted" style={{ padding: 24 }}>正在批改并写讲解<span className="dots"></span></p>
            )}
            {/* 排序题：提交后才揭晓正确顺序，并逐个标出用户放错的位置 */}
            {phase === 'done' && result && question.type === 'order' && (
              <div className="enter" style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
                <p className="small" style={{ fontWeight: 600 }}>正确顺序（点击撤回仅用于作答阶段）</p>
                {(result.correct_order || []).map((s, i) => (
                  <div key={i} className={`option ${orderDraft[i] === s ? 'correct' : 'wrong'}`}>
                    <span className="key">{i + 1}</span>
                    <span className="grow">{s}</span>
                    <span className="small muted">{orderDraft[i] === s ? '位置正确' : `你放了：${orderDraft[i] || '（空）'}`}</span>
                  </div>
                ))}
              </div>
            )}
            {/* 提交完成后才亮出对错 */}
            {phase === 'done' && result && question.type !== 'order' && (
              <div className="enter" style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 14 }}>
                {(Array.isArray(question.options) ? question.options : []).map((opt, i) => {
                  const isCorrect = i === result.correct_index;
                  const isWrongPick = selected === String(opt) && !isCorrect;
                  return (
                    <div key={i} className={`option opt-reveal ${isCorrect ? 'correct' : ''} ${isWrongPick ? 'wrong' : ''}`}
                      style={{ animationDelay: `${0.05 + i * 0.06}s` }}>
                      <span className="key">{isCorrect ? (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path className="check-draw" d="M5 12l5 5L20 7" /></svg>
                      ) : String.fromCharCode(65 + i)}</span>
                      <span className="grow">{opt}</span>
                      {isCorrect && <span className="small" style={{ color: 'var(--ok)' }}>正确答案</span>}
                      {isWrongPick && <span className="small" style={{ color: 'var(--err)' }}>你的选择</span>}
                    </div>
                  );
                })}
              </div>
            )}
            {phase === 'done' && result && (
              <div className={result.is_correct ? 'result-ok' : 'result-bad'}>
                <div className="row mb12" style={{ gap: 12 }}>
                  <span className={`verdict-badge ${result.is_correct ? 'ok' : 'bad'}`}>
                    {result.is_correct ? (
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path className="check-draw" d="M5 12l5 5L20 7" /></svg>
                    ) : <span style={{ fontSize: '1.2em' }}>💡</span>}
                  </span>
                  <div>
                    <strong>{result.is_correct ? '答对了，这个点稳了' : '答错了，别灰心'}</strong>
                    <div className="muted small">当前掌握度 {Math.round(result.mastery * 100)}%</div>
                  </div>
                </div>
                <Highlightable text={result.explanation || ''} highlights={hlFor('explanation', result.explanation)} meta={hlMeta('explanation')} onAdded={onHlAdded}
                  style={{ background: 'var(--surface-2)', borderRadius: 'var(--radius)', padding: '12px 14px', fontSize: '.94em', whiteSpace: 'pre-wrap' }} />
                {question.bridge && (
                  <div className="cross-ribbon mt12">
                    <span>🌉 桥接点</span><span className="grow">{question.bridge}</span>
                  </div>
                )}
                {!result.is_correct && result.theory_excerpt && (
                  <div className="card tight mt12" style={{ background: 'var(--surface-2)' }}>
                    <div className="row between mb8" style={{ gap: 8 }}>
                      <p className="small" style={{ fontWeight: 600 }}>回到理论卡，看这一处</p>
                      <button className="btn ghost sm" onClick={async () => {
                        setTheoryOpen(true);
                        if (!theory) await loadTheory();
                      }}>看完整理论卡</button>
                    </div>
                    <Highlightable text={result.theory_excerpt} highlights={hlForNode('theory', result.theory_excerpt)}
                      meta={hlMeta('theory')} onAdded={onHlAdded}
                      style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7, fontSize: '.94em' }} />
                  </div>
                )}
                {!result.is_correct && (
                  <div className="mt12">
                    <p className="small mb8" style={{ fontWeight: 600 }}>错在哪里？（可多选，保存后错题本按错因归类）</p>
                    <div className="chips">
                      {ERROR_TAGS.map(t => (
                        <button key={t} className={`chip ${errorTags.includes(t) ? 'on' : ''}`}
                          onClick={() => {
                            setTagsSaved(false);
                            setErrorTags(errorTags.includes(t) ? errorTags.filter(x => x !== t) : [...errorTags, t]);
                          }}>{t}</button>
                      ))}
                    </div>
                    <div className="row mt8" style={{ gap: 8 }}>
                      <button className="btn sm" disabled={tagsSaved} onClick={saveTags}>
                        {tagsSaved ? '错因已记录' : '保存错因'}
                      </button>
                      {!tagsSaved && <span className="muted small">不选也可直接保存（表示未归类）</span>}
                    </div>
                  </div>
                )}
                {followups.length > 0 && (
                  <div className="chips mt12">
                    {followups.map(f => (
                      <button key={f} className="chip" onClick={() => { setChatInput(f); }}>💬 {f}</button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 追问面板 */}
            {phase === 'done' && (
              <div className="mt12">
                <div className="card tight" style={{ background: 'var(--surface-2)' }}>
                  <p className="small mb8" style={{ fontWeight: 600, color: 'var(--ink-soft)' }}>
                    {chatMode === 'feynman' ? '🧠 我讲一遍（小问只挑漏洞，不替你讲）' : `💬 追问小问（${hintLevel === 1 ? '只给线索，不报答案' : hintLevel === 2 ? '给一步关键线索' : '已允许说破'}）`}
                  </p>
                  {chatMode === 'feynman' && (
                    <p className="small muted mb8">用你自己的话把这个知识点讲一遍。讲不下去的地方，就是缺口。</p>
                  )}
                  {chatMode === 'hint' && chat.length === 0 && (
                    <div className="mb8">
                      <textarea className="input" rows={2} value={stance}
                        placeholder="先写下你怎么想的、卡在哪（可不填，但填了小问会先批思路再给线索）"
                        onChange={e => setStance(e.target.value)} disabled={streaming}
                        style={{ width: '100%', resize: 'vertical' }} />
                    </div>
                  )}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 260, overflowY: 'auto', padding: 2 }}>
                    {chat.map((c, i) => c.role === 'assistant' ? (
                      <Highlightable key={i} text={c.content} highlights={hlFor('chat', c.content)} meta={hlMeta('chat')} onAdded={onHlAdded}
                        className={`chat-line ${c.role}`} />
                    ) : (
                      <div key={i} className={`chat-line ${c.role}`}>{c.content}</div>
                    ))}
                    {streaming && <div className="chat-line assistant">{chatInput || '正在组织回答'}<span className="dots"></span></div>}
                    <div ref={chatEndRef} />
                  </div>
                  <div className="row mt12" style={{ gap: 8 }}>
                    <input className="input" style={{ flex: 1 }} value={chatInput}
                      placeholder={chatMode === 'feynman' ? '我要讲的是…（Enter 发送）' : '问点什么…（Enter 发送）'}
                      onChange={e => setChatInput(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') sendChat(); }} disabled={streaming} />
                    <button className="btn primary" onClick={sendChat} disabled={streaming || !chatInput.trim()}>发送</button>
                  </div>
                  {chatMode === 'feynman' && (
                    <button className="btn sm mt8" onClick={() => setChatMode('hint')}>取消讲解，回到追问</button>
                  )}
                  {chatMode === 'hint' && hintLevel < 3 && chat.some(c => c.role === 'assistant') && (
                    <button className="btn sm mt8" onClick={askHigherHint} disabled={streaming}>
                      🔓 再给一点提示（升到第 {hintLevel + 1} 级）
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* 答后主推：复习队列走清单，普通练习只在答对后出下一题 */}
            {phase === 'done' && (isReview ? (
              <button className="btn primary block mt12" onClick={nextReviewQuestion}>➡️ 下一道复习题</button>
            ) : result?.is_correct && (
              <button className="btn primary block mt12" onClick={nextQuestion}>➡️ 出下一题</button>
            ))}

            {/* 快捷操作 */}
            {phase === 'done' && (
              <div className="row mt12" style={{ gap: 8, flexWrap: 'wrap' }}>
                <button className="btn sm grow" onClick={() => {
                  setChatMode('feynman');
                  toast('用你自己的话讲一遍，讲不下去的地方就是缺口', '');
                }}>🧠 我讲一遍</button>
                <button className="btn sm grow" onClick={nextSimilar}>出个类似的</button>
                <button className="btn sm grow" onClick={nextNew}>同层换新</button>
                <button className="btn sm grow" onClick={skip}>换个方向</button>
                <button className="btn sm grow" onClick={() => ask(question.node_id, difficulty, { type: 'order', fresh: true })}>出排序题</button>
                <button className="btn sm grow" onClick={openCross}>🔗 跨领域组题</button>
                {(question.related_node_ids || []).length > 0 && (
                  <button className="btn sm grow" onClick={() => ask(question.node_id, difficulty, { ...crossOpts(), fresh: true, regenerate: true })}>🔁 同类迁移</button>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* 知识点切换 */}
      {nodes.length > 0 && (
        <div className="card enter-d2">
          <p className="small mb8" style={{ fontWeight: 600, color: 'var(--ink-soft)' }}>🎯 知识点</p>
          <div className="chips">
            {nodes.map(n => (
              <button key={n.id} className={`chip ${question && question.node_id === n.id ? 'on' : ''}`}
                onClick={() => ask(n.id)}>
                {n.name}{n.mastery > 0 ? ` · ${Math.round(n.mastery * 100)}%` : ''}
              </button>
            ))}
          </div>
        </div>
      )}
      <p className="muted small center" style={{ textAlign: 'center' }}>内容由 AI 生成，仅供参考</p>

      {crossOpen && (
        <div className="sheet-backdrop" onClick={() => setCrossOpen(false)}>
          <div className="sheet" onClick={e => e.stopPropagation()}>
            <div className="row between mb12">
              <strong>🔗 跨领域组题</strong>
              <button className="btn ghost sm" onClick={() => setCrossOpen(false)}>关闭</button>
            </div>
            <p className="small muted mb12">不是把两个知识点并列。选一个主知识点当考查目标，再用另一个领域的知识点当情境、工具或反例，逼自己真的迁移一次。掌握度只记主知识点。</p>
            <label className="small">主知识点（计入掌握度）</label>
            <select className="select mt8" value={crossPrimary || ''} onChange={e => {
              const p = Number(e.target.value);
              setCrossPrimary(p); setCrossSelected([]); loadCandidates(p);
            }}>
              {nodes.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
            <label className="small mt12">关联知识点（最多 3 个，只进题干与解析）</label>
            <input className="input mt8" placeholder="搜索知识点、领域或知识面" value={crossKw}
              onChange={e => setCrossKw(e.target.value)} />
            <div className="cross-pick-list">
              {groupedCandidates.map(([domainName, items]) => (
                <div key={domainName} className="mb12">
                  <p className="small muted mb8">{domainName}</p>
                  <div className="chips">
                    {items.map(n => {
                      const on = crossSelected.includes(n.id);
                      return (
                        <button key={n.id} className={`chip ${on ? 'on' : ''}`}
                          title={`${n.domain_name} · ${n.parent_name || '知识点'}`}
                          onClick={() => setCrossSelected(on
                            ? crossSelected.filter(id => id !== n.id)
                            : [...crossSelected, n.id].slice(-3))}>
                          {n.domain_id !== Number(domainId) ? '🌐 ' : ''}{n.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              {!groupedCandidates.length && <p className="muted small">没有匹配的知识点</p>}
            </div>
            <label className="small mt12">桥接方式</label>
            <div className="chips mt8">
              {Object.entries(BRIDGE_LABEL).map(([k, label]) => (
                <button key={k} className={`chip ${crossBridge === k ? 'on' : ''}`}
                  onClick={() => setCrossBridge(k)}>{label}</button>
              ))}
            </div>
            <button className="btn primary block mt12" disabled={!crossSelected.length}
              onClick={() => {
                const ids = crossSelected.slice(0, 3);
                setCrossOpen(false);
                ask(crossPrimary, difficulty, { relatedNodeIds: ids, bridgeType: crossBridge, fresh: true, regenerate: true });
              }}>
              生成跨领域题（{crossSelected.length} 个关联）
            </button>
          </div>
        </div>
      )}
    </>
  );
}
