import fs from "node:fs";
import path from "node:path";
import { readJsonSafe, updateJsonLocked } from "./file-lock.mjs";
import {
  UUID_RE,
  findTranscriptPaths,
  getChainsPath,
  getDigestPath,
  getLegacyStatePath,
  getStatePath,
} from "./paths.mjs";
import { getDefaultChainTitle, getRuntimeLanguage } from "./i18n.mjs";

const CONVERSATION_LINK_RE =
  /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const SEAMLESS_LINK_RE =
  /<!--\s*AUTO_HANDOFF_SEAMLESS\b[^>]*\bprev=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const SUBAGENT_RELAY_PREV_RE =
  /<!--\s*AUTO_HANDOFF_SUBAGENT_RELAY\b[^>]*\bprev=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const SUBAGENT_RELAY_OWNER_RE =
  /<!--\s*AUTO_HANDOFF_SUBAGENT_RELAY\b[^>]*\bowner=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

function normalizeRegistry(raw) {
  const nodes = {};
  if (raw && typeof raw.nodes === "object" && !Array.isArray(raw.nodes)) {
    for (const [k, v] of Object.entries(raw.nodes)) {
      if (UUID_RE.test(k) && v && typeof v === "object") {
        const id = String(v.conversationId || k).trim();
        nodes[id.toLowerCase()] = {
          conversationId: id,
          title: v.title || "",
          kind: v.kind === "subagent" ? "subagent" : "main",
          ownerConversationId: String(v.ownerConversationId || "").trim(),
          role: String(v.role || "").trim(),
          parentId: v.parentId || null,
          rootId: v.rootId || id,
          generation: Number.isFinite(Number(v.generation)) ? Number(v.generation) : 0,
          modelId: v.modelId || "",
          model: v.model || "",
          appDir: v.appDir || "",
          transcriptPath: v.transcriptPath || "",
          fullTranscriptPath: v.fullTranscriptPath || "",
          summaryPath: v.summaryPath || "",
          digestPath: v.digestPath || "",
          stats: v.stats && typeof v.stats === "object" ? v.stats : null,
          templateId: v.templateId || "",
          templateName: v.templateName || "",
          compactedAtHandoff: Boolean(v.compactedAtHandoff),
          seedTokens:
            Number.isFinite(Number(v.seedTokens)) && Number(v.seedTokens) > 0
              ? Number(v.seedTokens)
              : null,
          modelInherited: typeof v.modelInherited === "boolean" ? v.modelInherited : null,
          cacheWarmAtHandoff:
            typeof v.cacheWarmAtHandoff === "boolean" ? v.cacheWarmAtHandoff : null,
          createdAt: v.createdAt || null,
          handoffAt: v.handoffAt || null,
          children: Array.isArray(v.children) ? [...v.children] : [],
        };
      }
    }
  }
  return { version: 1, nodes };
}

export function readChainsRegistry(chainsPath = getChainsPath()) {
  return normalizeRegistry(readJsonSafe(chainsPath, { version: 1, nodes: {} }));
}

function recomputeLineageMeta(nodes) {
  const byKey = new Map();
  for (const node of Object.values(nodes)) {
    byKey.set(node.conversationId.toLowerCase(), node);
  }

  for (const node of Object.values(nodes)) {
    let cur = node;
    let depth = 0;
    const seen = new Set([cur.conversationId.toLowerCase()]);
    while (cur.parentId) {
      const pKey = cur.parentId.toLowerCase();
      if (seen.has(pKey)) break;
      seen.add(pKey);
      const parent = byKey.get(pKey);
      if (!parent) break;
      cur = parent;
      depth++;
    }
    node.rootId = cur.parentId || cur.conversationId;
    node.generation = depth;
  }
}

/**
 * Persistently record a parent -> child handoff edge in chains.json so multi-generation
 * iterations remain searchable and navigable across plugin upgrades and state resets.
 */
