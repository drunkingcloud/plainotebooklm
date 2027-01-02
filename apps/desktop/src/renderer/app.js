// 渲染层：三栏（来源勾选 / 对话 / 原文抽屉）。引用点击跳原文并高亮命中片。
const $ = (id) => document.getElementById(id);
let conversationId = null;
let currentRequestId = null;
let streamingEl = null;
let streamingBodyEl = null;
let streamingStageEl = null;
let streamingReasoningBox = null;
let streamingReasoningPre = null;
let streamingCitations = new Map();
let cachedFiles = [];
let lastModePlan = null;

function scrollChatToBottom() {
  const scroller = $("chat-scroll") || $("messages");
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}

function formatCharCount(n) {
  const num = Number(n) || 0;
  if (num >= 10000) return `${(num / 10000).toFixed(1)} 万字`;
  return `${num.toLocaleString()} 字`;
}

function setScanStatus(text, isError = false) {
  const el = $("scan-status");
  if (!el) return;
  const msg = String(text ?? "");
  el.textContent = msg;
  const looksError = isError || /^(警告|失败|扫描失败|导入失败|拖入导入失败|切换失败|创建失败|移除失败|删除对话失败)/.test(msg);
  el.classList.toggle("is-error", Boolean(msg) && looksError);
}

function setModeBadge(mode, text, reason = "") {
  const badge = $("mode-badge");
  const warn = $("mode-warning");
  if (badge) {
    badge.className = `mode-pill mode-pill--${mode || "neutral"}`;
    badge.textContent = text;
  }
  if (warn) {
    if (reason) {
      warn.textContent = `⚠ ${reason}`;
      warn.title = reason;
      warn.hidden = false;
    } else {
      warn.textContent = "";
      warn.hidden = true;
    }
  }
}

function syncSourceCount() {
  const chip = $("source-count");
  if (!chip) return;
  const total = cachedFiles.length;
  const checked = getCheckedFileIds().length;
  chip.textContent = total ? `${checked}/${total}` : "0";
}

function autoResizeQuestion() {
  const q = $("question");
  if (!q) return;
  q.style.height = "auto";
  q.style.height = `${Math.min(Math.max(q.scrollHeight, 44), 160)}px`;
}

function renderEmptyState() {
  const emptyEl = $("empty-state");
  const messagesEl = $("messages");
  if (!emptyEl || !messagesEl) return;
  if (messagesEl.children.length > 0) {
    emptyEl.hidden = true;
    return;
  }
  emptyEl.hidden = false;

  const activeNb = cachedNotebooks.find((n) => n.active);
  const nbName = activeNb?.name || "PlainotebookLM";
  const checkedSet = new Set(getCheckedFileIds());
  const checkedFiles = cachedFiles.filter((f) => checkedSet.has(f.id));
  const totalChars = checkedFiles.reduce((sum, f) => sum + (Number(f.charCount) || 0), 0);

  const subParts = [`${cachedFiles.length} 篇来源`];
  if (cachedFiles.length > 0) {
    subParts.push(`已勾选 ${checkedFiles.length} 篇`);
    if (totalChars > 0) subParts.push(`共约 ${formatCharCount(totalChars)}`);
  } else {
    subParts.push("在左侧添加或拖拽 .txt / .md 文件开始阅读与提问");
  }

  const actions = [];
  if (cachedFiles.length === 0) {
    actions.push('<button type="button" class="welcome-action-btn" data-welcome-action="import">+ 添加来源文件</button>');
  } else {
    const secLabel = cachedSections.length > 0 ? `查看章节导览（${cachedSections.length}）` : "生成章节导览";
    actions.push(`<button type="button" class="welcome-action-btn" data-welcome-action="sections">${escapeHtml(secLabel)}</button>`);
    if (checkedFiles.some((f) => !f.summary)) {
      actions.push('<button type="button" class="welcome-action-btn" data-welcome-action="insights">生成报告与问题建议</button>');
    } else {
      actions.push('<button type="button" class="welcome-action-btn" data-welcome-action="reports">打开报告工作室</button>');
    }
  }

  const alertHtml = lastModePlan?.reason
    ? `<div class="welcome-alert">
        <span>⚠ ${escapeHtml(lastModePlan.reason)}（若原目录已移动或重命名，请点击重新扫描或检查笔记本目录）</span>
        <button type="button" class="mini-btn" data-welcome-action="rescan">重新扫描</button>
      </div>`
    : "";

  const summaries = checkedFiles.filter((f) => f.summary);
  const summariesHtml = summaries.length
    ? `<div class="welcome-summaries">${summaries.slice(0, 3).map((f) => `
        <div class="welcome-summary-item">
          ${summaries.length > 1 ? `<h3>${escapeHtml(f.relPath)}</h3>` : ""}
          <p>${escapeHtml(f.summary)}</p>
        </div>`).join("")}</div>`
    : "";

  const seenQ = new Set();
  const questions = [];
  for (const f of checkedFiles) {
    for (const q of f.suggestedQuestions ?? []) {
      const trimmed = String(q ?? "").trim();
      if (trimmed && !seenQ.has(trimmed)) {
        seenQ.add(trimmed);
        questions.push(trimmed);
      }
      if (questions.length >= 6) break;
    }
    if (questions.length >= 6) break;
  }

  const suggestHtml = questions.length
    ? `<div class="welcome-suggest-section">
        <h3>推荐提问</h3>
        <div class="welcome-suggest-grid">${questions.map((q) => `
          <button type="button" class="welcome-suggest-card" data-q="${escapeHtml(q)}">
            <span>${escapeHtml(q)}</span>
            <span class="welcome-suggest-arrow" aria-hidden="true">→</span>
          </button>`).join("")}</div>
      </div>`
    : "";

  emptyEl.innerHTML = `
    <div class="welcome-hero">
      <div class="welcome-hero-top">
        <div>
          <h2 class="welcome-title">${escapeHtml(nbName)}</h2>
          <p class="welcome-sub">${escapeHtml(subParts.join(" · "))}</p>
        </div>
        <div class="welcome-actions">${actions.join("")}</div>
      </div>
      ${alertHtml}
      ${summariesHtml}
    </div>
    ${suggestHtml}
  `;

  emptyEl.querySelectorAll("[data-welcome-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const act = btn.dataset.welcomeAction;
      if (act === "import") $("import-files")?.click();
      else if (act === "sections") $("gen-sections")?.click();
      else if (act === "insights") $("gen-insights")?.click();
      else if (act === "reports") switchMainView("reports");
      else if (act === "rescan") $("rescan")?.click();
    });
  });

  emptyEl.querySelectorAll(".welcome-suggest-card").forEach((card) => {
    card.addEventListener("click", () => {
      $("question").value = card.dataset.q;
      autoResizeQuestion();
      $("ask-form").requestSubmit();
    });
  });
}

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function trimLeading(text) {
  return String(text ?? "").replace(/^\s+/, "");
}

function closeDrawer() {
  document.body.classList.remove("drawer-open");
  $("drawer-body").innerHTML = "";
  $("drawer-meta").textContent = "点击回答中的引用编号查看原文片段。";
}

// 容忍 [1] / [1, 2] / [N1] / [N]1 / 【1】漂移写法，先转义再渲染可点击引用角标。
function renderAnswer(el, text, citationsByNo) {
  const safe = escapeHtml(trimLeading(text));
  el.innerHTML = safe.replace(
    /\[(?:N)?(\d+(?:\s*[,，]\s*\d+)*)\]|\[N\](\d+)|【(\d+(?:\s*[,，]\s*\d+)*)】/g,
    (match, a, b, c) => {
      const raw = a ?? b ?? c;
      if (!raw) return match;
      const parts = raw.split(/[,，]/).map((s) => Number(s.trim())).filter((n) => n > 0);
      const valid = parts.filter((n) => citationsByNo.has(n));
      if (!valid.length) return match;
      return parts.map((n) => (
        citationsByNo.has(n)
          ? `<button type="button" class="cite-badge" data-no="${n}">${n}</button>`
          : `[${n}]`
      )).join("");
    },
  );
  el.querySelectorAll(".cite-badge").forEach((chip) => {
    chip.addEventListener("click", () => showCitation(Number(chip.dataset.no), citationsByNo));
  });
}

async function showCitation(no, citationsByNo) {
  const citation = citationsByNo.get(no);
  if (!citation) return;
  const { locator } = citation;
  document.body.classList.add("drawer-open");
  $("drawer-meta").textContent = `[${no}] ${locator.file}${locator.heading ? " > " + locator.heading : ""} · L${locator.startLine}-L${locator.endLine}`;
  const chunks = locator.chunkId > 0 ? await window.kb.readSource(locator.chunkId, 1) : [];
  if (!chunks.length) {
    // chunk 已被重索引删除：用引用快照还原当时依据
    $("drawer-body").innerHTML = `<div class="chunk hit">
      <div class="loc">${escapeHtml(locator.file)} · L${locator.startLine}-L${locator.endLine}（引用快照）</div>
      <pre>${escapeHtml(locator.text)}</pre></div>`;
    return;
  }
  $("drawer-body").innerHTML = chunks.map((chunk) => `
    <div class="chunk ${chunk.chunkId === locator.chunkId ? "hit" : ""}">
      <div class="loc">${escapeHtml(chunk.file)} · L${chunk.startLine}-L${chunk.endLine}</div>
      <pre>${escapeHtml(chunk.text)}</pre>
    </div>`).join("");
}

function getCheckedFileIds() {
  return [...document.querySelectorAll("#source-list input:checked")].map((i) => Number(i.value));
}

function isDeepMode() {
  return Boolean($("deep-mode")?.checked);
}

function formatCacheTag(usage) {
  if (!usage || !usage.promptTokens || !usage.cacheHitTokens) return "";
  const pct = Math.min(100, Math.round((usage.cacheHitTokens / usage.promptTokens) * 100));
  return pct > 0 ? ` · 缓存命中 ${pct}%` : "";
}

function modeLabel(mode, estimatedTokens, threshold, checkedCount, segmentInfo, usage) {
  if (mode === "none") return "未勾选来源";
  const cachePart = formatCacheTag(usage);
  if (mode === "full-read") return `全文直读（约 ${estimatedTokens} / ${threshold} tokens${cachePart}）`;
  const countPart = typeof checkedCount === "number" ? `已选 ${checkedCount} 篇 · ` : "";
  if (mode === "segmented") {
    const segPart = segmentInfo ? `${segmentInfo}${cachePart}` : `${countPart}上限 ${threshold} tokens`;
    return `分段精读（${segPart}）`;
  }
  if (mode === "agentic") return `多步翻书（${countPart}上限 ${threshold} tokens${cachePart}）`;
  return `混合检索（${countPart}上限 ${threshold} tokens${cachePart}）`;
}

const MODE_TAGS = {
  "full-read": "全文直读",
  segmented: "分段精读",
  agentic: "多步翻书",
  retrieval: "混合检索",
};

