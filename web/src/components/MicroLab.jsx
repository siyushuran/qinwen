import React, { useState } from 'react';

// 微交互。拖滑块，立刻看到一句观察结论。
// 扶持递减的第二层：拖动前先让用户预测，拖完再对照，答错也能看到正确说法。
export default function MicroLab({ content = {}, onFill }) {
  const min = Number(content.min) || 0;
  const max = Number(content.max) || 100;
  const start = Number(content.value);
  const [value, setValue] = useState(Number.isFinite(start) ? Math.max(min, Math.min(max, start)) : Math.round((min + max) / 2));
  const [predicted, setPredicted] = useState('');
  const [checked, setChecked] = useState(false);
  const [lastOk, setLastOk] = useState(false);
  const fill = content.fill && typeof content.fill === 'object' ? content.fill : null;

  const ratio = max > min ? (value - min) / (max - min) : 0.5;
  const observe = ratio < 0.34 ? content.observe_low : ratio > 0.66 ? content.observe_high : content.observe_mid;
  const text = String(observe || '拖动后看看这里变成了什么。').slice(0, 160);

  const check = () => {
    if (!fill || !predicted.trim()) return;
    const answer = String(fill.answer || '').trim();
    const ok = answer ? predicted.trim().replace(/\s/g, '').includes(answer.replace(/\s/g, '')) : true;
    setChecked(true); setLastOk(ok);
    onFill?.(ok, predicted.trim());
  };

  return (
    <div>
      <div className="row between mb8">
        <b>{String(content.label || '拖一拖').slice(0, 40)}</b>
        <span className="pill">现在在 {value}</span>
      </div>
      <input type="range" min={min} max={max} value={value} onChange={e => { setValue(Number(e.target.value)); setChecked(false); }} />
      <div className="side-note">你看到的是 {text}</div>
      {fill && (
        <div className="card" style={{ marginTop: 10, boxShadow: 'none' }}>
          <p className="small">{String(fill.question || '先猜一下，拖到另一头会怎样。').slice(0, 120)}</p>
          <div className="row">
            <input type="text" value={predicted} onChange={e => setPredicted(e.target.value.slice(0, 40))} placeholder="先说你的猜测" />
            <button className="btn sm primary" onClick={check}>看对不对</button>
          </div>
          {checked && (
            <div className="side-note" style={{ marginTop: 8 }}>
              {lastOk ? '猜对了，你已经有感觉了。' : <>这次没猜中，答案是 <b>{String(fill.answer || '').slice(0, 30)}</b>。再拖一次看看。</>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
