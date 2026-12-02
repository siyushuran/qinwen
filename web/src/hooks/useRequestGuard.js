import { useCallback, useRef, useState } from 'react';

/**
 * 请求守卫：把「旧响应覆盖新状态」和「连点重复提交」收在一处。
 * 手写序号已复发两次（11-27 难度建议、12-02 理论卡与综合挑战），新页面别再复制 useRef(0)。
 *
 *   const guard = useRequestGuard();
 *   const data = await guard.run(() => api('/x'), { onSuccess: setX, onError: e => toast(e.message) });
 *   guard.invalidate();                                   // 切题/卸载时让在途请求作废
 *   const g = useRequestGuard({ single: true });          // 防连点，按钮可用 g.busy 置灰
 *
 * run 返回：被采纳的响应数据；被顶掉、被作废或失败时返回 null。
 */
export function useRequestGuard({ single = false } = {}) {
  const seqRef = useRef(0);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);

  // 让当前在途请求作废：序号一变，回来的响应就认不上了
  const invalidate = useCallback(() => { seqRef.current += 1; }, []);

  const run = useCallback(async (task, { onSuccess, onError } = {}) => {
    if (single && busyRef.current) return null;
    const seq = ++seqRef.current;
    if (single) { busyRef.current = true; setBusy(true); }
    try {
      const data = await task();
      if (seq !== seqRef.current) return null;
      onSuccess?.(data);
      return data;
    } catch (e) {
      if (seq === seqRef.current) onError?.(e);
      return null;
    } finally {
      if (single) { busyRef.current = false; setBusy(false); }
    }
  }, [single]);

  return { run, invalidate, busy };
}
