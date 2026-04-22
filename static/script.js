const fileInput = document.getElementById("fileInput");
const uploadButton = document.getElementById("uploadButton");
const askButton = document.getElementById("askButton");
const newChatButton = document.getElementById("newChatButton");
const questionInput = document.getElementById("question");
const fileMeta = document.getElementById("fileMeta");
const answer = document.getElementById("answer");
const reply = document.getElementById("reply");
const statusPill = document.getElementById("statusPill");
const sourcesPanel = document.getElementById("sourcesPanel");
const sourcesList = document.getElementById("sourcesList");
const returnedChartsPanel = document.getElementById("returnedChartsPanel");
const returnedChartsList = document.getElementById("returnedChartsList");
const returnedVisualsPanel = document.getElementById("returnedVisualsPanel");
const returnedVisualsList = document.getElementById("returnedVisualsList");
const webSearchOnlyInput = document.getElementById("webSearchOnly");
const chatList = document.getElementById("chatList");
const conversationThread = document.getElementById("conversationThread");
const conversationEmpty = document.getElementById("conversationEmpty");

const ACTIVE_CHAT_STORAGE_KEY = "visual-knowledge-navigator.active-chat-id";
const SVG_NS = "http://www.w3.org/2000/svg";
const CHART_PALETTE = ["#63e6be", "#7cc7ff", "#ffd166", "#ff8fa3", "#b197fc", "#ffb86b"];
const API_BASE_URL = resolveApiBaseUrl();
const API_TIMEOUT_MS = 90000;

let chats = [];
let currentChat = null;
let indexed = false;
let indexStatus = "idle";
let statusPollTimer = null;
let statusPollInFlight = false;
let startupLoadFailed = false;

function resolveApiBaseUrl() {
    const metaValue = document.querySelector('meta[name="api-base-url"]')?.content?.trim();
    if (metaValue) {
        return metaValue.replace(/\/+$/, "");
    }
    return "";
}

function buildApiUrl(path) {
    if (/^https?:\/\//i.test(path)) {
        return path;
    }

    if (!API_BASE_URL) {
        return path;
    }

    return `${API_BASE_URL}${path}`;
}

function resolveAssetUrl(path) {
    if (!path) {
        return path;
    }

    if (/^https?:\/\//i.test(path)) {
        return path;
    }

    try {
        return new URL(path, API_BASE_URL || window.location.origin).toString();
    } catch (error) {
        return path;
    }
}

function apiFetch(path, options = {}) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => {
        controller.abort();
    }, API_TIMEOUT_MS);

    return fetch(buildApiUrl(path), {
        ...options,
        credentials: "include",
        signal: controller.signal
    }).finally(() => {
        window.clearTimeout(timeoutId);
    });
}

function isWebSearchOnlyEnabled() {
    return Boolean(webSearchOnlyInput?.checked);
}

function formatFileNames(fileNames = []) {
    if (!fileNames.length) {
        return "No file selected yet.";
    }

    if (fileNames.length === 1) {
        return fileNames[0];
    }

    if (fileNames.length <= 3) {
        return fileNames.join(", ");
    }

    return `${fileNames.slice(0, 3).join(", ")} +${fileNames.length - 3} more`;
}

function getSelectedFiles() {
    return Array.from(fileInput.files || []);
}

function setStatus(message, isError = false) {
    reply.textContent = message;
    reply.classList.toggle("error", isError);
}

function updateAskButtonLabel() {
    askButton.textContent = isWebSearchOnlyEnabled() ? "Search Web" : "Ask Knowledge Base";
}

function syncQuestionControls() {
    const webSearchOnly = isWebSearchOnlyEnabled();
    const knowledgeBaseStatus = currentChat?.knowledge_base?.status || indexStatus || "idle";
    const hasSelectedFiles = getSelectedFiles().length > 0;
    const hasUploadedFiles = Number(currentChat?.knowledge_base?.file_count || 0) > 0;
    const canUseQuestionBox = webSearchOnly || hasSelectedFiles || hasUploadedFiles;
    const canAsk = webSearchOnly || knowledgeBaseStatus === "ready" || hasSelectedFiles;

    indexed = knowledgeBaseStatus === "ready";
    askButton.disabled = !canAsk;
    questionInput.disabled = !canUseQuestionBox;
    uploadButton.disabled = webSearchOnly || knowledgeBaseStatus === "processing";
    fileInput.disabled = webSearchOnly;
    updateAskButtonLabel();
}

function stopStatusPolling() {
    if (statusPollTimer) {
        clearInterval(statusPollTimer);
        statusPollTimer = null;
    }
}

function persistActiveChatId(chatId) {
    if (chatId) {
        localStorage.setItem(ACTIVE_CHAT_STORAGE_KEY, chatId);
    }
}

function getPersistedActiveChatId() {
    return localStorage.getItem(ACTIVE_CHAT_STORAGE_KEY);
}

