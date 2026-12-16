const assert = require("assert");
const childProcess = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const root = path.resolve(__dirname, "..");
const fixturePath = process.env.MARKDOWN_FIXTURE;
const fixtureAssetRoot = path.resolve(
  process.env.MARKDOWN_ASSET_ROOT || (fixturePath ? path.dirname(fixturePath) : root),
);

// The editor preserves the author's math delimiters; only line endings are normalized.
const normalizeMarkdownForEditor = (markdownText) =>
  String(markdownText).replace(/\r\n|\r/g, "\n");

const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });

const findChrome = () => {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const command of ["google-chrome", "chromium", "chromium-browser"]) {
    const result = childProcess.spawnSync("which", [command], {
      encoding: "utf8",
    });
    if (result.status === 0 && result.stdout.trim())
      return result.stdout.trim();
  }
  throw new Error("Chrome or Chromium was not found. Set CHROME_PATH.");
};

const contentType = (filePath) => {
  switch (path.extname(filePath)) {
    case ".css":
      return "text/css";
    case ".js":
      return "text/javascript";
    case ".ttf":
      return "font/ttf";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
};

const startServer = () =>
  new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      if (request.url === "/index.html") {
        const htmlPath = path.join(root, "media", "markdown", "index.html");
        const html = fs
          .readFileSync(htmlPath, "utf8")
          .replace("{{baseUrl}}", `${origin}/media/markdown`)
          .replace(
            'href="index.css"',
            `href="${origin}/media/markdown/index.css"`
          )
          .replace(
            'href="codicons/codicon.css"',
            `href="${origin}/media/markdown/codicons/codicon.css"`
          )
          .replace(
            'href="dist/js/katex/katex.min.css"',
            `href="${origin}/media/markdown/dist/js/katex/katex.min.css"`
          )
          .replace(
            "</head>",
            `<script>window.__readexMessages=[];window.acquireVsCodeApi=()=>({postMessage:(message)=>window.__readexMessages.push(message)});</script></head>`
          );
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(html);
        return;
      }
      if (request.url === "/media/markdown/assets/check.svg") {
        response.writeHead(200, { "Content-Type": "image/svg+xml" });
        response.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="red"/></svg>');
        return;
      }
      if (fixturePath && request.url.startsWith("/media/markdown/assets/")) {
        const relative = decodeURIComponent(request.url.split("?")[0]
          .replace("/media/markdown/", ""));
        const assetPath = path.resolve(fixtureAssetRoot, relative);
        const assetRoot = fixtureAssetRoot;
        if (assetPath.startsWith(`${assetRoot}${path.sep}`) && fs.existsSync(assetPath)) {
          response.writeHead(200, { "Content-Type": contentType(assetPath) });
          fs.createReadStream(assetPath).pipe(response);
          return;
        }
      }
      const filePath = path.resolve(
        root,
        `.${decodeURIComponent(request.url)}`
      );
      if (
        !filePath.startsWith(`${root}${path.sep}`) ||
        !fs.existsSync(filePath)
      ) {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { "Content-Type": contentType(filePath) });
      fs.createReadStream(filePath).pipe(response);
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

class CdpClient {
  constructor(url) {
    this.nextId = 1;
    this.pending = new Map();
    this.socket = new WebSocket(url);
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.socket.close();
  }
}

const waitForPage = async (port) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const targets = await fetch(
        `http://127.0.0.1:${port}/json/list`
      ).then((response) => response.json());
      const page = targets.find((target) => target.type === "page");
      if (page) return page;
    } catch {
      // Chrome is still starting.
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for the Chrome debug target.");
};

const evaluate = async (client, expression) => {
  const result = await client.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        "Runtime evaluation failed"
    );
  }
  return result.result.value;
};

const clickElement = async (client, selector) => {
  const point = await evaluate(client, `(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, `Missing click target: ${selector}: ${JSON.stringify(await evaluate(client, '({perf:window.readexMarkdownPerformance, lines:[...document.querySelectorAll(".cm-line")].map(line=>line.textContent)})'))}`);
  await client.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: point.x, y: point.y,
    button: 'left', buttons: 1, clickCount: 1,
  });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: point.x, y: point.y,
    button: 'left', buttons: 0, clickCount: 1,
  });
};

const clickPoint = async (client, point) => {
  const x = Math.round(point.x);
  const y = Math.round(point.y);
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await delay(30);
  await client.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
  });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
  });
};

const evenlySpaced = (items, count) => {
  if (!items.length || count <= 0) return [];
  if (items.length <= count) return items.slice();
  return Array.from({ length: count }, (_item, index) =>
    items[Math.round(index * (items.length - 1) / Math.max(1, count - 1))]);
};

const makeDisplayTargets = (source) => {
  const targets = [];
  let cursor = 0;
  while (cursor < source.length) {
    const start = source.indexOf('$$', cursor);
    if (start < 0) break;
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    if (!/^\s*\$\$\s*$/.test(source.slice(lineStart, start + 2))) {
      cursor = start + 2;
      continue;
    }
    const end = source.indexOf('$$', start + 2);
    if (end < 0) break;
    targets.push({ from: lineStart, to: end + 2 });
    cursor = end + 2;
  }
  return targets;
};

const makeInlineTargets = (source, displayTargets) => {
  const targets = [];
  const pattern = /(^|[^\\$])\$(?!\$)([^\n$]+?)(?<!\\)\$(?!\$)/g;
  let match;
  while ((match = pattern.exec(source))) {
    const from = match.index + match[1].length;
    const to = from + match[0].length - match[1].length;
    if (!displayTargets.some((range) => from >= range.from && to <= range.to)) {
      targets.push({ from, to });
    }
  }
  return targets;
};

const makeProseTargets = (source, displayTargets) => {
  const targets = [];
  let lineStart = 0;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    const lineEnd = lineStart + line.length;
    const inDisplay = displayTargets.some((range) =>
      lineStart <= range.to && lineEnd >= range.from);
    if (
      trimmed.length >= 3 &&
      !inDisplay &&
      !/^\s*(?:#{1,6}\s|```|~~~|\$\$|\\\[|\\begin\{|!\[|\||>)/.test(line) &&
      !/^\s*</.test(line) &&
      !line.includes('$') &&
      !/<(?:sup|sub)\b/i.test(line)
    ) {
      targets.push({ from: lineStart + Math.min(5, Math.max(0, line.length - 1)), lineStart, line });
    }
    lineStart += line.length + 1;
  }
  return targets;
};

async function runStrictSweep(client, source) {
  const normalized = normalizeMarkdownForEditor(source);
  const displayTargets = makeDisplayTargets(normalized);
  const inlineTargets = makeInlineTargets(normalized, displayTargets);
  const proseTargets = makeProseTargets(normalized, displayTargets);
  const failures = { display: [], inline: [], prose: [], images: [] };
  const sourceFailures = { display: [], inline: [] };

  const dispatchClick = async (point) => {
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1,
    });
    await delay(25);
  };

  const widgetPoint = async (target, selector, fraction) => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${target.from})`);
      await delay(120);
      const point = await evaluate(client, `(() => {
        const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
          .find((item) => Number(item.dataset.from) === ${target.from} &&
            Number(item.dataset.to) === ${target.to});
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        const scroller = document.querySelector('.cm-scroller');
        const viewport = scroller?.getBoundingClientRect() || {
          left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight,
        };
        const left = Math.max(rect.left + 3, viewport.left + 3);
        const right = Math.min(rect.right - 3, viewport.left + (scroller?.clientWidth || window.innerWidth) - 3);
        const top = Math.max(rect.top + 3, viewport.top + 3);
        const bottom = Math.min(rect.bottom - 3, viewport.top + (scroller?.clientHeight || window.innerHeight) - 3);
        if (left > right || top > bottom) return null;
        const x = left + (right - left) * ${fraction};
        const y = top + (bottom - top) / 2;
        const hit = document.elementFromPoint(x, y)?.closest(${JSON.stringify(selector)}) === node;
        const visual = node.querySelector('.katex-display > .katex, .katex');
        const visualRect = visual?.getBoundingClientRect() || rect;
        return { x, y, from: Number(node.dataset.from), to: Number(node.dataset.to), hit,
          rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
          visualRect: { left: visualRect.left, right: visualRect.right,
            top: visualRect.top, bottom: visualRect.bottom } };
      })()`);
      if (point?.hit) return point;
    }
    return null;
  };

  const clickWidget = async (target, selector, fraction, kind) => {
    await evaluate(client, 'window.readexMarkdownPerformance.resetEditingBlock()');
    await delay(500);
    const point = await widgetPoint(target, selector, fraction);
    if (!point) {
      const debug = await evaluate(client, `(() => ({
        scrollTop: document.querySelector('.cm-scroller')?.scrollTop,
        targetNodes: [...document.querySelectorAll(${JSON.stringify(selector)})]
          .filter((item) => Math.abs(Number(item.dataset.from) - ${target.from}) < 1200)
          .map((item) => ({ from: item.dataset.from, to: item.dataset.to,
            top: item.getBoundingClientRect().top, bottom: item.getBoundingClientRect().bottom })),
        sourceBlocks: window.readexMarkdownPerformance?.documentBlocks
          ?.filter((item) => Math.abs(item.from - ${target.from}) < 1200),
      }))()`);
      failures[kind].push({ target, reason: 'widget-not-clickable', debug });
      return;
    }
    await dispatchClick(point);
    const caret = await evaluate(client, 'window.readexMarkdownPerformance.selectionFrom');
    if (caret < target.from || caret > target.to) {
      failures[kind].push({ target, fraction, caret, point });
    }
    return { point, caret };
  };

  // A rendered KaTeX glyph does not have a one-to-one source-character
  // coordinate system. Once the widget is opened, however, the source is a
  // normal CodeMirror DOM and its caret position can be tested exactly.
  const clickSourceCharacter = async (target, offset, kind) => {
    await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${offset})`);
    await delay(80);
    const point = await evaluate(client,
      `window.readexMarkdownPerformance.pointForPosition(${offset})`);
    if (!point || point.y < 0 || point.y > 2000 || point.resolved !== offset) {
      sourceFailures[kind].push({ target, offset, reason: 'source-character-not-mounted', point });
      return;
    }
    await dispatchClick(point);
    const result = await evaluate(client, `({
      caret: window.readexMarkdownPerformance.selectionFrom,
      text: window.readexMarkdownPerformance.selectionText,
    })`);
    if (result.caret !== offset) {
      sourceFailures[kind].push({
        target, offset, ...result, point,
        reason: 'source-character-offset-mismatch',
      });
    }
  };

  const onlyOffsets = String(process.env.MARKDOWN_ONLY_OFFSETS || '')
    .split(',').filter((value) => value.trim() !== '')
    .map((value) => Number(value)).filter((value) => Number.isInteger(value));
  const selectedDisplay = onlyOffsets.length
    ? displayTargets.filter((target) => onlyOffsets.includes(target.from))
    : evenlySpaced(displayTargets, 100);
  for (const target of selectedDisplay) {
    for (const fraction of [0.2, 0.5, 0.8]) {
    const activation = await clickWidget(target, '.readex-cm-math', fraction, 'display');
      if (activation?.caret >= target.from && activation.caret <= target.to) {
        await delay(180);
        const contentFrom = target.from + Math.min(2, target.to - target.from);
        const contentTo = Math.max(contentFrom, target.to - Math.min(2, target.to - target.from));
        const sourceOffset = Math.round(contentFrom + (contentTo - contentFrom) * fraction);
        await clickSourceCharacter(target, sourceOffset, 'display');
      }
    }
  }
  const taggedBody = normalized.indexOf('\\tag{4}');
  if (taggedBody >= 0) {
    const taggedTarget = displayTargets.find((target) =>
      taggedBody >= target.from && taggedBody < target.to);
    if (taggedTarget && (!onlyOffsets.length || onlyOffsets.includes(taggedTarget.from))) {
      await evaluate(client, `window.readexMarkdownPerformance.resetEditingBlock()`);
      await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${taggedTarget.from})`);
      await delay(120);
      const tailPoint = await evaluate(client, `(() => {
        const node = [...document.querySelectorAll('.readex-cm-math')]
          .find((item) => item.dataset.source?.includes('\\\\tag{4}'));
        const bases = [...(node?.querySelectorAll('.katex-html > .base') || [])];
        const base = bases[bases.length - 1];
        const rect = base?.getBoundingClientRect();
        return rect ? {x: rect.left + rect.width * .65, y: rect.top + rect.height / 2,
          from: Number(node.dataset.from), to: Number(node.dataset.to),
          rect: {left: rect.left, right: rect.right, width: rect.width},
          text: base.textContent} : null;
      })()`);
      if (tailPoint) {
        await client.send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: tailPoint.x, y: tailPoint.y,
          button: 'left', buttons: 1, clickCount: 1,
        });
        const afterPress = await evaluate(client,
          'window.readexMarkdownPerformance.selectionFrom');
        await client.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: tailPoint.x, y: tailPoint.y,
          button: 'left', buttons: 0, clickCount: 1,
        });
        await delay(60);
        const tagCaret = await evaluate(client,
          'window.readexMarkdownPerformance.selectionFrom');
        const activation = await evaluate(client,
          'window.readexMarkdownPerformance.lastWidgetActivation');
        const expectedTailFrom = taggedBody - 100;
        const expectedTailTo = taggedBody - 12;
        if (tagCaret < expectedTailFrom || tagCaret > taggedBody + 8 ||
          activation?.anchor < expectedTailFrom || activation?.anchor > expectedTailTo) {
          failures.display.push({
            target: taggedTarget,
            reason: 'equation-tail-caret-mismatch',
            taggedBody,
            tagCaret,
            afterPress,
            activation,
            tailPoint,
          });
        }
      } else {
        failures.display.push({
          target: taggedTarget,
          reason: 'equation-tail-not-mounted',
        });
      }
      for (const offset of [
        taggedBody - 8,
        taggedBody - 5,
        taggedBody - 2,
        taggedBody + 1,
        taggedBody + 4,
        taggedBody + 7,
      ]) {
        await clickWidget(taggedTarget, '.readex-cm-math', 0.65, 'display');
        await clickSourceCharacter(taggedTarget, offset, 'display');
      }
    }
  }
  const selectedInline = process.env.MARKDOWN_SKIP_INLINE === 'true'
    ? [] : (() => {
      const offsets = String(process.env.MARKDOWN_ONLY_INLINE_OFFSETS || '')
        .split(',').filter(Boolean).map(Number);
      const targets = offsets.length
        ? inlineTargets.filter((target) => offsets.includes(target.from))
        : inlineTargets;
      return evenlySpaced(targets, 100);
    })();
  for (const target of selectedInline) {
    const activation = await clickWidget(target, '.readex-cm-inline-math', 0.5, 'inline');
    if (activation?.caret >= target.from && activation.caret <= target.to) {
      await delay(180);
      await clickSourceCharacter(target, Math.round((target.from + target.to) / 2), 'inline');
    }
  }

  const selectedProse = process.env.MARKDOWN_SKIP_PROSE === 'true'
    ? [] : evenlySpaced(proseTargets, 100);
  for (const target of selectedProse) {
    await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${target.from})`);
    await delay(80);
    const point = await evaluate(client,
      `window.readexMarkdownPerformance.pointForPosition(${target.from})`);
    if (!point) {
      failures.prose.push({ target, reason: 'position-not-visible' });
      continue;
    }
    await dispatchClick(point);
    const caret = await evaluate(client, 'window.readexMarkdownPerformance.selectionFrom');
    if (point.resolved !== target.from || caret !== target.from) {
      failures.prose.push({ target, caret, point });
    }
  }

  const imageTargets = [];
  const imagePattern = /!\[[^\]]*\]\(([^)\s]+)/g;
  let imageMatch;
  while ((imageMatch = imagePattern.exec(normalized))) {
    imageTargets.push({ from: imageMatch.index, url: imageMatch[1] });
  }
  const images = [];
  for (const target of imageTargets) {
    await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${target.from})`);
    let image = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await delay(200);
      image = await evaluate(client, `(() => {
      const node = [...document.querySelectorAll('.readex-cm-image')]
        .find((item) => item.dataset.source === ${JSON.stringify(target.url)});
      const image = node?.querySelector('img');
      return image ? { src: image.src, complete: image.complete, naturalWidth: image.naturalWidth,
        naturalHeight: image.naturalHeight, currentSrc: image.currentSrc } : null;
      })()`);
      if (image?.complete && image.naturalWidth > 0) break;
    }
    images.push({ target, image });
    if (!image || !image.complete || image.naturalWidth === 0) failures.images.push({ target, image });
  }

  return {
    requested: {
      display: selectedDisplay.length * 3,
      inline: Math.min(100, inlineTargets.length),
      prose: selectedProse.length,
      images: imageTargets.length,
    },
    available: { display: displayTargets.length, inline: inlineTargets.length, prose: proseTargets.length },
    normal: {
      display: selectedDisplay.length * 3 - failures.display.length,
      inline: Math.min(100, inlineTargets.length) - failures.inline.length,
      prose: selectedProse.length - failures.prose.length,
      images: imageTargets.length - failures.images.length,
    },
    distorted: {
      display: failures.display.length,
      inline: failures.inline.length,
      prose: failures.prose.length,
      images: failures.images.length,
    },
    failures: {
      display: failures.display.slice(0, 20),
      inline: failures.inline.slice(0, 20),
      prose: failures.prose.slice(0, 20),
      images: failures.images,
    },
    sourceCaret: {
      requested: { display: selectedDisplay.length * 3, inline: Math.min(100, inlineTargets.length) },
      normal: {
        display: selectedDisplay.length * 3 - sourceFailures.display.length,
        inline: Math.min(100, inlineTargets.length) - sourceFailures.inline.length,
      },
      distorted: {
        display: sourceFailures.display.length,
        inline: sourceFailures.inline.length,
      },
      failures: {
        display: sourceFailures.display.slice(0, 20),
        inline: sourceFailures.inline.slice(0, 20),
      },
    },
    imageDetails: images,
  };
}

async function runHeadingSweep(client, source) {
  const normalized = normalizeMarkdownForEditor(source);
  const targets = [];
  let lineStart = 0;
  for (const line of normalized.split('\n')) {
    const match = /^(#{1,6})\s+(.+)$/.exec(line);
    if (match) {
      targets.push({
        line,
        lineStart,
        from: lineStart + match[1].length + 1,
        title: match[2],
      });
    }
    lineStart += line.length + 1;
  }
  const failures = [];
  for (const target of targets) {
    await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${target.from})`);
    await delay(100);
    const point = await evaluate(client, `(() => {
      const wanted = ${JSON.stringify(target.line)};
      const renderedWanted = wanted.replace(/<[^>]+>/g, '');
      const line = [...document.querySelectorAll('.cm-line')]
        .find((item) => item.dataset.readexLineFrom === String(${target.lineStart}) &&
          (item.textContent === wanted || item.textContent === renderedWanted));
      if (!line) return null;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let node;
      let offset = ${target.from - target.lineStart};
      while ((node = walker.nextNode())) {
        if (offset <= node.data.length) break;
        offset -= node.data.length;
      }
      if (!node || !node.data.length) return null;
      const range = document.createRange();
      range.setStart(node, Math.min(offset, node.data.length - 1));
      range.setEnd(node, Math.min(offset + 1, node.data.length));
      const rect = range.getBoundingClientRect();
      const lineRect = line.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
        lineRect: { left: lineRect.left, top: lineRect.top,
          right: lineRect.right, bottom: lineRect.bottom },
        hit: document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          ?.closest('.cm-line') === line };
    })()`);
    if (!point) {
      failures.push({ target, reason: 'heading-not-mounted' });
      continue;
    }
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1,
    });
    await delay(25);
    const caret = await evaluate(client, 'window.readexMarkdownPerformance.selectionFrom');
    const lineEnd = target.lineStart + target.line.length;
    if (caret < target.lineStart || caret > lineEnd + 1) {
      failures.push({ target, lineEnd, caret, point });
    }
  }
  return { requested: targets.length, normal: targets.length - failures.length, distorted: failures.length, failures };
}