function syncAskButtonState() {
  const askBtn = $("ask-button");
  const questionEl = $("question");
  const hintEl = $("composer-hint");
  if (currentRequestId) {
    askBtn.textContent = "停止";
    askBtn.classList.add("stop-btn");
    askBtn.type = "button";
    askBtn.disabled = false;
    if (hintEl) {
      hintEl.textContent = "正在生成回答，点击右侧可随时停止";
      hintEl.classList.remove("is-warn");
    }
    return;
  }
  askBtn.textContent = "提问";
  askBtn.classList.remove("stop-btn");
  askBtn.type = "submit";
  const count = getCheckedFileIds().length;
  askBtn.disabled = count === 0;
  questionEl.placeholder = count === 0
    ? "请先在左侧勾选至少一个来源文件"
    : "向选中的资料提问…";
  if (hintEl) {
    hintEl.textContent = count === 0
      ? "请先在左侧勾选至少一个来源文件"
      : "Enter 发送 · Shift+Enter 换行";
    hintEl.classList.toggle("is-warn", count === 0);
  }
}

async function refreshModeBadge() {
  const allowedFileIds = getCheckedFileIds();
  syncSourceCount();
  syncAskButtonState();
  if (allowedFileIds.length === 0) {
    lastModePlan = { mode: "none", reason: "" };
    setModeBadge("none", "未勾选来源", "");
    renderEmptyState();
    return;
  }
  try {
    const plan = await window.kb.chatMode(allowedFileIds, isDeepMode());
    lastModePlan = plan;
    const text = "模式：" + modeLabel(plan.mode, plan.estimatedTokens, plan.threshold, allowedFileIds.length);
    setModeBadge(plan.mode, text, plan.reason || "");
  } catch {
    lastModePlan = null;
    setModeBadge("neutral", "模式：—", "");
  }
  renderEmptyState();
}

function appendMessageActions(el, question, answer, citations, citationsByNo) {
  const bar = document.createElement("div");
  bar.className = "msg-actions";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "复制";
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(trimLeading(answer));
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
    } catch {
      copyBtn.textContent = "复制失败";
    }
  });
  bar.appendChild(copyBtn);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.textContent = "存为笔记";
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    try {
      const note = await window.kb.saveNote(question ?? "", answer, citations ?? []);
      saveBtn.textContent = `已存入 ${note.relPath}，默认不勾选`;
      await refreshSources();
    } catch (err) {
      saveBtn.textContent = String(err.message ?? err);
      saveBtn.disabled = false;
    }
  });
  bar.appendChild(saveBtn);

  const refCount = citations?.length ?? 0;
  const refBtn = document.createElement("button");
  refBtn.type = "button";
  refBtn.textContent = `参考来源 (${refCount})`;
  refBtn.disabled = refCount === 0;
  refBtn.addEventListener("click", () => {
    const first = citations?.[0];
    if (first) showCitation(first.displayNo, citationsByNo);
  });
  bar.appendChild(refBtn);

  el.appendChild(bar);
}

function appendMessage(role, content, citations, mode, questionText) {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  if (role === "assistant") {
    if (mode) {
      const tag = document.createElement("div");
      tag.className = "mode-tag";
      tag.textContent = MODE_TAGS[mode] ?? "混合检索";
      el.appendChild(tag);
    }
    const citationsByNo = new Map((citations ?? []).map((c) => [c.displayNo, c]));
    const body = document.createElement("div");
    body.className = "answer-body";
    renderAnswer(body, content, citationsByNo);
    el.appendChild(body);
    appendMessageActions(el, questionText, content, citations ?? [], citationsByNo);
  } else {
    el.textContent = content;
  }
  $("messages").appendChild(el);
  return el;
}

async function refreshHistorySelect() {
  const select = $("history-select");
  if (!select) return;
  try {
    const list = await window.kb.listConversations();
    select.innerHTML = '<option value="">历史对话</option>' + list.map((c) => {
      const title = c.title || `对话 #${c.id}`;
      const selected = c.id === conversationId ? " selected" : "";
      return `<option value="${c.id}"${selected}>${escapeHtml(title)} (${c.messageCount})</option>`;
    }).join("");
  } catch { /* ignore */ }
  const delBtn = $("delete-chat");
  if (delBtn) {
    delBtn.disabled = !conversationId;
    delBtn.hidden = !conversationId;
  }
}

let cachedNotebooks = [];
async function refreshNotebooks() {
  const select = $("notebook-select");
  if (!select) return;
  try {
    cachedNotebooks = await window.kb.listNotebooks();
    if (!cachedNotebooks.length) {
      select.innerHTML = '<option value="">尚未创建笔记本</option>';
    } else {
      select.innerHTML = cachedNotebooks.map((nb) => {
        const selected = nb.active ? " selected" : "";
        return `<option value="${escapeHtml(nb.id)}"${selected}>${escapeHtml(nb.name)}</option>`;
      }).join("");
    }
    const manageBtn = $("manage-notebook");
    if (manageBtn) manageBtn.disabled = cachedNotebooks.length === 0;
    renderEmptyState();
  } catch { /* ignore */ }
}

function renderConversation(conv) {
  $("messages").innerHTML = "";
  conversationId = conv?.id ?? null;
  let lastQuestion = "";
  for (const msg of conv?.messages ?? []) {
    if (msg.role === "user") lastQuestion = msg.content;
    appendMessage(msg.role, msg.content, msg.citations, msg.mode, lastQuestion);
  }
  renderEmptyState();
  scrollChatToBottom();
}

async function restoreConversation() {
  const conv = await window.kb.latestConversation();
  renderConversation(conv);
  await refreshHistorySelect();
}

async function refreshSources() {
  const files = await window.kb.listSources();
  cachedFiles = files;
  $("source-list").innerHTML = files.map((f) => {
    const checked = !f.isAiNote;
    return `
    <li class="source-item ${checked ? "is-checked" : ""}">
      <div class="source-row">
        <label>
          <input type="checkbox" value="${f.id}" data-ai="${f.isAiNote ? "1" : "0"}" ${checked ? "checked" : ""}>
          <span>${escapeHtml(f.relPath)}</span>
        </label>
        <button type="button" class="remove-source" data-id="${f.id}" data-name="${escapeHtml(f.relPath)}" title="移除此来源">×</button>
      </div>
      <div class="source-meta-row">
        <span class="source-meta">${formatCharCount(f.charCount)} · ${escapeHtml(f.encoding)}${f.isAiNote ? '<span class="ai-badge">AI 笔记</span>' : ""}</span>
        ${f.summary ? '<button type="button" class="source-summary-toggle" aria-expanded="false">摘要</button>' : ""}
      </div>
      ${f.summary ? `<div class="source-summary-drawer" hidden>${escapeHtml(f.summary)}</div>` : ""}
    </li>`;
  }).join("")
    || '<li class="source-empty">暂无来源<br>点击上方区域或拖拽 .txt / .md 文件导入</li>';

  document.querySelectorAll("#source-list input[type=checkbox]").forEach((box) => {
    box.addEventListener("change", () => {
      box.closest(".source-item")?.classList.toggle("is-checked", box.checked);
      refreshModeBadge();
    });
  });

  document.querySelectorAll(".source-summary-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const drawer = btn.closest(".source-item")?.querySelector(".source-summary-drawer");
      if (!drawer) return;
      const expanded = drawer.hidden;
      drawer.hidden = !expanded;
      btn.setAttribute("aria-expanded", String(expanded));
      btn.textContent = expanded ? "收起" : "摘要";
    });
  });

  document.querySelectorAll(".remove-source").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const fileId = Number(btn.dataset.id);
      const name = btn.dataset.name || `#${fileId}`;
      if (!confirm(`确定要移除来源「${name}」吗？`)) return;
      try {
        const res = await window.kb.removeSource(fileId);
        if (res.removed) {
          setScanStatus(res.managedDeleted
            ? `已移除「${name}」及其导入副本。`
            : `已从索引移除「${name}」（外部目录原文件保留）。`);
          await refreshSources();
          await refreshNotebooks();
        }
      } catch (err) { setScanStatus(`移除失败：${err.message ?? err}`, true); }
    });
  });
  await refreshSectionButton();
  await refreshModeBadge();
}

async function refreshConfig() {
  const config = await window.kb.getConfig();
  const displayPath = config.notebookPath || "尚未选择目录";
  $("notebook-path").textContent = displayPath;
  $("notebook-path").title = displayPath;
  if (!config.fts5) setScanStatus("警告：当前 Electron 的 SQLite 未编译 FTS5。", true);
  return config;
}

const PHASE_LABEL = {
  walking: "正在扫描目录", indexing: "正在索引", embedding: "正在生成向量（调用 embedding 模型）",
  unchanged: "未变更，跳过", skipped: "已跳过", done: "完成",
};
let scanStartedAt = 0;
window.kb.onScanProgress((p) => {
  if (!scanStartedAt) scanStartedAt = Date.now();
  const secs = Math.round((Date.now() - scanStartedAt) / 1000);
  const file = p.currentFile ? `：${p.currentFile}` : "";
  setScanStatus(
    `${PHASE_LABEL[p.phase] ?? p.phase} ${p.doneFiles}/${p.totalFiles} 个文件，已嵌入 ${p.embeddedChunks} 片（已用 ${secs} 秒）${file}`,
  );
  if (p.phase === "done") scanStartedAt = 0;
});
window.kb.onScanError((message) => {
  scanStartedAt = 0;
  setScanStatus(`扫描失败：${message}`, true);
});
function beginScan() {
  scanStartedAt = Date.now();
  setScanStatus("正在扫描目录…");
}
function reportScan(scan) {
  scanStartedAt = 0;
  setScanStatus(
    `已索引 ${scan.indexed.length} 个文件，未变 ${scan.unchanged.length}，跳过 ${scan.skipped.length}，嵌入 ${scan.embeddedChunks} 片。`,
  );
}

async function switchNotebookView() {
  closeDrawer();
  await refreshConfig();
  await refreshNotebooks();
  await refreshSources();
  await restoreConversation();
  await refreshReports().catch(() => {});
}

function reportImportResult(res) {
  scanStartedAt = 0;
  const parts = [];
  if (res.imported?.length) parts.push(`已导入 ${res.imported.length} 个文件`);
  if (res.skipped?.length) parts.push(`跳过 ${res.skipped.length} 个非 .txt/.md 文件`);
  if (res.scan) parts.push(`嵌入 ${res.scan.embeddedChunks} 片`);
  setScanStatus(parts.length ? `${parts.join("，")}。` : "未导入任何文件。");
}

$("notebook-select").addEventListener("change", async () => {
  const id = $("notebook-select").value;
  if (!id) return;
  try {
    if (currentRequestId) {
      window.kb.chatAbort(currentRequestId).catch(() => {});
      currentRequestId = null;
      syncAskButtonState();
    }
    await window.kb.switchNotebook(id);
    setScanStatus("");
    await switchNotebookView();
  } catch (err) { setScanStatus(`切换失败：${err.message ?? err}`, true); }
});