function truncateText(value, limit = 72) {
    const compact = String(value || "").replace(/\s+/g, " ").trim();
    if (compact.length <= limit) {
        return compact;
    }
    return `${compact.slice(0, limit - 1).trimEnd()}...`;
}

function deriveChatTitle(question) {
    return truncateText(question, 52) || "New chat";
}

function formatTimestamp(value) {
    if (!value) {
        return "";
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return "";
    }

    return date.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit"
    });
}

function getEmptyKnowledgeBase() {
    return {
        status: "idle",
        message: "Waiting for upload.",
        error: null,
        file_name: null,
        file_names: [],
        file_count: 0,
        chunk_count: 0
    };
}

function buildChatSummary(chat) {
    const messages = chat.messages || [];
    const lastMessage = messages[messages.length - 1];

    return {
        chat_id: chat.chat_id,
        title: chat.title || "New chat",
        created_at: chat.created_at,
        updated_at: chat.updated_at,
        message_count: messages.length,
        last_message_preview: truncateText(lastMessage?.content || "", 72) || "No messages yet.",
        knowledge_base: {
            ...getEmptyKnowledgeBase(),
            ...(chat.knowledge_base || {})
        }
    };
}

function upsertChatSummary(summary) {
    const nextSummary = {
        ...summary,
        knowledge_base: {
            ...getEmptyKnowledgeBase(),
            ...(summary.knowledge_base || {})
        }
    };
    const existingIndex = chats.findIndex((chat) => chat.chat_id === nextSummary.chat_id);

    if (existingIndex >= 0) {
        chats[existingIndex] = {
            ...chats[existingIndex],
            ...nextSummary
        };
    } else {
        chats.push(nextSummary);
    }

    chats.sort((left, right) => `${right.updated_at || ""}`.localeCompare(`${left.updated_at || ""}`));
}

function getCurrentKnowledgeBase() {
    return {
        ...getEmptyKnowledgeBase(),
        ...(currentChat?.knowledge_base || {})
    };
}

function renderChatList() {
    chatList.innerHTML = "";

    if (!chats.length) {
        const emptyState = document.createElement("div");
        emptyState.className = "chat-list-empty";
        emptyState.textContent = "Create a chat to start saving questions and answers.";
        chatList.appendChild(emptyState);
        return;
    }

    chats.forEach((chat) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "chat-item";

        if (chat.chat_id === currentChat?.chat_id) {
            button.classList.add("active");
        }

        const title = document.createElement("span");
        title.className = "chat-item-title";
        title.textContent = chat.title || "New chat";

        const preview = document.createElement("span");
        preview.className = "chat-item-preview";
        preview.textContent = chat.last_message_preview || "No messages yet.";

        const meta = document.createElement("span");
        meta.className = "chat-item-meta";
        const kbStatus = chat.knowledge_base?.status || "idle";
        const kbLabel = kbStatus === "ready"
            ? "Indexed"
            : kbStatus === "processing"
                ? "Indexing"
                : kbStatus === "error"
                    ? "Needs retry"
                    : "No files";
        meta.textContent = `${formatTimestamp(chat.updated_at) || "Just now"} - ${kbLabel}`;

        button.appendChild(title);
        button.appendChild(preview);
        button.appendChild(meta);
        button.addEventListener("click", () => {
            loadChat(chat.chat_id);
        });
        chatList.appendChild(button);
    });
}

function renderSources(sources = []) {
    sourcesList.innerHTML = "";

    if (!sources.length) {
        sourcesPanel.hidden = true;
        return;
    }

    sources.forEach((source, index) => {
        const sourceCard = document.createElement("article");
        sourceCard.className = "source-item";

        const title = document.createElement("strong");
        const sourceLabel = source.file_name
            ? `Source [${index + 1}] - ${source.file_name}`
            : `Source [${index + 1}]`;

        if (source.url) {
            const link = document.createElement("a");
            link.href = resolveAssetUrl(source.url);
            link.target = "_blank";
            link.rel = "noreferrer";
            link.className = "source-link";
            link.textContent = sourceLabel;
            title.appendChild(link);
        } else {
            title.textContent = sourceLabel;
        }

        const text = document.createElement("p");
        text.textContent = source.text;

        sourceCard.appendChild(title);
        sourceCard.appendChild(text);
        sourcesList.appendChild(sourceCard);
    });

    sourcesPanel.hidden = false;
}

function renderReturnedVisuals(images = []) {
    returnedVisualsList.innerHTML = "";

    if (!images.length) {
        returnedVisualsPanel.hidden = true;
        return;
    }

    images.forEach((image) => {
        const card = document.createElement("article");
        card.className = "returned-visual-card";
        const imageUrl = resolveAssetUrl(image.url);

        const preview = document.createElement("img");
        preview.src = imageUrl;
        preview.alt = image.file_name || "Returned visual";
        preview.loading = "lazy";

        const caption = document.createElement("div");
        caption.className = "returned-visual-meta";

        const name = document.createElement("strong");
        name.textContent = image.file_name || "Returned visual";

        const link = document.createElement("a");
        link.className = "returned-visual-link";
        link.href = imageUrl;
        link.target = "_blank";
        link.rel = "noreferrer";
        link.textContent = "Open full image";

        caption.appendChild(name);
        caption.appendChild(link);
        card.appendChild(preview);
        card.appendChild(caption);
        returnedVisualsList.appendChild(card);
    });

    returnedVisualsPanel.hidden = false;
}

