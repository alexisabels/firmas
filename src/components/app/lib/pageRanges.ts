import type { PageRule } from "./types";

export interface RangeParseResult {
  pages: number[];
  error: string | null;
  discarded?: string[];
}

export function parseCustomRange(
  expression: string,
  totalPages: number
): RangeParseResult {
  const expr = expression.trim();
  if (!expr) return { pages: [], error: "empty" };
  const pages = new Set<number>();
  const discarded: string[] = [];
  const tokens = expr.split(",").map((t) => t.trim()).filter(Boolean);
  for (const tok of tokens) {
    if (/^\d+$/.test(tok)) {
      const n = parseInt(tok, 10);
      if (!Number.isFinite(n) || n < 1 || n > totalPages) {
        discarded.push(tok);
        continue;
      }
      pages.add(n);
      continue;
    }
    const m = tok.match(/^(\d+)\s*-\s*(\d+)$/);
    if (!m) {
      discarded.push(tok);
      continue;
    }
    const a = parseInt(m[1], 10);
    const b = parseInt(m[2], 10);
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      discarded.push(tok);
      continue;
    }
    if (a < 1 || a > totalPages || b < 1 || a > b) {
      discarded.push(tok);
      continue;
    }
    const clampedB = Math.min(b, totalPages);
    if (clampedB !== b) discarded.push(tok);
    for (let i = a; i <= clampedB; i++) pages.add(i);
  }
  const hasDiscarded = discarded.length > 0;
  if (pages.size === 0) {
    return hasDiscarded
      ? { pages: [], error: "outOfRange", discarded }
      : { pages: [], error: "invalid" };
  }
  return hasDiscarded
    ? {
        pages: Array.from(pages).sort((x, y) => x - y),
        error: "partial",
        discarded
      }
    : {
        pages: Array.from(pages).sort((x, y) => x - y),
        error: null
      };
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
      return r.pages;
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
