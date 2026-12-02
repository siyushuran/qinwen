import React, { useState } from 'react';

// 因果图。节点和边都来自后端 JSON，点击节点在下面展开解释。
// 节点超过 12 个截断，坐标按 0-100 映射到画布。
export default function CausalGraph({ content = {}, onFill }) {
  const nodes = (Array.isArray(content.nodes) ? content.nodes : []).slice(0, 12)
    .map((n, i) => ({
      id: Number(n.id) || i + 1,
      label: String(n.label || '').slice(0, 10),
      desc: String(n.desc || '').slice(0, 200),
      x: Math.max(4, Math.min(96, Number(n.x) || 6)),
      y: Math.max(10, Math.min(90, Number(n.y) || 20)),
    }));
  const edges = (Array.isArray(content.edges) ? content.edges : []).slice(0, 20)
    .filter(e => Array.isArray(e) && e.length === 2)
    .map(e => [Number(e[0]), Number(e[1])]);
  const [selected, setSelected] = useState(nodes[0]?.id || 0);
  const [filled, setFilled] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [lastOk, setLastOk] = useState(false);
  const fill = content.fill && typeof content.fill === 'object' ? content.fill : null;
  if (!nodes.length) return <p className="muted">这张因果图还没准备好，回去练原题也能学会。</p>;

  const px = x => 30 + x * 4.3;
  const py = y => 24 + y * 1.8;
  const current = nodes.find(n => n.id === selected) || nodes[0];
  const check = () => {
    if (!fill || !filled.trim()) return;
    const target = nodes.find(n => n.id === Number(fill.node_id));
    const answer = String(fill.answer || target?.label || '').trim();
    const ok = answer ? filled.trim().replace(/\s/g, '').includes(answer.replace(/\s/g, '')) : true;
    setAttempted(true); setLastOk(ok);
    onFill?.(ok, filled.trim());
  };

  return (
    <div>
      <svg viewBox="0 0 500 210" role="img" aria-label="因果链" style={{ width: '100%', height: 'auto', display: 'block', background: 'var(--surface-1, #fff)', borderRadius: 10 }}>
        <defs>
          <marker id="qw-path-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M2 1L8 5L2 9" fill="none" stroke="var(--text-2, #666)" strokeWidth="1.5" />
          </marker>
        </defs>
        {edges.map(([a, b], i) => {
          const from = nodes.find(n => n.id === a), to = nodes.find(n => n.id === b);
          if (!from || !to) return null;
          return <line key={i} x1={px(from.x)} y1={py(from.y)} x2={px(to.x)} y2={py(to.y)} stroke="var(--text-2, #666)" strokeWidth="1.4" markerEnd="url(#qw-path-arrow)" />;
        })}
        {nodes.map(n => (
          <g key={n.id} onClick={() => setSelected(n.id)} style={{ cursor: 'pointer' }}>
            <rect x={px(n.x) - 44} y={py(n.y) - 16} width="88" height="32" rx="8"
              fill={n.id === selected ? 'var(--warn-soft, #faf1e0)' : 'var(--surface-2, #eef2f7)'}
              stroke={n.id === selected ? 'var(--warn, #b07d2b)' : 'var(--accent, #3b6ea8)'} strokeWidth="1" />
            <text x={px(n.x)} y={py(n.y) + 4} textAnchor="middle" fontSize="12" fill="var(--text, #1f2329)">{n.label}</text>
          </g>
        ))}
      </svg>
      {current && <div className="side-note" style={{ marginTop: 10 }}><b>{current.label}</b><br />{current.desc}</div>}
      {fill && (
        <div className="card" style={{ marginTop: 10, boxShadow: 'none' }}>
          <p className="small">把空出来的那一环补上。想不起来就点上面的方块再看一遍。</p>
          <div className="row">
            <input type="text" value={filled} onChange={e => { setFilled(e.target.value.slice(0, 30)); setAttempted(false); }} placeholder="填一个环节" />
            <button className="btn sm primary" onClick={check}>填好了</button>
          </div>
          {attempted && (
            <div className="side-note" style={{ marginTop: 8 }}>
              {lastOk ? '补对了，这条因果链你已经能自己接上。' : <>还没对上，这一环是 <b>{String(fill.answer || '').slice(0, 30)}</b>。点上面的方块看完再走。</>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
