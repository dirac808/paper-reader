export type MarkdownMathNormalizationResult = {
  markdown: string;
  changedBlocks: number;
};

function getFenceMarker(line: string): string | undefined {
  const match = line.match(/^\s*(`{3,}|~{3,})/);
  return match?.[1];
}

function closesFence(line: string, fenceMarker: string): boolean {
  const fenceChar = fenceMarker[0];
  const minLength = fenceMarker.length;
  const match = line.match(new RegExp(`^\\s*\\${fenceChar}{${minLength},}`));
  return !!match;
}

function splitLineEnding(markdown: string): { text: string; eol: string } {
  return {
    text: markdown.replace(/\r\n/g, '\n'),
    eol: markdown.includes('\r\n') ? '\r\n' : '\n',
  };
}

function appendMathBlock(
  output: string[],
  indent: string,
  bodyLines: string[]
): void {
  output.push(`${indent}$$`);
  const trimmed = bodyLines.join('\n').trim();
  if (trimmed) {
    output.push(...trimmed.split('\n'));
  }
  output.push(`${indent}$$`);
}

export function normalizeMarkdownMathDelimiters(
  markdown: string
): MarkdownMathNormalizationResult {
  const { text, eol } = splitLineEnding(markdown);
  const lines = text.split('\n');
  const output: string[] = [];
  let changedBlocks = 0;
  let activeFence: string | undefined;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = getFenceMarker(line);
    if (activeFence) {
      output.push(line);
      if (closesFence(line, activeFence)) {
        activeFence = undefined;
      }
      continue;
    }
    if (fence) {
      activeFence = fence;
      output.push(line);
      continue;
    }

    const startMatch = line.match(/^([ \t]*)\\\[\s*(.*)$/);
    if (!startMatch) {
      output.push(line);
      continue;
    }

    const indent = startMatch[1];
    const firstBody = startMatch[2];
    const inlineClose = firstBody.match(/^(.*?)\s*\\\]\s*$/);
    if (inlineClose) {
      appendMathBlock(output, indent, [inlineClose[1]]);
      changedBlocks++;
      continue;
    }

    const bodyLines = [firstBody];
    let closeIndex = -1;
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      const closeMatch = lines[cursor].match(/^(.*?)\s*\\\]\s*$/);
      if (closeMatch) {
        bodyLines.push(closeMatch[1]);
        closeIndex = cursor;
        break;
      }
      bodyLines.push(lines[cursor]);
    }

    if (closeIndex < 0) {
      output.push(line);
      continue;
    }

    appendMathBlock(output, indent, bodyLines);
    changedBlocks++;
    index = closeIndex;
  }

  return {
    markdown: output.join(eol),
    changedBlocks,
  };
}

/**
 * 修复 MinerU 输出里错位的 `**` 强调标记。
 *
 * 背景：MinerU 按 PDF 的字体变化插入 `**`，经常出现
 *   `... unknown n-qubit quantum** states`（断在词中间）
 *   `**整段加粗** ... **然后又是整段**`（成对位置错乱）
 * 这类标记在渲染时会让整段变成粗体、或者标记裸露出来。
 *
 * 规则（保守，宁可不加粗也不破坏版面）：
 *   1. 逐行配对第 1/2、3/4… 个 `**`；
 *   2. 配对跨度超过 MAX_EMPHASIS_SPAN 个字符的，视为块级噪声，去掉这对标记；
 *   3. 落单的 `**` 直接去掉；
 *   4. 围栏代码块内不处理。
 */
const MAX_EMPHASIS_SPAN = 40;

export function repairEmphasisMarkers(markdown: string): {
  markdown: string;
  changedLines: number;
} {
  const { text, eol } = splitLineEnding(markdown);
  const lines = text.split('\n');
  let changedLines = 0;
  let fence: string | undefined;

  const repaired = lines.map((line) => {
    const marker = getFenceMarker(line);
    if (fence) {
      if (marker && closesFence(line, fence)) {
        fence = undefined;
      }
      return line;
    }
    if (marker) {
      fence = marker;
      return line;
    }
    if (!line.includes('**')) {
      return line;
    }

    const positions: number[] = [];
    for (let i = 0; i < line.length - 1; i += 1) {
      if (line[i] === '*' && line[i + 1] === '*') {
        positions.push(i);
        i += 1;
      }
    }
    if (!positions.length) {
      return line;
    }

    const drop = new Set<number>();
    // 一行里出现 6 个以上标记，基本是整块字体噪声，全部去掉
    if (positions.length >= 6) {
      for (const index of positions) {
        drop.add(index);
      }
    }
    for (let i = 0; i + 1 < positions.length; i += 2) {
      const start = positions[i];
      const end = positions[i + 1];
      // 跨度太大说明这是"整块加粗"的字体噪声，去掉
      if (end - start - 2 > MAX_EMPHASIS_SPAN) {
        drop.add(start);
        drop.add(end);
      }
    }
    // 落单的标记直接去掉
    if (positions.length % 2 === 1) {
      drop.add(positions[positions.length - 1]);
    }
    if (!drop.size) {
      return line;
    }

    let output = '';
    let cursor = 0;
    for (const index of positions) {
      output += line.slice(cursor, index);
      if (!drop.has(index)) {
        output += '**';
      }
      cursor = index + 2;
    }
    output += line.slice(cursor);
    changedLines += 1;
    return output;
  });

  return {
    markdown: repaired.join('\n').replace(/\n/g, eol),
    changedLines,
  };
}