const newNbDialog = $("new-notebook-dialog");
$("new-notebook").addEventListener("click", () => {
  const form = $("new-notebook-form");
  form.name.value = "";
  form.mode.value = "managed";
  newNbDialog.showModal();
});
$("create-notebook-submit").addEventListener("click", async (event) => {
  event.preventDefault();
  const form = $("new-notebook-form");
  const mode = form.mode.value;
  const name = form.name.value.trim();
  newNbDialog.close();
  if (mode === "folder") beginScan();
  try {
    const created = await window.kb.createNotebook({ name, mode });
    if (!created) { scanStartedAt = 0; setScanStatus(""); return; }
    if (created.scan) reportScan(created.scan);
    else setScanStatus(`已创建笔记本「${created.name}」，可拖拽或点击导入文件。`);
    await switchNotebookView();
  } catch (err) { scanStartedAt = 0; setScanStatus(`创建失败：${err.message ?? err}`, true); }
});

const manageNbDialog = $("manage-notebook-dialog");
$("manage-notebook").addEventListener("click", () => {
  const active = cachedNotebooks.find((n) => n.active);
  if (!active) return;
  const form = $("manage-notebook-form");
  form.name.value = active.name;
  $("delete-managed-row").hidden = !active.managed;
  form.removeManagedFiles.checked = true;
  $("manage-notebook-note").textContent = active.managed
    ? `自由笔记本 · ${active.fileCount} 篇来源 · 托管目录：${active.rootPath}`
    : `关联本地目录 · ${active.fileCount} 篇来源 · ${active.rootPath}（删除笔记本不会删除硬盘原文件）`;
  manageNbDialog.showModal();
});
$("suggest-notebook-title")?.addEventListener("click", async () => {
  const active = cachedNotebooks.find((n) => n.active);
  if (!active) return;
  const btn = $("suggest-notebook-title");
  const note = $("manage-notebook-note");
  btn.disabled = true;
  btn.textContent = "思考中…";
  try {
    const res = await window.kb.suggestNotebookTitle(active.id);
    if (res?.title) {
      $("manage-notebook-form").name.value = res.title;
      note.textContent = res.source === "llm"
        ? `已综合全部来源生成建议名称「${res.title}」，点击「保存名称」生效。`
        : `离线建议名称「${res.title}」（未开启云端模型），点击「保存名称」生效。`;
    }
  } catch (err) {
    note.textContent = `建议名称失败：${err.message ?? err}`;
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ AI 建议名称";
  }
});
$("rename-notebook-submit").addEventListener("click", async (event) => {
  event.preventDefault();
  const active = cachedNotebooks.find((n) => n.active);
  if (!active) return;
  const newName = $("manage-notebook-form").name.value.trim();
  if (!newName) return;
  try {
    await window.kb.renameNotebook(active.id, newName);
    manageNbDialog.close();
    await refreshNotebooks();
    setScanStatus(`已重命名为「${newName}」。`);
  } catch (err) { $("manage-notebook-note").textContent = `重命名失败：${err.message ?? err}`; }
});
$("delete-notebook-btn").addEventListener("click", async () => {
  const active = cachedNotebooks.find((n) => n.active);
  if (!active) return;
  const removeFiles = active.managed && $("manage-notebook-form").removeManagedFiles.checked;
  if (!confirm(`确定删除笔记本「${active.name}」及其所有对话和索引吗？`)) return;
  try {
    await window.kb.deleteNotebook(active.id, removeFiles);
    manageNbDialog.close();
    setScanStatus(`已删除笔记本「${active.name}」。`);
    await switchNotebookView();
  } catch (err) { $("manage-notebook-note").textContent = `删除失败：${err.message ?? err}`; }
});

$("import-files").addEventListener("click", async () => {
  beginScan();
  try {
    const res = await window.kb.importFilesDialog();
    reportImportResult(res);
    await refreshConfig();
    await refreshNotebooks();
    await refreshSources();
  } catch (err) { scanStartedAt = 0; setScanStatus(`导入失败：${err.message ?? err}`, true); }
});

const sourcesPane = $("sources-pane");
let dragDepth = 0;
sourcesPane.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragDepth += 1;
  sourcesPane.classList.add("drop-active");
});
sourcesPane.addEventListener("dragover", (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
});
sourcesPane.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) sourcesPane.classList.remove("drop-active");
});
sourcesPane.addEventListener("drop", async (e) => {
  e.preventDefault();
  dragDepth = 0;
  sourcesPane.classList.remove("drop-active");
  const dropped = Array.from(e.dataTransfer?.files ?? []);
  const paths = dropped.map((f) => window.kb.getPathForFile?.(f) || "").filter(Boolean);
  if (!paths.length) return;
  beginScan();
  try {
    const res = await window.kb.importPaths(paths);
    reportImportResult(res);
    await refreshConfig();
    await refreshNotebooks();
    await refreshSources();
  } catch (err) { scanStartedAt = 0; setScanStatus(`拖入导入失败：${err.message ?? err}`, true); }
});

$("delete-chat").addEventListener("click", async () => {
  if (!conversationId) return;
  if (!confirm("确定删除当前这条对话记录吗？")) return;
  if (currentRequestId) {
    window.kb.chatAbort(currentRequestId).catch(() => {});
    currentRequestId = null;
    syncAskButtonState();
  }
  try {
    await window.kb.deleteConversation(conversationId);
    conversationId = null;
    await restoreConversation();
  } catch (err) { setScanStatus(`删除对话失败：${err.message ?? err}`, true); }
});

$("rescan").addEventListener("click", async () => {
  beginScan();
  try {
    reportScan(await window.kb.scan());
    await refreshSources();
  } catch (err) { scanStartedAt = 0; setScanStatus(`失败：${err.message ?? err}`, true); }
});

$("gen-insights").addEventListener("click", async () => {
  const btn = $("gen-insights");
  btn.disabled = true;
  setScanStatus("正在生成摘要与建议问题…");
  try {
    const { generated, renamed } = await window.kb.generateInsights();
    const parts = [];
    if (generated) parts.push(`已为 ${generated} 个来源生成摘要与推荐问题`);
    if (renamed) parts.push(`已自动命名为「${renamed}」`);
    setScanStatus(parts.length ? `${parts.join("，")}。` : "所有来源已有摘要，已为你打开报告工作室。");
    await refreshNotebooks();
    await refreshSources();
    if (!generated) switchMainView("reports");
  } catch (err) { setScanStatus(String(err.message ?? err), true); }
  btn.disabled = false;
});

// ---- 主视图切换（对话 | 报告）与报告工作室 ----
let activeMainView = "chat";
let cachedReports = [];
let selectedReportId = null;
// 并发报告任务表：requestId -> { requestId, notebookId, notebookName, templateKey, title, customPrompt, allowedFileIds, status, raw, reasoning, error }
const runningReports = new Map();
let activeReportRequestId = null;
let reportProgressRenderTimer = null;
let streamingReportRenderTimer = null;

function getCurrentNotebookId() {
  return $("notebook-select")?.value || "";
}

function getCurrentNotebookName() {
  const sel = $("notebook-select");
  if (!sel || sel.selectedIndex < 0) return "";
  return sel.options[sel.selectedIndex]?.textContent || "";
}

function formatInlineMarkdown(rawText, citationsByNo) {
  let html = escapeHtml(rawText);
  // 行内代码先占位，避免内部星号或编号被误处理
  const codeSlots = [];
  html = html.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  html = html.replace(
    /\[(?:N)?(\d+(?:\s*[,，]\s*\d+)*)\]|\[N\](\d+)|【(\d+(?:\s*[,，]\s*\d+)*)】/g,
    (match, a, b, c) => {
      const raw = a ?? b ?? c;
      if (!raw) return match;
      const parts = raw.split(/[,，]/).map((s) => Number(s.trim())).filter((n) => n > 0);
      const valid = parts.filter((n) => citationsByNo.has(n));
      if (!valid.length) return match;
      return parts.map((n) => (
        citationsByNo.has(n)
          ? `<button type="button" class="cite-badge" data-no="${n}">${n}</button>`
          : `[${n}]`
      )).join("");
    },
  );
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeSlots[Number(i)] ?? "");
  return html;
}

