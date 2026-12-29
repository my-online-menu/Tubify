// ================= SOCKET =================
const socket = io("http://127.0.0.1:8000");

// ================= STATE =================
let playlist = [];
let currentIndex = -1;
let currentPlayingPath = ""; // stable id of the song currently playing (for the green border)
let shuffle = false;       // shuffle-play toggle
let shuffleBag = [];       // remaining shuffled indices for the current cycle
let playHistory = [];      // indices actually played, so Prev works in shuffle
let currentPlayer = null; // <audio> element for playback
let currentFile = "";
let currentThumb = "";
let download = null;             // current download, see DOWNLOAD section
let downloadWatchdog = null;
const savedUrls = new Set();     // saved since the app was opened

// ================= DOM =================
const miniPlayer = document.getElementById("miniPlayer");
const miniCover = document.getElementById("miniCover");
const miniInfo = document.getElementById("miniInfo");
const playPauseBtn = miniPlayer.querySelector(".playPauseBtn");
const fullTime = document.getElementById("fullTime");

miniPlayer.style.display = "none";

// ================= TABS =================
function switchTab(section) {
    document.querySelectorAll(".section").forEach(s => s.classList.remove("active"));
    document.getElementById(section).classList.add("active");
    document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.tab === section));

    // Refresh data when entering a tab
    if (section === "videoSection") {
        loadLibrary();
    } else if (section === "playlistSection") {
        // Always land on the overview, then refresh
        const detail = document.getElementById("playlistDetail");
        const overview = document.getElementById("playlistOverview");
        if (detail) detail.style.display = "none";
        if (overview) overview.style.display = "block";
        loadPlaylists();
    } else if (section === "settingsSection") {
        syncSettings();
    }
}

// ================= SEARCH SYSTEM =================
document.getElementById("searchBtn").addEventListener("click", doSearch);
document.getElementById("queryInput").addEventListener("keydown", e => {
    if (e.key !== "Enter") return;
    e.target.blur();    // hide the keyboard
    doSearch();
});

function doSearch() {
    const q = document.getElementById("queryInput").value.trim();
    if (!q) return alert("Enter search term");

    showOverlay("searchOverlay", true);
    const container = document.getElementById("searchResults");
    container.innerHTML = "";

    fetch("/search", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "query=" + encodeURIComponent(q)
    })
    .then(r => r.json())
    .then(results => {
        showOverlay("searchOverlay", false);

        if (!results || !results.length || results.error) {
            container.innerHTML = `<p style="color:#bbb; text-align:center; margin-top:20px;">
                ${results.error || "No videos found. Try different keywords."}</p>`;
            return;
        }

        results.forEach(v => {
            const div = document.createElement("div");
            div.className = "list-item";
            // Clean up titles that might have quotes
            const safeTitle = v.title.replace(/'/g, "\\'");
            
            div.innerHTML = `
               <img loading="lazy" decoding="async" src="${v.thumbnail || '/static/video-placeholder.png'}"
     onerror="this.src='/static/video-placeholder.png';">
                <div class="item-info">
                    <strong>${escapeHtml(v.title)}</strong><br>
                    <small>${v.channel} • ${v.duration}</small>
                    <div style="margin-top:8px; display:flex; gap:10px;">
                       <button class="save-btn" data-url="${escapeHtml(v.url)}" data-title="${escapeHtml(v.title)}"
                               data-thumb="${escapeHtml(v.thumbnail)}" onclick="downloadFromButton(this)">Save</button>
                        <button class="play-now-btn" data-url="${escapeHtml(v.url)}" data-title="${escapeHtml(v.title)}"
                               data-thumb="${escapeHtml(v.thumbnail)}" onclick="playFromButton(this)">Play</button>
                    </div>
                </div>
            `;
            container.appendChild(div);
        });
        syncSaveButtons();
    })
    .catch(err => {
        console.error(err);
        showOverlay("searchOverlay", false);
        alert("Search failed. Please check your connection.");
    });
}

// ================= DOWNLOAD =================
// One download at a time, shown in the floating #dlCard so the rest of the app
// stays usable. States: preparing -> downloading -> saved | failed.
const dlCard = document.getElementById("dlCard");
let dlHideTimer = null;

function downloadFromButton(btn) {
    downloadVideo(btn.dataset.url, btn.dataset.title, btn.dataset.thumb);
}

// Listen without saving: load the song into Recent, then play it.
async function playFromButton(btn) {
    const { url, title, thumb } = btn.dataset;
    const local = await fetch("/local", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url })
    }).then(r => r.json()).catch(() => ({}));
    if (local.path) playLocal(local.path);
    else downloadVideo(url, title, thumb, "play");
}

function downloadVideo(url, title, thumb, mode = "save") {
    if (download && (download.state === "preparing" || download.state === "downloading")) {
        dlCard.classList.remove("nudge");
        void dlCard.offsetWidth;            // restart the animation
        dlCard.classList.add("nudge");
        return;
    }

    download = { url, title: title || "New song", thumb: thumb || "", mode, state: "preparing", target: 0, shown: 0 };
    document.getElementById("dlTitle").textContent = download.title;
    document.getElementById("dlThumb").src = download.thumb || "/static/video-placeholder.png";
    drawDownloadPercent();
    setDownloadState("preparing", "Getting it ready…");
    armDownloadWatchdog();
    socket.emit("download", { url, mode });
}

function setDownloadState(state, text) {
    clearTimeout(dlHideTimer);
    download.state = state;
    dlCard.dataset.state = state;
    dlCard.classList.add("open");
    document.body.classList.add("dl-open");
    document.getElementById("dlStatus").textContent = text;
    syncSaveButtons();
}

function closeDownloadCard() {
    clearTimeout(dlHideTimer);
    dlCard.classList.remove("open");
    document.body.classList.remove("dl-open");
}

function retryDownload() {
    if (download) downloadVideo(download.url, download.title, download.thumb, download.mode);
}

// Progress arrives in jumps; glide towards the latest value instead.
function animateDownload() {
    const d = download;
    if (!d || d.state !== "downloading") return;
    d.shown += (d.target - d.shown) * 0.12;
    if (d.target - d.shown < 0.3) d.shown = d.target;
    drawDownloadPercent();
    if (d.shown < d.target) requestAnimationFrame(animateDownload);
    else d.animating = false;
}

function drawDownloadPercent() {
    const p = Math.round(download.shown);
    document.getElementById("dlFill").style.transform = `scaleX(${download.shown / 100})`;
    document.getElementById("dlPercent").textContent = p + "%";
}

function syncSaveButtons() {
    const active = download && (download.state === "preparing" || download.state === "downloading");
    document.querySelectorAll(".save-btn[data-url]").forEach(btn => {
        const saving = active && download.mode === "save" && btn.dataset.url === download.url;
        const saved = !saving && savedUrls.has(btn.dataset.url);
        btn.classList.toggle("is-saving", !!saving);
        btn.classList.toggle("is-saved", saved);
        btn.disabled = !!saving || saved;
        btn.textContent = saving ? "Saving" : saved ? "Saved ✓" : "Save";
    });
}

// Fail the download if the backend goes silent (re-armed on every progress event).
function armDownloadWatchdog() {
    clearTimeout(downloadWatchdog);
    downloadWatchdog = setTimeout(() => {
        failDownload("It stopped responding. Check your connection and try again.");
    }, 90000);
}

function failDownload(message) {
    clearTimeout(downloadWatchdog);
    if (!download) return;
    // "ERROR: [youtube] <id>: Reason. Long technical hint" -> "Reason"
    if (/\b403\b/.test(message)) message = "YouTube refused it this time, try again";
    const reason = String(message || "").replace(/^ERROR:\s*/i, "").replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, "").split(". ")[0];
    setDownloadState("failed", reason || "Something went wrong");
}

socket.on("progress", d => {
    if (!download || download.state === "saved" || download.state === "failed") return;
    armDownloadWatchdog();
    download.target = Math.max(download.target, Math.min(d.percent || 0, 100));
    if (download.state === "preparing") setDownloadState("downloading", download.mode === "play" ? "Loading" : "Downloading");
    if (!download.animating) {
        download.animating = true;
        requestAnimationFrame(animateDownload);
    }
});

socket.on("completed", d => {
    clearTimeout(downloadWatchdog);
    const refreshed = loadLibrary();
    clipStates.delete(d.file_path);
    setTimeout(() => getClip(d.file_path), 1500);   // so the loop works offline too
    if (!download) return;
    if (download.mode === "play") {
        download.state = "saved";
        closeDownloadCard();
        refreshed.then(() => playLocal(d.file_path));
        return;
    }
    showSaved();
});

function showSaved() {
    savedUrls.add(download.url);
    download.shown = download.target = 100;
    drawDownloadPercent();
    setDownloadState("saved", "Saved to your library");
    dlHideTimer = setTimeout(closeDownloadCard, 2600);
}

socket.on("error", d => failDownload(d && d.error));