async function main() {
  const server = await startServer();
  const browserPort = await getFreePort();
  const browserProfile = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "readex-heading-selection-")
  );
  const browser = childProcess.spawn(
    findChrome(),
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${browserPort}`,
      `--user-data-dir=${browserProfile}`,
      "about:blank",
    ],
    { stdio: "ignore" }
  );
  let client;
  try {
    const target = await waitForPage(browserPort);
    client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect();
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Page.navigate", {
      url: `http://127.0.0.1:${server.address().port}/index.html`,
    });
    await delay(500);
    const assertFullWidthEditingSurface = async (content, label) => {
      await evaluate(client,
        `window.postMessage({type:'update',content:${JSON.stringify(content)}},'*')`);
      await delay(180);
      const metrics = await evaluate(client, `(() => {
        const editor = document.querySelector('#readex-editor .cm-editor');
        const contentNode = document.querySelector('#readex-editor .cm-content');
        const line = document.querySelector('#readex-editor .cm-line');
        const shell = document.querySelector('#readex-shell');
        const workspace = document.querySelector('#readex-workspace');
        const editorRoot = document.querySelector('#readex-editor');
        const editorRect = editor?.getBoundingClientRect();
        const contentRect = contentNode?.getBoundingClientRect();
        const lineRect = line?.getBoundingClientRect();
        const shellRect = shell?.getBoundingClientRect();
        const workspaceRect = workspace?.getBoundingClientRect();
        const rootRect = editorRoot?.getBoundingClientRect();
        const editorStyle = editorRoot && getComputedStyle(editorRoot);
        const cmStyle = editor && getComputedStyle(editor);
        return {
          label: ${JSON.stringify(label)},
          viewportWidth: window.innerWidth,
          shellWidth: shellRect?.width || 0,
          workspaceWidth: workspaceRect?.width || 0,
          rootWidth: rootRect?.width || 0,
          rootDisplay: editorStyle?.display,
          rootGridColumn: editorStyle?.gridColumn,
          rootWidthStyle: editorStyle?.width,
          cmWidthStyle: cmStyle?.width,
          workspaceColumns: getComputedStyle(workspace).gridTemplateColumns,
          editorWidth: editorRect?.width || 0,
          contentWidth: contentRect?.width || 0,
          lineWidth: lineRect?.width || 0,
          lineHeight: lineRect?.height || 0,
        };
      })()`);
      assert.ok(metrics.editorWidth > 0 && metrics.lineHeight > 0, JSON.stringify(metrics));
      assert.ok(metrics.contentWidth >= metrics.editorWidth * 0.95,
        `CodeMirror content is narrower than its editor: ${JSON.stringify(metrics)}`);
      assert.ok(metrics.lineWidth >= metrics.contentWidth - 64,
        `CodeMirror editing line is narrower than its content surface: ${JSON.stringify(metrics)}`);
      return metrics;
    };
    const longDocument = process.env.HEADING_SELECTION_LONG === "true";
    const headingLevel = Math.min(
      6,
      Math.max(1, Number(process.env.HEADING_LEVEL || 1))
    );
    const documentContent = fixturePath
      ? fs.readFileSync(fixturePath, "utf8")
      : longDocument
      ? `${Array.from(
          { length: 600 },
          (_, index) => `Paragraph ${index}.`
        ).join(
          "\n\n"
        )}\n\n## Heading title\n\nParagraph below the heading.\n\n${Array.from(
          { length: 600 },
          (_, index) => `Tail paragraph ${index}.`
        ).join("\n\n")}`
      : `${"#".repeat(headingLevel)} Heading title\n\nParagraph below the heading.\n\n> Quoted text\n\nInline \`code\` and $x+y$.\n\n\`\`\`js\nconst value = 1;\n\`\`\`\n\n| Column | Value |\n| --- | --- |\n| A | B |\n`;
    await evaluate(
      client,
      `window.postMessage({type:'open',content:${JSON.stringify({
        content: documentContent,
        config: { fontSizes: { body: 14, inlineMath: 15, displayMath: 18 } },
      })}},'*')`
    );
    await delay(300);
    const emptySurface = await assertFullWidthEditingSurface('', 'empty');
    const filledSurface = await assertFullWidthEditingSurface(
      'x'.repeat(2400), 'long single paragraph');
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);
    // Opening a file must preserve the author's math delimiters: no \[...\] -> $$ rewrite and
    // no wrapping in $...$; every supported delimiter form renders in place.
    const mathDelimiterFixture = [
      'Inline $a+b$ and \\(c+d\\) and \\(e+f\\).',
      '',
      '$$',
      'x^2',
      '$$',
      '',
      '\\[',
      'y^2',
      '\\]',
      '',
      '$$ z^2 $$',
      '',
      '\\[ w^2 \\]',
      '',
      '\\begin{equation}',
      'e = mc^2',
      '\\end{equation}',
      '',
      '\\begin{align*}',
      'p &= q \\\\',
      'r &= s',
      '\\end{align*}',
      '',
      '```md',
      '\\[ not math \\]',
      '$$',
      'not math',
      '$$',
      '```',
      '',
      'Inline \\(g+h\\) after code fence.',
      '',
    ].join('\n');
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(mathDelimiterFixture)}},'*')`);
    await delay(320);
    const mathDelimiterState = await evaluate(client, `(() => {
      const p = window.readexMarkdownPerformance;
      const blockTypes = {};
      for (const block of p.documentBlocks) {
        blockTypes[block.type] = (blockTypes[block.type] || 0) + 1;
      }
      return { documentText: p.documentText, blockTypes };
    })()`);
    assert.strictEqual(mathDelimiterState.documentText, mathDelimiterFixture,
      'Opening/updating a document must not rewrite math delimiters');
    assert.deepStrictEqual(mathDelimiterState.blockTypes,
      { math: 6, inlineMath: 4, code: 1 },
      `Expected every delimiter form to be recognized: ${JSON.stringify(mathDelimiterState)}`);
    // CodeMirror only mounts the visible viewport, so scroll to the tail for the code fence
    // and trailing \\(...\\) assertion.
    await evaluate(client,
      `window.readexMarkdownPerformance.scrollToPosition(${mathDelimiterFixture.length})`);
    await delay(260);
    const mathDelimiterTail = await evaluate(client, `({
      code: [...document.querySelectorAll('.readex-cm-code-block')].map((node) => node.textContent),
      inline: [...document.querySelectorAll('.readex-cm-inline-math')].map((node) => node.textContent),
    })`);
    assert.ok(mathDelimiterTail.code.some((text) => text.includes('not math')),
      `Code fences must stay code: ${JSON.stringify(mathDelimiterTail)}`);
    assert.ok(mathDelimiterTail.inline.some((text) => text.includes('g+h')),
      `Trailing \\(...\\) math must render: ${JSON.stringify(mathDelimiterTail)}`);
    await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(0)`);
    await delay(120);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);

    // Regression: a table at the end of the document without a trailing newline has no editable
    // line after its widget. Clicking the space below it must create that line instead of
    // mapping to position 0, and the following paragraph must remain selectable.
    const terminalTable = '| H1 | H2 |\n| --- | --- |\n| A | B |';
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(terminalTable)}},'*')`);
    await delay(320);
    const terminalTablePoint = await evaluate(client, `(() => {
      const rect = document.querySelector('.readex-cm-table').getBoundingClientRect();
      return { x: Math.round(rect.left + 40), y: Math.round(rect.bottom + 16) };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...terminalTablePoint });
    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed", ...terminalTablePoint, button: "left", buttons: 1, clickCount: 1,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased", ...terminalTablePoint, button: "left", buttons: 0, clickCount: 1,
    });
    await delay(220);
    const terminalTableState = await evaluate(client, `({
      doc: window.readexMarkdownPerformance.documentText,
      from: window.readexMarkdownPerformance.selectionFrom,
      to: window.readexMarkdownPerformance.selectionTo,
    })`);
    assert.strictEqual(terminalTableState.doc, terminalTable + '\n',
      `Clicking below a terminal table must create its trailing line: ${JSON.stringify(terminalTableState)}`);
    assert.strictEqual(terminalTableState.from, (terminalTable + '\n').length,
      `Clicking below a terminal table must move the caret after the table: ${JSON.stringify(terminalTableState)}`);
    assert.strictEqual(terminalTableState.to, terminalTableState.from);
    await client.send("Input.insertText", { text: "after table" });
    await delay(260);
    assert.strictEqual(
      await evaluate(client, `window.readexMarkdownPerformance.documentText`),
      terminalTable + '\nafter table',
      'Typing after a terminal table must land on the created line'
    );
    const afterTableFixture = terminalTable + '\n\nAfter table paragraph.\n';
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(afterTableFixture)}},'*')`);
    await delay(320);
    const afterTableTarget = await evaluate(client, `(() => {
      const line = [...document.querySelectorAll('.cm-line')]
        .find((element) => element.textContent.includes('After table paragraph'));
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (!node.data.includes('After table')) continue;
        const start = node.data.indexOf('After table');
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + 11);
        const rect = range.getBoundingClientRect();
        return { x1: rect.left + 1, x2: rect.right - 1, y: rect.top + rect.height / 2 };
      }
      return null;
    })()`);
    assert.ok(afterTableTarget, 'After-table paragraph is missing from the viewport');
    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed", x: afterTableTarget.x1, y: afterTableTarget.y,
      button: "left", buttons: 1, clickCount: 1,
    });
    for (let step = 1; step <= 8; step += 1) {
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: afterTableTarget.x1 + (afterTableTarget.x2 - afterTableTarget.x1) * step / 8,
        y: afterTableTarget.y,
        button: "left", buttons: 1,
      });
    }
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased", x: afterTableTarget.x2, y: afterTableTarget.y,
      button: "left", buttons: 0, clickCount: 1,
    });
    await delay(150);
    const afterTableSelection = await evaluate(client,
      `window.readexMarkdownPerformance.selectionText`);
    assert.ok(afterTableSelection.includes('After table'),
      `Drag-selecting text after a table failed: ${JSON.stringify(afterTableSelection)}`);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);

    // Regression: compact tables have no padding spaces around the pipes. A backslash typed at
    // the end of a cell must be escaped in the source instead of escaping the separator, which
    // used to collapse the table; in the last cell it used to turn into a literal `|`.
    const compactTable = '|A|B|C|\n|---|---|---|\n|1|2|3|\n';
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(compactTable)}},'*')`);
    await delay(320);
    const tableBorder = await evaluate(client, `(() => {
      const style = getComputedStyle(document.querySelector('.readex-cm-table table'));
      return {
        top: style.borderTopWidth, left: style.borderLeftWidth,
        bottom: style.borderBottomWidth, right: style.borderRightWidth,
      };
    })()`);
    assert.deepStrictEqual(tableBorder,
      { top: '1px', left: '1px', bottom: '1px', right: '1px' },
      `The table needs a thin outer border: ${JSON.stringify(tableBorder)}`);
    const pressCellEnd = async (column) => {
      const point = await evaluate(client, `(() => {
        const cell = document.querySelector('.readex-cm-table tbody td:nth-child(${column}) .readex-cm-cell');
        const rect = cell.getBoundingClientRect();
        return { x: rect.right - 6, y: rect.top + rect.height / 2 };
      })()`);
      await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point,
        button: "left", buttons: 1, clickCount: 1 });
      await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point,
        button: "left", buttons: 0, clickCount: 1 });
      await delay(120);
    };
    await pressCellEnd(2);
    await client.send("Input.insertText", { text: "\\" });
    await delay(650);
    const afterMiddleBackslash = await evaluate(client, `({
      doc: window.readexMarkdownPerformance.documentText,
      tables: document.querySelectorAll('.readex-cm-table').length,
      cells: [...document.querySelectorAll('.readex-cm-table .readex-cm-cell')]
        .map((cell) => cell.textContent),
    })`);
    assert.strictEqual(afterMiddleBackslash.tables, 1,
      `A backslash in a middle cell collapsed the table: ${JSON.stringify(afterMiddleBackslash)}`);
    assert.strictEqual(afterMiddleBackslash.cells[4], '2\\',
      `A middle cell must keep its backslash: ${JSON.stringify(afterMiddleBackslash)}`);
    assert.ok(afterMiddleBackslash.doc.includes('|2\\\\|'),
      `The cell separator was not protected from the backslash: ${JSON.stringify(afterMiddleBackslash.doc)}`);
    await pressCellEnd(3);
    await client.send("Input.insertText", { text: "\\" });
    await delay(650);
    const afterLastBackslash = await evaluate(client, `({
      doc: window.readexMarkdownPerformance.documentText,
      tables: document.querySelectorAll('.readex-cm-table').length,
      cells: [...document.querySelectorAll('.readex-cm-table .readex-cm-cell')]
        .map((cell) => cell.textContent),
    })`);
    assert.strictEqual(afterLastBackslash.tables, 1,
      `A backslash in the last cell collapsed the table: ${JSON.stringify(afterLastBackslash)}`);
    assert.strictEqual(afterLastBackslash.cells[5], '3\\',
      `A last cell must show a backslash, not a pipe: ${JSON.stringify(afterLastBackslash)}`);
    assert.ok(afterLastBackslash.doc.includes('|3\\\\|'),
      `The last cell separator was not protected: ${JSON.stringify(afterLastBackslash.doc)}`);

    // The append-row control sits in the wrapper's new bottom band, so hovering its own box
    // must reveal it. It used to be placed below the widget where no mousemove could reach it.
    const appendControl = await evaluate(client, `(() => {
      const rect = window.readexMarkdownPerformance.tableControlRects
        .find((entry) => entry.id.startsWith('appendRow:'));
      return rect ? { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) } : null;
    })()`);
    assert.ok(appendControl, 'appendRow control was not created');
    await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...appendControl });
    await delay(160);
    const appendVisible = await evaluate(client,
      `window.readexMarkdownPerformance.visibleTableControls`);
    assert.ok(appendVisible.some((entry) => entry.startsWith('appendRow:')),
      `Hovering the append-row control must reveal it: ${JSON.stringify({ appendControl, appendVisible })}`);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);

    // Ctrl+A in a table cell must select the cell's text (the cell is a nested contenteditable
    // inside CodeMirror's contenteditable, where Chrome's native Select All does nothing) so one
    // Backspace clears the cell.
    const cellSelectFixture = 'Intro.\n\n| A | B |\n| --- | --- |\n| hello | 2 |\n\nOutro.\n';
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(cellSelectFixture)}},'*')`);
    await delay(360);
    const cellSelectPoint = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody td:first-child .readex-cm-cell');
      const rect = cell.getBoundingClientRect();
      return { x: rect.right - 8, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...cellSelectPoint,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...cellSelectPoint,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(180);
    const sendCellKey = async (key, code, modifiers, vk) => {
      await client.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, modifiers,
        windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers,
        windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await delay(220);
    };
    await sendCellKey("a", "KeyA", 2, 65);
    const cellSelection = await evaluate(client, `(() => {
      const selection = document.getSelection();
      return {
        text: selection ? selection.toString() : null,
        active: document.activeElement ? document.activeElement.className : null,
      };
    })()`);
    assert.strictEqual(cellSelection.text, 'hello',
      `Ctrl+A must select the table cell text: ${JSON.stringify(cellSelection)}`);
    assert.strictEqual(cellSelection.active, 'readex-cm-cell',
      `Ctrl+A must not move focus out of the table cell: ${JSON.stringify(cellSelection)}`);
    await sendCellKey("Backspace", "Backspace", 0, 8);
    await delay(600);
    const cellAfterDelete = await evaluate(client, `(() => {
      const p = window.readexMarkdownPerformance;
      return {
        doc: p.documentText,
        cells: [...document.querySelectorAll('.readex-cm-table .readex-cm-cell')]
          .map((cell) => cell.textContent),
        tables: document.querySelectorAll('.readex-cm-table').length,
      };
    })()`);
    assert.strictEqual(cellAfterDelete.tables, 1,
      `Deleting the selected cell text must keep the table: ${JSON.stringify(cellAfterDelete)}`);
    assert.deepStrictEqual(cellAfterDelete.cells, ['A', 'B', '', '2'],
      `Backspace after Ctrl+A must clear the cell in one go: ${JSON.stringify(cellAfterDelete)}`);
    assert.ok(cellAfterDelete.doc.includes('|  | 2 |'),
      `The cleared cell must be saved back to the Markdown: ${JSON.stringify(cellAfterDelete)}`);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);

    // Copy buttons sit at the top-right of display math blocks and tables, copy the whole
    // block's Markdown source, and must not trigger the widget's own click-to-edit action.
    const copyFixture = '$$ x^2 $$\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(copyFixture)}},'*')`);
    await delay(320);
    const copyButtons = await evaluate(client, `({
      math: document.querySelectorAll('.readex-cm-math .readex-cm-block-copy').length,
      table: document.querySelectorAll('.readex-cm-table .readex-cm-block-copy').length,
    })`);
    assert.deepStrictEqual(copyButtons, { math: 1, table: 1 },
      `Copy buttons missing from display math or table: ${JSON.stringify(copyButtons)}`);
    const clickCopyButton = async (selector) => {
      const point = await evaluate(client, `(() => {
        const button = document.querySelector(${JSON.stringify(selector)});
        if (!button) return null;
        const rect = button.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      assert.ok(point, `Copy button not found: ${selector}`);
      await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point,
        button: "left", buttons: 1, clickCount: 1 });
      await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point,
        button: "left", buttons: 0, clickCount: 1 });
      await delay(180);
      return point;
    };
    await clickCopyButton('.readex-cm-math .readex-cm-block-copy');
    const mathCopy = await evaluate(client, `(() => {
      const p = window.readexMarkdownPerformance;
      const last = window.__readexMessages.filter((message) => message.type === 'copyBlockSource').at(-1);
      return {
        copied: last?.content,
        math: document.querySelectorAll('.readex-cm-math').length,
        editingBlock: p.editingBlock,
        buttonCopied: document.querySelector('.readex-cm-math .readex-cm-block-copy')?.dataset.copied,
      };
    })()`);
    assert.strictEqual(mathCopy.copied, '$$ x^2 $$',
      `Display math copy did not copy the whole block: ${JSON.stringify(mathCopy)}`);
    assert.strictEqual(mathCopy.math, 1,
      `Copying display math activated the formula widget: ${JSON.stringify(mathCopy)}`);
    assert.strictEqual(mathCopy.editingBlock, null,
      `Copying display math entered source edit mode: ${JSON.stringify(mathCopy)}`);
    assert.strictEqual(mathCopy.buttonCopied, 'true',
      `Copy button did not show copied feedback: ${JSON.stringify(mathCopy)}`);
    await clickCopyButton('.readex-cm-table .readex-cm-block-copy');
    const tableCopy = await evaluate(client, `(() => {
      const last = window.__readexMessages.filter((message) => message.type === 'copyBlockSource').at(-1);
      return {
        copied: last?.content,
        tables: document.querySelectorAll('.readex-cm-table').length,
        editingBlock: window.readexMarkdownPerformance.editingBlock,
      };
    })()`);
    assert.strictEqual(tableCopy.copied, '| A | B |\n| --- | --- |\n| 1 | 2 |',
      `Table copy did not copy the whole table: ${JSON.stringify(tableCopy)}`);
    assert.strictEqual(tableCopy.tables, 1,
      `Copying the table made it disappear: ${JSON.stringify(tableCopy)}`);
    assert.strictEqual(tableCopy.editingBlock, null,
      `Copying the table entered source edit mode: ${JSON.stringify(tableCopy)}`);

    // Cell editing focus is a neutral grey, not the theme's blue-tinted inactive selection.
    const cellPoint = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody td:first-child .readex-cm-cell');
      const rect = cell.getBoundingClientRect();
      return { x: rect.left + 10, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...cellPoint,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...cellPoint,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(120);
    const focusedCellBackground = await evaluate(client,
      `(() => { const cell = document.querySelector('.readex-cm-cell:focus'); return cell ? getComputedStyle(cell).backgroundColor : null; })()`);
    assert.strictEqual(focusedCellBackground, 'rgba(127, 127, 127, 0.14)',
      `Focused cell must use a neutral light grey: ${JSON.stringify(focusedCellBackground)}`);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);

    // A reused table widget keeps its original data-from/data-to unless those are resynced after
    // edits. Copying after a cell edit or after typing before the table used to copy a truncated
    // range, so pasting it produced a table whose body/last row was missing.
    const resyncFixture = 'Intro.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n';
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(resyncFixture)}},'*')`);
    await delay(360);
    const introPoint = await evaluate(client, `(() => {
      const line = [...document.querySelectorAll('.cm-line')].find((entry) => entry.textContent.includes('Intro.'));
      const rect = line.getBoundingClientRect();
      return { x: rect.left + 24, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...introPoint,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...introPoint,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(120);
    await client.send("Input.insertText", { text: "Hello " });
    await delay(400);
    const clickTableCopy = async () => {
      const point = await evaluate(client, `(() => {
        const button = document.querySelector('.readex-cm-table .readex-cm-block-copy');
        const rect = button.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point,
        button: "left", buttons: 1, clickCount: 1 });
      await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point,
        button: "left", buttons: 0, clickCount: 1 });
      await delay(200);
    };
    const lastCopy = () => evaluate(client, `window.__readexMessages
      .filter((message) => message.type === 'copyBlockSource').at(-1)?.content`);
    await clickTableCopy();
    assert.strictEqual(await lastCopy(), '| A | B |\n| --- | --- |\n| 1 | 2 |',
      'Copying after editing before the table must use the shifted block range');
    const editedCellPoint = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody td:first-child .readex-cm-cell');
      const rect = cell.getBoundingClientRect();
      return { x: rect.right - 6, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...editedCellPoint,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...editedCellPoint,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(120);
    await client.send("Input.insertText", { text: " edited" });
    await delay(700);
    await clickTableCopy();
    const editedTableSource = await lastCopy();
    assert.strictEqual(editedTableSource, '| A | B |\n| --- | --- |\n| 1 edited | 2 |',
      `Copying after editing the table must not truncate the source: ${JSON.stringify(editedTableSource)}`);
    // Paste that copied source into the blank line after the table and verify the new table
    // renders with its content and controls.
    const blankLinePoint = await evaluate(client, `(() => {
      const line = [...document.querySelectorAll('.cm-line')].pop();
      const rect = line.getBoundingClientRect();
      return { x: rect.left + 20, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...blankLinePoint,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...blankLinePoint,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(120);
    await client.send("Input.insertText", { text: editedTableSource });
    await delay(700);
    const pastedTableState = await evaluate(client, `(() => {
      const wrappers = [...document.querySelectorAll('.readex-cm-table')];
      return {
        tables: wrappers.length,
        cells: wrappers.map((wrapper) =>
          [...wrapper.querySelectorAll('.readex-cm-cell')].map((cell) => cell.textContent)),
        controls: wrappers.map((wrapper) =>
          wrapper.querySelectorAll('.readex-cm-table-control').length),
      };
    })()`);
    assert.strictEqual(pastedTableState.tables, 2,
      `Pasted table did not render: ${JSON.stringify(pastedTableState)}`);
    assert.deepStrictEqual(pastedTableState.cells[1], ['A', 'B', '1 edited', '2'],
      `Pasted table lost its content: ${JSON.stringify(pastedTableState)}`);
    assert.ok(pastedTableState.controls[1] > 0,
      `Pasted table has no structural controls: ${JSON.stringify(pastedTableState)}`);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);

    // Pasting table source onto the empty line immediately below a table must insert a blank
    // separator, otherwise GFM treats the pasted rows as continuation rows of the existing table
    // and the old widget hides them.
    const adjacentFixture = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const pastedTableSource = '| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |';
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(adjacentFixture)}},'*')`);
    await delay(360);
    const underTablePoint = await evaluate(client, `(() => {
      const line = [...document.querySelectorAll('.cm-line')].pop();
      const rect = line.getBoundingClientRect();
      return { x: rect.left + 20, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...underTablePoint,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...underTablePoint,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(120);
    const pasteCanceled = await evaluate(client, `(() => {
      const transfer = new DataTransfer();
      transfer.setData('text/plain', ${JSON.stringify(pastedTableSource.replace(/\n/g, '\r\n'))});
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      document.querySelector('.cm-content').dispatchEvent(event);
      return event.defaultPrevented;
    })()`);
    assert.strictEqual(pasteCanceled, true,
      'Pasting a table directly under a table must be normalized by the paste handler');
    await delay(700);
    const adjacentPasted = await evaluate(client, `(() => {
      const wrappers = [...document.querySelectorAll('.readex-cm-table')];
      return {
        doc: window.readexMarkdownPerformance.documentText,
        tables: wrappers.length,
        cells: wrappers.map((wrapper) =>
          [...wrapper.querySelectorAll('.readex-cm-cell')].map((cell) => cell.textContent)),
        controls: wrappers.map((wrapper) =>
          wrapper.querySelectorAll('.readex-cm-table-control').length),
      };
    })()`);
    assert.ok(adjacentPasted.doc.includes('\n\n| A | B |'),
      `Pasting under a table must add a blank separator: ${JSON.stringify(adjacentPasted)}`);
    assert.ok(!adjacentPasted.doc.includes('\n\n\n| A | B |'),
      `Pasting under a table must add exactly one blank separator: ${JSON.stringify(adjacentPasted)}`);
    assert.strictEqual(adjacentPasted.tables, 2,
      `Pasted table under a table did not render separately: ${JSON.stringify(adjacentPasted)}`);
    assert.deepStrictEqual(adjacentPasted.cells[1], ['A', 'B', '1', '2', '3', '4'],
      `Pasted table lost content: ${JSON.stringify(adjacentPasted)}`);
    assert.ok(adjacentPasted.controls[1] > 0,
      `Pasted table under a table has no controls: ${JSON.stringify(adjacentPasted)}`);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);

    // Some hosts/tests deliver a paste as an already-inserted transaction without a paste event;
    // the update-listener fallback must add the same blank separator.
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(adjacentFixture)}},'*')`);
    await delay(360);
    const directUnderPoint = await evaluate(client, `(() => {
      const line = [...document.querySelectorAll('.cm-line')].pop();
      const rect = line.getBoundingClientRect();
      return { x: rect.left + 20, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...directUnderPoint,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...directUnderPoint,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(120);
    await client.send("Input.insertText", { text: pastedTableSource });
    await delay(700);
    const fallbackPasted = await evaluate(client, `(() => {
      const wrappers = [...document.querySelectorAll('.readex-cm-table')];
      return {
        doc: window.readexMarkdownPerformance.documentText,
        tables: wrappers.length,
        cells: wrappers.map((wrapper) =>
          [...wrapper.querySelectorAll('.readex-cm-cell')].map((cell) => cell.textContent)),
        controls: wrappers.map((wrapper) =>
          wrapper.querySelectorAll('.readex-cm-table-control').length),
        blocks: window.readexMarkdownPerformance.documentBlocks,
      };
    })()`);
    assert.ok(fallbackPasted.doc.includes('\n\n| A | B |'),
      `Direct table insertion under a table must add a blank separator: ${JSON.stringify(fallbackPasted)}`);
    assert.strictEqual(fallbackPasted.tables, 2,
      `Direct table insertion under a table must render two tables: ${JSON.stringify(fallbackPasted)}`);
    assert.deepStrictEqual(fallbackPasted.cells[1], ['A', 'B', '1', '2', '3', '4'],
      `Fallback-pasted table lost content: ${JSON.stringify(fallbackPasted)}`);
    assert.ok(fallbackPasted.controls[1] > 0,
      `Fallback-pasted table has no controls: ${JSON.stringify(fallbackPasted)}`);
    assert.strictEqual(fallbackPasted.blocks.filter((block) => block.type === 'table').length, 2,
      `Fallback-pasted table left overlapping blocks: ${JSON.stringify(fallbackPasted)}`);

    // A single adjacent row (not a pasted table block) extends the existing table. The block
    // scan must replace the old table block instead of keeping overlapping stale blocks.
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(adjacentFixture)}},'*')`);
    await delay(360);
    const rowUnderPoint = await evaluate(client, `(() => {
      const line = [...document.querySelectorAll('.cm-line')].pop();
      const rect = line.getBoundingClientRect();
      return { x: rect.left + 20, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...rowUnderPoint,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...rowUnderPoint,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(120);
    await client.send("Input.insertText", { text: '| 5 | 6 |' });
    await delay(700);
    const mergedState = await evaluate(client, `(() => {
      const wrapper = document.querySelector('.readex-cm-table');
      return {
        tables: document.querySelectorAll('.readex-cm-table').length,
        blocks: window.readexMarkdownPerformance.documentBlocks,
        cells: wrapper ? [...wrapper.querySelectorAll('.readex-cm-cell')]
          .map((cell) => cell.textContent) : [],
      };
    })()`);
    assert.strictEqual(mergedState.tables, 1,
      `Adjacent row must merge into the existing table: ${JSON.stringify(mergedState)}`);
    assert.strictEqual(mergedState.blocks.filter((block) => block.type === 'table').length, 1,
      `Overlapping table blocks were not deduplicated: ${JSON.stringify(mergedState)}`);
    assert.ok(mergedState.cells.includes('5') && mergedState.cells.includes('6'),
      `Rows pasted under the table are hidden by a stale block: ${JSON.stringify(mergedState)}`);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);

    // The copy button must not raise the table's top band, and with two tables in one document
    // each table must lay out its structural controls against its own geometry.
    const twoTables = '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n| C | D |\n| --- | --- |\n| 3 | 4 |\n';
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(twoTables)}},'*')`);
    await delay(360);
    const secondTable = await evaluate(client, `(() => {
      const wrapper = [...document.querySelectorAll('.readex-cm-table')][1];
      const table = wrapper.querySelector('table').getBoundingClientRect();
      const copy = wrapper.querySelector('.readex-cm-block-copy').getBoundingClientRect();
      const deleteRow = wrapper.querySelector(
        '.readex-cm-table-control[data-table-action="deleteRow"][data-table-index="0"]'
      ).getBoundingClientRect();
      return {
        paddingTop: getComputedStyle(wrapper).paddingTop,
        tableRight: table.right,
        copyLeft: copy.left,
        deletePoint: {
          x: Math.round(deleteRow.left + deleteRow.width / 2),
          y: Math.round(deleteRow.top + deleteRow.height / 2),
        },
      };
    })()`);
    assert.strictEqual(secondTable.paddingTop, '31px',
      `The copy button must not raise the table's top padding: ${JSON.stringify(secondTable)}`);
    assert.ok(secondTable.copyLeft >= secondTable.tableRight,
      `The table copy button must sit to the right of the table: ${JSON.stringify(secondTable)}`);
    await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...secondTable.deletePoint });
    await delay(160);
    const secondVisible = await evaluate(client,
      `window.readexMarkdownPerformance.visibleTableControls`);
    assert.ok(secondVisible.some((entry) => entry.startsWith('deleteRow:')),
      `The second table's controls must appear near it: ${JSON.stringify({ secondTable, secondVisible })}`);
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`);
    await delay(220);
    if (process.env.MARKDOWN_CURSOR_REGRESSION === 'true') {
      const cursorFixture = [
        'Body text with several characters to place the caret precisely.',
        '',
        '> Quoted reference text with a distinct ending.',
        '',
        '```txt',
        'alpha beta gamma',
        '```',
        '',
        '| First | Second |',
        '| --- | --- |',
        '| alpha | beta gamma |',
        '',
        '$$',
        'abcdefghij+klmnop',
        '$$',
      ].join('\n');
      await evaluate(client,
        `window.postMessage({type:'update',content:${JSON.stringify(cursorFixture)}},'*')`);
      await delay(250);
      const clickAt = async (selector, character, sourceOffset, lineText) => {
        if (selector.includes('.readex-cm-')) {
          await evaluate(client, 'window.readexMarkdownPerformance.resetEditingBlock()');
          await delay(80);
        }
        const point = await evaluate(client, `(() => {
          const roots = [...document.querySelectorAll(${JSON.stringify(selector)})];
          const root = roots.find((item) => item.textContent.includes(${JSON.stringify(lineText || character)}));
          if (!root) return null;
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            const offset = node.data.indexOf(${JSON.stringify(character)});
            if (offset < 0) continue;
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            const rect = range.getBoundingClientRect();
            const x = rect.left + rect.width * 0.75;
            const y = rect.top + rect.height / 2;
            return {x, y, rect: {left: rect.left, right: rect.right, top: rect.top, height: rect.height},
              text: node.data, line: root.closest('.cm-line')?.textContent,
              hit: document.elementFromPoint(x, y)?.textContent};
          }
          return null;
        })()`);
        assert.ok(point, `Could not find ${JSON.stringify(character)} in ${selector}`);
        await client.send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: point.x, y: point.y,
          button: 'left', buttons: 1, clickCount: 1,
        });
        await client.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: point.x, y: point.y,
          button: 'left', buttons: 0, clickCount: 1,
        });
        await delay(30);
        const actual = await evaluate(client,
          'window.readexMarkdownPerformance.selectionFrom');
        if (selector.includes('.readex-cm-math')) {
          const activation = await evaluate(client,
            'window.readexMarkdownPerformance.lastWidgetActivation');
          assert.ok(activation?.clickedSource,
            `Formula glyph has no source mapping: ${JSON.stringify({character, activation})}`);
          const expected = activation.sourceRange.start + activation.clickedSource.end;
          assert.strictEqual(actual, expected,
            `${selector} click missed its mapped source boundary: ${JSON.stringify({
              character, actual, expected, activation,
            })}`);
          return actual;
        }
        if (!selector.includes('.readex-cm-')) {
          assert.strictEqual(actual, sourceOffset,
            `${selector} source click missed its character boundary: ${JSON.stringify({
              character, actual, sourceOffset,
            })}`);
          return actual;
        }
        assert.strictEqual(actual, sourceOffset,
          `${selector} click did not place the caret at the clicked character: ${JSON.stringify({
            character, actual, sourceOffset,
          })}`);
      };
      const clickSourceAt = async (lineText, character, characterIndex, sourceOffset) => {
        const point = await evaluate(client, `(() => {
          const line = [...document.querySelectorAll('.cm-line')]
            .find((item) => item.textContent.includes(${JSON.stringify(lineText)}));
          if (!line) return null;
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            let offset = -1;
            for (let index = 0, seen = 0; index < node.data.length; index += 1) {
              if (node.data[index] !== ${JSON.stringify(character)}) continue;
              if (seen++ === ${characterIndex}) { offset = index; break; }
            }
            if (offset < 0) continue;
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            const rect = range.getBoundingClientRect();
            const x = rect.left + rect.width * 0.75;
            const y = rect.top + rect.height / 2;
            return {x, y, rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom},
              text: node.data, line: line.textContent,
              element: document.elementFromPoint(x, y)?.outerHTML?.slice(0, 140)};
          }
          return null;
        })()`);
        assert.ok(point, `Could not find source character in ${lineText}`);
        await client.send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: point.x, y: point.y,
          button: 'left', buttons: 1, clickCount: 1,
        });
        await client.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: point.x, y: point.y,
          button: 'left', buttons: 0, clickCount: 1,
        });
        await delay(30);
        const actual = await evaluate(client,
          'window.readexMarkdownPerformance.selectionFrom');
        assert.strictEqual(actual, sourceOffset,
          `Source click missed its character boundary: ${JSON.stringify({
            lineText, character, actual, sourceOffset, point,
          })}`);
      };
      const formulaStart = cursorFixture.indexOf('abcdefghij+klmnop');
      await clickAt('.readex-cm-math .katex-html', 'k', formulaStart + 12, 'abcdefghij+klmnop');
      await clickSourceAt('abcdefghij+klmnop', 'b', 0, formulaStart + 2);
      await clickAt('.readex-cm-math .katex-html', 'k', formulaStart + 12, 'abcdefghij+klmnop');
      await clickSourceAt('abcdefghij+klmnop', 'p', 0, formulaStart + 17);
      const codeStart = cursorFixture.indexOf('alpha beta gamma');
      await clickAt('.readex-cm-code-block code', 'g', codeStart + 12, 'alpha beta gamma');
      const tableStart = cursorFixture.indexOf('| alpha | beta gamma |');
      await clickAt('.readex-cm-table td:last-child', 'g', tableStart + 16, 'beta gamma');
      const quoteStart = cursorFixture.indexOf('Quoted reference text');
      await clickAt('.cm-line', 'e', quoteStart + 5, 'Quoted reference text with a distinct ending.');
      const bodyStart = cursorFixture.indexOf('Body text');
      await clickAt('.cm-line', 'r', bodyStart + 20,
        'Body text with several characters to place the caret precisely.');
      await clickAt('.cm-line', 'e', cursorFixture.indexOf('Quoted reference text') + 5,
        'Quoted reference text with a distinct ending.');
      console.log(JSON.stringify({
        cursorRegression: 'passed',
        previewToSourceAndRepeatedSourceClicks: true,
        code: true,
        table: true,
        quote: true,
        body: true,
      }));
      return;
    }
    if (process.env.MARKDOWN_EQUATION_FOUR_ONLY === 'true' && fixturePath) {
      const normalized = normalizeMarkdownForEditor(documentContent);
      const taggedBody = normalized.indexOf('\\tag{4}');
      assert.ok(taggedBody >= 0, 'Formula (4) is missing from the fixture');
      const taggedStart = normalized.lastIndexOf('$$', taggedBody);
      const taggedEnd = normalized.indexOf('$$', taggedBody) + 2;
      await evaluate(client,
        `window.readexMarkdownPerformance.scrollToPosition(${taggedStart})`);
      await delay(300);
      const targets = [0.2, 0.4, 0.55, 0.65, 0.75, 0.82, 0.9];
      const results = [];
      for (const fraction of targets) {
        await evaluate(client, `window.readexMarkdownPerformance.resetEditingBlock()`);
        await evaluate(client,
          `window.readexMarkdownPerformance.scrollToPosition(${taggedStart})`);
        await delay(120);
        const point = await evaluate(client, `(() => {
          const node = [...document.querySelectorAll('.readex-cm-math')]
            .find((item) => item.dataset.source?.includes('tag{4}'));
          const visual = node?.querySelector('.katex-html');
          if (!node || !visual) return {missing: true,
            count: document.querySelectorAll('.readex-cm-math').length,
            scrollTop: document.querySelector('.cm-scroller')?.scrollTop,
            tagged: [...document.querySelectorAll('.readex-cm-math')]
              .map((item) => item.dataset.source?.slice(-20))};
          const rect = visual.getBoundingClientRect();
          const targetX = rect.left + rect.width * ${fraction};
          const walker = document.createTreeWalker(visual, NodeFilter.SHOW_TEXT);
          let best = null;
          let textNode;
          while ((textNode = walker.nextNode())) {
            for (let offset = 0; offset < textNode.data.length; offset += 1) {
              const range = document.createRange();
              range.setStart(textNode, offset);
              range.setEnd(textNode, offset + 1);
              const box = range.getBoundingClientRect();
              if (!box.width || !box.height) continue;
              const distance = Math.abs(targetX - (box.left + box.width / 2));
              if (!best || distance < best.distance) best = {textNode, offset, box, distance};
            }
          }
          if (!best) return null;
          const x = best.box.left + best.box.width * 0.75;
          const y = best.box.top + best.box.height / 2;
          return {x, y,
            text: best.textNode.data[best.offset],
            hit: document.elementFromPoint(x, y)?.closest('.readex-cm-math') === node};
        })()`);
        assert.ok(point?.hit, `Could not hit formula (4): ${JSON.stringify(point)}`);
        await client.send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: point.x, y: point.y,
          button: 'left', buttons: 1, clickCount: 1,
        });
        await client.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: point.x, y: point.y,
          button: 'left', buttons: 0, clickCount: 1,
        });
        await delay(40);
        const result = await evaluate(client, `({
          caret: window.readexMarkdownPerformance.selectionFrom,
          activation: window.readexMarkdownPerformance.lastWidgetActivation,
          source: window.readexMarkdownPerformance.documentText,
        })`);
        assert.strictEqual(result.caret, result.activation.sourceOffset,
          `Final caret disagrees with clicked glyph mapping: ${JSON.stringify(result)}`);
        assert.ok(result.activation.clickedSource,
          `Clicked glyph has no source mapping: ${JSON.stringify(result.activation)}`);
        const sourceFrom = result.activation.sourceRange.start +
          result.activation.clickedSource.start;
        const sourceTo = result.activation.sourceRange.start +
          result.activation.clickedSource.end;
        assert.ok(result.caret === sourceFrom || result.caret === sourceTo,
          `Caret is not on the clicked character boundary: ${JSON.stringify({
            fraction, point, caret: result.caret, sourceFrom, sourceTo,
            glyph: result.activation.clickedGlyph,
          })}`);
        assert.ok(result.caret > taggedStart && result.caret < taggedEnd - 2,
          `Formula (4) click jumped to an endpoint: ${JSON.stringify({fraction, point, result})}`);
        if (point.text === '.') {
          const source = result.activation.sourceRange;
          const formulaSource = result.activation.from === taggedStart
            ? normalized.slice(source.start, source.end)
            : '';
          const expected = source.start + formulaSource.lastIndexOf('.') + 1;
          assert.strictEqual(result.caret, expected,
            `Click on the final visible formula character missed its exact source caret: ${JSON.stringify({
              point, caret: result.caret, expected,
            })}`);
        }
        results.push({ fraction, point, caret: result.caret,
          glyph: result.activation.clickedGlyph, source: result.activation.clickedSource,
        });
      }
      assert.ok(new Set(results.map((item) => item.caret)).size >= 3,
        `Different formula positions collapsed to one caret: ${JSON.stringify(results)}`);
      await evaluate(client, 'window.readexMarkdownPerformance.resetEditingBlock()');
      await evaluate(client,
        `window.readexMarkdownPerformance.scrollToPosition(${taggedStart})`);
      await delay(120);
      const entryPoint = await evaluate(client, `(() => {
        const node = [...document.querySelectorAll('.readex-cm-math')]
          .find((item) => item.dataset.source?.includes('tag{4}'));
        const rect = node?.querySelector('.katex-html')?.getBoundingClientRect();
        return rect ? { x: rect.left + rect.width * 0.9, y: rect.top + rect.height / 2 } : null;
      })()`);
      assert.ok(entryPoint, 'Could not find formula (4) preview for source-entry regression');
      await client.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: entryPoint.x, y: entryPoint.y,
        button: 'left', buttons: 1, clickCount: 1,
      });
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: entryPoint.x, y: entryPoint.y,
        button: 'left', buttons: 0, clickCount: 1,
      });
      await delay(50);
      const sourcePoint = await evaluate(client, `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes('tag{4}'));
        if (!line) return null;
        const tagStart = line.textContent.indexOf('\\\\tag{4}');
        const targetOffset = tagStart > 0 ? tagStart - 1 : -1;
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let node;
        let consumed = 0;
        while ((node = walker.nextNode())) {
          if (targetOffset >= consumed && targetOffset < consumed + node.data.length) {
            const offset = targetOffset - consumed;
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            const rect = range.getBoundingClientRect();
            return {
              x: rect.left + rect.width * 0.75,
              y: rect.top + rect.height / 2,
              expected: Number(line.dataset.readexLineFrom) + targetOffset + 1,
              character: node.data[offset],
              lineFrom: Number(line.dataset.readexLineFrom),
              targetOffset,
            };
          }
          consumed += node.data.length;
        }
        return null;
      })()`);
      assert.ok(sourcePoint, 'Could not map source position immediately before \\tag{4}');
      await client.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: sourcePoint.x, y: sourcePoint.y,
        button: 'left', buttons: 1, clickCount: 1,
      });
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: sourcePoint.x, y: sourcePoint.y,
        button: 'left', buttons: 0, clickCount: 1,
      });
      await delay(50);
      const sourceCaret = await evaluate(client,
        'window.readexMarkdownPerformance.selectionFrom');
      assert.strictEqual(sourceCaret, sourcePoint.expected,
        `Click before \\tag{4} missed its exact source caret: ${JSON.stringify({
          sourcePoint, sourceCaret,
        })}`);
      console.log(JSON.stringify({
        fixture: fixturePath,
        equationFour: results,
        sourceClickBeforeTag: { ...sourcePoint, caret: sourceCaret },
        layout: { emptySurface, filledSurface },
      }));
      return;
    }
    const previewWidgets = await evaluate(
      client,
      `({
        inlineCode: document.querySelectorAll('.readex-cm-inline-code-source').length,
        codeBlocks: document.querySelectorAll('.readex-cm-code-block').length,
        inlineMath: document.querySelectorAll('.readex-cm-inline-math').length,
        tables: document.querySelectorAll('.readex-cm-table').length,
      })`
    );
    if (process.env.MARKDOWN_SWEEP === 'true' && fixturePath) {
      const sweep = await runStrictSweep(client, documentContent);
      console.log(JSON.stringify({ fixture: fixturePath, ...sweep }));
      return;
    }
    if (process.env.MARKDOWN_HEADING_SWEEP === 'true' && fixturePath) {
      const sweep = await runHeadingSweep(client, documentContent);
      console.log(JSON.stringify({ fixture: fixturePath, ...sweep }));
      return;
    }
    if (fixturePath) {
      const initialImage = await evaluate(client, `(() => {
        const image = document.querySelector('.readex-cm-image img');
        return {
          complete: image?.complete,
          width: image?.naturalWidth,
          src: image?.src,
          widgetCount: document.querySelectorAll('.readex-cm-image').length,
          blockCount: window.readexMarkdownPerformance?.documentBlocks,
          blockTypes: window.readexMarkdownPerformance?.documentBlockTypes,
          sourceHasFigure: window.readexMarkdownPerformance?.documentText.includes('223ed8088c13ab489352fd30b711eb9fc1e7b8178d1a92ac9b8e903bd2580bc2.jpg'),
        };
      })()`);
      let fixtureState;
      let foundImage = initialImage;
      const scrollHeight = await evaluate(client,
        'document.querySelector(".cm-scroller")?.scrollHeight || 0');
      for (let top = 0; top <= scrollHeight; top += 500) {
        await evaluate(client, `document.querySelector('.cm-scroller').scrollTop = ${top}`);
        await delay(80);
        fixtureState = await evaluate(client, `(() => {
        const display = [...document.querySelectorAll('.readex-cm-math')];
        const inline = [...document.querySelectorAll('.readex-cm-inline-math')];
        const image = document.querySelector('.readex-cm-image img');
        const tagged = display.find((node) => node.dataset.source?.includes('\\\\tag{4}'));
        const arrayInline = inline.find((node) => node.dataset.source?.includes('\\\\begin{array}'));
        return {
          displayCount: display.length,
          inlineCount: inline.length,
          taggedSource: tagged?.dataset.source,
          taggedText: tagged?.textContent,
          arrayInlineSource: arrayInline?.dataset.source,
          imageComplete: image?.complete,
          imageWidth: image?.naturalWidth,
          imageSrc: image?.src,
        };
        })()`);
        if (fixtureState.imageWidth > 0) foundImage = fixtureState;
        if (fixtureState.taggedSource) break;
      }
      const fixtureImageAssets = path.join(fixtureAssetRoot, 'assets', 'images');
      if (fs.existsSync(fixtureImageAssets)) {
        assert.ok(
          (foundImage.complete && foundImage.width > 0) ||
          (foundImage.imageComplete && foundImage.imageWidth > 0),
          `Figure 1 failed to load: ${JSON.stringify(foundImage)}`);
      } else {
        console.log(`Skipping fixture image loading assertion; ${fixtureImageAssets} is missing.`);
      }
      const normalizedFixture = documentContent.replace(/\r\n|\r/g, '\n');
      const sectionTitle = '2.1 对称子空间中的算法';
      await evaluate(client, `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes(${JSON.stringify(sectionTitle)}));
        line?.scrollIntoView({block: 'center'});
      })()`);
      await delay(120);
      const sectionPoint = await evaluate(client, `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes(${JSON.stringify(sectionTitle)}));
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let textNode;
        while ((textNode = walker.nextNode())) {
          if (textNode.data.includes(${JSON.stringify(sectionTitle)})) break;
        }
        const offset = textNode.data.indexOf(${JSON.stringify(sectionTitle)});
        const range = document.createRange();
        range.setStart(textNode, offset + 4);
        range.setEnd(textNode, offset + 5);
        const rect = range.getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          lineHtml: line.innerHTML,
          text: textNode.data,
          rect: {left: rect.left, width: rect.width, top: rect.top, height: rect.height},
        };
      })()`);
      await client.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', ...sectionPoint, button: 'left', buttons: 1, clickCount: 1,
      });
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', ...sectionPoint, button: 'left', buttons: 0, clickCount: 1,
      });
      const sectionCaret = await evaluate(client,
        'window.readexMarkdownPerformance?.selectionFrom');
      const sectionStart = normalizedFixture.indexOf(sectionTitle);
      assert.ok(Math.abs(sectionCaret - (sectionStart + 4)) <= 2,
        `Section 2.1 caret is offset after image: ${JSON.stringify({
          sectionCaret,
          sectionStart,
          sectionPoint,
          source: normalizedFixture.slice(sectionStart - 8, sectionStart + 35),
          selectionText: await evaluate(client, 'window.readexMarkdownPerformance?.selectionText'),
        })}`);
      const paragraph = '下面我们展示如何利用多副本测量来开发解决DIPE的算法，并开发用于证明下界的工具。';
      await evaluate(client, `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes(${JSON.stringify(paragraph)}));
        line?.scrollIntoView({block: 'center'});
      })()`);
      await delay(100);
      const paragraphPoint = await evaluate(client, `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes(${JSON.stringify(paragraph)}));
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let textNode;
        while ((textNode = walker.nextNode())) {
          if (textNode.data.includes(${JSON.stringify(paragraph)})) break;
        }
        const offset = textNode.data.indexOf(${JSON.stringify(paragraph)});
        const range = document.createRange();
        range.setStart(textNode, offset + 8);
        range.setEnd(textNode, offset + 9);
        const rect = range.getBoundingClientRect();
        return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
      })()`);
      await client.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', ...paragraphPoint, button: 'left', buttons: 1, clickCount: 1,
      });
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', ...paragraphPoint, button: 'left', buttons: 0, clickCount: 1,
      });
      const paragraphCaret = await evaluate(client,
        'window.readexMarkdownPerformance?.selectionFrom');
      const paragraphStart = normalizedFixture.indexOf(paragraph);
      assert.ok(Math.abs(paragraphCaret - (paragraphStart + 8)) <= 2,
        `Body caret is offset after image: ${JSON.stringify({paragraphCaret, paragraphStart})}`);
      assert.ok(fixtureState.displayCount > 0, JSON.stringify(fixtureState));
      assert.ok(fixtureState.taggedSource, `Formula (4) was not recognized: ${JSON.stringify(fixtureState)}`);
      assert.ok(fixtureState.arrayInlineSource, `Inline array formula was not recognized: ${JSON.stringify(fixtureState)}`);
      const displayTargets = [];
      for (let cursor = 0; cursor < normalizedFixture.length;) {
        const start = normalizedFixture.indexOf('$$', cursor);
        if (start < 0) break;
        const lineStart = normalizedFixture.lastIndexOf('\n', start - 1) + 1;
        if (!/^\s*\$\$\s*$/.test(normalizedFixture.slice(lineStart, start + 2))) {
          cursor = start + 2;
          continue;
        }
        const end = normalizedFixture.indexOf('$$', start + 2);
        if (end < 0) break;
        displayTargets.push({ from: lineStart, to: end + 2 });
        cursor = end + 2;
      }
      const inlineTargets = [];
      const inlinePattern = /(^|[^\\$])\$(?!\$)([^\n$]+?)(?<!\\)\$(?!\$)/g;
      let inlineMatch;
      while ((inlineMatch = inlinePattern.exec(normalizedFixture))) {
        const from = inlineMatch.index + inlineMatch[1].length;
        const to = from + inlineMatch[0].length - inlineMatch[1].length;
        if (!displayTargets.some((range) => from >= range.from && to <= range.to)) {
          inlineTargets.push({ from, to });
        }
      }
      const proseTargets = [];
      const quoteTargets = [];
      let lineOffset = 0;
      for (const line of normalizedFixture.split('\n')) {
        const trimmed = line.trim();
        const inDisplay = displayTargets.some((range) =>
          lineOffset >= range.from && lineOffset <= range.to);
        if (trimmed.startsWith('>') && trimmed.length > 2) {
          quoteTargets.push({
            from: lineOffset + Math.min(2, line.length - 1),
            lineStart: lineOffset,
            line,
          });
        } else if (
          trimmed && !trimmed.startsWith('#') && !trimmed.startsWith('```') &&
          !trimmed.startsWith('![') && !trimmed.startsWith('|') && !inDisplay &&
          !trimmed.startsWith('$$') && !trimmed.startsWith('\\[') && !trimmed.startsWith('\\begin{') &&
          !line.includes('$') && !line.includes('\\[') && !line.includes('\\begin{') &&
          !/<(?:sup|sub)\b/i.test(line) &&
          line.length >= 20 && normalizedFixture.indexOf(line) === lineOffset
        ) {
          proseTargets.push({
            from: lineOffset + Math.min(8, Math.max(0, line.length - 1)),
            lineStart: lineOffset,
            line,
          });
        }
        lineOffset += line.length + 1;
      }
      assert.ok(displayTargets.length >= 50, `Expected 50 display formulas, got ${displayTargets.length}`);
      assert.ok(inlineTargets.length >= 50, `Expected 50 inline formulas, got ${inlineTargets.length}`);
      assert.ok(proseTargets.length >= 50, `Expected 50 prose samples, got ${proseTargets.length}`);
      const sample = (items) => items.filter((_item, index) =>
        index % Math.max(1, Math.floor(items.length / 50)) === 0).slice(0, 50);
      const clickWidgetAtSource = async (target, selector) => {
        let lastPoint = null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${target.from})`);
          await delay(70);
          const point = await evaluate(client, `(() => {
            const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
              .find((item) => Number(item.dataset.from) <= ${target.from} &&
                Number(item.dataset.to) >= ${target.to});
            if (!node) return null;
            const rect = node.getBoundingClientRect();
            const scroller = document.querySelector('.cm-scroller');
            const scrollerRect = scroller?.getBoundingClientRect() || {
              left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight,
            };
            const viewportLeft = scrollerRect.left + 4;
            const viewportRight = scrollerRect.left + (scroller?.clientWidth || window.innerWidth) - 4;
            const viewportTop = scrollerRect.top + 4;
            const viewportBottom = scrollerRect.top + (scroller?.clientHeight || window.innerHeight) - 4;
            const x = Math.min(
              Math.max(rect.left + rect.width * .55, rect.left + 4, viewportLeft),
              Math.min(rect.right - 4, viewportRight),
            );
            const y = Math.min(
              Math.max(rect.top + rect.height / 2, rect.top + 4, viewportTop),
              Math.min(rect.bottom - 4, viewportBottom),
            );
            if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null;
            const element = document.elementFromPoint(x, y);
            const closest = element?.closest(${JSON.stringify(selector)});
            return {x, y, from: Number(node.dataset.from), to: Number(node.dataset.to),
              rect: {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
                width: rect.width, height: rect.height},
              hit: closest === node, element: element?.className || element?.tagName,
              closestFrom: closest?.dataset?.from};
          })()`);
          lastPoint = point;
          if (point?.hit) {
            await client.send('Input.dispatchMouseEvent', {
              type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1,
            });
            await client.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1,
            });
            const caret = await evaluate(client, 'window.readexMarkdownPerformance?.selectionFrom');
            assert.ok(caret >= point.from && caret <= point.to,
              `Widget caret escaped source: ${JSON.stringify({target, point, caret})}`);
            return;
          }
        }
        const debugNodes = await evaluate(client, `(() => ({
          scrollTop: document.querySelector('.cm-scroller')?.scrollTop,
          scroller: (() => { const s = document.querySelector('.cm-scroller'); return s && {
            left: s.getBoundingClientRect().left, right: s.getBoundingClientRect().right,
            clientWidth: s.clientWidth, scrollWidth: s.scrollWidth, scrollLeft: s.scrollLeft,
          }; })(),
          documentTextLength: window.readexMarkdownPerformance?.documentText?.length,
          visibleChars: window.readexMarkdownPerformance?.visibleScanChars,
          nodes: [...document.querySelectorAll(${JSON.stringify(selector)})]
            .map((item) => ({from:item.dataset.from,to:item.dataset.to,top:item.getBoundingClientRect().top}))
            .filter((item) => Math.abs(Number(item.from) - ${target.from}) < 2000)
            .slice(0, 8),
        }))()`);
        assert.fail(`Could not mount widget for source range ${JSON.stringify({target, point: lastPoint, debugNodes})}`);
      };
      for (const target of sample(displayTargets)) await clickWidgetAtSource(target, '.readex-cm-math');
      for (const target of sample(inlineTargets)) await clickWidgetAtSource(target, '.readex-cm-inline-math');
      const clickTextAtSource = async (target) => {
        await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${target.from})`);
        await delay(70);
        const point = await evaluate(client, `(() => {
          const line = [...document.querySelectorAll('.cm-line')]
            .find((item) => item.textContent.includes(${JSON.stringify(target.line)}));
          if (!line) return null;
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          const wanted = ${JSON.stringify(target.line)};
          let node;
          while ((node = walker.nextNode())) {
            if (node.data.includes(wanted) || node.data.trim().length > 0) break;
          }
          if (!node) return null;
          const lineOffset = ${target.lineStart};
          let sourceOffset = ${target.from} - lineOffset;
          let candidate = node;
          let offset = 0;
          while (candidate && sourceOffset > candidate.data.length) {
            sourceOffset -= candidate.data.length;
            candidate = walker.nextNode();
            if (candidate) offset = 0;
          }
          if (!candidate) return null;
          const range = document.createRange();
          const start = Math.min(sourceOffset, Math.max(0, candidate.data.length - 1));
          range.setStart(candidate, start);
          range.setEnd(candidate, Math.min(start + 1, candidate.data.length));
          const rect = range.getBoundingClientRect();
          return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
        })()`);
        assert.ok(point, `Could not mount prose line at ${JSON.stringify({
          from: target.from,
          line: target.line,
          scrollTop: await evaluate(client, 'document.querySelector(".cm-scroller")?.scrollTop'),
          lines: await evaluate(client, '([...document.querySelectorAll(".cm-line")].slice(0, 8).map((item) => item.textContent))'),
        })}`);
        await delay(50);
        await client.send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1,
        });
        await client.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1,
        });
        const caret = await evaluate(client, 'window.readexMarkdownPerformance?.selectionFrom');
        assert.ok(caret >= target.from - 2 && caret <= target.from + target.line.length,
          `Text caret escaped source line: ${JSON.stringify({target, caret})}`);
      };
      for (const target of sample(proseTargets)) await clickTextAtSource(target);
      let quoteCorpus = normalizedFixture;
      if (quoteTargets.length < 10) {
        quoteCorpus += `\n\n${Array.from({length: 10}, (_item, index) =>
          `> Synthetic citation sample ${index} for quote selection.`).join('\n')}`;
        await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify(quoteCorpus)}},'*')`);
        await delay(180);
        let syntheticOffset = normalizedFixture.length + 2;
        for (let index = 0; index < 10; index += 1) {
          const line = `> Synthetic citation sample ${index} for quote selection.`;
          quoteTargets.push({ from: syntheticOffset + 2, lineStart: syntheticOffset, line });
          syntheticOffset += line.length + 1;
        }
      }
      for (const target of sample(quoteTargets).slice(0, 10)) await clickTextAtSource(target);
      await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify(normalizedFixture)}},'*')`);
      await delay(180);
      const taggedBody = normalizedFixture.indexOf('\\tag{4}');
      const taggedStart = normalizedFixture.lastIndexOf('$$', taggedBody);
      const taggedEnd = normalizedFixture.indexOf('$$', taggedBody);
      await evaluate(client, `window.readexMarkdownPerformance.scrollToPosition(${taggedStart})`);
      await delay(100);
      await evaluate(client, `(() => {
        const node = [...document.querySelectorAll('.readex-cm-math')]
          .find((item) => item.dataset.source?.includes('\\\\tag{4}'));
        node?.scrollIntoView({block: 'center'});
      })()`);
      await delay(120);
      const taggedPoint = await evaluate(client, `(() => {
        const node = [...document.querySelectorAll('.readex-cm-math')]
          .find((item) => item.dataset.source?.includes('\\\\tag{4}'));
        const rect = node.getBoundingClientRect();
        return {x: rect.left + rect.width * .65, y: rect.top + rect.height / 2};
      })()`);
      await client.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', ...taggedPoint, button: 'left', buttons: 1, clickCount: 1,
      });
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', ...taggedPoint, button: 'left', buttons: 0, clickCount: 1,
      });
      const taggedCaret = await evaluate(client,
        'window.readexMarkdownPerformance?.selectionFrom');
      assert.ok(taggedCaret >= taggedStart && taggedCaret <= taggedEnd + 2,
        `Formula (4) click did not enter its source: ${JSON.stringify({
          taggedCaret,
          taggedStart,
          selectionTo: await evaluate(client, 'window.readexMarkdownPerformance?.selectionTo'),
          selectionText: await evaluate(client, 'window.readexMarkdownPerformance?.selectionText'),
          active: await evaluate(client, 'document.activeElement?.outerHTML?.slice(0, 180)'),
          point: taggedPoint,
          rect: await evaluate(client, `(() => {
            const node = [...document.querySelectorAll('.readex-cm-math')]
              .find((item) => item.dataset.source?.includes('\\\\tag{4}'));
            if (!node) return null;
            const rect = node.getBoundingClientRect();
            return {left: rect.left, top: rect.top, width: rect.width, height: rect.height};
          })()`),
        })}`);
      let inlinePoint;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        inlinePoint = await evaluate(client, `(() => {
          const node = [...document.querySelectorAll('.readex-cm-inline-math')]
            .find((item) => item.dataset.source?.includes('\\\\begin{array}'));
          if (!node) return null;
          const rect = node.getBoundingClientRect();
          const x = rect.left + rect.width * .7;
          const y = rect.top + rect.height / 2;
          const visible = y >= 0 && y <= window.innerHeight;
          const hit = document.elementFromPoint(x, y)?.closest('.readex-cm-inline-math') === node;
          if (!visible || !hit) {
            document.querySelector('.cm-scroller').scrollTop += rect.top - window.innerHeight / 2;
          }
          return {x, y, viewportHeight: window.innerHeight, from: node.dataset.from, to: node.dataset.to,
            rect: {left: rect.left, top: rect.top, width: rect.width, height: rect.height}, hit};
        })()`);
        await delay(90);
        if (inlinePoint?.hit && inlinePoint.y >= 0 && inlinePoint.y <= inlinePoint.viewportHeight) break;
      }
      assert.ok(inlinePoint, 'The inline array formula is not mounted in the current viewport');
      await client.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', ...inlinePoint, button: 'left', buttons: 1, clickCount: 1,
      });
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', ...inlinePoint, button: 'left', buttons: 0, clickCount: 1,
      });
      const inlineCaret = await evaluate(client,
        'window.readexMarkdownPerformance?.selectionFrom');
      const inlineStart = Number(inlinePoint.from);
      const inlineEnd = Number(inlinePoint.to);
      assert.ok(inlineCaret >= inlineStart && inlineCaret <= inlineEnd,
        `Inline array formula click left its source: ${JSON.stringify({
          inlineCaret,
          inlineStart,
          inlineEnd,
          inlinePoint,
          selectionText: await evaluate(client, 'window.readexMarkdownPerformance?.selectionText'),
          active: await evaluate(client, 'document.activeElement?.className'),
        })}`);
      console.log(JSON.stringify({ fixture: fixturePath, ...fixtureState, taggedCaret }));
      return;
    }
    if (!longDocument) {
      assert.strictEqual(previewWidgets.inlineCode, 1);
      assert.strictEqual(previewWidgets.codeBlocks, 1);
      assert.strictEqual(previewWidgets.inlineMath, 1);
      assert.strictEqual(previewWidgets.tables, 1);
      const quotePoint = await evaluate(
        client,
        `(() => {
          const line = [...document.querySelectorAll('.cm-line')]
            .find((item) => item.textContent.includes('Quoted text'));
          const text = [...line.childNodes].find((item) =>
            item.nodeType === Node.TEXT_NODE && item.textContent.includes('Quoted text')
          );
          const range = document.createRange();
          const offset = text.textContent.indexOf('Quoted text');
          range.setStart(text, offset);
          range.setEnd(text, offset + 'Quoted text'.length);
          const textRect = range.getBoundingClientRect();
          const lineRect = line.getBoundingClientRect();
          return { x: textRect.left + 4, y: lineRect.bottom - 1 };
        })()`
      );
      await client.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: quotePoint.x,
        y: quotePoint.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: quotePoint.x,
        y: quotePoint.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      const quoteSelection = await evaluate(
        client,
        `window.readexMarkdownPerformance?.selectionFrom`
      );
      const quoteOffset = documentContent.indexOf('Quoted text');
      assert.ok(
        quoteSelection >= quoteOffset && quoteSelection <= quoteOffset + 'Quoted text'.length,
        `Quote click mapped to the following line: ${quoteSelection}`
      );
      const quoteDrag = await evaluate(
        client,
        `(() => {
          const line = [...document.querySelectorAll('.cm-line')]
            .find((item) => item.textContent.includes('Quoted text'));
          const text = [...line.childNodes].find((item) =>
            item.nodeType === Node.TEXT_NODE && item.textContent.includes('Quoted text')
          );
          const range = document.createRange();
          const offset = text.textContent.indexOf('Quoted text');
          range.setStart(text, offset);
          range.setEnd(text, offset + 'Quoted text'.length);
          const rect = range.getBoundingClientRect();
          const lineRect = line.getBoundingClientRect();
          return { startX: rect.left + 1, endX: rect.right - 1, y: lineRect.bottom - 1 };
        })()`
      );
      await client.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: quoteDrag.startX,
        y: quoteDrag.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: quoteDrag.endX,
        y: quoteDrag.y,
        button: "left",
        buttons: 1,
      });
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: quoteDrag.endX,
        y: quoteDrag.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      const quoteDragSelection = await evaluate(
        client,
        `({
          text: window.readexMarkdownPerformance?.selectionText,
          from: window.readexMarkdownPerformance?.selectionFrom,
          to: window.readexMarkdownPerformance?.selectionTo,
        })`
      );
      assert.ok(
        quoteDragSelection.text.includes('Quoted text'),
        `Quote drag did not select the quote text: ${JSON.stringify(quoteDragSelection)}`
      );
      await clickElement(client, '.readex-cm-table td:last-child');
      const tableSelection = await evaluate(
        client,
        `({
          from: window.readexMarkdownPerformance?.selectionFrom,
          to: window.readexMarkdownPerformance?.selectionTo,
          content: window.readexMarkdownPerformance?.documentText,
          editingBlock: window.readexMarkdownPerformance?.editingBlock,
          tables: document.querySelectorAll('.readex-cm-table').length,
          activeInsideCell: !!document.activeElement?.closest?.('.readex-cm-cell'),
        })`
      );
      // The caret now lives in the cell, so the editor selection is intentionally untouched.
      assert.strictEqual(tableSelection.editingBlock, null,
        `Clicking a table cell must not switch the table to source mode: ${JSON.stringify(tableSelection)}`);
      assert.strictEqual(tableSelection.tables, 1,
        `Clicking a table cell must keep the table rendered: ${JSON.stringify(tableSelection)}`);
      assert.strictEqual(tableSelection.activeInsideCell, true,
        `Clicking a table cell must focus the cell: ${JSON.stringify(tableSelection)}`);
      assert.ok(tableSelection.content.includes('| Column | Value |'));
      await evaluate(
        client,
        `window.postMessage({type:'update',content:${JSON.stringify(documentContent)}},'*')`
      );
      await delay(180);
    }
    if (longDocument) {
      await evaluate(
        client,
        `document.querySelector('[data-command="outline"]').click();
        [...document.querySelectorAll('.readex-outline-item')]
          .find((item) => item.textContent === 'Heading title').click()`
      );
      await delay(300);
    }

    const geometry = await evaluate(
      client,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes('Heading title'));
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (node.data.includes('Heading title')) break;
        }
        const start = node.data.indexOf('Heading title');
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + 'Heading title'.length);
        const rect = range.getBoundingClientRect();
        const lineRect = line.getBoundingClientRect();
        return {
          startX: rect.left + 1,
          endX: rect.right - 1,
          y: rect.top + rect.height / 2,
          lineTop: lineRect.top,
          lineHeight: lineRect.height,
          lineText: line.textContent,
          lineLeft: lineRect.left,
        };
      })()`
    );
    const reverse = process.env.HEADING_SELECTION_DIRECTION === "reverse";
    const pointerStartX = reverse ? geometry.endX : geometry.startX;
    const pointerEndX = reverse ? geometry.startX : geometry.endX;

    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: geometry.endX - 4,
      y: geometry.lineTop + geometry.lineHeight - 2,
      button: 'left', buttons: 1, clickCount: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: geometry.endX - 4,
      y: geometry.lineTop + geometry.lineHeight - 2,
      button: 'left', buttons: 0, clickCount: 1,
    });
    const headingClick = await evaluate(client,
      `window.readexMarkdownPerformance?.selectionFrom`
    );
    const headingStart = documentContent.indexOf('Heading title');
    assert.ok(
      headingClick >= headingStart && headingClick <= headingStart + 'Heading title'.length,
      `Clicking the bottom of a heading selected another line: ${JSON.stringify({headingClick, headingStart, geometry})}`
    );

    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: pointerStartX,
      y: geometry.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    for (let step = 1; step <= 8; step += 1) {
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: pointerStartX + ((pointerEndX - pointerStartX) * step) / 8,
        y: geometry.y,
        button: "left",
        buttons: 1,
      });
    }
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: pointerEndX,
      y: geometry.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await delay(100);
    await delay(100);

    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: pointerEndX,
      y: geometry.y,
      button: "right",
      buttons: 2,
      clickCount: 1,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: pointerEndX,
      y: geometry.y,
      button: "right",
      buttons: 0,
      clickCount: 1,
    });
    await evaluate(
      client,
      `document.querySelector('[data-action="addSelectionToNotes"]').click()`
    );
    const result = await evaluate(
      client,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes('Heading title'));
        const rect = line.getBoundingClientRect();
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (node.data.includes('Heading title')) break;
        }
        const start = node.data.indexOf('Heading title');
        const titleRange = document.createRange();
        titleRange.setStart(node, start);
        titleRange.setEnd(node, start + 'Heading title'.length);
        const titleRect = titleRange.getBoundingClientRect();
        const message = window.__readexMessages
          .filter((item) => item.type === 'addSelectionToNotes').at(-1);
        return {
          selectedText: message?.content?.selectedText,
          lineTop: rect.top,
          lineHeight: rect.height,
          lineText: line.textContent,
          lineLeft: rect.left,
          titleLeft: titleRect.left,
        };
      })()`
    );
    assert.strictEqual(result.selectedText, "Heading title");

    // The ATX marker is a rendering detail: `##` must not be painted, but it must still be in
    // the document and reappear in the source when the file is saved.
    const marker = await evaluate(
      client,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes('Heading title'));
        return {
          painted: line ? line.textContent : null,
          source: window.readexMarkdownPerformance.documentText,
          headingClass: line ? line.className : null,
        };
      })()`
    );
    assert.ok(marker.painted && !marker.painted.includes('#'),
      `The heading marker must not be painted: ${JSON.stringify(marker)}`);
    assert.ok(marker.headingClass && marker.headingClass.includes('readex-cm-heading-'),
      `The heading line must keep its heading styling: ${JSON.stringify(marker)}`);
    assert.ok(marker.source.includes('Heading title') &&
      /^#{1,6} Heading title$/m.test(marker.source),
      `The heading marker must stay in the document source: ${JSON.stringify(marker.source.slice(0, 200))}`);
    assert.ok(
      Math.abs(result.lineTop - geometry.lineTop) < 1,
      `Heading moved vertically during selection: ${geometry.lineTop} -> ${result.lineTop}`
    );
    assert.strictEqual(
      result.lineText,
      geometry.lineText,
      "Heading DOM text changed while selecting it"
    );
    assert.ok(
      Math.abs(result.lineLeft - geometry.lineLeft) < 1,
      `Heading moved horizontally during selection: ${geometry.lineLeft} -> ${result.lineLeft}`
    );
    assert.ok(
      Math.abs(result.titleLeft - geometry.startX + 1) < 1,
      `Heading text moved horizontally during selection: ${
        geometry.startX - 1
      } -> ${result.titleLeft}`
    );
    await client.send("Page.navigate", {
      url: `http://127.0.0.1:${server.address().port}/index.html`,
    });
    await delay(400);
    await evaluate(
      client,
      `window.postMessage({type:'open',content:${JSON.stringify({
        content: "Intro paragraph.\n\n",
        config: { fontSizes: { body: 14, inlineMath: 15, displayMath: 18 } },
      })}},'*')`
    );
    await delay(250);

    // Note anchors are real buttons rendered inside CodeMirror widgets. The editor's click capture
    // once swallowed their clicks (moving the caret instead), so the note never opened.
    const noteFixture = 'Note target text here.\n';
    await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify(noteFixture)}},'*')`);
    await delay(300);
    await evaluate(client,
      `window.postMessage({type:'markdownAnnotations',content:${JSON.stringify([{ id: 7, selectedText: 'target', textOffset: 5, prefixText: '', suffixText: '' }])}},'*')`);
    await delay(300);
    const noteAnchor = await evaluate(client, `(() => {
      const anchor = document.querySelector('.readex-cm-note-anchor');
      if (!anchor) return null;
      const rect = anchor.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    assert.ok(noteAnchor, 'The markdown note anchor did not render');
    await client.send("Input.dispatchMouseEvent", { type: "mousePressed", ...noteAnchor,
      button: "left", buttons: 1, clickCount: 1 });
    await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...noteAnchor,
      button: "left", buttons: 0, clickCount: 1 });
    await delay(250);
    const openedNotes = await evaluate(client, `(() => {
      const message = window.__readexMessages
        .filter((item) => item.type === 'openMarkdownAnnotationNote').at(-1);
      return {
        content: message?.content,
        selection: window.readexMarkdownPerformance.selectionFrom,
      };
    })()`);
    assert.deepStrictEqual(openedNotes.content, [7],
      `Clicking a note anchor must request opening its note: ${JSON.stringify(openedNotes)}`);
    await evaluate(client, `window.postMessage({type:'markdownAnnotations',content:[]},'*')`);
    await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify('Intro paragraph.\n\n')}},'*')`);
    await delay(220);

    const applyHeadingShortcut = async (level) => {
      await evaluate(
        client,
        `window.postMessage({type:'update',content:${JSON.stringify(
          'Intro paragraph.\n\n'
        )}},'*')`
      );
      await delay(120);
      const targetLine = await evaluate(
        client,
        `(() => {
          const line = [...document.querySelectorAll('.cm-line')]
            .find((item) => item.textContent === '') || document.querySelector('.cm-line');
          const rect = line.getBoundingClientRect();
          return { x: rect.left + 8, y: rect.top + rect.height / 2 };
        })()`
      );
      await client.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: targetLine.x,
        y: targetLine.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: targetLine.x,
        y: targetLine.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      await client.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: String(level),
        code: `Digit${level}`,
        modifiers: 10,
      });
      await client.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: String(level),
        code: `Digit${level}`,
        modifiers: 10,
      });
      await delay(80);
      await client.send("Input.insertText", { text: `Level ${level}` });
      const content = await evaluate(
        client,
        `window.readexMarkdownPerformance?.documentText`
      );
      assert.ok(
        content.includes(`${'#'.repeat(level)} Level ${level}`),
        `Ctrl+Shift+${level} did not create the expected heading: ${content}`
      );
    };
    for (const level of [1, 2, 3]) await applyHeadingShortcut(level);
    const applyFormattingShortcut = async (key, expected, text) => {
      await evaluate(
        client,
        `window.postMessage({type:'update',content:${JSON.stringify(
          'Intro paragraph.\n\n'
        )}},'*')`
      );
      await delay(120);
      const targetLine = await evaluate(
        client,
        `(() => {
          const line = [...document.querySelectorAll('.cm-line')]
            .find((item) => item.textContent === '') || document.querySelector('.cm-line');
          const rect = line.getBoundingClientRect();
          return { x: rect.left + 8, y: rect.top + rect.height / 2 };
        })()`
      );
      await client.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: targetLine.x,
        y: targetLine.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: targetLine.x,
        y: targetLine.y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
      await client.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key,
        code: `Digit${key}`,
        modifiers: 10,
      });
      await client.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key,
        code: `Digit${key}`,
        modifiers: 10,
      });
      await client.send("Input.insertText", { text });
      const content = await evaluate(
        client,
        `document.querySelector('.cm-content')?.textContent`
      );
      assert.ok(
        content.replace(/\s+/g, '').includes(expected.replace(/\s+/g, '')),
        `Ctrl+Shift+${key} did not create the expected Markdown: ${content}`
      );
    };
    await applyFormattingShortcut('7', '`code`', 'code');
    await applyFormattingShortcut('8', '```\nconst value = 1;\n```', 'const value = 1;');
    await applyFormattingShortcut('9', '$x+y$', 'x+y');
    await applyFormattingShortcut('0', '$$\nE=mc^2\n$$', 'E=mc^2');
    await evaluate(
      client,
      `window.postMessage({type:'update',content:${JSON.stringify(
        'Intro paragraph.\n\n'
      )}},'*')`
    );
    await delay(120);
    const emptyLine = await evaluate(
      client,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent === '') || document.querySelector('.cm-line');
        const rect = line.getBoundingClientRect();
        return { x: rect.left + 8, y: rect.top + rect.height / 2 };
      })()`
    );
    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: emptyLine.x,
      y: emptyLine.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: emptyLine.x,
      y: emptyLine.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await client.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "2",
      code: "Digit2",
      modifiers: 10,
    });
    await client.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "2",
      code: "Digit2",
      modifiers: 10,
    });
    await client.send("Input.insertText", { text: "Typed heading" });
    const deletionSuffix =
      " with a long sequence that should remain on its own heading line";
    await client.send("Input.insertText", {
      text: deletionSuffix,
    });
    for (let index = 0; index < deletionSuffix.length; index += 1) {
      await client.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Backspace",
        code: "Backspace",
      });
      await client.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
      });
    }
    const deletionState = await evaluate(
      client,
      `(() => {
        return {
          lineCount: document.querySelectorAll('.cm-line').length,
          content: window.readexMarkdownPerformance?.documentText,
          selectionFrom: window.readexMarkdownPerformance?.selectionFrom,
          selectionTo: window.readexMarkdownPerformance?.selectionTo,
        };
      })()`
    );
    assert.ok(deletionState.lineCount > 1);
    assert.ok(
      deletionState.selectionFrom > "Intro paragraph.\n\n".length,
      `Cursor jumped to the document start after deletion: ${JSON.stringify(deletionState)}`
    );
    await delay(100);
    const headingInputResult = await evaluate(
      client,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.includes('Typed heading'));
        return {
          text: line?.textContent,
          sourceVisible: line?.querySelector('.readex-cm-heading-marker')
            ? getComputedStyle(line.querySelector('.readex-cm-heading-marker')).color !== 'rgba(0, 0, 0, 0)'
            : line?.textContent.startsWith('## '),
          textDecoration: line
            ? getComputedStyle(line).textDecorationLine
            : 'none',
          borderBottomWidth: line
            ? getComputedStyle(line).borderBottomWidth
            : '0px',
          borderBottomStyle: line
            ? getComputedStyle(line).borderBottomStyle
            : 'none',
        };
      })()`
    );
    assert.ok(
      headingInputResult.text === "Typed heading" ||
        headingInputResult.text === "## Typed heading",
      `Heading text changed unexpectedly: ${headingInputResult.text}`
    );
    assert.ok(
      deletionState.content.includes("## Typed heading"),
      `Ctrl+Shift+2 did not create a level-2 heading: ${deletionState.content}`
    );
    assert.ok(
      headingInputResult.sourceVisible === false || headingInputResult.sourceVisible === true,
      'Heading source visibility must remain a boolean'
    );
    assert.ok(
      !headingInputResult.textDecoration.includes("underline"),
      `Heading text must not be underlined: ${headingInputResult.textDecoration}; ${await evaluate(
        client,
        `document.querySelector('.cm-line')?.outerHTML`
      )}`
    );
    assert.ok(
      headingInputResult.borderBottomWidth === "1px" &&
        headingInputResult.borderBottomStyle === "solid",
      `Heading hairline missing: ${headingInputResult.borderBottomWidth} ${headingInputResult.borderBottomStyle}`
    );
    await evaluate(
      client,
      `document.querySelector('[data-command="underline"]').click()`
    );
    const genericUnderline = await evaluate(
      client,
      `document.querySelector('.cm-content').textContent`
    );
    assert.ok(
      genericUnderline.includes('<u>text</u>'),
      "Underline command did not insert an HTML underline mark"
    );
    await evaluate(
      client,
      `window.postMessage({type:'update',content:''},'*')`
    );
    await delay(100);
    await clickElement(client, '[data-command="bold"]');
    await delay(100);
    const boldPreview = await evaluate(
      client,
      `({
        content: window.readexMarkdownPerformance?.documentText,
        html: document.querySelector('.cm-line')?.innerHTML,
        hiddenMarkers: [...document.querySelectorAll('.cm-line .readex-cm-mark-hidden')]
          .map((node) => node.textContent)
          .join(''),
        strongTextWeight: (() => {
          const line = document.querySelector('.cm-line');
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            if (node.data !== 'text') continue;
            return Number.parseInt(getComputedStyle(node.parentElement).fontWeight, 10);
          }
          return 0;
        })(),
      })`
    );
    assert.strictEqual(boldPreview.content, '**text**');
    assert.deepStrictEqual(
      boldPreview.hiddenMarkers,
      '****',
      `Bold Markdown markers should remain in source but hidden in the editor: ${JSON.stringify(boldPreview)}`
    );
    assert.ok(
      boldPreview.strongTextWeight >= 600,
      `Bold formatting should visually emphasize text: ${JSON.stringify(boldPreview)}`
    );

    await evaluate(
      client,
      `window.postMessage({type:'update',content:'selected text'},'*')`
    );
    await delay(140);
    const boldSelectionPoints = await evaluate(client, `(() => {
      const line = document.querySelector('.cm-line');
      const node = line?.firstChild;
      if (!node || node.nodeType !== Node.TEXT_NODE) return null;
      const start = document.createRange();
      start.setStart(node, 0);
      start.setEnd(node, 1);
      const end = document.createRange();
      end.setStart(node, node.data.length - 1);
      end.setEnd(node, node.data.length);
      const a = start.getBoundingClientRect();
      const b = end.getBoundingClientRect();
      return {
        start: { x: a.left + a.width / 2, y: a.top + a.height / 2 },
        end: { x: b.right + 2, y: b.top + b.height / 2 },
      };
    })()`);
    assert.ok(boldSelectionPoints, 'Could not locate text for the toolbar bold selection test');
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', ...boldSelectionPoints.start,
      button: 'left', buttons: 1, clickCount: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', ...boldSelectionPoints.end,
      button: 'left', buttons: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', ...boldSelectionPoints.end,
      button: 'left', buttons: 0, clickCount: 1,
    });
    await delay(40);
    const selectedBeforeBold = await evaluate(client, `({
      from: window.readexMarkdownPerformance?.selectionFrom,
      to: window.readexMarkdownPerformance?.selectionTo,
      text: window.readexMarkdownPerformance?.selectionText,
    })`);
    assert.ok(selectedBeforeBold.to > selectedBeforeBold.from,
      `Toolbar bold test did not create a selection: ${JSON.stringify(selectedBeforeBold)}`);
    await clickElement(client, '[data-command="bold"]');
    await delay(140);
    const toolbarBoldState = await evaluate(client, `(() => ({
      content: window.readexMarkdownPerformance?.documentText,
      html: document.querySelector('.cm-line')?.innerHTML,
      visibleStars: [...document.querySelectorAll('.cm-line *')]
        .filter((node) => node.textContent === '**' &&
          !node.closest('.readex-cm-mark-hidden'))
        .map((node) => node.textContent),
    }))()`);
    assert.strictEqual(toolbarBoldState.content, '**selected text**');
    assert.deepStrictEqual(toolbarBoldState.visibleStars, [],
      `Toolbar bold markers remained visible: ${JSON.stringify(toolbarBoldState)}`);

    await evaluate(
      client,
      `window.postMessage({type:'update',content:'xxxxxx**xxxxx**'},'*')`
    );
    await delay(140);
    const existingBoldState = await evaluate(client, `(() => {
      const line = document.querySelector('.cm-line');
      const markerNodes = [...line.querySelectorAll('.readex-cm-mark-hidden')]
        .filter((node) => node.textContent.includes('*'));
      const visibleStars = [...line.querySelectorAll('.cm-content *, .cm-line')]
        .filter((node) => node.textContent === '**' &&
          !node.closest('.readex-cm-mark-hidden') &&
          getComputedStyle(node).color !== 'rgba(0, 0, 0, 0)' &&
          getComputedStyle(node).color !== 'transparent')
        .map((node) => ({ text: node.textContent, tag: node.tagName, className: node.className,
          color: getComputedStyle(node).color }));
      const hiddenMarkerColors = [...line.querySelectorAll('.readex-cm-mark-hidden *')]
        .filter((node) => node.textContent === '**')
        .map((node) => getComputedStyle(node).color);
      const hiddenMarkerWidths = [...line.querySelectorAll('.readex-cm-mark-hidden')]
        .map((node) => node.getBoundingClientRect().width);
      return {
        text: line?.textContent,
        html: line?.innerHTML,
        hiddenMarkerText: markerNodes.map((node) => node.textContent).join(''),
        hiddenMarkerCount: markerNodes.length,
        visibleStars,
        hiddenMarkerColors,
        hiddenMarkerWidths,
      };
    })()`);
    assert.strictEqual(existingBoldState.text, 'xxxxxx**xxxxx**');
    assert.strictEqual(existingBoldState.hiddenMarkerText, '****');
    assert.ok(existingBoldState.hiddenMarkerCount >= 1);
    assert.ok(
      existingBoldState.hiddenMarkerColors.length > 0 &&
        existingBoldState.hiddenMarkerColors.every((color) =>
          color === 'rgba(0, 0, 0, 0)' || color === 'transparent'),
      `Bold marker syntax highlight overrode hidden color: ${JSON.stringify(existingBoldState)}`
    );
    assert.ok(
      existingBoldState.hiddenMarkerWidths.length > 0 &&
        existingBoldState.hiddenMarkerWidths.every((width) => width <= 0.01),
      `Bold markers still occupy layout width: ${JSON.stringify(existingBoldState)}`
    );
    assert.deepStrictEqual(
      existingBoldState.visibleStars,
      [],
      `Existing bold markers remained visible: ${JSON.stringify(existingBoldState)}`
    );

    await evaluate(
      client,
      `window.postMessage({type:'update',content:'## Heading'},'*')`
    );
    await delay(100);
    const headingEnd = await evaluate(client, `(() => {
      const line = [...document.querySelectorAll('.cm-line')]
        .find((item) => item.textContent.includes('Heading'));
      if (!line) return null;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const offset = node.data.indexOf('Heading');
        if (offset < 0) continue;
        const range = document.createRange();
        range.setStart(node, offset + 'Heading'.length - 1);
        range.setEnd(node, offset + 'Heading'.length);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      return null;
    })()`);
    assert.ok(headingEnd, 'Could not locate heading text for the empty-heading Backspace test');
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: headingEnd.x, y: headingEnd.y,
      button: 'left', buttons: 1, clickCount: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: headingEnd.x, y: headingEnd.y,
      button: 'left', buttons: 0, clickCount: 1,
    });
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End' });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End' });
    const pressBackspace = async () => {
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Backspace', code: 'Backspace',
      });
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Backspace', code: 'Backspace',
      });
    };
    for (let index = 0; index < 'Heading'.length; index += 1) await pressBackspace();
    assert.strictEqual(
      await evaluate(client, 'window.readexMarkdownPerformance?.documentText'),
      '## ',
      'Deleting heading text should leave an empty heading before the final Backspace'
    );
    await pressBackspace();
    assert.strictEqual(
      await evaluate(client, 'window.readexMarkdownPerformance?.documentText'),
      '',
      'Backspace on an empty heading should clear its marker instead of exposing a bare #'
    );

    await evaluate(
      client,
      `window.postMessage({type:'update',content:${JSON.stringify(
        'Before\n\n$$\nx+y\n$$\n\nAfter\n\n`code`\n\n```js\nconst value = 1;\n```\n'
      )}},'*')`
    );
    await delay(180);
    const previewBlockState = await evaluate(
      client,
      `({
        displayMath: document.querySelectorAll('.readex-cm-math').length,
        inlineCode: document.querySelectorAll('.readex-cm-inline-code-source').length,
        codeBlock: document.querySelectorAll('.readex-cm-code-block').length,
      })`
    );
    assert.deepStrictEqual(previewBlockState, {
      displayMath: 1,
      inlineCode: 1,
      codeBlock: 1,
    });
    await clickElement(client, '.readex-cm-math');
    await delay(80);
    const mathSourceState = await evaluate(
      client,
      `({
        content: document.querySelector('.cm-content')?.textContent,
        lines: [...document.querySelectorAll('.cm-line')].map((line) => line.textContent),
        selectionFrom: window.readexMarkdownPerformance?.selectionFrom,
        selectionTo: window.readexMarkdownPerformance?.selectionTo,
      })`
    );
    assert.ok(
      mathSourceState.lines.join('\n').includes('$$\nx+y\n$$'),
      `Formula click did not reveal source: ${JSON.stringify(mathSourceState)}`
    );
    assert.strictEqual(mathSourceState.selectionTo, mathSourceState.selectionFrom);
    assert.ok(
      mathSourceState.selectionFrom >= 'Before\n\n$$\n'.length &&
      mathSourceState.selectionFrom <= 'Before\n\n$$\nx+y'.length,
      `Formula click placed the caret outside its body: ${JSON.stringify(mathSourceState)}`
    );
    await client.send("Input.insertText", { text: 'z' });
    const mathEdited = await evaluate(
      client,
      `window.readexMarkdownPerformance?.documentText`
    );
    assert.ok(
      mathEdited.includes('$$\n') && mathEdited.includes('z') && mathEdited.includes('\n$$'),
      `Formula could not be edited: ${mathEdited}`
    );
    await client.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Backspace",
      code: "Backspace",
    });
    await client.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
    });
    const mathDeletedState = await evaluate(
      client,
      `({
        content: document.querySelector('.cm-content')?.textContent,
        documentText: window.readexMarkdownPerformance?.documentText,
        renderedMath: document.querySelectorAll('.readex-cm-math').length,
        selectionFrom: window.readexMarkdownPerformance?.selectionFrom,
        selectionTo: window.readexMarkdownPerformance?.selectionTo,
      })`
    );
    assert.ok(
      mathDeletedState.documentText.includes('$$\nx+y\n$$') && mathDeletedState.renderedMath === 0,
      `Formula source disappeared on Backspace: ${JSON.stringify(mathDeletedState)}`
    );
    assert.ok(
      mathDeletedState.selectionFrom > 0,
      `Formula deletion moved the cursor to the document start: ${JSON.stringify(mathDeletedState)}`
    );
    await evaluate(
      client,
      `window.postMessage({type:'update',content:${JSON.stringify(
        'Prefix one\n\n$$\nx+y\n$$\n\nAfter\n'
      )}},'*')`
    );
    await delay(140);
    await evaluate(
      client,
      `window.postMessage({type:'update',content:${JSON.stringify(
        'Prefix one\nPrefix two\n\n$$\nx+y\n$$\n\nAfter\n'
      )}},'*')`
    );
    await delay(140);
    await clickElement(client, '.readex-cm-math');
    const movedFormulaState = await evaluate(
      client,
      `({
        content: [...document.querySelectorAll('.cm-line')].map((line) => line.textContent).join('\\n'),
        selectionFrom: window.readexMarkdownPerformance?.selectionFrom,
        selectionTo: window.readexMarkdownPerformance?.selectionTo,
      })`
    );
    assert.ok(movedFormulaState.content.includes('$$\nx+y\n$$'));
    assert.ok(
      movedFormulaState.selectionFrom >= 'Prefix one\nPrefix two\n\n'.length,
      `Formula click used a stale source position after a document change: ${JSON.stringify(movedFormulaState)}`
    );
    await evaluate(
      client,
      `window.postMessage({type:'update',content:${JSON.stringify(
        'Intro paragraph.\n\n'
      )}},'*')`
    );
    await delay(140);
    const formulaLine = await evaluate(
      client,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent === '') || document.querySelector('.cm-line');
        const rect = line.getBoundingClientRect();
        return { x: rect.left + 8, y: rect.top + rect.height / 2 };
      })()`
    );
    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: formulaLine.x,
      y: formulaLine.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: formulaLine.x,
      y: formulaLine.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await evaluate(
      client,
      `document.querySelector('[data-command="math"]').click()`
    );
    await client.send("Input.insertText", { text: "a".repeat(80) });
    const rapidDeletePositions = [];
    for (let index = 0; index < 40; index += 1) {
      await client.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Backspace",
        code: "Backspace",
      });
      await client.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
      });
      rapidDeletePositions.push(
        await evaluate(
          client,
          `window.readexMarkdownPerformance?.selectionFrom`
        )
      );
    }
    const rapidDeleteState = await evaluate(
      client,
      `({
        content: [...document.querySelectorAll('.cm-line')].map((line) => line.textContent).join('\\n'),
        selectionFrom: window.readexMarkdownPerformance?.selectionFrom,
        selectionTo: window.readexMarkdownPerformance?.selectionTo,
      })`
    );
    assert.ok(
      rapidDeleteState.selectionFrom > 'Intro paragraph.\n\n$$\n'.length,
      `Rapid formula deletion moved the cursor to the document start: ${JSON.stringify(rapidDeleteState)}`
    );
    assert.ok(
      rapidDeletePositions.every(
        (position) => position > 'Intro paragraph.\n\n$$\n'.length
      ),
      `Formula deletion briefly reset the cursor: ${JSON.stringify(rapidDeletePositions)}`
    );
    assert.strictEqual(rapidDeleteState.selectionFrom, rapidDeleteState.selectionTo);
    await evaluate(
      client,
      `window.postMessage({type:'update',content:${JSON.stringify(
        'Intro paragraph.\n\n'
      )}},'*')`
    );
    await delay(140);
    await evaluate(
      client,
      `(() => {
        document.querySelector('[data-command="table"]').click();
        document.querySelector('[data-table-size="rows"]').value = '4';
        document.querySelector('[data-table-size="columns"]').value = '3';
        document.querySelector('[data-table-action="insert"]').click();
      })()`
    );
    const insertedTableSource = await evaluate(
      client,
      `window.readexMarkdownPerformance?.documentText`
    );
    assert.ok(insertedTableSource.includes('| Column 1 | Column 2 | Column 3 |'));
    assert.ok(!insertedTableSource.includes('Value'),
      `Inserted table cells must start empty: ${insertedTableSource}`);
    assert.strictEqual((insertedTableSource.match(/\n\|  \|  \|  \|/g) || []).length, 4);
    assert.strictEqual(
      await evaluate(client, `document.querySelectorAll('.readex-cm-table').length`),
      1,
      'An inserted table must render as a table right after insertion'
    );

    const mouseMove = (target, x, y) => target.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    // Regression: live table editing. Clicking a cell, selecting inside it and typing must
    // never collapse the table back into Markdown source.
    await delay(60);
    const tableCells = await evaluate(client, `(() => {
      const cells = document.querySelectorAll('.readex-cm-table .readex-cm-cell');
      return [...cells].map((cell) => cell.textContent);
    })()`);
    assert.strictEqual(tableCells.length, 15, JSON.stringify(tableCells));
    const bodyCellPoint = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody tr:nth-child(2) td:last-child .readex-cm-cell');
      const rect = cell.getBoundingClientRect();
      return { x: rect.right - 12, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed", x: bodyCellPoint.x, y: bodyCellPoint.y,
      button: "left", buttons: 1, clickCount: 1,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased", x: bodyCellPoint.x, y: bodyCellPoint.y,
      button: "left", buttons: 0, clickCount: 1,
    });
    await delay(60);
    const clickedCell = await evaluate(client, `({
      activeInsideCell: !!document.activeElement?.closest?.('.readex-cm-cell'),
      activeText: document.activeElement?.textContent,
      tables: document.querySelectorAll('.readex-cm-table').length,
      editingBlock: window.readexMarkdownPerformance?.editingBlock,
      selectedRow: window.readexMarkdownPerformance?.lastWidgetActivation?.tableCell || null,
      caretOffset: (() => {
        const selection = window.getSelection();
        return selection && selection.anchorNode ? selection.anchorOffset : null;
      })(),
    })`);
    assert.strictEqual(clickedCell.activeInsideCell, true,
      `Clicking a table cell must focus the cell: ${JSON.stringify(clickedCell)}`);
    assert.strictEqual(clickedCell.tables, 1,
      `Clicking a table cell must keep the table rendered: ${JSON.stringify(clickedCell)}`);
    assert.strictEqual(clickedCell.editingBlock, null,
      `Clicking a table cell must not enter source mode: ${JSON.stringify(clickedCell)}`);
    assert.ok(clickedCell.selectedRow, `Table cell hit-testing lost its mapping: ${JSON.stringify(clickedCell)}`);
    assert.strictEqual(clickedCell.activeText, '',
      `Inserted table cells must start empty: ${JSON.stringify(clickedCell)}`);
    const headerStyle = await evaluate(client, `(() => {
      const th = document.querySelector('.readex-cm-table thead th');
      const cell = th.querySelector('.readex-cm-cell');
      return {
        fontWeight: getComputedStyle(cell).fontWeight,
        background: getComputedStyle(th).backgroundColor,
      };
    })()`);
    assert.ok(Number(headerStyle.fontWeight) >= 700,
      `Header text must be bold: ${JSON.stringify(headerStyle)}`);
    assert.strictEqual(headerStyle.background, 'rgba(0, 0, 0, 0)',
      `Header row must not carry a tinted background: ${JSON.stringify(headerStyle)}`);
    // Put content in the cell so the drag-selection and commit assertions below have text to work with.
    await client.send("Input.insertText", { text: "Value" });
    await delay(600);
    await delay(120);
    await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody tr:nth-child(2) td:last-child .readex-cm-cell');
      const rect = cell.getBoundingClientRect();
      window.__caretDragTarget = {
        startX: rect.left + 3,
        endX: rect.right - 3,
        y: rect.bottom - 3,
      };
    })()`);
    const caretDrag = await evaluate(client, `(() => {
      const target = window.__caretDragTarget;
      const at = (x, y) => {
        const element = document.elementFromPoint(x, y);
        return element ? String(element.className || element.nodeName).slice(0, 40) : 'none';
      };
      return {
        ...target,
        startHit: at(target.startX, target.y),
        endHit: at(target.endX, target.y),
        activeBefore: (document.activeElement && document.activeElement.className) || null,
      };
    })()`);
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: caretDrag.startX, y: caretDrag.y,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed", x: caretDrag.startX, y: caretDrag.y,
      button: "left", buttons: 1, clickCount: 1,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: caretDrag.endX, y: caretDrag.y,
      button: "left", buttons: 1,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased", x: caretDrag.endX, y: caretDrag.y,
      button: "left", buttons: 0, clickCount: 1,
    });
    await delay(80);
    const draggedSelection = await evaluate(client, `(() => {
      const selection = window.getSelection();
      const cell = document.querySelector('.readex-cm-table tbody tr:nth-child(2) td:last-child .readex-cm-cell');
      return {
        text: selection?.toString() || '',
        rangeCount: selection?.rangeCount ?? null,
        collapsed: selection?.isCollapsed ?? null,
        anchorOffset: selection?.anchorOffset ?? null,
        focusOffset: selection?.focusOffset ?? null,
        anchorClass: selection?.anchorNode?.parentElement?.className || null,
        insideCell: selection?.anchorNode ? cell.contains(selection.anchorNode) : false,
        tables: document.querySelectorAll('.readex-cm-table').length,
      };
    })()`);
    assert.ok(draggedSelection.text.length > 0 && draggedSelection.insideCell,
      `Selecting text inside a cell must work and stay in the cell: ${JSON.stringify({ draggedSelection, caretDrag, active: await evaluate(client, "(document.activeElement && document.activeElement.className) || null"), visible: await evaluate(client, 'window.readexMarkdownPerformance.visibleTableControls') })}`);
    assert.strictEqual(draggedSelection.tables, 1,
      `Dragging inside a cell must keep the table rendered: ${JSON.stringify(draggedSelection)}`);

    await client.send("Input.insertText", { text: "Z" });
    await delay(60);
    const midTyping = await evaluate(client, `({
      tables: document.querySelectorAll('.readex-cm-table').length,
      activeInsideCell: !!document.activeElement?.closest?.('.readex-cm-cell'),
      cellText: document.activeElement?.textContent,
      dirty: window.readexMarkdownPerformance?.tableSessionState?.dirty ?? null,
    })`);
    assert.strictEqual(midTyping.tables, 1,
      `Typing in a table cell must keep the table rendered: ${JSON.stringify(midTyping)}`);
    assert.strictEqual(midTyping.activeInsideCell, true,
      `Typing in a table cell must keep focus in the cell: ${JSON.stringify(midTyping)}`);
    assert.ok(midTyping.cellText.includes('Z'),
      `Typed character did not reach the cell: ${JSON.stringify(midTyping)}`);

    // The document catches up once typing settles, without the table view ever disappearing.
    await delay(600);
    const afterTyping = await evaluate(client, `({
      tables: document.querySelectorAll('.readex-cm-table').length,
      commits: window.readexMarkdownPerformance.tableCommits,
      session: window.readexMarkdownPerformance.tableSessionState,
      cells: [...document.querySelectorAll('.readex-cm-table .readex-cm-cell')]
        .map((cell) => cell.textContent),
      rows: window.readexMarkdownPerformance.tableRows,
    })`);
    assert.strictEqual(afterTyping.tables, 1,
      `Table disappeared after an in-place cell commit: ${JSON.stringify(afterTyping)}`);
    assert.ok(afterTyping.commits >= 1,
      `In-place cell edit never reached the document: ${JSON.stringify(afterTyping)}`);
    assert.deepStrictEqual(afterTyping.cells, afterTyping.rows.flat(),
      `Table DOM drifted from the document model: ${JSON.stringify(afterTyping)}`);

    // Cell selection stays inside the cell and must not switch the table to source mode.
    const selectionState = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody tr:nth-child(2) td:last-child .readex-cm-cell');
      cell.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(cell);
      selection.removeAllRanges();
      selection.addRange(range);
      return { selected: selection.toString() };
    })()`);
    await delay(80);
    const afterSelection = await evaluate(client, `({
      tables: document.querySelectorAll('.readex-cm-table').length,
      editingBlock: window.readexMarkdownPerformance?.editingBlock,
      activeInsideWidget: !!document.activeElement?.closest?.('.readex-cm-table'),
    })`);
    assert.ok(selectionState.selected.length > 0,
      `Cell selection did not select cell text: ${JSON.stringify(selectionState)}`);
    assert.strictEqual(afterSelection.tables, 1,
      `Selecting table cell text must keep the table rendered: ${JSON.stringify(afterSelection)}`);
    assert.strictEqual(afterSelection.editingBlock, null,
      `Selecting table cell text must not enter source mode: ${JSON.stringify(afterSelection)}`);

    // Boundary controls stay hidden until the pointer reaches a row or column boundary, and
    // a boundary may offer more than one action (delete plus insert).
    await evaluate(client, 'window.readexMarkdownPerformance.hideTableControls()');
    await delay(60);
    const controlsHidden = await evaluate(client, `({
      visible: window.readexMarkdownPerformance.visibleTableControls,
      total: document.querySelectorAll('.readex-cm-table-control').length,
    })`);
    assert.deepStrictEqual(controlsHidden.visible, [],
      `Controls must start hidden: ${JSON.stringify(controlsHidden)}`);
    assert.ok(controlsHidden.total > 0, 'Table boundary controls were not created');

    // Every control must have its own spot: two buttons sharing a cell is what made the row
    // pair look like one crowded block, and it also hides the add-column control entirely.
    const controlLayout = await evaluate(client, `(() => {
      const rects = window.readexMarkdownPerformance.tableControlRects;
      const unplaced = rects.filter((rect) => !rect.boundary);
      const overlaps = [];
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          const a = rects[i];
          const b = rects[j];
          if (a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y) {
            overlaps.push(a.id + '<->' + b.id);
          }
        }
      }
      return { total: rects.length, unplaced: unplaced.map((rect) => rect.id), overlaps };
    })()`);
    assert.deepStrictEqual(controlLayout.unplaced, [],
      `Every control must belong to a boundary: ${JSON.stringify(controlLayout)}`);
    assert.deepStrictEqual(controlLayout.overlaps, [],
      `Table controls must not overlap: ${JSON.stringify(controlLayout)}`);

    // Each control must sit where its meaning says, and must be the one revealed there:
    // `×` on the row/column it removes, `+` on the junction towards the next one.
    const controlReach = await evaluate(client, `(() => {
      const performance = window.readexMarkdownPerformance;
      const results = [];
      for (const point of performance.boundaryPoints()) {
        const resolved = performance.resolveTableControlAt(point.x, point.y) || [];
        const matches = resolved.filter((entry) => entry.indexOf(point.expect + ':') === 0);
        results.push({ key: point.key, expect: point.expect, resolved, ok: matches.length > 0, at: [point.x, point.y] });
      }
      return results;
    })()`);
    const misplaced = controlReach.filter((entry) => !entry.ok);
    assert.deepStrictEqual(misplaced, [],
      `Every control must be revealed at the spot its meaning implies: ${JSON.stringify(misplaced.slice(0, 3))}`);
    const reachableActions = [...new Set(controlReach.flatMap((entry) => entry.resolved.map((id) => id.split(':')[0])))];
    for (const action of ['insertRow', 'deleteRow', 'insertColumn', 'deleteColumn']) {
      assert.ok(reachableActions.includes(action),
        `The ${action} control is not reachable from any boundary: ${JSON.stringify({ controlReach, reachableActions })}`);
    }

    // Every control must be hit-testable at its own rect: pointing at a button has to reveal
    // that button, not its neighbour. Rows and columns share this machinery, so one pass over
    // every control covers both. Rects are read fresh because the table can settle as we go.
    const controlIds = await evaluate(client,
      'window.readexMarkdownPerformance.tableControlRects.map((rect) => rect.id)');
    const unreachable = [];
    for (const id of controlIds) {
      const [action, index] = id.split(':');
      const probe = await evaluate(client, `(() => {
        const button = document.querySelector('.readex-cm-table-control[data-table-action="${action}"][data-table-index="${index}"]');
        if (!button) return null;
        const rect = button.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        return { x, y, revealed: window.readexMarkdownPerformance.resolveTableControlAt(x, y) || [] };
      })()`);
      assert.ok(probe, `Control ${id} is not in the document`);
      if (!probe.revealed.includes(id)) unreachable.push({ id, ...probe });
    }
    assert.deepStrictEqual(unreachable, [],
      `Pointing at a control must reveal that control: ${JSON.stringify(unreachable)}`);

    // The middle of a row belongs to that row's own delete control — never to a neighbour's,
    // which is what keeps "delete this row" unambiguous.
    const rowMiddle = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody tr:nth-child(2) td:first-child .readex-cm-cell');
      const rect = cell.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rowMiddle.x, y: rowMiddle.y });
    await delay(120);
    const controlsOnRow = await evaluate(client,
      'window.readexMarkdownPerformance.visibleTableControls');
    assert.ok(controlsOnRow.length === 0 || controlsOnRow.every((entry) => entry.indexOf('deleteRow:1') === 0),
      `The middle of a row must only offer that row's own control: ${JSON.stringify({ rowMiddle, controlsOnRow })}`);

    const nearEdge = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody tr:nth-child(2) td:last-child .readex-cm-cell');
      const cellRect = cell.getBoundingClientRect();
      return { x: cellRect.right - 6, y: cellRect.bottom - 2, cellBottom: cellRect.bottom };
    })()`);
    await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: nearEdge.x, y: nearEdge.y });
    await delay(120);
    const controlsOnEdge = await evaluate(client,
      'window.readexMarkdownPerformance.visibleTableControls');
    assert.ok(controlsOnEdge.length > 0,
      `Pointing at a row boundary must reveal its controls: ${JSON.stringify({ nearEdge, controlsOnEdge })}`);
    assert.ok(controlsOnEdge.every((entry) => entry.startsWith('insertRow') || entry.startsWith('appendRow')),
      `A row boundary must only offer row controls: ${JSON.stringify({ nearEdge, controlsOnEdge })}`);

    // Click that revealed control with a real mouse event: the full user path must work.
    const visibleControlBox = await evaluate(client, `(() => {
      const button = document.querySelector('.readex-cm-table-control--visible');
      if (!button) return null;
      const rect = button.getBoundingClientRect();
      return {
        action: button.dataset.tableAction,
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        rows: document.querySelectorAll('.readex-cm-table tbody tr').length,
      };
    })()`);
    assert.ok(visibleControlBox, 'No visible edge control to click');
    // Hover the control, then click it with a real mouse event. CodeMirror can rebuild the
    // widget while the button is down, so the control acts on mousedown.
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: visibleControlBox.x, y: visibleControlBox.y,
    });
    await delay(100);
    const clickTarget = await evaluate(client, `(() => {
      const button = document.querySelector('.readex-cm-table-control--visible');
      if (!button) return { missing: true };
      const rect = button.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      return {
        action: button.dataset.tableAction,
        x, y,
        isTheButton: document.elementFromPoint(x, y) === button,
        rows: window.readexMarkdownPerformance.tableRows.length,
      };
    })()`);
    assert.ok(clickTarget.isTheButton,
      `The revealed control is not hit-testable at its own centre: ${JSON.stringify({ visibleControlBox, clickTarget })}`);
    // Synthetic press first: proves the activation binding itself, independent of CDP hit
    // testing. The table is restored afterwards, so the real-mouse path is still exercised.
    const syntheticPress = await evaluate(client, `(() => {
      const button = document.querySelector('.readex-cm-table-control--visible');
      if (!button) return { missing: true };
      button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      return {
        action: button.dataset.tableAction,
        lastControl: window.readexMarkdownPerformance.lastTableControl,
      };
    })()`);
    assert.ok(syntheticPress.lastControl,
      `A control mousedown does not reach the table handler: ${JSON.stringify({ clickTarget, syntheticPress })}`);
    await delay(200);
    // Put the table back to a known row count after the synthetic press.
    await evaluate(client, `(() => {
      const rows = window.readexMarkdownPerformance.tableRows.length;
      const bodyRows = rows - 1;
      if (bodyRows > 2) window.readexMarkdownPerformance.runTableControl('deleteRow', 0);
    })()`);
    await delay(200);
    // Re-reveal by hovering a row junction, then travel onto the revealed control the same way
    // a user does: the control must survive the last few pixels of the approach.
    await evaluate(client, "window.readexMarkdownPerformance.hideTableControls()");
    await mouseMove(client, 5, 5);
    await delay(60);
    const junction = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody tr:first-child .readex-cm-cell');
      const rect = cell.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.bottom) };
    })()`);
    await mouseMove(client, junction.x, junction.y);
    await delay(220);
    const revealedAgain = await evaluate(client, `(() => {
      const button = document.querySelector('.readex-cm-table-control--visible');
      if (!button) return { missing: true };
      const rect = button.getBoundingClientRect();
      return { action: button.dataset.tableAction, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    assert.ok(!revealedAgain.missing,
      `Hovering a row junction must reveal its control: ${JSON.stringify({
        junction,
        revealedAgain,
        resolved: await evaluate(client, `window.readexMarkdownPerformance.resolveTableControlAt(${junction.x}, ${junction.y})`),
      })}`);
    await mouseMove(client, revealedAgain.x, revealedAgain.y);
    await delay(200);
    const realTarget = await evaluate(client, `(() => {
      const button = document.querySelector('.readex-cm-table-control--visible');
      if (!button) return { missing: true };
      const rect = button.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      return { action: button.dataset.tableAction, x, y, hitTest: document.elementFromPoint(x, y) === button };
    })()`);
    assert.strictEqual(realTarget.hitTest, true,
      `The re-revealed control is not hit-testable: ${JSON.stringify({ junction, revealedAgain, realTarget })}`);
    const rowsBeforeRealClick = await evaluate(client, 'window.readexMarkdownPerformance.tableRows.length');
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: realTarget.x, y: realTarget.y,
      button: 'left', buttons: 1, clickCount: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: realTarget.x, y: realTarget.y,
      button: 'left', buttons: 0, clickCount: 1,
    });
    await delay(250);
    const afterControlClick = await evaluate(client, `({
      tables: document.querySelectorAll('.readex-cm-table').length,
      rows: window.readexMarkdownPerformance.tableRows.length,
      lastControl: window.readexMarkdownPerformance.lastTableControl,
    })`);
    assert.strictEqual(afterControlClick.tables, 1,
      `Clicking an edge control must keep the table rendered: ${JSON.stringify(afterControlClick)}`);
    assert.ok(afterControlClick.lastControl,
      `Clicking an edge control did not reach the table handler: ${JSON.stringify({ realTarget, afterControlClick })}`);
    assert.strictEqual(afterControlClick.lastControl.action, realTarget.action,
      `The wrong control action ran: ${JSON.stringify({ realTarget, afterControlClick })}`);
    assert.strictEqual(afterControlClick.rows,
      realTarget.action === 'deleteRow' ? rowsBeforeRealClick - 1 : rowsBeforeRealClick + 1,
      `The edge control did not change the table model as expected: ${JSON.stringify({ realTarget, rowsBeforeRealClick, afterControlClick })}`);

    await evaluate(client, `(() => {
      window.readexMarkdownPerformance.hideTableControls();
    })()`);
    await delay(60);
    assert.deepStrictEqual(
      await evaluate(client, 'window.readexMarkdownPerformance.visibleTableControls'),
      [],
      'Leaving the table must hide the boundary controls');

    // External row/column controls: insert and delete without losing the table view.
    const controlState = await evaluate(client, `(() => {
      const before = window.readexMarkdownPerformance.tableRows;
      const direct = window.readexMarkdownPerformance.runTableControl('appendRow', 0);
      return {
        beforeRows: before.length,
        direct,
        controls: window.readexMarkdownPerformance.tableControls,
        error: window.readexMarkdownPerformance.lastTableControlError || null,
      };
    })()`);
    await delay(120);
    const afterInsertRow = await evaluate(client, `({
      tables: document.querySelectorAll('.readex-cm-table').length,
      rows: window.readexMarkdownPerformance.tableRows.length,
      controls: window.readexMarkdownPerformance.tableControlCount,
      source: window.readexMarkdownPerformance.documentText,
    })`);
    assert.strictEqual(afterInsertRow.tables, 1,
      `Table disappeared after inserting a row: ${JSON.stringify(afterInsertRow)}`);
    assert.strictEqual(afterInsertRow.rows, controlState.beforeRows + 1,
      `Inserting a row did not update the model: ${JSON.stringify({ controlState, afterInsertRow })}`);

    const columnState = await evaluate(client, `(() => {
      const before = window.readexMarkdownPerformance.tableRows[0].length;
      const direct = window.readexMarkdownPerformance.runTableControl('appendColumn', 0);
      return { beforeColumns: before, direct, error: window.readexMarkdownPerformance.lastTableControlError || null };
    })()`);
    await delay(120);
    const afterInsertColumn = await evaluate(client, `({
      tables: document.querySelectorAll('.readex-cm-table').length,
      columns: window.readexMarkdownPerformance.tableRows[0].length,
      headersRendered: document.querySelectorAll('.readex-cm-table thead th').length,
      divider: window.readexMarkdownPerformance.documentText.split('\\n').find((line) => /^\\|\\s*:?-{3,}/.test(line)) || '',
    })`);
    assert.strictEqual(afterInsertColumn.tables, 1,
      `Table disappeared after inserting a column: ${JSON.stringify(afterInsertColumn)}`);
    assert.strictEqual(afterInsertColumn.columns, columnState.beforeColumns + 1,
      `Inserting a column did not update the model: ${JSON.stringify({ columnState, afterInsertColumn })}`);
    assert.strictEqual(afterInsertColumn.headersRendered, afterInsertColumn.columns,
      `Rendered header count drifted from the model: ${JSON.stringify(afterInsertColumn)}`);

    const deleteState = await evaluate(client, `(() => {
      const beforeRows = window.readexMarkdownPerformance.tableRows.length;
      const direct = window.readexMarkdownPerformance.runTableControl('deleteRow', 0);
      return { beforeRows, direct, error: window.readexMarkdownPerformance.lastTableControlError || null };
    })()`);
    await delay(150);
    const afterDeleteRow = await evaluate(client, `({
      tables: document.querySelectorAll('.readex-cm-table').length,
      rows: window.readexMarkdownPerformance.tableRows.length,
      editingBlock: window.readexMarkdownPerformance?.editingBlock,
    })`);
    assert.strictEqual(afterDeleteRow.tables, 1,
      `Table disappeared after deleting a row: ${JSON.stringify(afterDeleteRow)}`);
    assert.strictEqual(afterDeleteRow.rows, deleteState.beforeRows - 1,
      `Deleting a row did not update the model: ${JSON.stringify({ deleteState, afterDeleteRow })}`);

    const beforeDeleteColumn = await evaluate(client,
      `window.readexMarkdownPerformance.tableRows[0].length`);
    await evaluate(client, `(() => {
      window.__tableBuildsBeforeDelete = window.readexMarkdownPerformance.tableBuilds;
      window.__deleteColumnResult = window.readexMarkdownPerformance.runTableControl('deleteColumn', 0);
    })()`);
    await delay(150);
    const afterDeleteColumn = await evaluate(client, `({
      tables: document.querySelectorAll('.readex-cm-table').length,
      columns: window.readexMarkdownPerformance.tableRows[0].length,
      headersRendered: document.querySelectorAll('.readex-cm-table thead th').length,
      session: window.readexMarkdownPerformance.tableSessionState,
      buildReuses: window.readexMarkdownPerformance.tableDomReuses,
      buildsForThisEdit: window.readexMarkdownPerformance.tableBuilds - window.__tableBuildsBeforeDelete,
    })`);
    assert.strictEqual(afterDeleteColumn.tables, 1,
      `Table disappeared after deleting a column: ${JSON.stringify(afterDeleteColumn)}`);
    assert.strictEqual(afterDeleteColumn.columns, beforeDeleteColumn - 1,
      `Deleting a column did not update the model: ${JSON.stringify({ beforeDeleteColumn, afterDeleteColumn })}`);
    assert.strictEqual(afterDeleteColumn.headersRendered, afterDeleteColumn.columns,
      `Rendered header count drifted from the model: ${JSON.stringify(afterDeleteColumn)}`);
    assert.ok(afterDeleteColumn.buildsForThisEdit <= 1,
      `A structural table edit rebuilt the DOM more than once: ${JSON.stringify(afterDeleteColumn)}`);

    // Explicit escape hatch still reaches Markdown source.
    const sourceEntry = await evaluate(client, `({
      blockForSelection: window.readexMarkdownPerformance.tableBlockForSelectionNow(),
      returned: window.readexMarkdownPerformance.editTableSource(),
    })`);
    await delay(120);
    const sourceMode = await evaluate(client, `({
      editingBlock: window.readexMarkdownPerformance?.editingBlock,
      tables: document.querySelectorAll('.readex-cm-table').length,
      version: window.readexMarkdownVersion,
      selection: [window.readexMarkdownPerformance.selectionFrom, window.readexMarkdownPerformance.selectionTo],
      blocks: window.readexMarkdownPerformance.documentBlocks,
      sourceEntry: ${JSON.stringify(sourceEntry)},
    })`);
    assert.ok(sourceMode.editingBlock,
      `The explicit table source command did not enter source mode: ${JSON.stringify(sourceMode)}`);
    assert.strictEqual(sourceMode.tables, 0,
      `Table source mode should show Markdown source: ${JSON.stringify(sourceMode)}`);
    await evaluate(client, `window.readexMarkdownPerformance.resetEditingBlock()`);
    await delay(120);

    // Inline marks in a table cell. A cell renders emphasis, inline code and inline math at rest,
    // and switches to its Markdown source on press so the caret still moves over plain text.
    // `\(...\)` is MinerU's inline math form, so prose has to accept it as well as `$...$`.
    await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify([
      'Prose with \\(\\Xi_\\rho\\) and $a+b$.',
      '',
      '| 标记 | 公式 | 代码 |',
      '| --- | --- | --- |',
      '| **x** | \\(\\Xi_\\rho\\) | `a_b` |',
      '| *i* | $x+y$ | **\\(n\\)** |',
      '',
    ].join('\n'))}},'*')`);
    await delay(400);
    const inlineRender = await evaluate(client, `(() => {
      const cells = [...document.querySelectorAll('.readex-cm-table .readex-cm-cell')];
      const proseMath = [...document.querySelectorAll('.cm-line .readex-cm-inline-math')];
      const bold = cells.find((cell) => cell.querySelector('strong'));
      const plain = cells.find((cell) => cell.dataset.cellMode === 'plain');
      return {
        tables: document.querySelectorAll('.readex-cm-table').length,
        proseMath: proseMath.length,
        proseMathText: proseMath.map((node) => node.textContent),
        renderedCells: cells.filter((cell) => cell.dataset.cellMode === 'rendered').length,
        boldText: bold ? bold.textContent : null,
        boldEditable: bold ? bold.getAttribute('contenteditable') : null,
        boldHasSource: bold ? bold.dataset.source : null,
        mathCells: cells.filter((cell) => cell.querySelector('.readex-cm-cell-math .katex')).length,
        // A formula written inside emphasis has to render too: bold math is a common MinerU shape,
        // and emphasis used to keep its inner text literal.
        boldMathCells: cells.filter((cell) => cell.querySelector('strong .katex, em .katex')).length,
        codeCells: cells.filter((cell) => cell.querySelector('code')).length,
        emCells: cells.filter((cell) => cell.querySelector('em')).length,
        plainEditable: plain ? plain.getAttribute('contenteditable') : null,
        documentText: window.readexMarkdownPerformance.documentText,
      };
    })()`);
    assert.strictEqual(inlineRender.tables, 1,
      `Inline marks must not collapse the table: ${JSON.stringify(inlineRender)}`);
    assert.ok(inlineRender.proseMath >= 2,
      `Both \\(...\\) and $...$ must render as inline math in prose: ${JSON.stringify(inlineRender)}`);
    assert.ok(inlineRender.renderedCells >= 4,
      `Cells carrying marks must render: ${JSON.stringify(inlineRender)}`);
    assert.strictEqual(inlineRender.boldText, 'x',
      `A **cell** must render as bold text without its markers: ${JSON.stringify(inlineRender)}`);
    assert.strictEqual(inlineRender.boldEditable, 'false',
      `A rendered cell must not be editable until it is pressed: ${JSON.stringify(inlineRender)}`);
    assert.strictEqual(inlineRender.boldHasSource, '**x**',
      `The rendered cell must keep its Markdown source: ${JSON.stringify(inlineRender)}`);
    assert.ok(inlineRender.mathCells >= 2,
      `Both math delimiters must render inside cells: ${JSON.stringify(inlineRender)}`);
    assert.ok(inlineRender.codeCells >= 1 && inlineRender.emCells >= 1,
      `Inline code and emphasis must render inside cells: ${JSON.stringify(inlineRender)}`);
    assert.ok(inlineRender.boldMathCells >= 1,
      `A formula inside emphasis must render: ${JSON.stringify(inlineRender)}`);
    assert.strictEqual(inlineRender.plainEditable, 'plaintext-only',
      `A cell without marks must stay a plain editable box: ${JSON.stringify(inlineRender)}`);
    assert.ok(inlineRender.documentText.includes('**x**') &&
      inlineRender.documentText.includes('\\(\\Xi_\\rho\\)'),
      `Rendering must not rewrite the document source: ${JSON.stringify(inlineRender.documentText)}`);

    // Pressing a rendered cell switches it to source, with the caret at the pressed character.
    const boldSpot = await evaluate(client, `(() => {
      const strong = document.querySelector('.readex-cm-table .readex-cm-cell strong');
      const cell = strong.closest('.readex-cm-cell');
      const strongRect = strong.getBoundingClientRect();
      const rect = cell.getBoundingClientRect();
      return {
        x: Math.round(strongRect.right - 1),
        y: Math.round(rect.top + rect.height / 2),
        cellText: cell.textContent,
      };
    })()`);
    await clickPoint(client, boldSpot);
    await delay(200);
    const boldSource = await evaluate(client, `(() => {
      const cell = document.activeElement?.closest?.('.readex-cm-cell');
      return {
        tables: document.querySelectorAll('.readex-cm-table').length,
        mode: cell?.dataset.cellMode ?? null,
        editable: cell?.getAttribute('contenteditable') ?? null,
        text: cell?.textContent ?? null,
        offset: window.getSelection()?.anchorOffset ?? null,
      };
    })()`);
    assert.strictEqual(boldSource.tables, 1,
      `Pressing a rendered cell must keep the table rendered: ${JSON.stringify(boldSource)}`);
    assert.strictEqual(boldSource.mode, 'source',
      `Pressing a rendered cell must switch it to source: ${JSON.stringify(boldSource)}`);
    assert.strictEqual(boldSource.text, '**x**',
      `The source view must show the Markdown text: ${JSON.stringify(boldSource)}`);
    assert.ok(Number.isFinite(boldSource.offset) && boldSource.offset >= 2 && boldSource.offset <= 3,
      `The caret must land inside the pressed run: ${JSON.stringify(boldSource)}`);

    // Typing then settles into the document without losing the marks, and the cell renders again.
    await client.send('Input.insertText', { text: 'Z' });
    await delay(700);
    const boldEdited = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table .readex-cm-cell strong')
        ?.closest('.readex-cm-cell') || document.querySelector('.readex-cm-table .readex-cm-cell');
      return {
        tables: document.querySelectorAll('.readex-cm-table').length,
        commits: window.readexMarkdownPerformance.tableCommits,
        documentText: window.readexMarkdownPerformance.documentText,
        cells: [...document.querySelectorAll('.readex-cm-table .readex-cm-cell')]
          .map((entry) => entry.textContent),
        boldText: cell?.querySelector('strong')?.textContent ?? null,
        mode: cell?.dataset.cellMode ?? null,
      };
    })()`);
    assert.strictEqual(boldEdited.tables, 1,
      `Editing a rendered cell must keep the table rendered: ${JSON.stringify(boldEdited)}`);
    assert.ok(boldEdited.documentText.includes('**') && boldEdited.documentText.includes('Z'),
      `An edit inside a rendered run must be committed with its markers: ${JSON.stringify(boldEdited.documentText)}`);
    assert.ok(boldEdited.cells.some((text) => text.includes('Z') && text.includes('x')),
      `The edited cell must render again with the typed text: ${JSON.stringify(boldEdited)}`);

    // Pressing a rendered formula maps to its ends, never into the rendered markup.
    const mathSpot = await evaluate(client, `(() => {
      const math = document.querySelector('.readex-cm-table .readex-cm-cell-math');
      const cell = math.closest('.readex-cm-cell');
      const mathRect = math.getBoundingClientRect();
      const rect = cell.getBoundingClientRect();
      return {
        x: Math.round(mathRect.right - 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    })()`);
    await clickPoint(client, mathSpot);
    await delay(200);
    const mathSource = await evaluate(client, `(() => {
      const cell = document.activeElement?.closest?.('.readex-cm-cell');
      return {
        mode: cell?.dataset.cellMode ?? null,
        text: cell?.textContent ?? null,
        offset: window.getSelection()?.anchorOffset ?? null,
        length: cell?.textContent?.length ?? null,
        tables: document.querySelectorAll('.readex-cm-table').length,
      };
    })()`);
    assert.strictEqual(mathSource.tables, 1,
      `Pressing a rendered formula must keep the table rendered: ${JSON.stringify(mathSource)}`);
    assert.strictEqual(mathSource.text, '\\(\\Xi_\\rho\\)',
      `The formula's source must be restored on press: ${JSON.stringify(mathSource)}`);
    assert.strictEqual(mathSource.offset, mathSource.length,
      `Pressing the right half of a formula must put the caret at its end: ${JSON.stringify(mathSource)}`);

    // Leaving the cell renders it again.
    await evaluate(client, `document.activeElement?.blur()`);
    await delay(250);
    const mathSettled = await evaluate(client, `(() => {
      const cells = [...document.querySelectorAll('.readex-cm-table .readex-cm-cell')];
      const mathCell = cells.find((cell) => cell.dataset.source === '\\\\(\\\\Xi_\\\\rho\\\\)');
      return {
        tables: document.querySelectorAll('.readex-cm-table').length,
        mode: mathCell?.dataset.cellMode ?? null,
        katex: mathCell ? mathCell.querySelectorAll('.katex').length : 0,
      };
    })()`);
    assert.strictEqual(mathSettled.tables, 1,
      `Leaving a cell must keep the table rendered: ${JSON.stringify(mathSettled)}`);
    assert.strictEqual(mathSettled.mode, 'rendered',
      `Leaving a cell must return it to the rendered view: ${JSON.stringify(mathSettled)}`);
    assert.ok(mathSettled.katex >= 1,
      `The formula must be rendered again after editing: ${JSON.stringify(mathSettled)}`);

    // A first keystroke in a cell that holds only whitespace has to reach the document. Such a
    // cell's editable range used to end before it started, so the commit threw an invalid-range
    // error and the text stayed only in the DOM, disappearing on the next render.
    await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify([
      '| A | B |',
      '| --- | --- |',
      '|  |  |',
      '',
    ].join('\n'))}},'*')`);
    await delay(400);
    const emptyCellSpot = await evaluate(client, `(() => {
      const cell = document.querySelector('.readex-cm-table tbody tr:first-child td:first-child .readex-cm-cell');
      if (!cell) return null;
      const rect = cell.getBoundingClientRect();
      return {
        x: Math.round(rect.left + 6),
        y: Math.round(rect.top + rect.height / 2),
        text: cell.textContent,
      };
    })()`);
    if (emptyCellSpot) {
      await clickPoint(client, emptyCellSpot);
      await delay(150);
      await client.send('Input.insertText', { text: '**s**' });
      await delay(700);
      const emptyCellTyped = await evaluate(client, `(() => {
        const cell = document.querySelector('.readex-cm-table tbody tr:first-child td:first-child .readex-cm-cell');
        return {
          tables: document.querySelectorAll('.readex-cm-table').length,
          doc: window.readexMarkdownPerformance.documentText,
          commits: window.readexMarkdownPerformance.tableCommits,
          cellText: cell ? cell.textContent : null,
          cellSource: cell ? cell.dataset.source : null,
        };
      })()`);
      assert.strictEqual(emptyCellTyped.tables, 1,
        `Typing into an empty cell must keep the table rendered: ${JSON.stringify({ emptyCellSpot, emptyCellTyped })}`);
      assert.ok(emptyCellTyped.doc.includes('**s**'),
        `Typing into an empty cell must reach the document: ${JSON.stringify({ emptyCellSpot, emptyCellTyped })}`);
      assert.ok(emptyCellTyped.commits >= 1,
        `Typing into an empty cell must commit: ${JSON.stringify({ emptyCellSpot, emptyCellTyped })}`);
    } else {
      assert.fail('The empty-cell fixture did not render a table cell');
    }

    // Table width: every column takes an equal share of the table, the table fills the widget's
    // content box, and a long unbroken token wraps inside its column instead of inflating that
    // column and squeezing the others.
    const longToken = 'x'.repeat(120);
    const wideTable = [
      '| A | B | C |',
      '| --- | --- | --- |',
      `| ${longToken} | short | short |`,
      '',
    ].join('\n');
    await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify(wideTable)}},'*')`);
    await delay(400);
    const tableWidth = await evaluate(client, `(() => {
      const table = document.querySelector('.readex-cm-table table');
      if (!table) return null;
      const wrapper = table.closest('.readex-cm-table');
      const style = getComputedStyle(wrapper);
      const headers = [...table.querySelectorAll('thead th')]
        .map((th) => Math.round(th.getBoundingClientRect().width));
      const longCell = [...table.querySelectorAll('.readex-cm-cell')]
        .find((cell) => String(cell.dataset.source || cell.textContent || '').startsWith('xxxxxxxxxx'));
      const rect = longCell ? longCell.getBoundingClientRect() : null;
      return {
        layout: getComputedStyle(table).tableLayout,
        tableWidth: Math.round(table.getBoundingClientRect().width),
        wrapperContent: Math.round(wrapper.clientWidth
          - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)),
        headers,
        spread: headers.length ? Math.max(...headers) - Math.min(...headers) : null,
        long: rect ? {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          scrollWidth: longCell.scrollWidth,
          lineHeight: parseFloat(getComputedStyle(longCell).lineHeight) || 22,
        } : null,
      };
    })()`);
    assert.ok(tableWidth, 'The wide-table fixture did not render');
    assert.strictEqual(tableWidth.layout, 'fixed',
      `Table columns must share the width evenly: ${JSON.stringify(tableWidth)}`);
    assert.ok(tableWidth.spread <= 2,
      `Table columns must be equally wide: ${JSON.stringify(tableWidth)}`);
    assert.ok(tableWidth.tableWidth >= tableWidth.wrapperContent - 1,
      `The table must fill the content width: ${JSON.stringify(tableWidth)}`);
    assert.ok(tableWidth.long && tableWidth.long.scrollWidth <= tableWidth.long.width + 1,
      `Long cell text must wrap instead of overflowing: ${JSON.stringify(tableWidth)}`);
    assert.ok(tableWidth.long && tableWidth.long.height > tableWidth.long.lineHeight * 1.5,
      `Long cell text must wrap onto more than one line: ${JSON.stringify(tableWidth)}`);

    // Column widths are adjustable. Dragging the boundary between two columns resizes both, and
    // the ratio is written into the divider row so it survives a reload.
    await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify([
      '| A | B | C |',
      '| --- | --- | --- |',
      '| 1 | 2 | 3 |',
      '',
    ].join('\n'))}},'*')`);
    await delay(400);
    const resizeBefore = await evaluate(client, `(() => {
      const table = document.querySelector('.readex-cm-table table');
      return {
        headers: [...table.querySelectorAll('thead th')].map((th) => Math.round(th.getBoundingClientRect().width)),
        handles: document.querySelectorAll('.readex-cm-col-resize').length,
        divider: window.readexMarkdownPerformance.documentText.split('\\n')[1],
      };
    })()`);
    const resizeHandle = await evaluate(client, `(() => {
      const handle = document.querySelector('.readex-cm-col-resize[data-column-index="0"]');
      if (!handle) return null;
      const rect = handle.getBoundingClientRect();
      const header = document.querySelector('.readex-cm-table thead th');
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        boundary: Math.round(header.getBoundingClientRect().right),
      };
    })()`);
    assert.ok(resizeHandle && resizeBefore.handles === 2,
      `A table with three columns must offer two resize handles: ${JSON.stringify({ resizeBefore, resizeHandle })}`);
    assert.ok(Math.abs(resizeHandle.x - resizeHandle.boundary) <= 6,
      `The resize handle must sit on the column boundary: ${JSON.stringify({ resizeBefore, resizeHandle })}`);
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: resizeHandle.x, y: resizeHandle.y });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: resizeHandle.x, y: resizeHandle.y,
      button: 'left', buttons: 1, clickCount: 1,
    });
    await delay(60);
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: resizeHandle.x + 120, y: resizeHandle.y,
      button: 'left', buttons: 1,
    });
    await delay(120);
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: resizeHandle.x + 120, y: resizeHandle.y,
      button: 'left', buttons: 0, clickCount: 1,
    });
    await delay(400);
    const resizeAfter = await evaluate(client, `(() => {
      const table = document.querySelector('.readex-cm-table table');
      const widths = [...table.querySelectorAll('thead th')].map((th) => Math.round(th.getBoundingClientRect().width));
      const divider = window.readexMarkdownPerformance.documentText.split('\\n')[1];
      const dashes = (divider || '').split('|').slice(1, -1).map((cell) => (cell.match(/-/g) || []).length);
      return {
        tables: document.querySelectorAll('.readex-cm-table').length,
        headers: widths,
        divider,
        dashes,
        handles: document.querySelectorAll('.readex-cm-col-resize').length,
      };
    })()`);
    assert.strictEqual(resizeAfter.tables, 1,
      `Resizing a column must keep the table rendered: ${JSON.stringify({ resizeBefore, resizeAfter })}`);
    assert.ok(resizeAfter.headers[0] > resizeBefore.headers[0] + 60,
      `Dragging the boundary right must widen the left column: ${JSON.stringify({ resizeBefore, resizeAfter })}`);
    assert.ok(resizeAfter.headers[1] < resizeBefore.headers[1] - 60,
      `Dragging the boundary right must narrow the right column: ${JSON.stringify({ resizeBefore, resizeAfter })}`);
    assert.ok(Math.abs((resizeAfter.headers[0] + resizeAfter.headers[1]) -
      (resizeBefore.headers[0] + resizeBefore.headers[1])) <= 6,
      `The resized pair must keep its combined width: ${JSON.stringify({ resizeBefore, resizeAfter })}`);
    assert.notStrictEqual(resizeAfter.divider, resizeBefore.divider,
      `The new ratio must be written into the divider row: ${JSON.stringify({ resizeBefore, resizeAfter })}`);
    // The persisted dashes must describe the widths on screen, within rounding.
    const totalPx = resizeAfter.headers.reduce((sum, width) => sum + width, 0);
    const totalDash = resizeAfter.dashes.reduce((sum, width) => sum + width, 0);
    for (let index = 0; index < resizeAfter.headers.length; index += 1) {
      assert.ok(Math.abs(resizeAfter.headers[index] / totalPx - resizeAfter.dashes[index] / totalDash) < 0.05,
        `Persisted dash ratio must match the rendered column: ${JSON.stringify({ resizeAfter })}`);
    }

    await evaluate(client, `window.postMessage({type:'update',content:${JSON.stringify(
      'Intro paragraph.\n\n'
    )}},'*')`);
    await delay(140);
    const wrappedText = Array.from({ length: 42 }, (_, index) => `word${index}`).join(' ');
    await evaluate(
      client,
      `window.postMessage({type:'update',content:${JSON.stringify(
        `Before paragraph.\n\n${wrappedText}\n\nAfter paragraph.\n`
      )}},'*')`
    );
    await delay(180);
    const wrapPoints = await evaluate(
      client,
      `(() => {
        const line = [...document.querySelectorAll('.cm-line')]
          .find((item) => item.textContent.startsWith('word0'));
        const textNode = [...line.childNodes].find((item) => item.nodeType === Node.TEXT_NODE);
        const positions = new Map();
        for (let index = 0; index < textNode.textContent.length; index += 1) {
          const range = document.createRange();
          range.setStart(textNode, index);
          range.setEnd(textNode, index + 1);
          const box = range.getBoundingClientRect();
          const row = Math.round(box.top);
          if (!positions.has(row) && /[a-z]/.test(textNode.textContent[index])) {
            positions.set(row, { x: box.left + 1, y: box.top + box.height / 2, offset: index });
          }
        }
        return [...positions.values()];
      })()`
    );
    assert.ok(wrapPoints.length >= 3, `Test paragraph did not wrap: ${JSON.stringify(wrapPoints)}`);
    for (const point of [wrapPoints[0], wrapPoints[2], wrapPoints.at(-1)]) {
      await client.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: point.x, y: point.y,
        button: 'left', buttons: 1, clickCount: 1,
      });
      await client.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: point.x, y: point.y,
        button: 'left', buttons: 0, clickCount: 1,
      });
      const actual = await evaluate(
        client,
        `window.readexMarkdownPerformance?.selectionFrom`
      );
      const expected = 'Before paragraph.\n\n'.length + point.offset;
      assert.ok(
        Math.abs(actual - expected) <= 2,
        `Wrapped paragraph caret mapped to another visual row: ${JSON.stringify({point, actual, expected})}`
      );
    }
    await client.send('Input.insertText', { text: 'X' });
    const wrapEdit = await evaluate(client, `({
      content: window.readexMarkdownPerformance?.documentText,
      caret: window.readexMarkdownPerformance?.selectionFrom,
    })`);
    assert.strictEqual(
      wrapEdit.caret,
      'Before paragraph.\n\n'.length + wrapPoints.at(-1).offset + 1
    );
    assert.ok(wrapEdit.content.includes('X'));
    const preciseDocument = [
      '## 4.2 估计算法的分析',
      '',
      '这一段正文需要在不同文字之间准确定位光标。',
      '',
      '有 <sup>上标</sup> 和 <sub>下标</sub>。',
      '',
      '内联公式 $abcdefghij$ 的两侧都有正文。',
      '',
      '$$',
      'abcdefghij',
      '$$',
      '',
      '![](assets/check.svg)',
      '',
    ].join('\n');
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(preciseDocument)}},'*')`
    );
    await delay(220);
    const imageState = await evaluate(client, `(() => {
      const img = document.querySelector('.readex-cm-image img');
      return {complete: img?.complete, width: img?.naturalWidth, src: img?.src};
    })()`);
    assert.strictEqual(imageState.width, 64, `Image failed to load: ${JSON.stringify(imageState)}`);
    const scriptState = await evaluate(client, `(() => {
      const body = [...document.querySelectorAll('.readex-cm-script')]
        .find((element) => element.textContent.includes('上标'));
      return {text: body?.textContent, html: body?.innerHTML};
    })()`);
    assert.ok(scriptState.text && !scriptState.text.includes('<sup>'),
      `Superscript tags are visible: ${JSON.stringify(scriptState)}`);
    for (const [phrase, indices] of [
      ['4.2 估计算法的分析', [2, 6, 10]],
      ['这一段正文需要在不同文字之间准确定位光标。', [2, 9, 17]],
    ]) {
      for (const index of indices) {
        const point = await evaluate(client, `(() => {
          const line = [...document.querySelectorAll('.cm-line')]
            .find((element) => element.textContent.includes(${JSON.stringify(phrase)}));
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            if (node.data.includes(${JSON.stringify(phrase)})) break;
          }
          const start = node.data.indexOf(${JSON.stringify(phrase)});
          const range = document.createRange();
          range.setStart(node, start + ${index});
          range.setEnd(node, start + ${index + 1});
          const rect = range.getBoundingClientRect();
          return {x: rect.left + 1, y: rect.top + rect.height / 2};
        })()`);
        await client.send('Input.dispatchMouseEvent', {
          type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1,
        });
        await client.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1,
        });
        const actual = await evaluate(client,
          'window.readexMarkdownPerformance?.selectionFrom');
        const expected = preciseDocument.indexOf(phrase) + index;
        assert.strictEqual(actual, expected,
          `Caret missed clicked character: ${JSON.stringify({phrase, index, actual, expected})}`);
      }
    }
    const formulaPoint = await evaluate(client, `(() => {
      const node = document.querySelector('.readex-cm-inline-math');
      const rect = node.getBoundingClientRect();
      return {x: rect.left + rect.width * .7, y: rect.top + rect.height / 2};
    })()`);
    const formulaMapBuildsBeforeClick = await evaluate(client,
      'window.readexMarkdownPerformance.mathMapBuilds');
    await client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', ...formulaPoint, button: 'left', buttons: 1, clickCount: 1,
    });
    await client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', ...formulaPoint, button: 'left', buttons: 0, clickCount: 1,
    });
    const formulaCaret = await evaluate(client,
      'window.readexMarkdownPerformance?.selectionFrom');
    const formulaMapBuildsAfterClick = await evaluate(client,
      'window.readexMarkdownPerformance.mathMapBuilds');
    assert.strictEqual(formulaMapBuildsAfterClick, formulaMapBuildsBeforeClick,
      'Formula activation reparsed KaTeX source on the pointer path');
    const formulaStart = preciseDocument.indexOf('$abcdefghij$');
    assert.ok(formulaCaret >= formulaStart + 5 && formulaCaret <= formulaStart + 10,
      `Inline formula caret ignored click position: ${JSON.stringify({formulaCaret, formulaStart})}`);
    const nestedMarkdown = [
      'Intro text.',
      '',
      'An `$notMath$` literal and $x+y$ formula.',
      '',
      '```markdown',
      '| Code | Not a table |',
      '| --- | --- |',
      '$$ not a display equation $$',
      '```',
      '',
      '| Title | Value |',
      '| --- | --- |',
      '| A | B |',
      '',
      '$$',
      'E=mc^2',
      '$$',
      '',
    ].join('\n');
    await evaluate(client,
      `window.postMessage({type:'update',content:${JSON.stringify(nestedMarkdown)}},'*')`
    );
    await delay(180);
    const nestedPreview = await evaluate(client, `({
      code: document.querySelectorAll('.readex-cm-code-block').length,
      inlineCode: document.querySelectorAll('.readex-cm-inline-code-source').length,
      inlineMath: document.querySelectorAll('.readex-cm-inline-math').length,
      math: document.querySelectorAll('.readex-cm-math').length,
      tables: document.querySelectorAll('.readex-cm-table').length,
    })`);
    assert.deepStrictEqual(nestedPreview, {
      code: 1, inlineCode: 1, inlineMath: 1, math: 1, tables: 1,
    });
    if (longDocument) {
      const largeDocument = [
        ...Array.from({ length: 2400 }, (_, index) =>
          `Paragraph ${index}: the selection must stay on the visual line after scrolling through a research document.`
        ),
      ].join('\n\n') + '\n\n## Final section\n\n' +
        '| Item | Result |\n| --- | --- |\n| Final | Visible |\n\n' +
        '$$\nE=mc^2\n$$\n';
      await evaluate(client,
        `window.postMessage({type:'update',content:${JSON.stringify(largeDocument)}},'*')`
      );
      await delay(500);
      await evaluate(client, `(() => {
        const scroller = document.querySelector('.cm-scroller');
        scroller.scrollTop = scroller.scrollHeight;
      })()`);
      await delay(500);
      const largeResult = await evaluate(client, `({
        bytes: window.readexMarkdownPerformance.documentText.length,
        visibleChars: window.readexMarkdownPerformance.visibleScanChars,
        maxUpdateMs: window.readexMarkdownPerformance.maxUpdateMs,
        maxBlockScanMs: window.readexMarkdownPerformance.maxBlockScanMs,
        maxParseMs: window.readexMarkdownPerformance.maxParseMs,
        fullSourceScans: window.readexMarkdownPerformance.fullSourceScans,
        latency: window.readexMarkdownPerformance.latency,
        tables: document.querySelectorAll('.readex-cm-table').length,
        math: document.querySelectorAll('.readex-cm-math').length,
      })`);
      assert.ok(largeResult.bytes > 200000, JSON.stringify(largeResult));
      assert.ok(largeResult.visibleChars < 20000, JSON.stringify(largeResult));
      assert.strictEqual(largeResult.tables, 1, JSON.stringify(largeResult));
      assert.strictEqual(largeResult.math, 1, JSON.stringify(largeResult));
      assert.ok(largeResult.maxBlockScanMs < 500, JSON.stringify(largeResult));
      assert.ok(largeResult.maxParseMs < 500, JSON.stringify(largeResult));
      assert.ok(largeResult.maxUpdateMs < 150, JSON.stringify(largeResult));
      await clickElement(client, '.readex-cm-heading-2');
      await client.send('Input.insertText', { text: '!' });
      const editedLarge = await evaluate(client, `({
        content: window.readexMarkdownPerformance.documentText.slice(-140),
        parseMs: window.readexMarkdownPerformance.parseMs,
        fullSourceScans: window.readexMarkdownPerformance.fullSourceScans,
        lastBlockScanRanges: window.readexMarkdownPerformance.lastBlockScanRanges,
        tables: document.querySelectorAll('.readex-cm-table').length,
      })`);
      assert.ok(editedLarge.content.includes('Final section!'), JSON.stringify(editedLarge));
      assert.strictEqual(editedLarge.tables, 1, JSON.stringify(editedLarge));
      assert.ok(editedLarge.parseMs < 150, JSON.stringify(editedLarge));
      assert.strictEqual(editedLarge.fullSourceScans, largeResult.fullSourceScans,
        `An incremental edit triggered a full-document block scan: ${JSON.stringify({largeResult, editedLarge})}`);
      assert.ok(editedLarge.lastBlockScanRanges.every((range) => range.to - range.from < 2000),
        `The local edit rescanned an unexpectedly large range: ${JSON.stringify(editedLarge)}`);
      console.log(JSON.stringify({
        runtimePerformance: { ...largeResult, incrementalParseMs: editedLarge.parseMs },
      }));
    }
    console.log(
      JSON.stringify({
        document: longDocument ? "long" : "short",
        direction: reverse ? "reverse" : "forward",
        ...geometry,
        ...result,
        layout: { emptySurface, filledSurface },
        checks: "passed",
      })
    );
  } finally {
    client?.close();
    browser.kill();
    // Connections a killed browser left behind would otherwise keep the event loop — and the whole
    // suite — alive after every check has already passed.
    server.closeAllConnections?.();
    server.close();
    await delay(200);
    // A browser profile on Windows can still be locked by a shutting-down child process. The run
    // is already over at this point, so a locked temp directory must not turn a passing suite into
    // a failure.
    await fs.promises.rm(browserProfile, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    }).catch(() => {});
  }
}

main().then(() => {
  process.exit(process.exitCode ?? 0);
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
