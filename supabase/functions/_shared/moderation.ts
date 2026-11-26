/** Shared, deterministic policy engine. Meta tokens and admin credentials never enter this module. */
export type Platform = "facebook" | "instagram";
export type Policy = {
  approved: boolean;
  version: string;
  rules: {
    category: "hate" | "harassment" | "threat" | "spam" | "abuse";
    phrase: string;
    action: "hide" | "review";
  }[];
};
export type Decision = {
  decision: "allow" | "review" | "hide";
  categories: string[];
  policyVersion: string;
  reason: string;
  actionStatus: "none" | "review" | "applied";
};
export type Event = {
  platform: Platform;
  account_id: string;
  comment_id: string;
  content: string;
};
export function hasPageFeedSubscription(payload: unknown, appId: string): boolean {
  if (!appId || !payload || typeof payload !== "object") return false;
  const data = (payload as { data?: unknown }).data;
  return Array.isArray(data) && data.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const app = entry as { id?: unknown; subscribed_fields?: unknown };
    return app.id === appId &&
      Array.isArray(app.subscribed_fields) &&
      app.subscribed_fields.includes("feed");
  });
}
export function validPolicy(value: unknown): value is Policy {
  if (!value || typeof value !== "object") return false;
  const p = value as Policy;
  return (
    p.approved === true &&
    typeof p.version === "string" &&
    p.version.length > 0 &&
    Array.isArray(p.rules) &&
    p.rules.length > 0 &&
    p.rules.length <= 200 &&
    p.rules.every(
      (r) =>
        !!r && typeof r === "object" && ["hate", "harassment", "threat", "spam", "abuse"].includes(
          r.category,
        ) &&
        typeof r.phrase === "string" &&
        Array.from(r.phrase.trim()).length >= 3 &&
        Array.from(r.phrase).length <= 200 &&
        ["hide", "review"].includes(r.action),
    )
  );
}
const WORD_CHARACTER = /[\p{L}\p{M}\p{N}\p{Pc}]/u;
const BEFORE_WORD = `(?<!${WORD_CHARACTER.source})`;
const AFTER_WORD = `(?!${WORD_CHARACTER.source})`;

function normalizeReviewText(text: string): string {
  return text.normalize("NFKC").toLocaleLowerCase("en-GB")
    .replace(/[‘’]/gu, "'")
    .replace(/[\s\p{White_Space}\u200B]+/gu, " ")
    .trim();
}

function literalPhraseMatches(text: string, configuredPhrase: string): boolean {
  const phrase = normalizeReviewText(configuredPhrase);
  const characters = Array.from(phrase);
  if (!characters.length) return false;
  const start = WORD_CHARACTER.test(characters[0]) ? BEFORE_WORD : "";
  const end = WORD_CHARACTER.test(characters[characters.length - 1]) ? AFTER_WORD : "";
  const literal = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(start + literal + end, "u").test(text);
}

function wholeWords(pattern: string): RegExp {
  return new RegExp(BEFORE_WORD + "(?:" + pattern + ")" + AFTER_WORD, "u");
}

const DIRECT_THREAT = wholeWords(
  "(?:i(?: will| shall| am going to|'ll|'m going to)|we(?: will| shall| are going to|'ll|'re going to))" +
  " (?:kill|shoot|stab|attack|hurt) (?:you|him|her|them|everyone|everybody)",
);
const GROUP_THREAT = wholeWords(
  "(?:kill|shoot|stab|attack) (?:everyone|everybody|all of (?:you|them)|all (?:the )?people|every person)",
);
const SELF_HARM_ABUSE = wholeWords("kill yourself|take your own life");

export function classify(content: string, policy: Policy): Decision {
  const policyVersion = policy.version || "unconfigured";
  if (!validPolicy(policy)) return {
    policyVersion,
    categories: [],
    decision: "review",
    reason: "Policy is unavailable. Human review is required.",
    actionStatus: "review",
  };

  const text = normalizeReviewText(content);
  const categories = new Set<string>();
  const signals: string[] = [];

  for (const rule of policy.rules) {
    if (literalPhraseMatches(text, rule.phrase)) categories.add(rule.category);
  }
  if (categories.size) signals.push("configured phrase");
  if (DIRECT_THREAT.test(text) || GROUP_THREAT.test(text)) {
    categories.add("threat");
    signals.push("selected threat wording");
  }
  if (SELF_HARM_ABUSE.test(text)) {
    categories.add("abuse");
    signals.push("wording urging self-harm");
  }

  const flagged = signals.length > 0;
  return {
    policyVersion,
    categories: [...categories],
    decision: flagged ? "review" : "allow",
    reason: flagged
      ? `Review signal matched (${signals.join(", ")}). A moderator should assess the context.`
      : "No configured phrase or selected pattern matched. Safety remains unassessed.",
    actionStatus: flagged ? "review" : "none",
  };
}
export function normalizeEvents(
  payload: unknown,
  accounts: Record<Platform, string>,
): Event[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as {
    object?: string;
    entry?: {
      id?: string;
      changes?: { field?: string; value?: Record<string, unknown> }[];
    }[];
  };
  if (!Array.isArray(root.entry)) return [];
  const events: Event[] = [];
  for (const entry of root.entry) {
    if (!entry || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!change) continue;
      const v = change.value;
      if (!v) continue;
      const platform =
        root.object === "page"
          ? "facebook"
          : root.object === "instagram"
            ? "instagram"
            : null;
      if (!platform || !accounts[platform] || entry.id !== accounts[platform])
        continue;
      const supported =
        platform === "facebook"
          ? change.field === "feed" &&
            v.item === "comment" &&
            ["add", "edit", "edited"].includes(String(v.verb))
          : change.field === "comments";
      const id = platform === "facebook" ? v.comment_id : v.id;
      const text = platform === "facebook" ? v.message : v.text;
      if (
        supported &&
        typeof id === "string" &&
        /^[\d_]+$/.test(id) &&
        typeof text === "string" &&
        text.length <= 20000
      ) {
        events.push({
          platform,
          account_id: entry.id!,
          comment_id: id,
          content: text,
        });
      }
    }
  }
  return events;
}
export function effectiveStatus(
  s: { enabled: boolean; status: string; heartbeat_at: string | null },
  now: number,
): string {
  if (!s.enabled) return "Stopped";
  if (
    s.status === "Running" &&
    (!s.heartbeat_at || now - Date.parse(s.heartbeat_at) > 150000)
  )
    return "Error";
  return s.status;
}
export function uptime(start: string | null, now: number): string {
  let t = Math.max(0, Math.floor((now - Date.parse(start || "")) / 1000));
  if (!Number.isFinite(t)) return "—";
  const days = Math.floor(t / 86400);
  t %= 86400;
  const hours = Math.floor(t / 3600);
  t %= 3600;
  return `${days}d ${hours}h ${Math.floor(t / 60)}m ${t % 60}s`;
}
