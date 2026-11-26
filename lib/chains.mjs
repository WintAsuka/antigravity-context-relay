import fs from "node:fs";
import path from "node:path";
import {
  UUID_RE,
  findTranscriptPaths,
  getChainsPath,
  getDigestPath,
  getStatePath,
} from "./paths.mjs";
import { getDefaultChainTitle, getRuntimeLanguage } from "./i18n.mjs";

const CONVERSATION_LINK_RE =
  /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = JSON.stringify(data, null, 2) + "\n";
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    fs.writeFileSync(filePath, content, "utf8");
  }
}

function normalizeRegistry(raw) {
  const nodes = {};
  if (raw && typeof raw.nodes === "object" && !Array.isArray(raw.nodes)) {
    for (const [k, v] of Object.entries(raw.nodes)) {
      if (UUID_RE.test(k) && v && typeof v === "object") {
        const id = String(v.conversationId || k).trim();
        nodes[id.toLowerCase()] = {
          conversationId: id,
          title: v.title || "",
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
  },
  chainsPath = getChainsPath()
) {
  const oldClean = String(oldId || "").trim();
  const newClean = String(newId || "").trim();
  if (!UUID_RE.test(oldClean) || !UUID_RE.test(newClean)) {
    return null;
  }

  const registry = readChainsRegistry(chainsPath);
  const oldKey = oldClean.toLowerCase();
  const newKey = newClean.toLowerCase();
  const now = new Date().toISOString();

  const existingOld = registry.nodes[oldKey] || {
    conversationId: oldClean,
    title: "",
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

  const oldTr = oldTranscriptPath ? { transcriptPath: oldTranscriptPath, fullTranscriptPath: oldFullTranscriptPath } : findTranscriptPaths(oldClean, appDir);
  const newTr = newTranscriptPath ? { transcriptPath: newTranscriptPath, fullTranscriptPath: newFullTranscriptPath } : findTranscriptPaths(newClean, appDir);

  existingOld.title = origTitle || existingOld.title;
  existingOld.modelId = modelId || existingOld.modelId;
  existingOld.model = model || existingOld.model;
  existingOld.appDir = appDir || existingOld.appDir || "antigravity";
  existingOld.transcriptPath = oldTr.transcriptPath || existingOld.transcriptPath;
  existingOld.fullTranscriptPath = oldTr.fullTranscriptPath || existingOld.fullTranscriptPath;
  existingOld.summaryPath = summaryPath || existingOld.summaryPath;
  if (digestPath) existingOld.digestPath = digestPath;
  if (stats && typeof stats === "object") existingOld.stats = stats;
  if (templateId) existingOld.templateId = templateId;
  if (templateName) existingOld.templateName = templateName;
  existingOld.compactedAtHandoff = Boolean(existingOld.compactedAtHandoff || compacted);
  existingOld.handoffAt = now;
  if (!existingOld.children.some((c) => c.toLowerCase() === newKey)) {
    existingOld.children.push(newClean);
  }
  registry.nodes[oldKey] = existingOld;

  const existingNew = registry.nodes[newKey] || {
    conversationId: newClean,
    title: "",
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
  existingNew.parentId = oldClean;
  existingNew.modelId = modelId || existingNew.modelId;
  existingNew.model = model || existingNew.model;
  existingNew.appDir = appDir || existingNew.appDir || existingOld.appDir || "antigravity";
  existingNew.transcriptPath = newTr.transcriptPath || existingNew.transcriptPath;
  existingNew.fullTranscriptPath = newTr.fullTranscriptPath || existingNew.fullTranscriptPath;
  if (templateId && !existingNew.templateId) existingNew.templateId = templateId;
  if (templateName && !existingNew.templateName) existingNew.templateName = templateName;
  existingNew.createdAt = existingNew.createdAt || now;
  registry.nodes[newKey] = existingNew;

  recomputeLineageMeta(registry.nodes);
  writeJsonAtomic(chainsPath, registry);
  return registry;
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
  CONVERSATION_LINK_RE.lastIndex = 0;
  let match;
  while ((match = CONVERSATION_LINK_RE.exec(text)) !== null) {
    const candidate = match[1];
    if (candidate && candidate.toLowerCase() !== selfId.toLowerCase()) {
      return candidate;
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
  const state = readJsonSafe(statePath, {});
  const merged = new Map();

  for (const [k, node] of Object.entries(registry.nodes)) {
    merged.set(k, { ...node });
  }

  for (const [rawId, entry] of Object.entries(state)) {
    if (!UUID_RE.test(rawId) || !entry || typeof entry !== "object") continue;
    const key = rawId.toLowerCase();
    const existing = merged.get(key) || {
      conversationId: rawId,
      title: "",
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
      if (!n.parentId) {
        const tr = findTranscriptPaths(cid, n.appDir || preferredAppDir);
        const src = tr.exists ? tr.transcriptPath : tr.fullExists ? tr.fullTranscriptPath : "";
        const detectedParent = src ? extractParentLinkFromTranscript(src, cid) : "";
        if (detectedParent) n.parentId = detectedParent;
      }
      return n;
    }
    const tr = findTranscriptPaths(cid, preferredAppDir);
    const src = tr.exists ? tr.transcriptPath : tr.fullExists ? tr.fullTranscriptPath : "";
    const detectedParent = src ? extractParentLinkFromTranscript(src, cid) : "";
    const fresh = {
      conversationId: cid,
      title: "",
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

  const chains = [];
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
    chains.push({
      rootId: rootNode?.conversationId || rootKey,
      rootTitle: rootNode?.title || getDefaultChainTitle(lang),
      updatedAt: latest?.handoffAt || latest?.createdAt || null,
      length: enriched.length,
      nodes: enriched,
    });
  }

  chains.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

  return {
    chainsPath,
    totalChains: chains.length,
    totalNodes: merged.size,
    chains,
  };
}
