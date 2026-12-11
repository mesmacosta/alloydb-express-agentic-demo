import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createBudgetMonitor } from "./budget.js";
import { clampRoundtableLimits, loadEnvAndConfig } from "./config.js";
import {
  closePool,
  configureDb,
  createIdea,
  findRelatedIdeas,
  findRelatedIdeasById,
  listIdeas,
  updateIdeaStatus,
} from "./db.js";
import { StatusEnum, TagSchema, UuidSchema } from "./schemas.js";

const DUPLICATE_BLOCK_THRESHOLD = 0.85;

/**
 * Duplicate-safe handler for the MCP `save_idea` tool.
 * Checks monthly embedding budget (if provided) and runs in-DB pgvector similarity
 * before inserting unless `force === true`.
 */
export async function handleSaveIdea(
  { title, notes, tags = [], force = false },
  deps = { createIdea, findRelatedIdeas, findRelatedIdeasById, budget: null }
) {
  const cleanTitle = String(title || "").trim();
  const cleanNotes = String(notes || "").trim();

  if (deps.budget?.checkEmbedBudget) {
    deps.budget.hydrateSync?.();
    const plannedEmbedChars = `${cleanTitle}: ${cleanNotes}`.length * (force ? 1 : 2);
    const budgetCheck = deps.budget.checkEmbedBudget(plannedEmbedChars);
    if (!budgetCheck.ok) {
      return {
        blocked: true,
        budgetCapped: true,
        isError: true,
        content: [
          {
            type: "text",
            text: `${budgetCheck.error} (${budgetCheck.measured}/${budgetCheck.cap} chars).`,
          },
        ],
      };
    }
  }

  if (!force) {
    const preMatches = await deps.findRelatedIdeas({
      queryText: `${cleanTitle}: ${cleanNotes}`,
      limit: 3,
      actor: "mcp-agent",
    });
    const topMatch = preMatches?.[0];
    const topSim = Number(topMatch?.similarity ?? 0);
    if (topMatch && topSim >= DUPLICATE_BLOCK_THRESHOLD) {
      const pct = Math.round(topSim * 100);
      return {
        blocked: true,
        duplicateOf: topMatch,
        content: [
          {
            type: "text",
            text: `Duplicate blocked (${pct}% match with "${topMatch.title}", id: ${topMatch.id}, status: ${topMatch.status}). Re-run save_idea with force: true to save anyway, or use triage_idea.`,
          },
        ],
      };
    }
  }

  const saved = await deps.createIdea({
    title: cleanTitle,
    notes: cleanNotes,
    tags,
    source: "mcp-agent",
    actor: "mcp-agent",
  });

  const overlaps = await deps.findRelatedIdeasById({
    ideaId: saved.id,
    limit: 3,
    actor: "mcp-agent",
  });

  const overlapSummary =
    overlaps.length === 0
      ? "No prior similar ideas found in your vault."
      : overlaps
          .map(
            (m) =>
              `- [${Math.round(Number(m.similarity) * 100)}% match | ${m.status}] ${m.title}: ${m.notes}`
          )
          .join("\n");

  return {
    blocked: false,
    saved,
    content: [
      {
        type: "text",
        text: `Saved to IdeaVault (id: ${saved.id}).\n\nRelated past sparks from AlloyDB:\n${overlapSummary}`,
      },
    ],
  };
}

