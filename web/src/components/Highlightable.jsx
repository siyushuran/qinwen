import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, toast } from '../api.js';

// 把已划线片段在原文中高亮：用最长的匹配优先，避免短片段切断长片段
function markText(text, highlights) {
  if (!text || !highlights?.length) return text;
  const segments = highlights
    .map(h => (typeof h.text === 'string' ? h.text.trim() : ''))
    .filter(t => t.length >= 2 && text.includes(t))
    .sort((a, b) => b.length - a.length);
  if (!segments.length) return text;

  const nodes = [];
  let rest = text;
  let guard = 0;
  while (rest && guard++ < 100) {
    let hit = -1, hitSeg = '';
    for (const seg of segments) {
      const i = rest.indexOf(seg);
      if (i >= 0 && (hit < 0 || i < hit)) { hit = i; hitSeg = seg; }
    }
    if (hit < 0) { nodes.push(rest); break; }
    if (hit > 0) nodes.push(rest.slice(0, hit));
    nodes.push(<mark key={`${hitSeg}-${hit}-${nodes.length}`} className="hl-mark" title="已划线">{hitSeg}</mark>);
    rest = rest.slice(hit + hitSeg.length);
  }
  return nodes;
}

/**
 * 可划线文本：选中文字后浮出「划线」按钮，保存后原文高亮显示。
 * 桌面走 mouseup；触屏走 touchend + selectionchange 兜底——
 * 手机上系统选字往往不派发 mouseup，只靠 mouseup 会导致浮层永远不出现。
 * highlightList: 已保存的划线（用于高亮）；onAdded: 新增成功回调
 * meta: { source, question_id, node_id, domain_id }
 *
 * 浮层挂到 document.body：题目卡带入场动画（transform 常驻），
 * 若把 position:fixed 的浮层留在卡片内部，浏览器会以卡片为定位基准，
 * 选区坐标就被解释成卡片内偏移，表现为浮层「乱飘」。
 * 同时保存选区 Range 的快照，滚动/缩放时重新定位，避免选区移动而浮层不动。
 */
