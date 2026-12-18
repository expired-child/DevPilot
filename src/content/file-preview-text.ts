import { observeHighlight } from './file-preview-colors';

// 限制单次解析和着色的文本量，块内 UTF-16 偏移量用 Uint16Array 传输。
const BLOCK_SIZE = 4096;

async function* readBlocks(url: URL, referrerPolicy: ReferrerPolicy, signal: AbortSignal) {
  const response = await fetch(url, { referrerPolicy: referrerPolicy || undefined, signal });
  if (!response.ok || !response.body) throw new Error('无法读取文件');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let continued = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        pending += decoder.decode();
        // 超长行的尾段单独折行，后面的普通行恢复原有排版。
        const end = pending.indexOf('\n') + 1;
        if (continued && end) {
          yield { text: pending.slice(0, end), longLine: true };
          pending = pending.slice(end);
          continued = false;
        }
        if (pending) yield { text: pending, longLine: continued };
        return;
      }
      for (let offset = 0; offset < value.length; offset += BLOCK_SIZE) {
        pending += decoder.decode(value.subarray(offset, offset + BLOCK_SIZE), { stream: true });
        while (pending.length >= BLOCK_SIZE) {
          // 普通块按整行分隔。超长行分块折行显示，避免拆开代理对和 CRLF。
          let end: number = continued ? pending.indexOf('\n') + 1 : pending.lastIndexOf('\n', BLOCK_SIZE - 1) + 1;
          if (!end || end > BLOCK_SIZE) {
            end = BLOCK_SIZE;
            if (/[\r\uD800-\uDBFF]/.test(pending[end - 1])) end--;
          }
          const text = pending.slice(0, end);
          const startsMidLine: boolean = continued;
          continued = !text.endsWith('\n');
          yield { text, longLine: startsMidLine || continued };
          pending = pending.slice(end);
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function streamPreviewText(body: HTMLElement, status: HTMLElement, url: URL,
  referrerPolicy: ReferrerPolicy, signal: AbortSignal, sourceName?: string): void {
  const pre = document.createElement('pre');
  pre.tabIndex = 0;
  const load = new AbortController();
  const blocks = readBlocks(url, referrerPolicy, AbortSignal.any([load.signal, signal]));
  let colors: ReturnType<typeof observeHighlight> | undefined;
  let previousTop = 0;
  let previousTime = performance.now();
  let screens = 3;
  let line = 1;
  let atLineStart = true;
  // 分组跳过屏外排版，避免为每个小块单独维护浏览器布局状态。
  let group: HTMLDivElement | undefined;
  let reading = false;
  let finished = false;
  let frame = 0;

  const readNext = async () => {
    if (reading || finished || signal.aborted) return;
    reading = true;
    // 只对正在进行的读取计时，用户停下来阅读时不计入超时。
    const timer = window.setTimeout(() => load.abort(), 15000);
    try {
      const { value, done } = await blocks.next();
      if (signal.aborted) return;
      if (done) {
        finished = true;
        if (!pre.isConnected) status.textContent = '文件为空。';
        return;
      }
      const block = document.createElement('code');
      if (value.longLine) block.className = 'long-line';
      // 每块只生成一列行号，续行不重复编号，复制和查找仍使用原文。
      const numbers: number[] = [];
      for (let i = 0; i < value.text.length; i++) {
        if (atLineStart) numbers.push(line++);
        atLineStart = value.text[i] === '\n';
      }
      block.dataset.lines = numbers.join('\n');
      block.textContent = value.text;
      if (!group || group.childElementCount >= 8 || group.classList.contains('wrapped') !== value.longLine) {
        group = document.createElement('div');
        if (value.longLine) group.className = 'wrapped';
        pre.append(group);
      }
      group.append(block);
      if (!pre.isConnected) {
        body.prepend(pre);
        if (sourceName && CSS.highlights) colors = observeHighlight(pre, sourceName, signal);
      }
      status.hidden = true;
      colors?.observe(block);
      schedule();
    } catch {
      finished = true;
      if (signal.aborted) return;
      status.hidden = false;
      status.textContent = pre.isConnected ? '后续内容加载失败，你仍可下载文件。' : '无法加载预览，你仍可下载文件。';
    } finally {
      clearTimeout(timer);
      reading = false;
    }
  };
  // 按滚动速度预读，每帧最多追加一块。
  function schedule() {
    if (frame || finished || signal.aborted) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (pre.scrollHeight - pre.scrollTop > pre.clientHeight * (screens + 1)) return;
      void readNext();
    });
  }
  const resize = new ResizeObserver(schedule);
  resize.observe(pre);
  pre.addEventListener('scroll', () => {
    const now = performance.now();
    const speed = (pre.scrollTop - previousTop) / Math.max(1, now - previousTime);
    const fast = Math.abs(speed) > 8;
    if (fast) colors?.pause();
    screens = fast && speed > 0 ? 8 : 3;
    previousTop = pre.scrollTop;
    previousTime = now;
    schedule();
  }, { signal });
  signal.addEventListener('abort', () => {
    resize.disconnect();
    cancelAnimationFrame(frame);
    void blocks.return(undefined);
  }, { once: true });
  void readNext();
}