// ================= RECENT =================
// The last songs played without saving. They stay on the phone until newer ones
// push them out; saving one only moves it into the library.
let recentSongs = [];

function renderRecent() {
    const row = document.getElementById("recentRow");
    document.getElementById("recentWrap").style.display = recentSongs.length ? "" : "none";
    row.innerHTML = recentSongs.map((s, i) => `
        <div class="recent-tile" data-path="${escapeHtml(s.path)}" onclick="playSong(recentSongs[${i}].path)">
            <img loading="lazy" decoding="async" src="${s.thumbnail}" alt=""
                 onerror="this.src='/static/video-placeholder.png';">
            <button class="recent-save" onclick="event.stopPropagation(); saveRecent(recentSongs[${i}].path)"
                    aria-label="Save to library">${icon("plus", true)}</button>
            <button class="recent-del" onclick="event.stopPropagation(); removeRecent(recentSongs[${i}].path)"
                    aria-label="Remove from Recent">${icon("close", true)}</button>
            <span>${escapeHtml(s.title)}</span>
        </div>`).join("");
    updateNowPlayingHighlight();
}

// Play a song that is already on the phone, from the library or from Recent.
function playLocal(path) {
    const libraryIndex = originalLibrary.findIndex(s => s.path === path);
    if (libraryIndex >= 0) return playByIndex(libraryIndex);

    const index = recentSongs.findIndex(s => s.path === path);
    if (index < 0) return;
    // It moves to the front of Recent, then continues with the others in that order.
    playlist = [recentSongs[index], ...recentSongs.filter((_, i) => i !== index)];
    queueIsLibrary = false;
    resetShuffleState();
    playAudio(`/download/${encodeURIComponent(path)}`, recentSongs[index].thumbnail, 0);

    fetch("/recent/touch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path })
    }).then(loadLibrary);
}

function saveRecent(path) {
    const song = recentSongs.find(s => s.path === path);
    if (!song) return;
    fetch("/recent/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path })
    }).then(r => r.json()).then(res => {
        loadLibrary();
        if (!res.success) return;
        savedUrls.add(song.url);
        syncSaveButtons();
        // Don't take over the card while something else is loading.
        if (download && (download.state === "preparing" || download.state === "downloading")) return;
        download = { url: song.url, title: song.title, thumb: song.thumbnail, mode: "save", state: "saved", target: 100, shown: 100 };
        document.getElementById("dlTitle").textContent = song.title;
        document.getElementById("dlThumb").src = song.thumbnail;
        showSaved();
    });
}

function removeRecent(path) {
    const song = recentSongs.find(s => s.path === path);
    if (!song) return;
    tbConfirm("Remove from Recent", `Remove “${song.title}”? You can still find it again with Search.`,
        "Remove", () => deleteRecent([path]));
}

function clearRecent() {
    const paths = recentSongs.map(s => s.path);
    tbConfirm("Clear Recent", "Remove all songs from Recent? Your Library is not affected.",
        "Clear", () => deleteRecent(paths));
}

function deleteRecent(paths) {
    fetch("/recent/remove", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths })
    }).then(loadLibrary);
}

// The players offer "save" only while an unsaved song is playing.
function syncPlayerSave() {
    const unsaved = recentSongs.some(s => s.path === currentPlayingPath);
    document.querySelectorAll(".player-save").forEach(b => { b.style.display = unsaved ? "" : "none"; });
    slides.forEach(s => { s.save.style.display = recentSongs.some(r => r.path === s.path) ? "" : "none"; });
}

// ================= LIBRARY =================
let newestLibrary = [];      // as the backend sends it: newest first
let originalLibrary = [];    // the same songs in the order shown on screen
let queueIsLibrary = false;  // playing from the Library (not a playlist or Recent)?
let librarySort = localStorage.getItem("tubifySort") === "abc" ? "abc" : "newest";
const byTitle = new Intl.Collator(undefined, { sensitivity: "base", numeric: true, ignorePunctuation: true });

function sortLibrary() {
    originalLibrary = [...newestLibrary];
    if (librarySort !== "abc") return;
    // Skip emoji, quotes and brackets in front, so "🔥 Cool" is found under C.
    originalLibrary.forEach(s => { s.sortKey = s.title.replace(/^[^\p{L}\p{N}]+/u, "") || s.title; });
    originalLibrary.sort((a, b) => byTitle.compare(a.sortKey, b.sortKey));
}

function syncSortButton() {
    const abc = librarySort === "abc";
    document.getElementById("sortLabel").textContent = abc ? "A–Z" : "Newest";
    document.getElementById("sortBtn").setAttribute("aria-label",
        abc ? "Sorted A to Z. Show newest first" : "Sorted by newest. Show A to Z");
}

function toggleLibrarySort() {
    librarySort = librarySort === "abc" ? "newest" : "abc";
    localStorage.setItem("tubifySort", librarySort);
    syncSortButton();
    sortLibrary();
    reorderLibraryQueue();
    filterLibrary();
    document.getElementById("videoSection").scrollTop = 0;
}

// ----- LETTER STRIP (A–Z order): slide along it to jump through the list -----
const libSection = document.getElementById("videoSection");
const letterBar = document.getElementById("letterBar");
const letterBubble = document.getElementById("letterBubble");
const LETTERS_FROM = 10;     // shorter lists do not need it
let letters = [];            // [{ letter, row }]: the first row of every letter
let letterDrag = false;

function letterOf(song) {
    const first = [...song.sortKey][0].toUpperCase();
    if (!/\p{L}/u.test(first)) return "#";
    return first === "Й" ? first : first.normalize("NFKD")[0];    // É is under E, but Й is not И
}

function buildLetters(items) {
    letters = [];
    if (librarySort === "abc" && items.length >= LETTERS_FROM) {
        const rows = document.getElementById("videoList").children, seen = new Set();
        items.forEach((song, i) => {
            const letter = letterOf(song);
            if (!seen.has(letter)) { seen.add(letter); letters.push({ letter, row: rows[i] }); }
        });
    }
    if (letters.length < 2) letters = [];
    libSection.classList.toggle("with-letters", letters.length > 0);
    drawLetters();
}

function drawLetters() {
    if (!letters.length || !libSection.classList.contains("active")) return;
    const listTop = document.getElementById("videoList").getBoundingClientRect().top + libSection.scrollTop;
    letterBar.style.top = `${Math.round(listTop)}px`;
    // Too many letters for the screen: print some, sliding still reaches them all.
    const n = letters.length, fit = Math.max(2, Math.min(n, Math.floor(letterBar.clientHeight / 14)));
    letterBar.innerHTML = Array.from({ length: fit }, (_, i) => {
        const at = fit === n ? i : Math.round(i * (n - 1) / (fit - 1));
        return `<span data-at="${at}">${escapeHtml(letters[at].letter)}</span>`;
    }).join("");
    markLetter();
}

function showLetter(at) {
    let on = null;
    for (const el of letterBar.children) if (+el.dataset.at <= at) on = el;
    for (const el of letterBar.children) el.classList.toggle("on", el === on);
}

// While the list scrolls, light up the letter that is at the top.
function markLetter() {
    if (!letters.length || letterDrag) return;
    const line = libSection.getBoundingClientRect().top + 40;
    let at = 0;
    while (at + 1 < letters.length && letters[at + 1].row.getBoundingClientRect().top <= line) at++;
    showLetter(at);
}

function slideLetters(e) {
    if (!letterDrag || !letters.length) return;
    const bar = letterBar.getBoundingClientRect();
    const y = Math.max(0, Math.min(bar.height - 1, e.clientY - bar.top));
    const at = Math.floor(y / bar.height * letters.length);
    letterBubble.textContent = letters[at].letter;
    letterBubble.style.top = `${bar.top + y}px`;
    letterBubble.classList.add("open");
    showLetter(at);
    libSection.scrollTop += letters[at].row.getBoundingClientRect().top - libSection.getBoundingClientRect().top - 8;
}

function endLetters() {
    letterDrag = false;
    letterBubble.classList.remove("open");
}

letterBar.addEventListener("pointerdown", e => {
    letterDrag = true;
    letterBar.setPointerCapture(e.pointerId);
    slideLetters(e);
});
letterBar.addEventListener("pointermove", slideLetters);
letterBar.addEventListener("pointerup", endLetters);
letterBar.addEventListener("pointercancel", endLetters);
let letterFrame = 0;
libSection.addEventListener("scroll", () => {
    if (letters.length && !letterFrame) letterFrame = requestAnimationFrame(() => { letterFrame = 0; markLetter(); });
}, { passive: true });
window.addEventListener("resize", drawLetters);

// Next and Previous follow the list on screen. The song that is playing stays on.
function reorderLibraryQueue() {
    if (!queueIsLibrary || currentIndex < 0) return;
    const at = new Map(originalLibrary.map((s, i) => [s.path, i]));
    if (!at.has(currentPlayingPath)) return;
    const move = list => list.map(i => at.get(playlist[i].path)).filter(i => i !== undefined);
    shuffleBag = move(shuffleBag);
    playHistory = move(playHistory);
    playlist = [...originalLibrary];
    currentIndex = at.get(currentPlayingPath);
    updateNowPlayingHighlight();
    settle(0);
}

