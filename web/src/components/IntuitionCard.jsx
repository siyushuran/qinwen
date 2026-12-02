import React, { useState } from 'react';

// 直觉图。只渲染后端 JSON 里有的形状，组件不自己补内容。
// 场景超过 6 幕、形状超过 30 个时截断，避免模型输出失控把页面撑爆。
export default function IntuitionCard({ content = {}, onFill }) {
  const [scene, setScene] = useState(0);
  const [filled, setFilled] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [lastOk, setLastOk] = useState(false);
  const scenes = (Array.isArray(content.scenes) ? content.scenes : []).slice(0, 6);
  const fill = content.fill && typeof content.fill === 'object' ? content.fill : null;
  if (!scenes.length) return <p className="muted">这张图还没准备好，回去练原题也能学会。</p>;
  const idx = Math.min(scene, scenes.length - 1);
  const cur = scenes[idx];

  const shapeNodes = (Array.isArray(cur.shapes) ? cur.shapes : []).slice(0, 30).map((s, i) => {
    const t = s.type;
    const label = typeof s.label === 'string' ? s.label.slice(0, 20) : '';
    if (t === 'rect') {
      const x = Number(s.x) || 0, y = Number(s.y) || 0, w = Number(s.w) || 80, h = Number(s.h) || 34;
      return <g key={i}><rect x={x} y={y} width={w} height={h} rx="8" fill="var(--surface-2, #eef2f7)" stroke="var(--accent, #3b6ea8)" strokeWidth="1" />
        {label && <text x={x + w / 2} y={y + h / 2 + 4} textAnchor="middle" fontSize="12" fill="var(--text, #1f2329)">{label}</text>}</g>;
    }
    if (t === 'circle') {
      const x = Number(s.x) || 0, y = Number(s.y) || 0, r = Number(s.r) || 16;
      return <g key={i}><circle cx={x} cy={y} r={r} fill="var(--warn-soft, #faf1e0)" stroke="var(--warn, #b07d2b)" strokeWidth="1" />
        {label && <text x={x} y={y + 4} textAnchor="middle" fontSize="11" fill="var(--text, #1f2329)">{label}</text>}</g>;
    }
    if (t === 'line') {
      const x1 = Number(s.x1) || 0, y1 = Number(s.y1) || 0, x2 = Number(s.x2) || 0, y2 = Number(s.y2) || 0;
      return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--accent, #3b6ea8)" strokeWidth="1.5" />;
    }
    return null;
  });

  // 补空题是练习，不是关卡。点完一定给反馈，错了亮出答案，照常能往下走。
  const check = () => {
    if (!fill || !filled.trim()) return;
    const answer = String(fill.answer || '').trim();
    const ok = answer ? filled.trim().replace(/\s/g, '').includes(answer.replace(/\s/g, '')) : true;
    setAttempted(true);
    setLastOk(ok);
    onFill?.(ok, filled.trim());
  };

  return (
    <div>
      <svg viewBox="0 0 440 200" role="img" aria-label={cur.title || '直觉图'} style={{ width: '100%', height: 'auto', display: 'block', background: 'var(--surface-1, #fff)', borderRadius: 10 }}>
        {shapeNodes}
      </svg>
      <p className="center small" style={{ marginTop: 8 }}>
        <b>{String(cur.title || '').slice(0, 60)}</b>
        {cur.caption ? ` ${String(cur.caption).slice(0, 80)}` : ''}
      </p>
      <div className="row mb8" style={{ justifyContent: 'center' }}>
        <button className="btn sm ghost" onClick={() => setScene((idx - 1 + scenes.length) % scenes.length)}>上一张</button>
        <span className="muted small">{idx + 1} / {scenes.length}</span>
        <button className="btn sm ghost" onClick={() => setScene((idx + 1) % scenes.length)}>下一张</button>
      </div>
      {fill && idx === scenes.length - 1 && (
        <div className="card" style={{ marginTop: 10, boxShadow: 'none' }}>
          <p className="small">把刚才那张图的关键一步补出来。想不起来就翻回前面再看一遍。</p>
          <div className="row">
            <input type="text" value={filled} onChange={e => { setFilled(e.target.value.slice(0, 40)); setAttempted(false); }} placeholder="填一个词" />
            <button className="btn sm primary" onClick={check}>填好了</button>
          </div>
          {attempted && (
            <div className="side-note" style={{ marginTop: 8 }}>
              {lastOk ? '补对了，这一步你已经能自己说出来。' : <>还没对上，这个空填 <b>{String(fill.answer || '').slice(0, 30)}</b>。看完再点下面的按钮就行。</>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