function createSvgElement(name, attributes = {}) {
    const element = document.createElementNS(SVG_NS, name);
    Object.entries(attributes).forEach(([key, value]) => {
        if (value !== undefined && value !== null) {
            element.setAttribute(key, String(value));
        }
    });
    return element;
}

function formatChartNumber(value) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
        return "";
    }

    return new Intl.NumberFormat([], {
        maximumFractionDigits: Math.abs(numericValue) >= 100 ? 0 : 2
    }).format(numericValue);
}

function polarToCartesian(cx, cy, radius, angleInDegrees) {
    const angleInRadians = ((angleInDegrees - 90) * Math.PI) / 180;
    return {
        x: cx + radius * Math.cos(angleInRadians),
        y: cy + radius * Math.sin(angleInRadians)
    };
}

function describeArc(cx, cy, radius, startAngle, endAngle) {
    const start = polarToCartesian(cx, cy, radius, endAngle);
    const end = polarToCartesian(cx, cy, radius, startAngle);
    const largeArcFlag = endAngle - startAngle <= 180 ? "0" : "1";
    return `M ${cx} ${cy} L ${start.x} ${start.y} A ${radius} ${radius} 0 ${largeArcFlag} 0 ${end.x} ${end.y} Z`;
}

function buildBarChartSvg(chart) {
    const width = 680;
    const height = 360;
    const margin = { top: 30, right: 20, bottom: 86, left: 60 };
    const svg = createSvgElement("svg", {
        viewBox: `0 0 ${width} ${height}`,
        class: "generated-chart-svg",
        role: "img",
        "aria-label": chart.title || "Generated bar chart"
    });
    const labels = chart.labels || [];
    const datasets = chart.datasets || [];
    const values = datasets.flatMap((dataset) => dataset.values || []);
    const minValue = Math.min(0, ...values);
    const maxValue = Math.max(0, ...values, 1);
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const valueRange = maxValue - minValue || 1;
    const zeroY = margin.top + ((maxValue - 0) / valueRange) * plotHeight;
    const groupWidth = plotWidth / Math.max(labels.length, 1);
    const barWidth = Math.max(10, Math.min(34, (groupWidth * 0.72) / Math.max(datasets.length, 1)));

    for (let step = 0; step <= 4; step += 1) {
        const ratio = step / 4;
        const value = maxValue - valueRange * ratio;
        const y = margin.top + plotHeight * ratio;
        svg.appendChild(createSvgElement("line", {
            x1: margin.left,
            y1: y,
            x2: width - margin.right,
            y2: y,
            stroke: "rgba(255,255,255,0.12)",
            "stroke-width": 1
        }));

        const tick = createSvgElement("text", {
            x: margin.left - 10,
            y: y + 4,
            "text-anchor": "end",
            fill: "#9fb0cc",
            "font-size": 11
        });
        tick.textContent = formatChartNumber(value);
        svg.appendChild(tick);
    }

    svg.appendChild(createSvgElement("line", {
        x1: margin.left,
        y1: zeroY,
        x2: width - margin.right,
        y2: zeroY,
        stroke: "rgba(255,255,255,0.35)",
        "stroke-width": 1.2
    }));

    labels.forEach((label, labelIndex) => {
        const groupStart = margin.left + labelIndex * groupWidth + (groupWidth - barWidth * datasets.length) / 2;

        datasets.forEach((dataset, datasetIndex) => {
            const value = Number(dataset.values?.[labelIndex] ?? 0);
            const color = dataset.color || CHART_PALETTE[datasetIndex % CHART_PALETTE.length];
            const scaledHeight = (Math.abs(value) / valueRange) * plotHeight;
            const y = value >= 0 ? zeroY - scaledHeight : zeroY;
            const x = groupStart + datasetIndex * barWidth;

            svg.appendChild(createSvgElement("rect", {
                x,
                y,
                width: Math.max(barWidth - 4, 6),
                height: Math.max(scaledHeight, 1),
                rx: 6,
                fill: color
            }));
        });

        const labelNode = createSvgElement("text", {
            x: margin.left + labelIndex * groupWidth + groupWidth / 2,
            y: height - margin.bottom + 22,
            "text-anchor": "middle",
            fill: "#dbe8ff",
            "font-size": labels.length > 8 ? 10 : 11
        });
        labelNode.textContent = truncateText(label, 18);
        svg.appendChild(labelNode);
    });

    return svg;
}