export function recordHandoffLink(
  {
    oldId,
    newId,
    origTitle = "",
    newTitle = "",
    kind = "",
    ownerConversationId = "",
    role = "",
    modelId = "",
    model = "",
    appDir = "",
    oldTranscriptPath = "",
    oldFullTranscriptPath = "",
    newTranscriptPath = "",
    newFullTranscriptPath = "",
    summaryPath = "",
    digestPath = "",
    stats = null,
    templateId = "",
    templateName = "",
    compacted = false,
    handoffMeta = null,
  },
  chainsPath = getChainsPath()
) {
  const oldClean = String(oldId || "").trim();
  const newClean = String(newId || "").trim();
  if (!UUID_RE.test(oldClean) || !UUID_RE.test(newClean)) {
    return null;
  }

  return updateJsonLocked(
    chainsPath,
    (raw) => {
      const registry = normalizeRegistry(raw);
      const oldKey = oldClean.toLowerCase();
      const newKey = newClean.toLowerCase();
      const now = new Date().toISOString();
      const effKind = kind === "subagent" ? "subagent" : "";
      const cleanOwner = UUID_RE.test(String(ownerConversationId || "").trim())
        ? String(ownerConversationId).trim()
        : "";
      const cleanRole = String(role || "").trim();

      const existingOld = registry.nodes[oldKey] || {
        conversationId: oldClean,
        title: "",
        kind: effKind || "main",
        ownerConversationId: cleanOwner,
        role: cleanRole,
        parentId: null,
        rootId: oldClean,
        generation: 0,
        modelId: "",
        model: "",
        appDir: "",
        transcriptPath: "",
        fullTranscriptPath: "",
        summaryPath: "",
        digestPath: "",
        stats: null,
        templateId: "",
        templateName: "",
        compactedAtHandoff: false,
        createdAt: now,
        handoffAt: null,
        children: [],
      };

      const oldTr = oldTranscriptPath
        ? { transcriptPath: oldTranscriptPath, fullTranscriptPath: oldFullTranscriptPath }
        : findTranscriptPaths(oldClean, appDir);
      const newTr = newTranscriptPath
        ? { transcriptPath: newTranscriptPath, fullTranscriptPath: newFullTranscriptPath }
        : findTranscriptPaths(newClean, appDir);

      existingOld.title = origTitle || existingOld.title;
      if (effKind) existingOld.kind = effKind;
      if (cleanOwner && !existingOld.ownerConversationId) {
        existingOld.ownerConversationId = cleanOwner;
      }
      if (cleanRole && !existingOld.role) existingOld.role = cleanRole;
      existingOld.modelId = modelId || existingOld.modelId;
      existingOld.model = model || existingOld.model;
      existingOld.appDir = appDir || existingOld.appDir || "antigravity";
      existingOld.transcriptPath = oldTr.transcriptPath || existingOld.transcriptPath;
      existingOld.fullTranscriptPath =
        oldTr.fullTranscriptPath || existingOld.fullTranscriptPath;
      existingOld.summaryPath = summaryPath || existingOld.summaryPath;
      if (digestPath) existingOld.digestPath = digestPath;
      if (stats && typeof stats === "object") existingOld.stats = stats;
      if (templateId) existingOld.templateId = templateId;
      if (templateName) existingOld.templateName = templateName;
      existingOld.compactedAtHandoff = Boolean(
        existingOld.compactedAtHandoff || compacted
      );
      existingOld.handoffAt = now;
      if (!existingOld.children.some((c) => c.toLowerCase() === newKey)) {
        existingOld.children.push(newClean);
      }
      registry.nodes[oldKey] = existingOld;

      const existingNew = registry.nodes[newKey] || {
        conversationId: newClean,
        title: "",
        kind: effKind || existingOld.kind || "main",
        ownerConversationId: cleanOwner || existingOld.ownerConversationId || "",
        role: cleanRole,
        parentId: oldClean,
        rootId: existingOld.rootId || oldClean,
        generation: (existingOld.generation || 0) + 1,
        modelId: "",
        model: "",
        appDir: "",
        transcriptPath: "",
        fullTranscriptPath: "",
        summaryPath: "",
        digestPath: "",
        stats: null,
        templateId: "",
        templateName: "",
        compactedAtHandoff: false,
        createdAt: now,
        handoffAt: null,
        children: [],
      };

      existingNew.title = newTitle || existingNew.title;
      if (effKind) existingNew.kind = effKind;
      if ((cleanOwner || existingOld.ownerConversationId) && !existingNew.ownerConversationId) {
        existingNew.ownerConversationId = cleanOwner || existingOld.ownerConversationId;
      }
      if (cleanRole && !existingNew.role) existingNew.role = cleanRole;
      existingNew.parentId = oldClean;
      existingNew.modelId = modelId || existingNew.modelId;
      existingNew.model = model || existingNew.model;
      existingNew.appDir =
        appDir || existingNew.appDir || existingOld.appDir || "antigravity";
      existingNew.transcriptPath = newTr.transcriptPath || existingNew.transcriptPath;
      existingNew.fullTranscriptPath =
        newTr.fullTranscriptPath || existingNew.fullTranscriptPath;
      if (templateId && !existingNew.templateId) existingNew.templateId = templateId;
      if (templateName && !existingNew.templateName) {
        existingNew.templateName = templateName;
      }
      if (handoffMeta && typeof handoffMeta === "object") {
        if (
          Number.isFinite(Number(handoffMeta.seedTokens)) &&
          Number(handoffMeta.seedTokens) > 0
        ) {
          existingNew.seedTokens = Math.round(Number(handoffMeta.seedTokens));
        }
        if (typeof handoffMeta.modelInherited === "boolean") {
          existingNew.modelInherited = handoffMeta.modelInherited;
        }
        if (typeof handoffMeta.cacheWarmAtHandoff === "boolean") {
          existingNew.cacheWarmAtHandoff = handoffMeta.cacheWarmAtHandoff;
        }
      }
      existingNew.createdAt = existingNew.createdAt || now;
      registry.nodes[newKey] = existingNew;

      recomputeLineageMeta(registry.nodes);
      return registry;
    },
    { version: 1, nodes: {} }
  );
}

