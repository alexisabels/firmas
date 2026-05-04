import type { PageRule } from "./types";

export interface RangeParseResult {
  pages: number[];
  error: string | null;
}

export function parseCustomRange(
  expression: string,
  totalPages: number
): RangeParseResult {
  const expr = expression.trim();
  if (!expr) return { pages: [], error: "empty" };
  const pages = new Set<number>();
  const tokens = expr.split(",").map((t) => t.trim()).filter(Boolean);
  for (const tok of tokens) {
    if (/^\d+$/.test(tok)) {
      const n = parseInt(tok, 10);
      if (!Number.isFinite(n) || n < 1 || n > totalPages) {
        return { pages: [], error: "outOfRange" };
      }
      pages.add(n);
      continue;
    }
    const m = tok.match(/^(\d+)\s*-\s*(\d+)$/);
    if (!m) return { pages: [], error: "invalid" };
    const a = parseInt(m[1], 10);
    const b = parseInt(m[2], 10);
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      return { pages: [], error: "invalid" };
    }
    if (a < 1 || b < 1 || a > totalPages || b > totalPages) {
      return { pages: [], error: "outOfRange" };
    }
    if (a > b) return { pages: [], error: "invalid" };
    for (let i = a; i <= b; i++) pages.add(i);
  }
  return { pages: Array.from(pages).sort((x, y) => x - y), error: null };
}

export function pagesForRule(rule: PageRule, totalPages: number): number[] {
  if (totalPages <= 0) return [];
  switch (rule.kind) {
    case "first":
      return [1];
    case "last":
      return [totalPages];
    case "all":
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    case "odd": {
      const out: number[] = [];
      for (let i = 1; i <= totalPages; i += 2) out.push(i);
      return out;
    }
    case "even": {
      const out: number[] = [];
      for (let i = 2; i <= totalPages; i += 2) out.push(i);
      return out;
    }
    case "custom": {
      const r = parseCustomRange(rule.expression, totalPages);
      return r.error ? [] : r.pages;
    }
  }
}

export function ruleIncludesPage(
  rule: PageRule,
  page: number,
  totalPages: number
): boolean {
  return pagesForRule(rule, totalPages).includes(page);
}
