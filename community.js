const communityWindow = document.getElementById("communityWindow");
const communityFeed = document.getElementById("communityFeed");
const communityTabs = document.getElementById("communityTabs");
let currentSort = "newest";
let feedRequest = 0;
const viewedThisSession = new Set();

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  });
  let body = {};
  try { body = await response.json(); } catch {}
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

function showCommunityMessage(message, retry = false) {
  communityFeed.innerHTML = `<div class="community-message">${escapeHtml(message)}${
    retry ? '<br><button type="button" data-retry>Try again</button>' : ""
  }</div>`;
}

function formatDate(value) {
  const date = new Date(`${String(value || "").replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function authorMarkup(username, compact = false) {
  const safeName = escapeHtml(username || "creator");
  const profileName = encodeURIComponent(username || "creator");
  const avatar = `https://images.websim.com/avatar/${profileName}`;
  return `<a class="${compact ? "comment-author" : "community-author"}" href="https://websim.com/@${profileName}" target="_blank" rel="noopener">
    <img src="${avatar}" alt="" loading="lazy"><span>@${safeName}</span>
  </a>`;
}

function videoMarkup(video) {
  const id = Number(video.id);
  const selected = video.my_reaction;
  const title = video.title ? `<h3 class="community-title">${escapeHtml(video.title)}</h3>` : "";
  return `<article class="community-card" data-video-id="${id}">
    <video class="community-video" controls playsinline preload="metadata">
      <source src="${escapeHtml(video.video_url)}" type="${escapeHtml(video.mime_type || "video/mp4")}">
    </video>
    <div class="community-card-info">
      ${authorMarkup(video.username)}
      ${title}
      <div class="community-meta">
        <span>${Number(video.views) || 0} views</span>
        <span>${formatDate(video.created_at)}</span>
      </div>
      <div class="community-actions">
        <button type="button" data-action="like" class="${selected === "like" ? "is-selected" : ""}">👍 <span>${Number(video.likes) || 0}</span></button>
        <button type="button" data-action="dislike" class="${selected === "dislike" ? "is-selected" : ""}">👎 <span>${Number(video.dislikes) || 0}</span></button>
        <button type="button" data-action="comments">💬 <span>${Number(video.comment_count) || 0}</span></button>
      </div>
      <div class="comment-error vote-error" aria-live="polite"></div>
      <section class="community-comment-panel" aria-label="Comments">
        <div class="comment-list"><div class="comment-empty">Loading comments…</div></div>
        <form class="comment-form">
          <input name="content" maxlength="500" placeholder="Add a comment…" aria-label="Write a comment">
          <button type="submit">Send</button>
        </form>
        <div class="comment-error" aria-live="polite"></div>
      </section>
    </div>
  </article>`;
}

async function loadCommunity() {
  const requestId = ++feedRequest;
  showCommunityMessage("Loading community videos…");
  try {
    const result = await api(`/api/community/videos?sort=${encodeURIComponent(currentSort)}`);
    if (requestId !== feedRequest) return;
    if (!result.videos?.length) {
      showCommunityMessage("No community videos yet. Share your first video!");
      return;
    }
    communityFeed.innerHTML = result.videos.map(videoMarkup).join("");
  } catch (error) {
    if (requestId !== feedRequest) return;
    showCommunityMessage(error.message || "Community videos could not be loaded.", true);
  }
}

function openCommunity() {
  communityWindow.classList.add("is-open");
  communityWindow.setAttribute("aria-hidden", "false");
  document.body.classList.add("community-open");
  loadCommunity();
}

function closeCommunity() {
  communityWindow.classList.remove("is-open");
  communityWindow.setAttribute("aria-hidden", "true");
  document.body.classList.remove("community-open");
}

function renderComments(list, comments) {
  if (!comments.length) {
    list.innerHTML = '<div class="comment-empty">No comments yet.</div>';
    return;
  }
  list.innerHTML = comments.map((comment) => `<div class="community-comment">
    ${authorMarkup(comment.username, true)}
    <div><div class="comment-content">${escapeHtml(comment.content)}</div></div>
  </div>`).join("");
}

async function loadComments(card) {
  const list = card.querySelector(".comment-list");
  try {
    const result = await api(`/api/community/videos/${card.dataset.videoId}/comments`);
    renderComments(list, result.comments || []);
  } catch (error) {
    list.innerHTML = `<div class="comment-empty">${escapeHtml(error.message)}</div>`;
  }
}

async function onFeedClick(event) {
  const retry = event.target.closest("[data-retry]");
  if (retry) { loadCommunity(); return; }
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const card = button.closest("[data-video-id]");
  const id = card.dataset.videoId;
  const action = button.dataset.action;
  if (action === "comments") {
    const panel = card.querySelector(".community-comment-panel");
    const opening = !panel.classList.contains("is-visible");
    panel.classList.toggle("is-visible", opening);
    if (opening) loadComments(card);
    return;
  }
  if (action === "like" || action === "dislike") {
    const active = button.classList.contains("is-selected");
    try {
      await api(`/api/community/videos/${id}/vote`, {
        method: "POST",
        body: JSON.stringify({ reaction: active ? null : action }),
      });
      loadCommunity();
    } catch (error) {
      card.querySelector(".vote-error").textContent = error.message;
    }
  }
}

async function onFeedSubmit(event) {
  if (!event.target.matches(".comment-form")) return;
  event.preventDefault();
  const form = event.target;
  const card = form.closest("[data-video-id]");
  const input = form.elements.content;
  const errorBox = card.querySelector(".comment-error");
  const send = form.querySelector("button");
  if (!input.value.trim()) return;
  send.disabled = true;
  errorBox.textContent = "";
  try {
    await api(`/api/community/videos/${card.dataset.videoId}/comments`, {
      method: "POST",
      body: JSON.stringify({ content: input.value }),
    });
    input.value = "";
    const count = card.querySelector('[data-action="comments"] span');
    count.textContent = String((Number(count.textContent) || 0) + 1);
    await loadComments(card);
  } catch (error) {
    errorBox.textContent = error.message;
  } finally {
    send.disabled = false;
  }
}

communityTabs.addEventListener("click", (event) => {
  const tab = event.target.closest("[data-sort]");
  if (!tab) return;
  currentSort = tab.dataset.sort;
  communityTabs.querySelectorAll("[data-sort]").forEach((item) => {
    item.classList.toggle("active", item === tab);
  });
  loadCommunity();
});
communityFeed.addEventListener("click", onFeedClick);
communityFeed.addEventListener("submit", onFeedSubmit);
communityFeed.addEventListener("play", async (event) => {
  if (!event.target.matches(".community-video")) return;
  const card = event.target.closest("[data-video-id]");
  const id = card.dataset.videoId;
  if (viewedThisSession.has(id)) return;
  viewedThisSession.add(id);
  try {
    await api(`/api/community/videos/${id}/view`, { method: "POST" });
    const views = card.querySelector(".community-meta span");
    if (views) {
      const current = Number(views.textContent.replace(/[^\d]/g, "")) || 0;
      views.textContent = `${current + 1} views`;
    }
  } catch {
    viewedThisSession.delete(id);
  }
}, true);

document.getElementById("communityOpenBtn").addEventListener("click", openCommunity);
document.getElementById("communityCloseBtn").addEventListener("click", closeCommunity);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && communityWindow.classList.contains("is-open")) closeCommunity();
});

window.communityShareBlob = async (blob, mimeType) => {
  if (!window.websim?.upload) throw new Error("Video sharing requires the Websim upload service.");
  const extension = mimeType.includes("mp4") ? "mp4" : "webm";
  const file = new File([blob], `community-video.${extension}`, { type: mimeType });
  const videoUrl = await window.websim.upload(file);
  await api("/api/community/videos", {
    method: "POST",
    body: JSON.stringify({
      videoUrl,
      mimeType,
      title: "IHTX Community video",
    }),
  });
};