/**
 * Record a sibling subagent relay edge (`prevId -> nextId`) in an isolated
 * `kind: "subagent"` sequence owned by `ownerId`.
 */
export function recordSubagentRelayLink(
  {
    prevId,
    nextId,
    ownerId = "",
    role = "",
    origTitle = "",
    newTitle = "",
    ...rest
  },
  chainsPath = getChainsPath()
) {
  const cleanRole = String(role || "").trim();
  const fallbackTitle = cleanRole ? `[Subagent] ${cleanRole}` : "";
  return recordHandoffLink(
    {
      ...rest,
      oldId: prevId,
      newId: nextId,
      kind: "subagent",
      ownerConversationId: ownerId,
      role: cleanRole,
      origTitle: origTitle || fallbackTitle,
      newTitle: newTitle || fallbackTitle,
    },
    chainsPath
  );
}

/**
 * Record or update a subagent checkpoint node (optionally linking `prevId -> conversationId`)
 * so subagent relay histories remain indexed and searchable without polluting main chains.
 */
export function recordSubagentCheckpoint(
  {
    conversationId,
    ownerId = "",
    prevId = "",
    role = "",
    title = "",
    modelId = "",
    model = "",
    appDir = "",
    transcriptPath = "",
    fullTranscriptPath = "",
    summaryPath = "",
    digestPath = "",
    stats = null,
    compacted = false,
  },
  chainsPath = getChainsPath()
) {
  const cleanId = String(conversationId || "").trim();
  if (!UUID_RE.test(cleanId)) return null;

  const cleanPrev = String(prevId || "").trim();
  const hasPrev = UUID_RE.test(cleanPrev) && cleanPrev.toLowerCase() !== cleanId.toLowerCase();
  const cleanOwner = UUID_RE.test(String(ownerId || "").trim())
    ? String(ownerId).trim()
    : "";
  const cleanRole = String(role || "").trim();
  const resolvedTitle = title || (cleanRole ? `[Subagent] ${cleanRole}` : "");

  return updateJsonLocked(
    chainsPath,
    (raw) => {
      const registry = normalizeRegistry(raw);
      const idKey = cleanId.toLowerCase();
      const now = new Date().toISOString();
      const tr = transcriptPath
        ? { transcriptPath, fullTranscriptPath }
        : findTranscriptPaths(cleanId, appDir);

      const node = registry.nodes[idKey] || {
        conversationId: cleanId,
        title: "",
        kind: "subagent",
        ownerConversationId: cleanOwner,
        role: cleanRole,
        parentId: hasPrev ? cleanPrev : null,
        rootId: hasPrev ? cleanPrev : cleanId,
        generation: 0,
        modelId: "",
        model: "",
        appDir: "",
        transcriptPath: "",
        fullTranscriptPath: "",
        summaryPath: "",
        digestPath: "",
        stats: null,
        templateId: "",
        templateName: "",
        compactedAtHandoff: false,
        createdAt: now,
        handoffAt: null,
        children: [],
      };

      node.kind = "subagent";
      if (cleanOwner && !node.ownerConversationId) node.ownerConversationId = cleanOwner;
      if (cleanRole && !node.role) node.role = cleanRole;
      if (resolvedTitle) node.title = resolvedTitle;
      if (hasPrev && !node.parentId) node.parentId = cleanPrev;
      node.modelId = modelId || node.modelId;
      node.model = model || node.model;
      node.appDir = appDir || node.appDir || "antigravity";
      node.transcriptPath = tr.transcriptPath || node.transcriptPath;
      node.fullTranscriptPath = tr.fullTranscriptPath || node.fullTranscriptPath;
      if (summaryPath) node.summaryPath = summaryPath;
      if (digestPath) node.digestPath = digestPath;
      if (stats && typeof stats === "object") node.stats = stats;
      node.compactedAtHandoff = Boolean(node.compactedAtHandoff || compacted);
      node.handoffAt = now;
      registry.nodes[idKey] = node;

      if (hasPrev) {
        const prevKey = cleanPrev.toLowerCase();
        const prevTr = findTranscriptPaths(cleanPrev, appDir);
        const prevNode = registry.nodes[prevKey] || {
          conversationId: cleanPrev,
          title: resolvedTitle,
          kind: "subagent",
          ownerConversationId: cleanOwner,
          role: cleanRole,
          parentId: null,
          rootId: cleanPrev,
          generation: 0,
          modelId: "",
          model: "",
          appDir: node.appDir,
          transcriptPath: prevTr.transcriptPath || "",
          fullTranscriptPath: prevTr.fullTranscriptPath || "",
          summaryPath: "",
          digestPath: "",
          stats: null,
          templateId: "",
          templateName: "",
          compactedAtHandoff: false,
          createdAt: now,
          handoffAt: null,
          children: [],
        };
        prevNode.kind = "subagent";
        if (cleanOwner && !prevNode.ownerConversationId) {
          prevNode.ownerConversationId = cleanOwner;
        }
        if (cleanRole && !prevNode.role) prevNode.role = cleanRole;
        if (!prevNode.children.some((c) => c.toLowerCase() === idKey)) {
          prevNode.children.push(cleanId);
        }
        registry.nodes[prevKey] = prevNode;
      }

      recomputeLineageMeta(registry.nodes);
      return registry;
    },
    { version: 1, nodes: {} }
  );
}