function buildLineChartSvg(chart) {
    const width = 680;
    const height = 360;
    const margin = { top: 30, right: 20, bottom: 70, left: 60 };
    const svg = createSvgElement("svg", {
        viewBox: `0 0 ${width} ${height}`,
        class: "generated-chart-svg",
        role: "img",
        "aria-label": chart.title || "Generated line chart"
    });
    const labels = chart.labels || [];
    const datasets = chart.datasets || [];
    const values = datasets.flatMap((dataset) => dataset.values || []);
    let minValue = Math.min(...values, 0);
    let maxValue = Math.max(...values, 1);

    if (minValue === maxValue) {
        minValue -= 1;
        maxValue += 1;
    }

    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const valueRange = maxValue - minValue;
    const xStep = labels.length > 1 ? plotWidth / (labels.length - 1) : 0;

    for (let step = 0; step <= 4; step += 1) {
        const ratio = step / 4;
        const value = maxValue - valueRange * ratio;
        const y = margin.top + plotHeight * ratio;
        svg.appendChild(createSvgElement("line", {
            x1: margin.left,
            y1: y,
            x2: width - margin.right,
            y2: y,
            stroke: "rgba(255,255,255,0.12)",
            "stroke-width": 1
        }));

        const tick = createSvgElement("text", {
            x: margin.left - 10,
            y: y + 4,
            "text-anchor": "end",
            fill: "#9fb0cc",
            "font-size": 11
        });
        tick.textContent = formatChartNumber(value);
        svg.appendChild(tick);
    }

    labels.forEach((label, index) => {
        const x = margin.left + index * xStep;
        svg.appendChild(createSvgElement("line", {
            x1: x,
            y1: margin.top,
            x2: x,
            y2: height - margin.bottom,
            stroke: "rgba(255,255,255,0.05)",
            "stroke-width": 1
        }));

        const labelNode = createSvgElement("text", {
            x,
            y: height - margin.bottom + 24,
            "text-anchor": "middle",
            fill: "#dbe8ff",
            "font-size": labels.length > 8 ? 10 : 11
        });
        labelNode.textContent = truncateText(label, 18);
        svg.appendChild(labelNode);
    });

    datasets.forEach((dataset, datasetIndex) => {
        const color = dataset.color || CHART_PALETTE[datasetIndex % CHART_PALETTE.length];
        const points = (dataset.values || []).map((value, valueIndex) => {
            const x = margin.left + valueIndex * xStep;
            const y = margin.top + ((maxValue - Number(value)) / valueRange) * plotHeight;
            return `${x},${y}`;
        });

        svg.appendChild(createSvgElement("polyline", {
            points: points.join(" "),
            fill: "none",
            stroke: color,
            "stroke-width": 3,
            "stroke-linecap": "round",
            "stroke-linejoin": "round"
        }));

        (dataset.values || []).forEach((value, valueIndex) => {
            const x = margin.left + valueIndex * xStep;
            const y = margin.top + ((maxValue - Number(value)) / valueRange) * plotHeight;
            svg.appendChild(createSvgElement("circle", {
                cx: x,
                cy: y,
                r: 4,
                fill: color
            }));
        });
    });

    return svg;
}

function buildPieChartSvg(chart) {
    const width = 680;
    const height = 360;
    const cx = 180;
    const cy = 180;
    const radius = 120;
    const svg = createSvgElement("svg", {
        viewBox: `0 0 ${width} ${height}`,
        class: "generated-chart-svg",
        role: "img",
        "aria-label": chart.title || "Generated pie chart"
    });
    const dataset = chart.datasets?.[0] || { values: [] };
    const values = (dataset.values || []).map((value) => Math.max(0, Number(value) || 0));
    const total = values.reduce((sum, value) => sum + value, 0) || 1;
    let startAngle = 0;

    values.forEach((value, index) => {
        const sliceAngle = (value / total) * 360;
        const endAngle = startAngle + sliceAngle;
        const color = CHART_PALETTE[index % CHART_PALETTE.length];
        svg.appendChild(createSvgElement("path", {
            d: describeArc(cx, cy, radius, startAngle, endAngle),
            fill: color,
            stroke: "rgba(7,17,31,0.65)",
            "stroke-width": 2
        }));
        startAngle = endAngle;
    });

    chart.labels.forEach((label, index) => {
        const y = 64 + index * 28;
        const color = CHART_PALETTE[index % CHART_PALETTE.length];
        const value = values[index] || 0;
        const share = total ? `${((value / total) * 100).toFixed(1)}%` : "0%";

        svg.appendChild(createSvgElement("rect", {
            x: 370,
            y: y - 11,
            width: 14,
            height: 14,
            rx: 4,
            fill: color
        }));

        const legend = createSvgElement("text", {
            x: 394,
            y,
            fill: "#dbe8ff",
            "font-size": 12
        });
        legend.textContent = `${truncateText(label, 24)} - ${formatChartNumber(value)} (${share})`;
        svg.appendChild(legend);
    });

    return svg;
}