function loadLibrary() {
    return fetch("/playlist")
        .then(r => {
            if (!r.ok) throw new Error("Backend starting...");
            return r.json();
        })
        .then(data => {
            newestLibrary = data.video || [];
            sortLibrary();
            recentSongs = data.recent || [];
            restorePlayer();
            syncQueueWithLibrary();
            filterLibrary();
            renderRecent();
            const title = document.getElementById("libraryTitle");
            if (title) title.textContent = `Library (${originalLibrary.length})`;
            console.log("Library loaded successfully");
        })
        .catch(err => {
            console.warn("Retrying library load in 1s...", err);
            // If offline or backend not ready, wait and try again
            setTimeout(loadLibrary, 1000);
        });
}

// Android may close the screen while the music goes on. When it opens again, pick
// up the song and queue that are playing. Runs once, after the first library load.
let playerRestored = false;

function restorePlayer() {
    if (playerRestored) return;
    playerRestored = true;
    if (currentIndex >= 0 || typeof Android === "undefined" || !Android.nowPlayingJS) return;
    const path = Android.nowPlayingJS();
    const songs = new Map([...recentSongs, ...originalLibrary].map(s => [s.path, s]));
    if (!songs.has(path)) return;

    let queue = [];
    try { queue = JSON.parse(localStorage.getItem("tubifyQueue")) || []; } catch (e) { /* use the library */ }
    if (!queue.includes(path)) queue = originalLibrary.some(s => s.path === path) ? originalLibrary.map(s => s.path) : [path];
    playlist = queue.filter(p => songs.has(p)).map(p => songs.get(p));
    queueIsLibrary = localStorage.getItem("tubifyQueueFrom") === "library";
    currentIndex = playlist.findIndex(s => s.path === path);
    currentPlayingPath = path;
    isAndroidPlayer = true;
    const song = playlist[currentIndex];
    currentThumb = song.thumbnail;
    miniInfo.textContent = song.title;
    miniCover.src = song.thumbnail;
    miniPlayer.style.display = "flex";
    updateFullAudioPlayer();
    syncMiniPlayButton();
}

// Refreshing the library must not replace the queue of a song that is playing:
// new songs shift every index, and the queue may be a playlist. Only drop
// deleted songs and keep pointing at the current one.
function syncQueueWithLibrary() {
    if (currentIndex < 0) {
        playlist = [...originalLibrary];
        return;
    }
    const existing = new Set([...originalLibrary, ...recentSongs].map(s => s.path));
    const kept = playlist.filter(s => existing.has(s.path));
    if (kept.length === playlist.length) return;
    const now = kept.findIndex(s => s.path === currentPlayingPath);
    // If the current song itself was deleted, step back one so Next plays the one after it.
    currentIndex = now >= 0 ? now : kept.length ? (currentIndex - 1 + kept.length) % kept.length : 0;
    playlist = kept;
    resetShuffleState();
}

// New helper function to draw the list
function icon(name, line) {
    return `<svg class="ic${line ? " line" : ""}"><use href="#i-${name}"/></svg>`;
}

function rowArt(song) {
    return `<div class="row-art"><img loading="lazy" decoding="async" src="${song.thumbnail || '/static/video-placeholder.png'}" alt=""
                 onerror="this.src='/static/video-placeholder.png';"><span class="row-eq" aria-hidden="true"><i></i><i></i><i></i></span></div>`;
}

// Tapping a song plays it; tapping the one that is already on opens the player.
function playSong(path) {
    if (path === currentPlayingPath) openFullAudioPlayer();
    else playLocal(path);
}

function renderLibrary(items) {
    const container = document.getElementById("videoList");
    if (!container) return;
    if (!items.length) {
        container.innerHTML = `<div class="playlist-empty">${originalLibrary.length ? "No songs match your search." : "No songs yet. Find one in Search and tap Save."}</div>`;
        buildLetters([]);
        return;
    }

    // Build in a fragment and insert once (fewer reflows for big libraries).
    const frag = document.createDocumentFragment();

    // Map path -> master index once, instead of findIndex per row (O(n) vs O(n^2)).
    const indexByPath = {};
    originalLibrary.forEach((item, i) => { indexByPath[item.path] = i; });

    items.forEach((v) => {
        const masterIndex = indexByPath[v.path];

        const div = document.createElement("div");
        div.className = "list-item song";
        div.onclick = () => playSong(v.path);
        div.dataset.path = v.path;
        if (v.path && v.path === currentPlayingPath) div.classList.add("active");

        const tags = (v.playlists || [])
            .map(p => `<span class="song-tag">${escapeHtml(p.name)}</span>`)
            .join("");

        // We only pass the INDEX to the functions.
        // This avoids all quote/syntax errors.
        div.innerHTML = `
            ${rowArt(v)}
            <div class="item-info">
                <div class="song-title">${escapeHtml(v.title)}</div>
                <div class="song-tags">${tags}</div>
            </div>
            <button class="row-btn" onclick="event.stopPropagation(); openAddToPlaylist(${masterIndex})" aria-label="Add to playlist">${icon("plus", true)}</button>
            <button class="row-btn" onclick="event.stopPropagation(); removeByIndex(${masterIndex})" aria-label="Delete song">${icon("trash", true)}</button>
        `;
        frag.appendChild(div);
    });

    container.innerHTML = "";
    container.appendChild(frag);
    buildLetters(items);
}
// Mark the row of the currently-playing song (green border) wherever it appears.
function updateNowPlayingHighlight() {
    if (currentPlayingPath) {
        localStorage.setItem("tubifyQueue", JSON.stringify(playlist.map(s => s.path)));
        localStorage.setItem("tubifyQueueFrom", queueIsLibrary ? "library" : "");
    }
    syncPlayerSave();
    document.querySelectorAll(".list-item, .recent-tile").forEach(el => {
        if (el.dataset && el.dataset.path && el.dataset.path === currentPlayingPath) {
            el.classList.add("active");
        } else {
            el.classList.remove("active");
        }
    });
}

// New helper to play by index safely
function playByIndex(index) {
    // Playing from the Library: the play queue IS the library.
    playlist = [...originalLibrary];
    queueIsLibrary = true;
    resetShuffleState();

    const track = playlist[index];
    if (!track) return;

    // We clean the path here just before playing
    const cleanPath = track.path.startsWith('/') ? track.path.substring(1) : track.path;
    const playUrl = `/download/${encodeURIComponent(cleanPath)}`;

    playAudio(playUrl, track.thumbnail, index);
}

// New helper to remove by index safely (with confirmation)
function removeByIndex(index) {
    const track = originalLibrary[index];
    if (!track) return;
    tbConfirm(
        "Delete song",
        `Permanently delete “${track.title}” from your device?`,
        "Delete",
        () => { if (typeof removeVideo === 'function') removeVideo(track.path); }
    );
}
// Simple Filter Function
function filterLibrary() {
    const query = document.getElementById("librarySearch").value.toLowerCase();
    
    // Filter the original array based on the title
    const filtered = originalLibrary.filter(song => 
        song.title.toLowerCase().includes(query)
    );
    
    renderLibrary(filtered);
}



// ================= STATE =================
let isAndroidPlayer = false;

// ================= PLAYER =================

// The native service needs a full URL; library thumbnails are "/thumb/..." paths.
function absoluteThumb(thumb) {
    return thumb ? new URL(thumb, "http://127.0.0.1:8000").href : "";
}

function playAudio(file, thumb, index) {
    stopCurrentTrack();

    currentFile = file; // This is now already encoded from playByIndex
    currentThumb = thumb;
    currentIndex = index;
    currentPlayingPath = playlist[index]?.path || "";
    updateNowPlayingHighlight();

    miniInfo.textContent = playlist[index]?.title || "Unknown";
    miniCover.src = thumb || "/static/video-placeholder.png";
    miniPlayer.style.display = "flex";

    if (typeof Android !== "undefined" && Android.playAudioJS) {
        isAndroidPlayer = true;
        // Construct the local address for Android
        // We use 'file' because it's already /download/encoded_name
        const fullUrl = "http://127.0.0.1:8000" + file;
        Android.playAudioJS(fullUrl, absoluteThumb(thumb));
        currentPlayer = null;
    } else {
        isAndroidPlayer = false;
        initAudio(file);
        bindWebTimeline();
    }

    syncMiniPlayButton();
    updateFullAudioPlayer(); 
}

