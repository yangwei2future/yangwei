import { createElement } from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import { describe, expect, it } from "vitest";
import { parseToc } from "../components/TableOfContents";

function render(content: string) {
  return renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [remarkMath], rehypePlugins: [rehypeRaw, rehypeKatex], children: content,
  }));
}

describe("technical article reading", () => {
  it("keeps inline math in its sentence and display math as a separate formula", () => {
    const html = render("其中 $W_Q$ 是权重。\n\n$$\nY=XW_0+\\frac{\\alpha}{r}XAB\n$$");
    expect(html).toContain('<p>其中 <span class="katex">');
    expect(html).toContain('</span> 是权重。</p>');
    expect(html).toContain('class="katex-display"');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('katex-error');
  });

  it("renders the published article without formula errors or formula images", () => {
    const source = readFileSync("posts/lora-low-rank-adaptation.md", "utf8").replace(/^---[\s\S]*?---/, "");
    const html = render(source);
    expect(html).not.toContain("katex-error");
    expect(html).not.toContain("math-054.svg");
    expect(html.match(/class="katex-display"/g)?.length).toBeGreaterThan(5);
    expect(html).toContain("<details>");
  });

  it("renders math inside expandable implementation details", () => {
    expect(render('<details>\n<summary>代码</summary>\n\n参数 $r$ 控制维度。\n\n</details>')).toContain('class="katex"');
  });

  it("does not put fenced Python comments into the article directory", () => {
    const markdown = '## 原理\n\n```python\n# 冻结参数\n```\n\n~~~python\n# 添加分支\n~~~\n\n## 实现';
    expect(parseToc(markdown).map(item => item.text)).toEqual(["原理", "实现"]);
  });
});