function readFirstNonEmptyLineSync(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16384);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    if (bytesRead <= 0) return "";
    const text = buf.toString("utf8", 0, bytesRead);
    const firstBreak = text.indexOf("\n");
    return (firstBreak >= 0 ? text.slice(0, firstBreak) : text).trim();
  } catch {
    return "";
  }
}

function extractSubagentRelayMetaFromTranscript(filePath, selfId) {
  const firstLine = readFirstNonEmptyLineSync(filePath);
  if (!firstLine) return { prevId: "", ownerId: "" };
  let text = firstLine;
  try {
    const parsed = JSON.parse(firstLine);
    if (typeof parsed?.content === "string") {
      text = parsed.content;
    }
  } catch {
    // Fallback to raw line
  }
  const selfLower = String(selfId || "").toLowerCase();
  SUBAGENT_RELAY_PREV_RE.lastIndex = 0;
  const prevMatch = SUBAGENT_RELAY_PREV_RE.exec(text);
  const prevCandidate = prevMatch?.[1] || "";
  const prevId =
    prevCandidate && prevCandidate.toLowerCase() !== selfLower ? prevCandidate : "";
  const ownerMatch = SUBAGENT_RELAY_OWNER_RE.exec(text);
  const ownerCandidate = ownerMatch?.[1] || "";
  const ownerId =
    ownerCandidate && ownerCandidate.toLowerCase() !== selfLower ? ownerCandidate : "";
  return { prevId, ownerId };
}