function initAudio(src) {
    stopCurrentTrack();

    currentPlayer = document.createElement("audio");
    currentPlayer.src = src;
    currentPlayer.autoplay = true;
    currentPlayer.preload = "auto";
    currentPlayer.style.display = "none";
    document.body.appendChild(currentPlayer);

    // Ensure duration is loaded for MP4
    currentPlayer.addEventListener("canplaythrough", () => {
        audioTimeline.max = currentPlayer.duration || 0;
    });

   // ====================== AUTO-NEXT FIX ======================
const playNextHandler = () => {
    if (!currentPlayer) return;

    const dur = currentPlayer.duration;
    if (!isFinite(dur)) return; // skip if duration unknown

    // Trigger next track if within 0.3s of end
    if (currentPlayer.currentTime + 0.3 >= dur) {
        goToNextTrack("web-ended");
    }
};

currentPlayer.addEventListener("ended", playNextHandler);
currentPlayer.addEventListener("timeupdate", playNextHandler);

// Also update timeline when metadata is loaded
currentPlayer.addEventListener("loadedmetadata", () => {
    if (!isFinite(currentPlayer.duration)) return;
    audioTimeline.max = currentPlayer.duration;
});


    currentPlayer.addEventListener("play", () => {
        syncMiniPlayButton();
        syncFullPlayButton();
    });
    currentPlayer.addEventListener("pause", () => {
        syncMiniPlayButton();
        syncFullPlayButton();
    });

    currentPlayer.play().catch(() => {
        const resume = () => { currentPlayer.play(); 
            document.removeEventListener("click", resume);
            document.removeEventListener("keydown", resume);
        };
        document.addEventListener("click", resume);
        document.addEventListener("keydown", resume);
    });

}


// ================= STOP CURRENT TRACK =================
function stopCurrentTrack() {
    if (currentPlayer) {
        currentPlayer.pause();
        currentPlayer.src = "";
        currentPlayer.remove();
        currentPlayer = null;
    }
}



// ================= MINI PLAYER CONTROLS =================
function toggleMiniPlay() {
    if (currentPlayer && !isAndroidPlayer) {
        // Web/desktop audio
        if (currentPlayer.paused) {
            currentPlayer.play().catch(() => {
                // fallback for autoplay restrictions
            }).finally(syncMiniPlayButton);
        } else {
            currentPlayer.pause();
            syncMiniPlayButton();
        }
    } else if (isAndroidPlayer && typeof Android.togglePlayPauseJS !== "undefined") {
        // Android playback
        Android.togglePlayPauseJS();
        // short delay to sync button state
        setTimeout(syncMiniPlayButton, 100);
    } else {
        syncMiniPlayButton();
    }
}


function closeMiniPlayer() {
    if (currentPlayer) currentPlayer.pause();
    else if (typeof Android !== "undefined" && Android.isPlayingJS && Android.togglePlayPauseJS) {
        if (Android.isPlayingJS()) Android.togglePlayPauseJS();
    }
    miniPlayer.style.display = "none";
    currentIndex = -1;
    currentPlayingPath = "";
    updateNowPlayingHighlight();
    loadLibrary();
}

// ================= PLAY NEXT TRACK =================
// ================= SHUFFLE =================
function buildShuffleBag(exclude) {
    shuffleBag = [];
    for (let i = 0; i < playlist.length; i++) if (i !== exclude) shuffleBag.push(i);
    for (let i = shuffleBag.length - 1; i > 0; i--) {   // Fisher–Yates
        const j = Math.floor(Math.random() * (i + 1));
        const t = shuffleBag[i]; shuffleBag[i] = shuffleBag[j]; shuffleBag[j] = t;
    }
}

// Next index: shuffled (each song once per cycle, no immediate repeat) or linear.
function nextIndexAfter(idx) {
    if (playlist.length <= 1) return 0;
    if (shuffle) {
        if (!shuffleBag.length) buildShuffleBag(idx);
        return shuffleBag.length ? shuffleBag.pop() : (idx + 1) % playlist.length;
    }
    return (idx + 1) % playlist.length;
}

function resetShuffleState() {
    shuffleBag = [];
    playHistory = [];
}

function toggleShuffle() {
    shuffle = !shuffle;
    shuffleBag = [];
    if (shuffle) buildShuffleBag(currentIndex);
    syncShuffleButton();
    settle(0);
}

function syncShuffleButton() {
    const b = document.getElementById("shuffleBtn");
    if (b) b.classList.toggle("active", shuffle);
}

window.playNextTrack = function(source) {
    console.log("Auto-playing next track. Triggered by:", source);

    if (!playlist || playlist.length === 0) return;
    turnDir = 1;

    // Remember where we were so Prev can retrace (esp. in shuffle).
    if (currentIndex >= 0) {
        playHistory.push(currentIndex);
        if (playHistory.length > 300) playHistory.shift();
    }

    // Calculate next index (shuffle-aware)
    currentIndex = nextIndexAfter(currentIndex);
    const track = playlist[currentIndex];

    if (track) {
        // Clean path: remove leading slash if it exists to avoid //
        const cleanPath = track.path.startsWith('/') ? track.path.substring(1) : track.path;
        const fileUrl = `http://127.0.0.1:8000/download/${encodeURIComponent(cleanPath)}`;
        
        // Update UI labels immediately
        miniInfo.textContent = track.title;
        miniCover.src = track.thumbnail || "/static/video-placeholder.png";
        currentPlayingPath = track.path;
        updateNowPlayingHighlight();

        // Call the Android Service to start the new file
        if (typeof Android !== "undefined" && Android.playAudioJS) {
            Android.playAudioJS(fileUrl, absoluteThumb(track.thumbnail));
        } else {
            initAudio(`/download/${cleanPath}`);
        }
        
        updateFullAudioPlayer();
        syncMiniPlayButton();
        console.log("Successfully switched to:", track.title);
    }
};






// ================= PLAY PREV TRACK =================
function playPrevTrack() {
    if (!playlist.length) return;
    turnDir = -1;

    if (shuffle && playHistory.length) {
        currentIndex = playHistory.pop();   // go back through what actually played
    } else {
        currentIndex = (currentIndex - 1 + playlist.length) % playlist.length;
    }
    const track = playlist[currentIndex];
    if (!track) return;

    miniInfo.textContent = track.title;
    miniCover.src = track.thumbnail || "/static/video-placeholder.png";
    currentPlayingPath = track.path;
    updateNowPlayingHighlight();

    if (isAndroidPlayer && typeof Android.playAudioJS === "function") {
        const fileUrl = "http://127.0.0.1:8000/download/" + encodeURIComponent(track.path);
        Android.playAudioJS(fileUrl, absoluteThumb(track.thumbnail));
    } else {
        initAudio(`/download/${track.path}`);
    }

    updateFullAudioPlayer();
    syncMiniPlayButton();
}
 
// ================= FULL PLAYER ELEMENTS =================
const fullAudioPlayer = document.getElementById("fullAudioPlayer");
const fullPlayPauseBtn = document.getElementById("fullPlayPauseBtn");
const audioTimeline = document.getElementById("audioTimeline");

// #fullTime stays inside .slider-container (positioned by CSS).

// ================= TIME UTILS =================
function formatTime(sec) {
    const minutes = Math.floor(sec / 60);
    const seconds = Math.floor(sec % 60).toString().padStart(2, "0");
    return `${minutes}:${seconds}`;
}

// ================= UPDATE FULL PLAYER =================
function updateFullAudioPlayer() {
    if (currentIndex < 0 || !playlist.length) return;

    showTrack(playlist[currentIndex]);
    syncFullPlayButton();
    syncShuffleButton();
}

// ================= WEB TIMELINE SYNC =================
function bindWebTimeline() {
    if (!currentPlayer || isAndroidPlayer) return;

    currentPlayer.onloadedmetadata = () => {
        audioTimeline.max = currentPlayer.duration || 0;
    };

    currentPlayer.ontimeupdate = () => {
        if (!isFinite(currentPlayer.duration)) return;

        audioTimeline.value = currentPlayer.currentTime;
        fullTime.textContent =
            formatTime(currentPlayer.currentTime) +
            " / " +
            formatTime(currentPlayer.duration);
    };
}

function showPlayed(pos, dur) {
    const part = dur > 0 ? Math.min(1, pos / dur) : 0;
    document.getElementById("miniFill").style.transform = `scaleX(${part})`;
    audioTimeline.style.setProperty("--played", part * 100 + "%");
}

// ================= SEEK =================
audioTimeline.addEventListener("input", (e) => {
    userIsDragging = true;
    const val = parseFloat(e.target.value);
    const max = parseFloat(e.target.max) || 0;
    // Update text immediately while sliding
    showPlayed(val, max);
    if (fullTime) fullTime.textContent = formatTime(val) + " / " + formatTime(max);
});

audioTimeline.addEventListener("change", (e) => {
    userIsDragging = false;
    const seekTo = parseFloat(e.target.value);
    if (!isAndroidPlayer && currentPlayer) {
        currentPlayer.currentTime = seekTo;
    } else if (isAndroidPlayer && Android?.seekJS) {
        Android.seekJS(seekTo);
    }
});

