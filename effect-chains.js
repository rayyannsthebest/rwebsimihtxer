const chainCommunity = document.getElementById("effectChainCommunity");
const chainFeed = document.getElementById("effectChainFeed");
const publishDialog = document.getElementById("publishChainDialog");
const publishForm = document.getElementById("publishChainForm");
const publishName = document.getElementById("publishChainName");
const publishError = document.getElementById("publishChainError");
function escapeChainText(value) { return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c])); }
async function chainApi(path, options = {}) { const response = await fetch(path, options); const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.error || "Something went wrong."); return data; }
function openChainCommunity() { chainCommunity.classList.add("is-open"); chainCommunity.setAttribute("aria-hidden", "false"); document.body.classList.add("community-open"); loadEffectChainCommunity(); }
function closeChainCommunity() { chainCommunity.classList.remove("is-open"); chainCommunity.setAttribute("aria-hidden", "true"); document.body.classList.remove("community-open"); }
async function loadEffectChainCommunity() {
  chainFeed.innerHTML = '<p class="ecc-message">Loading effect chains…</p>';
  try {
    const { chains = [] } = await chainApi("/api/community/chains");
    if (!chains.length) { chainFeed.innerHTML = '<p class="ecc-message">No effect chains yet. Publish the first one.</p>'; return; }
    chainFeed.innerHTML = chains.map((chain) => {
      const username = chain.username || "creator"; const profile = encodeURIComponent(username);
      const date = chain.created_at ? new Date(chain.created_at.replace(" ", "T") + "Z").toLocaleDateString() : "";
      return '<article class="ecc-card" data-chain-id="' + Number(chain.id) + '"><div class="ecc-card-top"><a class="ecc-author" href="https://websim.com/@' + profile + '" target="_blank" rel="noopener"><img src="https://images.websim.com/avatar/' + profile + '" alt=""><span>@' + escapeChainText(username) + '</span></a><time>' + escapeChainText(date) + '</time></div><h3>' + escapeChainText(chain.name) + '</h3><button type="button" class="ecc-download" data-download-chain="' + Number(chain.id) + '">Download effect chain</button></article>';
    }).join("");
  } catch (error) { chainFeed.innerHTML = '<p class="ecc-message">' + escapeChainText(error.message) + '</p>'; }
}
function showPublishDialog() { publishError.textContent = ""; publishName.value = ""; publishDialog.classList.add("is-open"); publishDialog.setAttribute("aria-hidden", "false"); publishName.focus(); }
function hidePublishDialog() { publishDialog.classList.remove("is-open"); publishDialog.setAttribute("aria-hidden", "true"); }
document.getElementById("effectChainCommunityOpenBtn").addEventListener("click", openChainCommunity);
document.getElementById("effectChainCommunityCloseBtn").addEventListener("click", closeChainCommunity);
document.getElementById("publishEffectChainBtn").addEventListener("click", showPublishDialog);
document.getElementById("cancelPublishChainBtn").addEventListener("click", hidePublishDialog);
publishDialog.addEventListener("click", (event) => { if (event.target === publishDialog) hidePublishDialog(); });
document.addEventListener("keydown", (event) => { if (event.key === "Escape") { if (publishDialog.classList.contains("is-open")) hidePublishDialog(); else if (chainCommunity.classList.contains("is-open")) closeChainCommunity(); } });
publishForm.addEventListener("submit", async (event) => {
  event.preventDefault(); const submit = publishForm.querySelector('[type="submit"]'); const name = publishName.value.trim(); if (!name) return;
  submit.disabled = true; publishError.textContent = "Publishing…";
  try { const chain = window.getCurrentEffectChainPayload?.(); if (!chain) throw new Error("Effect chain is not ready."); await chainApi("/api/community/chains", { method:"POST", headers:{ "content-type":"application/json" }, body:JSON.stringify({ name, chain }) }); hidePublishDialog(); if (chainCommunity.classList.contains("is-open")) loadEffectChainCommunity(); }
  catch (error) { publishError.textContent = error.message; } finally { submit.disabled = false; }
});
chainFeed.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-download-chain]"); if (!button) return;
  const id = button.dataset.downloadChain; button.disabled = true; const originalText = button.textContent; button.textContent = "Preparing…";
  try {
    const response = await fetch("/api/community/chains/" + encodeURIComponent(id)); const payload = await response.json(); if (!response.ok) throw new Error(payload.error || "Download failed.");
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type:"application/json" }); const objectUrl = URL.createObjectURL(blob); const anchor = document.createElement("a");
    anchor.href = objectUrl; const title = button.closest(".ecc-card").querySelector("h3").textContent; anchor.download = (title.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-|-$/g, "") || "effect-chain") + ".json";
    document.body.append(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(objectUrl); button.textContent = "Downloaded"; setTimeout(() => { button.textContent = originalText; button.disabled = false; }, 1300);
  } catch (error) { button.textContent = originalText; button.disabled = false; window.alert(error.message); }
});
