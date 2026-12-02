import React, { useEffect, useState } from 'react';
import { api, toast } from '../api.js';
import { navigate } from '../App.jsx';
import { useRequestGuard } from '../hooks/useRequestGuard.js';
import IntuitionCard from '../components/IntuitionCard.jsx';
import CausalGraph from '../components/CausalGraph.jsx';
import MicroLab from '../components/MicroLab.jsx';

// 五级路径。每一级的扶持会逐步撤掉，图和提示不会一直挂着。
const STEPS = [
  { id: 1, name: '看个大概', help: '先看一张图，心里有个印象就行。', artifact: '一张图', pass: '合上图，能说出它是什么' },
  { id: 2, name: '动手试试', help: '拖一拖、点一点，亲手看看它怎么运作。', artifact: '一条操作记录', pass: '能说出你动了什么、结果怎么变' },
  { id: 3, name: '串起因果', help: '把局部串成一条线，搞清楚事情怎么一步步发生。', artifact: '一张因果图', pass: '能从头讲一遍，指出关键那一环' },
  { id: 4, name: '用大白话说出来', help: '真正懂了的标志，是你能不用专业词讲给别人听。', artifact: '几句能背下来的话', pass: '写出的那句话，外行听完能复述' },
  { id: 5, name: '记住它', help: '今天懂了，过几天可能就忘。做成几张小卡片。', artifact: '几张记忆卡', pass: '过几天回来，能靠卡片想起来' },
];
const MARKS = [
  { key: 'clear', label: '我大概知道' },
  { key: 'fuzzy', label: '说不上来' },
  { key: 'never', label: '完全没听过' },
];
const STAGE_DIFF = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 4 };
const statusLabel = s => ({ pass: '懂了', patch: '还差一点', redo: '再来一遍' })[s] || '没开始';

function MemoryRoom({ room }) {
  const [open, setOpen] = useState(false);
  return <div className="map-node">
    <b>{String(room.name || '').slice(0, 40)}</b>
    <div className="small">{String(room.image || '').slice(0, 80)}</div>
    <div className="side-note">{String(room.cue || '').slice(0, 100)}</div>
    <button className="btn sm ghost" onClick={() => setOpen(!open)}>{open ? '收起答案' : '点开看答案'}</button>
    {open && <p className="small">{String(room.answer || '').slice(0, 160)}</p>}
  </div>;
}