// ================= PLAY/PAUSE TOGGLE =================
function toggleFullPlay() {
    if (!isAndroidPlayer && currentPlayer) {
        currentPlayer.paused ? currentPlayer.play() : currentPlayer.pause();
        syncFullPlayButton();
        syncMiniPlayButton?.();
    } else if (isAndroidPlayer && Android?.togglePlayPauseJS) {
        Android.togglePlayPauseJS();
        setTimeout(syncFullPlayButton, 100);
        setTimeout(() => syncMiniPlayButton?.(), 100);
    }
}

// ================= OPEN/CLOSE FULL PLAYER =================
miniPlayer.addEventListener("click", e => {
    if (!e.target.closest("button")) openFullAudioPlayer();
});

// ================= REEL =================
// The full player shows one song per page: swipe up for the next, down for the
// previous. "live" is the page on screen, "peek" waits with the neighbour.
const slides = [...fullAudioPlayer.querySelectorAll(".slide")].map(el => ({
    el, path: "",
    cover: el.querySelector(".slide-cover"),
    title: el.querySelector(".full-info"),
    bg: el.querySelector(".slide-bg"),
    clip: el.querySelector(".slide-clip"),
    save: el.querySelector(".slide-save")
}));
let [live, peek] = slides;
let turnDir = 1;            // 1 = next, -1 = previous
let turning = null;         // timer while a page is moving
let drag = null;
let settleTimer = null;
let clipsOn = localStorage.getItem("tubifyClips") !== "off";
const clipStates = new Map();   // path -> promise of "ready" | "none" | "failed"

slides.forEach(slide => {
    slide.save.addEventListener("click", () => saveRecent(slide.path));
    slide.cover.addEventListener("load", () => drawBackdrop(slide));
    slide.clip.addEventListener("loadeddata", () => {
        if (!slide.clip.hasAttribute("src")) return;
        slide.el.classList.add("has-clip");
        syncClips();
    });
});

// The blurred cover behind the player: blurred once on a tiny canvas that is
// stretched to the screen. A live CSS blur this big is far too heavy to move.
function drawBackdrop(slide) {
    const { width: w, height: h } = slide.bg, ctx = slide.bg.getContext("2d"), img = slide.cover;
    const scale = 1.2 * Math.max(w / img.naturalWidth, h / img.naturalHeight);
    const iw = img.naturalWidth * scale, ih = img.naturalHeight * scale;
    ctx.clearRect(0, 0, w, h);
    ctx.filter = "blur(3px) saturate(1.2)";
    ctx.drawImage(img, (w - iw) / 2, (h - ih) / 2, iw, ih);
}

function playerOpen() { return fullAudioPlayer.classList.contains("open"); }

// The song that Next (1) or Previous (-1) will play.
function neighbour(dir) {
    const n = playlist.length;
    if (n < 2 || currentIndex < 0) return null;
    if (dir < 0) return playlist[shuffle && playHistory.length ? playHistory[playHistory.length - 1] : (currentIndex - 1 + n) % n];
    if (!shuffle) return playlist[(currentIndex + 1) % n];
    if (!shuffleBag.length) buildShuffleBag(currentIndex);
    return playlist[shuffleBag[shuffleBag.length - 1]];
}

function fillSlide(slide, song) {
    if (slide.path === song.path) return;
    slide.path = song.path;
    slide.cover.src = song.thumbnail || "/static/video-placeholder.png";
    slide.title.textContent = song.title || "No file playing";
    setClip(slide, false);
    syncPlayerSave();
}

function setClip(slide, on) {
    if (on === slide.clip.hasAttribute("src")) return;
    slide.el.classList.remove("has-clip");
    if (on) slide.clip.src = `/clip/${encodeURIComponent(slide.path)}`;
    else {
        slide.clip.removeAttribute("src");
        slide.clip.load();      // frees the video decoder
    }
    syncClips();
}

// The loop moves only while its song plays and the page is visible.
function syncClips() {
    const moving = playerOpen() && !document.hidden && isPlayingNow();
    slides.forEach(slide => {
        if (!slide.el.classList.contains("has-clip")) return;
        if (moving && slide === live) slide.clip.play().catch(() => {});
        else slide.clip.pause();
    });
    fullAudioPlayer.classList.toggle("on-clip", live.el.classList.contains("has-clip"));
}

// Makes the loop if the phone doesn't have it yet.
function getClip(path) {
    if (!clipsOn) return Promise.resolve("off");
    if (!clipStates.has(path)) {
        clipStates.set(path, fetch("/make_clip", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path })
        }).then(r => r.json()).then(d => d.state).catch(() => "failed").then(state => {
            if (state === "failed") setTimeout(() => clipStates.delete(path), 60000);   // offline or refused: try again later
            return state;
        }));
    }
    return clipStates.get(path);
}

// Once a page rests: get the next one ready, then the loops.
function settle(delay = 350) {
    clearTimeout(settleTimer);
    if (!playerOpen() || document.hidden) return;
    settleTimer = setTimeout(async () => {
        if (drag || turning) return;
        const next = neighbour(1), hint = document.getElementById("upNext");
        hint.textContent = next ? `Swipe up · ${next.title}` : "";
        if (next) fillSlide(peek, next);
        for (const slide of next ? [live, peek] : [live]) {
            const path = slide.path;
            const state = await getClip(path);
            if (!playerOpen()) return;
            if (state === "ready" && clipsOn && slide.path === path) setClip(slide, true);
        }
    }, delay);
}

function placeSlides(offset, dir, animate) {
    const height = fullAudioPlayer.clientHeight;
    [live, peek].forEach(s => { s.el.style.transition = animate ? "transform .3s cubic-bezier(.2,.8,.3,1)" : "none"; });
    live.el.style.transform = offset ? `translateY(${offset}px)` : "none";
    peek.el.style.transform = `translateY(${offset + dir * height}px)`;
    peek.el.style.visibility = "visible";
}

function endTurn() {
    clearTimeout(turning);
    turning = null;
    placeSlides(0, 1, false);
    peek.el.style.visibility = "hidden";
}

// Bring a song on screen, turning the page if the player is open.
function showTrack(song) {
    if (live.path === song.path) return;
    const from = drag && Math.sign(-drag.offset) === turnDir ? drag.offset : 0;
    const animate = live.path && playerOpen() && !document.hidden;
    drag = null;
    if (turning || !animate) endTurn();
    if (!animate) {
        fillSlide(live, song);
    } else {
        fillSlide(peek, song);
        placeSlides(from, turnDir, false);
        live.el.getBoundingClientRect();        // start the move from here
        [live, peek] = [peek, live];
        placeSlides(0, -turnDir, true);
        turning = setTimeout(() => { endTurn(); settle(); }, 320);
        syncClips();
    }
    settle();
}

fullAudioPlayer.addEventListener("touchstart", e => {
    if (e.target === audioTimeline || e.touches.length > 1) return;
    if (turning) endTurn();
    const t = e.touches[0];
    drag = { x: t.clientX, y: t.clientY, time: e.timeStamp, offset: 0, dir: 0, moving: false };
}, { passive: true });

fullAudioPlayer.addEventListener("touchmove", e => {
    if (!drag) return;
    const t = e.touches[0], dy = t.clientY - drag.y;
    if (!drag.moving) {
        if (Math.abs(dy) < 10 || Math.abs(dy) < Math.abs(t.clientX - drag.x)) return;
        drag.moving = true;
        drag.closing = dy > 0 && drag.y < 90;       // pulled down from the top edge
    }
    if (drag.closing) { drag.offset = dy; return; }
    const dir = dy < 0 ? 1 : -1, song = neighbour(dir);
    if (dir !== drag.dir && song) fillSlide(peek, song);
    drag.dir = dir;
    drag.offset = song ? dy : dy * 0.2;             // nothing there: only give a little
    placeSlides(drag.offset, dir, false);
    if (!song) peek.el.style.visibility = "hidden";
}, { passive: true });

function endDrag(e) {
    if (!drag) return;
    const { offset, dir, moving, closing, time } = drag;
    if (moving && !closing && e.type === "touchend" && neighbour(dir)) {
        const far = Math.abs(offset) > fullAudioPlayer.clientHeight * 0.2;
        const fast = Math.abs(offset) > 40 && Math.abs(offset) / (e.timeStamp - time) > 0.45;
        if (far || fast) {
            dir > 0 ? playNextTrack() : playPrevTrack();    // showTrack() finishes the move
            if (!drag) return;
        }
    }
    drag = null;
    if (closing && offset > 90) return closeFullAudioPlayer();
    if (!moving || closing) return;
    placeSlides(0, dir, true);
    turning = setTimeout(() => { endTurn(); settle(); }, 320);
}
fullAudioPlayer.addEventListener("touchend", endDrag, { passive: true });
fullAudioPlayer.addEventListener("touchcancel", endDrag, { passive: true });

document.addEventListener("visibilitychange", () => { syncClips(); settle(); });

