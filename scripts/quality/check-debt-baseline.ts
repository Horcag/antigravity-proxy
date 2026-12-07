import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

const projectRoot = process.cwd();
const oxlintConfigPaths = [
  path.join(projectRoot, '.oxlintrc.json'),
  path.join(projectRoot, 'web', '.oxlintrc.json'),
];
const sourceRoots = ['src', 'scripts'];
const ignoredDirectories = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.git',
]);

const sourceFilePattern = /\.(?:js|jsx|ts|tsx|mjs|cjs)$/u;

// Excluded files (the validator itself)
const ignoredFiles = new Set<string>([
  'scripts/quality/check-debt-baseline.ts',
]);

// Legacy allowlist for inline debt rule disables (currently empty - 0 tech debt allowed)
const allowedInlineDebtDisableFiles = new Set<string>([]);

function checkLinterConfig(): string[] {
  const violations: string[] = [];
  const disabledDebtRulePattern = /(?:complexity|max-lines|max-params)['"]?\s*:\s*['"]off/u;

  for (const configPath of oxlintConfigPaths) {
    const label = path.relative(projectRoot, configPath).replaceAll('\\', '/');
    if (!fs.existsSync(configPath)) {
      violations.push(`${label} not found`);
      continue;
    }

    const content = fs.readFileSync(configPath, 'utf8');
    if (disabledDebtRulePattern.test(content)) {
      violations.push(`${label} contains globally disabled architecture debt rules (complexity, max-lines, max-params)`);
    }
  }

  return violations;
}

function listSourceFiles(directory: string): string[] {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name)) {
        files.push(...listSourceFiles(entryPath));
      }
      continue;
    }
    if (entry.isFile() && sourceFilePattern.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

export interface ExtractedComment {
  type: 'line' | 'block';
  text: string;
  line: number;
}

export function extractCommentsFromContent(content: string, filePath?: string): ExtractedComment[] {
  const name = filePath || 'temp.tsx';
  const kind = name.endsWith('.ts') || name.endsWith('.mts') || name.endsWith('.cts')
    ? ts.ScriptKind.TS
    : ts.ScriptKind.TSX;
  const sourceFile = ts.createSourceFile(name, content, ts.ScriptTarget.Latest, true, kind) as ts.SourceFile & {
    parseDiagnostics?: ts.DiagnosticWithLocation[];
  };
  if (sourceFile.parseDiagnostics && sourceFile.parseDiagnostics.length > 0) {
    throw new Error(`Debt audit could not parse ${filePath ?? '<input>'}`);
  }

  const seen = new Map<number, ExtractedComment>();
  const addRanges = (ranges: ts.CommentRange[] | undefined) => {
    if (!ranges) return;
    for (const range of ranges) {
      if (seen.has(range.pos)) continue;
      const line = sourceFile.getLineAndCharacterOfPosition(range.pos).line + 1;
      seen.set(range.pos, {
        type: range.kind === ts.SyntaxKind.SingleLineCommentTrivia ? 'line' : 'block',
        text: content.slice(range.pos, range.end),
        line,
      });
    }
  };

  const visit = (node: ts.Node) => {
    addRanges(ts.getLeadingCommentRanges(content, node.getFullStart()));
    addRanges(ts.getTrailingCommentRanges(content, node.getEnd()));
    for (const child of node.getChildren(sourceFile)) {
      visit(child);
    }
  };
  visit(sourceFile);

  return [...seen.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);
}

export interface DebtViolation {
  file: string;
  line: number;
  type: 'unapproved-debt-disable' | 'missing-disable-reason' | 'blanket-disable-forbidden' | 'inline-config-forbidden' | 'unexplained-ts-directive';
  message: string;
}

export function findDebtViolations(): DebtViolation[] {
  const violations: DebtViolation[] = [];

  for (const sourceRoot of sourceRoots) {
    const rootPath = path.join(projectRoot, sourceRoot);
    if (!fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) {
      continue;
    }

    for (const filePath of listSourceFiles(rootPath)) {
      const relativePath = path.relative(projectRoot, filePath).replaceAll('\\', '/');
      if (ignoredFiles.has(relativePath)) {
        continue;
      }

      const content = fs.readFileSync(filePath, 'utf8');
      const comments = extractCommentsFromContent(content, relativePath);

      for (const comment of comments) {
        // 1. Forbid inline linter configuration comments (e.g. /* eslint "rule": "off" */ or /* oxlint ... */)
        if (/\/\*\s*(?:eslint|oxlint)\b(?!\s*-(?:disable|enable))/i.test(comment.text)) {
          violations.push({
            file: relativePath,
            line: comment.line,
            type: 'inline-config-forbidden',
            message: `${relativePath}:${comment.line} Inline linter rule configuration is forbidden. Configure rules in .oxlintrc.json.`,
          });
        }

        // 2. Check eslint-disable / oxlint-disable directives
        const disableMatch = /(?:\/\/|\/\*)\s*(?:eslint|oxlint)-disable(?:-next-line|-line)?\s*([\s\S]*?)(?:\*\/|$)/u.exec(comment.text);
        if (disableMatch) {
          const rest = disableMatch[1].trim();
          if (!rest.includes('--')) {
            violations.push({
              file: relativePath,
              line: comment.line,
              type: 'missing-disable-reason',
              message: `${relativePath}:${comment.line} Linter disable must specify rule names and an explanation (-- <reason>)`,
            });
          } else {
            const [rulesPart, ...reasonParts] = rest.split('--');
            const rules = rulesPart.split(/[\s,]+/).map((r) => r.trim()).filter(Boolean);
            const reason = reasonParts.join('--').trim();

            if (rules.length === 0) {
              violations.push({
                file: relativePath,
                line: comment.line,
                type: 'blanket-disable-forbidden',
                message: `${relativePath}:${comment.line} Blanket linter disable without specific rule names is forbidden. Specific rules must be named before '-- <reason>'.`,
              });
            } else {
              for (const rule of rules) {
                if (!allowedInlineDebtDisableFiles.has(relativePath)) {
                  violations.push({
                    file: relativePath,
                    line: comment.line,
                    type: 'unapproved-debt-disable',
                    message: `${relativePath}:${comment.line} Rule disable (${rule}) is not in approved allowlist`,
                  });
                }
              }
            }

            if (!reason) {
              violations.push({
                file: relativePath,
                line: comment.line,
                type: 'missing-disable-reason',
                message: `${relativePath}:${comment.line} Linter disable must include an explanation (-- <reason>)`,
              });
            }
          }
        }

        // 3. Check TypeScript suppression directives (@ts-ignore, @ts-expect-error, @ts-nocheck)
        if (/@ts-(?:ignore|expect-error|nocheck)\b/u.test(comment.text)) {
          const hasReason = /--\s*\S/u.test(comment.text);
          if (!hasReason) {
            violations.push({
              file: relativePath,
              line: comment.line,
              type: 'unexplained-ts-directive',
              message: `${relativePath}:${comment.line} TypeScript suppression directive must include an explanation (-- <reason>)`,
            });
          }
        }
      }
    }
  }

  return violations;
}

export function runDebtCheck(): number {
  try {
    const configViolations = checkLinterConfig();
    const fileViolations = findDebtViolations();
    const allViolations = [...configViolations, ...fileViolations.map((v) => v.message)];

    if (allViolations.length > 0) {
      console.error('Code quality and architecture debt baseline check FAILED.');
      console.error('New or unexplained bypasses, suppresses, or rule disables are forbidden:');
      for (const violation of allViolations) {
        console.error(`- ${violation}`);
      }
      return 1;
    }

    console.log('Architecture debt baseline OK: 0 unapproved exception entries or unexplained suppressions.');
    return 0;
  } catch (err: unknown) {
    console.error('Code quality and architecture debt baseline check FAILED.');
    console.error((err as Error).message);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(runDebtCheck());
}
