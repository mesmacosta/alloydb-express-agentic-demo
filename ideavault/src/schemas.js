import { z } from "zod";

export const StatusEnum = z.enum(["seed", "prototyping", "shipped"]);
export const UuidSchema = z.string().uuid();
export const TagSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[a-zA-Z0-9_-]+$/, "Tags may contain letters, numbers, underscores, and hyphens only.");

export function normalizeTags(rawTags, maxCount = 9) {
  if (!Array.isArray(rawTags)) return [];
  const seen = new Set();
  const normalized = [];
  for (const raw of rawTags) {
    if (typeof raw !== "string") continue;
    const cleaned = raw
      .toLowerCase()
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
    if (normalized.length >= maxCount) break;
  }
  return normalized;
}

export const CreateIdeaSchema = z.object({
  title: z.string().trim().min(3).max(160),
  notes: z.string().trim().min(5).max(4000),
  tags: z
    .union([
      z.array(TagSchema).max(10),
      z
        .string()
        .max(400)
        .transform((raw) =>
          raw
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        )
        .pipe(z.array(TagSchema).max(10)),
    ])
    .optional()
    .default([]),
});

export const UpdateStatusSchema = z.object({
  status: StatusEnum,
});

export const RelatedQuerySchema = z.object({
  q: z.string().trim().min(1).max(500),
  excludeId: UuidSchema.optional(),
});

export const RoundtableStartSchema = z.object({
  starterKey: z.string().trim().max(40).optional(),
  title: z.string().trim().min(3).max(160),
  notes: z.string().trim().min(5).max(1200),
  tags: z.array(z.string()).max(9).optional().default([]),
});

export const RoundtableResetSchema = z.object({
  force: z.boolean().optional().default(false),
});

export const RoundtablePromoteSchema = z.object({
  variant: z.enum(["after", "architect"]).optional().default("after"),
});

export const ArchitectProposalSchema = z.object({
  title: z.string().trim().min(3).max(160),
  notes: z.string().trim().min(10).max(600),
  tags: z.array(z.string()).min(1).max(9),
  summary: z.string().trim().min(5).max(180),
});

export const VerdictEnum = z.enum(["promote", "pivot", "merge", "reject"]);

export const SkepticCritiqueSchema = z.object({
  stance: VerdictEnum,
  rationale: z.string().trim().min(5).max(180),
  risk: z.string().trim().min(5).max(180),
  suggestion: z.string().trim().min(5).max(220),
});

export const ScopeCutterVerdictSchema = z.object({
  title: z.string().trim().min(3).max(160),
  notes: z.string().trim().min(10).max(600),
  tags: z.array(z.string()).min(1).max(9),
  stance: VerdictEnum,
  verdict: VerdictEnum,
  rationale: z.string().trim().min(5).max(180),
});

export const ROUNDTABLE_STARTERS = Object.freeze([
  Object.freeze({
    key: "overlap-critic",
    label: "AI Agent Deduplicator",
    title: "AI Agent Idea Deduplicator on AlloyDB",
    notes:
      "Check incoming agent feature ideas against past sparks in AlloyDB Express using pgvector cosine search and Gemini SQL critique before saving to the vault.",
    tags: ["agents", "alloydb", "pgvector"],
  }),
  Object.freeze({
    key: "pr-sandbox",
    label: "PR DB Branching",
    title: "Zero-Cost PR Database Branching for Agents",
    notes:
      "Provision an auto-pausing AlloyDB Express database per pull request so autonomous coding agents run real schema migrations and vector queries in CI.",
    tags: ["agents", "postgres", "ci"],
  }),
  Object.freeze({
    key: "cost-guard",
    label: "SQL Cost Guardrail",
    title: "Real-Time SQL Query Cost Guardrail",
    notes:
      "Inspect BigQuery and PostgreSQL query plans before execution and halt runaway scans that exceed a per-session dollar budget.",
    tags: ["finops", "sql", "guardrails"],
  }),
  Object.freeze({
    key: "bloat-trap",
    label: "Blockchain SQL (Trap)",
    title: "Full Blockchain Consensus Engine Inside AlloyDB Triggers",
    notes:
      "Replace PostgreSQL ACID transactions with a proof-of-work blockchain ledger written in PL/pgSQL triggers across 40 microservices for storing simple TODO notes.",
    tags: ["blockchain", "triggers", "overkill"],
  }),
]);

function stripMarkdownFences(text) {
  const trimmed = String(text ?? "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export function extractBalancedJsonObject(text) {
  const src = String(text ?? "");
  const start = src.indexOf("{");
  if (start === -1) return null;

  let inString = false;
  let escaped = false;
  let depth = 0;

  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }

  return null;
}

const ALLOWED_AGENT_FIELDS = new Set([
  "title",
  "notes",
  "tags",
  "summary",
  "stance",
  "verdict",
  "rationale",
  "risk",
  "suggestion",
]);

const VERDICT_SYNONYMS = Object.freeze({
  rejected: "reject",
  drop: "reject",
  dropped: "reject",
  kill: "reject",
  killed: "reject",
  graveyard: "reject",
  block: "reject",
  blocked: "reject",
  discard: "reject",
  promoted: "promote",
  approve: "promote",
  approved: "promote",
  ship: "promote",
  pivoted: "pivot",
  refine: "pivot",
  refined: "pivot",
  merged: "merge",
  duplicate: "merge",
});