function setClips(on) {
    clipsOn = on;
    localStorage.setItem("tubifyClips", on ? "on" : "off");
    clipStates.clear();
    if (!on) slides.forEach(s => setClip(s, false));
}

let closeTimer = null;

function openFullAudioPlayer() {
    clearTimeout(closeTimer);
    fullAudioPlayer.classList.add("open");
    fullAudioPlayer.style.display = "flex";
    fullAudioPlayer.style.animation = "popIn 0.25s ease";
    updateFullAudioPlayer();
    settle(0);
}

function closeFullAudioPlayer() {
    fullAudioPlayer.classList.remove("open");
    fullAudioPlayer.style.animation = "popOut 0.25s ease forwards";
    closeTimer = setTimeout(() => {
        fullAudioPlayer.style.display = "none";
        endTurn();
        slides.forEach(s => setClip(s, false));
    }, 250);
}

// ================= ANDROID TIMELINE SYNC =================
let androidTimelineInterval = null;
let userIsDragging = false; 

// Add helper listeners to stop sync while touching
audioTimeline.addEventListener("mousedown", () => { userIsDragging = true; });
audioTimeline.addEventListener("touchstart", () => { userIsDragging = true; });
audioTimeline.addEventListener("mouseup", () => { userIsDragging = false; });
audioTimeline.addEventListener("touchend", () => { userIsDragging = false; });

function startAndroidTimelineSync() {
    if (androidTimelineInterval) clearInterval(androidTimelineInterval);

    androidTimelineInterval = setInterval(() => {
        // Ensure we are in Android mode and the bridge exists
        if (typeof Android === "undefined" || !isAndroidPlayer || userIsDragging) return;

        try {
            // These now point to the methods we just added to JSBridge in Java
            const pos = Android.getCurrentPositionJS();
            const dur = Android.getDurationJS();

            if (dur > 0) {
                audioTimeline.max = dur;
                audioTimeline.value = pos;
                showPlayed(pos, dur);
                fullTime.textContent = formatTime(pos) + " / " + formatTime(dur);
            } else {
                if (fullTime) fullTime.textContent = "0:00";
            }
        } catch (e) {
            console.error("Bridge Sync Error:", e);
        }
    }, 800);
}
startAndroidTimelineSync();

// ================= FULL PLAYER PLAY/PAUSE SYNC =================
function isPlayingNow() {
    if (currentPlayer) return !currentPlayer.paused;
    return typeof Android !== "undefined" && !!Android.isPlayingJS && Android.isPlayingJS();
}

function setPlayIcon(btn, playing) {
    if (btn.dataset.playing === String(playing)) return;
    btn.dataset.playing = playing;
    btn.innerHTML = icon(playing ? "pause" : "play");
    btn.setAttribute("aria-label", playing ? "Pause" : "Play");
}

function syncFullPlayButton() { setPlayIcon(fullPlayPauseBtn, isPlayingNow()); }

// ================= AUTO UPDATE ON TRACK CHANGE =================
const _playAudio = playAudio;
playAudio = function (file, thumb, index) {
    _playAudio(file, thumb, index);

    // Bind timeline only for web
    if (!isAndroidPlayer) bindWebTimeline();

    setTimeout(updateFullAudioPlayer, 50);
};

const _playNextTrack = playNextTrack;
playNextTrack = function () {
    _playNextTrack();
    setTimeout(updateFullAudioPlayer, 50);
};

const _playPrevTrack = playPrevTrack;
playPrevTrack = function () {
    _playPrevTrack();
    setTimeout(updateFullAudioPlayer, 50);
};


// Full-player styling and popIn/popOut keyframes now live in styles.css.















// ================= REMOVE =================
function removeVideo(path) {
    fetch("/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) })
        .then(loadLibrary);
}

 

// ================= UTILS =================
function showOverlay(id, show) {
    const el = document.getElementById(id);
    if (!el) return;
    el.style.display = show ? "flex" : "none";
}

// ================= MINI PLAYER SYNC =================
function syncMiniPlayButton() {
    const playing = isPlayingNow();
    setPlayIcon(playPauseBtn, playing);
    setPlayIcon(fullPlayPauseBtn, playing);
    document.body.classList.toggle("is-playing", playing);
    syncClips();
}

// ================= BACKGROUND POLLING =================
function startBackgroundSync() {
    setInterval(() => { if (typeof Android !== "undefined" && Android.isPlayingJS) syncMiniPlayButton(); }, 2000);
}

// ================= EXPORT / IMPORT =================
let lastExportJSON = "";

function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove("open");
}

// ----- EXPORT -----
function openExport() {
    const modal = document.getElementById("exportModal");
    const info = document.getElementById("exportInfo");
    const text = document.getElementById("exportText");
    const shareBtn = document.getElementById("shareExportBtn");

    // Hide the native "Share file" button when not running inside Android
    if (shareBtn) {
        shareBtn.style.display =
            (typeof Android !== "undefined" && Android.shareLibraryJS) ? "" : "none";
    }

    info.textContent = "Loading…";
    text.value = "";
    modal.classList.add("open");

    fetch("/export_data")
        .then(r => r.json())
        .then(data => {
            const songs = data.songs || [];
            lastExportJSON = JSON.stringify({ songs }, null, 2);
            text.value = lastExportJSON;
            if (!songs.length) {
                info.textContent =
                    "No exportable songs yet. Only songs downloaded with this updated version include a source link.";
            } else {
                info.textContent =
                    `${songs.length} song${songs.length === 1 ? "" : "s"} ready to export.`;
            }
        })
        .catch(err => {
            console.error("Export load failed", err);
            info.textContent = "Could not load library for export.";
        });
}

function copyExport() {
    const text = document.getElementById("exportText");
    if (!text.value) return;
    text.select();
    text.setSelectionRange(0, 999999);
    try {
        // Modern API first, fall back to execCommand for the WebView
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text.value);
        } else {
            document.execCommand("copy");
        }
        alert("Library JSON copied to clipboard");
    } catch (e) {
        document.execCommand("copy");
        alert("Library JSON copied");
    }
}

function shareExport() {
    if (!lastExportJSON) return alert("Nothing to share yet");
    if (typeof Android !== "undefined" && Android.shareLibraryJS) {
        Android.shareLibraryJS(lastExportJSON);
    } else {
        // Web fallback: trigger a normal file download
        window.location = "/export";
    }
}

// ----- IMPORT -----
function openImport() {
    document.getElementById("importText").value = "";
    document.getElementById("importFile").value = "";
    document.getElementById("importProgress").style.display = "none";
    document.getElementById("importProgressBar").style.width = "0%";
    document.getElementById("importProgressText").textContent = "";
    const btn = document.getElementById("startImportBtn");
    btn.disabled = false;
    btn.textContent = "Start Import";
    document.getElementById("importModal").classList.add("open");
}

function loadImportFile(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = e => {
        document.getElementById("importText").value = e.target.result || "";
    };
    reader.onerror = () => alert("Could not read that file");
    reader.readAsText(file);
}

function startImport() {
    const raw = document.getElementById("importText").value.trim();
    if (!raw) return alert("Pick a file or paste exported JSON first");

    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return alert("That doesn't look like valid JSON");
    }

    // Accept either {songs:[...]} or a bare [...] array
    const songs = Array.isArray(parsed) ? parsed : (parsed.songs || []);
    const valid = songs.filter(s => s && s.url);
    if (!valid.length) return alert("No songs with URLs found in that file");

    const btn = document.getElementById("startImportBtn");
    btn.disabled = true;
    btn.textContent = "Importing…";

    const progress = document.getElementById("importProgress");
    const bar = document.getElementById("importProgressBar");
    const txt = document.getElementById("importProgressText");
    progress.style.display = "flex";
    bar.style.width = "0%";
    txt.textContent = `Starting import of ${valid.length} song(s)…`;

    socket.emit("import_library", { songs: valid });
}

// ----- IMPORT SOCKET EVENTS -----
socket.on("import_started", d => {
    const txt = document.getElementById("importProgressText");
    if (txt) txt.textContent = `Importing 0 / ${d.total}…`;
});

socket.on("import_progress", d => {
    const bar = document.getElementById("importProgressBar");
    const txt = document.getElementById("importProgressText");
    if (!bar || !txt) return;

    const overall = d.total ? (d.current - 1 + (d.percent || 0) / 100) / d.total : 0;
    bar.style.width = Math.min(overall * 100, 100).toFixed(0) + "%";

    let label = `${d.current} / ${d.total}`;
    if (d.status === "skipped") label += " — already saved";
    else if (d.status === "failed") label += " — failed";
    else label += ` — ${d.percent || 0}%`;
    txt.textContent = `${label}: ${d.title || ""}`;
});

socket.on("import_done", d => {
    const bar = document.getElementById("importProgressBar");
    const txt = document.getElementById("importProgressText");
    const btn = document.getElementById("startImportBtn");
    if (bar) bar.style.width = "100%";
    if (txt) {
        txt.textContent =
            `Done — ${d.added} added, ${d.skipped} skipped, ${d.failed} failed`;
    }
    if (btn) {
        btn.disabled = false;
        btn.textContent = "Start Import";
    }
    loadLibrary();
});

