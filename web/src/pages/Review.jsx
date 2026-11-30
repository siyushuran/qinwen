import React, { useEffect, useState } from 'react';
import { api, toast } from '../api.js';
import { navigate } from '../App.jsx';

function preview(text, max = 88) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export default function Review() {
  const [due, setDue] = useState([]);
  const [loading, setLoading] = useState(true);
  const [done, setDone] = useState(false);

  const load = async () => {
    try {
      const data = await api('/api/review');
      setDue(data.due);
    } catch (e) { toast(e.message, 'err'); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  // 复习队列过完后跳回来，页面顶部给一个完成提示
  useEffect(() => {
    const check = () => setDone(new URLSearchParams((location.hash.split('?')[1] || '')).get('done') === '1');
    check();
    window.addEventListener('hashchange', check);
    return () => window.removeEventListener('hashchange', check);
  }, []);

  const openQuestion = (n) => {
    const qid = n.question?.id;
    navigate(`/learn/${n.domain_id}?q=${qid || 0}&node=${n.id}&mode=review`);
  };

  return (
    <>
      <div className="card enter pulse-ring">
        <div className="row between">
          <h2>🔁 今日复习</h2>
          <button className="btn ghost sm" onClick={() => navigate('/palace')}>🏛️ 记忆宫殿</button>
        </div>
        {done && !loading && (
          <div className="chip mt8" style={{ background: 'var(--grad-soft)' }}>✅ 今日复习已完成</div>
        )}
        {loading ? (
          <p className="muted">正在查看到期清单<span className="dots"></span></p>
        ) : due.length === 0 ? (
          <div className="empty">
            <span className="emoji">🍃</span>
            <p>今天没有到期的复习题</p>
            <p className="muted small">去练几个新点，或做一轮练习攒点复习</p>
          </div>
        ) : (
          <>
            <p className="sub mb12">{due.length} 道题到期，已按薄弱度与逾期时间优先排序</p>
            <ul style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {due.map((n, i) => {
                const q = n.question;
                return (
                  <li key={n.id} className="map-node wave-item" style={{ animationDelay: `${i * 0.06}s`, cursor: 'pointer' }}
                    onClick={() => openQuestion(n)}>
                    <span style={{ width: 12, height: 12, borderRadius: '50%', flexShrink: 0,
                      background: q?.was_wrong ? 'var(--err, #f43f5e)' : 'var(--accent)' }} />
                    <div className="grow">
                      <div style={{ fontWeight: 600, lineHeight: 1.5 }}>{q ? preview(q.stem) : n.name}</div>
                      <div className="muted small mt8">
                        {n.name}{' · '}
                        {q?.was_wrong ? '最近做错' : q ? '最近做过' : '暂未找到代表题'}
                        {n.recent_n > 0 ? ` · 近 7 天 ${n.recent_n} 题 · 正确率 ${n.recent_rate}%` : ' · 近 7 天无作答'}
                        {` · 掌握 ${Math.round(n.mastery * 100)}%`}
                      </div>
                    </div>
                    {n.recent_n > 0 && n.weakness >= 0.5 && <span className="chip" style={{ background: 'var(--surface-2)' }}>薄弱</span>}
                    <span className="btn sm primary">去复习</span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>

      <div className="card enter-d1">
        <div className="row between">
          <div>
            <strong>💡 复习是怎么安排的</strong>
            <p className="muted small mt8">每道题取这个知识点最近做错的一题（没错过就取最近做过的）。答完点「下一道复习题」会重新拉取到期清单，刚答过的点自动移出，直到今日清空。答对 → 间隔自动拉长；答错 → 明天重新练。</p>
          </div>
        </div>
      </div>
    </>
  );
}
