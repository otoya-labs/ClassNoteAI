import { beforeEach, describe, expect, it, vi } from 'vitest';

const getAppSettings = vi.fn();
vi.mock('../../storageService', () => ({
  storageService: { getAppSettings: () => getAppSettings() },
}));

import {
  fieldsToTraditionalChinese,
  isTraditionalTarget,
  streamToTraditionalChinese,
  toTraditionalChinese,
} from '../traditionalChinese';

async function* chunks(parts: string[]): AsyncGenerator<string> {
  for (const part of parts) yield part;
}

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const part of stream) out += part;
  return out;
}

beforeEach(() => {
  getAppSettings.mockReset().mockResolvedValue({ translation: { target_language: 'zh-TW' } });
});

describe('toTraditionalChinese', () => {
  it('converts the chapter titles the local model wrote in Simplified', async () => {
    expect(await toTraditionalChinese('课程介绍')).toBe('課程介紹');
    expect(await toTraditionalChinese('随机梯度下降')).toBe('隨機梯度下降');
    expect(await toTraditionalChinese('梯度下降算法原理')).toBe('梯度下降算法原理');
  });

  it('changes characters only and keeps course terminology as written', async () => {
    // the phrase-level table would turn these into 引數 / 區域性 / 函式
    expect(await toTraditionalChinese('参数')).toBe('參數');
    expect(await toTraditionalChinese('局部极小值')).toBe('局部極小值');
    expect(await toTraditionalChinese('损失函数')).toBe('損失函數');
  });

  it('picks the right character from context', async () => {
    expect(await toTraditionalChinese('头发')).toBe('頭髮');
    expect(await toTraditionalChinese('发现')).toBe('發現');
  });

  it('leaves Traditional text, English, numbers and formulas alone', async () => {
    const text = '學習率 learning rate = 0.01；new = old - lr × gradient（期中考重點）';
    expect(await toTraditionalChinese(text)).toBe(text);
  });

  it('does not touch fenced or inline code', async () => {
    const input = '请运行 `打印("发")`：\n```python\n# 这是注释\nprint("头发")\n```\n然后检查输出';
    const output = await toTraditionalChinese(input);
    expect(output).toContain('請運行 `打印("发")`');
    expect(output).toContain('```python\n# 这是注释\nprint("头发")\n```');
    expect(output).toContain('然後檢查輸出');
  });

  // Review r5: these three forms of code used to be converted.
  it('does not touch a ~~~ fenced block', async () => {
    const input = '请运行：\n~~~python\n# 这是注释\n变量 = "头发"\n~~~\n然后检查输出';
    const output = await toTraditionalChinese(input);
    expect(output).toBe('請運行：\n~~~python\n# 这是注释\n变量 = "头发"\n~~~\n然後檢查輸出');
  });

  it('does not touch a block indented by four spaces or a tab', async () => {
    const spaces = '范例如下：\n\n    变量 = "头发"\n    打印(变量)\n\n以上是范例';
    expect(await toTraditionalChinese(spaces)).toBe(
      '範例如下：\n\n    变量 = "头发"\n    打印(变量)\n\n以上是範例',
    );
    const tab = '范例：\n\n\t变量 = 1\n\n结束';
    expect(await toTraditionalChinese(tab)).toBe('範例：\n\n\t变量 = 1\n\n結束');
  });

  it('does not touch a span delimited by two backticks, even with a backtick inside', async () => {
    const input = '调用 \`\` 变量\`名 \`\` 即可，结果是 \`\`头发\`\`';
    expect(await toTraditionalChinese(input)).toBe('調用 \`\` 变量\`名 \`\` 即可，結果是 \`\`头发\`\`');
  });

  it('still converts indented prose that is not a code block', async () => {
    // a nested list item, and an indented line that continues a paragraph
    const nested = '重点：\n\n    - 损失函数\n    - 学习率';
    expect(await toTraditionalChinese(nested)).toBe('重點：\n\n    - 損失函數\n    - 學習率');
    const continued = '第一行说明\n    第二行继续说明';
    expect(await toTraditionalChinese(continued)).toBe('第一行說明\n    第二行繼續說明');
  });

  it('treats an unmatched backtick as ordinary text', async () => {
    expect(await toTraditionalChinese('这个 \` 符号后面的说明')).toBe('這個 \` 符號後面的說明');
  });

  it('keeps an unclosed fence verbatim to the end (half-streamed answer)', async () => {
    const input = '说明\n\`\`\`js\nconst 变量 = "发";';
    expect(await toTraditionalChinese(input)).toBe('說明\n\`\`\`js\nconst 变量 = "发";');
  });

  it('does nothing when the target language is Simplified Chinese or not Chinese', async () => {
    getAppSettings.mockResolvedValue({ translation: { target_language: 'zh-CN' } });
    expect(await toTraditionalChinese('课程介绍')).toBe('课程介绍');
    getAppSettings.mockResolvedValue({ translation: { target_language: 'ja' } });
    expect(await toTraditionalChinese('课程介绍')).toBe('课程介绍');
  });

  it('treats a missing setting as Traditional Chinese (the default)', async () => {
    getAppSettings.mockResolvedValue(null);
    expect(await toTraditionalChinese('课程介绍')).toBe('課程介紹');
    expect(isTraditionalTarget(undefined)).toBe(true);
    expect(isTraditionalTarget('zh-TW')).toBe(true);
    expect(isTraditionalTarget('zh-CN')).toBe(false);
    expect(isTraditionalTarget('en')).toBe(false);
  });
});

describe('fieldsToTraditionalChinese', () => {
  it('converts only the named string fields', async () => {
    const out = await fieldsToTraditionalChinese(
      [{ question: '什么是学习率？', answer: '每一步的大小', timestamp: 44 }],
      ['question', 'answer'],
    );
    expect(out).toEqual([{ question: '什麼是學習率？', answer: '每一步的大小', timestamp: 44 }]);
  });
});

describe('streamToTraditionalChinese', () => {
  it('gives the same text as converting the whole answer, however it is chunked', async () => {
    const answer = '学习率太大时，损失会来回振荡；头发和发现是两个不同的字。`代码` 不变。';
    const whole = await toTraditionalChinese(answer);
    for (const size of [1, 2, 3, 5, 100]) {
      const parts: string[] = [];
      for (let i = 0; i < answer.length; i += size) parts.push(answer.slice(i, i + size));
      expect(await collect(streamToTraditionalChinese(chunks(parts)))).toBe(whole);
    }
  });

  it('passes the stream through untouched for a non-Traditional target', async () => {
    getAppSettings.mockResolvedValue({ translation: { target_language: 'zh-CN' } });
    expect(await collect(streamToTraditionalChinese(chunks(['课程', '介绍'])))).toBe('课程介绍');
  });
});