function extractParentLinkFromTranscript(filePath, selfId) {
  const firstLine = readFirstNonEmptyLineSync(filePath);
  if (!firstLine) return "";
  let text = firstLine;
  try {
    const parsed = JSON.parse(firstLine);
    if (typeof parsed?.content === "string") {
      text = parsed.content;
    }
  } catch {
    // Fallback to raw line
  }
  for (const re of [CONVERSATION_LINK_RE, SEAMLESS_LINK_RE, SUBAGENT_RELAY_PREV_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      const candidate = match[1];
      if (candidate && candidate.toLowerCase() !== selfId.toLowerCase()) {
        return candidate;
      }
    }
  }
  return "";
}

function pickUuid(obj, keys, selfId) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of keys) {
    const val = String(obj[key] || "").trim();
    if (UUID_RE.test(val) && val.toLowerCase() !== selfId.toLowerCase()) {
      return val;
    }
  }
  return "";
}

function buildMergedNodeMap(preferredAppDir = "", chainsPath = getChainsPath(), statePath = getStatePath()) {
  const registry = readChainsRegistry(chainsPath);
  const stateEntries = new Map();
  const mergeStateSource = (src) => {
    if (!src || typeof src !== "object" || Array.isArray(src)) return;
    for (const [rawId, entry] of Object.entries(src)) {
      if (!UUID_RE.test(rawId) || !entry || typeof entry !== "object") continue;
      const key = rawId.toLowerCase();
      const prev = stateEntries.get(key);
      if (!prev) {
        stateEntries.set(key, { rawId, entry: { ...entry } });
      } else {
        stateEntries.set(key, { rawId, entry: { ...prev.entry, ...entry } });
      }
    }
  };

  if (path.resolve(statePath) === path.resolve(getStatePath())) {
    const legacyStatePath = getLegacyStatePath();
    if (legacyStatePath && fs.existsSync(legacyStatePath)) {
      mergeStateSource(readJsonSafe(legacyStatePath, {}));
    }
  }
  mergeStateSource(readJsonSafe(statePath, {}));

  const merged = new Map();

  for (const [k, node] of Object.entries(registry.nodes)) {
    merged.set(k, { ...node });
  }

  for (const { rawId, entry } of stateEntries.values()) {
    const key = rawId.toLowerCase();
    const existing = merged.get(key) || {
      conversationId: rawId,
      title: "",
      kind: entry.kind === "subagent" ? "subagent" : "main",
      ownerConversationId: String(entry.ownerConversationId || "").trim(),
      role: String(entry.role || "").trim(),
      parentId: null,
      rootId: rawId,
      generation: 0,
      modelId: "",
      model: "",
      appDir: preferredAppDir || "",
      transcriptPath: "",
      fullTranscriptPath: "",
      summaryPath: "",
      compactedAtHandoff: false,
      createdAt: null,
      handoffAt: null,
      children: [],
    };
    if (entry.kind === "subagent") existing.kind = "subagent";
    if (entry.ownerConversationId && !existing.ownerConversationId) {
      existing.ownerConversationId = String(entry.ownerConversationId).trim();
    }
    if (entry.role && !existing.role) existing.role = String(entry.role).trim();
    const parentFromState = pickUuid(
      entry,
      ["parentConversationId", "parentId", "previousConversationId", "fromConversationId"],
      rawId
    );
    const childFromState = pickUuid(
      entry,
      ["childConversationId", "newConversationId", "nextConversationId"],
      rawId
    );
    if (parentFromState && !existing.parentId) existing.parentId = parentFromState;
    if (childFromState && !existing.children.some((c) => c.toLowerCase() === childFromState.toLowerCase())) {
      existing.children.push(childFromState);
    }
    if (!existing.title && (entry.title || entry.newTitle)) {
      existing.title = entry.title || entry.newTitle;
    }
    if (!existing.summaryPath && typeof entry.summaryPath === "string") {
      existing.summaryPath = entry.summaryPath;
    }
    if (!existing.handoffAt && entry.handoffAt) existing.handoffAt = entry.handoffAt;
    if (!existing.createdAt && (entry.createdFromHandoffAt || entry.triggeredAt)) {
      existing.createdAt = entry.createdFromHandoffAt || entry.triggeredAt;
    }
    merged.set(key, existing);
  }

  // Ensure every parent -> child edge is bidirectional in memory
  for (const node of [...merged.values()]) {
    if (node.parentId) {
      const pKey = node.parentId.toLowerCase();
      if (!merged.has(pKey)) {
        merged.set(pKey, {
          conversationId: node.parentId,
          title: "",
          parentId: null,
          rootId: node.parentId,
          generation: 0,
          modelId: "",
          model: "",
          appDir: preferredAppDir || node.appDir || "",
          transcriptPath: "",
          fullTranscriptPath: "",
          summaryPath: "",
          compactedAtHandoff: false,
          createdAt: null,
          handoffAt: null,
          children: [node.conversationId],
        });
      } else {
        const pNode = merged.get(pKey);
        if (!pNode.children.some((c) => c.toLowerCase() === node.conversationId.toLowerCase())) {
          pNode.children.push(node.conversationId);
        }
      }
    }
  }

  const obj = Object.fromEntries(merged.entries());
  recomputeLineageMeta(obj);
  return merged;
}