function buildGeneratedChartCard(chart) {
    const card = document.createElement("article");
    card.className = "generated-chart-card";

    const header = document.createElement("div");
    header.className = "generated-chart-header";

    const title = document.createElement("strong");
    title.textContent = chart.title || "Generated chart";

    const typeBadge = document.createElement("span");
    typeBadge.className = "generated-chart-type";
    typeBadge.textContent = `${(chart.type || "chart").toUpperCase()} chart`;

    header.appendChild(title);
    header.appendChild(typeBadge);

    const meta = document.createElement("p");
    meta.className = "generated-chart-meta";
    const metaParts = [chart.x_label, chart.y_label].filter(Boolean);
    meta.textContent = metaParts.length ? metaParts.join(" - ") : "Built from the retrieved evidence for this answer.";

    let svg;
    if (chart.type === "pie") {
        svg = buildPieChartSvg(chart);
    } else if (chart.type === "line") {
        svg = buildLineChartSvg(chart);
    } else {
        svg = buildBarChartSvg(chart);
    }

    const legend = document.createElement("div");
    legend.className = "generated-chart-legend";
    (chart.datasets || []).forEach((dataset, index) => {
        const item = document.createElement("span");
        item.className = "generated-chart-legend-item";

        const swatch = document.createElement("i");
        swatch.style.background = dataset.color || CHART_PALETTE[index % CHART_PALETTE.length];

        const label = document.createElement("span");
        label.textContent = dataset.label || `Series ${index + 1}`;

        item.appendChild(swatch);
        item.appendChild(label);
        legend.appendChild(item);
    });

    card.appendChild(header);
    card.appendChild(meta);
    card.appendChild(svg);
    if (legend.childElementCount) {
        card.appendChild(legend);
    }

    if (chart.notes) {
        const notes = document.createElement("p");
        notes.className = "generated-chart-note";
        notes.textContent = chart.notes;
        card.appendChild(notes);
    }

    return card;
}

function renderReturnedCharts(charts = []) {
    returnedChartsList.innerHTML = "";

    if (!charts.length) {
        returnedChartsPanel.hidden = true;
        return;
    }

    charts.forEach((chart) => {
        returnedChartsList.appendChild(buildGeneratedChartCard(chart));
    });

    returnedChartsPanel.hidden = false;
}

function renderLatestAssistantMessage(message) {
    if (!message) {
        answer.textContent = "Latest assistant answer will appear here after you ask a question.";
        renderSources([]);
        renderReturnedCharts([]);
        renderReturnedVisuals([]);
        return;
    }

    answer.textContent = message.content || "No answer was returned.";
    renderSources(message.sources || []);
    renderReturnedCharts(message.returned_charts || []);
    renderReturnedVisuals(message.returned_images || []);
}

function renderConversation(messages = []) {
    conversationThread.innerHTML = "";
    conversationEmpty.hidden = messages.length > 0;

    messages.forEach((message) => {
        const card = document.createElement("article");
        card.className = `conversation-message ${message.role || "assistant"}`;

        const header = document.createElement("div");
        header.className = "conversation-role";

        const role = document.createElement("span");
        role.textContent = message.role === "user" ? "You" : "Assistant";

        const time = document.createElement("span");
        time.className = "conversation-time";
        time.textContent = formatTimestamp(message.created_at);

        const content = document.createElement("p");
        content.className = "conversation-content";
        content.textContent = message.content || "";

        header.appendChild(role);
        header.appendChild(time);
        card.appendChild(header);
        card.appendChild(content);
        conversationThread.appendChild(card);
    });
}

function setWorkflowState(status) {
    indexStatus = status;
    const webSearchOnly = isWebSearchOnlyEnabled();
    syncQuestionControls();

    if (webSearchOnly) {
        statusPill.textContent = "Web search only";
        updateAskButtonLabel();
        return;
    }

    if (status === "processing") {
        statusPill.textContent = "Indexing in background";
        return;
    }

    if (status === "error") {
        statusPill.textContent = "Indexing failed";
        updateAskButtonLabel();
        return;
    }

    statusPill.textContent = indexed ? "Indexed and ready" : "Waiting for upload";
    updateAskButtonLabel();
}

function applyKnowledgeBaseState(data, { updateMessage = true } = {}) {
    const knowledgeBase = {
        ...getEmptyKnowledgeBase(),
        ...(data || {})
    };
    const status = knowledgeBase.status || "idle";
    const fileNames = knowledgeBase.file_names || (knowledgeBase.file_name ? [knowledgeBase.file_name] : []);
    const fileSummary = formatFileNames(fileNames);
    const webSearchOnly = isWebSearchOnlyEnabled();

    setWorkflowState(status);

    if (webSearchOnly) {
        fileMeta.textContent = "Web search only is enabled. Uploaded files will be ignored for answers.";
    } else if (fileNames.length) {
        if (status === "ready") {
            fileMeta.textContent = `${fileSummary} indexed successfully with ${knowledgeBase.chunk_count || 0} chunks across ${knowledgeBase.file_count || fileNames.length} file(s).`;
        } else if (status === "processing") {
            fileMeta.textContent = `${fileSummary} is being indexed in the background.`;
        } else if (status === "error") {
            fileMeta.textContent = `${fileSummary} failed to index.`;
        }
    } else if (!getSelectedFiles().length) {
        fileMeta.textContent = "No file selected yet.";
    }

    if (!updateMessage) {
        return;
    }

    if (webSearchOnly) {
        setStatus("Ask a question to run a live web search. Uploaded files will not be used while this mode is enabled.");
        return;
    }

    if (status === "ready") {
        setStatus(knowledgeBase.message || `Ready to answer questions about ${fileSummary}.`);
        return;
    }

    if (status === "processing") {
        setStatus(knowledgeBase.message || `Indexing ${fileSummary} in the background...`);
        return;
    }

    if (status === "error") {
        setStatus(knowledgeBase.error || knowledgeBase.message || "Indexing failed.", true);
        return;
    }

    setStatus("Upload one or more charts, graphs, plans, images, or documents and ask a question to begin.");
}