export default function Path({ domainId }) {
  const [state, setState] = useState(null);
  const [domain, setDomain] = useState(null);
  const [nodes, setNodes] = useState([]);
  const [view, setView] = useState('load');
  const [cardIdx, setCardIdx] = useState(0);
  const [marks, setMarks] = useState([]);
  const [stage, setStage] = useState(1);
  const [content, setContent] = useState(null);
  const [loadingContent, setLoadingContent] = useState(false);
  const [fillOk, setFillOk] = useState(false);
  const [stage4Fill, setStage4Fill] = useState('');
  const [stage4Checked, setStage4Checked] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [transferAnswer, setTransferAnswer] = useState('');
  const [transferResult, setTransferResult] = useState(null);
  const [quiz, setQuiz] = useState(null);
  const [quizPicked, setQuizPicked] = useState(-1);
  const [quizResult, setQuizResult] = useState(null);
  const contentGuard = useRequestGuard(); // 换阶段时作废在途请求，避免慢响应覆盖新阶段

  const load = async () => {
    try {
      const [s, d] = await Promise.all([
        api(`/api/path/state/${domainId}`),
        api(`/api/domains/${domainId}`),
      ]);
      setState(s);
      setDomain(d.domain);
      setNodes((d.nodes || []).filter(n => n.status === 'active' && n.parent_id !== null));
      if (!s.enabled) { setView('off'); return; }
      if (s.mark) {
        setMarks(s.mark.marks);
        setStage(s.mark.start_stage);
        setView('path');
      } else if (s.cards.length === 8) {
        setView('diagnose');
      } else {
        setView('intro');
      }
    } catch (e) { toast(e.message, 'err'); setView('error'); }
  };
  useEffect(() => { load(); }, [domainId]);

  const genCards = async () => {
    try {
      const r = await api(`/api/path/cards/${domainId}`, { method: 'POST', body: JSON.stringify({ domain_id: Number(domainId) }) });
      setState(prev => ({ ...prev, cards: r.cards, hash: r.hash }));
      setView(r.fallback ? 'fallback' : 'diagnose');
    } catch (e) { toast(e.message, 'err'); }
  };

  const pickMark = async value => {
    const next = [...marks.slice(0, cardIdx), value];
    setMarks(next);
    if (cardIdx < 7) { setCardIdx(cardIdx + 1); return; }
    try {
      const r = await api(`/api/path/mark/${domainId}`, { method: 'POST', body: JSON.stringify({ domain_id: Number(domainId), marks: next }) });
      setState(prev => ({ ...prev, mark: { marks: next, start_stage: r.start_stage } }));
      setStage(r.start_stage);
      setView('result');
    } catch (e) { toast(e.message, 'err'); }
  };

  const changeStart = async n => {
    try {
      const r = await api(`/api/path/mark/${domainId}`, { method: 'POST', body: JSON.stringify({ domain_id: Number(domainId), marks, start_stage: n }) });
      setState(prev => ({ ...prev, mark: { marks, start_stage: r.start_stage } }));
      setStage(r.start_stage);
      setView('path');
    } catch (e) { toast(e.message, 'err'); }
  };

  const loadStageContent = (n) => {
    setLoadingContent(true); setContent(null); setFillOk(false); setStage4Fill(''); setStage4Checked(false); setRegenerating(false); setQuizPicked(-1); setQuizResult(null); setQuiz(null);
    setTransferAnswer(''); setTransferResult(null);
    // 先读缓存，没有再生成；两步共用一次请求序号，切阶段时整体作废
    return contentGuard.run(async () => {
      const r = await api(`/api/path/content/${domainId}?stage=${n}`);
      if (r.content && Object.keys(r.content).length) return r.content;
      const g = await api(`/api/path/content/${domainId}`, { method: 'POST', body: JSON.stringify({ domain_id: Number(domainId), stage: n }) });
      return g.content;
    }, {
      // onSuccess/onError 只在响应仍然有效时触发，被新阶段顶掉的请求不会误清 loading
      onSuccess: (c) => { setContent(c); setLoadingContent(false); },
      onError: (e) => { toast(e.message, 'err'); setLoadingContent(false); },
    });
  };

  useEffect(() => { if (view === 'path' && stage) loadStageContent(stage); }, [view, stage]);

  const loadTransfer = async () => {
    try {
      const r = await api(`/api/path/content/${domainId}?stage=5&kind=transfer`);
      if (r.content && Object.keys(r.content).length) return r.content;
      const g = await api(`/api/path/content/${domainId}`, { method: 'POST', body: JSON.stringify({ domain_id: Number(domainId), stage: 5, kind: 'transfer' }) });
      return g.content;
    } catch (e) { toast(e.message, 'err'); return null; }
  };

  const saveArtifact = async (n, status, result = '') => {
    try {
      await api(`/api/path/artifact/${domainId}`, { method: 'POST', body: JSON.stringify({ domain_id: Number(domainId), stage: n, status, result }) });
      const s = await api(`/api/path/state/${domainId}`);
      setState(s);
      toast(status === 'pass' ? '这一步过了' : status === 'patch' ? '留了个标记，清单里能看到，以后能回来补' : '已记下，下次回来重看这一步', 'ok');
      if (status === 'pass' && n < 5) setStage(n + 1);
    } catch (e) { toast(e.message, 'err'); }
  };

  // 练两道题：直接调原版出题接口，题目和作答都走原版账本。
  const askQuiz = async () => {
    const pool = nodes.filter(n => n.parent_id !== null);
    if (!pool.length) { toast('这个领域还没有知识点，先去练原题', 'err'); return; }
    try {
      const node = pool[(stage - 1) % pool.length];
      const r = await api(`/api/questions`, { method: 'POST', body: JSON.stringify({ node_id: node.id, difficulty: STAGE_DIFF[stage] || 1, interleave: false }) });
      setQuiz(r.question); setQuizPicked(-1); setQuizResult(null);
    } catch (e) { toast(e.message, 'err'); }
  };
  const submitQuiz = async () => {
    if (!quiz || quizPicked < 0) return;
    const opt = (Array.isArray(quiz.options) ? quiz.options : [])[quizPicked];
    try {
      const r = await api(`/api/attempts`, { method: 'POST', body: JSON.stringify({ question_id: quiz.id, answer: opt, duration_ms: 0 }) });
      setQuizResult(r);
    } catch (e) { toast(e.message, 'err'); }
  };

  const toggle = async () => {
    try {
      const r = await api(`/api/path/toggle/${domainId}`, { method: 'POST', body: JSON.stringify({ domain_id: Number(domainId), enabled: !state.enabled }) });
      setState(prev => ({ ...prev, enabled: r.enabled }));
      setView(r.enabled ? 'intro' : 'off');
      toast(r.enabled ? '先弄懂已打开' : '已关掉，回到原来的练习方式', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };

  if (view === 'load') return <div className="card"><p className="muted">正在准备<span className="dots"></span></p></div>;
  if (view === 'error') return <div className="card"><p>加载失败，请刷新重试。</p><button className="btn" onClick={() => navigate('/')}>回到首页</button></div>;
  if (view === 'off') return (
    <div className="card enter">
      <h2>这个领域还没打开「先弄懂」</h2>
      <p className="muted">关着的时候，点领域卡片还是进原来的练习页，什么都没变。</p>
      <button className="btn primary" onClick={toggle}>打开先弄懂</button>
      <button className="btn ghost" onClick={() => navigate(`/learn/${domainId}`)}>去原来的练习页</button>
    </div>
  );

  const art = (n) => (state?.artifacts || []).find(a => a.stage === n && a.kind === 'stage');

  return (
    <>
      <div className="card enter">
        <div className="row between">
          <div>
            <h2>{domain?.name || '先弄懂'}</h2>
            <p className="muted small">先看懂，再回来练。这里答过的题会进原来的错题本和复习队列。</p>
          </div>
          <button className="btn sm ghost" onClick={() => navigate(`/learn/${domainId}`)}>去练习</button>
        </div>
      </div>

      {view === 'intro' && (
        <div className="card enter-d1">
          <h3>先问你 8 个问题</h3>
          <p className="muted">看看你已经知道多少，再决定从哪一步开始。不用查资料，凭第一感觉答。这不是考试。</p>
          <p className="muted small">这 8 道题问的是固定的 8 件事，比如你大概知不知道它在说什么，能不能记住。这里换成了这个领域的说法。你的答案是同一把尺子量出来的。</p>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn primary" onClick={genCards}>开始回答问题</button>
            <button className="btn ghost" onClick={toggle}>关掉这个功能</button>
          </div>
        </div>
      )}

      {view === 'fallback' && (
        <div className="card enter-d1">
          <h3>先用通用问题问问你</h3>
          <p className="muted">模型这会儿没生成出这个领域专属的问题，先用通用版。答案还是那三档，不影响判断。</p>
          <button className="btn primary" onClick={() => setView('diagnose')}>继续</button>
        </div>
      )}

      {view === 'diagnose' && state?.cards?.length === 8 && (
        <div className="card enter-d1">
          <div className="row between"><span className="small">第 {cardIdx + 1} 个，共 8 个</span><span className="small">{state.cards[cardIdx].dimension}</span></div>
          <div className="bar" style={{ height: 6, background: 'var(--line, #e5e7eb)', borderRadius: 99, overflow: 'hidden', margin: '10px 0' }}>
            <i style={{ display: 'block', height: '100%', width: `${Math.round(cardIdx / 8 * 100)}%`, background: 'var(--accent, #3b6ea8)' }} />
          </div>
          {cardIdx === 0 && <div className="side-note">先说清楚一件事。这 8 道题问的是固定的 8 件事，比如你大概知不知道它在说什么，能不能记住。这里换成了这个领域的说法。<br />你的答案是同一把尺子量出来的，以后学别的东西也能拿来比。</div>}
          <h3 style={{ fontSize: 18, margin: '14px 0' }}>{state.cards[cardIdx].question}</h3>
          <p className="muted small">第一反应选就行，选完马上告诉你一句正确的说法。</p>
          <div className="row" style={{ marginTop: 12 }}>
            {MARKS.map(m => <button key={m.key} className="btn" onClick={() => pickMark(m.key)}>{m.label}</button>)}
          </div>
          {marks[cardIdx] && state.cards[cardIdx].why && <div className="side-note" style={{ marginTop: 12 }}>{state.cards[cardIdx].why}</div>}
        </div>
      )}

      {view === 'result' && (
        <div className="card enter-d1">
          <h3>好了，知道从哪儿开始了</h3>
          <p className="muted">建议从 <b>{STEPS[stage - 1].name}</b> 开始。前面的可以先跳过，随时能改。</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, margin: '12px 0' }}>
            {STEPS.map(s => (
              <div key={s.id} className="row between" style={{ padding: '8px 10px', borderRadius: 8, background: s.id === stage ? 'var(--accent-soft, #eef4fb)' : 'transparent' }}>
                <span className="small">第 {s.id} 步 {s.name}{s.id === stage ? '　从这里开始' : ''}</span>
                <button className="btn sm ghost" onClick={() => changeStart(s.id)}>改到这里</button>
              </div>
            ))}
          </div>
          <button className="btn primary" onClick={() => setView('path')}>开始第 {stage} 步</button>
        </div>
      )}

      {view === 'path' && (
        <>
          <div className="chips mb12" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {STEPS.map(s => (
              <button key={s.id} className={`chip ${stage === s.id ? 'on' : ''}`} onClick={() => setStage(s.id)}>
                第 {s.id} 步 {s.name} · {statusLabel(art(s.id)?.status)}
              </button>
            ))}
          </div>

          <div className="card enter">
            <h3>第 {stage} 步 · {STEPS[stage - 1].name}</h3>
            <div className="side-note">
              <b>这一步做什么。</b>{STEPS[stage - 1].help}<br />
              <b>做完你会留下。</b>{STEPS[stage - 1].artifact}<br />
              <b>怎么算过关。</b>{STEPS[stage - 1].pass}
            </div>
          </div>

          <div className="card">
            <h3>{stage === 1 ? '看图，先有个大概印象' : stage === 2 ? '拖一拖，看看会发生什么' : stage === 3 ? '点图里的小方块，看那一格在说什么' : stage === 4 ? '用最简单的话写出来' : '先自己想，再点开看答案'}</h3>
            {loadingContent ? <p className="muted">正在准备<span className="dots"></span></p> : !content ? (
              <div><p className="muted">这一步还没准备好。</p><button className="btn sm" onClick={() => loadStageContent(stage)}>再试一次</button></div>
            ) : (
              <>
                {stage === 1 && <IntuitionCard content={content} onFill={ok => setFillOk(ok)} />}
                {stage === 2 && <MicroLab content={content} onFill={ok => setFillOk(ok)} />}
                {stage === 3 && <CausalGraph content={content} onFill={ok => setFillOk(ok)} />}
                {stage === 4 && (
                  <div>
                    <div className="side-note">{content.note}</div>
                    {content.reality && <p className="muted small" style={{ marginTop: 10 }}>有人问这跟我有什么关系，可以这么答。{content.reality}</p>}
                    {content.fill && <div className="card" style={{ boxShadow: 'none', marginTop: 10 }}>
                      <p className="small">{content.fill.question}</p>
                      <div className="row">
                        <input type="text" value={stage4Fill} onChange={e => { setStage4Fill(e.target.value.slice(0, 40)); setStage4Checked(false); }} placeholder="填一个词" />
                        <button className="btn sm primary" onClick={() => {
                          const answer = String(content.fill.answer || '').trim();
                          const ok = answer ? stage4Fill.trim().replace(/\s/g, '').includes(answer.replace(/\s/g, '')) : true;
                          setStage4Checked(true); setFillOk(ok);
                        }}>填好了</button>
                      </div>
                      {stage4Checked && <div className="side-note" style={{ marginTop: 8 }}>
                        {fillOk ? '补对了，这句话你已经能说出来。' : <>还没对上，这个空填 <b>{String(content.fill.answer || '').slice(0, 30)}</b>。看完再走。</>}
                      </div>}
                    </div>}
                  </div>
                )}
                {stage === 5 && (
                  <div className="chips" style={{ display: 'grid', gap: 10 }}>
                    {(content.rooms || []).slice(0, 4).map((r, i) => (
                      <MemoryRoom key={i} room={r} />
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="card">
            <h3>练两道题，做完立刻告诉你对错</h3>
            <p className="muted small">这就是原来轻问练的答题。选完提交，马上告诉你对错和原因，做错的自动进错题本。</p>
            {!quiz ? <button className="btn sm primary" onClick={askQuiz}>出一道题</button> : (
              <div>
                <p style={{ fontWeight: 600 }}>{quiz.stem}</p>
                {(Array.isArray(quiz.options) ? quiz.options : []).map((o, i) => (
                  <button key={i} className={`btn sm ${quizPicked === i ? 'primary' : 'ghost'}`} style={{ display: 'block', width: '100%', textAlign: 'left', margin: '6px 0' }} onClick={() => setQuizPicked(i)}>{o}</button>
                ))}
                {quizResult ? (
                  <div className="side-note">
                    <b>{quizResult.is_correct ? '答对了' : '答错了'}</b><br />
                    {quizResult.explanation}
                    {!quizResult.is_correct && <div className="small">这题已自动放进错题本，过几天会再让你做一遍。</div>}
                  </div>
                ) : <button className="btn sm primary" onClick={submitQuiz} disabled={quizPicked < 0}>提交</button>}
                <button className="btn sm ghost" onClick={askQuiz} style={{ marginTop: 8 }}>换一题</button>
              </div>
            )}
          </div>

          {stage < 5 && (
            <div className="card">
              <h3>把空出来的那一步补上</h3>
              <p className="muted small">刚才看的和拖的都有人帮你扶着。这一步把扶持撤掉一点，看你能不能自己补出来。填错了会告诉你答案，不影响往下走。</p>
              <div className="row" style={{ marginTop: 8 }}>
                <button className="btn sm primary" title="这一步过了，自动进入下一步" onClick={() => saveArtifact(stage, 'pass', fillOk ? '已补空' : '看过答案后继续')}>{fillOk ? '补出来了，下一步' : '知道了，下一步'}</button>
                <button className="btn sm ghost" title="留个标记，不进入下一步，以后在清单里能看到" onClick={() => saveArtifact(stage, 'patch', '先看懂再回来')}>还差一点，先记下</button>
                <button className="btn sm ghost" disabled={regenerating} title="换一份新的图解和补空题，重新看一遍" onClick={async () => {
                  setRegenerating(true);
                  toast('正在换一份，稍等一下', 'ok');
                  try {
                    const r = await api(`/api/path/content/${domainId}`, { method: 'POST', body: JSON.stringify({ stage, force: true }) });
                    if (!r.content || !Object.keys(r.content).length) throw new Error('新内容没生成出来，请再试一次');
                    setContent(r.content); setFillOk(false); setStage4Fill(''); setStage4Checked(false);
                    await saveArtifact(stage, 'redo', '');
                    toast('换好了，从上往下重新看一遍', 'ok');
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  } catch (e) { toast(e.message, 'err'); }
                  finally { setRegenerating(false); }
                }}>{regenerating ? '正在换一份…' : '没看懂，换一份重新看'}</button>
              </div>
            </div>
          )}

          {stage === 5 && (
            <div className="card">
              <h3>最后验一下是不是真懂</h3>
              <p className="muted small">这道题不问你记住了什么，问你认不认得出同一种结构。它不进掌握度，只记在这里。</p>
              {!transferResult ? (
                <div>
                  <button className="btn sm" onClick={async () => { const c = await loadTransfer(); if (c) setTransferResult({ ...c, pending: true }); }}>出一题</button>
                  {transferResult?.pending && (
                    <div style={{ marginTop: 10 }}>
                      <p>{transferResult.question}</p>
                      <input type="text" value={transferAnswer} onChange={e => setTransferAnswer(e.target.value.slice(0, 60))} placeholder="说出你的答案" />
                      <button className="btn sm primary" onClick={() => {
                        const ok = transferAnswer.trim().replace(/\s/g, '').includes(String(transferResult.answer || '').trim().replace(/\s/g, ''));
                        setTransferResult({ ...transferResult, pending: false, ok });
                        saveArtifact(5, 'transfer', JSON.stringify({ question: transferResult.question, answer: transferAnswer, ok }));
                      }}>提交</button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="side-note">
                  <b>{transferResult.ok ? '认出来了' : '还没认出来'}</b><br />
                  {transferResult.explain}
                  {!transferResult.ok && <div className="small">过几天这道题会再出现，到时候再试。</div>}
                </div>
              )}
              <div className="row" style={{ marginTop: 12 }}>
                <button className="btn sm primary" onClick={() => saveArtifact(5, 'pass', '已完成记忆卡')}>走完了</button>
                <button className="btn sm" onClick={() => navigate(`/learn/${domainId}`)}>回去练原题</button>
              </div>
            </div>
          )}
        </>
      )}

      <div className="card">
        <h3>你走过的痕迹</h3>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {STEPS.map(s => (
            <div key={s.id} className="row between" style={{ borderBottom: '1px solid var(--line, #eee)', padding: '6px 0' }}>
              <span className="small">第 {s.id} 步 {s.name} · 留下 {s.artifact}</span>
              <span className="pill">{statusLabel(art(s.id)?.status)}</span>
            </div>
          ))}
        </div>
        <p className="muted small" style={{ marginTop: 10 }}>这里填的东西和诊断答案都不写掌握度。掌握度还是只由做题和复习来算。</p>
      </div>
    </>
  );
}
