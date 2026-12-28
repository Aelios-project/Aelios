import {
  ADMIN_ASSETS_PREFIX,
  handleAdmin,
  handleAdminAsset,
  handleDiaryAdmin,
  handleDiaryRewriteAdmin,
  handleMonthlyRollupAdmin,
  handleStarmap,
  handleWeeklyRollupAdmin,
  handleWeeklyApproveAdmin
} from "./api/admin";
import { handleHealth } from "./api/health";
import { handleDeploymentUpdate } from "./api/admin/deploymentUpdate";
import { handleFtsReconcile, handleVectorBackfill, handleVectorDoctor, handleVectorHealth, handleVectorReindex } from "./api/debug";
import { handleDreamHarvest, handleDreamResolve, handleDreamRun, handleDreamStatus } from "./api/dream";
import { handleGateway } from "./gateway/handler";
import { handleHookIdentities, handleHookRecall, handleHookRecord } from "./gateway/hook";
import { handleGatewayAdmin, handleGatewayEnv, handleGatewaySpaces, handleRecallHistory } from "./gateway/admin";
import { identityNamespace, loadConfig, loadSettings, type Protocol } from "./gateway/config";
import { applySettings } from "./gateway/settings";
import { handleGuideDogChatCompletions } from "./api/guideDog";
import { handleChatGptAdmin } from "./chatgpt/admin";
import { keepChatGptAlive } from "./chatgpt/token";
import {
  handleGlossaryApi,
  handleIngestMessagesApi,
  handleMemories,
  handleMemoryBoot,
  handleMemoryCandidates,
  handleLongtailApi,
  handlePrecious,
  handleSearchMemoriesApi,
  handleDiaryApi
} from "./api/memories";
import { handleMcp } from "./api/mcp";
import { handleNotebookApi } from "./api/notebook";
import { handleJournalApi } from "./api/journal";
import { handleBackupApi } from "./api/backup";
import { clearStaleCollection, handleCollectionApi } from "./api/collection";
import { handleHandoffApi } from "./api/handoff";
import { handleRawMessage } from "./api/raw";
import { handleImportApi } from "./api/transfer";
import { pruneChatArchive } from "./db/chatArchive";
import { handleModelCatalog, handleModelTest, handleModels } from "./api/models";
import { handleRelationsGraph } from "./api/relations";
import { getTargetDigestDateLabel } from "./memory/dreamDates";
import { readDreamTimeZone } from "./memory/dreamEnv";
import { recoverExpiredDiaryJobs } from "./memory/diaryJobs";
import { runNightlyNamespace } from "./memory/dream/nightly";
import { runGithubDailyTrigger } from "./memory/dream/rollupPhase";
import { handleQueueMessage } from "./queue/consumer";
import type { Env, NightlyNamespaceQueueMessage, QueueMessage } from "./types";
import { openAiError } from "./utils/json";

const DAILY_MAINTENANCE_CRON = "10 20 * * *";

const GATEWAY_ENDPOINTS: Record<string, Protocol> = {
  "chat/completions": "chat",
  messages: "messages",
  responses: "responses"
};

/** Identities live in the first path segment: /<identity>/v1/... , or /v1/... for the key default. */
export function gatewayRoute(pathname: string): { slug: string | null; endpoint: string } | null {
  const parts = pathname.replace(/^\/+|\/+$/g, "").split("/");
  const version = parts.indexOf("v1");
  if (version < 0 || version > 1) return null;
  return { slug: version === 1 ? parts[0] : null, endpoint: parts.slice(version + 1).join("/") };
}

function getDailyDigestNamespace(env: Env): string {
  return env.DREAM_NAMESPACE?.trim() || "default";
}