async function parseJsonResponse(response, fallbackMessage) {
    const rawBody = await response.text();
    let data = {};

    if (rawBody) {
        try {
            data = JSON.parse(rawBody);
        } catch (error) {
            throw new Error(`${fallbackMessage} The server returned an invalid JSON response.`);
        }
    }

    if (!response.ok) {
        const error = new Error(data.error || fallbackMessage);
        error.data = data;
        error.status = response.status;
        throw error;
    }

    return data;
}

function buildAssistantMessageFromResponse(data) {
    return {
        role: "assistant",
        content: data.answer || "No answer was returned.",
        created_at: new Date().toISOString(),
        mode: data.mode,
        sources: data.sources || [],
        source_count: data.source_count || 0,
        returned_images: data.returned_images || [],
        returned_image_count: data.returned_image_count || 0,
        returned_charts: data.returned_charts || [],
        returned_chart_count: data.returned_chart_count || 0,
        file_name: data.file_name,
        file_names: data.file_names || [],
        file_count: data.file_count || 0
    };
}

function applyChatDetail(chat, { preserveQuestion = false, updateMessage = true } = {}) {
    currentChat = {
        ...chat,
        knowledge_base: {
            ...getEmptyKnowledgeBase(),
            ...(chat.knowledge_base || {})
        },
        messages: chat.messages || []
    };

    if (!preserveQuestion) {
        questionInput.value = "";
    }

    fileInput.value = "";
    syncQuestionControls();
    persistActiveChatId(currentChat.chat_id);
    upsertChatSummary(buildChatSummary(currentChat));
    renderChatList();
    renderConversation(currentChat.messages);

    const latestAssistantMessage = [...currentChat.messages].reverse().find((message) => message.role === "assistant");
    renderLatestAssistantMessage(latestAssistantMessage);
    applyKnowledgeBaseState(currentChat.knowledge_base, { updateMessage });

    stopStatusPolling();
    if (currentChat.knowledge_base.status === "processing") {
        startStatusPolling();
    }
}

async function loadChat(chatId, options = {}) {
    const response = await apiFetch(`/chats/${encodeURIComponent(chatId)}`);
    const data = await parseJsonResponse(response, "Unable to load chat.");
    applyChatDetail(data.chat, options);
}

async function loadChats() {
    const response = await apiFetch("/chats");
    const data = await parseJsonResponse(response, "Unable to load saved chats.");
    startupLoadFailed = false;
    chats = data.chats || [];
    renderChatList();

    const persistedChatId = getPersistedActiveChatId();
    const targetChatId = chats.some((chat) => chat.chat_id === persistedChatId)
        ? persistedChatId
        : data.default_chat_id;

    await loadChat(targetChatId, { updateMessage: true });
}

async function createNewChat(options = {}) {
    const { preserveQuestion = false } = options;
    newChatButton.disabled = true;

    try {
        const response = await apiFetch("/chats", {
            method: "POST"
        });
        const data = await parseJsonResponse(response, "Unable to create a new chat.");
        startupLoadFailed = false;
        applyChatDetail(data.chat, { preserveQuestion, updateMessage: false });
        setStatus("New chat ready. Upload files or enable web search only to start.");
        questionInput.focus();
    } catch (error) {
        setStatus(error.message || "Unable to create a new chat.", true);
    } finally {
        newChatButton.disabled = false;
    }
}

async function fetchIndexStatus(options = {}) {
    const { updateMessage = true } = options;

    if (!currentChat || statusPollInFlight) {
        return null;
    }

    statusPollInFlight = true;

    try {
        const response = await apiFetch(`/status?chat_id=${encodeURIComponent(currentChat.chat_id)}`);
        const data = await parseJsonResponse(response, "Unable to load indexing status.");
        currentChat.knowledge_base = {
            ...currentChat.knowledge_base,
            ...data
        };
        upsertChatSummary(buildChatSummary(currentChat));
        renderChatList();
        applyKnowledgeBaseState(currentChat.knowledge_base, { updateMessage });
        return data;
    } catch (error) {
        stopStatusPolling();
        setStatus(error.message || "Unable to check indexing status.", true);
        return null;
    } finally {
        statusPollInFlight = false;
    }
}