// ================= PLAYLISTS =================
let allPlaylists = [];
let currentPlaylistSongs = [];
let currentPlaylistId = null;
let currentPlaylistName = "";
let addTargetPath = null;

function escapeHtml(s) {
    return String(s == null ? "" : s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function loadPlaylists() {
    return fetch("/playlists")
        .then(r => r.json())
        .then(data => {
            allPlaylists = data.playlists || [];
            renderPlaylists();
            return allPlaylists;
        })
        .catch(err => console.warn("Playlist load failed", err));
}

function renderPlaylists() {
    const container = document.getElementById("playlistList");
    if (!container) return;

    if (!allPlaylists.length) {
        container.innerHTML =
            `<div class="playlist-empty">No playlists yet. Tap “+ New” to create one,
             then add songs from your Library with the ＋ button.</div>`;
        return;
    }

    container.innerHTML = "";
    allPlaylists.forEach(p => {
        const cover = (p.songs[0] && p.songs[0].thumbnail) || "/static/video-placeholder.png";
        const div = document.createElement("div");
        div.className = "playlist-card";
        div.onclick = () => openPlaylist(p.id);
        div.innerHTML = `
            <img class="pl-cover" loading="lazy" decoding="async" src="${cover}" onerror="this.src='/static/video-placeholder.png';">
            <div class="pl-meta">
                <div class="pl-name">${escapeHtml(p.name)}</div>
                <div class="pl-count">${p.count} song${p.count === 1 ? "" : "s"}</div>
            </div>
        `;
        container.appendChild(div);
    });
}

function openPlaylist(id) {
    const p = allPlaylists.find(x => x.id === id);
    if (!p) return;

    currentPlaylistId = id;
    currentPlaylistName = p.name;
    currentPlaylistSongs = p.songs || [];

    document.getElementById("playlistOverview").style.display = "none";
    document.getElementById("playlistDetail").style.display = "block";
    document.getElementById("playlistDetailName").textContent = p.name;

    renderPlaylistSongs();
}

function renderPlaylistSongs() {
    const container = document.getElementById("playlistDetailSongs");
    if (!container) return;

    if (!currentPlaylistSongs.length) {
        container.innerHTML =
            `<div class="playlist-empty">This playlist is empty. Add songs from your
             Library using the ＋ button.</div>`;
        return;
    }

    container.innerHTML = "";
    currentPlaylistSongs.forEach((v, i) => {
        const div = document.createElement("div");
        div.className = "list-item song";
        div.onclick = () => v.path === currentPlayingPath ? openFullAudioPlayer() : playPlaylistSong(i);
        div.dataset.path = v.path;
        if (v.path && v.path === currentPlayingPath) div.classList.add("active");
        div.innerHTML = `
            ${rowArt(v)}
            <div class="item-info"><div class="song-title">${escapeHtml(v.title)}</div></div>
            <button class="row-btn" onclick="event.stopPropagation(); removeFromPlaylist(${i})" aria-label="Remove from playlist">${icon("close", true)}</button>
        `;
        container.appendChild(div);
    });
}

function closePlaylistDetail() {
    document.getElementById("playlistDetail").style.display = "none";
    document.getElementById("playlistOverview").style.display = "block";
    currentPlaylistId = null;
    loadPlaylists();
}

function playPlaylistSong(index) {
    if (!currentPlaylistSongs.length) return;

    // Playing from a playlist: the play queue IS this playlist.
    playlist = currentPlaylistSongs;
    queueIsLibrary = false;
    resetShuffleState();

    const track = playlist[index];
    if (!track) return;

    const cleanPath = track.path.startsWith('/') ? track.path.substring(1) : track.path;
    playAudio(`/download/${encodeURIComponent(cleanPath)}`, track.thumbnail, index);
}

// ----- Reusable in-app dialogs (match the app style) -----
function tbPrompt(title, defaultValue, placeholder, onOk) {
    const modal = document.getElementById("inputModal");
    const field = document.getElementById("inputModalField");
    const okBtn = document.getElementById("inputModalOk");

    document.getElementById("inputModalTitle").textContent = title;
    field.value = defaultValue || "";
    field.placeholder = placeholder || "";

    const submit = () => {
        const val = field.value.trim();
        if (!val) { field.focus(); return; }
        closeModal("inputModal");
        onOk(val);
    };
    okBtn.onclick = submit;
    field.onkeydown = (e) => { if (e.key === "Enter") submit(); };

    modal.classList.add("open");
    setTimeout(() => { field.focus(); field.select(); }, 60);
}

function tbConfirm(title, message, okLabel, onOk) {
    document.getElementById("confirmModalTitle").textContent = title;
    document.getElementById("confirmModalMsg").textContent = message;
    const ok = document.getElementById("confirmModalOk");
    ok.textContent = okLabel || "Confirm";
    ok.onclick = () => { closeModal("confirmModal"); onOk(); };
    document.getElementById("confirmModal").classList.add("open");
}

function createPlaylistPrompt() {
    tbPrompt("New playlist", "", "Playlist name", (name) => {
        fetch("/playlists/create", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name })
        }).then(r => r.json()).then(() => loadPlaylists());
    });
}

function renameCurrentPlaylist() {
    if (!currentPlaylistId) return;
    tbPrompt("Rename playlist", currentPlaylistName, "Playlist name", (name) => {
        fetch("/playlists/rename", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: currentPlaylistId, name })
        }).then(r => r.json()).then(() => {
            currentPlaylistName = name;
            document.getElementById("playlistDetailName").textContent = name;
        });
    });
}

function deleteCurrentPlaylist() {
    if (!currentPlaylistId) return;
    tbConfirm("Delete playlist", "Delete this playlist? Your songs stay in the Library.", "Delete", () => {
        fetch("/playlists/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: currentPlaylistId })
        }).then(r => r.json()).then(() => closePlaylistDetail());
    });
}

function removeFromPlaylist(index) {
    const track = currentPlaylistSongs[index];
    if (!track || !currentPlaylistId) return;
    tbConfirm(
        "Remove from playlist",
        `Remove “${track.title}” from this playlist? It stays in your Library.`,
        "Remove",
        () => {
            fetch("/playlists/remove", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: currentPlaylistId, path: track.path })
            }).then(r => r.json()).then(() => {
                currentPlaylistSongs.splice(index, 1);
                renderPlaylistSongs();
            });
        }
    );
}

// ----- ADD TO PLAYLIST (from the Library) -----
function openAddToPlaylist(masterIndex) {
    const track = originalLibrary[masterIndex];
    if (!track) return;

    addTargetPath = track.path;
    document.getElementById("addToPlaylistSong").textContent = track.title;
    document.getElementById("newPlaylistInline").value = "";
    document.getElementById("addToPlaylistModal").classList.add("open");

    // Load fresh playlist data so membership checkmarks are accurate
    fetch("/playlists").then(r => r.json()).then(data => {
        allPlaylists = data.playlists || [];
        renderAddToPlaylistOptions();
    });
}

function renderAddToPlaylistOptions() {
    const box = document.getElementById("addToPlaylistOptions");
    if (!box) return;

    if (!allPlaylists.length) {
        box.innerHTML = `<div class="tb-modal-sub">No playlists yet — create one below.</div>`;
        return;
    }

    box.innerHTML = "";
    allPlaylists.forEach(p => {
        const inIt = p.songs.some(s => s.path === addTargetPath);
        const opt = document.createElement("div");
        opt.className = "tb-pl-option" + (inIt ? " checked" : "");
        opt.onclick = () => toggleSongInPlaylist(p.id, inIt);
        opt.innerHTML = `
            <div class="pl-check">${inIt ? "✓" : ""}</div>
            <div>${escapeHtml(p.name)}</div>
        `;
        box.appendChild(opt);
    });
}

// Update just one song's tag chips in place (avoids re-fetching + re-rendering
// the entire library after a playlist toggle).
function updateRowTagsForPath(path) {
    const tags = allPlaylists
        .filter(p => (p.songs || []).some(s => (s.path || s) === path))
        .map(p => ({ id: p.id, name: p.name }));

    // Keep the master library data in sync for future full re-renders.
    const song = originalLibrary.find(s => s.path === path);
    if (song) song.playlists = tags;

    const html = tags.map(t => `<span class="song-tag">${escapeHtml(t.name)}</span>`).join("");
    document.querySelectorAll(".list-item").forEach(el => {
        if (el.dataset && el.dataset.path === path) {
            const box = el.querySelector(".song-tags");
            if (box) box.innerHTML = html;
        }
    });
}

