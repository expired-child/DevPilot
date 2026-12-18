// 按预览隔离注册表，避免和网页或其他预览的高亮重名。
const palette = ['#ffab83', '#7fd9ef', '#a5d68c', '#a1a6af', '#f5cf82', '#f0aada', '#a8bbff', '#ffa2a2'];
const CACHE_BLOCKS = 64;

export function observeHighlight(pre: HTMLElement, fileName: string, signal: AbortSignal) {
  const prefix = 'devpilot-' + crypto.getRandomValues(new Uint32Array(1))[0] + '-';
  const sheet = new CSSStyleSheet();
  const layers = palette.map((color, index) => {
    const name = prefix + index;
    sheet.insertRule('code::highlight(' + name + ') { color: ' + color + '; }');
    const layer = new Highlight();
    CSS.highlights.set(name, layer);
    return layer;
  });
  const root = pre.getRootNode() as ShadowRoot;
  root.adoptedStyleSheets.push(sheet);

  // 缓存紧凑的偏移量，不缓存语法树。仅为当前视口及最近回看的两块保留着色范围。
  const cache = new Map<HTMLElement, Uint16Array>();
  const visible = new Set<HTMLElement>();
  const nearby = new Set<HTMLElement>();
  const painted = new Map<HTMLElement, StaticRange[]>();
  let worker: Worker | undefined;
  let current: HTMLElement | undefined;
  let frame = 0;
  let ready = false;
  let resume = 0;
  function paint(block: HTMLElement, tokens: Uint16Array) {
    const node = block.firstChild;
    if (!node || painted.has(block)) return;
    const ranges: StaticRange[] = [];
    for (let i = 0; i < tokens.length; i += 3) {
      const range = new StaticRange({
        startContainer: node, startOffset: tokens[i + 1],
        endContainer: node, endOffset: tokens[i + 2],
      });
      layers[tokens[i]].add(range);
      ranges.push(range);
    }
    painted.set(block, ranges);
    if (ranges.length) pre.classList.add('syntax-preview');
  }

  function trim() {
    let remaining = painted.size - visible.size - 2;
    for (const [block, ranges] of painted) {
      if (remaining <= 0) break;
      if (visible.has(block)) continue;
      const tokens = cache.get(block)!;
      ranges.forEach((range, i) => layers[tokens[i * 3]].delete(range));
      painted.delete(block);
      remaining--;
    }
    for (const block of cache.keys()) {
      if (cache.size <= CACHE_BLOCKS) break;
      if (!painted.has(block) && !visible.has(block)) cache.delete(block);
    }
  }

  function update() {
    frame = 0;
    if (signal.aborted || resume) return;
    for (const block of visible) {
      const tokens = cache.get(block);
      if (tokens && !painted.has(block)) {
        paint(block, tokens);
        schedule();
        break;
      }
    }
    trim();
    if (!ready || current) return;
    // 同时只派发一块。快速滚动时跳过已经离开预读区的任务。
    current = [...visible, ...nearby].find(block => !cache.has(block));
    if (!current) return;
    const text = current.textContent ?? '';
    if (worker) worker.postMessage({ fileName, text });
    else {
      void import('./file-preview-highlight').then(({ parsePreview }) => {
        if (!signal.aborted) complete(parsePreview(fileName, text));
      }).catch(() => complete(new Uint16Array()));
    }
  }

  function schedule() {
    if (!frame && !signal.aborted) frame = requestAnimationFrame(update);
  }

  function complete(tokens: Uint16Array) {
    if (!current || signal.aborted) return;
    cache.set(current, tokens);
    current = undefined;
    schedule();
  }

  function fallback() {
    worker?.terminate();
    worker = undefined;
    current = undefined;
    ready = true;
    schedule();
  }

  function watch(set: Set<HTMLElement>, rootMargin: string) {
    return new IntersectionObserver(entries => {
      for (const entry of entries) {
        const block = entry.target as HTMLElement;
        if (!entry.isIntersecting) {
          set.delete(block);
          continue;
        }
        set.add(block);
        if (set !== visible) continue;
        const tokens = cache.get(block);
        if (tokens) {
          cache.delete(block);
          cache.set(block, tokens);
        }
        const ranges = painted.get(block);
        if (ranges) {
          painted.delete(block);
          painted.set(block, ranges);
        }
      }
      schedule();
    }, { root: pre, rootMargin });
  }

  const viewport = watch(visible, '200px');
  const prefetch = watch(nearby, '1600px');
  signal.addEventListener('abort', () => {
    worker?.terminate();
    clearTimeout(resume);
    viewport.disconnect();
    prefetch.disconnect();
    cancelAnimationFrame(frame);
    layers.forEach((layer, i) => {
      if (CSS.highlights.get(prefix + i) === layer) CSS.highlights.delete(prefix + i);
    });
  }, { once: true });

  void import('./file-preview.worker?worker&inline').then(({ default: Parser }) => {
    if (signal.aborted) return;
    worker = new Parser();
    worker.onmessage = ({ data }: MessageEvent<Uint16Array>) => complete(data);
    worker.onerror = fallback;
    ready = true;
    schedule();
  }).catch(fallback);

  return {
    observe(block: HTMLElement) {
      viewport.observe(block);
      prefetch.observe(block);
    },
    // 快速掠过时暂缓注册范围，已着色的邻近块仍可立即回看。
    pause() {
      clearTimeout(resume);
      resume = window.setTimeout(() => {
        resume = 0;
        schedule();
      }, 65);
    },
  };
}
