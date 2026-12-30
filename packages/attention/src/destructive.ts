export interface DestructivePattern {
  name: string;
  pattern: RegExp;
  followedBy?: { all: readonly RegExp[]; before: RegExp };
}
const LINE_END = /\n/g;
export const destructivePatterns: readonly DestructivePattern[] = [
  { name: "rm-recursive-force", pattern: /\brm\s+(-(?=[a-z]*r)(?=[a-z]*f)[a-z]+|-r\s+-f|-f\s+-r)\b/i },
  { name: "rm-recursive-force-long", pattern: /\brm\s+/gi, followedBy: { all: [/.*--recursive/iy, /.*--force/iy], before: /[\n\r\u2028\u2029]/g } },
  { name: "rm-recursive-force", pattern: /\brm\b/gi, followedBy: { all: [/[^\n;&|]*\s-[a-z]*r/iy, /[^\n;&|]*\s-[a-z]*f/iy], before: /[\n;&|]/g } },
  { name: "git-push-force", pattern: /\bgit\s+push\b/g, followedBy: { all: [/[^\n]*\s(--force(-with-lease)?|-f)(\s|$|=)/y], before: LINE_END } },
  { name: "git-reset-hard", pattern: /\bgit\s+reset\s+--hard\b/ },
  { name: "git-clean-force", pattern: /\bgit\s+clean\b/g, followedBy: { all: [/[^\n]*\s(-[a-zA-Z]*f|--force\b)/y], before: LINE_END } },
  { name: "git-checkout-discard", pattern: /\bgit\s+checkout\s+--\s+\./ },
  { name: "git-branch-delete", pattern: /\bgit\s+branch\s+(-D|--delete\s+--force)\b/ },
  { name: "sql-drop-table", pattern: /\bDROP\s+TABLE\b/i },
  { name: "sql-truncate", pattern: /\bTRUNCATE(\s+TABLE)?\s+\w/i },
  { name: "sql-delete-from", pattern: /\bDELETE\s+FROM\b/i },
  { name: "db-reset", pattern: /\bdb:reset\b/i },
  { name: "migration-down", pattern: /\b(migrat(?:e|ion)s?\s+(down|rollback)|migrate:down|migration:down|db:migrate:down)\b/i },
  { name: "chmod-world-writable", pattern: /\bchmod\s+(-R\s+)?0?777\b/ },
  { name: "kubectl-delete", pattern: /\bkubectl\s+delete\b/ },
  { name: "terraform-destroy", pattern: /\bterraform\s+destroy\b/ },
  { name: "docker-prune", pattern: /\bdocker\s+(system|volume|image|container)\s+prune\b/ },
];

function matches({ pattern, followedBy }: DestructivePattern, text: string): boolean {
  if (!followedBy) return pattern.test(text);
  let failedTo = -1;
  pattern.lastIndex = 0;
  while (pattern.test(text)) {
    const from = pattern.lastIndex;
    if (from <= failedTo) continue;
    if (followedBy.all.every(rest => { rest.lastIndex = from; return rest.test(text); })) return true;
    followedBy.before.lastIndex = from;
    failedTo = followedBy.before.exec(text)?.index ?? text.length;
  }
  return false;
}

export function matchDestructive(command: string): string | null {
  const runs = command.replace(/^\s*echo\b[^;&|]*/, "");
  return destructivePatterns.find(entry => matches(entry, runs))?.name ?? null;
}