export function createIdeaVaultMcpServer(
  deps = {
    createIdea,
    findRelatedIdeas,
    findRelatedIdeasById,
    listIdeas,
    updateIdeaStatus,
    budget: null,
  }
) {
  const server = new McpServer({
    name: "ideavault-alloydb-mcp",
    version: "0.1.0",
  });

  // Tool 1: Save a spark straight from the IDE & auto-check for duplicates
  server.tool(
    "save_idea",
    "Save a side-project or architecture idea into AlloyDB Express after checking for >=85% duplicates.",
    {
      title: z.string().trim().min(3).max(160).describe("Short title for the idea"),
      notes: z.string().trim().min(5).max(4000).describe("Problem, architecture sketch, or notes"),
      tags: z.array(TagSchema).max(10).optional().describe("Optional stack or topic tags"),
      force: z
        .boolean()
        .optional()
        .default(false)
        .describe("Set true to bypass the >=85% duplicate guard and save anyway"),
    },
    async ({ title, notes, tags = [], force = false }) => {
      try {
        const result = await handleSaveIdea({ title, notes, tags, force }, deps);
        return result.isError
          ? { isError: true, content: result.content }
          : { content: result.content };
      } catch (err) {
        console.error("MCP save_idea failed:", err.message);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Failed to save idea to AlloyDB Express. Verify Auth Proxy and schema setup.",
            },
          ],
        };
      }
    }
  );

  // Tool 2: Semantic search across the vault
  server.tool(
    "search_similar_ideas",
    "Run an in-database AlloyDB vector search to see if you already sketched something similar.",
    {
      query: z.string().trim().min(3).max(500).describe("Concept or problem description to search for"),
      limit: z.number().int().min(1).max(10).optional().default(5),
    },
    async ({ query, limit }) => {
      try {
        if (deps.budget?.checkEmbedBudget) {
          deps.budget.hydrateSync?.();
          const budgetCheck = deps.budget.checkEmbedBudget(query.length);
          if (!budgetCheck.ok) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `${budgetCheck.error} (${budgetCheck.measured}/${budgetCheck.cap} chars).`,
                },
              ],
            };
          }
        }
        const matches = await deps.findRelatedIdeas({
          queryText: query,
          limit,
          actor: "mcp-agent",
        });
        if (matches.length === 0) {
          return {
            content: [{ type: "text", text: "Vault is empty or no matches found." }],
          };
        }

        const formatted = matches
          .map(
            (m) =>
              `• ${m.title} (${Math.round(Number(m.similarity) * 100)}% similarity, status: ${m.status}, id: ${m.id})\n  ${m.notes}`
          )
          .join("\n\n");

        return {
          content: [{ type: "text", text: formatted }],
        };
      } catch (err) {
        console.error("MCP search_similar_ideas failed:", err.message);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Semantic search failed against AlloyDB Express.",
            },
          ],
        };
      }
    }
  );

  // Tool 3: List or triage ideas from Seed -> Prototyping -> Shipped
  server.tool(
    "triage_idea",
    "Update an idea's lifecycle status (seed, prototyping, shipped) or list ideas by status.",
    {
      id: UuidSchema.optional().describe("Idea UUID to update (omit to just list ideas)"),
      status: StatusEnum.describe("Target status to filter or set"),
    },
    async ({ id, status }) => {
      try {
        if (id) {
          const updated = await deps.updateIdeaStatus({ id, status, actor: "mcp-agent" });
          if (!updated) {
            return {
              content: [{ type: "text", text: `No idea found with id ${id}.` }],
              isError: true,
            };
          }
          return {
            content: [
              {
                type: "text",
                text: `Updated "${updated.title}" -> status: ${updated.status}.`,
              },
            ],
          };
        }

        const ideas = await deps.listIdeas({ status, limit: 15, actor: "mcp-agent", emitTelemetry: true });
        const text =
          ideas.length === 0
            ? `No ideas currently in status "${status}".`
            : ideas.map((i) => `- [${i.status}] ${i.title} (id: ${i.id})`).join("\n");

        return { content: [{ type: "text", text }] };
      } catch (err) {
        console.error("MCP triage_idea failed:", err.message);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Failed to triage ideas in AlloyDB Express.",
            },
          ],
        };
      }
    }
  );

  return server;
}

async function shutdown(signal) {
  console.error(`MCP server received ${signal}, closing pool...`);
  await closePool();
  process.exit(0);
}

async function main() {
  configureDb({ applicationName: "ideavault-mcp" });
  let limits = clampRoundtableLimits({});
  try {
    const cfg = loadEnvAndConfig({ requireDb: false });
    if (cfg?.roundtable) limits = cfg.roundtable;
  } catch {
    // Fall back to default clamped limits if .env is absent or unconfigured
  }
  const budget = createBudgetMonitor({ limits });
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  const server = createIdeaVaultMcpServer({
    createIdea,
    findRelatedIdeas,
    findRelatedIdeasById,
    listIdeas,
    updateIdeaStatus,
    budget,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("IdeaVault MCP server connected on stdio");
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  main().catch((err) => {
    console.error("Fatal MCP server error:", err);
    process.exit(1);
  });
}