function enrichNode(rawNode, preferredAppDir = "", currentId = "") {
  const id = rawNode.conversationId;
  const tr = findTranscriptPaths(id, rawNode.appDir || preferredAppDir);
  const chosenTranscript = tr.exists
    ? tr.transcriptPath
    : tr.fullExists
      ? tr.fullTranscriptPath
      : rawNode.transcriptPath || tr.transcriptPath;
  const defaultSummary = tr.brainDir
    ? path.join(tr.brainDir, "scratch", "handoff_summary.md")
    : "";
  const summaryPath = rawNode.summaryPath || defaultSummary;
  const digestPath = rawNode.digestPath || getDigestPath(id);

  return {
    conversationId: id,
    url: `conversation://${id}`,
    title: rawNode.title || "",
    kind: rawNode.kind === "subagent" ? "subagent" : "main",
    ownerConversationId: rawNode.ownerConversationId || "",
    role: rawNode.role || "",
    parentConversationId: rawNode.parentId || null,
    children: rawNode.children || [],
    rootId: rawNode.rootId || id,
    generation: rawNode.generation || 0,
    modelId: rawNode.modelId || "",
    model: rawNode.model || "",
    appDir: tr.appDir || rawNode.appDir || "antigravity",
    transcriptPath: chosenTranscript,
    fullTranscriptPath: tr.fullExists ? tr.fullTranscriptPath : rawNode.fullTranscriptPath || "",
    transcriptExists: Boolean(tr.exists || tr.fullExists),
    summaryPath,
    summaryExists: Boolean(summaryPath && fs.existsSync(summaryPath)),
    digestPath,
    digestExists: Boolean(digestPath && fs.existsSync(digestPath)),
    stats: rawNode.stats || null,
    templateId: rawNode.templateId || "",
    templateName: rawNode.templateName || "",
    compactedAtHandoff: Boolean(rawNode.compactedAtHandoff),
    seedTokens:
      Number.isFinite(Number(rawNode.seedTokens)) && Number(rawNode.seedTokens) > 0
        ? Number(rawNode.seedTokens)
        : null,
    modelInherited:
      typeof rawNode.modelInherited === "boolean" ? rawNode.modelInherited : null,
    cacheWarmAtHandoff:
      typeof rawNode.cacheWarmAtHandoff === "boolean" ? rawNode.cacheWarmAtHandoff : null,
    createdAt: rawNode.createdAt || null,
    handoffAt: rawNode.handoffAt || null,
    isCurrent: currentId ? id.toLowerCase() === currentId.toLowerCase() : false,
  };
}

