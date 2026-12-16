/**
 * The refused list for `run_on_host` — a seatbelt, not a wall.
 *
 * Denies commands that obviously try to escalate privilege, touch the keyring
 * or secrets, or destroy things. A determined command can dodge any text list
 * (base64, a script file, …); the real protection is Scott reading every card.
 * This list only catches obvious mistakes — it is not a security boundary.
 */

interface RefusedRule {
  /** Human-readable rule name, quoted in the deny reason. */
  rule: string;
  test: (command: string) => boolean;
}

/** Case-insensitive unless the pattern itself is case-sensitive. */
function containsCI(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

/** Word-boundary-ish match for a bare token like `sudo` (not `sudoer`). */
function hasWord(haystack: string, word: string): boolean {
  return new RegExp(`(^|[^\\w./-])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w/-])`, 'i').test(haystack);
}

const NANOCLOW_STOP_RESTART = /systemctl\s+(--user\s+)?(stop|restart|kill)\s+[^;&|]*nanoclaw/i;
const DESTROYIVE_RM =
  /rm\s+(-[a-zA-Z]*\s+)*(-rf|-fr|--recursive|--force)[^;&|]*(\/\s*(;|&|$|\|)|~\/?\s*(;|&|$|\|)|\/home\s*(;|&|$|\|))/;
const MKFS = /(^|[;&|]\s*|\s)mkfs(\s|$|[.\w])/;
const DD_TO_DEV = /dd\s[^;&|]*\bof=\/dev\//;
const DOT_ENV = /(^|[^\w.-])\.env\b/;

export const REFUSED_RULES: RefusedRule[] = [
  {
    rule: 'sudo/su/doas/pkexec (privilege escalation)',
    test: (c) => hasWord(c, 'sudo') || /(^|[;&|]\s*|\s)su(\s|$)/.test(c) || hasWord(c, 'doas') || hasWord(c, 'pkexec'),
  },
  {
    rule: 'keyring access (keyctl / nostr-reload-keys)',
    test: (c) => hasWord(c, 'keyctl') || hasWord(c, 'nostr-reload-keys'),
  },
  { rule: 'secret stores (secret-tool / pass-cli)', test: (c) => hasWord(c, 'secret-tool') || hasWord(c, 'pass-cli') },
  { rule: '.env file', test: (c) => DOT_ENV.test(c) },
  { rule: 'NanoClaw config folder', test: (c) => containsCI(c, '.config/nanoclaw') },
  {
    rule: 'proton-mcp / facebook-pages folders',
    test: (c) => containsCI(c, '.proton-mcp') || containsCI(c, '.facebook-pages'),
  },
  { rule: '.ssh/ folder', test: (c) => containsCI(c, '.ssh/') },
  { rule: 'stop/restart of the NanoClaw service', test: (c) => NANOCLOW_STOP_RESTART.test(c) },
  { rule: 'destroyive rm -rf', test: (c) => DESTROYIVE_RM.test(c) },
  { rule: 'mkfs', test: (c) => MKFS.test(c) },
  { rule: 'dd of=/dev/', test: (c) => DD_TO_DEV.test(c) },
];
/**
 * Return the name of the first refused-list rule the command matches, or null
 * when it matches none. Checked per command; one match denies the whole run.
 */
export function matchRefusedList(command: string): string | null {
  for (const { rule, test } of REFUSED_RULES) {
    try {
      if (test(command)) return rule;
    } catch {
      return rule;
    }
  }
  return null;
}
