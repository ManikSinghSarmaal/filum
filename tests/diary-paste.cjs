// Run with: node --test tests/diary-paste.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const context = { window: {} };
for (const file of ["rich-editor.js", "circumspection-leaves.js"]) {
  vm.runInNewContext(fs.readFileSync(require.resolve("../" + file), "utf8"), context);
}
const { FilumLeaves: leaves, FilumRichText: rich } = context.window;
const { prepareDiaryPaste: prepare, paginate } = leaves;
const options = { parseBlocks: rich.parseBlocks };
const render = (s) => rich.markdownToHtml(s, { headings: true });

test("source line endings, consecutive blanks, soft breaks and headings", () => {
  const s = prepare("\r\n# Title\r\nOne\rTwo\n  \n\n\n## Next\n\n\n**bold** and *italic*\n");
  assert.equal(s, "# Title\n\nOne\nTwo\n\n## Next\n\n**bold** and *italic*");
  assert.equal(prepare(s), s);
  assert.match(render(s), /<h1 .*?>Title<\/h1><p>One<br>Two<\/p><h2 .*?>Next<\/h2><p><strong>bold<\/strong> and <em>italic<\/em><\/p>/);
  assert.equal(rich.markdownToHtml("# Title"), "<p># Title</p>");
  assert.equal(rich.markdownToHtml("A\n\n\n\nB"), "<p>A</p><p><br></p><p>B</p>");
});

test("preserve indentation and fence contents, escape HTML", () => {
  const code = "```\n# comment\n\n\n  value\n```";
  const source = "- a\n   - b\n\n" + code;
  assert.equal(prepare(source), source);
  assert.doesNotMatch(render(source), /<h1/);
  assert.doesNotMatch(render("### <img src=x>"), /<img/);
});

test("move a heading pair with the following prose, respect manual breaks", () => {
  const text = "a\nb\nc\nd\n\n## Part\n\n### Mouth\n\nFirst sentence.";
  const geometry = { lines: 8, charsPerLine: 40 };
  const pages = paginate(text, [], geometry, options);
  assert.equal(pages.length, 2);
  assert.equal(pages[1].text, "## Part\n\n### Mouth\n\nFirst sentence.");
  const manual = paginate(text, [text.indexOf("First")], { ...geometry, lines: 20 }, options);
  assert.equal(manual[1].text, "First sentence.");
});

test("long import retains every non-whitespace character and exact source offsets", () => {
  const text = prepare(Array.from({ length: 90 }, (_, i) =>
    "## Section " + i + "\n\n" + "Test **another example** with *marks*. ".repeat(11)
  ).join("\n\n\n"));
  for (const geometry of Object.values(leaves.LEAF_GEOMETRY)) {
    const pages = paginate(text, [], geometry, options);
    let previous = 0;
    assert.ok(pages.length > 10);
    for (const page of pages) {
      assert.ok(page.start >= previous);
      assert.equal(text.slice(previous, page.start).trim(), "");
      assert.ok(page.text.trim());
      assert.equal(page.text, text.slice(page.start, page.end));
      assert.doesNotMatch(page.text, /## Section \d+$/);
      assert.doesNotMatch(render(page.text), /\*/);
      previous = page.end;
    }
    assert.equal(previous, text.length);
  }
});

test("a short conclusion stays with its closing note", () => {
  const end = "## Conclusion\n\nThis is the point.\n\n*Brief note.*";
  const text = "a\nb\nc\nd\ne\nf\n\n" + end;
  const pages = paginate(text, [], { lines: 10, charsPerLine: 40 }, options);
  assert.equal(pages[1].text, end);
});
