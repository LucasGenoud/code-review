import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DocFormat } from "@/lib/knowledge";
import { docFormat, parseDocument } from "./documents";

const FIXTURES = path.join(__dirname, "fixtures");

describe("parseDocument", () => {
  it("keeps Word headings, paragraphs and tables", async () => {
    const doc = await parseDocument("refunds.docx", fs.readFileSync(path.join(FIXTURES, "refunds.docx")));

    expect(doc.format).toBe(DocFormat.Docx);
    expect(doc.text).toMatch(/^# Refund policy/m);
    expect(doc.text).toMatch(/^## Partial refunds/m);
    expect(doc.text).toContain("second approver");
    expect(doc.text).toMatch(/\| *Gold *\| *500 *\|/);
  });

  it("reads a PDF's text layer page by page, with its title", async () => {
    const doc = await parseDocument("security.pdf", fs.readFileSync(path.join(FIXTURES, "security.pdf")));

    expect(doc.title).toBe("Security handbook");
    expect(doc.text).toMatch(/## Page 1\n\nSecurity policy[\s\S]*argon2id/);
    expect(doc.text).toMatch(/## Page 2\n\nLogging[\s\S]*card numbers/);
  });

  it("turns HTML into Markdown without scripts or navigation", async () => {
    const html = `<html><head><title>API guide</title><script>alert(1)</script></head>
      <body><nav>Home | Docs</nav><h1>Errors</h1><p>Return <code>problem+json</code>.</p><ul><li>400 on bad input</li></ul></body></html>`;
    const doc = await parseDocument("guide.html", Buffer.from(html));

    expect(doc.title).toBe("API guide");
    expect(doc.text).toContain("# Errors");
    expect(doc.text).toContain("- 400 on bad input");
    expect(doc.text).not.toContain("alert");
    expect(doc.text).not.toContain("Home | Docs");
  });

  it("writes each CSV row with its column names", async () => {
    const doc = await parseDocument("limits.csv", Buffer.from('tier,limit,note\nGold,500,"needs approval, always"\n'));

    expect(doc.text).toContain("Columns: tier, limit, note");
    expect(doc.text).toContain("Row 1: tier: Gold · limit: 500 · note: needs approval, always");
  });

  it("fences structured files and code", async () => {
    const doc = await parseDocument("openapi.yaml", Buffer.from("paths:\n  /refunds: {}\n"));

    expect(doc.format).toBe(DocFormat.Yaml);
    expect(doc.text).toBe("```yaml\npaths:\n  /refunds: {}\n```");
  });

  it("rejects unknown formats", async () => {
    expect(docFormat("photo.png")).toBeNull();
    await expect(parseDocument("photo.png", Buffer.from(""))).rejects.toThrow("Unsupported file type: .png");
  });
});
