import { describe, expect, it } from "vitest";
import { PAGE_TEMPLATES } from "../src/renderer/page-templates";
import { validDocument } from "../src/shared/validation";
import { versionDocument } from "../src/shared/rich-document";

describe("PAGE_TEMPLATES", () => {
  it("provides at least 6 templates that all pass Folio rich document validation", () => {
    expect(PAGE_TEMPLATES.length).toBeGreaterThanOrEqual(6);
    for (const template of PAGE_TEMPLATES) {
      expect(template.title.trim().length).toBeGreaterThan(0);
      expect(template.icon.trim().length).toBeGreaterThan(0);
      expect(template.description.trim().length).toBeGreaterThan(0);
      expect(validDocument(versionDocument(template.doc))).toBe(true);
    }
  });
});
