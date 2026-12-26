#!/usr/bin/env node
/**
 * audit_density.mts — Zero-dependency deterministic Markdown density & snapshot-purity auditor.
 *
 * Runs directly on modern Node.js (>= 22.18 / 24+ native TypeScript type-stripping):
 *   node scripts/audit_density.mts --target <doc.md> [--source <raw.md>] [--json]
 *   node scripts/audit_density.mts --selftest
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// ---------------------------------------------------------------------------
// Types ( strictly erasable TypeScript syntax — no enum / namespace )
// ---------------------------------------------------------------------------

export const VERSION = '0.1.0';

export type MetricId = 'M1_CR' | 'M2_STRUCTURE' | 'M3_COUPLING' | 'M4_HYGIENE' | 'M5_SNAPSHOT';

export type ViolationCode =
  | 'CR_EXCEEDED'
  | 'LOW_STRUCTURAL_RATIO'
  | 'PROSE_WALL'
  | 'BLOATED_LIST_ITEM'
  | 'UNFOLDED_PARALLELISM'
  | 'ERI_REPEATED_PATH'
  | 'ERI_REPEATED_LITERAL'
  | 'ERI_REPEATED_PHRASE'
  | 'TABLE_DELIMITER_PADDING'
  | 'TABLE_CELL_PADDING'
  | 'PSEUDO_TABLE_1ROW'
  | 'SPARSE_TABLE'
  | 'FLUFF_DISCOURSE'
  | 'FLUFF_WEAK_VERB'
  | 'SNAPSHOT_CHANGELOG_HEADING'
  | 'SNAPSHOT_TEMPORAL_BAGGAGE'
  | 'SNAPSHOT_BACKUP_FILE';

export interface Violation {
  readonly metric: MetricId;
  readonly code: ViolationCode;
  readonly line: number;
  readonly message: string;
  readonly snippet?: string;
}

export interface AuditThresholds {
  readonly maxCr: number;
  readonly minSr: number;
  readonly minTokensForSr: number;
  readonly maxProseTokens: number;
  readonly maxListItemTokens: number;
  readonly maxTableSparsity: number;
}

export type AstBlock =
  | { readonly kind: 'frontmatter'; readonly startLine: number; readonly endLine: number; readonly tokens: number }
  | { readonly kind: 'code'; readonly startLine: number; readonly endLine: number; readonly lang: string; readonly tokens: number }
  | { readonly kind: 'heading'; readonly line: number; readonly level: number; readonly rawText: string; readonly tokens: number }
  | { readonly kind: 'refdef'; readonly line: number; readonly id: string; readonly target: string; readonly tokens: number }
  | {
      readonly kind: 'table';
      readonly startLine: number;
      readonly endLine: number;
      readonly headerLine: string;
      readonly delimiterLine: string;
      readonly dataLines: readonly string[];
      readonly isGlossaryTable: boolean;
      readonly tokens: number;
    }
  | {
      readonly kind: 'list';
      readonly startLine: number;
      readonly endLine: number;
      readonly items: readonly { readonly line: number; readonly text: string; readonly tokens: number }[];
      readonly tokens: number;
    }
  | { readonly kind: 'hr'; readonly line: number }
  | { readonly kind: 'prose'; readonly startLine: number; readonly endLine: number; readonly lines: readonly { readonly line: number; readonly text: string }[]; readonly tokens: number };

export interface AuditMetrics {
  readonly targetTokens: number;
  readonly targetChars: number;
  readonly targetLines: number;
  readonly sourceTokens: number | null;
  readonly compressionRatio: number | null;
  readonly structuralTokens: number;
  readonly bodyTokens: number;
  readonly structuralRatio: number;
  readonly maxProseBlockTokens: number;
  readonly coupledEntityCount: number;
  readonly hygieneIssueCount: number;
  readonly snapshotIssueCount: number;
}

export interface AuditReport {
  readonly pass: boolean;
  readonly targetPath: string;
  readonly sourcePath: string | null;
  readonly thresholds: AuditThresholds;
  readonly metrics: AuditMetrics;
  readonly violations: readonly Violation[];
  readonly advisoryProbeTargets: readonly string[];
}

export const DEFAULT_THRESHOLDS: AuditThresholds = {
  maxCr: 0.50,
  minSr: 0.70,
  minTokensForSr: 100,
  maxProseTokens: 65,
  maxListItemTokens: 85,
  maxTableSparsity: 0.30,
};

// ---------------------------------------------------------------------------
// Deterministic Mixed CJK / ASCII / Markdown Subword Token Estimator
// ---------------------------------------------------------------------------

const zhSegmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
    : null;

const HAN_RE = /\p{Script=Han}/u;
const HAN_ALL_RE = /^\p{Script=Han}+$/u;
const ASCII_ALNUM_RE = /^[A-Za-z0-9]+$/;
const DIGITS_RE = /^\d+$/;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let total = 0;

  // Penalize repeated horizontal padding spaces & repeated dashes/pipes accurately
  const multiSpaces = text.match(/ {2,}/g);
  if (multiSpaces) {
    for (const run of multiSpaces) {
      total += Math.ceil(run.length / 3);
    }
  }
  const punctRuns = text.match(/[-=|_*~]{3,}/g);
  if (punctRuns) {
    for (const run of punctRuns) {
      total += Math.ceil(run.length / 3.5);
    }
  }

  const normalized = text.replace(/ {2,}/g, ' ').replace(/[-=|_*~]{3,}/g, ' ');

  if (zhSegmenter) {
    for (const seg of zhSegmenter.segment(normalized)) {
      const s = seg.segment;
      if (!s || s === ' ' || s === '\n' || s === '\r' || s === '\t') continue;
      if (HAN_ALL_RE.test(s)) {
        if (s.length === 1) total += 0.82;
        else if (s.length === 2) total += 1.05;
        else total += 1.05 + (s.length - 2) * 0.62;
      } else if (DIGITS_RE.test(s)) {
        total += Math.ceil(s.length / 3);
      } else if (ASCII_ALNUM_RE.test(s)) {
        const subwords = s.split(/(?=[A-Z][a-z])|(?<=[a-z])(?=[A-Z0-9])/);
        for (const sw of subwords) {
          if (!sw) continue;
          total += sw.length <= 4 ? 1 : Math.ceil(sw.length / 4.2);
        }
      } else if (HAN_RE.test(s)) {
        for (const ch of s) {
          total += HAN_RE.test(ch) ? 0.8 : 0.5;
        }
      } else {
        // Punctuation / operators
        total += Math.max(0.35, Math.ceil(s.length / 2.5) * 0.55);
      }
    }
  } else {
    // Fallback if Intl.Segmenter is unavailable
    const chunks = normalized.match(/\p{Script=Han}|[A-Za-z]+|\d+|[^\s\p{Script=Han}A-Za-z\d]/gu) ?? [];
    for (const c of chunks) {
      if (HAN_RE.test(c)) total += 0.75;
      else if (DIGITS_RE.test(c)) total += Math.ceil(c.length / 3);
      else if (ASCII_ALNUM_RE.test(c)) total += Math.ceil(c.length / 4.2);
      else total += 0.5;
    }
  }

  return Math.max(1, Math.round(total));
}

// ---------------------------------------------------------------------------
// Helpers: Strip Inline Code & Links for Safe Natural-Language Linting
// ---------------------------------------------------------------------------

export function stripInlineCode(line: string): string {
  // Replace `...` spans with neutral placeholder without adding extra surrounding spaces
  return line.replace(/`+[^`]*`+/g, '`CODE`');
}

function isTableDelimiterLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = inner.split('|');
  if (cells.length < 2) return false;
  return cells.every((c) => /^\s*:?-{2,}:?\s*$/.test(c));
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  // Protect escaped pipes \| inside inline code or cells
  return trimmed.split(/(?<!\\)\|/);
}

const LIST_START_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const REFDEF_RE = /^\s*\[([^\]]+)\]:\s*(\S+)(?:\s+.*)?$/;
const HR_RE = /^\s*(?:-\s*-\s*-[- ]*|\*\s*\*\s*\*[* ]*|_\s*_\s*_[_ ]*)\s*$/;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})([^`~]*)$/;
const GLOSSARY_HEADING_RE = /(?:术语|实体|定义|常量|简称|符号|glossary|entities|definitions|aliases)/i;

// ---------------------------------------------------------------------------
// Markdown Block-Level AST Parser
// ---------------------------------------------------------------------------

export function parseMarkdownAst(content: string): readonly AstBlock[] {
  const rawLines = content.split(/\r?\n/);
  const blocks: AstBlock[] = [];
  let i = 0;
  const n = rawLines.length;
  let inGlossarySection = false;

  // 1. Optional YAML frontmatter at line 1
  if (n > 0 && rawLines[0]?.trim() === '---') {
    let endIdx = -1;
    for (let j = 1; j < n; j++) {
      if (rawLines[j]?.trim() === '---' || rawLines[j]?.trim() === '...') {
        endIdx = j;
        break;
      }
    }
    if (endIdx > 0) {
      const fmText = rawLines.slice(0, endIdx + 1).join('\n');
      blocks.push({
        kind: 'frontmatter',
        startLine: 1,
        endLine: endIdx + 1,
        tokens: estimateTokens(fmText),
      });
      i = endIdx + 1;
    }
  }

  while (i < n) {
    const line = rawLines[i] ?? '';
    const trimmed = line.trim();

    // Blank line
    if (trimmed === '') {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '```';
      const fenceChar = marker[0] ?? '`';
      const minLen = marker.length;
      const lang = (fenceMatch[2] ?? '').trim();
      const start = i;
      i++;
      while (i < n) {
        const cur = (rawLines[i] ?? '').trim();
        if (cur.startsWith(fenceChar.repeat(minLen)) && new RegExp(`^\\${fenceChar}{${minLen},}\\s*$`).test(cur)) {
          i++;
          break;
        }
        i++;
      }
      const codeText = rawLines.slice(start, i).join('\n');
      blocks.push({
        kind: 'code',
        startLine: start + 1,
        endLine: i,
        lang,
        tokens: estimateTokens(codeText),
      });
      continue;
    }

    // Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = (headingMatch[1] ?? '#').length;
      const rawText = headingMatch[2] ?? '';
      inGlossarySection = GLOSSARY_HEADING_RE.test(rawText);
      blocks.push({
        kind: 'heading',
        line: i + 1,
        level,
        rawText,
        tokens: estimateTokens(line),
      });
      i++;
      continue;
    }

    // Reference link definition [id]: target
    const refMatch = REFDEF_RE.exec(line);
    if (refMatch) {
      blocks.push({
        kind: 'refdef',
        line: i + 1,
        id: refMatch[1] ?? '',
        target: refMatch[2] ?? '',
        tokens: estimateTokens(line),
      });
      i++;
      continue;
    }

    // Thematic break (HR)
    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr', line: i + 1 });
      i++;
      continue;
    }

    // GFM Table: current line has `|` and next line is delimiter row
    if (line.includes('|') && i + 1 < n && isTableDelimiterLine(rawLines[i + 1] ?? '')) {
      const start = i;
      const headerLine = rawLines[i] ?? '';
      const delimiterLine = rawLines[i + 1] ?? '';
      const dataLines: string[] = [];
      i += 2;
      while (i < n) {
        const row = rawLines[i] ?? '';
        if (row.trim() === '' || !row.includes('|') || FENCE_OPEN_RE.test(row) || HEADING_RE.test(row)) {
          break;
        }
        dataLines.push(row);
        i++;
      }
      const tableText = rawLines.slice(start, i).join('\n');
      const headerClean = headerLine.toLowerCase();
      const isGlossary =
        inGlossarySection || /(?:简称|别名|符号|术语|id|alias|symbol|实体)/.test(headerClean);
      blocks.push({
        kind: 'table',
        startLine: start + 1,
        endLine: i,
        headerLine,
        delimiterLine,
        dataLines,
        isGlossaryTable: isGlossary,
        tokens: estimateTokens(tableText),
      });
      continue;
    }

    // List block
    if (LIST_START_RE.test(line)) {
      const start = i;
      const items: { line: number; text: string; tokens: number }[] = [];
      while (i < n) {
        const cur = rawLines[i] ?? '';
        if (cur.trim() === '') break;
        const m = LIST_START_RE.exec(cur);
        if (m) {
          const itemLine = i + 1;
          const itemParts: string[] = [m[2] ?? ''];
          i++;
          // Continuation lines (indented plain text not starting a new list item, table, fence, or heading)
          while (i < n) {
            const nxt = rawLines[i] ?? '';
            if (
              nxt.trim() === '' ||
              LIST_START_RE.test(nxt) ||
              FENCE_OPEN_RE.test(nxt) ||
              HEADING_RE.test(nxt) ||
              REFDEF_RE.test(nxt) ||
              (nxt.includes('|') && i + 1 < n && isTableDelimiterLine(rawLines[i + 1] ?? ''))
            ) {
              break;
            }
            if (/^\s{2,}\S/.test(nxt)) {
              itemParts.push(nxt.trim());
              i++;
            } else {
              break;
            }
          }
          const joined = itemParts.join(' ');
          items.push({ line: itemLine, text: joined, tokens: estimateTokens(joined) });
        } else {
          break;
        }
      }
      const listText = rawLines.slice(start, i).join('\n');
      blocks.push({
        kind: 'list',
        startLine: start + 1,
        endLine: i,
        items,
        tokens: estimateTokens(listText),
      });
      continue;
    }

    // Plain prose paragraph (including blockquotes that aren't lists/tables)
    const start = i;
    const proseLines: { line: number; text: string }[] = [];
    while (i < n) {
      const cur = rawLines[i] ?? '';
      if (
        cur.trim() === '' ||
        FENCE_OPEN_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        REFDEF_RE.test(cur) ||
        HR_RE.test(cur) ||
        LIST_START_RE.test(cur) ||
        (cur.includes('|') && i + 1 < n && isTableDelimiterLine(rawLines[i + 1] ?? ''))
      ) {
        break;
      }
      proseLines.push({ line: i + 1, text: cur });
      i++;
    }
    const proseText = proseLines.map((l) => l.text).join('\n');
    blocks.push({
      kind: 'prose',
      startLine: start + 1,
      endLine: i,
      lines: proseLines,
      tokens: estimateTokens(proseText),
    });
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// Rule Dictionaries (M2, M3, M4, M5)
// ---------------------------------------------------------------------------

const FLUFF_DISCOURSE_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: '需要注意的是/值得注意的是', re: /(?:需要|值得)(?:特别|重点|额外)?(?:注意|指出|强调|说明|关注)(?:的是|的一点是)?/ },
  { label: '总而言之/综上所述/简而言之', re: /(?:总而言之|综上所述|概括(?:地)?来说|简而言之|总的来说|总体而言|归根结底)/ },
  { label: '换句话说/众所周知/显而易见', re: /(?:换句话说|换言之|众所周知|不言而喻|显而易见|毫无疑问|毋庸置疑)/ },
  { label: '过渡铺垫废话', re: /(?:接下来|下面)我们(?:将|来|会)|我们可以(?:清楚地)?看到|不难发现/ },
  { label: '背景空话铺垫', re: /在(?:当今|当前)[^，。；\n]{1,20}背景下|随着[^，。；\n]{1,20}的不断(?:发展|完善|演进)|为了能够更好地|以便于能够/ },
];

const FLUFF_WEAK_VERB_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: '虚化动词“进行…操作/处理”', re: /进行[\u4e00-\u9fff]{2,6}(?:操作|处理|工作|过程)/ },
  { label: '冗长谓语“实现对…的支持”', re: /实现了?对[^，。；\n]{1,18}的支持/ },
  { label: '公文虚词“加以/予以+动词”', re: /(?:加以|予以)[\u4e00-\u9fff]{2}/ },
];

const CHANGELOG_HEADING_RE =
  /(?:变更|修改|更新|版本|演进)(?:记录|历史|日志)|changelog|release\s*notes|revision\s*history/i;

const TEMPORAL_BAGGAGE_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: '历史版本演进叙述', re: /(?:早期|旧|老|历史|上一个?)版本(?:中|里)?(?:曾|采用|使用)/ },
  { label: '内联废弃兼容说明', re: /(?:现已|目前已经?|已被)(?:废弃|弃用|淘汰|移除)/ },
  { label: '新旧方案时间对比', re: /(?:以前|原先|最初|过去)(?:曾)?(?:采用|使用|通过)[^，。；\n]{1,28}[，,]\s*(?:现在|目前|现已)(?:改为|升级为|替换为)/ },
  { label: '历史向后兼容赘述', re: /为了?(?:保持)?(?:向后|向下)兼容(?:旧版|之前|历史)/ },
];

const EMPTY_CELL_RE = /^(?:|-|--|—|\/|n\/a|na|null|none|无|空)$/i;

const CJK_STOP_SPLIT_RE =
  /[^\p{Script=Han}]+|的|了|在|是|和|与|或|及|对|将|把|被|从|向|当|时|后|前|中|内|外|上|下|至|由|为|以|按|含|无|非|不|未|已|仅|只|都|均|也|还|又|再|更|最|各|该|此|其|每|某|进行|通过|使用|采用|支持|包含|或者|以及|如果|那么|否则|需要|必须|禁止|严禁|不得|可以|能够|自动|直接|统一|分别|其中|对于|关于/gu;

// ---------------------------------------------------------------------------
// Core Audit Engine
// ---------------------------------------------------------------------------

export function auditMarkdown(
  targetContent: string,
  options: {
    readonly targetPath?: string;
    readonly sourceContent?: string;
    readonly sourcePath?: string;
    readonly siblingFiles?: readonly string[];
    readonly thresholds?: Partial<AuditThresholds>;
  } = {},
): AuditReport {
  const thresholds: AuditThresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
  const targetPath = options.targetPath ?? '<memory>';
  const sourcePath = options.sourcePath ?? null;
  const violations: Violation[] = [];

  const blocks = parseMarkdownAst(targetContent);
  const targetTokens = estimateTokens(targetContent);
  const targetChars = targetContent.length;
  const targetLines = targetContent.split(/\r?\n/).length;

  const sourceTokens =
    options.sourceContent !== undefined ? estimateTokens(options.sourceContent) : null;
  const compressionRatio =
    sourceTokens !== null && sourceTokens > 0
      ? Number((targetTokens / sourceTokens).toFixed(3))
      : null;

  // --- M1: Token Compression Efficiency ---
  if (compressionRatio !== null && compressionRatio > thresholds.maxCr) {
    violations.push({
      metric: 'M1_CR',
      code: 'CR_EXCEEDED',
      line: 1,
      message: `Token 压缩率 CR=${compressionRatio} 超过上限 ${thresholds.maxCr} (${targetTokens}/${sourceTokens} tokens)`,
    });
  }

  // --- M2: Structuralization & Prose-Wall Control ---
  let structuralTokens = 0;
  let proseTokens = 0;
  let frontmatterTokens = 0;
  let maxProseBlockTokens = 0;

  for (const b of blocks) {
    switch (b.kind) {
      case 'frontmatter':
        frontmatterTokens += b.tokens;
        break;
      case 'code':
      case 'heading':
      case 'refdef':
      case 'table':
        structuralTokens += b.tokens;
        break;
      case 'list':
        structuralTokens += b.tokens;
        for (const item of b.items) {
          const itemNoCode = stripInlineCode(item.text);
          const itemProseTokens = estimateTokens(itemNoCode);
          if (itemProseTokens > thresholds.maxListItemTokens) {
            violations.push({
              metric: 'M2_STRUCTURE',
              code: 'BLOATED_LIST_ITEM',
              line: item.line,
              message: `单条列表项散文过长 (${itemProseTokens} > ${thresholds.maxListItemTokens} tokens)，请拆分子列表或转为表格`,
              snippet: item.text.slice(0, 48),
            });
          }
        }
        break;
      case 'hr':
        break;
      case 'prose': {
        proseTokens += b.tokens;
        if (b.tokens > maxProseBlockTokens) {
          maxProseBlockTokens = b.tokens;
        }
        if (b.tokens > thresholds.maxProseTokens) {
          violations.push({
            metric: 'M2_STRUCTURE',
            code: 'PROSE_WALL',
            line: b.startLine,
            message: `连续散文块过大 (${b.tokens} > ${thresholds.maxProseTokens} tokens, L${b.startLine}-L${b.endLine})，请提炼为表格或原子列表`,
            snippet: (b.lines[0]?.text ?? '').trim().slice(0, 48),
          });
        }
        const cleanProse = b.lines.map((l) => stripInlineCode(l.text)).join(' ');
        const forEachHits = cleanProse.match(/对于[^，。；\n]{1,22}(?:来说|而言)/g) ?? [];
        const whenHits = cleanProse.match(/(?:当|若|如果)[^，。；\n]{2,32}时[，,]/g) ?? [];
        if (forEachHits.length >= 2 || whenHits.length >= 2) {
          violations.push({
            metric: 'M2_STRUCTURE',
            code: 'UNFOLDED_PARALLELISM',
            line: b.startLine,
            message: `散文段内存在未折叠同构排比分支 (L${b.startLine}-L${b.endLine})，应转换为紧凑表格或条件列表`,
            snippet: cleanProse.trim().slice(0, 48),
          });
        }
        break;
      }
    }
  }

  const bodyTokens = structuralTokens + proseTokens;
  const structuralRatio =
    bodyTokens > 0 ? Number((structuralTokens / bodyTokens).toFixed(3)) : 1;

  if (bodyTokens >= thresholds.minTokensForSr && structuralRatio < thresholds.minSr) {
    violations.push({
      metric: 'M2_STRUCTURE',
      code: 'LOW_STRUCTURAL_RATIO',
      line: 1,
      message: `结构化承载率 SR=${structuralRatio} 低于门限 ${thresholds.minSr} (结构化 ${structuralTokens} / 正文 ${bodyTokens} tokens${frontmatterTokens > 0 ? `, 不含 frontmatter ${frontmatterTokens}` : ''})`,
    });
  }

  // --- M4 (Table Hygiene) & Collect Glossary/Ref Definitions for M3 ---
  const definedTargets = new Set<string>();
  const glossaryDefinedPhrases = new Set<string>();

  for (const b of blocks) {
    if (b.kind === 'refdef') {
      definedTargets.add(b.target);
      definedTargets.add(b.id);
    } else if (b.kind === 'table') {
      if (b.isGlossaryTable) {
        for (const row of b.dataLines) {
          for (const cell of splitTableCells(row)) {
            const c = cell.trim().replace(/`/g, '');
            if (c.length >= 4) glossaryDefinedPhrases.add(c);
          }
        }
      }

      // Check delimiter padding: disallow spaces around dashes or >=5 dashes
      const delimCells = splitTableCells(b.delimiterLine);
      const hasDelimPadding = delimCells.some(
        (c) => /\s/.test(c) || /-{5,}/.test(c),
      );
      if (hasDelimPadding) {
        violations.push({
          metric: 'M4_HYGIENE',
          code: 'TABLE_DELIMITER_PADDING',
          line: b.startLine + 1,
          message: `表格分隔行存在冗余空格或长横线，请压缩为紧凑格式 |---|---|`,
          snippet: b.delimiterLine.trim().slice(0, 48),
        });
      }

      // Check multi-space alignment padding in header + data rows
      const allTableLines = [
        { line: b.startLine, raw: b.headerLine },
        ...b.dataLines.map((raw, idx) => ({ line: b.startLine + 2 + idx, raw })),
      ];
      for (const rowObj of allTableLines) {
        const stripped = stripInlineCode(rowObj.raw);
        if (/\|\s{2,}|\s{2,}\|/.test(stripped)) {
          violations.push({
            metric: 'M4_HYGIENE',
            code: 'TABLE_CELL_PADDING',
            line: rowObj.line,
            message: `表格单元格存在对齐填充空格 (>=2 连续空格)，浪费分词 Token`,
            snippet: rowObj.raw.trim().slice(0, 48),
          });
          break; // Report once per table to keep diagnostics compact
        }
      }

      // Check 1-row pseudo-table
      if (b.dataLines.length < 2) {
        violations.push({
          metric: 'M4_HYGIENE',
          code: 'PSEUDO_TABLE_1ROW',
          line: b.startLine,
          message: `仅 ${b.dataLines.length} 行数据的伪表格，表头开销倒挂，请改用紧凑键值列表`,
        });
      } else {
        // Check table sparsity
        let totalCells = 0;
        let emptyCells = 0;
        for (const row of b.dataLines) {
          const cells = splitTableCells(row);
          for (const c of cells) {
            totalCells++;
            if (EMPTY_CELL_RE.test(c.trim())) emptyCells++;
          }
        }
        if (totalCells >= 4) {
          const sparsity = emptyCells / totalCells;
          if (sparsity > thresholds.maxTableSparsity) {
            violations.push({
              metric: 'M4_HYGIENE',
              code: 'SPARSE_TABLE',
              line: b.startLine,
              message: `稀疏表格空值率 ${(sparsity * 100).toFixed(0)}% > ${(thresholds.maxTableSparsity * 100).toFixed(0)}% (${emptyCells}/${totalCells})，非同构数据请改用嵌套列表`,
            });
          }
        }
      }
    }
  }

  // --- Non-code Line Iteration for M3 (Coupling), M4 (Fluff), M5 (Snapshot Purity) ---
  interface OccurrenceRecord {
    count: number;
    readonly lines: number[];
  }
  const pathOccurrences = new Map<string, OccurrenceRecord>();
  const literalOccurrences = new Map<string, OccurrenceRecord>();
  const phraseOccurrences = new Map<string, OccurrenceRecord>();

  const recordOccurrence = (map: Map<string, OccurrenceRecord>, key: string, lineNo: number): void => {
    const rec = map.get(key);
    if (!rec) {
      map.set(key, { count: 1, lines: [lineNo] });
    } else {
      rec.count += 1;
      if (rec.lines[rec.lines.length - 1] !== lineNo) {
        rec.lines.push(lineNo);
      }
    }
  };

  interface InspectableLine {
    readonly line: number;
    readonly raw: string;
    readonly isHeading: boolean;
    readonly isGlossaryRow: boolean;
  }

  const inspectableLines: InspectableLine[] = [];
  for (const b of blocks) {
    if (b.kind === 'heading') {
      inspectableLines.push({ line: b.line, raw: b.rawText, isHeading: true, isGlossaryRow: false });
    } else if (b.kind === 'prose') {
      for (const l of b.lines) {
        inspectableLines.push({ line: l.line, raw: l.text, isHeading: false, isGlossaryRow: false });
      }
    } else if (b.kind === 'list') {
      for (const item of b.items) {
        inspectableLines.push({ line: item.line, raw: item.text, isHeading: false, isGlossaryRow: false });
      }
    } else if (b.kind === 'table') {
      // Check data rows (skip table header from ERI phrase counting)
      b.dataLines.forEach((raw, idx) => {
        inspectableLines.push({
          line: b.startLine + 2 + idx,
          raw,
          isHeading: false,
          isGlossaryRow: b.isGlossaryTable,
        });
      });
    }
  }

  for (const entry of inspectableLines) {
    const cleanText = stripInlineCode(entry.raw);

    // M5: Heading changelog check
    if (entry.isHeading && CHANGELOG_HEADING_RE.test(cleanText)) {
      violations.push({
        metric: 'M5_SNAPSHOT',
        code: 'SNAPSHOT_CHANGELOG_HEADING',
        line: entry.line,
        message: `禁止在文档内维护变更记录章节（版本历史应交由 Git log 承载）`,
        snippet: entry.raw.slice(0, 48),
      });
    }

    // M5: Temporal compatibility / deprecation narrative check
    for (const pat of TEMPORAL_BAGGAGE_PATTERNS) {
      if (pat.re.test(cleanText)) {
        violations.push({
          metric: 'M5_SNAPSHOT',
          code: 'SNAPSHOT_TEMPORAL_BAGGAGE',
          line: entry.line,
          message: `检测到历史演进/废弃兼容包袱（${pat.label}）；文档只应保留当前 HEAD 生效状态`,
          snippet: cleanText.trim().slice(0, 48),
        });
        break;
      }
    }

    // M4: Fluff discourse & weak verbs
    for (const pat of FLUFF_DISCOURSE_PATTERNS) {
      if (pat.re.test(cleanText)) {
        violations.push({
          metric: 'M4_HYGIENE',
          code: 'FLUFF_DISCOURSE',
          line: entry.line,
          message: `检测到低信息密度套话（${pat.label}），请直接删除`,
          snippet: cleanText.trim().slice(0, 48),
        });
        break;
      }
    }
    for (const pat of FLUFF_WEAK_VERB_PATTERNS) {
      if (pat.re.test(cleanText)) {
        violations.push({
          metric: 'M4_HYGIENE',
          code: 'FLUFF_WEAK_VERB',
          line: entry.line,
          message: `检测到冗长名动词结构（${pat.label}），请压缩为单动词直述`,
          snippet: cleanText.trim().slice(0, 48),
        });
        break;
      }
    }

    // M3: Coupling extraction (skip glossary definition rows themselves)
    if (!entry.isGlossaryRow && !entry.isHeading) {
      // 1. Multi-segment paths / URLs (>= 14 chars, >= 2 slashes)
      const paths =
        entry.raw.match(/(?:https?:\/\/[^\s)`"'\]]+|(?:\.{0,2}\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){2,}\/?)/g) ??
        [];
      for (const p of paths) {
        if (p.length >= 14 && !definedTargets.has(p)) {
          recordOccurrence(pathOccurrences, p, entry.line);
        }
      }

      // 2. Long inline backticked composite literals (>= 20 chars)
      const codeSpans = entry.raw.match(/`+([^`\n]+?)`+/g) ?? [];
      for (const span of codeSpans) {
        const inner = span.replace(/^`+|`+$/g, '').trim();
        // Skip paths already tracked above
        if (inner.length >= 20 && !/(?:\/[A-Za-z0-9_.-]+){2,}/.test(inner)) {
          recordOccurrence(literalOccurrences, inner, entry.line);
        }
      }

      // 3. Long CJK compound entity phrases (>= 7 contiguous content Han chars)
      const cjkChunks = cleanText.split(CJK_STOP_SPLIT_RE).filter((s) => s.length >= 7);
      for (const chunk of cjkChunks) {
        let coveredByGlossary = false;
        for (const g of glossaryDefinedPhrases) {
          if (g.includes(chunk) || chunk.includes(g)) {
            coveredByGlossary = true;
            break;
          }
        }
        if (!coveredByGlossary) {
          recordOccurrence(phraseOccurrences, chunk, entry.line);
        }
      }
    }
  }

  for (const [p, rec] of pathOccurrences) {
    if (rec.count >= 3) {
      violations.push({
        metric: 'M3_COUPLING',
        code: 'ERI_REPEATED_PATH',
        line: rec.lines[0] ?? 1,
        message: `长路径/URL "${p}" 重复 ${rec.count} 次 (L${rec.lines.join(',L')})，请提取为顶部实体表简称或引用链接 [id]: path`,
      });
    }
  }
  for (const [lit, rec] of literalOccurrences) {
    if (rec.count >= 3) {
      violations.push({
        metric: 'M3_COUPLING',
        code: 'ERI_REPEATED_LITERAL',
        line: rec.lines[0] ?? 1,
        message: `长代码字面量 \`${lit}\` 重复 ${rec.count} 次 (L${rec.lines.join(',L')})，请提取至表头或顶部定义`,
      });
    }
  }
  for (const [ph, rec] of phraseOccurrences) {
    if (rec.count >= 3) {
      violations.push({
        metric: 'M3_COUPLING',
        code: 'ERI_REPEATED_PHRASE',
        line: rec.lines[0] ?? 1,
        message: `长复合概念 "${ph}" 重复 ${rec.count} 次 (L${rec.lines.join(',L')})，请绑定简称避免“牵一发而动全身”`,
      });
    }
  }

  // --- M5: Directory Hard-Backup File Scan ---
  let siblingList: readonly string[] = options.siblingFiles ?? [];
  if (options.siblingFiles === undefined && options.targetPath && fs.existsSync(options.targetPath)) {
    try {
      siblingList = fs.readdirSync(path.dirname(path.resolve(options.targetPath)));
    } catch {
      siblingList = [];
    }
  }
  if (siblingList.length > 0) {
    const baseName = path.basename(targetPath);
    const stem = baseName.replace(/\.[^.]+$/, '');
    const stemEsc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const backupRe = new RegExp(
      `^(?:.+\\.(?:bak|old|orig)|.+~|${stemEsc}[_-](?:bak|backup|old|copy)(?:\\..+)?|${stemEsc}[_-]v\\d+\\.md)$`,
      'i',
    );
    for (const f of siblingList) {
      if (f === baseName) continue;
      if (backupRe.test(f)) {
        violations.push({
          metric: 'M5_SNAPSHOT',
          code: 'SNAPSHOT_BACKUP_FILE',
          line: 1,
          message: `同目录检测到硬备份/历史副本文件 "${f}"，请删除并改用 Git 管理历史快照`,
        });
      }
    }
  }

  // --- Advisory Unmatched Source Literals (Non-blocking hints for Blank Subagent Probes) ---
  const advisoryProbeTargets: string[] = [];
  if (options.sourceContent !== undefined) {
    const candidateSet = new Set<string>();
    const codeMatches = options.sourceContent.match(/`+([^`\n]+?)`+/g) ?? [];
    for (const m of codeMatches) {
      const inner = m.replace(/^`+|`+$/g, '').trim();
      if (inner.length >= 2 && inner.length <= 64) candidateSet.add(inner);
    }
    const numUnitMatches =
      options.sourceContent.match(
        /(?<![A-Za-z0-9_])\d+(?:\.\d+)?\s*(?:ms|s|min|h|MB|GB|KB|%|秒|毫秒|分钟|小时|次|字节)(?![A-Za-z0-9_])/gi,
      ) ?? [];
    for (const m of numUnitMatches) candidateSet.add(m.trim());
    const pathMatches =
      options.sourceContent.match(/(?:\.{0,2}\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,}/g) ?? [];
    for (const m of pathMatches) candidateSet.add(m.trim());

    for (const cand of candidateSet) {
      if (cand && !targetContent.includes(cand)) {
        advisoryProbeTargets.push(cand);
        if (advisoryProbeTargets.length >= 16) break;
      }
    }
  }

  violations.sort((a, b) => a.line - b.line);

  const coupledEntityCount = violations.filter((v) => v.metric === 'M3_COUPLING').length;
  const hygieneIssueCount = violations.filter((v) => v.metric === 'M4_HYGIENE').length;
  const snapshotIssueCount = violations.filter((v) => v.metric === 'M5_SNAPSHOT').length;

  return {
    pass: violations.length === 0,
    targetPath,
    sourcePath,
    thresholds,
    metrics: {
      targetTokens,
      targetChars,
      targetLines,
      sourceTokens,
      compressionRatio,
      structuralTokens,
      bodyTokens,
      structuralRatio,
      maxProseBlockTokens,
      coupledEntityCount,
      hygieneIssueCount,
      snapshotIssueCount,
    },
    violations,
    advisoryProbeTargets,
  };
}

// ---------------------------------------------------------------------------
// Compact High-Density Formatter (minimizes Agent context usage)
// ---------------------------------------------------------------------------

export function formatCompactReport(report: AuditReport): string {
  const m = report.metrics;
  const crPart =
    m.compressionRatio !== null && m.sourceTokens !== null
      ? `CR=${m.compressionRatio} (${m.targetTokens}/${m.sourceTokens} tok, <=${report.thresholds.maxCr})`
      : `Tokens=${m.targetTokens}`;
  const header = `[${report.pass ? 'PASS' : 'FAIL'}] ${report.targetPath} | ${crPart} | SR=${m.structuralRatio} (>=${report.thresholds.minSr}) | MaxProse=${m.maxProseBlockTokens} (<=${report.thresholds.maxProseTokens}) | ERI=${m.coupledEntityCount} | Hygiene=${m.hygieneIssueCount} | Snapshot=${m.snapshotIssueCount}`;

  const out: string[] = [header];
  if (report.violations.length > 0) {
    for (const v of report.violations) {
      const snip = v.snippet ? ` :: "${v.snippet}"` : '';
      out.push(`  - L${v.line} [${v.code}] ${v.message}${snip}`);
    }
  }
  if (report.advisoryProbeTargets.length > 0) {
    out.push(
      `  * ADVISORY_PROBE_TARGETS (non-blocking; test via blank subagent): ${JSON.stringify(report.advisoryProbeTargets)}`,
    );
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Built-in Self-Test Suite (--selftest)
// ---------------------------------------------------------------------------

function runSelfTest(): boolean {
  const bloatedSource = `
# 用户鉴权网关设计说明

在当前的微服务架构背景下，为了能够更好地保护后端接口安全，我们对用户鉴权网关模块进行了全面升级。早期版本中曾采用 \`redis_session_ttl=10\` 方案，现已废弃，以前采用同步查询数据库的方式，现在改为本地公钥验签。

需要注意的是，用户鉴权网关模块（路径为 \`/packages/gateway/src/middleware/auth_guard.ts\`）负责拦截所有外部流量并进行令牌校验操作。当上游认证中心响应超过 5000 毫秒时，用户鉴权网关模块（\`/packages/gateway/src/middleware/auth_guard.ts\`）会降级读取本地公钥缓存；当本地公钥缓存存留超过 60 秒时，用户鉴权网关模块（\`/packages/gateway/src/middleware/auth_guard.ts\`）必须直接拒绝流量并返回 \`HTTP 503\`，实现了对高可用熔断的支持。

## 变更记录
- 2025-10: v1 迁移至 v2
`.trim();

  const denseGoodTarget = `
# 鉴权网关契约

- \`AuthGuard\` ([auth_guard.ts][gw]): 拦截外部流量并执行本地公钥验签

| 上游耗时 | 本地公钥缓存账龄 | \`AuthGuard\` 动作 | 状态码 |
|---|---|---|---|
| \`> 5s\` | \`<= 60s\` | 降级读本地公钥缓存 | \`200\` |
| \`> 5s\` | \`> 60s\` | 拒绝流量 | \`503\` |

[gw]: /packages/gateway/src/middleware/auth_guard.ts
`.trim();

  const badTableAndBackupTarget = `
# 模块列表

| 模块   | 路径   | 备注   |
| --- | -------- | --- |
| 网关 | /a/b/c | - |
`.trim();

  const checks: { readonly name: string; readonly ok: boolean; readonly detail: string }[] = [];

  // Test 1: Bloated source audited standalone MUST fail M2, M3, M4, M5
  const r1 = auditMarkdown(bloatedSource, {
    targetPath: 'bloated.md',
    siblingFiles: ['bloated.md', 'bloated.md.bak'],
  });
  const codes1 = new Set(r1.violations.map((v) => v.code));
  const expectedCodes: readonly ViolationCode[] = [
    'PROSE_WALL',
    'UNFOLDED_PARALLELISM',
    'ERI_REPEATED_PATH',
    'ERI_REPEATED_PHRASE',
    'FLUFF_DISCOURSE',
    'FLUFF_WEAK_VERB',
    'SNAPSHOT_CHANGELOG_HEADING',
    'SNAPSHOT_TEMPORAL_BAGGAGE',
    'SNAPSHOT_BACKUP_FILE',
  ];
  const missing1 = expectedCodes.filter((c) => !codes1.has(c));
  checks.push({
    name: 'Catch bloated prose, coupling, fluff, changelog & .bak file',
    ok: !r1.pass && missing1.length === 0,
    detail: missing1.length === 0 ? `caught ${codes1.size} distinct codes` : `missed: ${missing1.join(',')}`,
  });

  // Test 2: Bad table hygiene (delimiter padding, cell padding, 1-row pseudo-table)
  const r2 = auditMarkdown(badTableAndBackupTarget, { targetPath: 'table.md' });
  const codes2 = new Set(r2.violations.map((v) => v.code));
  const want2: readonly ViolationCode[] = ['TABLE_DELIMITER_PADDING', 'TABLE_CELL_PADDING', 'PSEUDO_TABLE_1ROW'];
  const missing2 = want2.filter((c) => !codes2.has(c));
  checks.push({
    name: 'Catch padded table delimiter, padded cells & 1-row pseudo-table',
    ok: !r2.pass && missing2.length === 0,
    detail: missing2.length === 0 ? 'all table anti-patterns caught' : `missed: ${missing2.join(',')}`,
  });

  // Test 3: Sparse table detection
  const sparseMd = `
# 稀疏测试
| A | B | C | D |
|---|---|---|---|
| 1 | - | N/A | 无 |
| 2 | - | / | 空 |
`.trim();
  const r3 = auditMarkdown(sparseMd, { targetPath: 'sparse.md' });
  checks.push({
    name: 'Catch sparse table (>30% empty/placeholder cells)',
    ok: !r3.pass && r3.violations.some((v) => v.code === 'SPARSE_TABLE'),
    detail: `violations=${r3.violations.map((v) => v.code).join(',')}`,
  });

  // Test 4: Dense clean target paired against bloated source MUST pass all M1-M5 gates & emit advisory hints
  const r4 = auditMarkdown(denseGoodTarget, {
    targetPath: 'dense.md',
    sourceContent: bloatedSource,
    sourcePath: 'bloated.md',
    siblingFiles: ['dense.md'],
  });
  checks.push({
    name: 'Pass clean native high-density Markdown & emit advisory probe literals',
    ok: r4.pass && (r4.metrics.compressionRatio ?? 1) <= 0.5 && r4.advisoryProbeTargets.includes('5000 毫秒'),
    detail: formatCompactReport(r4),
  });

  // Test 5: Quoted forbidden words inside inline code or fenced blocks MUST NOT false-positive
  const metaDoc = `
# 书写禁令
- 禁用套话：严禁书写 \`需要注意的是\`、\`综上所述\`、\`进行初始化操作\`
- 快照纯净：禁止保留 \`## 变更记录\`、\`现已废弃\` 或 \`foo.md.bak\`

\`\`\`markdown
## 变更记录
需要注意的是，旧版本曾采用 v1，现已废弃。
\`\`\`
`.trim();
  const r5 = auditMarkdown(metaDoc, { targetPath: 'SKILL.md', siblingFiles: ['SKILL.md'] });
  checks.push({
    name: 'Zero false-positives on inline code & fenced code examples',
    ok: r5.pass,
    detail: r5.pass ? '0 false positives' : formatCompactReport(r5),
  });

  let allOk = true;
  for (const c of checks) {
    if (!c.ok) allOk = false;
    console.log(`[${c.ok ? 'OK' : 'ERR'}] ${c.name} — ${c.detail.split('\n')[0]}`);
  }
  return allOk;
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function printHelp(): void {
  console.log(
    [
      'Usage: node scripts/audit_density.mts --target <doc.md> [options]',
      '       node scripts/audit_density.mts --selftest',
      '',
      'Options:',
      '  -t, --target <path>            Target Markdown file to audit',
      '  -s, --source <path>            Optional original file before compression (enables M1 CR & advisory probe list)',
      '      --max-cr <float>           Max token compression ratio T_target/T_source (default: 0.50)',
      '      --min-sr <float>           Min structural token ratio (default: 0.70, active when body >= 100 tok)',
      '      --max-prose <int>          Max tokens in a single prose block (default: 65)',
      '      --max-table-sparsity <f>   Max empty cell ratio in tables (default: 0.30)',
      '      --json                     Output structured JSON report',
      '      --selftest                 Run built-in positive/negative verification suite',
      '  -V, --version                  Print version',
      '  -h, --help                     Show this help message',
    ].join('\n'),
  );
}

function main(): void {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        target: { type: 'string', short: 't' },
        source: { type: 'string', short: 's' },
        'max-cr': { type: 'string' },
        'min-sr': { type: 'string' },
        'max-prose': { type: 'string' },
        'max-table-sparsity': { type: 'string' },
        json: { type: 'boolean', default: false },
        selftest: { type: 'boolean', default: false },
        version: { type: 'boolean', short: 'V', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: true,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`CLI argument error: ${msg}`);
    process.exit(2);
  }

  const { values, positionals } = parsed;
  if (values.version) {
    console.log(`dense-doc audit_density v${VERSION}`);
    process.exit(0);
  }
  if (values.help) {
    printHelp();
    process.exit(0);
  }

  if (values.selftest) {
    const ok = runSelfTest();
    process.exit(ok ? 0 : 1);
  }

  const targetArg = values.target ?? positionals[0];
  if (!targetArg) {
    printHelp();
    process.exit(2);
  }

  if (!fs.existsSync(targetArg)) {
    console.error(`Target file not found: ${targetArg}`);
    process.exit(2);
  }

  const targetContent = fs.readFileSync(targetArg, 'utf8');
  let sourceContent: string | undefined;
  if (values.source !== undefined) {
    if (!fs.existsSync(values.source)) {
      console.error(`Source file not found: ${values.source}`);
      process.exit(2);
    }
    sourceContent = fs.readFileSync(values.source, 'utf8');
  }

  const thresholdsPatch: Partial<AuditThresholds> = {
    ...(values['max-cr'] !== undefined ? { maxCr: Number(values['max-cr']) } : {}),
    ...(values['min-sr'] !== undefined ? { minSr: Number(values['min-sr']) } : {}),
    ...(values['max-prose'] !== undefined ? { maxProseTokens: Number(values['max-prose']) } : {}),
    ...(values['max-table-sparsity'] !== undefined
      ? { maxTableSparsity: Number(values['max-table-sparsity']) }
      : {}),
  };

  const report = auditMarkdown(targetContent, {
    targetPath: targetArg,
    ...(sourceContent !== undefined ? { sourceContent } : {}),
    ...(values.source !== undefined ? { sourcePath: values.source } : {}),
    thresholds: thresholdsPatch,
  });

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatCompactReport(report));
  }

  process.exit(report.pass ? 0 : 1);
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main();
}