export default function Highlightable({ text, highlights = [], meta = {}, onAdded, className = '', style }) {
  const ref = useRef(null);
  const popupRef = useRef(null);
  const rangeRef = useRef(null);
  const timerRef = useRef(null);
  const [pending, setPending] = useState(null); // {text, x, y}
  const [saving, setSaving] = useState(false);

  // 用 Range 快照重新计算浮层位置；取首行（触屏取末行）作锚点，
  // 避免多行选区的整体外接矩形把按钮甩到远离落点的地方。
  const position = useCallback(() => {
    const range = rangeRef.current;
    const el = popupRef.current;
    if (!range || !el) return;
    const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 || r.height > 0);
    // 选区所在 DOM 已被换掉（换题等），别留着孤零零的浮层
    if (!rects.length) { setPending(null); rangeRef.current = null; return; }
    const coarse = window.matchMedia?.('(pointer: coarse)').matches;
    const anchor = coarse ? rects[rects.length - 1] : rects[0];
    const w = el.offsetWidth || 200;
    const h = el.offsetHeight || 40;
    const gap = 8;
    const edge = 8;
    const x = Math.max(edge, Math.min(anchor.left + anchor.width / 2 - w / 2, window.innerWidth - w - edge));
    const below = anchor.bottom + gap;
    const above = anchor.top - h - gap;
    let y = coarse ? below : above;
    if (y < edge || y + h > window.innerHeight - edge) {
      const flip = coarse ? above : below;
      y = flip >= edge && flip + h <= window.innerHeight - edge
        ? flip
        : Math.max(edge, Math.min(y, window.innerHeight - h - edge));
    }
    setPending(prev => (prev && (prev.x !== x || prev.y !== y) ? { ...prev, x, y } : prev));
  }, []);

  // 统一选区捕获：桌面/触屏/系统长按菜单三条路径都汇到这里
  const capture = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const selected = sel.toString().trim();
    if (selected.length < 2 || selected.length > 2000) return;
    // 只允许在自身节点内选中，避免跨区块误划
    const anchorNode = ref.current;
    if (!anchorNode || !anchorNode.contains(sel.anchorNode) || !anchorNode.contains(sel.focusNode)) return;
    const range = sel.getRangeAt(0).cloneRange(); // 快照：选区被清空后仍需用它定位
    const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 || r.height > 0);
    if (!rects.length) return;
    const coarse = window.matchMedia?.('(pointer: coarse)').matches;
    const anchor = coarse ? rects[rects.length - 1] : rects[0];
    // 先用估值落位，浮层渲染后再用实测尺寸校准（在 paint 前完成，不会闪一下）
    const x = Math.max(8, Math.min(anchor.left + anchor.width / 2 - 100, window.innerWidth - 208));
    const y = coarse ? anchor.bottom + 8 : anchor.top - 48;
    rangeRef.current = range;
    setPending(prev => (prev?.text === selected && prev.x === x && prev.y === y
      ? prev : { text: selected, x, y }));
  }, []);

  const scheduleCapture = useCallback((delay) => {
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(capture, delay);
  }, [capture]);

  const onMouseUp = () => requestAnimationFrame(capture);
  const onTouchEnd = () => scheduleCapture(120); // 等浏览器把系统选区建好

  // 触屏/系统菜单可能既不派发 mouseup 也不派发 touchend，用 selectionchange 兜底
  useEffect(() => {
    const onChange = () => scheduleCapture(160);
    document.addEventListener('selectionchange', onChange);
    return () => {
      clearTimeout(timerRef.current);
      document.removeEventListener('selectionchange', onChange);
    };
  }, [scheduleCapture]);

  // 浮层出现后用真实宽高校准位置；仅在「新选区」时跑，位置更新不会触发循环
  useLayoutEffect(() => { if (pending) position(); }, [pending?.text, position]);

  // 页面或嵌套滚动容器滚动、窗口缩放时，跟着选区走（capture 捕获冒泡前的 scroll）
  const open = Boolean(pending);
  useEffect(() => {
    if (!open) return;
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    return () => {
      window.removeEventListener('scroll', position, true);
      window.removeEventListener('resize', position);
    };
  }, [open, position]);

  // 换题/换文本时丢弃旧选区快照，避免下一题还挂着上一题的浮层
  useEffect(() => {
    rangeRef.current = null;
    setPending(null);
  }, [text]);

  const save = async () => {
    const payload = pending; // 先存快照：点击按钮可能让浏览器清空选区
    if (!payload || saving) return;
    setSaving(true);
    try {
      const r = await api('/api/highlights', {
        method: 'POST',
        body: JSON.stringify({ text: payload.text, ...meta }),
      });
      toast('已加入划线收藏', 'ok');
      onAdded?.(r.highlight);
      window.getSelection()?.removeAllRanges();
    } catch (e) {
      toast(e.message || '划线保存失败', 'err');
    } finally {
      setSaving(false);
      setPending(null);
      rangeRef.current = null;
    }
  };

  // 点别处收起：pointerdown 同时覆盖鼠标 / 触摸 / 触控笔
  useEffect(() => {
    if (!pending) return;
    const close = (e) => { if (!e.target.closest?.('.hl-pop')) { setPending(null); rangeRef.current = null; } };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [pending]);

  const content = useMemo(() => markText(text, highlights), [text, highlights]);
  return (
    <>
      <div ref={ref} className={`highlightable ${className}`} style={style}
        onMouseUp={onMouseUp} onTouchEnd={onTouchEnd}>
        {content}
      </div>
      {pending && createPortal(
        <div ref={popupRef} className="hl-pop" style={{ left: pending.x, top: pending.y }}>
          <button className="hl-btn" onClick={save} disabled={saving}>
            {saving ? '保存中…' : '✍️ 划线收藏'}
          </button>
          <span className="hl-count">{pending.text.length} 字</span>
        </div>,
        document.body,
      )}
    </>
  );
}