export function getChainForConversation(
  conversationId,
  preferredAppDir = "",
  { chainsPath = getChainsPath(), statePath = getStatePath() } = {}
) {
  const id = String(conversationId || "").trim();
  if (!UUID_RE.test(id)) {
    return { conversationId: id, chainLength: 0, currentIndex: -1, chain: [] };
  }

  const merged = buildMergedNodeMap(preferredAppDir, chainsPath, statePath);
  const MAX_HOPS = 50;

  const ensureNode = (cid) => {
    const key = cid.toLowerCase();
    if (merged.has(key)) {
      const n = merged.get(key);
      if (!n.parentId || n.kind !== "subagent" || !n.ownerConversationId) {
        const tr = findTranscriptPaths(cid, n.appDir || preferredAppDir);
        const src = tr.exists ? tr.transcriptPath : tr.fullExists ? tr.fullTranscriptPath : "";
        if (src) {
          const relayMeta = extractSubagentRelayMetaFromTranscript(src, cid);
          if (relayMeta.prevId || relayMeta.ownerId) {
            n.kind = "subagent";
            if (relayMeta.ownerId && !n.ownerConversationId) {
              n.ownerConversationId = relayMeta.ownerId;
            }
          }
          if (!n.parentId) {
            const detectedParent = relayMeta.prevId || extractParentLinkFromTranscript(src, cid);
            if (detectedParent) n.parentId = detectedParent;
          }
        }
      }
      return n;
    }
    const tr = findTranscriptPaths(cid, preferredAppDir);
    const src = tr.exists ? tr.transcriptPath : tr.fullExists ? tr.fullTranscriptPath : "";
    const relayMeta = src ? extractSubagentRelayMetaFromTranscript(src, cid) : { prevId: "", ownerId: "" };
    const detectedParent = src ? relayMeta.prevId || extractParentLinkFromTranscript(src, cid) : "";
    const fresh = {
      conversationId: cid,
      title: "",
      kind: relayMeta.prevId || relayMeta.ownerId ? "subagent" : "main",
      ownerConversationId: relayMeta.ownerId || "",
      role: "",
      parentId: detectedParent || null,
      rootId: detectedParent || cid,
      generation: 0,
      modelId: "",
      model: "",
      appDir: tr.appDir,
      transcriptPath: src || tr.transcriptPath,
      fullTranscriptPath: tr.fullTranscriptPath,
      summaryPath: "",
      compactedAtHandoff: false,
      createdAt: null,
      handoffAt: null,
      children: [],
    };
    merged.set(key, fresh);
    return fresh;
  };

  // Walk backwards to root
  const seen = new Set([id.toLowerCase()]);
  let cur = ensureNode(id);
  for (let hop = 0; hop < MAX_HOPS && cur.parentId; hop++) {
    const pKey = cur.parentId.toLowerCase();
    if (seen.has(pKey)) break;
    seen.add(pKey);
    const parent = ensureNode(cur.parentId);
    if (!parent.children.some((c) => c.toLowerCase() === cur.conversationId.toLowerCase())) {
      parent.children.push(cur.conversationId);
    }
    cur = parent;
  }

  // BFS/DFS forward from root to include full lineage
  const root = cur;
  const ordered = [];
  const visited = new Set();
  const queue = [root];
  while (queue.length > 0 && ordered.length < MAX_HOPS) {
    const item = queue.shift();
    const k = item.conversationId.toLowerCase();
    if (visited.has(k)) continue;
    visited.add(k);
    ordered.push(item);
    for (const childId of item.children || []) {
      if (!visited.has(childId.toLowerCase())) {
        queue.push(ensureNode(childId));
      }
    }
  }

  const enriched = ordered.map((node, index) => ({
    index,
    ...enrichNode(node, preferredAppDir, id),
  }));

  return {
    conversationId: id,
    rootId: root.conversationId,
    chainLength: enriched.length,
    currentIndex: enriched.findIndex((n) => n.isCurrent),
    chain: enriched,
  };
}