function toggleSongInPlaylist(id, currentlyIn) {
    const endpoint = currentlyIn ? "/playlists/remove" : "/playlists/add";
    fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, path: addTargetPath })
    }).then(r => r.json()).then(() => {
        const p = allPlaylists.find(x => x.id === id);
        if (p) {
            if (currentlyIn) {
                p.songs = p.songs.filter(s => s.path !== addTargetPath);
            } else {
                p.songs.push({ path: addTargetPath });
            }
        }
        renderAddToPlaylistOptions();
        updateRowTagsForPath(addTargetPath); // patch just this row's tags
    });
}

function createPlaylistInline() {
    const input = document.getElementById("newPlaylistInline");
    const name = input.value.trim();
    if (!name) return;

    fetch("/playlists/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
    }).then(r => r.json()).then(res => {
        input.value = "";
        // If a song is targeted, drop it straight into the new playlist
        if (res.id && addTargetPath) {
            return fetch("/playlists/add", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: res.id, path: addTargetPath })
            });
        }
    }).then(() => {
        return fetch("/playlists").then(r => r.json());
    }).then(data => {
        if (data) allPlaylists = data.playlists || [];
        renderAddToPlaylistOptions();
        if (addTargetPath) updateRowTagsForPath(addTargetPath);
    });
}

// ================= APP UPDATE =================
// Asks GitHub for the newest release every few hours at most. The answer is kept in
// localStorage so the card can come back without asking again.
const UPDATE_CHECK_EVERY = 6 * 3600 * 1000;
const UPDATE_SNOOZE = 3 * 24 * 3600 * 1000;
const updateCard = document.getElementById("updateCard");
let offeredUpdate = null;

function readUpdateState() {
    try { return JSON.parse(localStorage.getItem("tubifyUpdate")) || {}; } catch (e) { return {}; }
}

function writeUpdateState(changes) {
    localStorage.setItem("tubifyUpdate", JSON.stringify({ ...readUpdateState(), ...changes }));
}

function isNewerVersion(a, b) {
    const x = a.split(".").map(Number), y = b.split(".").map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    }
    return false;
}

// force: asked for in Settings. Returns "offline", "current" or "available".
async function checkForUpdate(force = false) {
    if (typeof Android === "undefined" || !Android.getVersionJS) return "current";
    if (offeredUpdate) return "available";
    let state = readUpdateState();
    const age = Date.now() - (state.checked || 0);
    if (force || age < 0 || age > UPDATE_CHECK_EVERY) {
        try {
            const res = await fetch("https://api.github.com/repos/my-online-menu/Tubify/releases/latest");
            if (!res.ok) return "offline";
            const release = await res.json();
            const apk = (release.assets || []).find(a => a.name === "tubify.apk");
            const sha = ((apk && apk.digest) || "").replace("sha256:", "");
            writeUpdateState({
                checked: Date.now(),
                latest: sha ? {
                    version: release.tag_name.replace(/^v/, ""),
                    sha,
                    notes: (release.body || "").split("\n").filter(l => /^\s*[-*] /.test(l))
                        .map(l => l.replace(/^\s*[-*] /, "").replace(/\*\*/g, "").trim()).slice(0, 4)
                } : null
            });
        } catch (e) {
            return "offline";     // try again next time
        }
        state = readUpdateState();
    }
    const latest = state.latest;
    if (!latest || !isNewerVersion(latest.version, Android.getVersionJS())) return "current";
    if (!force && state.snoozed === latest.version && Date.now() < state.snoozedUntil) return "available";
    if (!offeredUpdate) showUpdate(latest);
    return "available";
}

function showUpdate(latest) {
    offeredUpdate = latest;
    document.getElementById("updateTitle").textContent = `Tubify ${latest.version} is available`;
    document.getElementById("updateNotes").innerHTML = latest.notes.map(n => `<li>${escapeHtml(n)}</li>`).join("");
    if (Android.downloadedUpdateJS() === latest.version) onUpdateReady();   // left before installing
    else setUpdateState("offer", "", "Update");
}

function setUpdateState(state, status, button) {
    updateCard.dataset.state = state;
    updateCard.classList.add("open");
    document.getElementById("updateStatus").textContent = status;
    document.getElementById("updateBtn").textContent = button;
}

function startUpdate() {
    if (updateCard.dataset.state === "ready") return Android.installUpdateJS();
    onUpdateProgress(0);
    Android.downloadUpdateJS(offeredUpdate.version, offeredUpdate.sha);
}

function snoozeUpdate() {
    writeUpdateState({ snoozed: offeredUpdate.version, snoozedUntil: Date.now() + UPDATE_SNOOZE });
    updateCard.classList.remove("open");
    offeredUpdate = null;
}

// Called by AppUpdater.java
function onUpdateProgress(percent) {
    document.getElementById("updateFill").style.transform = `scaleX(${percent / 100})`;
    setUpdateState("loading", `Downloading ${percent}%`, "Update");
}
function onUpdateReady() { setUpdateState("ready", "Ready. Your songs are kept.", "Install"); }
function onUpdateFailed() { setUpdateState("failed", "The update didn't download. Check your connection.", "Try again"); }

document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    checkForUpdate();
    syncSettings();         // e.g. back from Android's permission screen
    syncMiniPlayButton();
});
setTimeout(checkForUpdate, 4000);

// ================= SETTINGS =================
const THEMES = [
    { id: "tubify", name: "Tubify", bg: "#0b0b10", line: "#2a2a38", accent: "#1db954" },
    { id: "ocean",  name: "Ocean",  bg: "#090d14", line: "#263448", accent: "#2f9bff" },
    { id: "violet", name: "Violet", bg: "#0d0a14", line: "#2f2646", accent: "#9b6bff" },
    { id: "sunset", name: "Sunset", bg: "#120b0a", line: "#3a2925", accent: "#ff7a45" },
    { id: "black",  name: "Black",  bg: "#000000", line: "#232328", accent: "#1db954" },
    { id: "light",  name: "Light",  bg: "#f3f5f7", line: "#dde2e7", accent: "#12964a" }
];

function currentTheme() {
    const id = document.documentElement.dataset.theme;
    return THEMES.some(t => t.id === id) ? id : "tubify";
}

function applyTheme(id) {
    document.documentElement.dataset.theme = id;
    localStorage.setItem("tubifyTheme", id);
    if (typeof Android !== "undefined" && Android.setThemeJS) {
        const css = getComputedStyle(document.documentElement), color = n => css.getPropertyValue(n).trim();
        Android.setThemeJS(JSON.stringify({
            light: id === "light", bg: color("--bg"), surface: color("--surface-2"), border: color("--surface-3"),
            text: color("--text"), dim: color("--text-dim"), accent: color("--accent"), onAccent: color("--on-accent")
        }));
    }
    renderThemes();
}

function renderThemes() {
    const now = currentTheme();
    document.getElementById("themeGrid").innerHTML = THEMES.map(t => `
        <button class="theme-tile${t.id === now ? " on" : ""}" aria-pressed="${t.id === now}" onclick="applyTheme('${t.id}')">
            <span class="demo" style="background:${t.bg}">
                <b style="background:${t.line}"></b><b style="background:${t.line};width:70%"></b><b style="background:${t.accent};width:45%"></b>
            </span>${t.name}
        </button>`).join("");
}

function setFloating(on) {
    if (typeof Android !== "undefined" && Android.setFloatingJS) Android.setFloatingJS(on);
    syncSettings();
}

function syncSettings() {
    const native = typeof Android !== "undefined" && Android.getFloatingJS;
    const state = native ? Android.getFloatingJS() : "off";
    const hint = document.getElementById("floatingHint");
    document.getElementById("floatingSwitch").checked = state === "on";
    hint.textContent = state === "blocked"
        ? "Android needs your permission: turn it on again and allow “Display over other apps” for Tubify."
        : "A small bubble over other apps while music plays. Tap it to open a mini player.";
    hint.classList.toggle("warn", state === "blocked");
    document.getElementById("clipsSwitch").checked = clipsOn;
    document.getElementById("appVersion").textContent = native ? Android.getVersionJS() : "";
}

async function checkNow() {
    const btn = document.getElementById("checkBtn"), info = document.getElementById("updateInfo");
    btn.disabled = true;
    info.textContent = "Checking…";
    const result = await checkForUpdate(true);
    info.textContent = result === "offline" ? "Couldn't check. Are you online?"
        : result === "available" ? `Version ${offeredUpdate.version} is ready at the top of the screen`
        : "You have the newest version";
    btn.disabled = false;
}

// Android's Back button. Returns false when there is nothing left to close.
function handleBack() {
    const modals = document.querySelectorAll(".tb-modal.open");
    if (modals.length) modals[modals.length - 1].classList.remove("open");
    else if (playerOpen()) closeFullAudioPlayer();
    else if (document.getElementById("playlistSection").classList.contains("active") && currentPlaylistId) closePlaylistDetail();
    else if (!document.getElementById("searchSection").classList.contains("active")) switchTab("searchSection");
    else return false;
    return true;
}

// ================= INIT =================
applyTheme(currentTheme());
syncSettings();
syncMiniPlayButton();
syncSortButton();
loadLibrary();
startBackgroundSync();