export default {
  async fetch(request: Request, deployed: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith(ADMIN_ASSETS_PREFIX)) return handleAdminAsset(request, url.pathname);
    if (request.method === "GET" && (url.pathname === "/admin" || url.pathname === "/memory-admin")) return handleAdmin();
    if (request.method === "GET" && url.pathname === "/admin/starmap") return handleStarmap();
    if (request.method === "GET" && url.pathname === "/admin/gateway") return new Response(null, { status: 302, headers: { location: "/admin", "cache-control": "no-store" } });
    // The admin endpoints report and edit the deployed values, so they run before the overrides.
    if (url.pathname === "/api/admin/update" || url.pathname.startsWith("/api/admin/update/")) {
      return handleDeploymentUpdate(request, deployed, ctx);
    }
    if (url.pathname === "/api/gateway/config") return handleGatewayAdmin(request, deployed);
    if (request.method === "GET" && url.pathname === "/api/gateway/env") return handleGatewayEnv(request, deployed);
    if (request.method === "GET" && url.pathname === "/api/gateway/spaces") return handleGatewaySpaces(request, deployed);

    if (request.method === "GET" && url.pathname === "/api/gateway/recalls") return handleRecallHistory(request, deployed);
    if (url.pathname.startsWith("/api/gateway/chatgpt/")) return handleChatGptAdmin(request, deployed, ctx);

    const env = applySettings(deployed, await loadSettings(deployed));

    // Reads the same catalog /v1/models does, so it takes the saved gateway ID like the chat routes below.
    if (request.method === "GET" && url.pathname === "/api/gateway/models") return handleModelCatalog(request, env, ctx);
    if (request.method === "POST" && url.pathname === "/api/gateway/models/test") return handleModelTest(request, env, ctx);

    if (
      request.method === "POST" &&
      (url.pathname === "/v1/guide-dog/chat/completions" || url.pathname === "/guide-dog/v1/chat/completions")
    ) {
      return handleGuideDogChatCompletions(request, env, ctx);
    }

    const route = gatewayRoute(url.pathname);
    if (route) {
      const protocol = GATEWAY_ENDPOINTS[route.endpoint];
      if (protocol && request.method === "POST") return handleGateway(request, env, ctx, protocol, route.slug);
      if (route.endpoint === "models" && request.method === "GET") return handleModels(request, env, route.slug, ctx);
    }

    if (request.method === "POST" && url.pathname === "/admin/weekly-rollup") {
      return handleWeeklyRollupAdmin(request, env);
    }

    if (request.method === "POST" && url.pathname === "/admin/weekly-approve") {
      return handleWeeklyApproveAdmin(request, env);
    }

    if (request.method === "POST" && url.pathname === "/admin/monthly-rollup") {
      return handleMonthlyRollupAdmin(request, env);
    }

    if (request.method === "GET" && url.pathname === "/admin/diary") {
      return handleDiaryAdmin(request, env);
    }

    if (request.method === "POST" && url.pathname === "/admin/diary-rewrite") {
      return handleDiaryRewriteAdmin(request, env);
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return handleHealth(env);
    }

    if (url.pathname === "/mcp" || url.pathname === "/memory-mcp") {
      return handleMcp(request, env, ctx);
    }

    if (url.pathname.startsWith("/v1/memories")) {
      return handleMemories(request, env, ctx);
    }

    if (url.pathname === "/api/memories/export") {
      return handleMemories(request, env, ctx);
    }

    if (request.method === "GET" && url.pathname === "/api/relations/graph") {
      return handleRelationsGraph(request, env);
    }

    if (url.pathname === "/v1/memory" || url.pathname.startsWith("/v1/memory/")) {
      return handleMemories(request, env, ctx);
    }

    if (url.pathname === "/v1/memory_boot") {
      return handleMemoryBoot(request, env);
    }

    if (url.pathname === "/v1/diary" || url.pathname === "/v1/diary/recent") {
      return handleDiaryApi(request, env);
    }

    if (url.pathname === "/v1/precious" || url.pathname.startsWith("/v1/precious/")) {
      return handlePrecious(request, env);
    }

    if (url.pathname.startsWith("/v1/raw/")) {
      return handleRawMessage(request, env);
    }

    if (url.pathname === "/v1/glossary" || url.pathname.startsWith("/v1/glossary/")) {
      return handleGlossaryApi(request, env);
    }

    if (url.pathname === "/v1/handoff") return handleHandoffApi(request, env);

    if (url.pathname === "/v1/notebook" || url.pathname.startsWith("/v1/notebook/")) {
      return handleNotebookApi(request, env);
    }

    if (url.pathname === "/v1/journal" || url.pathname.startsWith("/v1/journal/")) {
      return handleJournalApi(request, env);
    }

    if (url.pathname === "/v1/backup" || url.pathname.startsWith("/v1/backup/")) {
      return handleBackupApi(request, env);
    }

    if (url.pathname === "/v1/collection" || url.pathname.startsWith("/v1/collection/")) {
      return handleCollectionApi(request, env, ctx);
    }

    if (url.pathname.startsWith("/v1/longtail/")) {
      return handleLongtailApi(request, env);
    }

    if (url.pathname === "/v1/candidates" || url.pathname.startsWith("/v1/candidates/")) {
      return handleMemoryCandidates(request, env);
    }

    if (url.pathname.startsWith("/v1/import/")) {
      return handleImportApi(request, env);
    }

    if (
      request.method === "POST" &&
      (url.pathname === "/v1/ingest/messages" || url.pathname === "/v1/messages/ingest")
    ) {
      return handleIngestMessagesApi(request, env, ctx);
    }

    // Memory for a caller that sends the model request itself (the magpie plugin); nothing goes upstream.
    if (request.method === "GET" && url.pathname === "/v1/hook/identities") {
      return handleHookIdentities(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/hook/recall") {
      return handleHookRecall(request, env, ctx);
    }

    if (request.method === "POST" && url.pathname === "/v1/hook/record") {
      return handleHookRecord(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/search/memories") {
      return handleSearchMemoriesApi(request, env);
    }

    if (request.method === "GET" && url.pathname === "/v1/debug/vector_health") {
      return handleVectorHealth(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/debug/vector_reindex") {
      return handleVectorReindex(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/vector-doctor") {
      return handleVectorDoctor(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/vector-backfill") {
      return handleVectorBackfill(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/fts-reconcile") {
      return handleFtsReconcile(request, env);
    }

    if (request.method === "GET" && url.pathname === "/admin/dream/harvest") {
      return handleDreamHarvest(request, env);
    }

    if (request.method === "GET" && url.pathname === "/v1/dream/status") {
      return handleDreamStatus(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/dream/run") {
      return handleDreamRun(request, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/dream/resolve") {
      return handleDreamResolve(request, env);
    }

    return openAiError("Not found", 404);
  },

  async queue(batch: MessageBatch<QueueMessage>, deployed: Env): Promise<void> {
    const env = applySettings(deployed, await loadSettings(deployed));
    for (const message of batch.messages) {
      try {
        await handleQueueMessage(message.body, env, message.attempts > 1);
        message.ack();
      } catch (error) {
        console.error("queue message failed", error);
        message.retry();
      }
    }
  },

  async scheduled(controller: ScheduledController, deployed: Env, ctx: ExecutionContext): Promise<void> {
    const scheduledAt = new Date(controller.scheduledTime || Date.now());
    const env = applySettings(deployed, await loadSettings(deployed));
    const cron = controller.cron;
    const shouldRunDailyMaintenance = !cron || cron === DAILY_MAINTENANCE_CRON;

    if (!shouldRunDailyMaintenance) {
      console.log("scheduled memory maintenance skipped unknown cron", { cron });
      return;
    }

    ctx.waitUntil(keepChatGptAlive(deployed));
    ctx.waitUntil(clearStaleCollection(env).catch((error) => console.error("collection cleanup failed", String(error))));
    ctx.waitUntil(recoverExpiredDiaryJobs(env).catch((error) => console.error("scheduled diary recovery failed", error)));
    if (env.CHAT_ARCHIVE_RETENTION_DAYS) {
      ctx.waitUntil(pruneChatArchive(env.DB, env.CHAT_ARCHIVE_RETENTION_DAYS).catch((error) =>
        console.error("chat archive retention failed", error)
      ));
    }

    ctx.waitUntil(runGithubDailyTrigger(env).then(
      (result) => console.log("github daily pull", result),
      (error) => console.error("github daily pull failed", String(error))
    ));
    ctx.waitUntil((async () => {
      const config = await loadConfig(env);
      const namespaces = [...new Set([getDailyDigestNamespace(env),
        ...config.identities.filter(identity => identity.models.length).map(identityNamespace)])];
      const dateLabel = getTargetDigestDateLabel(readDreamTimeZone(env), scheduledAt);
      const queued: string[] = [];
      const failed: string[] = [];
      for (const namespace of namespaces) {
        const message: NightlyNamespaceQueueMessage = { type: "nightly_namespace", namespace, dateLabel, cron };
        try {
          if (env.MEMORY_QUEUE) {
            await env.MEMORY_QUEUE.send(message);
            queued.push(namespace);
          } else {
            await runNightlyNamespace(env, message);
          }
        } catch (error) {
          failed.push(namespace);
          console.error("scheduled nightly dispatch failed", { namespace, dateLabel, error });
        }
      }
      console.log("scheduled nightly dispatch", { dateLabel, cron, namespaces, queued, failed });
    })());
  }
};
