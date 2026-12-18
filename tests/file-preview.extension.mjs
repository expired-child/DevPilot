import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import { chromium } from 'playwright';

const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
const [loader] = manifest.content_scripts[0].js;
const browser = await chromium.launch();
const context = await browser.newContext();

try {
  const site = 'https://preview.test';
  // 使用构建后的内容脚本和真实 Chromium 下载事件，仅替换扩展消息环境。
  await context.addInitScript(() => {
    globalThis.parsedBlocks = new Map();
    const post = globalThis.Worker.prototype.postMessage;
    globalThis.Worker.prototype.postMessage = function (...args) {
      if (args[0]?.fileName === 'dense.json') {
        const { text } = args[0];
        globalThis.parsedBlocks.set(text, (globalThis.parsedBlocks.get(text) ?? 0) + 1);
      }
      return post.apply(this, args);
    };
    globalThis.chrome ??= {};
    globalThis.chrome.runtime = {
      getURL: (asset) => `/extension/${asset}`,
      onMessage: { addListener: () => {} },
      sendMessage: async (message) => {
        if (message.type === 'GET_SHORTCUT_BINDINGS') globalThis.devpilotReady = true;
        else globalThis.downloadRequest = message;
        return { ok: true };
      },
    };
  });
  await context.route(`${site}/extension/**`, (route) => route.fulfill({
    path: `dist/${new URL(route.request().url()).pathname.slice('/extension/'.length)}`,
    contentType: 'text/javascript',
  }));
  const source = "-- 示例\nCREATE TABLE `demo` (`id` BIGINT NOT NULL AUTO_INCREMENT, `start` DATETIME, `name` VARCHAR(20) DEFAULT '<script>throw new Error(1)</script>');";
  const javaSource = 'public class Demo { private String name = "示例"; }';
  const plainSource = 'CREATE TABLE\n\n这是一段普通文本';
  const longSource = `SELECT 1;\n${' '.repeat(100_000)}DROP TABLE demo;\n${'SELECT 2;\n'.repeat(100)}`;
  await context.route(`${site}/`, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `
      <a href="/files/migration.SQL">查看 SQL</a>
      <a href="/files/Demo.java">查看 Java</a>
      <a href="/files/notes.txt">查看文本</a>
      <a href="/files/long.sql">查看大文件</a>
      <a href="/files/photo.png?signature=token" download><span>查看图片</span></a>
      <a href="/api/file?id=42&amp;fileName=clip.webm" download>查看视频</a>
      <a href="/api/file?id=43" download="missing.webm">失效附件</a>
      <a href="/files/setup.exe" download="setup.sql">安装包</a>
      <a href="/files/system.iso" download>镜像</a>
      <a href="https://files.test/remote.png">跨站图片</a>
    `,
  }));
  await context.route(`${site}/files/migration.SQL`, (route) => route.fulfill({
    contentType: 'application/octet-stream',
    headers: { 'content-disposition': 'attachment; filename="migration.SQL"' },
    body: source,
  }));

  await context.route(`${site}/files/Demo.java`, (route) => route.fulfill({ contentType: 'text/plain', body: javaSource }));
  await context.route(`${site}/files/notes.txt`, (route) => route.fulfill({ contentType: 'text/plain', body: plainSource }));
  await context.route(`${site}/files/long.sql`, (route) => route.fulfill({ contentType: 'text/plain', body: longSource }));

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=', 'base64');
  await context.route(`${site}/files/photo.png?**`, (route) => route.fulfill({
    contentType: 'image/png',
    headers: { 'content-disposition': 'attachment; filename="photo.png"' },
    body: png,
  }));
  await context.route('https://files.test/remote.png', (route) => route.fulfill({
    contentType: 'image/png',
    body: png,
  }));
  await context.route(`${site}/api/file?id=43`, (route) => route.fulfill({ status: 404 }));
  await context.route(/\/files\/(setup\.exe|system\.iso)$/, (route) => route.fulfill({
    contentType: 'application/octet-stream',
    headers: { 'content-disposition': `attachment; filename="${route.request().url().split('/').pop()}"` },
    body: '下载测试数据',
  }));

  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const downloads = [];
  page.on('download', (download) => downloads.push(download));
  await page.goto(site);
  await page.addScriptTag({ url: `/extension/${loader}` });
  await page.waitForFunction(() => globalThis.devpilotReady, undefined, { timeout: 5000 });
  await page.getByRole('link', { name: '查看 SQL' }).click({ noWaitAfter: true, timeout: 5000 });
  const preview = page.getByRole('dialog', { name: 'migration.SQL' });
  const sql = preview.locator('pre');
  await sql.waitFor();
  assert.equal(await sql.textContent(), source);
  const tokenColor = async (code, pattern, selector = 'code') => {
    const handle = await code.elementHandle();
    const result = await page.waitForFunction(({ el, pattern, selector }) => {
      const re = new RegExp(pattern);
      for (const [name, highlight] of globalThis.CSS.highlights) {
        if (!name.startsWith('devpilot-')) continue;
        for (const range of highlight) {
          const parent = range.startContainer.parentElement;
          if (!el.contains(parent) || !parent.matches(selector)) continue;
          const value = range.startContainer.data.slice(range.startOffset, range.endOffset);
          if (re.test(value)) return globalThis.getComputedStyle(parent, '::highlight(' + name + ')').color;
        }
      }
    }, { el: handle, pattern: pattern.source, selector }, { timeout: 5000 });
    return result.jsonValue();
  };
  const colors = await Promise.all([/^CREATE TABLE$/, /^DATETIME$/, /^20$/, /^-- 示例$/, /^'<script>/, /^`id`$/]
    .map((pattern) => tokenColor(sql, pattern)));
  assert.equal(new Set(colors).size, colors.length);
  assert.equal(await tokenColor(sql, /^AUTO_INCREMENT$/), colors[0]);
  assert.equal(await tokenColor(sql, /^BIGINT$/), colors[1]);
  assert.equal(await sql.locator('script').count(), 0);
  assert.equal(await sql.textContent(), source);
  const desktop = page.viewportSize();
  assert.ok((await sql.boundingBox()).width > 900, '宽屏应展开长 SQL');
  assert.ok((await preview.boundingBox()).height - (await sql.boundingBox()).height <= 48);
  await page.setViewportSize({ width: 360, height: 320 });
  assert.ok(await sql.evaluate((el) => el.scrollWidth > el.clientWidth));
  assert.ok(await preview.evaluate((el) => el.scrollWidth === el.clientWidth));
  await page.setViewportSize(desktop);
  assert.equal(downloads.length, 0);
  assert.equal(page.url(), `${site}/`);
  const saved = page.waitForEvent('download');
  await preview.getByRole('button', { name: '下载文件' }).click();
  const attachment = await saved;
  assert.equal(attachment.suggestedFilename(), 'migration.SQL');
  assert.equal(attachment.url(), `${site}/files/migration.SQL`);
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'detached' });

  await page.getByRole('link', { name: '查看 Java' }).click();
  const java = page.getByRole('dialog', { name: 'Demo.java' });
  const javaCode = java.locator('pre');
  assert.notEqual(await tokenColor(javaCode, /^public$/), await tokenColor(javaCode, /^"示例"$/));
  assert.equal(await javaCode.textContent(), javaSource);
  await java.getByRole('button', { name: '关闭' }).click();

  await page.getByRole('link', { name: '查看文本' }).click();
  const notes = page.getByRole('dialog', { name: 'notes.txt' });
  const plain = notes.locator('pre');
  await plain.waitFor();
  const lineNumbers = pre => pre.evaluate(el => Array.from(el.querySelectorAll('code'),
    block => block.dataset.lines).filter(Boolean).join('\n'));
  assert.equal(await lineNumbers(plain), '1\n2\n3');
  assert.ok(await plain.locator('code').evaluate(el =>
    globalThis.getComputedStyle(el, '::before').content.includes('1')));
  assert.equal(await plain.textContent(), plainSource);
  assert.equal(await plain.locator('span').count(), 0);
  await notes.getByRole('button', { name: '关闭' }).click();

  // 大量短数字与标点会让 JSON 几乎每个字符都生成一个高亮节点。
  const denseSource = '[\n' + Array.from({ length: 24000 }, (_, i) => '  [1,2,3,4,5,6,7,8,9,' + i + '],\n').join('') + '  []\n]';
  const openText = async (name, body) => {
    await context.route(`${site}/files/${name}`, (route) => route.fulfill({ body }));
    await page.evaluate((name) => {
      const link = globalThis.document.createElement('a');
      link.href = '/files/' + name;
      link.textContent = name;
      globalThis.document.body.append(link);
    }, name);
    await page.getByRole('link', { name, exact: true }).click();
    const pre = page.getByRole('dialog', { name }).locator('pre');
    await pre.waitFor();
    return pre;
  };
  const scrollToEnd = async (pre, length) => {
    await pre.evaluate(async (el, length) => {
      for (let i = 0; i < 500 && el.textContent.length < length; i++) {
        el.scrollTop = el.scrollHeight;
        el.scrollLeft = el.scrollWidth;
        await new Promise(globalThis.requestAnimationFrame);
      }
      el.scrollTop = el.scrollHeight;
      el.scrollLeft = el.scrollWidth;
    }, length);
  };
  // 选中跨屏内容会让浏览器对被跳过的块恢复排版，同时核对选区和浏览器显示的原文。
  const checkSelection = async (pre, source) => {
    const value = await pre.evaluate(async el => {
      const selection = globalThis.getSelection();
      selection.selectAllChildren(el);
      await new Promise(globalThis.requestAnimationFrame);
      await new Promise(globalThis.requestAnimationFrame);
      const result = { selected: selection.toString(), rendered: el.innerText };
      selection.removeAllRanges();
      return result;
    });
    assert.ok(value.selected === source, '跨块选区应与原文完全一致');
    assert.ok(value.rendered === source, '选区排版不能增加或丢失换行');
  };
  const singleSource = '[' + '1,2,3,4,'.repeat(9000) + '12345]';
  const single = await openText('single.json', singleSource);
  await tokenColor(single, /^1$/);
  const firstSize = (await single.textContent()).length;
  const firstCount = await single.locator('code').count();
  await single.hover();
  await page.mouse.wheel(0, 5000);
  await single.locator('code').nth(firstCount).waitFor();
  assert.ok((await single.textContent()).length > firstSize);
  await scrollToEnd(single, singleSource.length);
  assert.equal(await lineNumbers(single), '1');
  await checkSelection(single, singleSource);
  await tokenColor(single, /^12345$/);
  await page.keyboard.press('Escape');

  const denseCode = await openText('dense.json', denseSource);
  await tokenColor(denseCode, /^1$/);
  const initial = await denseCode.textContent();
  assert.ok(initial.length < 32768 && denseSource.startsWith(initial), '首屏只读取少量内容');
  await denseCode.hover();
  await page.mouse.wheel(0, 5000);
  await denseCode.locator('code').nth(1).waitFor();
  assert.ok((await denseCode.textContent()).length > initial.length);
  // 连续下滑时只追加原文，停下后再对当前位置着色。
  const scrollResult = await denseCode.evaluate(async (el) => {
    let added = 0;
    const observer = new globalThis.MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeName === 'SPAN') added++;
        }
      }
    });
    const start = el.scrollTop;
    observer.observe(el, { subtree: true, childList: true });
    for (let i = 0; i < 40; i++) {
      el.scrollTop += 500;
      await new Promise(globalThis.requestAnimationFrame);
    }
    observer.disconnect();
    return { added, top: el.scrollTop - start };
  });
  assert.ok(scrollResult.top > 18000, '连续滚动应持续加载后续文本');
  assert.equal(scrollResult.added, 0, '连续滚动时不应反复创建高亮节点');
  await tokenColor(denseCode, /^1$/, 'code:not(:first-child), div:not(:first-child) > code');
  await scrollToEnd(denseCode, denseSource.length);
  assert.equal(await denseCode.textContent(), denseSource);
  await checkSelection(denseCode, denseSource);
  await tokenColor(denseCode, /^1$/, 'div:last-child > code:last-child');
  assert.equal(await denseCode.locator('span').count(), 0);
  assert.ok(await denseCode.evaluate(() => [...globalThis.CSS.highlights.values()].reduce((sum, h) => sum + h.size, 0) < 16384));
  await denseCode.evaluate((el) => { el.scrollTop = 0; });
  await tokenColor(denseCode, /^1$/, 'div:first-child > code:first-child');
  // 最近两个视区直接复用着色范围，超过这个范围后仍应命中偏移量缓存。
  const revisit = async index => {
    const code = denseCode.locator('code').nth(index);
    await code.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await tokenColor(denseCode, /^1$/, 'div:nth-child(' + (Math.floor(index / 8) + 1) + ') > code:nth-child(' + (index % 8 + 1) + ')');
  };
  const targets = [3, 6, 9, 12];
  const parseCounts = () => denseCode.evaluate((el, indices) => {
    const blocks = el.querySelectorAll('code');
    return indices.map(i => globalThis.parsedBlocks.get(blocks[i].textContent));
  }, targets);
  for (const index of targets) await revisit(index);
  const parsed = await parseCounts();
  assert.ok(parsed.every(n => n > 0));
  for (const index of targets) await revisit(index);
  assert.deepEqual(await parseCounts(), parsed);
  await page.keyboard.press('Escape');

  await denseCode.waitFor({ state: 'detached' });
  await page.waitForFunction(() => ![...globalThis.CSS.highlights.keys()].some(name => name.startsWith('devpilot-')), undefined, { timeout: 3000 });

  const logSource = '日志😀\r\n'.repeat(56000) + '文件末尾';
  const log = await openText('large.log', logSource);
  await scrollToEnd(log, logSource.length);
  assert.equal(await log.textContent(), logSource);
  assert.ok(await lineNumbers(log) === Array.from({ length: 56001 }, (_, i) => i + 1).join('\n'));
  await page.keyboard.press('Escape');

  const mixedSource = 'x'.repeat(4100) + '\r\n\n末行';
  const mixed = await openText('mixed.txt', mixedSource);
  await scrollToEnd(mixed, mixedSource.length);
  assert.equal(await lineNumbers(mixed), '1\n2\n3');
  assert.equal(await mixed.textContent(), mixedSource);
  await page.keyboard.press('Escape');

  await page.getByRole('link', { name: '查看大文件' }).click();
  const long = page.getByRole('dialog', { name: 'long.sql' });
  const longCode = long.locator('pre');
  await tokenColor(longCode, /^SELECT$/);
  await scrollToEnd(longCode, longSource.length);
  assert.equal(await longCode.textContent(), longSource);
  assert.equal(await lineNumbers(longCode), Array.from({ length: 102 }, (_, i) => i + 1).join('\n'));
  await longCode.locator('code').filter({ hasText: 'DROP TABLE' }).scrollIntoViewIfNeeded();
  await tokenColor(longCode, /^DROP(?: TABLE)?$/);
  assert.ok((await longCode.boundingBox()).height >= desktop.height * 0.88);
  assert.ok(await longCode.evaluate((el) => el.scrollHeight > el.clientHeight));
  assert.ok(await long.evaluate((el) => el.scrollHeight === el.clientHeight));
  // 模拟宿主页面在捕获阶段接管 Esc，预览关闭后页面快捷键应恢复。
  await page.evaluate(() => {
    globalThis.document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      globalThis.document.body.dataset.escaped = 'yes';
    }, { capture: true, once: true });
  });
  await longCode.focus();
  await page.keyboard.press('Escape');
  await long.waitFor({ state: 'detached' });
  assert.equal(await page.locator('body').getAttribute('data-escaped'), null);
  assert.equal(downloads.length, 1);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('body').getAttribute('data-escaped'), 'yes');

  await page.getByRole('link', { name: '查看图片' }).click({ noWaitAfter: true });
  const photo = page.getByRole('dialog', { name: 'photo.png' });
  await photo.getByRole('img', { name: 'photo.png' }).waitFor();
  assert.equal(await photo.getByRole('img').evaluate((image) => image.decode().then(() => image.naturalWidth)), 1);
  assert.equal(downloads.length, 1);
  await photo.getByRole('button', { name: '关闭' }).click();

  const videoData = await page.evaluate(async () => {
    const canvas = globalThis.document.createElement('canvas');
    const drawing = canvas.getContext('2d');
    const stream = canvas.captureStream(30);
    const recorder = new globalThis.MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const data = new Promise((resolve) => recorder.addEventListener('dataavailable', ({ data }) => resolve(data.arrayBuffer()), { once: true }));
    recorder.start();
    drawing.fillRect(0, 0, 10, 10);
    await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
    recorder.stop();
    for (const track of stream.getTracks()) track.stop();
    return Array.from(new Uint8Array(await data));
  });
  await context.route(`${site}/api/file?id=42&fileName=clip.webm`, (route) => route.fulfill({
    contentType: 'video/webm',
    headers: { 'content-disposition': 'attachment; filename="clip.webm"' },
    body: Buffer.from(videoData),
  }));
  await page.getByRole('link', { name: '查看视频' }).click({ noWaitAfter: true });
  const video = page.getByRole('dialog', { name: 'clip.webm' });
  const player = video.locator('video');
  await video.getByText('正在加载预览…').waitFor({ state: 'hidden' });
  assert.equal(await player.evaluate((media) => media.readyState >= 1 && media.controls), true);
  assert.equal(downloads.length, 1);
  await video.getByRole('button', { name: '关闭' }).click();

  await page.getByRole('link', { name: '失效附件' }).click({ noWaitAfter: true });
  const missing = page.getByRole('dialog', { name: 'missing.webm' });
  await missing.getByText('无法加载预览，你仍可下载文件。').waitFor();
  assert.equal(await missing.getByRole('button', { name: '下载文件' }).isEnabled(), true);
  await missing.getByRole('button', { name: '关闭' }).click();

  for (const label of ['安装包', '镜像']) {
    const direct = page.waitForEvent('download', { timeout: 5000 });
    await page.getByRole('link', { name: label }).click({ noWaitAfter: true });
    await direct;
    assert.equal(await page.getByRole('dialog').count(), 0);
  }
  await page.getByRole('link', { name: '跨站图片' }).click();
  const remote = page.getByRole('dialog', { name: 'remote.png' });
  await remote.getByRole('img', { name: 'remote.png' }).waitFor();
  assert.equal(await page.evaluate(() => globalThis.downloadRequest), undefined);
  await remote.getByRole('button', { name: '下载文件' }).click({ noWaitAfter: true });
  await page.waitForFunction(() => globalThis.downloadRequest?.url === 'https://files.test/remote.png');
  assert.equal(page.url(), `${site}/`);
  process.stdout.write('网页点击预览与主动下载验证通过\n');
} finally {
  await browser.close();
}