function renderReportMarkdown(el, text, citationsByNo) {
  const lines = trimLeading(String(text || "")).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  const isTableSep = (line) => /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
  const splitTableRow = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) { i += 1; continue; }

    // 代码块
    if (/^```/.test(trimmed)) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // 标题
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${formatInlineMarkdown(hMatch[2], citationsByNo)}</h${lvl}>`);
      i += 1;
      continue;
    }

    // 分隔线
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      out.push("<hr>");
      i += 1;
      continue;
    }

    // Markdown 表格
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${formatInlineMarkdown(h, citationsByNo)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${formatInlineMarkdown(r[idx] ?? "", citationsByNo)}</td>`).join("")}</tr>`).join("")}</tbody>`;
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // 引用块
    if (/^>\s?/.test(trimmed)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote>${quoteLines.map((q) => formatInlineMarkdown(q, citationsByNo)).join("<br>")}</blockquote>`);
      continue;
    }

    // 无序列表
    if (/^[-*•]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInlineMarkdown(lines[i].trim().replace(/^[-*•]\s+/, ""), citationsByNo)}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // 有序列表
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInlineMarkdown(lines[i].trim().replace(/^\d+[.)]\s+/, ""), citationsByNo)}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // 普通段落（合并连续非特殊行）
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(?:```|#{1,4}\s+|>\s?|[-*•]\s+|\d+[.)]\s+|(?:---+|\*\*\*+|___+)$)/.test(lines[i].trim()) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    out.push(`<p>${paraLines.map((p) => formatInlineMarkdown(p, citationsByNo)).join("<br>")}</p>`);
  }

  el.innerHTML = out.join("");
  el.querySelectorAll(".cite-badge").forEach((chip) => {
    chip.addEventListener("click", () => showCitation(Number(chip.dataset.no), citationsByNo));
  });
}

function getRunningJobs(onlyCurrentNotebook = false) {
  const curNbId = getCurrentNotebookId();
  return [...runningReports.values()].filter(
    (j) => j.status === "running" && (!onlyCurrentNotebook || !curNbId || j.notebookId === curNbId),
  );
}

function getNotebookJobs() {
  const curNbId = getCurrentNotebookId();
  return [...runningReports.values()].filter((j) => !curNbId || j.notebookId === curNbId);
}

function formatJobProgressText(job) {
  if (job.status === "error") return "生成失败";
  if (job.status === "aborted") return "已停止";
  if (job.raw.length > 0) return `已输出 ${job.raw.length} 字`;
  if (job.reasoning.length > 0) return `思考中 ${job.reasoning.length} 字`;
  return "准备中…";
}

function syncReportProgressUi() {
  const activeJobs = getRunningJobs(false);
  const curNbId = getCurrentNotebookId();
  // 1. 顶部「报告」Tab 实时角标
  const reportsTab = document.querySelector('[data-main-view="reports"]');
  if (reportsTab) {
    reportsTab.textContent = activeJobs.length ? `报告 (${activeJobs.length})` : "报告";
  }
  // 2. 左侧边栏实时进度条（跨笔记本展示，点击自动切回对应笔记本并查看流式进展）
  const jobsBar = $("report-jobs-bar");
  if (jobsBar) {
    jobsBar.textContent = "";
    if (!activeJobs.length) {
      jobsBar.hidden = true;
    } else {
      jobsBar.hidden = false;
      for (const job of activeJobs) {
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = "report-job-pill";
        pill.title = "点击查看该报告实时生成进度";
        const left = document.createElement("span");
        left.className = "report-job-pill-left";
        const dot = document.createElement("span");
        dot.className = "report-pulse-dot";
        const name = document.createElement("span");
        const prefix = job.notebookId && curNbId && job.notebookId !== curNbId && job.notebookName
          ? `[${job.notebookName}] `
          : "";
        name.textContent = `${prefix}生成报告：${job.title}`;
        left.append(dot, name);
        const meta = document.createElement("span");
        meta.className = "report-job-pill-meta";
        meta.textContent = formatJobProgressText(job);
        pill.append(left, meta);
        pill.addEventListener("click", async () => {
          if (job.notebookId && job.notebookId !== getCurrentNotebookId()) {
            try {
              await window.kb.switchNotebook(job.notebookId);
              await switchNotebookView();
            } catch { /* ignore */ }
          }
          switchMainView("reports");
          showRunningReport(job.requestId);
        });
        jobsBar.appendChild(pill);
      }
    }
  }
}

function scheduleStreamingReportRender(reqId) {
  if (streamingReportRenderTimer) return;
  streamingReportRenderTimer = setTimeout(() => {
    streamingReportRenderTimer = null;
    if (activeReportRequestId !== reqId) return;
    const job = runningReports.get(reqId);
    if (!job) return;
    $("report-reader-badge").textContent = formatJobProgressText(job);
    if (job.raw) renderReportMarkdown($("report-reader-body"), job.raw, new Map());
    if (job.reasoning) {
      $("report-reasoning-box").hidden = false;
      $("report-reasoning-pre").textContent = job.reasoning;
    }
  }, 80);
}

function scheduleReportProgressRefresh() {
  if (reportProgressRenderTimer) return;
  reportProgressRenderTimer = setTimeout(() => {
    reportProgressRenderTimer = null;
    syncReportProgressUi();
    renderReportHistory();
  }, 220);
}

function switchMainView(viewName) {
  activeMainView = viewName === "reports" ? "reports" : "chat";
  const isReports = activeMainView === "reports";
  const chatScroll = $("chat-scroll");
  const composerWrap = document.querySelector(".composer-wrap");
  const reportsView = $("reports-view");
  const headerActions = document.querySelector(".header-actions");
  if (chatScroll) chatScroll.hidden = isReports;
  if (composerWrap) composerWrap.hidden = isReports;
  if (reportsView) reportsView.hidden = !isReports;
  if (headerActions) headerActions.hidden = isReports;
  document.querySelectorAll("[data-main-view]").forEach((btn) => {
    const active = btn.dataset.mainView === activeMainView;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  if (isReports) {
    renderReportPresets();
    refreshReports().catch(() => {});
  }
}

document.querySelectorAll("[data-main-view]").forEach((btn) => {
  btn.addEventListener("click", () => switchMainView(btn.dataset.mainView));
});

const DEFAULT_REPORT_PRESETS = [
  { key: "briefing", name: "简报文档", shortDesc: "执行摘要、核心主题与关键发现速览" },
  { key: "study-guide", name: "学习指南", shortDesc: "核心概念术语表、自测问答与深度思考题" },
  { key: "faq", name: "常见问题", shortDesc: "提炼 6–10 个高频核心问题与源锚定解答" },
  { key: "timeline", name: "脉络与实体", shortDesc: "按时间/阶段梳理演进脉络与核心实体清单" },
];

let reportPresets = DEFAULT_REPORT_PRESETS;
let suggestedFormats = [];

function renderReportPresets() {
  const grid = $("report-presets-grid");
  if (!grid) return;
  grid.textContent = "";
  const runningKeys = new Set(getRunningJobs(true).map((j) => j.templateKey));
  for (const tpl of reportPresets) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "report-preset-card";
    const head = document.createElement("span");
    head.className = "report-preset-head";
    const title = document.createElement("span");
    title.className = "report-preset-title";
    title.textContent = tpl.name;
    head.appendChild(title);
    if (runningKeys.has(tpl.key)) {
      const tag = document.createElement("span");
      tag.className = "report-running-tag";
      tag.textContent = "生成中…";
      head.appendChild(tag);
    }
    const desc = document.createElement("span");
    desc.className = "report-preset-desc";
    desc.textContent = tpl.shortDesc;
    card.append(head, desc);
    card.addEventListener("click", () => startReportGeneration({ templateKey: tpl.key, customTitle: tpl.name }));
    grid.appendChild(card);
  }
}

function renderSuggestedFormats() {
  const wrap = $("report-suggested-wrap");
  const grid = $("report-suggested-grid");
  if (!wrap || !grid) return;
  if (!suggestedFormats.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  grid.textContent = "";
  const runningTitles = new Set(getRunningJobs(true).map((j) => j.title));
  for (const fmt of suggestedFormats) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "report-preset-card";
    const head = document.createElement("span");
    head.className = "report-preset-head";
    const title = document.createElement("span");
    title.className = "report-preset-title";
    title.textContent = `✨ ${fmt.title}`;
    head.appendChild(title);
    if (runningTitles.has(fmt.title)) {
      const tag = document.createElement("span");
      tag.className = "report-running-tag";
      tag.textContent = "生成中…";
      head.appendChild(tag);
    }
    const desc = document.createElement("span");
    desc.className = "report-preset-desc";
    desc.textContent = fmt.description;
    card.append(head, desc);
    card.addEventListener("click", () =>
      startReportGeneration({ templateKey: "suggested", customTitle: fmt.title, customPrompt: fmt.prompt }));
    grid.appendChild(card);
  }
}

function renderReportHistory() {
  const box = $("report-history-list");
  if (!box) return;
  box.textContent = "";
  const jobs = getNotebookJobs();
  if (!jobs.length && !cachedReports.length) {
    const empty = document.createElement("span");
    empty.className = "muted";
    empty.textContent = "尚无已保存报告，点击上方模板即可生成（支持同时生成多份）。";
    box.appendChild(empty);
    return;
  }
  // 1. 进行中/刚出错的报告置顶展示，随时可点回查看流式进展
  for (const job of jobs) {
    const chip = document.createElement("button");
    chip.type = "button";
    const isActive = activeReportRequestId === job.requestId;
    chip.className = `report-history-chip${job.status === "running" ? " is-running" : ""}${job.status === "error" ? " is-error" : ""}${isActive ? " is-active" : ""}`;
    if (job.status === "running") {
      const dot = document.createElement("span");
      dot.className = "report-pulse-dot";
      chip.appendChild(dot);
    }
    const label = document.createElement("span");
    label.textContent = `${job.title}（${formatJobProgressText(job)}）`;
    chip.appendChild(label);
    chip.addEventListener("click", () => showRunningReport(job.requestId));
    box.appendChild(chip);
  }
  // 2. 已保存报告
  for (const rep of cachedReports) {
    const chip = document.createElement("button");
    chip.type = "button";
    const isActive = !activeReportRequestId && rep.id === selectedReportId;
    chip.className = `report-history-chip${isActive ? " is-active" : ""}`;
    chip.textContent = rep.title || "未命名报告";
    chip.addEventListener("click", () => showReport(rep));
    box.appendChild(chip);
  }
}

const REPORT_MODE_LABELS = {
  "full-read": "全文直读",
  "book-map": "全书地图 + 代表原文",
  sampled: "均匀采样",
};

function showRunningReport(reqId) {
  const job = runningReports.get(reqId);
  const reader = $("report-reader");
  if (!reader || !job) return;
  activeReportRequestId = reqId;
  selectedReportId = null;
  reader.hidden = false;
  $("report-reader-title").textContent = job.status === "running" ? `${job.title}（生成中…）` : job.title;
  $("report-reader-badge").textContent = formatJobProgressText(job);
  $("report-reader-hint").hidden = true;
  $("report-abort-btn").hidden = job.status !== "running";
  $("report-retry-btn").hidden = job.status !== "error";
  $("report-dismiss-btn").hidden = job.status === "running";
  $("report-copy-btn").hidden = true;
  $("report-export-btn").hidden = true;
  $("report-savenote-btn").hidden = true;
  $("report-delete-btn").hidden = true;
  const hasReasoning = Boolean(job.reasoning);
  $("report-reasoning-box").hidden = !hasReasoning;
  $("report-reasoning-pre").textContent = job.reasoning || "";
  if (job.status === "error") {
    $("report-reader-body").textContent = `生成失败：${job.error || "未知错误"}`;
  } else if (job.raw) {
    renderReportMarkdown($("report-reader-body"), job.raw, new Map());
  } else {
    $("report-reader-body").textContent = job.status === "aborted" ? "已停止生成。" : "正在阅读资料并组织报告结构…";
  }
  renderReportHistory();
}

function showReport(report, hint = "") {
  const reader = $("report-reader");
  if (!reader) return;
  if (!report) {
    if (!activeReportRequestId) reader.hidden = true;
    selectedReportId = null;
    return;
  }
  activeReportRequestId = null;
  selectedReportId = report.id;
  reader.hidden = false;
  $("report-reader-title").textContent = report.title || "资料报告";
  const modeText = REPORT_MODE_LABELS[report.mode] || report.mode || "";
  const timeText = report.createdAt ? String(report.createdAt).slice(0, 16).replace("T", " ") : "";
  $("report-reader-badge").textContent = [modeText, timeText].filter(Boolean).join(" · ");
  const hintEl = $("report-reader-hint");
  if (hintEl) {
    hintEl.textContent = hint || "";
    hintEl.hidden = !hint;
  }
  $("report-abort-btn").hidden = true;
  $("report-retry-btn").hidden = true;
  $("report-dismiss-btn").hidden = true;
  $("report-copy-btn").hidden = false;
  $("report-export-btn").hidden = false;
  $("report-savenote-btn").hidden = false;
  $("report-delete-btn").hidden = false;
  $("report-reasoning-box").hidden = true;
  $("report-reasoning-pre").textContent = "";
  const map = new Map((report.citations ?? []).map((c) => [c.displayNo, c]));
  renderReportMarkdown($("report-reader-body"), report.content || "", map);
  renderReportHistory();
}

async function refreshReports() {
  try {
    const tpls = await window.kb.listReportTemplates();
    if (Array.isArray(tpls) && tpls.length) reportPresets = tpls;
  } catch { /* fallback */ }
  renderReportPresets();
  renderSuggestedFormats();
  cachedReports = await window.kb.listReports();
  const curNbId = getCurrentNotebookId();
  const activeJob = activeReportRequestId ? runningReports.get(activeReportRequestId) : null;
  if (activeJob && (!curNbId || activeJob.notebookId === curNbId)) {
    showRunningReport(activeReportRequestId);
  } else {
    activeReportRequestId = null;
    const curNbJobs = getNotebookJobs();
    const existing = cachedReports.find((r) => r.id === selectedReportId) ?? cachedReports[0] ?? null;
    if (existing) showReport(existing);
    else if (curNbJobs.length) showRunningReport(curNbJobs[0].requestId);
    else showReport(null);
  }
  renderReportHistory();
  syncReportProgressUi();
}

async function startReportGeneration({ templateKey, customTitle = "", customPrompt = "", allowedFileIds: presetFileIds = null }) {
  const allowedFileIds = Array.isArray(presetFileIds) && presetFileIds.length ? presetFileIds : getCheckedFileIds();
  if (!allowedFileIds.length) {
    setScanStatus("请先在左侧勾选至少一个来源文件后再生成报告。", true);
    return;
  }
  const nbId = getCurrentNotebookId();
  const nbName = getCurrentNotebookName();
  const title = String(customTitle || "").trim() || reportPresets.find((t) => t.key === templateKey)?.name || "自定义报告";

  // 防止手滑双击同一预设模板重复扣 token；自定义报告允许并发多份
  if (templateKey !== "custom") {
    const dup = getRunningJobs(true).find(
      (j) => j.templateKey === templateKey && (templateKey !== "suggested" || j.title === title),
    );
    if (dup) {
      if (activeMainView !== "reports") switchMainView("reports");
      showRunningReport(dup.requestId);
      setScanStatus(`「${title}」正在生成中，已为你切到实时进度。`);
      return;
    }
    // 清理同笔记本下该模板之前的失败残留
    for (const [id, j] of runningReports.entries()) {
      if (j.notebookId === nbId && j.status === "error" && j.templateKey === templateKey && j.title === title) {
        runningReports.delete(id);
      }
    }
  }

  const reqId = `rep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    requestId: reqId,
    notebookId: nbId,
    notebookName: nbName,
    templateKey,
    title,
    customPrompt,
    allowedFileIds,
    status: "running",
    raw: "",
    reasoning: "",
    error: "",
  };
  runningReports.set(reqId, job);
  activeReportRequestId = reqId;
  selectedReportId = null;

  if (activeMainView !== "reports") {
    switchMainView("reports");
  }
  renderReportPresets();
  renderSuggestedFormats();
  showRunningReport(reqId);
  syncReportProgressUi();
  setScanStatus(`正在生成报告「${title}」…`);

  try {
    const { report, hint } = await window.kb.generateReport({
      templateKey,
      customTitle: title,
      customPrompt,
      allowedFileIds,
      requestId: reqId,
    });
    const wasViewingThis = activeReportRequestId === reqId;
    const stillSameNotebook = !nbId || getCurrentNotebookId() === nbId;
    runningReports.delete(reqId);
    if (stillSameNotebook) {
      cachedReports = await window.kb.listReports();
      if (wasViewingThis) {
        showReport(report, hint || "");
      } else {
        renderReportHistory();
      }
    }
    const leftCount = getRunningJobs(false).length;
    const nbTag = !stillSameNotebook && nbName ? `（${nbName}）` : "";
    setScanStatus(leftCount ? `报告「${report.title}」${nbTag}已生成（另有 ${leftCount} 份生成中）。` : `报告「${report.title}」${nbTag}已生成。`);
  } catch (err) {
    const msg = String(err?.message ?? err);
    const stillSameNotebook = !nbId || getCurrentNotebookId() === nbId;
    if (/abort/i.test(msg)) {
      job.status = "aborted";
      setScanStatus(`已停止生成报告「${title}」。`);
      if (stillSameNotebook && activeReportRequestId === reqId) showRunningReport(reqId);
      setTimeout(() => {
        if (runningReports.get(reqId)?.status === "aborted") {
          runningReports.delete(reqId);
          if (activeReportRequestId === reqId) {
            activeReportRequestId = null;
            if (!nbId || getCurrentNotebookId() === nbId) showReport(cachedReports[0] ?? null);
          }
          renderReportHistory();
          syncReportProgressUi();
        }
      }, 2500);
    } else {
      job.status = "error";
      job.error = msg;
      setScanStatus(`报告「${title}」生成失败：${msg}`, true);
      if (stillSameNotebook && activeReportRequestId === reqId) showRunningReport(reqId);
    }
  } finally {
    renderReportPresets();
    renderSuggestedFormats();
    renderReportHistory();
    syncReportProgressUi();
  }
}