export function listAllChains({
  preferredAppDir = "",
  chainsPath = getChainsPath(),
  statePath = getStatePath(),
  language = "",
  kind = "all",
} = {}) {
  const lang = getRuntimeLanguage(language);
  const merged = buildMergedNodeMap(preferredAppDir, chainsPath, statePath);
  const byRoot = new Map();

  for (const node of merged.values()) {
    const rootKey = (node.rootId || node.conversationId).toLowerCase();
    if (!byRoot.has(rootKey)) {
      byRoot.set(rootKey, []);
    }
    byRoot.get(rootKey).push(node);
  }

  const allChains = [];
  for (const [rootKey, group] of byRoot.entries()) {
    group.sort((a, b) => {
      if (a.generation !== b.generation) return a.generation - b.generation;
      return String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
    });
    const enriched = group.map((n, index) => ({
      index,
      ...enrichNode(n, preferredAppDir),
    }));
    const latest = enriched.reduce((best, cur) => {
      const tCur = cur.handoffAt || cur.createdAt || "";
      const tBest = best ? best.handoffAt || best.createdAt || "" : "";
      return tCur >= tBest ? cur : best;
    }, null);
    const rootNode = enriched[0];
    const chainKind = enriched.some((n) => n.kind === "subagent") ? "subagent" : "main";
    const ownerConversationId =
      enriched.find((n) => n.ownerConversationId)?.ownerConversationId || "";
    const defaultTitle =
      chainKind === "subagent"
        ? lang === "zh"
          ? "子代理接力序列"
          : "Subagent Relay Sequence"
        : getDefaultChainTitle(lang);
    allChains.push({
      rootId: rootNode?.conversationId || rootKey,
      rootTitle: rootNode?.title || defaultTitle,
      kind: chainKind,
      ownerConversationId,
      updatedAt: latest?.handoffAt || latest?.createdAt || null,
      length: enriched.length,
      nodes: enriched,
    });
  }

  allChains.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

  const mainChains = allChains.filter((c) => c.kind !== "subagent");
  const subagentChains = allChains.filter((c) => c.kind === "subagent");
  const chains =
    kind === "main" ? mainChains : kind === "subagent" ? subagentChains : allChains;

  return {
    chainsPath,
    totalChains: chains.length,
    totalMainChains: mainChains.length,
    totalSubagentChains: subagentChains.length,
    totalNodes: chains.reduce((acc, c) => acc + c.length, 0),
    chains,
    mainChains,
    subagentChains,
  };
}