async function waitForKnowledgeBaseReady() {
    if (!currentChat) {
        return false;
    }

    for (let attempt = 0; attempt < 80; attempt += 1) {
        const data = await fetchIndexStatus({ updateMessage: true });
        if (!data) {
            return false;
        }

        if (data.status === "ready") {
            return true;
        }

        if (data.status === "error" || data.status === "idle") {
            return false;
        }

        await new Promise((resolve) => {
            window.setTimeout(resolve, 500);
        });
    }

    setStatus("Indexing is taking longer than expected. Please try again in a moment.", true);
    return false;
}

function startStatusPolling() {
    stopStatusPolling();

    const poll = async () => {
        const data = await fetchIndexStatus();
        if (!data || data.status === "ready" || data.status === "error" || data.status === "idle") {
            stopStatusPolling();
        }
    };

    poll();
    statusPollTimer = setInterval(poll, 1500);
}

async function uploadDocument() {
    if (!currentChat) {
        await createNewChat();
    }

    if (isWebSearchOnlyEnabled()) {
        setStatus("Web search only is enabled, so file indexing is skipped. Uncheck it to index uploaded files.", true);
        return;
    }

    const selectedFiles = getSelectedFiles();

    if (!selectedFiles.length) {
        setStatus("Choose at least one file before indexing.", true);
        return;
    }

    const formData = new FormData();
    formData.append("chat_id", currentChat.chat_id);
    selectedFiles.forEach((selectedFile) => {
        formData.append("file", selectedFile);
    });

    stopStatusPolling();
    uploadButton.disabled = true;
    currentChat.knowledge_base = {
        ...currentChat.knowledge_base,
        status: "processing",
        message: "Uploading files and starting background indexing...",
        file_name: formatFileNames(selectedFiles.map((file) => file.name)),
        file_names: selectedFiles.map((file) => file.name),
        file_count: selectedFiles.length,
        chunk_count: 0,
        error: null
    };

    if ((currentChat.messages || []).length === 0 && (!currentChat.title || currentChat.title === "New chat")) {
        currentChat.title = deriveChatTitle(currentChat.knowledge_base.file_name);
    }

    upsertChatSummary(buildChatSummary(currentChat));
    renderChatList();
    applyKnowledgeBaseState(currentChat.knowledge_base, { updateMessage: false });
    setStatus("Uploading files and starting background indexing...");
    fileMeta.textContent = `Selected files: ${formatFileNames(selectedFiles.map((file) => file.name))}`;

    try {
        const response = await apiFetch("/upload", {
            method: "POST",
            body: formData
        });
        const data = await parseJsonResponse(response, "Upload failed.");
        currentChat.knowledge_base = {
            ...currentChat.knowledge_base,
            ...data
        };
        upsertChatSummary(buildChatSummary(currentChat));
        renderChatList();
        applyKnowledgeBaseState(currentChat.knowledge_base);
        startStatusPolling();
        return data;
    } catch (error) {
        currentChat.knowledge_base = {
            ...currentChat.knowledge_base,
            status: "idle"
        };
        applyKnowledgeBaseState(currentChat.knowledge_base, { updateMessage: false });
        setStatus(error.message || "Error connecting to backend.", true);
        return null;
    } finally {
        uploadButton.disabled = false;
    }
}