window.kb.onReportToken((payload) => {
  if (!payload || !payload.requestId) return;
  const job = runningReports.get(payload.requestId);
  if (!job || job.status !== "running") return;
  job.raw += payload.token ?? "";
  if (activeReportRequestId === payload.requestId) {
    scheduleStreamingReportRender(payload.requestId);
  }
  scheduleReportProgressRefresh();
});

window.kb.onReportReasoning((payload) => {
  if (!payload || !payload.requestId) return;
  const job = runningReports.get(payload.requestId);
  if (!job || job.status !== "running") return;
  job.reasoning += payload.token ?? "";
  if (activeReportRequestId === payload.requestId) {
    scheduleStreamingReportRender(payload.requestId);
  }
  scheduleReportProgressRefresh();
});

$("report-abort-btn")?.addEventListener("click", () => {
  if (activeReportRequestId) window.kb.abortReport(activeReportRequestId).catch(() => {});
});

$("report-dismiss-btn")?.addEventListener("click", () => {
  if (!activeReportRequestId) return;
  runningReports.delete(activeReportRequestId);
  activeReportRequestId = null;
  showReport(cachedReports[0] ?? null);
  renderReportHistory();
  syncReportProgressUi();
});

$("report-retry-btn")?.addEventListener("click", () => {
  if (!activeReportRequestId) return;
  const job = runningReports.get(activeReportRequestId);
  if (!job) return;
  runningReports.delete(activeReportRequestId);
  activeReportRequestId = null;
  startReportGeneration({
    templateKey: job.templateKey,
    customTitle: job.title,
    customPrompt: job.customPrompt,
    allowedFileIds: job.allowedFileIds,
  });
});

$("custom-report-submit")?.addEventListener("click", () => {
  const title = $("custom-report-title")?.value.trim() || "自定义报告";
  const prompt = $("custom-report-prompt")?.value.trim() || "";
  if (!prompt) {
    $("report-status-line").textContent = "请先填写报告要求。";
    return;
  }
  $("report-status-line").textContent = "";
  startReportGeneration({ templateKey: "custom", customTitle: title, customPrompt: prompt });
});