const AGENT_FIELD_MAX_LENS = Object.freeze({
  title: 160,
  notes: 600,
  summary: 180,
  rationale: 180,
  risk: 180,
  suggestion: 220,
});

function clampText(val, maxLen) {
  const s = String(val ?? "").trim();
  if (s.length <= maxLen) return s;
  if (maxLen <= 1) return s.slice(0, Math.max(0, maxLen));
  const head = s.slice(0, maxLen - 1).trimEnd();
  return `${head || s.slice(0, maxLen - 1)}…`;
}

function decodeXmlEntities(str) {
  return String(str ?? "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'");
}

function normalizeVerdictToken(rawValue) {
  const cleaned = String(rawValue ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  return VERDICT_SYNONYMS[cleaned] || cleaned;
}

function normalizeAgentFields(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const normalized = { ...obj };
  if (typeof normalized.tags === "string") {
    normalized.tags = normalizeTags(
      normalized.tags
        .replace(/^\[|\]$/g, "")
        .replace(/<\/?tag>/gi, ",")
        .split(/[,;\n]+/)
        .map((t) => t.replace(/^['"]|['"]$/g, "").trim())
        .filter(Boolean),
      9
    );
  } else if (Array.isArray(normalized.tags)) {
    normalized.tags = normalizeTags(normalized.tags, 9);
  }
  if (typeof normalized.stance === "string") {
    normalized.stance = normalizeVerdictToken(normalized.stance);
  }
  if (typeof normalized.verdict === "string") {
    normalized.verdict = normalizeVerdictToken(normalized.verdict);
  }
  if (!normalized.stance && normalized.verdict) {
    normalized.stance = normalized.verdict;
  } else if (!normalized.verdict && normalized.stance) {
    normalized.verdict = normalized.stance;
  }
  for (const [field, maxLen] of Object.entries(AGENT_FIELD_MAX_LENS)) {
    if (typeof normalized[field] === "string") {
      normalized[field] = clampText(normalized[field], maxLen);
    }
  }
  return normalized;
}

function applyFallbackFields(
  normalized,
  { fallbackFields = null, fallbackCardOnVerdicts = null } = {}
) {
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized) || !fallbackFields) {
    return normalized;
  }
  const out = { ...normalized };
  if (
    Array.isArray(fallbackFields.tags) &&
    fallbackFields.tags.length > 0 &&
    (!Array.isArray(out.tags) || out.tags.length === 0)
  ) {
    out.tags = normalizeTags(fallbackFields.tags, 9);
  }
  if (Array.isArray(fallbackCardOnVerdicts) && fallbackCardOnVerdicts.includes(out.verdict)) {
    if ((!out.title || String(out.title).trim().length < 3) && fallbackFields.title) {
      out.title = clampText(String(fallbackFields.title), AGENT_FIELD_MAX_LENS.title);
    }
    if ((!out.notes || String(out.notes).trim().length < 10) && fallbackFields.notes) {
      out.notes = clampText(String(fallbackFields.notes), AGENT_FIELD_MAX_LENS.notes);
    }
  }
  return out;
}

function extractXmlTagFields(candidate) {
  const out = {};
  const tagRe = /<(title|notes|tags|summary|stance|verdict|rationale|risk|suggestion)>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = tagRe.exec(candidate)) !== null) {
    const key = match[1].toLowerCase();
    out[key] = decodeXmlEntities(match[2].trim());
  }
  return Object.keys(out).length > 0 ? out : null;
}

function extractPipeKeyValueFields(candidate) {
  const out = {};
  for (const segment of candidate.split(/\s*\|\s*|\r?\n+/)) {
    const m = segment.trim().match(/^([A-Za-z_]+)\s*:\s*([\s\S]+)$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    if (ALLOWED_AGENT_FIELDS.has(key)) {
      out[key] = m[2].trim();
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function parseAgentJson(rawText, schema, options = {}) {
  let candidate = stripMarkdownFences(rawText);
  if (candidate.startsWith('"') && candidate.endsWith('"')) {
    try {
      const unwrapped = JSON.parse(candidate);
      if (typeof unwrapped === "string") {
        candidate = stripMarkdownFences(unwrapped);
      }
    } catch {
      // Leave candidate untouched and let extractors attempt recovery
    }
  }

  const slice = extractBalancedJsonObject(candidate);
  if (slice) {
    try {
      const parsed = JSON.parse(slice);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return schema.parse(applyFallbackFields(normalizeAgentFields(parsed), options));
      }
    } catch (jsonErr) {
      // If XML tags are absent and slice looked like JSON, allow Zod/syntax error unless tagged text exists
      if (!extractXmlTagFields(candidate) && !extractPipeKeyValueFields(candidate)) {
        throw jsonErr;
      }
    }
  }

  const structured = extractXmlTagFields(candidate) || extractPipeKeyValueFields(candidate);
  if (!structured) {
    throw new Error("Agent SQL output did not contain structured tags or a complete JSON object.");
  }

  return schema.parse(applyFallbackFields(normalizeAgentFields(structured), options));
}