async function askQuestion() {
    setStatus("Starting your request...");
    const draftQuestion = questionInput.value;
    if (!currentChat || startupLoadFailed) {
        await createNewChat({ preserveQuestion: true });
        if (!currentChat) {
            answer.textContent = "Unable to generate an answer.";
            setStatus("Unable to start a chat session. Please reload the page and try again.", true);
            return;
        }
    }

    const question = (questionInput.value || draftQuestion).trim();
    const webSearchOnly = isWebSearchOnlyEnabled();
    let knowledgeBase = getCurrentKnowledgeBase();
    const selectedFiles = getSelectedFiles();

    if (!webSearchOnly && selectedFiles.length && knowledgeBase.status !== "ready") {
        setStatus("Uploading your files and preparing them for the question...");
        const uploadResult = await uploadDocument();
        if (!uploadResult) {
            answer.textContent = "Unable to generate an answer.";
            return;
        }

        const ready = await waitForKnowledgeBaseReady();
        if (!ready) {
            answer.textContent = "Unable to generate an answer.";
            return;
        }

        knowledgeBase = getCurrentKnowledgeBase();
    }

    if (!webSearchOnly && knowledgeBase.status === "processing") {
        setStatus("Indexing is still running. Waiting for it to finish before answering...");
        const ready = await waitForKnowledgeBaseReady();
        if (!ready) {
            answer.textContent = "Unable to generate an answer.";
            return;
        }

        knowledgeBase = getCurrentKnowledgeBase();
    }

    if (!webSearchOnly && knowledgeBase.status !== "ready") {
        setStatus("Index one or more files first so the backend has content to search.", true);
        return;
    }

    if (!question) {
        setStatus("Enter a question before submitting.", true);
        return;
    }

    askButton.disabled = true;
    answer.textContent = "Thinking...";
    renderSources([]);
    renderReturnedCharts([]);
    renderReturnedVisuals([]);
    setStatus(
        webSearchOnly
            ? "Running a live web search for your question..."
            : "Reviewing the indexed content and any uploaded visuals to prepare an answer..."
    );

    try {
        const response = await apiFetch("/ask", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                chat_id: currentChat.chat_id,
                question,
                web_search_only: webSearchOnly
            })
        });
        const data = await parseJsonResponse(response, "Question failed.");

        currentChat.messages = data.messages || [];
        if (!currentChat.messages.length && data.answer) {
            currentChat.messages = [
                {
                    role: "user",
                    content: question,
                    created_at: new Date().toISOString()
                },
                buildAssistantMessageFromResponse(data)
            ];
        }

        currentChat.updated_at = currentChat.messages[currentChat.messages.length - 1]?.created_at || new Date().toISOString();
        if ((!currentChat.title || currentChat.title === "New chat") && currentChat.messages.length <= 2) {
            currentChat.title = deriveChatTitle(question);
        }

        upsertChatSummary(buildChatSummary(currentChat));
        renderChatList();
        renderConversation(currentChat.messages);
        const latestAssistantMessage = [...currentChat.messages].reverse().find((message) => message.role === "assistant")
            || buildAssistantMessageFromResponse(data);
        renderLatestAssistantMessage(latestAssistantMessage);
        questionInput.value = "";

        const returnedVisualCount = data.returned_image_count || 0;
        const returnedChartCount = data.returned_chart_count || 0;
        if (data.mode === "web_search") {
            setStatus(`Answered using ${data.source_count} web source(s).`);
        } else if (returnedVisualCount > 0 || returnedChartCount > 0) {
            setStatus(`Answered using ${data.source_count} source item(s) and returned ${returnedChartCount} chart(s) plus ${returnedVisualCount} image visual(s) from ${data.file_count || (data.file_names || []).length || 1} indexed file(s).`);
        } else {
            setStatus(`Answered using ${data.source_count} source item(s) across ${data.file_count || (data.file_names || []).length || 1} indexed file(s).`);
        }
    } catch (error) {
        if (error.name === "AbortError") {
            answer.textContent = "Unable to generate an answer.";
            renderReturnedCharts([]);
            renderReturnedVisuals([]);
            setStatus("The request took too long. Please try the web search again.", true);
            return;
        }

        if (error.data && error.data.status === "processing") {
            currentChat.knowledge_base = {
                ...currentChat.knowledge_base,
                status: "processing"
            };
            applyKnowledgeBaseState(currentChat.knowledge_base, { updateMessage: false });
            startStatusPolling();
        }

        answer.textContent = "Unable to generate an answer.";
        renderReturnedCharts([]);
        renderReturnedVisuals([]);
        setStatus(error.message || "Error connecting to backend.", true);
    } finally {
        askButton.disabled = false;
    }
}

fileInput.addEventListener("change", () => {
    const selectedFiles = getSelectedFiles();
    syncQuestionControls();

    fileMeta.textContent = selectedFiles.length
        ? `Selected files: ${formatFileNames(selectedFiles.map((file) => file.name))}. Click Index Files to process them together.`
        : "No file selected yet.";

    if (isWebSearchOnlyEnabled()) {
        setStatus("Web search only is enabled. Ask a question to search the web, or uncheck it to use uploaded files.");
    } else if (selectedFiles.length) {
        setStatus("Click Index Files to start background processing.");
    } else {
        applyKnowledgeBaseState(getCurrentKnowledgeBase(), { updateMessage: true });
    }
});

webSearchOnlyInput.addEventListener("change", () => {
    stopStatusPolling();
    syncQuestionControls();
    applyKnowledgeBaseState(getCurrentKnowledgeBase(), { updateMessage: false });

    if (isWebSearchOnlyEnabled()) {
        questionInput.focus();
        setStatus("Ask a question to run a live web search. Uncheck this option to answer from uploaded files instead.");
        return;
    }

    if (getSelectedFiles().length) {
        setStatus("Click Index Files to process the selected files for this chat.");
        return;
    }

    applyKnowledgeBaseState(getCurrentKnowledgeBase(), { updateMessage: true });

    if (getCurrentKnowledgeBase().status === "processing") {
        startStatusPolling();
    }
});

uploadButton.addEventListener("click", uploadDocument);
askButton.addEventListener("click", askQuestion);
newChatButton.addEventListener("click", createNewChat);

questionInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        askQuestion();
    }
});

updateAskButtonLabel();
syncQuestionControls();
loadChats().catch((error) => {
    startupLoadFailed = true;
    syncQuestionControls();
    setStatus(error.message || "Unable to load saved chats.", true);
});