$("suggest-report-formats")?.addEventListener("click", async () => {
  const btn = $("suggest-report-formats");
  btn.disabled = true;
  btn.textContent = "分析资料中…";
  try {
    const res = await window.kb.suggestReportFormats(getCheckedFileIds());
    suggestedFormats = res?.formats ?? [];
    renderSuggestedFormats();
    if (!suggestedFormats.length) setScanStatus("未生成推荐格式，可直接使用预设或自定义报告。");
  } catch (err) {
    setScanStatus(`推荐格式失败：${err.message ?? err}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ 智能推荐格式";
  }
});

$("refresh-insights-btn")?.addEventListener("click", () => $("gen-insights")?.click());

$("report-copy-btn")?.addEventListener("click", async () => {
  const rep = cachedReports.find((r) => r.id === selectedReportId);
  if (!rep) return;
  try {
    await navigator.clipboard.writeText(rep.content);
    const btn = $("report-copy-btn");
    btn.textContent = "已复制";
    setTimeout(() => { btn.textContent = "复制"; }, 1200);
  } catch { /* ignore */ }
});

$("report-export-btn")?.addEventListener("click", async () => {
  if (!selectedReportId) return;
  try {
    const res = await window.kb.exportReport(selectedReportId);
    if (res?.exported) setScanStatus(`已导出到 ${res.filePath}`);
  } catch (err) { setScanStatus(`导出失败：${err.message ?? err}`, true); }
});

$("report-savenote-btn")?.addEventListener("click", async () => {
  if (!selectedReportId) return;
  try {
    const res = await window.kb.saveReportAsNote(selectedReportId);
    setScanStatus(`已存为笔记 ${res.relPath}（默认不勾选）`);
    await refreshSources();
  } catch (err) { setScanStatus(`存为笔记失败：${err.message ?? err}`, true); }
});

$("report-delete-btn")?.addEventListener("click", async () => {
  if (!selectedReportId) return;
  const rep = cachedReports.find((r) => r.id === selectedReportId);
  if (!confirm(`确定删除报告「${rep?.title || "未命名报告"}」吗？`)) return;
  await window.kb.deleteReport(selectedReportId);
  selectedReportId = null;
  await refreshReports();
  setScanStatus("已删除报告。");
});

window.kb.onSourcesUpdated(() => {
  refreshSources().catch(() => {});
});

window.kb.onNotebooksUpdated(() => {
  refreshNotebooks().catch(() => {});
});

let cachedSections = [];
async function refreshSectionButton() {
  const btn = $("gen-sections");
  if (!btn) return;
  try {
    cachedSections = await window.kb.listSections();
    btn.textContent = cachedSections.length
      ? `查看章节导览（${cachedSections.length}）`
      : "生成章节导览";
  } catch {
    cachedSections = [];
    btn.textContent = "生成章节导览";
  }
  renderEmptyState();
}

function renderSectionsDialog(list) {
  const container = $("sections-list");
  container.innerHTML = "";
  if (!list.length) {
    container.innerHTML = '<p class="muted">暂无章节导览，可点击「重新生成全部」。</p>';
    return;
  }
  let currentFile = "";
  for (const s of list) {
    if (s.file !== currentFile) {
      currentFile = s.file;
      const h = document.createElement("div");
      h.className = "section-file-title";
      h.textContent = currentFile;
      container.appendChild(h);
    }
    const card = document.createElement("div");
    card.className = "section-card";
    const meta = document.createElement("div");
    meta.className = "section-meta";
    const titlePart = s.heading ? ` · ${s.heading}` : "";
    meta.textContent = `第 ${s.sectionIndex + 1} 节${titlePart}（L${s.startLine}-L${s.endLine}，${s.chunkCount} 片）`;
    const ta = document.createElement("textarea");
    ta.rows = 2;
    ta.value = s.summary;
    ta.dataset.fileId = String(s.fileId);
    ta.dataset.sectionIndex = String(s.sectionIndex);
    ta.dataset.original = s.summary;
    card.appendChild(meta);
    card.appendChild(ta);
    container.appendChild(card);
  }
}

const sectionsDialog = $("sections-dialog");

window.kb.onSectionsProgress?.((p) => {
  const text = `正在生成章节导览 ${p.doneSections}/${p.totalSections} 节：${p.currentFile}`;
  setScanStatus(text);
  if (sectionsDialog.open) $("sections-dialog-status").textContent = text;
});

async function runGenerateSections(force = false) {
  $("gen-sections").disabled = true;
  $("regenerate-sections-btn").disabled = true;
  $("save-sections-btn").disabled = true;
  const startMsg = force ? "正在重新生成全部章节导览…" : "正在规划并生成章节导览…";
  setScanStatus(startMsg);
  if (sectionsDialog.open) $("sections-dialog-status").textContent = startMsg;
  try {
    const res = await window.kb.generateSections({ force });
    const doneMsg = res.generatedSections
      ? `已为 ${res.generatedFiles} 个文件生成 ${res.generatedSections} 节导览（跳过 ${res.skippedFiles} 个）。`
      : "所有来源已有章节导览（或无可用来源）。";
    setScanStatus(doneMsg);
    await refreshSectionButton();
    if (sectionsDialog.open) {
      renderSectionsDialog(cachedSections);
      $("sections-dialog-status").textContent = doneMsg;
    }
  } catch (err) {
    const errMsg = String(err.message ?? err);
    setScanStatus(errMsg, true);
    if (sectionsDialog.open) $("sections-dialog-status").textContent = `生成失败：${errMsg}`;
  } finally {
    $("gen-sections").disabled = false;
    $("regenerate-sections-btn").disabled = false;
    $("save-sections-btn").disabled = false;
  }
}

$("gen-sections").addEventListener("click", async () => {
  await refreshSectionButton();
  if (cachedSections.length > 0) {
    renderSectionsDialog(cachedSections);
    $("sections-dialog-status").textContent = `共 ${cachedSections.length} 节导览，可直接修改摘要并保存。`;
    sectionsDialog.showModal();
    return;
  }
  await runGenerateSections(false);
});

$("save-sections-btn").addEventListener("click", async () => {
  const inputs = Array.from($("sections-list").querySelectorAll("textarea"));
  let changed = 0;
  $("save-sections-btn").disabled = true;
  try {
    for (const ta of inputs) {
      const next = ta.value.trim();
      if (next === ta.dataset.original) continue;
      await window.kb.updateSectionSummary({
        fileId: Number(ta.dataset.fileId),
        sectionIndex: Number(ta.dataset.sectionIndex),
        summary: next,
      });
      ta.dataset.original = next;
      changed += 1;
    }
    await refreshSectionButton();
    $("sections-dialog-status").textContent = changed ? `已保存 ${changed} 节修改。` : "没有需要保存的改动。";
  } catch (err) {
    $("sections-dialog-status").textContent = `保存失败：${err.message ?? err}`;
  } finally {
    $("save-sections-btn").disabled = false;
  }
});

$("regenerate-sections-btn").addEventListener("click", async () => {
  if (!confirm("确定重新生成当前笔记本全部章节导览吗？已手工修改的摘要将被覆盖。")) return;
  await runGenerateSections(true);
});

$("close-drawer").addEventListener("click", closeDrawer);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.body.classList.contains("drawer-open") && !$("settings-dialog").open) {
    closeDrawer();
  }
});

$("select-non-ai").addEventListener("click", () => {
  document.querySelectorAll("#source-list input[type=checkbox]").forEach((box) => {
    box.checked = box.dataset.ai !== "1";
    box.closest(".source-item")?.classList.toggle("is-checked", box.checked);
  });
  refreshModeBadge();
});

$("clear-sources").addEventListener("click", () => {
  document.querySelectorAll("#source-list input[type=checkbox]").forEach((box) => {
    box.checked = false;
    box.closest(".source-item")?.classList.remove("is-checked");
  });
  refreshModeBadge();
});

$("history-select").addEventListener("change", async () => {
  const id = Number($("history-select").value);
  if (!id) return;
  if (currentRequestId) {
    window.kb.chatAbort(currentRequestId).catch(() => {});
    currentRequestId = null;
    syncAskButtonState();
  }
  const conv = await window.kb.getConversation(id);
  if (conv) renderConversation(conv);
});

let lastUpdateState = null;

function renderUpdateState(state) {
  if (!state) return;
  lastUpdateState = state;
  const btn = $("update-action");
  const status = $("update-status");
  if (!btn || !status) return;
  const isPortable = state.mode === "portable";
  if (state.phase === "unsupported") {
    btn.textContent = "检查更新";
    btn.disabled = true;
  } else if (state.phase === "checking" || state.phase === "downloading") {
    btn.textContent = state.phase === "checking" ? "检查中…" : `下载中 ${state.percent}%`;
    btn.disabled = true;
  } else if (state.phase === "available") {
    btn.textContent = isPortable ? "打开下载页" : "下载更新";
    btn.disabled = false;
  } else if (state.phase === "downloaded") {
    btn.textContent = "重启并更新";
    btn.disabled = false;
  } else {
    btn.textContent = "检查更新";
    btn.disabled = false;
  }
  status.textContent = state.message || `当前版本 v${state.currentVersion}`;
}

window.kb.onUpdateStatus(renderUpdateState);

$("update-action").addEventListener("click", async () => {
  const phase = lastUpdateState?.phase;
  if (phase === "downloaded") {
    await window.kb.installUpdate();
  } else if (phase === "available") {
    await window.kb.downloadUpdate();
  } else {
    renderUpdateState(await window.kb.checkUpdate());
  }
});

$("deep-mode")?.addEventListener("change", refreshModeBadge);

function syncProxyUrlRow() {
  const mode = $("proxy-mode")?.value;
  const row = $("proxy-url-row");
  if (row) row.hidden = mode !== "custom";
}

$("proxy-mode")?.addEventListener("change", syncProxyUrlRow);

const THEME_STORAGE_KEY = "plainotebooklm.theme";
const darkMediaQuery = window.matchMedia?.("(prefers-color-scheme: dark)");

function getThemePreference() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch { /* ignore */ }
  return "system";
}

function resolveEffectiveTheme(pref) {
  if (pref === "dark" || pref === "light") return pref;
  return darkMediaQuery?.matches ? "dark" : "light";
}

function applyTheme(pref) {
  const effective = resolveEffectiveTheme(pref);
  document.documentElement.dataset.theme = effective;
  const toggleBtn = $("theme-toggle");
  if (toggleBtn) {
    toggleBtn.title = effective === "dark"
      ? "当前暗色主题（点击切换为浅色）"
      : "当前浅色主题（点击切换为暗色）";
  }
  const select = $("theme-preference");
  if (select && select.value !== pref) select.value = pref;
}

function setThemePreference(pref) {
  const normalized = pref === "light" || pref === "dark" ? pref : "system";
  try { localStorage.setItem(THEME_STORAGE_KEY, normalized); } catch { /* ignore */ }
  applyTheme(normalized);
}

applyTheme(getThemePreference());
darkMediaQuery?.addEventListener?.("change", () => {
  if (getThemePreference() === "system") applyTheme("system");
});

$("theme-toggle")?.addEventListener("click", () => {
  const current = resolveEffectiveTheme(getThemePreference());
  setThemePreference(current === "dark" ? "light" : "dark");
});

$("theme-preference")?.addEventListener("change", (event) => {
  setThemePreference(event.target.value);
});

function activateSettingsTab(tabName) {
  const tabs = Array.from(document.querySelectorAll("[data-settings-tab]"));
  const panels = Array.from(document.querySelectorAll("[data-settings-panel]"));
  for (const tab of tabs) {
    const active = tab.dataset.settingsTab === tabName;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  for (const panel of panels) {
    panel.hidden = panel.dataset.settingsPanel !== tabName;
  }
  const body = document.querySelector("#settings-dialog .settings-body");
  if (body) body.scrollTop = 0;
}

document.querySelectorAll("[data-settings-tab]").forEach((tab) => {
  tab.addEventListener("click", () => {
    const name = tab.dataset.settingsTab;
    activateSettingsTab(name);
    if (name === "mcp") refreshMcpPanel().catch(() => {});
  });
});

let cachedMcpStatus = null;

function buildMcpClientSnippet(preset, status) {
  const endpoint = status?.endpoint || `http://127.0.0.1:${Number($("settings-form")?.mcpPort?.value) || 18770}/mcp`;
  const token = status?.token || "<YOUR_MCP_TOKEN>";
  if (preset === "claude-code") {
    return `claude mcp add --transport http plainotebooklm ${endpoint} --header "Authorization: Bearer ${token}"`;
  }
  if (preset === "cursor") {
    return JSON.stringify({
      mcpServers: {
        plainotebooklm: {
          url: endpoint,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    }, null, 2);
  }
  if (preset === "stdio-cli") {
    const cliPath = status?.cliEntryPath || "<PLAINOTEBOOKLM_REPO>/apps/cli/src/kb.mjs";
    const extraArgs = [];
    if ($("settings-form")?.mcpAllowDeepRead?.checked) extraArgs.push("--extended");
    return JSON.stringify({
      mcpServers: {
        plainotebooklm: {
          command: "node",
          args: [cliPath, "--mcp", ...extraArgs],
        },
      },
    }, null, 2);
  }
  return JSON.stringify({
    mcpServers: {
      plainotebooklm: {
        serverUrl: endpoint,
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    },
  }, null, 2);
}

function renderMcpSnippet() {
  const preset = $("mcp-client-preset")?.value || "http-generic";
  const pre = $("mcp-config-snippet");
  if (pre) pre.textContent = buildMcpClientSnippet(preset, cachedMcpStatus);
}

function renderMcpStatus(status) {
  cachedMcpStatus = status;
  const pill = $("mcp-status-pill");
  const scopeNote = $("mcp-scope-note");
  const endpointInput = $("mcp-endpoint-display");
  const tokenInput = $("mcp-token-input");
  if (pill) {
    pill.classList.remove("is-running", "is-error");
    if (status?.running) {
      pill.textContent = `运行中 · 端口 ${status.port}`;
      pill.classList.add("is-running");
    } else if (status?.lastError) {
      pill.textContent = `启动失败：${status.lastError}`;
      pill.classList.add("is-error");
    } else {
      pill.textContent = "已停用";
    }
  }
  if (scopeNote) {
    scopeNote.textContent = status?.activeNotebookName
      ? `当前跟随：${status.activeNotebookName}`
      : "当前跟随桌面端激活笔记本";
  }
  if (endpointInput) endpointInput.value = status?.endpoint || "";
  if (tokenInput) tokenInput.value = status?.token || "";
  renderMcpSnippet();
}

function renderMcpCallLogs(logs) {
  const box = $("mcp-call-logs");
  if (!box) return;
  box.textContent = "";
  if (!Array.isArray(logs) || !logs.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "暂无外部 Agent 调用记录。";
    box.appendChild(empty);
    return;
  }
  for (const item of logs) {
    const row = document.createElement("div");
    row.className = `mcp-log-row${item.ok ? "" : " is-err"}`;
    const main = document.createElement("span");
    main.className = "mcp-log-main";
    const statusIcon = item.ok ? "✓" : "✕";
    const argsPart = item.args ? `(${item.args})` : "()";
    const errPart = item.error ? ` — ${item.error}` : "";
    main.textContent = `${statusIcon} ${item.tool}${argsPart}${errPart}`;
    const meta = document.createElement("span");
    meta.className = "mcp-log-meta";
    const hhmmss = String(item.ts ?? "").slice(11, 19);
    meta.textContent = `${item.durationMs ?? 0}ms · ${hhmmss}`;
    row.append(main, meta);
    box.appendChild(row);
  }
}

async function refreshMcpPanel() {
  const [status, logs] = await Promise.all([
    window.kb.getMcpStatus(),
    window.kb.getMcpLogs(20),
  ]);
  renderMcpStatus(status);
  renderMcpCallLogs(logs);
}

async function copyTextWithFeedback(text, feedbackText) {
  const fb = $("mcp-copy-feedback");
  try {
    await navigator.clipboard.writeText(text);
    if (fb) fb.textContent = feedbackText;
  } catch {
    if (fb) fb.textContent = "复制失败，请手动选中复制。";
  }
}

$("mcp-client-preset")?.addEventListener("change", () => {
  renderMcpSnippet();
  const fb = $("mcp-copy-feedback");
  if (fb) fb.textContent = "";
});

$("mcp-toggle-token")?.addEventListener("click", () => {
  const input = $("mcp-token-input");
  const btn = $("mcp-toggle-token");
  if (!input || !btn) return;
  const reveal = input.type === "password";
  input.type = reveal ? "text" : "password";
  btn.textContent = reveal ? "隐藏" : "显示";
});

$("mcp-copy-token")?.addEventListener("click", () => {
  const token = cachedMcpStatus?.token || $("mcp-token-input")?.value || "";
  if (token) copyTextWithFeedback(token, "已复制 Bearer Token");
});

$("mcp-rotate-token")?.addEventListener("click", async () => {
  const nextStatus = await window.kb.rotateMcpToken();
  renderMcpStatus(nextStatus);
  const fb = $("mcp-copy-feedback");
  if (fb) fb.textContent = "已重置 Token（请同步更新外部 Agent 配置）";
});

$("mcp-copy-config")?.addEventListener("click", () => {
  const text = $("mcp-config-snippet")?.textContent || "";
  if (text) copyTextWithFeedback(text, "已复制客户端配置到剪贴板");
});

$("mcp-refresh-logs")?.addEventListener("click", async () => {
  renderMcpCallLogs(await window.kb.getMcpLogs(20));
});

const dialog = $("settings-dialog");
let lastOpenedConfig = null;
const fetchedChatModelMeta = new Map();

const CONTEXT_SOURCE_LABELS = {
  api: "接口返回",
  ollama: "Ollama 实测",
  heuristic: "按模型名推算",
};

function applyDetectedContext(meta) {
  if (!meta || !meta.contextWindow) return;
  const form = $("settings-form");
  const hint = $("chat-context-hint");
  form.chatContextWindow.value = meta.contextWindow;
  form.outputReserveTokens.value = meta.outputReserveTokens;
  const keptDisabled = String(form.fullReadMaxTokens.value).trim() === "0";
  if (!keptDisabled) {
    form.fullReadMaxTokens.value = meta.fullReadMaxTokens;
  }
  const srcLabel = CONTEXT_SOURCE_LABELS[meta.source] ?? "自动识别";
  const fullReadText = keptDisabled
    ? "全文上限保持 0（已禁用）"
    : `全文上限 ${Number(meta.fullReadMaxTokens).toLocaleString()}`;
  if (hint) {
    hint.textContent = `已自动填充：上下文 ${Number(meta.contextWindow).toLocaleString()} · ${fullReadText}（${srcLabel}，可手动微调）`;
  }
}

async function detectAndApplyChatContext(modelId) {
  const id = String(modelId ?? "").trim();
  const hint = $("chat-context-hint");
  if (!id) {
    if (hint) hint.textContent = "";
    return;
  }
  const cached = fetchedChatModelMeta.get(id);
  if (cached) {
    applyDetectedContext(cached);
    return;
  }
  try {
    const res = await window.kb.inspectModel({ model: id, ...readSettingsDraft() });
    if (res?.ok && res.detected) {
      fetchedChatModelMeta.set(id, res);
      applyDetectedContext(res);
    } else if (hint) {
      hint.textContent = "未识别到该模型的上下文规格，保持当前数值（可手动填写）";
    }
  } catch { /* 静默跳过 */ }
}

function readSettingsDraft() {
  const form = $("settings-form");
  return {
    baseUrl: form.baseUrl.value.trim(),
    embedBaseUrl: form.embedBaseUrl.value.trim(),
    rerankBaseUrl: form.rerankBaseUrl.value.trim(),
    embedModel: form.embedModel.value.trim(),
    rerankModel: form.rerankModel.value.trim(),
    chatModel: form.chatModel.value.trim(),
    apiKey: form.apiKey.value.trim(),
    embedApiKey: form.embedApiKey.value.trim(),
    rerankApiKey: form.rerankApiKey.value.trim(),
    clearEmbedKey: form.clearEmbedKey.checked,
    clearRerankKey: form.clearRerankKey.checked,
    embedDirect: form.embedDirect.checked,
    rerankDirect: form.rerankDirect.checked,
    proxyMode: form.proxyMode.value,
    proxyUrl: form.proxyUrl.value.trim(),
  };
}

function bindModelFetcher(role, btnId, inputName, listId, statusId) {
  const btn = $(btnId);
  if (!btn) return;
  btn.addEventListener("click", async () => {
    const form = $("settings-form");
    const status = $(statusId);
    const datalist = $(listId);
    btn.disabled = true;
    status.textContent = "正在拉取模型列表…";
    try {
      const res = await window.kb.listModels({ role, ...readSettingsDraft() });
      if (!res.ok) {
        status.textContent = `拉取失败：${res.error || "未知错误"}`;
        return;
      }
      datalist.innerHTML = "";
      for (const id of res.models) {
        const opt = document.createElement("option");
        opt.value = id;
        datalist.appendChild(opt);
      }
      if (role === "chat" && res.modelMeta) {
        fetchedChatModelMeta.clear();
        for (const [id, meta] of Object.entries(res.modelMeta)) {
          fetchedChatModelMeta.set(id, meta);
        }
        const currentChatModel = form.chatModel.value.trim();
        if (currentChatModel && fetchedChatModelMeta.has(currentChatModel)) {
          applyDetectedContext(fetchedChatModelMeta.get(currentChatModel));
        }
      }
      if (res.models.length === 0) {
        status.textContent = "接口未返回模型，可手动输入模型 ID";
      } else {
        const hint = res.recommendedCount > 0 && res.recommendedCount < res.models.length
          ? `（已将 ${res.recommendedCount} 个匹配模型置顶）`
          : "";
        status.textContent = `已获取 ${res.models.length} 个模型${hint}，可在输入框下拉或输入筛选`;
        const input = form[inputName];
        if (input) input.focus();
      }
    } catch (err) {
      status.textContent = `拉取失败：${err?.message ?? err}`;
    } finally {
      btn.disabled = false;
    }
  });
}

bindModelFetcher("chat", "fetch-chat-models", "chatModel", "chat-models-list", "chat-models-status");
bindModelFetcher("embedding", "fetch-embed-models", "embedModel", "embed-models-list", "embed-models-status");
bindModelFetcher("rerank", "fetch-rerank-models", "rerankModel", "rerank-models-list", "rerank-models-status");

$("settings-form")?.chatModel?.addEventListener("change", (event) => {
  detectAndApplyChatContext(event.target.value);
});

$("open-settings").addEventListener("click", async () => {
  const config = await refreshConfig();
  lastOpenedConfig = { ...config };
  const form = $("settings-form");
  form.baseUrl.value = config.baseUrl ?? "";
  form.embedBaseUrl.value = config.embedBaseUrl ?? "";
  form.rerankBaseUrl.value = config.rerankBaseUrl ?? "";
  form.embedModel.value = config.embedModel ?? "";
  form.rerankModel.value = config.rerankModel ?? "";
  form.chatModel.value = config.chatModel ?? "";
  form.chatContextWindow.value = config.chatContextWindow ?? 128000;
  form.outputReserveTokens.value = config.outputReserveTokens ?? 8192;
  form.fullReadMaxTokens.value = config.fullReadMaxTokens ?? 300000;
  form.embedDirect.checked = Boolean(config.embedDirect);
  form.rerankDirect.checked = Boolean(config.rerankDirect);
  form.proxyMode.value = config.proxyMode ?? "system";
  form.proxyUrl.value = config.proxyUrl ?? "";
  syncProxyUrlRow();
  if (form.themePreference) form.themePreference.value = getThemePreference();
  activateSettingsTab("chat");
  form.apiKey.value = "";
  form.embedApiKey.value = "";
  form.rerankApiKey.value = "";
  form.clearEmbedKey.checked = false;
  form.clearRerankKey.checked = false;
  $("clear-embed-key-row").hidden = !config.hasEmbedKey;
  $("clear-rerank-key-row").hidden = !config.hasRerankKey;
  form.cloudConsent.checked = config.cloudConsent;
  if (form.autoGenerateInsights) form.autoGenerateInsights.checked = config.autoGenerateInsights !== false;
  form.autoCheckUpdates.checked = config.autoCheckUpdates !== false;
  form.aliasesText.value = config.aliasesText ?? "";
  if (form.mcpEnabled) form.mcpEnabled.checked = config.mcpEnabled !== false;
  if (form.mcpPort) form.mcpPort.value = config.mcpPort ?? 18770;
  if (form.mcpAllowDeepRead) form.mcpAllowDeepRead.checked = Boolean(config.mcpAllowDeepRead);
  if (form.mcpAllowAsk) form.mcpAllowAsk.checked = Boolean(config.mcpAllowAsk);
  const tokenInput = $("mcp-token-input");
  const toggleTokenBtn = $("mcp-toggle-token");
  if (tokenInput) tokenInput.type = "password";
  if (toggleTokenBtn) toggleTokenBtn.textContent = "显示";
  const mcpFeedback = $("mcp-copy-feedback");
  if (mcpFeedback) mcpFeedback.textContent = "";
  refreshMcpPanel().catch(() => {});
  const keyFlags = [
    `Chat Key：${config.hasKey ? "已保存" : "未保存"}`,
    `Embedding 独立 Key：${config.hasEmbedKey ? "已保存" : "未单独设置"}`,
    `Rerank 独立 Key：${config.hasRerankKey ? "已保存" : "未单独设置"}`,
  ].join(" · ");
  $("settings-note").textContent = `${keyFlags}。${config.secretNote ?? ""}`;
  $("chat-models-status").textContent = "";
  $("chat-context-hint").textContent = "";
  $("embed-models-status").textContent = "";
  $("rerank-models-status").textContent = "";
  $("settings-test-result").textContent = "";
  $("settings-test-summary").textContent = '仅发送 "ping"/"hi"，不上传笔记内容';
  renderUpdateState(await window.kb.getUpdateState());
  dialog.showModal();
});

$("test-connection").addEventListener("click", async () => {
  const btn = $("test-connection");
  const box = $("settings-test-result");
  const summary = $("settings-test-summary");
  btn.disabled = true;
  summary.textContent = "正在检测…";
  box.textContent = "";
  try {
    const res = await window.kb.testConfig(readSettingsDraft());
    summary.textContent = res.ok ? "全部可用" : "部分或全部不可用";
    for (const r of res.results ?? []) {
      const line = document.createElement("div");
      const icon = r.skipped ? "⏭" : r.ok ? "✅" : "❌";
      const time = r.ms ? ` · ${r.ms}ms` : "";
      line.textContent = `${icon} ${r.slot}: ${r.detail}${time}`;
      box.appendChild(line);
    }
  } catch (err) {
    summary.textContent = "检测失败";
    box.textContent = String(err?.message ?? err);
  } finally {
    btn.disabled = false;
  }
});

$("save-settings").addEventListener("click", async (event) => {
  event.preventDefault();
  const form = $("settings-form");
  const draft = readSettingsDraft();
  const nextChatContextWindow = Math.max(4096, Number(form.chatContextWindow.value) || 128000);
  const nextOutputReserveTokens = Math.max(1024, Number(form.outputReserveTokens.value) || 8192);
  const nextFullReadMaxTokens = Math.max(0, Number(form.fullReadMaxTokens.value) || 0);
  const nextCloudConsent = form.cloudConsent.checked;
  const nextAutoGenerateInsights = form.autoGenerateInsights ? form.autoGenerateInsights.checked : true;
  const nextAutoCheckUpdates = form.autoCheckUpdates.checked;
  const nextMcpEnabled = form.mcpEnabled ? form.mcpEnabled.checked : true;
  const nextMcpPort = Math.min(65535, Math.max(1024, Number(form.mcpPort?.value) || 18770));
  const nextMcpAllowDeepRead = Boolean(form.mcpAllowDeepRead?.checked);
  const nextMcpAllowAsk = Boolean(form.mcpAllowAsk?.checked);
  const needsScan = !lastOpenedConfig
    || draft.baseUrl !== lastOpenedConfig.baseUrl
    || draft.embedBaseUrl !== (lastOpenedConfig.embedBaseUrl ?? "")
    || draft.embedModel !== lastOpenedConfig.embedModel
    || draft.embedDirect !== Boolean(lastOpenedConfig.embedDirect)
    || (!lastOpenedConfig.cloudConsent && nextCloudConsent)
    || (!lastOpenedConfig.hasKey && Boolean(draft.apiKey))
    || (!lastOpenedConfig.hasEmbedKey && Boolean(draft.embedApiKey));
  await window.kb.setConfig({
    ...draft,
    chatContextWindow: nextChatContextWindow,
    outputReserveTokens: nextOutputReserveTokens,
    fullReadMaxTokens: nextFullReadMaxTokens,
    cloudConsent: nextCloudConsent,
    autoGenerateInsights: nextAutoGenerateInsights,
    autoCheckUpdates: nextAutoCheckUpdates,
    aliasesText: form.aliasesText.value,
    mcpEnabled: nextMcpEnabled,
    mcpPort: nextMcpPort,
    mcpAllowDeepRead: nextMcpAllowDeepRead,
    mcpAllowAsk: nextMcpAllowAsk,
  });
  dialog.close();
  if (!needsScan) {
    await refreshModeBadge();
    setScanStatus("设置已保存（无需重新扫描）");
    return;
  }
  beginScan();
  try {
    reportScan(await window.kb.scan());
    await refreshSources();
  } catch (err) { setScanStatus(String(err.message ?? err), true); }
});

window.kb.onChatReasoning((payload) => {
  if (!payload || payload.requestId !== currentRequestId || !streamingReasoningBox || !streamingReasoningPre) return;
  if (streamingStageEl && !streamingBodyEl?.dataset.raw) streamingStageEl.textContent = "思考中…";
  streamingReasoningBox.hidden = false;
  streamingReasoningPre.textContent += payload.token ?? "";
  scrollChatToBottom();
});

window.kb.onToken((payload) => {
  if (!payload || payload.requestId !== currentRequestId || !streamingBodyEl) return;
  if (streamingStageEl) streamingStageEl.textContent = "生成中…";
  streamingBodyEl.dataset.raw += payload.token ?? "";
  renderAnswer(streamingBodyEl, streamingBodyEl.dataset.raw, streamingCitations);
  scrollChatToBottom();
});

$("ask-button").addEventListener("click", () => {
  if (currentRequestId) {
    window.kb.chatAbort(currentRequestId).catch(() => {});
  }
});

$("ask-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (currentRequestId) return;
  const question = $("question").value.trim();
  if (!question) return;
  const allowedFileIds = getCheckedFileIds();
  if (allowedFileIds.length === 0) {
    syncAskButtonState();
    return;
  }
  const requestId = crypto.randomUUID();
  currentRequestId = requestId;
  syncAskButtonState();

  const userEl = document.createElement("div");
  userEl.className = "msg user";
  userEl.textContent = question;
  $("messages").appendChild(userEl);
  renderEmptyState();

  const answerEl = document.createElement("div");
  answerEl.className = "msg assistant";
  const stageEl = document.createElement("div");
  stageEl.className = "stage-status";
  stageEl.textContent = "检索中…";
  const reasoningBox = document.createElement("details");
  reasoningBox.className = "reasoning-box";
  reasoningBox.hidden = true;
  reasoningBox.innerHTML = "<summary>思考过程</summary><pre></pre>";
  const reasoningPre = reasoningBox.querySelector("pre");
  const bodyEl = document.createElement("div");
  bodyEl.className = "answer-body";
  bodyEl.dataset.raw = "";
  answerEl.appendChild(stageEl);
  answerEl.appendChild(reasoningBox);
  answerEl.appendChild(bodyEl);
  $("messages").appendChild(answerEl);

  streamingEl = answerEl;
  streamingBodyEl = bodyEl;
  streamingStageEl = stageEl;
  streamingReasoningBox = reasoningBox;
  streamingReasoningPre = reasoningPre;
  streamingCitations = new Map();

  let stepsBox = null;
  let stepsSummary = null;
  let stepsList = null;
  let stepCount = 0;
  const addStep = (step) => {
    if (!step) return;
    if (!stepsBox) {
      stepsBox = document.createElement("details");
      stepsBox.className = "agent-steps";
      stepsBox.open = true;
      stepsSummary = document.createElement("summary");
      stepsSummary.textContent = "翻书轨迹（0 步）· 正在…";
      stepsList = document.createElement("ul");
      stepsList.className = "agent-steps-list";
      stepsBox.appendChild(stepsSummary);
      stepsBox.appendChild(stepsList);
      answerEl.insertBefore(stepsBox, answerEl.firstChild);
    }
    stepCount += 1;
    const item = document.createElement("li");
    const no = step.step ?? stepCount;
    const text = step.summary || step.tool || "执行工具";
    item.textContent = `${no}. ${text}`;
    stepsList.appendChild(item);
    stepsSummary.textContent = `翻书轨迹（${stepCount} 步）· 正在…`;
  };
  const finalizeSteps = () => {
    if (!stepsBox) return;
    stepsBox.open = false;
    stepsSummary.textContent = `翻书轨迹（${stepCount} 步）`;
  };
  const unsubscribeStep = window.kb.onChatStep?.((payload) => {
    const step = payload && typeof payload === "object" && "step" in payload && "requestId" in payload
      ? (payload.requestId === requestId ? payload.step : null)
      : payload;
    if (!step || requestId !== currentRequestId) return;
    if (stageEl.isConnected) stageEl.textContent = "翻书中…";
    addStep(step);
    scrollChatToBottom();
  });

  try {
    const result = await window.kb.ask(question, allowedFileIds, conversationId, requestId, isDeepMode());
    if (requestId !== currentRequestId) return;
    $("question").value = "";
    autoResizeQuestion();
    conversationId = result.conversationId;
    streamingCitations = new Map(result.citations.map((c) => [c.displayNo, c]));
    if (Array.isArray(result.steps) && result.steps.length && !stepsBox) {
      result.steps.forEach(addStep);
    }
    stageEl.remove();
    const tag = document.createElement("div");
    tag.className = "mode-tag";
    tag.textContent = modeLabel(
      result.mode,
      result.estimatedTokens,
      result.threshold,
      allowedFileIds.length,
      result.segmentInfo,
      result.usage,
    );
    answerEl.insertBefore(tag, answerEl.firstChild);
    renderAnswer(bodyEl, result.answer, streamingCitations);
    const citedOnly = result.citations.filter((c) => (result.citedNumbers ?? []).includes(c.displayNo));
    appendMessageActions(answerEl, question, result.answer, citedOnly, streamingCitations);
    setModeBadge(result.mode, "模式：" + tag.textContent, result.reason || "");
    await refreshHistorySelect();
  } catch (err) {
    if (requestId !== currentRequestId) return;
    const msg = String(err?.message ?? err);
    if (err?.name === "AbortError" || /abort/i.test(msg)) {
      stageEl.remove();
      const stopped = document.createElement("div");
      stopped.className = "stopped";
      stopped.textContent = "已停止生成";
      answerEl.appendChild(stopped);
    } else {
      answerEl.className = "msg error";
      answerEl.textContent = msg;
    }
  } finally {
    finalizeSteps();
    unsubscribeStep?.();
    if (requestId === currentRequestId) {
      currentRequestId = null;
      streamingEl = null;
      streamingBodyEl = null;
      streamingStageEl = null;
      streamingReasoningBox = null;
      streamingReasoningPre = null;
      syncAskButtonState();
    }
    scrollChatToBottom();
  }
});

$("question").addEventListener("input", autoResizeQuestion);

$("question").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("ask-form").requestSubmit();
  }
});

function setSidebarCollapsed(collapsed) {
  document.body.classList.toggle("sidebar-collapsed", collapsed);
  try { localStorage.setItem("plainotebooklm.sidebarCollapsed", collapsed ? "1" : "0"); } catch { /* ignore */ }
}

$("toggle-sidebar")?.addEventListener("click", () => setSidebarCollapsed(true));
$("expand-sidebar")?.addEventListener("click", () => setSidebarCollapsed(false));
try {
  if (localStorage.getItem("plainotebooklm.sidebarCollapsed") === "1") {
    document.body.classList.add("sidebar-collapsed");
  }
} catch { /* ignore */ }

$("new-chat").addEventListener("click", async () => {
  if (currentRequestId) {
    window.kb.chatAbort(currentRequestId).catch(() => {});
    currentRequestId = null;
    syncAskButtonState();
  }
  const conv = await window.kb.newConversation();
  conversationId = conv.id;
  $("messages").innerHTML = "";
  renderEmptyState();
  await refreshHistorySelect();
});

window.kb.onBridgeCommand?.(async ({ callId, action, payload }) => {
  try {
    let result = { ok: true };
    if (action === "get_ui_state") {
      result = {
        conversationId,
        currentRequestId,
        checkedFileIds: getCheckedFileIds(),
        modeBadge: $("mode-badge").textContent,
        scanStatus: $("scan-status").textContent,
        drawerOpen: document.body.classList.contains("drawer-open"),
        messageCount: document.querySelectorAll("#messages .msg").length,
        lastError: document.querySelector("#messages .msg.error:last-of-type")?.textContent ?? null,
      };
    } else if (action === "refresh") {
      await refreshConfig();
      await refreshSources();
      await refreshHistorySelect();
      result = { refreshed: true };
    } else if (action === "new_chat") {
      $("new-chat").click();
      result = { triggered: true };
    } else if (action === "switch_conversation") {
      const id = Number(payload?.conversation_id ?? payload?.id);
      if (!id) throw new Error("缺少 conversation_id");
      const conv = await window.kb.getConversation(id);
      if (!conv) throw new Error(`对话 ${id} 不存在`);
      renderConversation(conv);
      await refreshHistorySelect();
      result = { conversationId: id, messageCount: conv.messages.length };
    } else if (action === "ask") {
      const q = String(payload?.question ?? "").trim();
      if (!q) throw new Error("缺少 question");
      $("question").value = q;
      $("ask-form").requestSubmit();
      result = { submitted: true, question: q };
    } else if (action === "close_drawer") {
      closeDrawer();
      result = { closed: true };
    } else {
      throw new Error(`未知渲染层动作: ${action}`);
    }
    window.kb.replyBridgeResult(callId, result, null);
  } catch (err) {
    window.kb.replyBridgeResult(callId, null, String(err?.message ?? err));
  }
});

refreshConfig().then(refreshNotebooks).then(refreshSources).then(restoreConversation);
