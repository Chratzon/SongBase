/* ============================================================
   Setlist Manager — App Logic (vanilla JS, no build step)
   Data lives in IndexedDB (incl. PDF blobs) → fully offline capable.
   No window.alert() anywhere (blocked in some sandboxed webviews) —
   validation/errors go through the inline #banner instead.
   File picking uses a <label> wrapping a real <input type="file">
   so the OS file picker opens via native label behavior, never via
   a programmatic input.click() call (also blocked in some webviews).
   ============================================================ */

(() => {
  "use strict";

  // ---------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------
  const uid = () =>
    (crypto.randomUUID ? crypto.randomUUID() : "id-" + Date.now() + "-" + Math.random().toString(16).slice(2));

  const esc = (str) =>
    String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function showBanner(message, type = "error") {
    const el = document.getElementById("banner");
    el.textContent = "";
    const span = document.createElement("span");
    span.textContent = message;
    const closeBtn = document.createElement("button");
    closeBtn.setAttribute("aria-label", "Schließen");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => { el.hidden = true; });
    el.appendChild(span);
    el.appendChild(closeBtn);
    el.className = "banner" + (type === "ok" ? " ok" : "");
    el.hidden = false;
    if (type === "ok") {
      clearTimeout(showBanner._t);
      showBanner._t = setTimeout(() => { el.hidden = true; }, 3500);
    }
  }

  // ---------------------------------------------------------
  // Users — each user gets their own completely separate IndexedDB
  // database (songs, setlists, annotations, exports all isolated), so
  // switching users is like switching to a different, independent
  // installation of the app on the same device. No passwords/accounts —
  // this app has no server, so a "user" is purely a local, unprotected
  // storage partition for organizing a shared device between people/bands.
  //
  // The user list + which one is active lives in localStorage (not inside
  // any per-user IndexedDB — it has to be readable *before* we know which
  // database to open). The very first user created here is deliberately
  // pointed at the original, unsuffixed "setlist-manager-db" name so that
  // upgrading from a previous single-user install doesn't lose or orphan
  // any existing songs/setlists/exports — they just become that user's data.
  // ---------------------------------------------------------
  const USERS_KEY = "songbase-users";
  const LEGACY_DB_NAME = "setlist-manager-db";

  function loadUsersConfig() {
    try {
      const raw = JSON.parse(localStorage.getItem(USERS_KEY) || "null");
      if (raw && Array.isArray(raw.users) && raw.users.length > 0) return raw;
    } catch {}
    const defaultUser = { id: uid(), name: "Standard", dbName: LEGACY_DB_NAME, createdAt: Date.now() };
    const config = { users: [defaultUser], activeUserId: defaultUser.id };
    saveUsersConfig(config);
    return config;
  }

  function saveUsersConfig(config) {
    localStorage.setItem(USERS_KEY, JSON.stringify(config));
  }

  function getAllUsers() {
    return loadUsersConfig().users;
  }

  function getActiveUser() {
    const config = loadUsersConfig();
    return config.users.find((u) => u.id === config.activeUserId) || config.users[0];
  }

  function createUser(name) {
    const config = loadUsersConfig();
    const newUser = { id: uid(), name, dbName: `setlist-manager-db-${uid()}`, createdAt: Date.now() };
    config.users.push(newUser);
    config.activeUserId = newUser.id;
    saveUsersConfig(config);
    return newUser;
  }

  function renameUser(userId, name) {
    const config = loadUsersConfig();
    const user = config.users.find((u) => u.id === userId);
    if (user) { user.name = name; saveUsersConfig(config); }
  }

  // Permanently deletes a user's entire separate database. Refuses to
  // delete the last remaining user — there must always be at least one.
  async function deleteUser(userId) {
    const config = loadUsersConfig();
    if (config.users.length <= 1) return false;
    const user = config.users.find((u) => u.id === userId);
    if (!user) return false;
    config.users = config.users.filter((u) => u.id !== userId);
    if (config.activeUserId === userId) {
      config.activeUserId = config.users[0].id;
    }
    saveUsersConfig(config);
    if (currentDbName === user.dbName && dbPromise) {
      const db = await dbPromise.catch(() => null);
      if (db) db.close();
      dbPromise = null;
      currentDbName = null;
    }
    await new Promise((resolve) => {
      const req = indexedDB.deleteDatabase(user.dbName);
      req.onsuccess = resolve;
      req.onerror = resolve;
      req.onblocked = resolve;
    });
    return true;
  }

  // Switches the active user: closes the current database connection (if
  // any) so the next DB call opens the newly active user's own database.
  async function switchUser(userId) {
    const config = loadUsersConfig();
    if (!config.users.find((u) => u.id === userId) || config.activeUserId === userId) return;
    config.activeUserId = userId;
    saveUsersConfig(config);
    if (dbPromise) {
      const db = await dbPromise.catch(() => null);
      if (db) db.close();
    }
    dbPromise = null;
    currentDbName = null;
  }

  // ---------------------------------------------------------
  // IndexedDB layer
  // ---------------------------------------------------------
  const DB_VERSION = 3;
  let dbPromise = null;
  let currentDbName = null;

  function openDb() {
    const activeDbName = getActiveUser().dbName;
    if (dbPromise && currentDbName === activeDbName) return dbPromise;
    currentDbName = activeDbName;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(activeDbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("songs")) {
          db.createObjectStore("songs", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("setlists")) {
          db.createObjectStore("setlists", { keyPath: "id" });
        }
        // Pen notes for the library PDF preview. One record per song+page,
        // id = "<songId>:<pageNumber>". Kept separate from the song's PDF
        // itself so the original file is never modified.
        if (!db.objectStoreNames.contains("annotations")) {
          db.createObjectStore("annotations", { keyPath: "id" });
        }
        // Ablage: persisted copies of generated exports (GEMA-CSV, annotated
        // song-PDFs, printed setlist PDFs) so the user can come back to them
        // later without regenerating. Stores the actual Blob.
        if (!db.objectStoreNames.contains("exports")) {
          db.createObjectStore("exports", { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function tx(storeName, mode) {
    return openDb().then((db) => db.transaction(storeName, mode).objectStore(storeName));
  }

  function idbGetAll(storeName) {
    return tx(storeName, "readonly").then(
      (store) =>
        new Promise((resolve, reject) => {
          const req = store.getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        })
    );
  }

  function idbGet(storeName, id) {
    return tx(storeName, "readonly").then(
      (store) =>
        new Promise((resolve, reject) => {
          const req = store.get(id);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        })
    );
  }

  function idbPut(storeName, value) {
    return tx(storeName, "readwrite").then(
      (store) =>
        new Promise((resolve, reject) => {
          const req = store.put(value);
          req.onsuccess = () => resolve(value);
          req.onerror = () => reject(req.error);
        })
    );
  }

  function idbDelete(storeName, id) {
    return tx(storeName, "readwrite").then(
      (store) =>
        new Promise((resolve, reject) => {
          const req = store.delete(id);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        })
    );
  }

  // ---------------------------------------------------------
  // In-memory state (hydrated from IndexedDB at startup)
  // ---------------------------------------------------------
  const state = {
    songs: [],       // { id, title, composer, performer, bpm, key, duration, notes, pdfBlob, pdfName, pdfUpdatedAt, textAuthor, publisher, arranger, workNumber }
    setlists: [],     // { id, name, eventDate, venue, entries: [...], gema: {...}, lastUsedAt }
    exports: [],      // { id, type, label, filename, blob, createdAt }
    view: "dashboard",
    currentSetlistId: null,
  };

  // One-time, transparent upgrade from the old flat `songIds: [id, ...]`
  // shape to `entries: [{entryId, songId, transitionToNext, blockLabel}]`.
  // The richer shape is needed so each song can carry its own "flows
  // directly into next" / "block divider before this song" markers, and —
  // crucially — those markers travel WITH the song when it's reordered,
  // since they live on the entry object itself rather than a position index.
  function migrateSetlist(sl) {
    if (!sl.entries) {
      sl.entries = (sl.songIds || []).map((songId) => ({
        entryId: uid(), type: "song", songId, transitionToNext: false, blockLabel: null,
      }));
      delete sl.songIds;
      idbPut("setlists", sl).catch(() => {});
    }
    if (!sl.gema) sl.gema = {};
    return sl;
  }

  async function loadAll() {
    const [songs, setlists, exports_] = await Promise.all([idbGetAll("songs"), idbGetAll("setlists"), idbGetAll("exports")]);
    state.songs = songs.sort((a, b) => a.title.localeCompare(b.title, "de"));
    // Old multi-page lyric PDFs → one continuous page (no-op once done).
    if (window.__setlistApp && window.__setlistApp.migrateLyricsLayout
      && state.songs.some((s) => s.lyricsDoc && s.pdfLayout !== "continuous")) {
      await window.__setlistApp.migrateLyricsLayout(state.songs);
    }
    state.setlists = setlists.map(migrateSetlist).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    state.exports = exports_.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  function findSong(id) { return state.songs.find((s) => s.id === id); }
  function findSetlist(id) { return state.setlists.find((s) => s.id === id); }
  function findExport(id) { return state.exports.find((e) => e.id === id); }

  // Marks a setlist as "recently used" (opened in the editor or started in
  // stage mode) for the Übersicht dashboard's "zuletzt verwendete Setlisten"
  // list. Fire-and-forget: never blocks navigation on the write.
  function touchSetlist(id) {
    const sl = findSetlist(id);
    if (!sl) return;
    sl.lastUsedAt = Date.now();
    idbPut("setlists", sl).catch(() => {});
  }

  // Persists a generated file (CSV/PDF Blob) into the Ablage so the user can
  // come back to it later without regenerating it.
  function saveExport(type, label, filename, blob) {
    const record = { id: uid(), type, label, filename, blob, createdAt: Date.now() };
    return idbPut("exports", record).then(loadAll).then(() => record);
  }

  // ---------------------------------------------------------
  // Shared PDF.js rendering + pinch-zoom (used by stage mode and by the
  // library's "PDF öffnen" preview)
  // ---------------------------------------------------------
  const PDFJS_VERSION = "3.11.174";

  function configurePdfWorker() {
    if (window.pdfjsLib && !window.pdfjsLib.__workerConfigured) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc =
        `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}/pdf.worker.min.js`;
      window.pdfjsLib.__workerConfigured = true;
    }
  }

  // Renders every page of a PDF Blob as a <canvas> inside `container`, sized
  // to the container's width. Using PDF.js instead of an <iframe> avoids
  // relying on the device having a built-in PDF viewer plugin — some Android
  // WebViews don't have one and just show a bare "Open" button instead of
  // the PDF itself. `isStale()` lets the caller abort a still-running render
  // (e.g. because the user navigated to a different song or closed the view).
  async function renderPdfInto(pdfBlob, container, isStale, onPageRendered) {
    configurePdfWorker();
    if (!window.pdfjsLib) {
      container.innerHTML = "<div class=\"stage-empty-pdf\">PDF-Anzeige konnte nicht geladen werden (kein Internetzugriff beim ersten Oeffnen?). Bitte einmal mit Internetverbindung oeffnen, danach funktioniert es auch offline.</div>";
      return;
    }
    container.innerHTML = "<div class=\"stage-empty-pdf\">PDF wird geladen...</div>";
    try {
      const arrayBuffer = await pdfBlob.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
      if (isStale()) return;
      container.innerHTML = "";
      const containerWidth = Math.max(container.clientWidth, 320);
      for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
        if (isStale()) return;
        const page = await pdf.getPage(pageNum);
        const unscaled = page.getViewport({ scale: 1 });
        // Continuous lyric pages can be very tall: keep the canvas below
        // ~16 MP (mobile browsers silently fail on larger canvases).
        const MAX_PIXELS = 16e6;
        let dpr = window.devicePixelRatio || 1;
        const cssH = containerWidth * unscaled.height / unscaled.width;
        if (containerWidth * cssH * dpr * dpr > MAX_PIXELS) dpr = Math.max(1, Math.sqrt(MAX_PIXELS / (containerWidth * cssH)));
        const scale = (containerWidth / unscaled.width) * dpr;
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.className = "pdf-page-canvas";
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        canvas.style.width = containerWidth + "px";
        canvas.style.height = (containerWidth * unscaled.height / unscaled.width) + "px";
        const ctx = canvas.getContext("2d");
        await page.render({ canvasContext: ctx, viewport }).promise;
        if (isStale()) return;
        container.appendChild(canvas);
        if (onPageRendered) onPageRendered(canvas, pageNum);
      }
    } catch (err) {
      if (isStale()) return;
      container.innerHTML = "<div class=\"stage-empty-pdf\">PDF konnte nicht angezeigt werden: " + esc(err.message) + "</div>";
    }
  }

  // Two-finger pinch-to-zoom + pan for the rendered PDF pages, and single-
  // finger pan for scrolling once zoomed (native scroll is disabled on this
  // element so it doesn't fight the transform-based panning).
  function attachPdfZoomPan(outerEl, innerEl, isEnabled) {
    const enabled = isEnabled || (() => true);
    let scale = 1, tx = 0, ty = 0;
    let lastDist = 0;
    let lastCenter = null;
    const pointers = new Map();
    let lastSingle = null;
    let lastTapTime = 0;

    function applyTransform() {
      innerEl.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    }

    function clamp() {
      const cw = outerEl.clientWidth;
      const ch = outerEl.clientHeight;
      const naturalW = innerEl.scrollWidth || cw;
      const naturalH = innerEl.scrollHeight || ch;
      const contentW = naturalW * scale;
      const contentH = naturalH * scale;
      const minTx = Math.min(0, cw - contentW);
      const minTy = Math.min(0, ch - contentH);
      tx = Math.min(0, Math.max(tx, minTx));
      ty = Math.min(0, Math.max(ty, minTy));
    }

    function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
    function mid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }

    function reset() {
      scale = 1; tx = 0; ty = 0;
      applyTransform();
    }

    outerEl.addEventListener("pointerdown", (e) => {
      if (!enabled()) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      outerEl.setPointerCapture(e.pointerId);
      if (pointers.size === 2) {
        const [a, b] = Array.from(pointers.values());
        lastDist = dist(a, b);
        const rect = outerEl.getBoundingClientRect();
        const c = mid(a, b);
        lastCenter = { x: c.x - rect.left, y: c.y - rect.top };
      } else if (pointers.size === 1) {
        lastSingle = { x: e.clientX, y: e.clientY };
        const now = Date.now();
        if (now - lastTapTime < 300) {
          reset(); // double-tap resets zoom
        }
        lastTapTime = now;
      }
    });

    outerEl.addEventListener("pointermove", (e) => {
      if (!enabled()) return;
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size === 2) {
        e.preventDefault();
        const [a, b] = Array.from(pointers.values());
        const rect = outerEl.getBoundingClientRect();
        const currentDist = dist(a, b);
        const center = mid(a, b);
        const centerLocal = { x: center.x - rect.left, y: center.y - rect.top };

        // Two-finger drag (both fingers moving together, distance roughly
        // constant) pans; fingers spreading/pinching also zooms. Both are
        // combined below so a single gesture can do either or both.
        if (lastCenter) {
          tx += centerLocal.x - lastCenter.x;
          ty += centerLocal.y - lastCenter.y;
        }

        const scaleFactor = currentDist / (lastDist || currentDist);
        const newScale = Math.min(4, Math.max(1, scale * scaleFactor));
        const contentX = (centerLocal.x - tx) / scale;
        const contentY = (centerLocal.y - ty) / scale;
        tx = centerLocal.x - contentX * newScale;
        ty = centerLocal.y - contentY * newScale;
        scale = newScale;
        lastDist = currentDist;
        lastCenter = centerLocal;
        clamp();
        applyTransform();
      } else if (pointers.size === 1 && lastSingle) {
        e.preventDefault();
        const dx = e.clientX - lastSingle.x;
        const dy = e.clientY - lastSingle.y;
        tx += scale > 1.001 ? dx : 0;
        ty += dy;
        lastSingle = { x: e.clientX, y: e.clientY };
        clamp();
        applyTransform();
      }
    }, { passive: false });

    function endPointer(e) {
      pointers.delete(e.pointerId);
      lastCenter = null;
      if (pointers.size === 1) {
        const [remaining] = Array.from(pointers.values());
        lastSingle = remaining;
      } else if (pointers.size === 0) {
        lastSingle = null;
      }
    }
    outerEl.addEventListener("pointerup", endPointer);
    outerEl.addEventListener("pointercancel", endPointer);

    applyTransform();
  }

  // Wraps a rendered PDF page canvas with a same-size, absolutely-positioned
  // canvas for pen annotations. Returns { wrap, annCanvas }. Used by both
  // the interactive library viewer and the read-only stage-mode overlay.
  function wrapPageForAnnotations(pageCanvas) {
    const wrap = document.createElement("div");
    wrap.className = "pdf-page-wrap";
    wrap.style.width = pageCanvas.style.width;
    wrap.style.height = pageCanvas.style.height;
    pageCanvas.parentNode.insertBefore(wrap, pageCanvas);
    wrap.appendChild(pageCanvas);

    const annCanvas = document.createElement("canvas");
    annCanvas.className = "pdf-annotation-canvas";
    annCanvas.width = pageCanvas.width;
    annCanvas.height = pageCanvas.height;
    annCanvas.style.width = pageCanvas.style.width;
    annCanvas.style.height = pageCanvas.style.height;
    wrap.appendChild(annCanvas);

    return { wrap, annCanvas };
  }

  // Draws normalized-coordinate pen strokes onto a canvas (used both for the
  // live annotation layer and for baking notes into an exported PDF page).
  function drawStrokesOnCanvas(canvas, strokes) {
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    strokes.forEach((s) => {
      if (!s.points || s.points.length < 2) return;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = Math.max(1, s.widthFrac * canvas.width);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      s.points.forEach((p, i) => {
        const x = p.x * canvas.width;
        const y = p.y * canvas.height;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    });
  }

  // ---------------------------------------------------------
  // Icon system — a small, consistent set of line icons (24x24,
  // stroke=currentColor) replacing emoji throughout the UI so every symbol
  // shares the app's own minimal, geometric look instead of the OS's emoji
  // font. Sized/colored purely via CSS (.icon), so icons automatically pick
  // up whatever color/size context they're placed in.
  // ---------------------------------------------------------
  const ICON_PATHS = {
    moreBars: '<line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="16" y2="12"/><line x1="4" y1="17" x2="12" y2="17"/>',
    expand: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/><path d="M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/>',
    list: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><circle cx="3.5" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="3.5" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="3.5" cy="18" r="1.3" fill="currentColor" stroke="none"/>',
    archive: '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 13h4"/>',
    settings: '<line x1="4" y1="6" x2="20" y2="6"/><circle cx="14" cy="6" r="2" fill="currentColor" stroke="none"/><line x1="4" y1="12" x2="20" y2="12"/><circle cx="8" cy="12" r="2" fill="currentColor" stroke="none"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="16" cy="18" r="2" fill="currentColor" stroke="none"/>',
    info: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/><circle cx="12" cy="7.7" r="1" fill="currentColor" stroke="none"/>',
    trash: '<path d="M4 7h16"/><path d="M9.5 7V4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v3"/><path d="M6 7l1 12.5A2 2 0 0 0 9 21h6a2 2 0 0 0 2-1.5L18 7"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    x: '<line x1="5" y1="5" x2="19" y2="19"/><line x1="19" y1="5" x2="5" y2="19"/>',
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4.5 1L4 15.5Z"/>',
    eraser: '<path d="M20.5 18H10l-6-6a1.8 1.8 0 0 1 0-2.6l7.5-7.5a1.8 1.8 0 0 1 2.6 0l6.5 6.5a1.8 1.8 0 0 1 0 2.6L13.5 18"/><path d="M9 12l6 6"/>',
    printer: '<path d="M6 9V3h12v6"/><rect x="4" y="9" width="16" height="8" rx="1.2"/><path d="M6 17v4h12v-4"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="15" y2="17"/>',
    download: '<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 19h14"/>',
    eye: '<path d="M2 12S6 5 12 5s10 7 10 7-4 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    play: '<path d="M6 4l14 8-14 8V4Z"/>',
    chevronUp: '<path d="M6 15l6-6 6 6"/>',
    chevronDown: '<path d="M6 9l6 6 6-6"/>',
    arrowLeft: '<path d="M19 12H5"/><path d="M11 6l-6 6 6 6"/>',
    arrowRight: '<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
    cornerDownRight: '<path d="M6 4v7a2 2 0 0 0 2 2h10"/><path d="M14 9l4 4-4 4"/>',
    check: '<path d="M4 12l5 5 11-11"/>',
    circle: '<circle cx="12" cy="12" r="8"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4 12H2M22 12h-2M5 5l1.4 1.4M17.6 17.6L19 19M19 5l-1.4 1.4M6.4 17.6L5 19"/>',
    moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    table: '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/>',
    move: '<polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/>',
    layers: '<path d="M12 2l9 5-9 5-9-5 9-5Z"/><path d="M3 12l9 5 9-5"/><path d="M3 17l9 5 9-5"/>',
    home: '<path d="M3 9.5 12 2l9 7.5"/><path d="M5 9.5V21a1 1 0 0 0 1 1h4v-7h4v7h4a1 1 0 0 0 1-1V9.5"/>',
    user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    type: '<path d="M4 7V5h16v2"/><line x1="12" y1="5" x2="12" y2="19"/><line x1="9" y1="19" x2="15" y2="19"/>',
  };

  function icon(name, extraClass) {
    const d = ICON_PATHS[name];
    if (!d) return "";
    return `<svg class="icon${extraClass ? " " + extraClass : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  }

  // Small anchored dropdown menu (used for per-row "more actions" behind the
  // three-bar trigger, matching the app's main hamburger menu). `items` is
  // an array of { label, iconName, onClick, danger? } — pass null for a
  // divider. Closes on outside click, Escape, or after selecting an item.
  function openRowMenu(triggerBtn, items) {
    document.querySelectorAll(".row-menu-backdrop").forEach((el) => el.remove());

    const rect = triggerBtn.getBoundingClientRect();
    const backdrop = document.createElement("div");
    backdrop.className = "row-menu-backdrop";
    const menu = document.createElement("div");
    menu.className = "row-menu";
    menu.innerHTML = items.map((item, i) => {
      if (!item) return '<div class="row-menu-divider"></div>';
      return `<button type="button" class="row-menu-item${item.danger ? " danger" : ""}" data-i="${i}">${icon(item.iconName)}<span>${esc(item.label)}</span></button>`;
    }).join("");
    backdrop.appendChild(menu);
    document.body.appendChild(backdrop);

    // Position after insertion so we can measure the menu's own size.
    const menuRect = menu.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const top = spaceBelow >= menuRect.height + 8 ? rect.bottom + 6 : Math.max(8, rect.top - menuRect.height - 6);
    const left = Math.min(rect.right - menuRect.width, window.innerWidth - menuRect.width - 8);
    menu.style.top = `${top}px`;
    menu.style.left = `${Math.max(8, left)}px`;

    function close() { backdrop.remove(); }
    menu.querySelectorAll(".row-menu-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = items[parseInt(btn.dataset.i, 10)];
        close();
        if (item && item.onClick) item.onClick();
      });
    });
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
    document.addEventListener("keydown", function onKey(e) {
      if (e.key === "Escape") { close(); document.removeEventListener("keydown", onKey); }
    });
  }

  // Styled confirmation dialog (replaces window.confirm(), which renders as
  // an ugly native browser prompt outside the app's design). Returns a
  // Promise<boolean>.
  function showConfirm(message, opts = {}) {
    const confirmLabel = opts.confirmLabel || "Löschen";
    const cancelLabel = opts.cancelLabel || "Abbrechen";
    const danger = opts.danger !== false;
    return new Promise((resolve) => {
      const backdrop = document.createElement("div");
      backdrop.className = "modal-backdrop";
      backdrop.innerHTML = `
        <div class="modal confirm-modal">
          <p class="confirm-message">${esc(message)}</p>
          <div class="modal-actions">
            <button class="btn btn-ghost" id="confirmCancelBtn">${esc(cancelLabel)}</button>
            <button class="btn ${danger ? "btn-danger-solid" : "btn-primary"}" id="confirmOkBtn">${esc(confirmLabel)}</button>
          </div>
        </div>
      `;
      document.body.appendChild(backdrop);
      function close(result) {
        backdrop.remove();
        document.removeEventListener("keydown", onKey);
        resolve(result);
      }
      function onKey(e) {
        if (e.key === "Escape") close(false);
        if (e.key === "Enter") close(true);
      }
      backdrop.querySelector("#confirmCancelBtn").addEventListener("click", () => close(false));
      backdrop.querySelector("#confirmOkBtn").addEventListener("click", () => close(true));
      backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(false); });
      document.addEventListener("keydown", onKey);
      backdrop.querySelector("#confirmOkBtn").focus();
    });
  }

  // Expose for later parts of this file
  window.__setlistApp = {
    state, uid, esc, showBanner, idbPut, idbDelete, idbGet, idbGetAll, loadAll, findSong, findSetlist, touchSetlist,
    renderPdfInto, attachPdfZoomPan, wrapPageForAnnotations, drawStrokesOnCanvas, saveExport, findExport, icon, openRowMenu, showConfirm,
    getAllUsers, getActiveUser, createUser, renameUser, deleteUser, switchUser,
  };
})();

// ============================================================
// Shared PDF viewer modal (used by the library's "PDF öffnen" action).
// Includes a pen/eraser annotation layer for jotting rehearsal notes
// directly onto the song's lyric sheet. Notes are stored separately from
// the PDF itself (never modifying the uploaded file) as normalized-
// coordinate strokes per song+page, so they stay correctly positioned
// regardless of zoom level or screen size.
//
// Touch routing: a single unified pointer handler on the outer scroll
// area decides what one/two fingers do — two fingers always pinch-zoom
// and pan (regardless of the selected tool), one finger draws/erases
// when the pen or eraser tool is active, or pans when in "view" mode.
// This lets the pen stay selected while still being able to zoom/
// navigate with two fingers.
// ============================================================
(() => {
  const { esc, renderPdfInto, idbGet, idbPut, showBanner, icon, showConfirm } = window.__setlistApp;

  const ERASE_RADIUS = 0.025; // normalized (fraction of page width/height)
  const DEFAULT_PEN_WIDTH = 6; // slider units ≈ px at a 1000px-wide reference page

  function openPdfViewer(pdfBlob, title, songId) {
    let closed = false;
    let mode = "view"; // "view" | "pen" | "eraser"
    let penColor = "#ff3b30";
    let penWidthFrac = DEFAULT_PEN_WIDTH / 1000;

    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop pdf-viewer-backdrop";
    backdrop.innerHTML = `
      <div class="pdf-viewer">
        <div class="pdf-viewer-header">
          <span class="pdf-viewer-title">${esc(title)}</span>
          <button class="btn btn-ghost btn-icon" id="closePdfViewerBtn" aria-label="Schließen">${icon("x")}</button>
        </div>
        <div class="pdf-toolbar">
          <div class="pdf-toolbar-group">
            <button class="pdf-tool-btn active" data-mode="view">${icon("move")} Ansehen</button>
            <button class="pdf-tool-btn" data-mode="pen">${icon("pencil")} Stift</button>
            <button class="pdf-tool-btn" data-mode="eraser">${icon("eraser")} Radierer</button>
          </div>
          <div class="pdf-toolbar-group" ${songId ? "" : "hidden"}>
            <label class="pdf-width-wrap">Stärke
              <input type="range" id="penWidthInput" min="1" max="20" value="${DEFAULT_PEN_WIDTH}">
            </label>
            <input type="color" id="penColorInput" value="${penColor}" title="Stiftfarbe">
            <button class="pdf-tool-btn" id="exportPdfBtn">${icon("download")} Exportieren</button>
          </div>
        </div>
        <div class="stage-pdf-area" id="viewerPdfArea"><div class="pdf-zoom-inner" id="viewerPdfInner"></div></div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const outer = backdrop.querySelector("#viewerPdfArea");
    const inner = backdrop.querySelector("#viewerPdfInner");

    // page annotation canvas → controller, populated as pages render
    const pageControllers = new Map();

    // Wires up the annotation layer for one rendered page. Skipped entirely
    // if we don't have a songId to key notes by (defensive fallback).
    function onPageRendered(pageCanvas, pageNum) {
      if (!songId) return;
      const pageId = `${songId}:${pageNum}`;

      const { wrap, annCanvas } = window.__setlistApp.wrapPageForAnnotations(pageCanvas);

      const clearBtn = document.createElement("button");
      clearBtn.className = "pdf-page-clear-btn";
      clearBtn.innerHTML = icon("trash") + " Seite löschen";
      clearBtn.type = "button";
      wrap.appendChild(clearBtn);

      let strokes = [];
      let pending = null; // stroke currently being drawn (not yet committed)

      function redraw() {
        window.__setlistApp.drawStrokesOnCanvas(annCanvas, pending ? [...strokes, pending] : strokes);
      }

      function persist() {
        idbPut("annotations", { id: pageId, songId, page: pageNum, strokes });
      }

      idbGet("annotations", pageId).then((rec) => {
        if (closed) return;
        strokes = (rec && rec.strokes) || [];
        redraw();
      }).catch(() => {});

      clearBtn.addEventListener("click", async () => {
        if (strokes.length === 0) return;
        if (!(await showConfirm("Notizen auf dieser Seite wirklich löschen?"))) return;
        strokes = [];
        redraw();
        persist();
      });

      pageControllers.set(annCanvas, {
        canvas: annCanvas,
        startPen(p, color, widthFrac) {
          pending = { color, widthFrac, points: [p] };
          redraw();
        },
        extendPen(p) {
          if (pending) { pending.points.push(p); redraw(); }
        },
        cancelPen() {
          pending = null;
          redraw();
        },
        finishPen() {
          if (pending) {
            if (pending.points.length > 1) strokes.push(pending);
            pending = null;
            persist();
            redraw();
          }
        },
        eraseAt(p) {
          const before = strokes.length;
          // Distance in page-width units, so the eraser stays round on tall
          // (continuous) pages too.
          const aspect = annCanvas.height / (annCanvas.width || 1);
          strokes = strokes.filter((s) => !s.points.some((pt) => Math.hypot(pt.x - p.x, (pt.y - p.y) * aspect) < ERASE_RADIUS * 1.2));
          if (strokes.length !== before) { redraw(); persist(); }
        },
      });
    }

    renderPdfInto(pdfBlob, inner, () => closed, onPageRendered);

    // Renders each page fresh at export resolution, bakes the saved pen
    // strokes onto it, and assembles a new PDF via jsPDF. The original PDF
    // is never touched — this produces a separate, flattened copy.
    async function exportAnnotatedPdf() {
      if (!window.pdfjsLib || !window.jspdf) {
        showBanner("Export-Bibliothek konnte nicht geladen werden (beim ersten Mal ist einmalig Internetverbindung nötig).", "error");
        return;
      }
      const exportBtn = backdrop.querySelector("#exportPdfBtn");
      const originalLabel = exportBtn.textContent;
      exportBtn.textContent = "… wird erstellt";
      exportBtn.disabled = true;
      try {
        // Self-written texts are shown as one continuous page in the app;
        // only the export is split into DIN-A4 pages. Pen notes are moved
        // onto the page where their text ended up.
        let sourceBlob = pdfBlob;
        let pagedStrokes = null;
        const song = songId ? window.__setlistApp.findSong(songId) : null;
        if (song && song.lyricsDoc && song.pdfLayout === "continuous") {
          const built = window.__setlistApp.buildLyricsPdf(song, song.lyricsDoc.html, song.lyricsDoc.fontSize, { paged: true, withLayout: true });
          if (built) {
            const rec = await idbGet("annotations", `${songId}:1`).catch(() => null);
            sourceBlob = built.blob;
            pagedStrokes = window.__setlistApp.strokesToPaged((rec && rec.strokes) || [], built.layout);
          }
        }
        const arrayBuffer = await sourceBlob.arrayBuffer();
        const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        const { jsPDF } = window.jspdf;
        let doc = null;
        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
          const page = await pdf.getPage(pageNum);
          const viewport = page.getViewport({ scale: 2 }); // decent print/export resolution
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          const ctx = canvas.getContext("2d");
          await page.render({ canvasContext: ctx, viewport }).promise;

          if (songId) {
            let strokes;
            if (pagedStrokes) strokes = pagedStrokes[pageNum - 1] || [];
            else {
              const rec = await idbGet("annotations", `${songId}:${pageNum}`).catch(() => null);
              strokes = (rec && rec.strokes) || [];
            }
            if (strokes.length) {
              // Draw strokes directly on top of the page canvas (one-shot
              // flatten — no separate overlay needed for an export).
              const overlay = document.createElement("canvas");
              overlay.width = canvas.width;
              overlay.height = canvas.height;
              drawStrokesOnCanvasLocal(overlay, strokes);
              ctx.drawImage(overlay, 0, 0);
            }
          }

          const w = canvas.width, h = canvas.height;
          const orientation = w > h ? "landscape" : "portrait";
          const imgData = canvas.toDataURL("image/jpeg", 0.92);
          if (!doc) {
            doc = new jsPDF({ unit: "px", format: [w, h], orientation });
          } else {
            doc.addPage([w, h], orientation);
          }
          doc.addImage(imgData, "JPEG", 0, 0, w, h);
        }

        const blob = doc.output("blob");
        const url = URL.createObjectURL(blob);
        const safeName = (title || "songtext").toLowerCase().replace(/[^a-z0-9]+/g, "-");
        showExportReadyModal(url, `${safeName}-mit-notizen.pdf`);
      } catch (err) {
        console.error("PDF export failed:", err);
        showBanner("Export fehlgeschlagen: " + (err && err.message ? err.message : String(err)), "error");
      } finally {
        exportBtn.textContent = originalLabel;
        exportBtn.disabled = false;
      }
    }

    // Local copy of the stroke-drawing routine so export works even for a
    // song without a live viewer session open (kept in sync with the shared
    // drawStrokesOnCanvas helper's drawing logic).
    function drawStrokesOnCanvasLocal(canvas, strokes) {
      window.__setlistApp.drawStrokesOnCanvas(canvas, strokes);
    }

    function showExportReadyModal(blobUrl, filename) {
      const modalBackdrop = document.createElement("div");
      modalBackdrop.className = "modal-backdrop";
      modalBackdrop.innerHTML = `
        <div class="modal">
          <h2>Export bereit</h2>
          <p style="color:var(--text-dim); font-size:14px; margin-top:-8px;">
            Songtext inkl. Notizen wurde als PDF zusammengestellt.
          </p>
          <div class="modal-actions">
            <button class="btn btn-ghost" id="exportModalCloseBtn">Schließen</button>
            <a class="btn btn-primary" id="exportDownloadLink" href="${blobUrl}" download="${filename}">⬇ PDF herunterladen</a>
          </div>
        </div>
      `;
      document.body.appendChild(modalBackdrop);
      modalBackdrop.querySelector("#exportModalCloseBtn").addEventListener("click", () => {
        URL.revokeObjectURL(blobUrl);
        modalBackdrop.remove();
      });
      modalBackdrop.addEventListener("click", (e) => { if (e.target === modalBackdrop) modalBackdrop.remove(); });
    }

    // ---------------- Unified touch routing ----------------
    let scale = 1, tx = 0, ty = 0;
    let pinchDist = 0;
    let pinchCenter = null;
    let lastSingle = null;
    let lastTapTime = 0;
    const pointers = new Map();
    let activeController = null;
    let activePointerId = null;

    function applyTransform() { inner.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`; }
    function clampPan() {
      const cw = outer.clientWidth, ch = outer.clientHeight;
      const naturalW = inner.scrollWidth || cw, naturalH = inner.scrollHeight || ch;
      const minTx = Math.min(0, cw - naturalW * scale);
      const minTy = Math.min(0, ch - naturalH * scale);
      tx = Math.min(0, Math.max(tx, minTx));
      ty = Math.min(0, Math.max(ty, minTy));
    }
    function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
    function mid(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    function toNorm(canvas, clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      return { x: (clientX - rect.left) / rect.width, y: (clientY - rect.top) / rect.height };
    }

    outer.addEventListener("pointerdown", (e) => {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      outer.setPointerCapture(e.pointerId);

      if (pointers.size >= 2) {
        // A second finger always means pinch/pan, even mid-stroke.
        if (activeController) { activeController.cancelPen(); activeController = null; activePointerId = null; }
        const [a, b] = Array.from(pointers.values());
        pinchDist = dist(a, b);
        const rect = outer.getBoundingClientRect();
        const c = mid(a, b);
        pinchCenter = { x: c.x - rect.left, y: c.y - rect.top };
        return;
      }

      // First (only) finger down.
      if (mode === "view") {
        lastSingle = { x: e.clientX, y: e.clientY };
        const now = Date.now();
        if (now - lastTapTime < 300) { scale = 1; tx = 0; ty = 0; applyTransform(); }
        lastTapTime = now;
        return;
      }

      const target = e.target.closest && e.target.closest(".pdf-annotation-canvas");
      const controller = target && pageControllers.get(target);
      if (!controller) return;
      e.preventDefault();
      activeController = controller;
      activePointerId = e.pointerId;
      const p = toNorm(controller.canvas, e.clientX, e.clientY);
      if (mode === "pen") controller.startPen(p, penColor, penWidthFrac);
      else if (mode === "eraser") controller.eraseAt(p);
    });

    outer.addEventListener("pointermove", (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size >= 2) {
        e.preventDefault();
        const [a, b] = Array.from(pointers.values());
        const rect = outer.getBoundingClientRect();
        const currentDist = dist(a, b);
        const center = mid(a, b);
        const centerLocal = { x: center.x - rect.left, y: center.y - rect.top };

        if (pinchCenter) {
          tx += centerLocal.x - pinchCenter.x;
          ty += centerLocal.y - pinchCenter.y;
        }

        const scaleFactor = currentDist / (pinchDist || currentDist);
        const newScale = Math.min(4, Math.max(1, scale * scaleFactor));
        const contentX = (centerLocal.x - tx) / scale;
        const contentY = (centerLocal.y - ty) / scale;
        tx = centerLocal.x - contentX * newScale;
        ty = centerLocal.y - contentY * newScale;
        scale = newScale;
        pinchDist = currentDist;
        pinchCenter = centerLocal;
        clampPan();
        applyTransform();
        return;
      }

      if (activeController && e.pointerId === activePointerId) {
        e.preventDefault();
        const p = toNorm(activeController.canvas, e.clientX, e.clientY);
        if (mode === "pen") activeController.extendPen(p);
        else if (mode === "eraser") activeController.eraseAt(p);
      } else if (mode === "view" && lastSingle) {
        e.preventDefault();
        tx += scale > 1.001 ? (e.clientX - lastSingle.x) : 0;
        ty += e.clientY - lastSingle.y;
        lastSingle = { x: e.clientX, y: e.clientY };
        clampPan();
        applyTransform();
      }
    }, { passive: false });

    function endPointer(e) {
      pointers.delete(e.pointerId);
      pinchCenter = null;
      if (e.pointerId === activePointerId) {
        if (activeController) activeController.finishPen();
        activeController = null;
        activePointerId = null;
      }
      if (pointers.size === 1) {
        const [remaining] = Array.from(pointers.values());
        lastSingle = remaining;
      } else if (pointers.size === 0) {
        lastSingle = null;
      }
    }
    outer.addEventListener("pointerup", endPointer);
    outer.addEventListener("pointercancel", endPointer);

    const toolbar = backdrop.querySelector(".pdf-toolbar");
    if (songId) {
      toolbar.querySelectorAll(".pdf-tool-btn[data-mode]").forEach((btn) => {
        btn.addEventListener("click", () => {
          mode = btn.dataset.mode;
          toolbar.querySelectorAll(".pdf-tool-btn[data-mode]").forEach((b) => b.classList.toggle("active", b === btn));
        });
      });
      backdrop.querySelector("#penColorInput").addEventListener("input", (e) => { penColor = e.target.value; });
      backdrop.querySelector("#penWidthInput").addEventListener("input", (e) => { penWidthFrac = e.target.value / 1000; });
      backdrop.querySelector("#exportPdfBtn").addEventListener("click", exportAnnotatedPdf);
    } else {
      toolbar.hidden = true; // no songId (defensive fallback) → view-only
    }

    function close() {
      closed = true;
      backdrop.remove();
    }
    backdrop.querySelector("#closePdfViewerBtn").addEventListener("click", close);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
  }

  window.__setlistApp.openPdfViewer = openPdfViewer;
})();

// ============================================================
// View router + top nav
// ============================================================
(() => {
  const { state } = window.__setlistApp;
  const viewRoot = document.getElementById("viewRoot");
  const navButtons = Array.from(document.querySelectorAll(".nav-btn"));
  const sideMenuItems = Array.from(document.querySelectorAll(".side-menu-item"));
  sideMenuItems.forEach((btn) => {
    const iconName = btn.dataset.icon;
    if (iconName) btn.innerHTML = window.__setlistApp.icon(iconName) + " " + btn.textContent;
  });
  const sideMenu = document.getElementById("sideMenu");
  const sideMenuBackdrop = document.getElementById("sideMenuBackdrop");
  const hamburgerBtn = document.getElementById("hamburgerBtn");
  const closeSideMenuBtn = document.getElementById("closeSideMenuBtn");

  function setView(view, opts = {}) {
    state.view = view;
    if (opts.setlistId !== undefined) state.currentSetlistId = opts.setlistId;
    if (view === "setlistEditor" && state.currentSetlistId) {
      window.__setlistApp.touchSetlist(state.currentSetlistId);
    }
    navButtons.forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    sideMenuItems.forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    closeSideMenu();
    if (!opts.fromHistory) {
      history.pushState({ view: state.view, setlistId: state.currentSetlistId }, "");
    }
    render();
  }

  function render() {
    viewRoot.innerHTML = "";
    if (state.view === "dashboard") viewRoot.appendChild(window.__views.renderDashboard());
    else if (state.view === "library") viewRoot.appendChild(window.__views.renderLibrary());
    else if (state.view === "setlists") viewRoot.appendChild(window.__views.renderSetlists());
    else if (state.view === "setlistEditor") viewRoot.appendChild(window.__views.renderSetlistEditor(state.currentSetlistId));
    else if (state.view === "gema") viewRoot.appendChild(window.__views.renderGema(state.currentSetlistId));
    else if (state.view === "print") viewRoot.appendChild(window.__views.renderSetlistPrint(state.currentSetlistId));
    else if (state.view === "storage") viewRoot.appendChild(window.__views.renderStorage());
    else if (state.view === "settings") viewRoot.appendChild(window.__views.renderSettings());
    else if (state.view === "appinfo") viewRoot.appendChild(window.__views.renderAppInfo());
  }

  navButtons.forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });
  sideMenuItems.forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });

  function openSideMenu() {
    sideMenu.hidden = false;
    sideMenuBackdrop.hidden = false;
    requestAnimationFrame(() => sideMenu.classList.add("open"));
  }
  function closeSideMenu() {
    sideMenu.classList.remove("open");
    sideMenuBackdrop.hidden = true;
    setTimeout(() => { if (!sideMenu.classList.contains("open")) sideMenu.hidden = true; }, 200);
  }
  hamburgerBtn.addEventListener("click", openSideMenu);
  closeSideMenuBtn.addEventListener("click", closeSideMenu);
  sideMenuBackdrop.addEventListener("click", closeSideMenu);

  // ---------------------------------------------------------
  // Hardware/gesture back button: by default a PWA has no browser chrome
  // to go "back" through, so the OS back button just closes the app. We
  // push a history entry on every view change so the back button instead
  // steps back through the app's own navigation. Any open overlay (side
  // menu, stage mode, modals) is closed FIRST on a back press — that
  // press is then "refunded" by re-pushing the current state, so closing
  // an overlay never also skips a view back. Only once nothing is open
  // does back actually change the view, and only once there's no more
  // in-app history left does it fall through to actually exiting.
  // ---------------------------------------------------------
  function closeAnyOpenOverlay() {
    let closed = false;
    document.querySelectorAll(".modal-backdrop, .row-menu-backdrop").forEach((el) => {
      el.remove();
      closed = true;
    });
    if (sideMenu.classList.contains("open")) {
      closeSideMenu();
      closed = true;
    }
    const stageOverlay = document.getElementById("stageOverlay");
    if (stageOverlay && !stageOverlay.hidden && window.__stage) {
      window.__stage.close();
      closed = true;
    }
    return closed;
  }

  history.replaceState({ view: state.view, setlistId: state.currentSetlistId }, "");

  window.addEventListener("popstate", (e) => {
    if (closeAnyOpenOverlay()) {
      // Neutralize this pop: put the current (unchanged) state back on top
      // so the address/history position doesn't actually move.
      history.pushState({ view: state.view, setlistId: state.currentSetlistId }, "");
      return;
    }
    if (e.state && e.state.view) {
      setView(e.state.view, { setlistId: e.state.setlistId, fromHistory: true });
    }
    // else: no in-app history left — let the browser handle it normally
    // (exit the app / go to whatever was open before it).
  });

  window.__setlistApp.setView = setView;
  window.__setlistApp.render = render;
})();

// ============================================================
// Users — switcher UI for the fully separate per-user databases set up in
// the first IIFE (getAllUsers/getActiveUser/createUser/renameUser/
// deleteUser/switchUser). No passwords: this is purely a way to organize
// a shared device between people/bands, not an access-control system.
// ============================================================
(() => {
  const { esc, icon, showBanner, showConfirm, loadAll, setView,
    getAllUsers, getActiveUser, createUser, renameUser, deleteUser, switchUser } = window.__setlistApp;

  const userRowBtn = document.getElementById("sideMenuUserBtn");

  function updateUserRow() {
    const user = getActiveUser();
    userRowBtn.innerHTML = `${icon("user")}<span class="side-menu-user-name">${esc(user.name)}</span><span class="side-menu-user-switch">Wechseln</span>`;
  }

  // Small reusable modal for both "neuer Benutzer" (existingUser=null) and
  // "umbenennen" (existingUser set) — a plain text field, nothing fancier.
  function openUserNameModal(existingUser, onSave) {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal">
        <h2>${existingUser ? "Benutzer umbenennen" : "Neuer Benutzer"}</h2>
        <div class="form-grid">
          <div class="field full">
            <label>Name</label>
            <input type="text" id="f-userName" value="${esc(existingUser?.name || "")}" placeholder="z. B. Chris">
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn btn-ghost" id="userNameCancelBtn">Abbrechen</button>
          <button class="btn btn-primary" id="userNameSaveBtn">Speichern</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) backdrop.remove(); });
    backdrop.querySelector("#userNameCancelBtn").addEventListener("click", () => backdrop.remove());
    const input = backdrop.querySelector("#f-userName");
    input.focus();
    backdrop.querySelector("#userNameSaveBtn").addEventListener("click", () => {
      const name = input.value.trim();
      if (!name) { showBanner("Bitte einen Namen eingeben.", "error"); return; }
      backdrop.remove();
      onSave(name);
    });
  }

  // After switching the active database (new user created, switched to, or
  // the active one deleted), the whole app needs a fresh reload of state
  // from the now-active database. Landing back on the dashboard avoids a
  // confusing "Setlist nicht gefunden" if the previous view referenced
  // something that only existed in the other user's data.
  async function refreshAfterUserChange() {
    await loadAll();
    updateUserRow();
    setView("dashboard", { setlistId: null });
  }

  function openUserSwitcherModal() {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal song-picker-modal">
        <h2>${icon("user")} Benutzer</h2>
        <p class="settings-hint">Jeder Benutzer hat seine eigene, komplett getrennte Bibliothek, Setlisten und Ablage. Kein Passwortschutz — nur zur Organisation auf einem gemeinsam genutzten Gerät.</p>
        <div class="song-picker-list" id="userList"></div>
        <div class="modal-actions">
          <button class="btn btn-ghost" id="userSwitcherCloseBtn">Schließen</button>
          <button class="btn btn-primary" id="addUserBtn">${icon("plus")} Neuer Benutzer</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const listEl = backdrop.querySelector("#userList");

    function renderUserList() {
      const activeId = getActiveUser().id;
      const users = getAllUsers();
      listEl.innerHTML = "";
      users.forEach((u) => {
        const isActive = u.id === activeId;
        const row = document.createElement("div");
        row.className = "song-row";
        row.innerHTML = `
          <div class="song-main ${isActive ? "" : "clickable"}">
            <div class="song-title">${isActive ? icon("check") + " " : ""}${esc(u.name)}</div>
            <div class="song-sub">${isActive ? "aktiver Benutzer" : "Tippen zum Wechseln"}</div>
          </div>
        `;
        if (!isActive) {
          row.querySelector(".song-main").addEventListener("click", async () => {
            await switchUser(u.id);
            backdrop.remove();
            await refreshAfterUserChange();
          });
        }
        const actions = document.createElement("div");
        actions.className = "song-actions";
        const renameBtn = document.createElement("button");
        renameBtn.className = "btn btn-ghost btn-icon";
        renameBtn.innerHTML = icon("pencil");
        renameBtn.setAttribute("aria-label", "Umbenennen");
        renameBtn.addEventListener("click", () => {
          openUserNameModal(u, (name) => {
            renameUser(u.id, name);
            renderUserList();
            updateUserRow();
          });
        });
        const delBtn = document.createElement("button");
        delBtn.className = "btn btn-ghost btn-icon";
        delBtn.innerHTML = icon("trash");
        delBtn.setAttribute("aria-label", "Löschen");
        delBtn.addEventListener("click", async () => {
          if (users.length <= 1) {
            showBanner("Der letzte verbleibende Benutzer kann nicht gelöscht werden.", "error");
            return;
          }
          if (!(await showConfirm(`Benutzer "${u.name}" und alle seine Songs, Setlisten und Exporte unwiderruflich löschen?`))) return;
          const wasActive = isActive;
          await deleteUser(u.id);
          if (wasActive) {
            backdrop.remove();
            await refreshAfterUserChange();
          } else {
            renderUserList();
          }
        });
        actions.appendChild(renameBtn);
        actions.appendChild(delBtn);
        row.appendChild(actions);
        listEl.appendChild(row);
      });
    }
    renderUserList();

    function close() { backdrop.remove(); }
    backdrop.querySelector("#userSwitcherCloseBtn").addEventListener("click", close);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
    backdrop.querySelector("#addUserBtn").addEventListener("click", () => {
      openUserNameModal(null, (name) => {
        createUser(name);
        backdrop.remove();
        refreshAfterUserChange();
      });
    });
  }

  userRowBtn.addEventListener("click", () => {
    document.getElementById("closeSideMenuBtn").click();
    openUserSwitcherModal();
  });

  updateUserRow();
})();

// ============================================================
// Dashboard / Übersicht — landing view surfacing recent activity (last-
// used setlist, last-updated song text, last export) so the band can jump
// straight back into what they were last doing instead of starting from
// an empty-looking library list every time the app opens.
// ============================================================
window.__views = window.__views || {};
(() => {
  const { state, esc, icon, setView, openPdfViewer } = window.__setlistApp;

  function relativeTime(ts) {
    if (!ts) return "";
    const diffMs = Date.now() - ts;
    const min = Math.round(diffMs / 60000);
    if (min < 1) return "gerade eben";
    if (min < 60) return `vor ${min} Min.`;
    const h = Math.round(min / 60);
    if (h < 24) return `vor ${h} Std.`;
    const d = Math.round(h / 24);
    if (d === 1) return "gestern";
    if (d < 7) return `vor ${d} Tagen`;
    return new Date(ts).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" });
  }

  function dashboardSection(title, iconName) {
    const section = document.createElement("div");
    section.className = "card dashboard-section";
    section.innerHTML = `<h3 class="gema-section-title" style="margin-top:0">${icon(iconName)} ${esc(title)}</h3>`;
    return section;
  }

  function emptyHint(text) {
    const p = document.createElement("p");
    p.className = "settings-hint";
    p.textContent = text;
    return p;
  }

  function renderDashboard() {
    const wrap = document.createElement("div");
    const header = document.createElement("div");
    header.className = "view-header";
    header.innerHTML = `<h1>Übersicht</h1>`;
    wrap.appendChild(header);

    const songsWithPdf = state.songs.filter((s) => s.pdfBlob);
    const stats = document.createElement("div");
    stats.className = "dashboard-stats";
    stats.innerHTML = `
      <div class="dashboard-stat"><b>${state.songs.length}</b><span>Song(s)</span></div>
      <div class="dashboard-stat"><b>${songsWithPdf.length}</b><span>mit Songtext</span></div>
      <div class="dashboard-stat"><b>${state.setlists.length}</b><span>Setlist(n)</span></div>
      <div class="dashboard-stat"><b>${state.exports.length}</b><span>Export(e)</span></div>
    `;
    wrap.appendChild(stats);

    // Recently used setlists — falls back to createdAt for setlists never
    // touched yet (e.g. right after this feature shipped) so the section
    // isn't empty just because lastUsedAt hasn't been recorded yet.
    const setlistSection = dashboardSection("Zuletzt verwendete Setlisten", "list");
    if (state.setlists.length === 0) {
      setlistSection.appendChild(emptyHint("Noch keine Setlist angelegt."));
    } else {
      const recentSetlists = [...state.setlists]
        .sort((a, b) => (b.lastUsedAt || b.createdAt || 0) - (a.lastUsedAt || a.createdAt || 0))
        .slice(0, 4);
      const list = document.createElement("div");
      list.className = "song-list";
      recentSetlists.forEach((sl) => {
        const row = document.createElement("div");
        row.className = "song-row";
        const label = sl.lastUsedAt ? "zuletzt verwendet" : "erstellt";
        row.innerHTML = `
          <div class="song-main clickable">
            <div class="song-title">${esc(sl.name)}</div>
            <div class="song-sub">${sl.entries.length} Song(s) · ${label} ${esc(relativeTime(sl.lastUsedAt || sl.createdAt))}</div>
          </div>
        `;
        row.querySelector(".song-main").addEventListener("click", () => setView("setlistEditor", { setlistId: sl.id }));
        const actions = document.createElement("div");
        actions.className = "song-actions";
        const stageBtn = document.createElement("button");
        stageBtn.className = "btn btn-primary btn-icon";
        stageBtn.innerHTML = icon("play");
        stageBtn.title = "Bühnenmodus starten";
        stageBtn.setAttribute("aria-label", "Bühnenmodus starten");
        stageBtn.addEventListener("click", () => window.__stage.open(sl.id));
        actions.appendChild(stageBtn);
        row.appendChild(actions);
        list.appendChild(row);
      });
      setlistSection.appendChild(list);
    }
    wrap.appendChild(setlistSection);

    // Recently updated song texts — falls back to createdAt (the PDF was
    // most likely uploaded together with the song) for songs saved before
    // pdfUpdatedAt existed.
    const songSection = dashboardSection("Zuletzt aktualisierte Songtexte", "file");
    if (songsWithPdf.length === 0) {
      songSection.appendChild(emptyHint("Noch kein Songtext-PDF hochgeladen."));
    } else {
      const recentSongs = [...songsWithPdf]
        .sort((a, b) => (b.pdfUpdatedAt || b.createdAt || 0) - (a.pdfUpdatedAt || a.createdAt || 0))
        .slice(0, 4);
      const list = document.createElement("div");
      list.className = "song-list";
      recentSongs.forEach((s) => {
        const row = document.createElement("div");
        row.className = "song-row";
        const label = s.pdfUpdatedAt ? "aktualisiert" : "hochgeladen";
        row.innerHTML = `
          <div class="song-main clickable">
            <div class="song-title">${icon("file")} ${esc(s.title)}</div>
            <div class="song-sub">${esc(s.composer || "–")} · ${label} ${esc(relativeTime(s.pdfUpdatedAt || s.createdAt))}</div>
          </div>
        `;
        row.querySelector(".song-main").addEventListener("click", () => openPdfViewer(s.pdfBlob, s.title, s.id));
        list.appendChild(row);
      });
      songSection.appendChild(list);
    }
    wrap.appendChild(songSection);

    // Recent exports — state.exports is already sorted desc by createdAt in loadAll().
    const exportSection = dashboardSection("Zuletzt gespeicherte Exporte", "archive");
    if (state.exports.length === 0) {
      exportSection.appendChild(emptyHint("Noch keine Exporte in der Ablage."));
    } else {
      const list = document.createElement("div");
      list.className = "song-list";
      state.exports.slice(0, 4).forEach((exp) => {
        const row = document.createElement("div");
        row.className = "song-row";
        const typeIcon = exp.type === "pdf" ? icon("file") : icon("table");
        row.innerHTML = `
          <div class="song-main clickable">
            <div class="song-title">${typeIcon} ${esc(exp.label)}</div>
            <div class="song-sub">gespeichert ${esc(relativeTime(exp.createdAt))}</div>
          </div>
        `;
        row.querySelector(".song-main").addEventListener("click", () => setView("storage"));
        list.appendChild(row);
      });
      exportSection.appendChild(list);
    }
    wrap.appendChild(exportSection);

    return wrap;
  }

  window.__views.renderDashboard = renderDashboard;
})();

// ============================================================
// Library view — song list + add/edit modal (incl. PDF upload)
// ============================================================
window.__views = window.__views || {};

(() => {
  const { state, uid, esc, showBanner, idbPut, idbDelete, idbGetAll, loadAll, findSong, render, icon, showConfirm } = window.__setlistApp;

  // Kept outside renderLibrary() so the typed query survives a full
  // re-render of the view (e.g. after saving an edited song) instead of
  // silently clearing the search box out from under the user.
  let librarySearchQuery = "";

  function songMatchesQuery(song, q) {
    return song.title.toLowerCase().includes(q)
      || (song.composer || "").toLowerCase().includes(q)
      || (song.performer || "").toLowerCase().includes(q);
  }

  function renderLibrary() {
    const wrap = document.createElement("div");

    const header = document.createElement("div");
    header.className = "view-header";
    header.innerHTML = `<h1>Song-Bibliothek</h1>`;
    const addBtn = document.createElement("button");
    addBtn.className = "btn btn-primary";
    addBtn.textContent = "+ Song hinzufügen";
    addBtn.addEventListener("click", () => openSongModal(null));
    header.appendChild(addBtn);
    wrap.appendChild(header);

    wrap.appendChild(bulkUploadCard());

    if (state.songs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state card";
      empty.innerHTML = `<div class="emoji">${icon("music")}</div><p>Noch keine Songs. Lege deinen ersten Song mit Songtext-PDF und Metadaten an, oder nutze den Massenupload oben.</p>`;
      wrap.appendChild(empty);
      return wrap;
    }

    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "library-search-input";
    searchInput.placeholder = "Song suchen (Titel, Komponist, Interpret)…";
    searchInput.value = librarySearchQuery;
    wrap.appendChild(searchInput);

    // Its own container, separate from the rest of `wrap`, so typing only
    // touches the list — not the search input itself — and the cursor/focus
    // stays put instead of the whole view (and the input with it) being
    // torn down and rebuilt on every keystroke.
    const listContainer = document.createElement("div");
    wrap.appendChild(listContainer);

    function renderFilteredList() {
      listContainer.innerHTML = "";
      const q = librarySearchQuery.trim().toLowerCase();
      const filtered = q ? state.songs.filter((s) => songMatchesQuery(s, q)) : state.songs;
      if (filtered.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state card";
        empty.innerHTML = `<div class="emoji">${icon("music")}</div><p>Keine Songs gefunden für "${esc(librarySearchQuery.trim())}".</p>`;
        listContainer.appendChild(empty);
        return;
      }
      const list = document.createElement("div");
      list.className = "song-list";
      filtered.forEach((song) => list.appendChild(songRow(song)));
      listContainer.appendChild(list);
    }

    searchInput.addEventListener("input", () => {
      librarySearchQuery = searchInput.value;
      renderFilteredList();
    });

    renderFilteredList();
    return wrap;
  }

  // Column headers used by both the downloadable template and the importer.
  // Keep these in sync with FIELD_MAP below.
  const BULK_HEADERS = ["Titel", "Komponist", "Interpret", "BPM", "Tonart", "Dauer", "Notizen", "Textautor", "Verleger", "Bearbeiter", "GEMA-Werk-Nr."];
  const BULK_EXAMPLE_ROW = ["Yesterday", "Lennon/McCartney", "The Beatles", "96", "F-Dur", "2:05", "Intro a cappella", "Paul McCartney", "", "", ""];
  const BULK_FIELD_MAP = {
    titel: "title", komponist: "composer", interpret: "performer", bpm: "bpm",
    tonart: "key", dauer: "duration", notizen: "notes", textautor: "textAuthor",
    verleger: "publisher", bearbeiter: "arranger", "gemawerknr": "workNumber",
  };
  function normalizeHeader(s) {
    return String(s || "").toLowerCase().trim().replace(/[^a-z0-9]/g, "");
  }

  function bulkUploadCard() {
    const card = document.createElement("div");
    card.className = "card";
    card.style.marginBottom = "14px";
    card.innerHTML = `
      <button type="button" class="gema-toggle-btn" id="bulkToggleBtn">${icon("chevronDown", "gema-chevron collapsed")} Massenupload (Excel-Vorlage)</button>
      <div id="bulkBody" hidden>
        <p class="settings-hint">
          Vorlage herunterladen, lokal mit Songs befüllen (Titel ist Pflicht, alle anderen Spalten optional),
          dann hier wieder hochladen. Songtext-PDFs werden anschließend wie gewohnt einzeln pro Song ergänzt.
        </p>
        <div class="bulk-actions">
          <a class="btn" id="templateDownloadLink" download="songbase-vorlage.xlsx">${icon("download")} Vorlage herunterladen</a>
          <label class="file-drop" id="bulkFileDrop">
            <span id="bulkFileDropText">Ausgefüllte Excel-Datei auswählen</span>
            <input type="file" id="bulkFileInput" accept=".xlsx,.xls">
          </label>
        </div>
      </div>
    `;

    const toggleBtn = card.querySelector("#bulkToggleBtn");
    const body = card.querySelector("#bulkBody");
    toggleBtn.addEventListener("click", () => {
      const open = body.hidden;
      body.hidden = !open;
      toggleBtn.querySelector(".gema-chevron").classList.toggle("collapsed", !open);
    });

    const templateLink = card.querySelector("#templateDownloadLink");
    if (window.XLSX) {
      const ws = XLSX.utils.aoa_to_sheet([BULK_HEADERS, BULK_EXAMPLE_ROW]);
      ws["!cols"] = BULK_HEADERS.map(() => ({ wch: 18 }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Songs");
      const wbout = XLSX.write(wb, { bookType: "xlsx", type: "array" });
      const blob = new Blob([wbout], { type: "application/octet-stream" });
      templateLink.href = URL.createObjectURL(blob);
    } else {
      templateLink.addEventListener("click", (e) => {
        e.preventDefault();
        showBanner("Excel-Bibliothek konnte nicht geladen werden (Internetverbindung nötig beim ersten Mal).", "error");
      });
    }

    const fileInput = card.querySelector("#bulkFileInput");
    const fileDropText = card.querySelector("#bulkFileDropText");
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      if (!window.XLSX) {
        showBanner("Excel-Bibliothek konnte nicht geladen werden (Internetverbindung nötig beim ersten Mal).", "error");
        fileInput.value = "";
        return;
      }
      fileDropText.textContent = "Wird importiert …";
      try {
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: "array" });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        // raw: false reads each cell's formatted display text instead of its
        // internal value — needed because Excel auto-converts values like
        // "2:05" typed into the Dauer column into a time serial number
        // (a day-fraction, e.g. 0.0868...) under the hood. Without this,
        // that raw fraction lands in the song's duration field verbatim.
        const rows = XLSX.utils.sheet_to_json(sheet, { defval: "", raw: false });
        let created = 0, skipped = 0;
        for (const row of rows) {
          const record = {
            id: uid(), createdAt: Date.now(),
            title: "", composer: "", performer: "", bpm: "", key: "", duration: "", notes: "",
            textAuthor: "", publisher: "", arranger: "", workNumber: "", pdfBlob: null, pdfName: null,
          };
          Object.keys(row).forEach((k) => {
            const field = BULK_FIELD_MAP[normalizeHeader(k)];
            if (field) record[field] = String(row[k] ?? "").trim();
          });
          if (!record.title) { skipped++; continue; }
          await idbPut("songs", record);
          created++;
        }
        await loadAll();
        render();
        showBanner(`${created} Song(s) importiert.${skipped ? ` ${skipped} Zeile(n) ohne Titel übersprungen.` : ""}`, "ok");
      } catch (err) {
        showBanner("Import fehlgeschlagen: " + err.message, "error");
        fileDropText.textContent = "Ausgefüllte Excel-Datei auswählen";
      }
      fileInput.value = ""; // allow re-uploading the same filename later
    });

    return card;
  }

  function songRow(song) {
    const row = document.createElement("div");
    row.className = "song-row";
    row.innerHTML = `
      <div class="song-main ${song.pdfBlob ? "clickable" : ""}">
        <div class="song-title">${esc(song.title)}${song.pdfBlob ? ' <span class="pdf-dot" aria-hidden="true">' + icon("file") + '</span>' : ""}</div>
        <div class="song-sub">${esc(song.composer || "–")} · ${esc(song.performer || "–")}</div>
      </div>
      <div class="song-meta">
        <span>BPM <b>${esc(song.bpm || "–")}</b></span>
        <span>Tonart <b>${esc(song.key || "–")}</b></span>
        <span>Dauer <b>${esc(song.duration || "–")}</b></span>
      </div>
    `;
    if (song.pdfBlob) {
      row.querySelector(".song-main").addEventListener("click", () => {
        window.__setlistApp.openPdfViewer(song.pdfBlob, song.title, song.id);
      });
    }
    const actions = document.createElement("div");
    actions.className = "song-actions";
    // Songs with a self-written text (or no PDF at all) get a direct
    // "edit text" button; uploaded PDFs are edited by replacing the file.
    if (song.lyricsDoc || !song.pdfBlob) {
      const textBtn = document.createElement("button");
      textBtn.className = "btn btn-ghost btn-icon";
      textBtn.innerHTML = icon("type");
      textBtn.setAttribute("aria-label", "Songtext bearbeiten");
      textBtn.title = "Songtext bearbeiten";
      textBtn.addEventListener("click", () => window.__setlistApp.editSongLyrics(song));
      actions.appendChild(textBtn);
    }
    const editBtn = document.createElement("button");
    editBtn.className = "btn btn-ghost btn-icon";
    editBtn.innerHTML = icon("pencil");
    editBtn.setAttribute("aria-label", "Bearbeiten");
    editBtn.addEventListener("click", () => openSongModal(song.id));
    const delBtn = document.createElement("button");
    delBtn.className = "btn btn-ghost btn-icon";
    delBtn.innerHTML = icon("trash");
    delBtn.setAttribute("aria-label", "Löschen");
    delBtn.addEventListener("click", () => confirmDeleteSong(song.id));
    actions.appendChild(editBtn);
    actions.appendChild(delBtn);
    row.appendChild(actions);
    return row;
  }

  async function confirmDeleteSong(id) {
    const song = findSong(id);
    if (!song) return;
    const usedIn = state.setlists.filter((sl) => sl.entries.some((e) => e.songId === id));
    if (usedIn.length > 0) {
      showBanner(`"${song.title}" ist noch in ${usedIn.length} Setlist(n) enthalten. Bitte zuerst dort entfernen.`, "error");
      return;
    }
    if (!(await showConfirm(`"${song.title}" wirklich löschen?`))) return;
    idbDelete("songs", id).then(() => {
      // Best-effort cleanup of that song's pen notes (page ids are prefixed
      // "<songId>:"); failures here are non-critical and don't block deletion.
      return idbGetAll("annotations").then((all) =>
        Promise.all(all.filter((a) => a.songId === id).map((a) => idbDelete("annotations", a.id)))
      ).catch(() => {});
    }).then(loadAll).then(render);
  }

  function openSongModal(songId) {
    const existing = songId ? findSong(songId) : null;
    let pdfBlob = existing ? existing.pdfBlob : null;
    let pdfName = existing ? existing.pdfName : null;
    let lyricsDoc = existing ? (existing.lyricsDoc || null) : null;
    const fileDropLabel = () => lyricsDoc
      ? icon("type") + " Selbst geschriebener Songtext (Tippen, um stattdessen eine PDF hochzuladen)"
      : pdfName ? icon("file") + " " + esc(pdfName) + " (Tippen zum Ersetzen)" : "PDF auswählen oder hierher ziehen";
    const lyricsBtnLabel = () => icon("type") + (lyricsDoc ? " Songtext bearbeiten" : " Songtext selbst schreiben");

    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) backdrop.remove(); });

    const modal = document.createElement("div");
    modal.className = "modal";
    modal.innerHTML = `
      <h2>${existing ? "Song bearbeiten" : "Neuer Song"}</h2>
      <div class="form-grid">
        <div class="field full">
          <label>Titel *</label>
          <input type="text" id="f-title" value="${esc(existing?.title || "")}">
        </div>
        <div class="field">
          <label>Komponist</label>
          <input type="text" id="f-composer" value="${esc(existing?.composer || "")}">
        </div>
        <div class="field">
          <label>Interpret</label>
          <input type="text" id="f-performer" value="${esc(existing?.performer || "")}">
        </div>
        <div class="field">
          <label>BPM</label>
          <input type="number" id="f-bpm" min="1" max="400" value="${esc(existing?.bpm || "")}">
        </div>
        <div class="field">
          <label>Tonart</label>
          <input type="text" id="f-key" placeholder="z. B. A-Dur" value="${esc(existing?.key || "")}">
        </div>
        <div class="field">
          <label>Dauer</label>
          <input type="text" id="f-duration" placeholder="mm:ss" value="${esc(existing?.duration || "")}">
        </div>
        <div class="field full">
          <label>Notizen</label>
          <textarea id="f-notes" rows="2">${esc(existing?.notes || "")}</textarea>
        </div>
        <div class="field full">
          <label>Songtext-PDF</label>
          <label class="file-drop" id="fileDrop">
            <span id="fileDropText">${fileDropLabel()}</span>
            <input type="file" id="f-pdf" accept="application/pdf">
          </label>
          <div class="lyrics-entry-row">
            <button type="button" class="btn" id="writeLyricsBtn">${lyricsBtnLabel()}</button>
            <span class="settings-hint" id="lyricsHint">${pdfBlob || lyricsDoc ? "" : "Ohne PDF wird beim Speichern automatisch ein leeres Songtext-Blatt angelegt, das du jederzeit befüllen kannst."}</span>
          </div>
        </div>
        <div class="field full">
          <button type="button" class="gema-toggle-btn" id="gemaToggleBtn">${icon("chevronDown", "gema-chevron")} GEMA-Angaben (optional, für Musikfolge-Meldung)</button>
          <div class="gema-fields-group" id="gemaFieldsGroup" hidden>
            <div class="form-grid">
              <div class="field">
                <label>Textautor</label>
                <input type="text" id="f-textAuthor" value="${esc(existing?.textAuthor || "")}">
              </div>
              <div class="field">
                <label>Verleger</label>
                <input type="text" id="f-publisher" value="${esc(existing?.publisher || "")}">
              </div>
              <div class="field">
                <label>Bearbeiter</label>
                <input type="text" id="f-arranger" value="${esc(existing?.arranger || "")}">
              </div>
              <div class="field">
                <label>GEMA-Werk-Nr.</label>
                <input type="text" id="f-workNumber" value="${esc(existing?.workNumber || "")}">
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="cancelBtn">Abbrechen</button>
        <button class="btn btn-primary" id="saveBtn">Speichern</button>
      </div>
    `;
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    // File input: real <label> wraps the <input>, so tapping the label opens
    // the native picker via normal browser label/for-control behavior —
    // no input.click() is ever called from JS (that pattern is blocked in
    // some sandboxed webviews).
    const fileDrop = modal.querySelector("#fileDrop");
    const fileInput = modal.querySelector("#f-pdf");
    const fileDropText = modal.querySelector("#fileDropText");
    let pdfChanged = false;
    fileInput.addEventListener("change", () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      if (file.type !== "application/pdf") {
        showBanner("Bitte eine PDF-Datei auswählen.", "error");
        return;
      }
      pdfBlob = file;
      pdfName = file.name;
      pdfChanged = true;
      lyricsDoc = null; // an uploaded PDF replaces a self-written text
      fileDropText.innerHTML = fileDropLabel();
      fileDrop.classList.add("has-file");
      writeLyricsBtn.innerHTML = lyricsBtnLabel();
      lyricsHint.textContent = "";
    });

    const writeLyricsBtn = modal.querySelector("#writeLyricsBtn");
    const lyricsHint = modal.querySelector("#lyricsHint");
    writeLyricsBtn.addEventListener("click", () => {
      window.__setlistApp.openLyricsEditor({
        title: modal.querySelector("#f-title").value.trim() || existing?.title || "Neuer Song",
        lyricsDoc,
        replacesUploadedPdf: !!pdfBlob && !lyricsDoc,
        onSave: (doc) => {
          lyricsDoc = doc;
          pdfChanged = true;
          fileDropText.innerHTML = fileDropLabel();
          fileDrop.classList.add("has-file");
          writeLyricsBtn.innerHTML = lyricsBtnLabel();
          lyricsHint.textContent = "Wird beim Speichern des Songs als PDF übernommen.";
          return true;
        },
      });
    });

    modal.querySelector("#cancelBtn").addEventListener("click", () => backdrop.remove());

    const gemaToggleBtn = modal.querySelector("#gemaToggleBtn");
    const gemaFieldsGroup = modal.querySelector("#gemaFieldsGroup");
    gemaToggleBtn.addEventListener("click", () => {
      const open = gemaFieldsGroup.hidden;
      gemaFieldsGroup.hidden = !open;
      gemaToggleBtn.innerHTML = icon("chevronDown", "gema-chevron" + (open ? "" : " collapsed")) + " GEMA-Angaben (optional, für Musikfolge-Meldung)";
    });
    if (existing?.textAuthor || existing?.publisher || existing?.arranger || existing?.workNumber) {
      gemaFieldsGroup.hidden = false;
      gemaToggleBtn.innerHTML = icon("chevronDown", "gema-chevron") + " GEMA-Angaben (optional, für Musikfolge-Meldung)";
    }

    modal.querySelector("#saveBtn").addEventListener("click", () => {
      const title = modal.querySelector("#f-title").value.trim();
      if (!title) {
        showBanner("Bitte einen Titel eingeben.", "error");
        return;
      }
      const record = {
        // Keep fields this form doesn't show (e.g. readiness) — they were
        // previously lost whenever a song was edited here.
        ...(existing || {}),
        id: existing ? existing.id : uid(),
        title,
        composer: modal.querySelector("#f-composer").value.trim(),
        performer: modal.querySelector("#f-performer").value.trim(),
        bpm: modal.querySelector("#f-bpm").value.trim(),
        key: modal.querySelector("#f-key").value.trim(),
        duration: modal.querySelector("#f-duration").value.trim(),
        notes: modal.querySelector("#f-notes").value.trim(),
        textAuthor: modal.querySelector("#f-textAuthor").value.trim(),
        publisher: modal.querySelector("#f-publisher").value.trim(),
        arranger: modal.querySelector("#f-arranger").value.trim(),
        workNumber: modal.querySelector("#f-workNumber").value.trim(),
        pdfBlob: pdfBlob || null,
        pdfName: pdfName || null,
        lyricsDoc: lyricsDoc || null,
        pdfUpdatedAt: pdfChanged ? Date.now() : (existing?.pdfUpdatedAt || null),
        createdAt: existing ? existing.createdAt : Date.now(),
      };
      // No PDF at all → start an empty, editable song sheet.
      if (!record.pdfBlob && !record.lyricsDoc) {
        record.lyricsDoc = { html: "", fontSize: 13, updatedAt: Date.now() };
      }
      // Self-written text: (re)build the PDF so it always matches the
      // current text AND title/metadata in its header.
      if (record.lyricsDoc) {
        const keepTs = record.pdfUpdatedAt;
        if (!window.__setlistApp.regenerateLyricsPdf(record)) {
          showBanner("Song gespeichert, aber die PDF konnte nicht erzeugt werden (PDF-Bibliothek lädt beim ersten Mal nur mit Internet).", "error");
        } else if (!pdfChanged && existing && existing.pdfBlob) {
          record.pdfUpdatedAt = keepTs; // metadata-only edit: not a "new song text"
        }
      }
      idbPut("songs", record).then(loadAll).then(() => {
        render();
        backdrop.remove();
        showBanner(`"${title}" gespeichert.`, "ok");
      }).catch((err) => {
        showBanner("Speichern fehlgeschlagen: " + err.message, "error");
      });
    });
  }

  window.__views.renderLibrary = renderLibrary;
})();

// ============================================================
// Songtext-Editor — for songs WITHOUT an uploaded PDF. A simple rich-text
// editor (contenteditable) with basic formatting; on save the text is
// rendered into a real PDF via jsPDF, which then becomes the song's
// pdfBlob — so stage mode, PDF viewer, pen notes etc. work unchanged.
//
// Stored on the song as `lyricsDoc: { html, fontSize, updatedAt }`. The
// HTML is the source of truth; the PDF is regenerated from it whenever the
// text or the song's title/metadata change. A song with an UPLOADED PDF
// has no lyricsDoc (uploading a PDF later drops it).
// ============================================================
(() => {
  const { esc, showBanner, icon, showConfirm } = window.__setlistApp;

  const PT = 0.3528;
  const A4_W = 210, A4_H = 297;
  const MX = 20, TOP = 18, BOTTOM = A4_H - 16;
  const AMBER = [230, 168, 74];
  const AMBER_DARK = [176, 121, 38];
  const DEFAULT_FONT_SIZE = 13;

  // jsPDF's standard fonts only cover WinAnsi; strip the rest.
  const WINANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
  function pdfSafe(str, keepSpaces) {
    const out = Array.from(String(str || "")).map((ch) => {
      const c = ch.codePointAt(0);
      if (ch === " ") return " ";
      if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || WINANSI_EXTRA.includes(ch)) return ch;
      if (ch === "\t") return "    ";
      return "";
    }).join("");
    return keepSpaces ? out : out.replace(/[ ]+/g, " ");
  }

  // ---------------------------------------------------------
  // HTML → blocks of styled runs.
  // Block types: "p" (normal), "h" (Überschrift), "chord" (Akkordzeile,
  // monospace, spaces preserved). Each block: { type, align, lines: [[run]] }
  // where a run is { text, b, i, u }. <br> starts a new line in the block.
  // ---------------------------------------------------------
  const BLOCK_TAGS = new Set(["DIV", "P", "H1", "H2", "H3", "H4", "PRE", "LI", "BLOCKQUOTE", "UL", "OL"]);

  function parseEditorHtml(root) {
    const blocks = [];
    let cur = null;
    const startBlock = (type, align) => {
      cur = { type, align, lines: [[]] };
      blocks.push(cur);
    };
    const ensure = (type, align) => { if (!cur) startBlock(type || "p", align || "left"); };

    function blockInfo(el, inherited) {
      const tag = el.tagName;
      let type = inherited.type;
      if (/^H[1-4]$/.test(tag)) type = "h";
      else if (tag === "PRE") type = "chord";
      let align = inherited.align;
      const ta = (el.style && el.style.textAlign) || el.getAttribute("align") || "";
      if (/center/i.test(ta)) align = "center";
      else if (/right/i.test(ta)) align = "right";
      else if (/left|start|justify/i.test(ta)) align = "left";
      return { type, align };
    }

    function walk(node, fmt, ctx) {
      if (node.nodeType === 3) {
        let text = node.nodeValue;
        if (ctx.type !== "chord") text = text.replace(/[\r\n]+/g, " ");
        if (!text) return;
        ensure(ctx.type, ctx.align);
        if (ctx.type === "chord" && text.includes("\n")) {
          text.split("\n").forEach((part, i) => {
            if (i > 0) cur.lines.push([]);
            if (part) cur.lines[cur.lines.length - 1].push({ text: part, ...fmt });
          });
        } else {
          cur.lines[cur.lines.length - 1].push({ text, ...fmt });
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === "BR") { ensure(ctx.type, ctx.align); cur.lines.push([]); return; }
      const f = { ...fmt };
      if (tag === "B" || tag === "STRONG") f.b = true;
      if (tag === "I" || tag === "EM") f.i = true;
      if (tag === "U") f.u = true;
      const st = node.style;
      if (st) {
        if (st.fontWeight === "bold" || parseInt(st.fontWeight, 10) >= 600) f.b = true;
        if (st.fontStyle === "italic") f.i = true;
        if ((st.textDecoration || st.textDecorationLine || "").includes("underline")) f.u = true;
      }
      if (BLOCK_TAGS.has(tag)) {
        const info = blockInfo(node, ctx);
        cur = null;
        startBlock(info.type, info.align);
        node.childNodes.forEach((ch) => walk(ch, f, info));
        // An empty block (e.g. <div><br></div>) is an empty line — keep it,
        // but drop the trailing empty line created by a final <br>.
        if (cur && cur.lines.length > 1 && cur.lines[cur.lines.length - 1].length === 0) cur.lines.pop();
        cur = null;
        return;
      }
      node.childNodes.forEach((ch) => walk(ch, f, ctx));
    }

    root.childNodes.forEach((ch) => walk(ch, {}, { type: "p", align: "left" }));
    // Trailing empty blocks are noise.
    while (blocks.length && blocks[blocks.length - 1].lines.every((l) => l.every((r) => !r.text.trim()))) blocks.pop();
    return blocks;
  }

  function fontFor(run, blockType) {
    if (blockType === "chord") return ["courier", "bold"];
    const style = run.b && run.i ? "bolditalic" : run.b ? "bold" : run.i ? "italic" : "normal";
    return ["helvetica", blockType === "h" ? (run.i ? "bolditalic" : "bold") : style];
  }

  // Word-wraps one logical line of runs into visual lines that fit maxW.
  function wrapRuns(doc, runs, size, blockType, maxW) {
    // Split into tokens (word or whitespace) carrying their run's style.
    const tokens = [];
    runs.forEach((r) => {
      const t = pdfSafe(r.text, blockType === "chord");
      const parts = blockType === "chord" ? t.split(/(\s+)/) : t.split(/(\s+)/);
      parts.forEach((p) => { if (p) tokens.push({ ...r, text: p, space: /^\s+$/.test(p) }); });
    });
    const measure = (tok) => {
      const [fam, sty] = fontFor(tok, blockType);
      doc.setFont(fam, sty);
      doc.setFontSize(size);
      return doc.getTextWidth(tok.text);
    };
    const lines = [];
    let line = [], w = 0;
    tokens.forEach((tok) => {
      let tw = measure(tok);
      if (tok.space && line.length === 0 && blockType !== "chord") return; // no leading space after wrap
      if (w + tw > maxW && line.length > 0 && !tok.space) {
        // drop trailing whitespace of the finished line
        while (line.length && line[line.length - 1].space) { w -= line[line.length - 1].w; line.pop(); }
        lines.push(line);
        line = []; w = 0;
      }
      // A single word longer than the line: hard-split by characters.
      if (tw > maxW && !tok.space) {
        let chunk = "";
        for (const ch of tok.text) {
          const test = { ...tok, text: chunk + ch };
          if (measure(test) > maxW && chunk) {
            const c = { ...tok, text: chunk }; c.w = measure(c);
            lines.push([c]); chunk = ch;
          } else chunk += ch;
        }
        tok = { ...tok, text: chunk };
        tw = measure(tok);
      }
      tok.w = tw;
      line.push(tok);
      w += tw;
    });
    lines.push(line);
    return lines;
  }

  function songMetaLine(song) {
    return [
      song.performer, song.composer,
      song.key ? "Tonart " + song.key : "",
      song.bpm ? song.bpm + " BPM" : "",
      song.duration || "",
    ].filter(Boolean).map((x) => pdfSafe(x)).join("   ·   ");
  }

  // Lays out title header + text onto `doc`.
  //   paged = false → one continuous page (no page breaks) — this is what the
  //                   app itself stores and shows (Bühnenmodus, Viewer, Notizen).
  //   paged = true  → DIN-A4 pages with "(Fortsetzung)" headers and page
  //                   numbers — only used for exports.
  // With draw = false nothing is drawn (measure pass). Returns
  // { height, pages } where height is the continuous content height in mm and
  // pages[i] = { contStart, offset } maps page i+1 of the paged layout onto
  // the continuous one: contY = pagedY + offset for every y on that page.
  function layoutLyrics(doc, song, html, fontSize, paged, draw) {
    const W = A4_W - 2 * MX;
    const base = fontSize || DEFAULT_FONT_SIZE;
    const text = (str, x, yy, opt) => { if (draw) doc.text(str, x, yy, opt); };
    const line = (x1, y1, x2, y2) => { if (draw) doc.line(x1, y1, x2, y2); };

    // Header
    let y = TOP;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(20);
    doc.setTextColor(15);
    const tl = doc.splitTextToSize(pdfSafe(song.title) || "Songtext", W).slice(0, 2);
    tl.forEach((ln, i) => text(ln, MX, y + 20 * PT * 0.85 + i * 20 * PT * 1.15));
    y += tl.length * 20 * PT * 1.15;
    const meta = songMetaLine(song);
    if (meta) {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9.5);
      doc.setTextColor(100);
      text(doc.splitTextToSize(meta, W)[0], MX, y + 3.5);
      y += 6;
    }
    doc.setDrawColor(...AMBER);
    doc.setLineWidth(0.7);
    line(MX, y + 1.5, A4_W - MX, y + 1.5);
    y += 9;

    // Body
    const container = document.createElement("div");
    container.innerHTML = html || "";
    const blocks = parseEditorHtml(container);
    let offset = 0; // continuous y − paged y on the current page
    const pages = [{ contStart: 0, offset: 0 }];
    const newPage = () => {
      const contY = y + offset;
      if (draw) doc.addPage();
      y = TOP;
      doc.setFont("helvetica", "normal");
      doc.setFontSize(8.5);
      doc.setTextColor(140);
      text(pdfSafe(song.title) + "  (Fortsetzung)", MX, y);
      y += 7;
      offset = contY - y;
      pages.push({ contStart: contY, offset });
    };

    blocks.forEach((block, bi) => {
      const size = block.type === "h" ? base * 1.25 : block.type === "chord" ? base * 0.95 : base;
      const lh = size * PT * (block.type === "chord" ? 1.25 : 1.4);
      if (block.type === "h" && bi > 0) y += size * PT * 0.5;
      block.lines.forEach((runs) => {
        const visual = runs.length === 0 ? [[]] : wrapRuns(doc, runs, size, block.type, W);
        visual.forEach((vline) => {
          if (paged && y + lh > BOTTOM) newPage();
          const baseline = y + size * PT * 0.95;
          const lineW = vline.reduce((a, t) => a + (t.w || 0), 0);
          let x = MX;
          if (block.align === "center") x = MX + (W - lineW) / 2;
          else if (block.align === "right") x = MX + W - lineW;
          vline.forEach((tok) => {
            if (draw) {
              const [fam, sty] = fontFor(tok, block.type);
              doc.setFont(fam, sty);
              doc.setFontSize(size);
              if (block.type === "chord") doc.setTextColor(...AMBER_DARK);
              else doc.setTextColor(block.type === "h" ? 10 : 25);
              doc.text(tok.text, x, baseline);
              // Spaces inside an underlined phrase are underlined too (no gaps);
              // a space at the very start of a visual line is not.
              if (tok.u && !(tok.space && x === MX)) {
                doc.setDrawColor(block.type === "chord" ? AMBER_DARK[0] : 40, block.type === "chord" ? AMBER_DARK[1] : 40, block.type === "chord" ? AMBER_DARK[2] : 40);
                doc.setLineWidth(size * 0.012);
                doc.line(x, baseline + size * PT * 0.14, x + tok.w, baseline + size * PT * 0.14);
              }
            }
            x += tok.w;
          });
          y += lh;
        });
      });
      y += block.type === "h" ? size * PT * 0.35 : block.type === "chord" ? 0 : size * PT * 0.25;
    });
    return { height: y + offset, pages };
  }

  // Continuous page height for a laid-out text: content + bottom margin,
  // at least a landscape-ish strip so a near-empty sheet still looks sane.
  const contPageHeight = (contentH) => Math.max(120, Math.ceil(contentH + 16));

  // Renders the song text into a PDF. Returns a Blob, or null if jsPDF isn't
  // available (offline before first successful load).
  //   opts.paged: true → DIN-A4 pages (export); default → one continuous page.
  //   opts.withLayout: true → returns { blob, layout } instead of the Blob.
  function buildLyricsPdf(song, html, fontSize, opts = {}) {
    if (!window.jspdf) return null;
    const { jsPDF } = window.jspdf;
    const paged = !!opts.paged;
    let doc;
    if (paged) {
      doc = new jsPDF({ unit: "mm", format: "a4" });
    } else {
      // Measure first, then create a single page exactly as tall as needed.
      const probe = new jsPDF({ unit: "mm", format: "a4" });
      const { height } = layoutLyrics(probe, song, html, fontSize, false, false);
      doc = new jsPDF({ unit: "mm", format: [A4_W, contPageHeight(height)], orientation: "portrait" });
    }
    doc.setProperties({ title: pdfSafe(song.title || "Songtext"), creator: "SongBase" });
    const layout = layoutLyrics(doc, song, html, fontSize, paged, true);
    layout.contPageHeight = contPageHeight(layout.height);

    // Page numbers when the export spans several pages.
    const total = doc.getNumberOfPages();
    if (paged && total > 1) {
      for (let i = 1; i <= total; i++) {
        doc.setPage(i);
        doc.setFont("helvetica", "normal");
        doc.setFontSize(8);
        doc.setTextColor(150);
        doc.text(`Seite ${i} / ${total}`, A4_W - MX, A4_H - 9, { align: "right" });
      }
    }
    const blob = doc.output("blob");
    return opts.withLayout ? { blob, layout } : blob;
  }

  // Moves pen strokes between the two layouts. Strokes are stored normalized
  // (0–1) per page; page width is A4 in both layouts, so only y changes.
  //   continuous → paged: returns an array (index = page − 1) of stroke lists.
  //   Each stroke goes to the page its first point lies on.
  function strokesToPaged(strokes, layout) {
    const H = layout.contPageHeight;
    const out = layout.pages.map(() => []);
    (strokes || []).forEach((s) => {
      if (!s.points || !s.points.length) return;
      const y0 = s.points[0].y * H;
      let pi = 0;
      for (let i = 0; i < layout.pages.length; i++) if (layout.pages[i].contStart <= y0) pi = i;
      const off = layout.pages[pi].offset;
      out[pi].push({ ...s, points: s.points.map((p) => ({ x: p.x, y: (p.y * H - off) / A4_H })) });
    });
    return out;
  }
  //   paged (old A4 PDFs) → continuous: pagedStrokes[i] are the strokes of
  //   page i+1; `layout` is the PAGED layout (its height is the continuous one).
  function strokesToContinuous(pagedStrokes, layout) {
    const H = layout.contPageHeight;
    const out = [];
    pagedStrokes.forEach((list, i) => {
      const pg = layout.pages[Math.min(i, layout.pages.length - 1)];
      (list || []).forEach((s) => {
        out.push({ ...s, points: (s.points || []).map((p) => ({ x: p.x, y: (p.y * A4_H + pg.offset) / H })) });
      });
    });
    return out;
  }

  function lyricsPdfName(song) {
    const slug = String(song.title || "songtext").toLowerCase()
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    return `songtext-${slug || "song"}.pdf`;
  }

  // (Re)generates the PDF for a song that has a lyricsDoc. Mutates `song`
  // (pdfBlob/pdfName/pdfUpdatedAt). Returns false if jsPDF is missing.
  function regenerateLyricsPdf(song) {
    if (!song.lyricsDoc) return true;
    const blob = buildLyricsPdf(song, song.lyricsDoc.html, song.lyricsDoc.fontSize);
    if (!blob) return false;
    song.pdfBlob = blob;
    song.pdfName = lyricsPdfName(song);
    song.pdfUpdatedAt = Date.now();
    song.pdfLayout = "continuous";
    return true;
  }

  // One-time upgrade: self-written texts used to be stored as multi-page A4
  // PDFs. Regenerate them as one continuous page and move existing pen notes
  // from pages 2…n onto the continuous page at the matching text position.
  // Mutates the passed song objects; skipped (retried next start) while
  // jsPDF isn't loaded.
  async function migrateLyricsLayout(songs) {
    if (!window.jspdf) return;
    const { idbGet, idbPut, idbDelete } = window.__setlistApp;
    for (const song of songs || []) {
      if (!song.lyricsDoc || song.pdfLayout === "continuous") continue;
      try {
        const old = buildLyricsPdf(song, song.lyricsDoc.html, song.lyricsDoc.fontSize, { paged: true, withLayout: true });
        const cont = buildLyricsPdf(song, song.lyricsDoc.html, song.lyricsDoc.fontSize, { withLayout: true });
        if (!old || !cont) return;
        const pagedStrokes = [];
        const oldIds = [];
        for (let p = 1; p <= old.layout.pages.length; p++) {
          const rec = await idbGet("annotations", `${song.id}:${p}`).catch(() => null);
          pagedStrokes.push((rec && rec.strokes) || []);
          if (rec) oldIds.push(rec.id);
        }
        const strokes = strokesToContinuous(pagedStrokes, old.layout);
        song.pdfBlob = cont.blob;
        song.pdfName = lyricsPdfName(song);
        song.pdfLayout = "continuous";
        await idbPut("songs", song);
        if (oldIds.length) {
          for (const id of oldIds) if (id !== `${song.id}:1`) await idbDelete("annotations", id).catch(() => {});
          await idbPut("annotations", { id: `${song.id}:1`, songId: song.id, page: 1, strokes });
        }
      } catch (err) {
        console.warn("Songtext-Umstellung fehlgeschlagen:", song.title, err);
      }
    }
  }

  // Keeps only the formatting the editor supports; everything else (pasted
  // fonts, colors, classes, scripts) is dropped. Used on load AND paste.
  function sanitizeHtml(html) {
    const src = document.createElement("div");
    src.innerHTML = html || "";
    const out = document.createElement("div");
    const ALLOWED_INLINE = { B: "b", STRONG: "b", I: "i", EM: "i", U: "u" };
    function copy(node, target) {
      node.childNodes.forEach((ch) => {
        if (ch.nodeType === 3) { target.appendChild(document.createTextNode(ch.nodeValue)); return; }
        if (ch.nodeType !== 1) return;
        const tag = ch.tagName;
        if (tag === "SCRIPT" || tag === "STYLE") return;
        if (tag === "BR") { target.appendChild(document.createElement("br")); return; }
        if (ALLOWED_INLINE[tag]) {
          const el = document.createElement(ALLOWED_INLINE[tag]);
          copy(ch, el); target.appendChild(el); return;
        }
        if (BLOCK_TAGS.has(tag)) {
          const el = document.createElement(/^H[1-4]$/.test(tag) ? "h2" : tag === "PRE" ? "pre" : "div");
          const ta = (ch.style && ch.style.textAlign) || ch.getAttribute("align") || "";
          if (/center/i.test(ta)) el.style.textAlign = "center";
          else if (/right/i.test(ta)) el.style.textAlign = "right";
          copy(ch, el); target.appendChild(el); return;
        }
        copy(ch, target); // unknown inline wrapper (span, font, …): keep text only
      });
    }
    copy(src, out);
    return out.innerHTML;
  }

  // ---------------------------------------------------------
  // Editor modal. onSave({ html, fontSize }) is called with the result;
  // the caller decides where it goes (song modal or straight to the DB).
  // ---------------------------------------------------------
  function openLyricsEditor({ title, lyricsDoc, replacesUploadedPdf, onSave }) {
    let fontSize = (lyricsDoc && lyricsDoc.fontSize) || DEFAULT_FONT_SIZE;
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop lyrics-backdrop";
    backdrop.innerHTML = `
      <div class="modal lyrics-modal" role="dialog" aria-label="Songtext bearbeiten">
        <div class="lyrics-head">
          <h2>Songtext · ${esc(title || "Neuer Song")}</h2>
        </div>
        ${replacesUploadedPdf ? `<p class="settings-hint lyrics-warn">Dieser Song hat eine hochgeladene PDF. Beim Speichern wird sie durch den hier geschriebenen Text ersetzt.</p>` : ""}
        <div class="lyrics-toolbar" role="toolbar">
          <button type="button" class="lt-btn" data-cmd="bold" title="Fett"><b>F</b></button>
          <button type="button" class="lt-btn" data-cmd="italic" title="Kursiv"><i>K</i></button>
          <button type="button" class="lt-btn" data-cmd="underline" title="Unterstrichen"><u>U</u></button>
          <span class="lt-sep"></span>
          <button type="button" class="lt-btn lt-wide" data-block="h2" title="Überschrift, z. B. Strophe / Refrain">Überschrift</button>
          <button type="button" class="lt-btn lt-wide" data-block="div" title="Normaler Text">Text</button>
          <button type="button" class="lt-btn lt-wide lt-chord" data-block="pre" title="Akkordzeile: feste Zeichenbreite, Leerzeichen bleiben erhalten">Akkorde</button>
          <span class="lt-sep"></span>
          <button type="button" class="lt-btn" data-cmd="justifyLeft" title="Linksbündig">${alignIcon("left")}</button>
          <button type="button" class="lt-btn" data-cmd="justifyCenter" title="Zentriert">${alignIcon("center")}</button>
          <span class="lt-sep"></span>
          <button type="button" class="lt-btn" data-size="-1" title="Schrift kleiner">A−</button>
          <span class="lt-size" id="ltSize">${fontSize} pt</span>
          <button type="button" class="lt-btn" data-size="1" title="Schrift größer">A+</button>
          <span class="lt-sep"></span>
          <button type="button" class="lt-btn" data-cmd="undo" title="Rückgängig">↶</button>
          <button type="button" class="lt-btn" data-cmd="redo" title="Wiederholen">↷</button>
        </div>
        <div class="lyrics-paper">
          <div class="lyrics-editor" contenteditable="true" spellcheck="true" data-placeholder="Songtext hier eintippen oder einfügen …"></div>
        </div>
        <p class="settings-hint" style="margin:8px 0 0">Tipp: „Überschrift“ für Strophe/Refrain, „Akkorde“ für Akkordzeilen über dem Text (Leerzeichen bleiben exakt erhalten). In der App wird der Text durchgehend ohne Seitenumbrüche angezeigt; DIN-A4-Seiten entstehen erst beim Exportieren.</p>
        <div class="modal-actions">
          <button class="btn btn-ghost" id="lyCancel">Abbrechen</button>
          <button class="btn btn-primary" id="lySave">Speichern</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);

    const editor = backdrop.querySelector(".lyrics-editor");
    const sizeLabel = backdrop.querySelector("#ltSize");
    editor.innerHTML = sanitizeHtml(lyricsDoc ? lyricsDoc.html : "");
    const applySize = () => {
      editor.style.fontSize = (fontSize * 1.25) + "px";
      sizeLabel.textContent = fontSize + " pt";
    };
    applySize();
    try { document.execCommand("defaultParagraphSeparator", false, "div"); } catch {}
    try { document.execCommand("styleWithCSS", false, false); } catch {}
    const initialHtml = editor.innerHTML;
    const initialSize = fontSize;

    // Toolbar buttons must not steal the selection from the editor.
    backdrop.querySelectorAll(".lt-btn").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => {
        editor.focus();
        if (btn.dataset.cmd) document.execCommand(btn.dataset.cmd, false, null);
        if (btn.dataset.block) document.execCommand("formatBlock", false, btn.dataset.block === "div" ? "div" : btn.dataset.block);
        if (btn.dataset.size) {
          fontSize = Math.min(22, Math.max(9, fontSize + parseInt(btn.dataset.size, 10)));
          applySize();
        }
        updateToolbarState();
      });
    });

    function updateToolbarState() {
      ["bold", "italic", "underline"].forEach((c) => {
        const b = backdrop.querySelector(`[data-cmd="${c}"]`);
        try { b.classList.toggle("active", document.queryCommandState(c)); } catch {}
      });
      let blk = "";
      try { blk = String(document.queryCommandValue("formatBlock") || "").toLowerCase(); } catch {}
      backdrop.querySelectorAll("[data-block]").forEach((b) => {
        const want = b.dataset.block;
        b.classList.toggle("active", want === "div" ? !(blk === "h2" || blk === "pre") : blk === want);
      });
    }
    document.addEventListener("selectionchange", updateToolbarState);

    // Paste as clean text (keeps line breaks) — pasted web/Word formatting
    // would otherwise bring fonts/colors the PDF can't reproduce.
    editor.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = (e.clipboardData || window.clipboardData).getData("text/plain");
      document.execCommand("insertText", false, text);
    });
    // Tab inserts spaces (handy for aligning chords) instead of leaving the field.
    editor.addEventListener("keydown", (e) => {
      if (e.key === "Tab") { e.preventDefault(); document.execCommand("insertText", false, "    "); }
    });

    const cleanup = () => {
      document.removeEventListener("selectionchange", updateToolbarState);
      backdrop.remove();
    };
    const tryClose = async () => {
      if ((editor.innerHTML !== initialHtml || fontSize !== initialSize)
        && !(await showConfirm("Änderungen am Songtext verwerfen?", { confirmLabel: "Verwerfen" }))) return;
      cleanup();
    };
    backdrop.querySelector("#lyCancel").addEventListener("click", tryClose);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) tryClose(); });
    backdrop.querySelector("#lySave").addEventListener("click", async () => {
      const html = sanitizeHtml(editor.innerHTML);
      const ok = await onSave({ html, fontSize, updatedAt: Date.now() });
      if (ok !== false) cleanup();
    });

    setTimeout(() => editor.focus(), 50);
  }

  function alignIcon(kind) {
    const lines = kind === "center"
      ? '<line x1="4" y1="6" x2="20" y2="6"/><line x1="7" y1="12" x2="17" y2="12"/><line x1="5" y1="18" x2="19" y2="18"/>'
      : '<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="14" y2="12"/><line x1="4" y1="18" x2="17" y2="18"/>';
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">${lines}</svg>`;
  }

  // Convenience for the library row: edit an existing song's text directly
  // and persist it (song modal not involved).
  function editSongLyrics(song) {
    const { idbPut, loadAll, render } = window.__setlistApp;
    openLyricsEditor({
      title: song.title,
      lyricsDoc: song.lyricsDoc,
      replacesUploadedPdf: !!song.pdfBlob && !song.lyricsDoc,
      onSave: async (doc) => {
        const updated = { ...song, lyricsDoc: doc };
        if (!regenerateLyricsPdf(updated)) {
          showBanner("PDF-Bibliothek konnte nicht geladen werden (Internetverbindung nötig beim ersten Mal). Text wurde nicht gespeichert.", "error");
          return false;
        }
        await idbPut("songs", updated);
        await loadAll();
        render();
        showBanner(`Songtext „${song.title}“ gespeichert.`, "ok");
        return true;
      },
    });
  }

  Object.assign(window.__setlistApp, {
    openLyricsEditor, editSongLyrics, buildLyricsPdf, regenerateLyricsPdf, lyricsPdfName,
    strokesToPaged, migrateLyricsLayout,
  });
})();

// ============================================================
// Setlists overview — list + create/delete
// ============================================================
(() => {
  const { state, uid, esc, showBanner, idbPut, idbDelete, loadAll, render, setView, icon, openRowMenu, showConfirm } = window.__setlistApp;

  function renderSetlists() {
    const wrap = document.createElement("div");
    const header = document.createElement("div");
    header.className = "view-header";
    header.innerHTML = `<h1>Setlisten</h1>`;
    const addBtn = document.createElement("button");
    addBtn.className = "btn btn-primary";
    addBtn.textContent = "+ Neue Setlist";
    addBtn.addEventListener("click", createSetlist);
    header.appendChild(addBtn);
    wrap.appendChild(header);

    if (state.setlists.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state card";
      empty.innerHTML = `<div class="emoji">${icon("list")}</div><p>Noch keine Setlist angelegt.</p>`;
      wrap.appendChild(empty);
      return wrap;
    }

    const list = document.createElement("div");
    list.className = "setlist-list";
    state.setlists.forEach((sl) => list.appendChild(setlistRow(sl)));
    wrap.appendChild(list);
    return wrap;
  }

  function setlistRow(sl) {
    const row = document.createElement("div");
    row.className = "song-row";
    const dateStr = sl.eventDate ? new Date(sl.eventDate).toLocaleDateString("de-DE") : "kein Datum";
    row.innerHTML = `
      <div class="song-main clickable">
        <div class="song-title">${esc(sl.name)}</div>
        <div class="song-sub">${esc(sl.venue || "kein Ort")} · ${dateStr} · ${sl.entries.length} Song(s)</div>
      </div>
    `;
    row.querySelector(".song-main").addEventListener("click", () => setView("setlistEditor", { setlistId: sl.id }));

    const actions = document.createElement("div");
    actions.className = "song-actions";

    const stageBtn = document.createElement("button");
    stageBtn.className = "btn btn-primary btn-icon";
    stageBtn.innerHTML = icon("play");
    stageBtn.title = "Bühnenmodus starten";
    stageBtn.setAttribute("aria-label", "Bühnenmodus starten");
    stageBtn.addEventListener("click", () => window.__stage.open(sl.id));

    const moreBtn = document.createElement("button");
    moreBtn.className = "btn btn-ghost btn-icon";
    moreBtn.innerHTML = icon("moreBars");
    moreBtn.setAttribute("aria-label", "Weitere Aktionen");
    moreBtn.addEventListener("click", () => {
      openRowMenu(moreBtn, [
        { label: "Setlist drucken", iconName: "printer", onClick: () => setView("print", { setlistId: sl.id }) },
        { label: "GEMA-Export", iconName: "file", onClick: () => setView("gema", { setlistId: sl.id }) },
        { label: "Duplizieren", iconName: "copy", onClick: () => {
          const copy = JSON.parse(JSON.stringify(sl));
          copy.id = uid();
          copy.name = sl.name + " (Kopie)";
          copy.entries = sl.entries.map((e) => ({ ...e, entryId: uid() }));
          copy.createdAt = Date.now();
          idbPut("setlists", copy).then(loadAll).then(render).then(() => {
            showBanner(`"${sl.name}" dupliziert.`, "ok");
          });
        } },
        null,
        { label: "Löschen", iconName: "trash", danger: true, onClick: async () => {
          if (!(await showConfirm(`Setlist "${sl.name}" wirklich löschen?`))) return;
          idbDelete("setlists", sl.id).then(loadAll).then(render);
        } },
      ]);
    });

    actions.appendChild(stageBtn);
    actions.appendChild(moreBtn);
    row.appendChild(actions);
    return row;
  }

  function createSetlist() {
    const record = {
      id: uid(),
      name: "Neue Setlist",
      eventDate: "",
      venue: "",
      entries: [],
      createdAt: Date.now(),
    };
    idbPut("setlists", record).then(loadAll).then(() => {
      setView("setlistEditor", { setlistId: record.id });
    });
  }

  window.__views.renderSetlists = renderSetlists;
})();

// ============================================================
// Setlist editor — meta fields, add songs, reorder, remove
// ============================================================
(() => {
  const { state, uid, esc, showBanner, idbPut, render, setView, findSetlist, findSong, icon } = window.__setlistApp;

  // Checklist modal for adding several songs to a setlist at once. Shows a
  // search field and the full library with checkboxes; confirming appends
  // one entry per checked song, in the order they appear in the list.
  // Rehearsal-readiness rating, cycled unrated → grün → gelb → rot on tap.
  // Stored on the song itself (not the setlist entry) since how well a song
  // is rehearsed doesn't depend on which setlist it happens to be in.
  function readinessLabel(r) {
    if (r === "green") return "Auftrittsreif";
    if (r === "yellow") return "Noch übungsrelevant";
    if (r === "red") return "Braucht dringend Übung";
    return "Nicht bewertet";
  }
  function readinessIconHtml(r) {
    if (r === "green") return icon("check");
    if (r === "red") return icon("x");
    return icon("circle"); // covers both "yellow" and "unrated" — color differs via CSS
  }

  function openSongPickerModal(sl) {
    const selected = new Set();

    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `
      <div class="modal song-picker-modal">
        <h2>Songs hinzufügen</h2>
        <input type="text" id="songPickerSearch" placeholder="Song suchen…" class="song-picker-search">
        <div class="song-picker-list" id="songPickerList"></div>
        <div class="modal-actions">
          <button class="btn btn-ghost" id="pickerCancelBtn">Abbrechen</button>
          <button class="btn btn-primary" id="pickerAddBtn" disabled>Hinzufügen</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const listEl = backdrop.querySelector("#songPickerList");
    const searchEl = backdrop.querySelector("#songPickerSearch");
    const addBtn = backdrop.querySelector("#pickerAddBtn");

    function updateAddBtnLabel() {
      addBtn.textContent = selected.size > 0 ? `${selected.size} Song(s) hinzufügen` : "Hinzufügen";
      addBtn.disabled = selected.size === 0;
    }

    function renderList(filterText) {
      const q = (filterText || "").trim().toLowerCase();
      const songs = state.songs.filter((s) =>
        !q || s.title.toLowerCase().includes(q) || (s.composer || "").toLowerCase().includes(q) || (s.performer || "").toLowerCase().includes(q)
      );
      if (songs.length === 0) {
        listEl.innerHTML = `<p class="settings-hint" style="padding:12px 4px;">Keine Songs gefunden.</p>`;
        return;
      }
      listEl.innerHTML = songs.map((s) => {
        const count = sl.entries.filter((e) => e.songId === s.id).length;
        const suffix = count > 0 ? ` <span class="song-picker-count">(bereits ${count}×)</span>` : "";
        const checked = selected.has(s.id) ? "checked" : "";
        return `
          <label class="song-picker-row">
            <input type="checkbox" value="${s.id}" ${checked}>
            <span class="song-picker-title">${esc(s.title)}${suffix}</span>
            <span class="song-picker-sub">${esc(s.composer || "–")} · ${esc(s.performer || "–")}</span>
          </label>`;
      }).join("");
      listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.addEventListener("change", () => {
          if (cb.checked) selected.add(cb.value); else selected.delete(cb.value);
          updateAddBtnLabel();
        });
      });
    }

    renderList("");
    searchEl.addEventListener("input", () => renderList(searchEl.value));

    function close() { backdrop.remove(); }
    backdrop.querySelector("#pickerCancelBtn").addEventListener("click", close);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });

    addBtn.addEventListener("click", () => {
      if (selected.size === 0) return;
      // Preserve library (alphabetical) order rather than click order.
      const orderedIds = state.songs.map((s) => s.id).filter((id) => selected.has(id));
      orderedIds.forEach((songId) => {
        sl.entries.push({ entryId: uid(), type: "song", songId, transitionToNext: false, blockLabel: null });
      });
      idbPut("setlists", sl).then(render).then(() => {
        showBanner(`${orderedIds.length} Song(s) hinzugefügt.`, "ok");
      });
      close();
    });
  }

  function renderSetlistEditor(setlistId) {
    const sl = findSetlist(setlistId);
    const wrap = document.createElement("div");
    if (!sl) {
      wrap.innerHTML = `<p>Setlist nicht gefunden.</p>`;
      return wrap;
    }

    const header = document.createElement("div");
    header.className = "view-header";
    header.innerHTML = `<h1>Setlist bearbeiten</h1>`;
    const backBtn = document.createElement("button");
    backBtn.className = "btn btn-ghost";
    backBtn.textContent = "← Zurück";
    backBtn.addEventListener("click", () => setView("setlists"));
    const stageBtn = document.createElement("button");
    stageBtn.className = "btn btn-primary";
    stageBtn.innerHTML = icon("play") + " Bühnenmodus starten";
    stageBtn.addEventListener("click", () => window.__stage.open(sl.id));
    header.appendChild(backBtn);
    header.appendChild(stageBtn);
    wrap.appendChild(header);

    // Meta bar
    const metaBar = document.createElement("div");
    metaBar.className = "setlist-meta-bar card";
    metaBar.innerHTML = `
      <div class="field"><label>Name</label><input type="text" id="m-name" value="${esc(sl.name)}"></div>
      <div class="field"><label>Datum</label><input type="date" id="m-date" value="${esc(sl.eventDate)}"></div>
      <div class="field"><label>Veranstaltungsort</label><input type="text" id="m-venue" value="${esc(sl.venue)}"></div>
    `;
    wrap.appendChild(metaBar);

    const saveMeta = () => {
      sl.name = metaBar.querySelector("#m-name").value.trim() || "Unbenannte Setlist";
      sl.eventDate = metaBar.querySelector("#m-date").value;
      sl.venue = metaBar.querySelector("#m-venue").value.trim();
      idbPut("setlists", sl);
    };
    metaBar.querySelectorAll("input").forEach((inp) => inp.addEventListener("change", saveMeta));

    // Add-song picker — opens a checklist modal so several songs can be
    // added at once instead of one at a time. Songs can still be added more
    // than once (e.g. a chorus reprise or an encore repeat) in a later pass.
    const pickerRow = document.createElement("div");
    pickerRow.className = "picker-row";
    const addSongsBtn = document.createElement("button");
    addSongsBtn.className = "btn btn-primary";
    addSongsBtn.innerHTML = icon("plus") + " Songs hinzufügen";
    addSongsBtn.addEventListener("click", () => openSongPickerModal(sl));
    pickerRow.appendChild(addSongsBtn);
    wrap.appendChild(pickerRow);

    const noteRow = document.createElement("div");
    noteRow.className = "picker-row";
    const addAnnouncementBtn = document.createElement("button");
    addAnnouncementBtn.className = "btn";
    addAnnouncementBtn.innerHTML = icon("mic") + " + Ansage";
    addAnnouncementBtn.addEventListener("click", () => {
      sl.entries.push({ entryId: uid(), type: "note", noteType: "announcement", text: "Ansage", transitionToNext: false, blockLabel: null });
      // sl is the live object already in state.setlists, so it's already
      // up to date in memory — persisting it is enough, no need to re-fetch
      // the whole database (loadAll) just to render what we already have.
      idbPut("setlists", sl).then(render);
    });
    noteRow.appendChild(addAnnouncementBtn);
    wrap.appendChild(noteRow);

    if (sl.entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state card";
      empty.innerHTML = `<div class="emoji">${icon("list")}</div><p>Noch keine Songs in dieser Setlist. Füge oben Songs aus deiner Bibliothek hinzu.</p>`;
      wrap.appendChild(empty);
      return wrap;
    }

    const hint = document.createElement("p");
    hint.style.cssText = "color:var(--text-faint); font-size:12.5px; margin: -8px 0 12px;";
    hint.textContent = "Nummer antippen und neue Position eingeben – die übrigen Songs rücken automatisch nach. Oder den Greifpunkt lange gedrückt halten und ziehen. Zwischen zwei Songs: Übergang oder Block-Trenner markieren (z. B. für eine Pause). Mit dem Button oben lässt sich auch eine Ansage einfügen — alles wirkt sich auf die Druckansicht aus.";
    wrap.appendChild(hint);

    const list = document.createElement("div");
    list.className = "song-list";
    let songNumber = 0;
    const totalSongs = sl.entries.filter((e) => e.type !== "note").length;
    sl.entries.forEach((entry, idx) => {
      const isNote = entry.type === "note";
      const song = isNote ? null : findSong(entry.songId);
      if (!isNote) songNumber++;
      const row = document.createElement("div");
      row.className = "song-row" + (isNote ? " note-row" : "");
      row.dataset.position = idx;
      row.dataset.entryId = entry.entryId;

      if (entry.blockLabel) {
        list.appendChild(blockDividerEl(sl, idx));
      }

      if (isNote) {
        // Named noteGlyph, not icon — a local `const icon` here would shadow
        // the imported icon() function for the rest of this block, which
        // has previously caused a real crash elsewhere in the app (see
        // CLAUDE.md's variable-shadowing note on the stage quick-access panel).
        const noteGlyph = entry.noteType === "break" ? "⏸" : "🎤";
        row.innerHTML = `
          <span class="drag-handle" aria-hidden="true">⠿</span>
          <span class="song-index note-icon">${noteGlyph}</span>
          <div class="song-main"></div>
        `;
        const textInput = document.createElement("input");
        textInput.type = "text";
        textInput.className = "note-text-input";
        textInput.value = entry.text || "";
        textInput.placeholder = entry.noteType === "break" ? "z. B. Umbaupause 10 Min" : "z. B. Bandvorstellung";
        textInput.addEventListener("change", () => {
          entry.text = textInput.value.trim() || (entry.noteType === "break" ? "Pause" : "Ansage");
          idbPut("setlists", sl);
        });
        row.querySelector(".song-main").appendChild(textInput);
      } else if (!song) {
        row.innerHTML = `<div class="song-main"><div class="song-title">(Song wurde gelöscht)</div></div>`;
      } else {
        row.innerHTML = `
          <span class="drag-handle" aria-hidden="true">⠿</span>
          <button type="button" class="song-index song-index-btn" aria-label="Position ${songNumber} – antippen, um eine neue Nummer einzugeben" title="Antippen: neue Position eingeben">${songNumber}.</button>
          <button type="button" class="readiness-btn ${song.readiness || "unrated"}" aria-label="Übungsstatus: ${readinessLabel(song.readiness)}" title="Übungsstatus: ${readinessLabel(song.readiness)}">${readinessIconHtml(song.readiness)}</button>
          <div class="song-main ${song.pdfBlob ? "clickable" : ""}">
            <div class="song-title">${esc(song.title)}${song.pdfBlob ? ` <span class="pdf-dot" aria-hidden="true">${icon("file")}</span>` : ""}</div>
            <div class="song-sub">${esc(song.composer || "–")} · ${esc(song.performer || "–")}</div>
          </div>
          <div class="song-meta">
            <span>BPM <b>${esc(song.bpm || "–")}</b></span>
            <span>Tonart <b>${esc(song.key || "–")}</b></span>
          </div>
        `;
        if (song.pdfBlob) {
          row.querySelector(".song-main").addEventListener("click", () => {
            window.__setlistApp.openPdfViewer(song.pdfBlob, song.title, song.id);
          });
        }
        const numBtn = row.querySelector(".song-index-btn");
        const myNumber = songNumber;
        numBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          startNumberEdit(numBtn, sl, entry, myNumber, totalSongs);
        });
        row.querySelector(".readiness-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          const order = [null, "green", "yellow", "red"];
          const next = order[(order.indexOf(song.readiness || null) + 1) % order.length];
          song.readiness = next;
          idbPut("songs", song).then(render);
        });
      }
      const actions = document.createElement("div");
      actions.className = "song-actions";
      const upBtn = document.createElement("button");
      upBtn.className = "btn btn-ghost btn-icon";
      upBtn.innerHTML = icon("chevronUp");
      upBtn.disabled = idx === 0;
      upBtn.addEventListener("click", () => {
        [sl.entries[idx - 1], sl.entries[idx]] = [sl.entries[idx], sl.entries[idx - 1]];
        idbPut("setlists", sl).then(render);
      });
      const downBtn = document.createElement("button");
      downBtn.className = "btn btn-ghost btn-icon";
      downBtn.innerHTML = icon("chevronDown");
      downBtn.disabled = idx === sl.entries.length - 1;
      downBtn.addEventListener("click", () => {
        [sl.entries[idx + 1], sl.entries[idx]] = [sl.entries[idx], sl.entries[idx + 1]];
        idbPut("setlists", sl).then(render);
      });
      const rmBtn = document.createElement("button");
      rmBtn.className = "btn btn-ghost btn-icon";
      rmBtn.innerHTML = icon("x");
      rmBtn.setAttribute("aria-label", "Aus Setlist entfernen");
      rmBtn.addEventListener("click", () => {
        sl.entries.splice(idx, 1);
        idbPut("setlists", sl).then(render);
      });
      actions.appendChild(upBtn);
      actions.appendChild(downBtn);
      actions.appendChild(rmBtn);
      row.appendChild(actions);
      list.appendChild(row);
      const handleEl = row.querySelector(".drag-handle");
      if (handleEl) attachSongDragReorder(row, handleEl, idx, sl, list);

      if (idx < sl.entries.length - 1) {
        list.appendChild(gapControlsEl(sl, idx));
      }
    });
    wrap.appendChild(list);
    return wrap;
  }

  // Moves `entry` so it becomes song number `target` (1-based, counting
  // songs only — Ansagen/Pausen have no number). Every other entry keeps
  // its relative order, so the songs in between simply shift by one.
  // Block dividers / attacca markers stay attached to their entry, exactly
  // like with drag-reordering.
  function moveEntryToSongNumber(sl, entry, target) {
    const from = sl.entries.indexOf(entry);
    if (from < 0) return false;
    sl.entries.splice(from, 1);
    let count = 0;
    let insertAt = -1;
    for (let i = 0; i < sl.entries.length; i++) {
      if (sl.entries[i].type === "note") continue;
      count++;
      if (count === target) { insertAt = i; break; }
    }
    if (insertAt === -1) {
      // Target is past the last song → directly after the last song (any
      // trailing Ansagen stay at the very end).
      let lastSong = -1;
      sl.entries.forEach((e, i) => { if (e.type !== "note") lastSong = i; });
      insertAt = lastSong + 1;
    }
    sl.entries.splice(insertAt, 0, entry);
    return true;
  }

  // Swaps the tapped number for a small numeric input in place.
  // Enter / leaving the field applies, Escape cancels.
  function startNumberEdit(btn, sl, entry, currentNumber, totalSongs) {
    const { idbPut, render, showBanner } = window.__setlistApp;
    const input = document.createElement("input");
    input.type = "number";
    input.inputMode = "numeric";
    input.min = "1";
    input.max = String(totalSongs);
    input.value = String(currentNumber);
    input.className = "song-index-input";
    input.setAttribute("aria-label", `Neue Position (1–${totalSongs})`);
    btn.replaceWith(input);
    input.focus();
    input.select();

    let done = false;
    const finish = (apply) => {
      if (done) return;
      done = true;
      const target = parseInt(input.value, 10);
      if (!apply || !Number.isFinite(target) || target === currentNumber) {
        input.replaceWith(btn);
        return;
      }
      const clamped = Math.min(Math.max(target, 1), totalSongs);
      if (clamped !== target) showBanner(`Position auf ${clamped} angepasst (gültig: 1–${totalSongs}).`, "ok");
      if (clamped === currentNumber) { input.replaceWith(btn); return; }
      moveEntryToSongNumber(sl, entry, clamped);
      idbPut("setlists", sl).then(render).then(() => {
        // Briefly highlight the moved song at its new spot.
        const el = document.querySelector(`.song-row[data-entry-id="${entry.entryId}"]`);
        if (!el) return;
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        el.classList.add("just-moved");
        setTimeout(() => el.classList.remove("just-moved"), 1400);
      });
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
  }

  // The strip between two consecutive songs: toggle a direct-transition
  // arrow, or add/remove a block divider before the *next* song. The two
  // are mutually exclusive at a given gap (a hard attacca and a set-break
  // at the same point don't make sense together).
  function gapControlsEl(sl, idx) {
    const { idbPut, render } = window.__setlistApp;
    const entry = sl.entries[idx];
    const next = sl.entries[idx + 1];
    const wrap = document.createElement("div");
    wrap.className = "gap-controls" + (entry.transitionToNext ? " has-transition" : "");

    if (entry.transitionToNext) {
      wrap.innerHTML = `<span class="gap-arrow">${icon("chevronDown")} direkter Übergang</span>`;
      const clearBtn = document.createElement("button");
      clearBtn.className = "gap-btn";
      clearBtn.textContent = "entfernen";
      clearBtn.addEventListener("click", () => {
        entry.transitionToNext = false;
        idbPut("setlists", sl).then(render);
      });
      wrap.appendChild(clearBtn);
      return wrap;
    }

    const transBtn = document.createElement("button");
    transBtn.className = "gap-btn";
    transBtn.innerHTML = icon("cornerDownRight") + " Übergang markieren";
    transBtn.addEventListener("click", () => {
      entry.transitionToNext = true;
      next.blockLabel = null; // mutually exclusive with a block break at this gap
      idbPut("setlists", sl).then(render);
    });
    wrap.appendChild(transBtn);

    if (!next.blockLabel) {
      const blockBtn = document.createElement("button");
      blockBtn.className = "gap-btn";
      blockBtn.innerHTML = icon("plus") + " Block-Trenner";
      blockBtn.addEventListener("click", () => {
        next.blockLabel = "Zugabe";
        idbPut("setlists", sl).then(render);
      });
      wrap.appendChild(blockBtn);
    }
    return wrap;
  }

  // Editable label on a block divider (shown before an entry when
  // entry.blockLabel is set), plus a way to remove it.
  function blockDividerEl(sl, idx) {
    const { idbPut, render } = window.__setlistApp;
    const entry = sl.entries[idx];
    const div = document.createElement("div");
    div.className = "block-divider";
    div.innerHTML = `<div class="block-divider-line"></div>`;
    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.className = "block-divider-input";
    labelInput.value = entry.blockLabel;
    labelInput.addEventListener("change", () => {
      entry.blockLabel = labelInput.value.trim() || "Block";
      idbPut("setlists", sl);
    });
    const removeBtn = document.createElement("button");
    removeBtn.className = "gap-btn";
    removeBtn.innerHTML = icon("x");
    removeBtn.setAttribute("aria-label", "Block-Trenner entfernen");
    removeBtn.addEventListener("click", () => {
      entry.blockLabel = null;
      idbPut("setlists", sl).then(render);
    });
    div.appendChild(labelInput);
    div.appendChild(removeBtn);
    div.appendChild(document.createElement("div")).className = "block-divider-line";
    return div;
  }

  // Long-press (≈400ms, finger held still) on the drag-handle (⠿) arms
  // drag mode for a setlist row; once armed, dragging moves the row with
  // the finger and highlights the row it would land above/below. On
  // release, the new position is written to sl.entries and persisted.
  //
  // The long-press/drag is deliberately scoped to the handle only (not the
  // whole row): the handle has touch-action:none in CSS, telling the
  // browser up front not to treat touches starting there as a scroll
  // gesture, so drag logic gets clean pointer events with no fight over
  // the gesture. Touches starting anywhere else on the row (title, rating
  // dot, etc.) keep their normal default touch-action and scroll the page
  // as usual — this is what was causing the page to scroll mid-drag.
  // Rows are identified by their positional index (not song id), since the
  // same song can now appear more than once in a setlist.
  function attachSongDragReorder(row, handleEl, idx, sl, list) {
    const { idbPut, render } = window.__setlistApp;
    const LONG_PRESS_MS = 400;
    const MOVE_CANCEL_PX = 8;
    let pressTimer = null;
    let dragging = false;
    let pointerId = null;
    let startX = 0, startY = 0;
    let snapshot = [];
    let boundaries = [];
    let indicatorEl = null;
    let pendingPosition = null;

    function removeIndicator() {
      if (indicatorEl) { indicatorEl.remove(); indicatorEl = null; }
      pendingPosition = null;
    }

    // The fixed set of Y positions the song could snap to: one above the
    // first row, one between each pair of consecutive rows, and one below
    // the last. Built once per drag (rects don't change while dragging).
    // Deciding "which slot is this?" and drawing the indicator line both
    // read from this exact same list further down, so the line the user
    // sees IS the slot that will actually be used on drop — no separate
    // "which row am I over, above or below its midpoint" test that could
    // disagree with where the line gets drawn (that mismatch, worsened by
    // the gap-controls/block-divider strips between rows having their own
    // height, was making the line appear to snap on before the row it
    // referred to had actually been reached).
    function computeBoundaries() {
      if (snapshot.length === 0) return [{ y: list.getBoundingClientRect().top, position: 0 }];
      const b = [{ y: snapshot[0].rect.top, position: snapshot[0].position }];
      for (let i = 1; i < snapshot.length; i++) {
        b.push({ y: (snapshot[i - 1].rect.bottom + snapshot[i].rect.top) / 2, position: snapshot[i].position });
      }
      b.push({ y: snapshot[snapshot.length - 1].rect.bottom, position: snapshot[snapshot.length - 1].position + 1 });
      return b;
    }

    function nearestBoundary(y) {
      let best = boundaries[0];
      let bestDist = Math.abs(y - best.y);
      for (let i = 1; i < boundaries.length; i++) {
        const d = Math.abs(y - boundaries[i].y);
        if (d < bestDist) { best = boundaries[i]; bestDist = d; }
      }
      return best;
    }

    function showIndicatorAt(boundary) {
      if (pendingPosition === boundary.position) return;
      pendingPosition = boundary.position;
      if (!indicatorEl) {
        indicatorEl = document.createElement("div");
        indicatorEl.className = "drag-drop-indicator";
        list.appendChild(indicatorEl);
      }
      const listRect = list.getBoundingClientRect();
      indicatorEl.style.top = `${boundary.y - listRect.top}px`;
    }

    handleEl.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      e.preventDefault();
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        dragging = true;
        // Best-effort: capturing keeps pointermove/up routed to this handle
        // even if the finger slides off it, but it can throw (e.g. if the
        // browser no longer considers this pointer "active" by the time the
        // long-press timer fires). That must not abort the rest of this
        // callback — snapshot still needs to be built below regardless,
        // otherwise the drop-position math below silently falls back to
        // index 0 for the entire drag, which looks exactly like "always
        // jumps to the top" from the outside.
        try { handleEl.setPointerCapture(pointerId); } catch {}
        row.classList.add("dragging");
        // Only real song rows participate in the position math — gap-
        // controls and block-divider strips between them aren't drop
        // targets and never get a dataset.position, which previously made
        // this list mix in NaN positions (see computeBoundaries above for
        // how those in-between areas are now handled instead).
        snapshot = Array.from(list.querySelectorAll(".song-row"))
          .filter((el) => el !== row)
          .map((el) => ({ el, position: parseInt(el.dataset.position, 10), rect: el.getBoundingClientRect() }));
        boundaries = computeBoundaries();
        if (navigator.vibrate) navigator.vibrate(12);
      }, LONG_PRESS_MS);
    });

    handleEl.addEventListener("pointermove", (e) => {
      if (!dragging) {
        if (pressTimer && (Math.abs(e.clientX - startX) > MOVE_CANCEL_PX || Math.abs(e.clientY - startY) > MOVE_CANCEL_PX)) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
        return;
      }
      e.preventDefault();
      row.style.transform = `translateY(${e.clientY - startY}px)`;
      showIndicatorAt(nearestBoundary(e.clientY));
    }, { passive: false });

    function endDrag(e) {
      clearTimeout(pressTimer);
      pressTimer = null;
      if (!dragging) return;
      dragging = false;
      removeIndicator();

      const dropY = e.clientY ?? startY;
      const newIndexRaw = nearestBoundary(dropY).position;
      const oldIndex = idx;
      // newIndex === oldIndex + 1 is also a no-op: after removing the
      // dragged entry the array shifts left by one, so re-inserting there
      // lands it back exactly where it started.
      if (newIndexRaw === oldIndex || newIndexRaw === oldIndex + 1) {
        // Ease the row back to its resting spot instead of an abrupt snap.
        row.style.transition = "transform 180ms ease";
        row.style.transform = "";
        row.classList.remove("dragging");
        setTimeout(() => { row.style.transition = ""; }, 200);
        return;
      }

      // FLIP setup: capture every row's current on-screen position —
      // including the dragged row's still-in-hand, finger-following spot —
      // before the entries array changes and the view gets rebuilt. Once
      // it's rebuilt, each row is nudged back to where it used to be and
      // then eased to zero, so the whole list visibly glides into its new
      // order instead of the dragged row snapping straight back to its old
      // slot and everything else hard-cutting into place a beat later once
      // the save round-trip resolves — which is what made this feel off.
      const oldRects = new Map();
      list.querySelectorAll(".song-row").forEach((el) => {
        oldRects.set(el.dataset.entryId, el.getBoundingClientRect().top);
      });

      let newIndex = newIndexRaw;
      const [moved] = sl.entries.splice(oldIndex, 1);
      if (newIndex > oldIndex) newIndex--;
      sl.entries.splice(newIndex, 0, moved);

      idbPut("setlists", sl).then(render).then(() => {
        const newList = document.querySelector(".song-list");
        if (!newList) return;
        newList.querySelectorAll(".song-row").forEach((el) => {
          const oldTop = oldRects.get(el.dataset.entryId);
          if (oldTop == null) return;
          const delta = oldTop - el.getBoundingClientRect().top;
          if (Math.abs(delta) < 1) return;
          el.style.transition = "none";
          el.style.transform = `translateY(${delta}px)`;
          requestAnimationFrame(() => {
            el.style.transition = "transform 220ms ease";
            el.style.transform = "";
            setTimeout(() => { el.style.transition = ""; }, 260);
          });
        });
      });
    }
    handleEl.addEventListener("pointerup", endDrag);
    handleEl.addEventListener("pointercancel", endDrag);
  }

  window.__views.renderSetlistEditor = renderSetlistEditor;
})();

// ============================================================
// GEMA export — official "Musikfolge für eine Einzelveranstaltung mit
// Live-Musik" fields (Veranstalter / Veranstaltungsort / Kapelle), table
// preview, CSV download, print-to-PDF, and archiving to the Ablage.
// ============================================================
(() => {
  const { state, esc, showBanner, findSong, saveExport, idbPut, icon } = window.__setlistApp;

  // Quotes a CSV cell and neutralizes spreadsheet formula injection: a value
  // starting with =, +, -, or @ (e.g. a maliciously or carelessly entered
  // song/organizer field) would otherwise be evaluated as a formula by Excel
  // when the CSV is opened. Prefixing with an apostrophe forces it to stay
  // literal text, matching the standard OWASP CSV-injection mitigation.
  function csvCell(value) {
    let str = String(value ?? "");
    if (/^[=+\-@]/.test(str)) str = "'" + str;
    return `"${str.replace(/"/g, '""')}"`;
  }

  function gemaField(id, label, value, placeholder) {
    return `<div class="field"><label>${label}</label><input type="text" id="${id}" value="${esc(value || "")}" placeholder="${esc(placeholder || "")}"></div>`;
  }

  function renderGema(setlistId) {
    const wrap = document.createElement("div");
    const header = document.createElement("div");
    header.className = "view-header";
    const backBtn = document.createElement("button");
    backBtn.className = "btn btn-ghost";
    backBtn.textContent = "← Zurück zu Setlisten";
    backBtn.addEventListener("click", () => window.__setlistApp.setView("setlists"));
    header.appendChild(backBtn);
    const h1 = document.createElement("h1");
    h1.textContent = "GEMA-Export";
    header.insertBefore(h1, backBtn);
    wrap.appendChild(header);

    if (state.setlists.length === 0) {
      wrap.innerHTML += `<div class="empty-state card"><div class="emoji">${icon("file")}</div><p>Lege zuerst eine Setlist an, um sie für GEMA zu exportieren.</p></div>`;
      return wrap;
    }

    const pickerRow = document.createElement("div");
    pickerRow.className = "picker-row";
    const select = document.createElement("select");
    select.innerHTML = state.setlists.map((sl) => `<option value="${sl.id}" ${sl.id === setlistId ? "selected" : ""}>${esc(sl.name)}</option>`).join("");
    pickerRow.appendChild(select);
    wrap.appendChild(pickerRow);

    // Official GEMA "Musikfolge Einzelveranstaltung" fields, collapsible so
    // the view stays usable when you just want the song list/CSV.
    const gemaFormCard = document.createElement("div");
    gemaFormCard.className = "card";
    gemaFormCard.style.marginBottom = "14px";
    wrap.appendChild(gemaFormCard);

    const previewArea = document.createElement("div");
    previewArea.className = "card";
    wrap.appendChild(previewArea);

    const actionsRow = document.createElement("div");
    actionsRow.className = "gema-actions";
    actionsRow.style.display = "flex";
    actionsRow.style.gap = "10px";
    actionsRow.style.flexWrap = "wrap";
    actionsRow.style.marginTop = "14px";
    const printBtn = document.createElement("button");
    printBtn.className = "btn btn-primary";
    printBtn.innerHTML = icon("printer") + " Als PDF drucken";
    printBtn.addEventListener("click", () => window.print());
    // Real, visible download link — not a JS-synthesized click — so it
    // works in sandboxed webviews that block programmatic .click().
    const csvLink = document.createElement("a");
    csvLink.className = "btn";
    csvLink.innerHTML = icon("download") + " CSV herunterladen";
    csvLink.setAttribute("download", "gema-export.csv");
    const archiveBtn = document.createElement("button");
    archiveBtn.className = "btn";
    archiveBtn.innerHTML = icon("archive") + " In Ablage speichern";
    actionsRow.appendChild(printBtn);
    actionsRow.appendChild(csvLink);
    actionsRow.appendChild(archiveBtn);
    wrap.appendChild(actionsRow);

    let currentSl = null;
    let currentCsvBlob = null;
    let currentCsvFilename = "gema-export.csv";

    function renderGemaForm(sl) {
      const g = sl.gema || (sl.gema = {});
      gemaFormCard.innerHTML = `
        <button type="button" class="gema-toggle-btn" id="gemaFormToggle">${icon("chevronDown", "gema-chevron")} Veranstaltungsangaben für die GEMA-Meldung</button>
        <div id="gemaFormBody" hidden>
          <h3 class="gema-section-title">Angaben zum Veranstalter</h3>
          <div class="form-grid">
            ${gemaField("g-vName", "Name des Veranstalters", g.veranstalterName)}
            ${gemaField("g-artVeranstaltung", "Art der Veranstaltung", g.artDerVeranstaltung, "z. B. Konzert, Tanz, Straßenfest")}
            ${gemaField("g-vStrasse", "Straße / Nr.", g.veranstalterStrasse)}
            ${gemaField("g-vPlzOrt", "PLZ / Ort", g.veranstalterPlzOrt)}
            ${gemaField("g-vTelefon", "Telefon", g.veranstalterTelefon)}
            ${gemaField("g-vEmail", "E-Mail", g.veranstalterEmail)}
          </div>
          <h3 class="gema-section-title">Veranstaltungsort &amp; Zeit</h3>
          <div class="form-grid">
            ${gemaField("g-ortName", "Name des Veranstaltungsortes", g.ortName, sl.venue || "")}
            ${gemaField("g-ortArt", "Art", g.ortArt, "z. B. Gaststätte, Halle")}
            ${gemaField("g-ortRaum", "Veranstaltungsraum", g.ortRaum, "z. B. Saal")}
            ${gemaField("g-ortStrasse", "Straße / Nr.", g.ortStrasse)}
            ${gemaField("g-ortPlzOrt", "PLZ / Ort", g.ortPlzOrt)}
            ${gemaField("g-uhrzeitVon", "Uhrzeit von", g.uhrzeitVon, "20:00")}
            ${gemaField("g-uhrzeitBis", "Uhrzeit bis", g.uhrzeitBis, "23:00")}
            ${gemaField("g-eintritt", "Eintrittsgeld in €", g.eintrittsgeld, "0 = frei")}
          </div>
          <h3 class="gema-section-title">Angaben zur Kapelle / Band</h3>
          <div class="form-grid">
            ${gemaField("g-bandname", "Name der Kapelle / Band", g.bandname)}
            ${gemaField("g-bandleiter", "Name des musikalischen Leiters", g.bandleiter)}
            ${gemaField("g-mitgliedsnr", "GEMA-Mitgliedsnummer (falls bekannt)", g.gemaMitgliedsnr)}
            ${gemaField("g-anzahlMusiker", "Anzahl der Musiker und Sänger", g.anzahlMusiker)}
            ${gemaField("g-besetzung", "Art der Besetzung", g.besetzungsart, "z. B. Rockgruppe, Alleinunterhalter")}
          </div>
        </div>
      `;
      const toggleBtn = gemaFormCard.querySelector("#gemaFormToggle");
      const body = gemaFormCard.querySelector("#gemaFormBody");
      const hasData = Object.values(g).some((v) => v);
      if (hasData) { body.hidden = false; toggleBtn.innerHTML = icon("chevronDown", "gema-chevron") + " Veranstaltungsangaben für die GEMA-Meldung"; }
      toggleBtn.addEventListener("click", () => {
        const open = body.hidden;
        body.hidden = !open;
        toggleBtn.innerHTML = icon("chevronDown", "gema-chevron" + (open ? "" : " collapsed")) + " Veranstaltungsangaben für die GEMA-Meldung";
      });

      const fieldMap = {
        "g-vName": "veranstalterName", "g-artVeranstaltung": "artDerVeranstaltung",
        "g-vStrasse": "veranstalterStrasse", "g-vPlzOrt": "veranstalterPlzOrt",
        "g-vTelefon": "veranstalterTelefon", "g-vEmail": "veranstalterEmail",
        "g-ortName": "ortName", "g-ortArt": "ortArt", "g-ortRaum": "ortRaum",
        "g-ortStrasse": "ortStrasse", "g-ortPlzOrt": "ortPlzOrt",
        "g-uhrzeitVon": "uhrzeitVon", "g-uhrzeitBis": "uhrzeitBis", "g-eintritt": "eintrittsgeld",
        "g-bandname": "bandname", "g-bandleiter": "bandleiter", "g-mitgliedsnr": "gemaMitgliedsnr",
        "g-anzahlMusiker": "anzahlMusiker", "g-besetzung": "besetzungsart",
      };
      Object.entries(fieldMap).forEach(([inputId, key]) => {
        gemaFormCard.querySelector("#" + inputId).addEventListener("change", (e) => {
          g[key] = e.target.value.trim();
          idbPut("setlists", sl);
          renderSelected();
        });
      });
    }

    function renderSelected() {
      const sl = state.setlists.find((s) => s.id === select.value);
      if (!sl) return;
      currentSl = sl;
      renderGemaForm(sl);
      const g = sl.gema || {};

      // Announcements are spoken/stage-only and never relevant to a rights
      // registration, so they're skipped entirely. Breaks DO count here
      // (they affect the show's total duration/timing) and appear as their
      // own row, without composer/performer/BPM/key.
      let counter = 0;
      const rows = [];
      sl.entries.forEach((entry) => {
        if (entry.type === "note") {
          if (entry.noteType === "break") {
            counter++;
            rows.push({ i: counter, isBreak: true, text: entry.text || "Pause" });
          }
          return; // announcements: skip
        }
        const song = findSong(entry.songId);
        if (song) {
          counter++;
          rows.push({ i: counter, song });
        }
      });

      const metaBits = [
        g.veranstalterName ? "Veranstalter: " + esc(g.veranstalterName) : "",
        g.artDerVeranstaltung ? "Art: " + esc(g.artDerVeranstaltung) : "",
        (g.ortName || sl.venue) ? "Ort: " + esc(g.ortName || sl.venue) : "",
        sl.eventDate ? new Date(sl.eventDate).toLocaleDateString("de-DE") : "",
        (g.uhrzeitVon || g.uhrzeitBis) ? `${esc(g.uhrzeitVon || "?")}–${esc(g.uhrzeitBis || "?")} Uhr` : "",
      ].filter(Boolean).join(" · ");

      previewArea.innerHTML = `
        <div id="printArea">
          <h2 style="margin-top:0">${esc(sl.name)}</h2>
          <p style="color:var(--text-dim); margin-top:-8px;">${metaBits}</p>
          <table class="gema-table">
            <thead>
              <tr><th>#</th><th>Titel</th><th>Komponist</th><th>Textautor</th><th>Bearbeiter</th><th>Verleger</th><th>Werk-Nr.</th><th>Dauer</th></tr>
            </thead>
            <tbody>
              ${rows.map((r) => r.isBreak ? `
                <tr class="gema-break-row">
                  <td class="num">${r.i}</td>
                  <td colspan="7">— ${esc(r.text)} —</td>
                </tr>` : `
                <tr>
                  <td class="num">${r.i}</td>
                  <td>${esc(r.song.title)}</td>
                  <td>${esc(r.song.composer || "")}</td>
                  <td>${esc(r.song.textAuthor || "")}</td>
                  <td>${esc(r.song.arranger || "")}</td>
                  <td>${esc(r.song.publisher || "")}</td>
                  <td>${esc(r.song.workNumber || "")}</td>
                  <td class="num">${esc(r.song.duration || "")}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>
      `;

      // Build CSV mirroring the official GEMA "Musikfolge Einzelveranstaltung"
      // structure: organizer/venue/band header block, then the numbered
      // work list with the columns GEMA actually asks for.
      const csvHeader = ["Position", "Titel", "Komponist", "Textautor", "Bearbeiter", "Verleger", "GEMA-Werk-Nr", "Dauer"];
      const csvRows = rows.map((r) => r.isBreak
        ? [r.i, `— ${r.text} —`, "", "", "", "", "", ""]
        : [r.i, r.song.title, r.song.composer || "", r.song.textAuthor || "", r.song.arranger || "", r.song.publisher || "", r.song.workNumber || "", r.song.duration || ""]);
      const metaLines = [
        "Angaben zum Veranstalter",
        `${csvCell("Name des Veranstalters")};${csvCell(g.veranstalterName || "")}`,
        `${csvCell("Art der Veranstaltung")};${csvCell(g.artDerVeranstaltung || "")}`,
        `${csvCell("Anschrift")};${csvCell([g.veranstalterStrasse, g.veranstalterPlzOrt].filter(Boolean).join(", "))}`,
        `${csvCell("Telefon")};${csvCell(g.veranstalterTelefon || "")}`,
        `${csvCell("E-Mail")};${csvCell(g.veranstalterEmail || "")}`,
        "",
        "Veranstaltungsort & Zeit",
        `${csvCell("Name des Veranstaltungsortes")};${csvCell(g.ortName || sl.venue || "")}`,
        `${csvCell("Art / Raum")};${csvCell([g.ortArt, g.ortRaum].filter(Boolean).join(" / "))}`,
        `${csvCell("Anschrift")};${csvCell([g.ortStrasse, g.ortPlzOrt].filter(Boolean).join(", "))}`,
        `${csvCell("Datum")};${csvCell(sl.eventDate || "")}`,
        `${csvCell("Uhrzeit")};${csvCell([g.uhrzeitVon, g.uhrzeitBis].filter(Boolean).join(" - "))}`,
        `${csvCell("Eintrittsgeld in Euro")};${csvCell(g.eintrittsgeld || "")}`,
        "",
        "Angaben zur Kapelle / Band",
        `${csvCell("Name der Kapelle / Band")};${csvCell(g.bandname || "")}`,
        `${csvCell("Name des musikalischen Leiters")};${csvCell(g.bandleiter || "")}`,
        `${csvCell("GEMA-Mitgliedsnummer")};${csvCell(g.gemaMitgliedsnr || "")}`,
        `${csvCell("Anzahl der Musiker und Sänger")};${csvCell(g.anzahlMusiker || "")}`,
        `${csvCell("Art der Besetzung")};${csvCell(g.besetzungsart || "")}`,
        "",
        "Musikfolge",
      ];
      const csvBody = [csvHeader.map(csvCell).join(";"), ...csvRows.map((row) =>
        row.map(csvCell).join(";")
      )];
      const csvContent = "\uFEFF" + metaLines.join("\n") + "\n" + csvBody.join("\n"); // BOM for Excel/Umlaut compatibility
      currentCsvBlob = new Blob([csvContent], { type: "text/csv;charset=utf-8" });
      currentCsvFilename = `gema-export-${(sl.name || "setlist").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.csv`;
      if (csvLink.dataset.prevUrl) URL.revokeObjectURL(csvLink.dataset.prevUrl);
      const url = URL.createObjectURL(currentCsvBlob);
      csvLink.href = url;
      csvLink.dataset.prevUrl = url;
      csvLink.setAttribute("download", currentCsvFilename);
    }

    archiveBtn.addEventListener("click", () => {
      if (!currentCsvBlob || !currentSl) return;
      saveExport("csv", `GEMA-Export: ${currentSl.name}`, currentCsvFilename, currentCsvBlob).then(() => {
        showBanner("In der Ablage gespeichert.", "ok");
      });
    });

    select.addEventListener("change", renderSelected);
    renderSelected();
    return wrap;
  }

  window.__views.renderGema = renderGema;
})();

// ============================================================
// Setlist print view — stage-readable printout of the setlist itself
// (distinct from the GEMA table): large song numbers, songs grouped into
// labeled blocks with a divider line, and direct-transition arrows between
// songs that flow into each other without a break.
// ============================================================
(() => {
  const { state, esc, findSong, showBanner, saveExport, icon } = window.__setlistApp;

  function renderSetlistPrint(setlistId) {
    const wrap = document.createElement("div");
    const header = document.createElement("div");
    header.className = "view-header";
    const backBtn = document.createElement("button");
    backBtn.className = "btn btn-ghost";
    backBtn.textContent = "← Zurück zu Setlisten";
    backBtn.addEventListener("click", () => window.__setlistApp.setView("setlists"));
    const h1 = document.createElement("h1");
    h1.textContent = "Setlist drucken";
    header.appendChild(h1);
    header.appendChild(backBtn);
    wrap.appendChild(header);

    if (state.setlists.length === 0) {
      wrap.innerHTML += `<div class="empty-state card"><div class="emoji">${icon("printer")}</div><p>Lege zuerst eine Setlist an.</p></div>`;
      return wrap;
    }

    const pickerRow = document.createElement("div");
    pickerRow.className = "picker-row";
    const select = document.createElement("select");
    select.innerHTML = state.setlists.map((sl) => `<option value="${sl.id}" ${sl.id === setlistId ? "selected" : ""}>${esc(sl.name)}</option>`).join("");
    pickerRow.appendChild(select);
    wrap.appendChild(pickerRow);

    const previewArea = document.createElement("div");
    previewArea.className = "card print-preview-card";
    wrap.appendChild(previewArea);

    const actionsRow = document.createElement("div");
    actionsRow.style.cssText = "display:flex; gap:10px; flex-wrap:wrap; margin-top:14px;";
    const printBtn = document.createElement("button");
    printBtn.className = "btn btn-primary";
    printBtn.innerHTML = icon("printer") + " Drucken";
    printBtn.addEventListener("click", () => window.print());
    const archiveBtn = document.createElement("button");
    archiveBtn.className = "btn";
    archiveBtn.innerHTML = icon("archive") + " Als PDF in Ablage speichern";
    actionsRow.appendChild(printBtn);
    actionsRow.appendChild(archiveBtn);
    wrap.appendChild(actionsRow);
    const pdfHint = document.createElement("p");
    pdfHint.className = "settings-hint";
    pdfHint.style.marginTop = "8px";
    wrap.appendChild(pdfHint);

    let currentSl = null;

    function renderSelected() {
      const sl = state.setlists.find((s) => s.id === select.value);
      if (!sl) return;
      currentSl = sl;

      let songNumber = 0;
      const rowsHtml = sl.entries.map((entry) => {
        const isNote = entry.type === "note";
        const song = isNote ? null : findSong(entry.songId);
        const parts = [];
        if (entry.blockLabel) {
          parts.push(`<div class="print-block-divider"><span>${esc(entry.blockLabel)}</span></div>`);
        }
        if (isNote) {
          const icon = entry.noteType === "break" ? "⏸" : "🎤";
          parts.push(`
            <div class="print-note-row">
              <span class="print-note-icon">${icon}</span>
              <span class="print-note-text">${esc(entry.text || (entry.noteType === "break" ? "Pause" : "Ansage"))}</span>
            </div>`);
        } else if (song) {
          songNumber++;
          const subBits = [
            song.composer, song.performer,
            song.bpm ? `BPM ${esc(song.bpm)}` : "",
            song.key || "",
            song.duration || "",
          ].filter(Boolean).map(esc).join(" · ");
          parts.push(`
            <div class="print-song-row">
              <span class="print-song-num">${songNumber}</span>
              <div class="print-song-info">
                <div class="print-song-title">${esc(song.title)}</div>
                ${subBits ? `<div class="print-song-sub">${subBits}</div>` : ""}
              </div>
            </div>`);
        } else {
          songNumber++;
          parts.push(`<div class="print-song-row"><span class="print-song-num">${songNumber}</span><div class="print-song-info"><div class="print-song-title">(Song gelöscht)</div></div></div>`);
        }
        if (entry.transitionToNext) {
          parts.push(`<div class="print-transition">↓ attacca</div>`);
        }
        return parts.join("");
      }).join("");

      previewArea.innerHTML = `
        <div id="setlistPrintArea">
          <div class="print-title">${esc(sl.name)}</div>
          <div class="print-meta">${[sl.venue, sl.eventDate ? new Date(sl.eventDate).toLocaleDateString("de-DE") : ""].filter(Boolean).map(esc).join(" · ")}</div>
          <div class="print-song-list${songNumber > 14 ? " print-two-col" : ""}">${rowsHtml}</div>
        </div>
      `;

      // Tell the user up front how the PDF will be laid out.
      try {
        const plan = planPdf(sl);
        if (plan) {
          const { L } = plan;
          const pages = L.pages.length;
          pdfHint.textContent = `PDF-Layout: DIN A4, ${pages === 1 ? "1 Seite" : pages + " Seiten"}, ${L.cols === 1 ? "einspaltig" : "zweispaltig"}, Schriftgröße ${Math.round(L.s * 100)} %`;
        } else {
          pdfHint.textContent = "";
        }
      } catch (e) {
        pdfHint.textContent = "";
      }
    }

    // Builds a genuine, standalone PDF (not just "print to PDF") using
    // jsPDF's text/line drawing directly, mirroring the on-screen layout
    // (amber song numbers, block dividers, attacca arrows) so it can be
    // archived in the Ablage and reopened later without regenerating.
    //
    // Layout goal: the whole setlist readable on ONE A4 page. The engine
    // tries, in order:
    //   1. one column, font scale from large (1.35) down to 1.0
    //   2. two columns, font scale from 1.1 down to 0.7
    //   3. fallback: two columns at 0.85, flowing onto further pages
    // and takes the first variant that fits on a single page.
    const PDF_AMBER = [230, 168, 74];      // = --accent (#e6a84a)
    const PDF_AMBER_DARK = [176, 121, 38]; // small amber text, readable on white
    const PT = 0.3528;                     // 1pt in mm
    const A4_W = 210, A4_H = 297;
    const PDF_MARGIN_X = 14, PDF_TOP = 15, PDF_BOTTOM = A4_H - 16, PDF_COL_GAP = 9;

    // jsPDF's built-in Helvetica only covers WinAnsi (Latin-1 + a few
    // typographic chars). Anything else (emoji, arrows, CJK) would render
    // as garbage, so strip it before drawing.
    const WINANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
    function pdfSafe(str) {
      return Array.from(String(str || "")).filter((ch) => {
        const c = ch.codePointAt(0);
        return (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || WINANSI_EXTRA.includes(ch);
      }).join("").replace(/\s+/g, " ").trim();
    }

    // "3:45" / "03:45" / "1:02:30" / "4" (minutes) → seconds, else null
    function parseDurationSec(str) {
      const t = String(str || "").trim();
      if (!t) return null;
      if (/^\d+$/.test(t)) return parseInt(t, 10) * 60;
      const m = t.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
      if (!m) return null;
      return m[3] !== undefined
        ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3])
        : (+m[1]) * 60 + (+m[2]);
    }

    function buildPdfItems(sl) {
      const items = [];
      let num = 0;
      let totalSec = 0, allDurations = true;
      sl.entries.forEach((entry) => {
        // Block divider sits BEFORE this entry — the entry itself is still
        // rendered right after it (previously the song got skipped here).
        if (entry.blockLabel) items.push({ kind: "block", label: pdfSafe(entry.blockLabel).toUpperCase() });
        if (entry.type === "note") {
          const isBreak = entry.noteType === "break";
          items.push({
            kind: "note",
            prefix: isBreak ? "Pause" : "Ansage",
            text: pdfSafe(entry.text),
            attacca: !!entry.transitionToNext,
          });
          return;
        }
        num++;
        const song = findSong(entry.songId);
        if (song) {
          const sec = parseDurationSec(song.duration);
          if (sec == null) allDurations = false; else totalSec += sec;
        } else {
          allDurations = false;
        }
        // Technical values first (most useful on stage), names after — if
        // the line gets truncated in narrow columns, BPM/key survive.
        const sub = song ? [
          song.key || "",
          song.bpm ? `${song.bpm} BPM` : "",
          song.duration || "",
          song.performer || "",
          song.composer || "",
        ].map(pdfSafe).filter(Boolean).join("  ·  ") : "";
        items.push({
          kind: "song",
          num,
          title: song ? (pdfSafe(song.title) || "(ohne Titel)") : "(Song gelöscht)",
          sub,
          attacca: !!entry.transitionToNext,
        });
      });
      return { items, songCount: num, totalSec: allDurations && num > 0 ? totalSec : null };
    }

    // Truncate a single line to maxW (mm) with an ellipsis, using the
    // doc's CURRENT font settings for measurement.
    function fitLine(doc, text, maxW) {
      if (doc.getTextWidth(text) <= maxW) return text;
      let t = text;
      while (t.length > 1 && doc.getTextWidth(t + "…") > maxW) t = t.slice(0, -1);
      return t.trimEnd() + "…";
    }

    // Font sizes / spacings for a given scale factor s.
    function pdfMetrics(s) {
      return {
        numPt: 17 * s,
        titlePt: 13.5 * s,
        subPt: 8 * s,
        notePt: 10 * s,
        blockPt: 8.5 * s,
        attPt: 7.5 * s,
        numW: 10 * s,
        gap: 3.2 * s,
        padY: 1.7 * s,
      };
    }

    // Height of one item (mm) + the pre-wrapped text lines it will draw.
    function measurePdfItem(doc, item, m, colW) {
      const textW = colW - m.numW - m.gap;
      if (item.kind === "block") {
        return { h: 3 * m.blockPt / 8.5 + m.blockPt * PT * 1.2 + 2.2 };
      }
      const attH = item.attacca ? m.attPt * PT * 1.55 : 0;
      if (item.kind === "note") {
        doc.setFont("helvetica", "italic");
        doc.setFontSize(m.notePt);
        return { h: m.padY * 2 * 0.8 + m.notePt * PT * 1.2 + attH };
      }
      // song
      doc.setFont("helvetica", "bold");
      doc.setFontSize(m.titlePt);
      let lines = doc.splitTextToSize(item.title, textW);
      if (lines.length > 2) lines = [lines[0], fitLine(doc, lines.slice(1).join(" "), textW)];
      const titleLH = m.titlePt * PT * 1.18;
      const subH = item.sub ? m.subPt * PT * 1.45 : 0;
      return { h: m.padY * 2 + titleLH * lines.length + subH + attH, lines };
    }

    function pdfHeaderHeight(doc, sl, first) {
      if (!first) return 9;
      doc.setFont("helvetica", "bold");
      doc.setFontSize(22);
      const tl = doc.splitTextToSize(pdfSafe(sl.name) || "Setlist", A4_W - 2 * PDF_MARGIN_X).slice(0, 2);
      const hasMeta = !!(sl.venue || sl.eventDate);
      return tl.length * 22 * PT * 1.15 + (hasMeta ? 6 : 0) + 6;
    }

    // Lays out all items for scale s and column count; returns placements
    // per page (no drawing yet) so we can try variants cheaply.
    function layoutPdf(doc, sl, items, s, cols) {
      const m = pdfMetrics(s);
      const colW = (A4_W - 2 * PDF_MARGIN_X - (cols - 1) * PDF_COL_GAP) / cols;
      const measured = items.map((it) => measurePdfItem(doc, it, m, colW));
      const pages = [];
      let page, col, y, colTop;
      const newPage = () => {
        colTop = PDF_TOP + pdfHeaderHeight(doc, sl, pages.length === 0);
        page = { placed: [], colTop };
        pages.push(page);
        col = 0; y = colTop;
      };
      newPage();
      items.forEach((it, i) => {
        let need = measured[i].h;
        // keep a block divider together with the entry that follows it
        if (it.kind === "block" && measured[i + 1]) need += measured[i + 1].h;
        if (y + need > PDF_BOTTOM && y > colTop + 0.01) {
          if (col < cols - 1) { col++; y = colTop; } else newPage();
        }
        const prev = page.placed[page.placed.length - 1];
        const sameCol = prev && prev.col === col;
        page.placed.push({
          item: it, meas: measured[i], col, y,
          x: PDF_MARGIN_X + col * (colW + PDF_COL_GAP),
          // hairline between consecutive entries, not after a divider
          sep: sameCol && prev.item.kind !== "block" && it.kind !== "block",
        });
        y += measured[i].h;
      });
      return { pages, s, cols, colW, m };
    }

    function choosePdfLayout(doc, sl, items) {
      for (let s = 1.35; s >= 0.999; s -= 0.05) {
        const L = layoutPdf(doc, sl, items, s, 1);
        if (L.pages.length === 1) return L;
      }
      for (let s = 1.1; s >= 0.699; s -= 0.05) {
        const L = layoutPdf(doc, sl, items, s, 2);
        if (L.pages.length === 1) return L;
      }
      return layoutPdf(doc, sl, items, 0.85, 2);
    }

    function drawAttaccaArrow(doc, x, y, size) {
      // small downward arrow drawn as lines (no "↓" glyph in Helvetica)
      doc.setDrawColor(...PDF_AMBER_DARK);
      doc.setLineWidth(0.35);
      doc.line(x, y - size, x, y);
      doc.line(x - size * 0.35, y - size * 0.4, x, y);
      doc.line(x + size * 0.35, y - size * 0.4, x, y);
    }

    function drawPdfItem(doc, p, L) {
      const { item, meas, x, y } = p;
      const { m, colW } = L;
      const textX = x + m.numW + m.gap;

      if (p.sep) {
        doc.setDrawColor(225);
        doc.setLineWidth(0.2);
        doc.line(textX, y, x + colW, y);
      }

      if (item.kind === "block") {
        const by = y + 3 * m.blockPt / 8.5 + m.blockPt * PT * 0.85;
        doc.setFont("helvetica", "bold");
        doc.setFontSize(m.blockPt);
        doc.setCharSpace(0.4 * m.blockPt / 8.5);
        const label = fitLine(doc, item.label, colW - 16);
        const w = doc.getTextWidth(label) + label.length * 0.4 * m.blockPt / 8.5;
        const cx = x + colW / 2;
        doc.setTextColor(...PDF_AMBER_DARK);
        doc.text(label, cx - w / 2, by);
        doc.setCharSpace(0);
        doc.setDrawColor(...PDF_AMBER);
        doc.setLineWidth(0.5);
        const ly = by - m.blockPt * PT * 0.32;
        doc.line(x, ly, cx - w / 2 - 2.5, ly);
        doc.line(cx + w / 2 + 2.5, ly, x + colW, ly);
        return;
      }

      let cy;
      if (item.kind === "note") {
        doc.setFont("helvetica", "italic");
        doc.setFontSize(m.notePt);
        cy = y + m.padY * 0.8 + m.notePt * PT * 0.9;
        doc.setTextColor(95);
        const prefix = item.prefix + (item.text ? ": " : "");
        doc.setFont("helvetica", "bolditalic");
        doc.text(prefix, textX, cy);
        const pw = doc.getTextWidth(prefix);
        if (item.text) {
          doc.setFont("helvetica", "italic");
          doc.text(fitLine(doc, item.text, colW - m.numW - m.gap - pw), textX + pw, cy);
        }
        cy += m.padY * 0.8 + m.notePt * PT * 0.3;
      } else {
        const titleLH = m.titlePt * PT * 1.18;
        const base = y + m.padY + m.titlePt * PT * 0.88;
        // amber number, right-aligned in the number column
        doc.setFont("helvetica", "bold");
        doc.setFontSize(m.numPt);
        doc.setTextColor(...PDF_AMBER);
        doc.text(String(item.num), x + m.numW, base + m.numPt * PT * 0.08, { align: "right" });
        // title
        doc.setFontSize(m.titlePt);
        doc.setTextColor(15);
        meas.lines.forEach((ln, i) => doc.text(ln, textX, base + i * titleLH));
        cy = base + (meas.lines.length - 1) * titleLH;
        if (item.sub) {
          doc.setFont("helvetica", "normal");
          doc.setFontSize(m.subPt);
          doc.setTextColor(105);
          cy += m.subPt * PT * 1.45;
          doc.text(fitLine(doc, item.sub, colW - m.numW - m.gap), textX, cy);
        }
        cy += m.padY;
      }

      if (item.attacca) {
        doc.setFont("helvetica", "bold");
        doc.setFontSize(m.attPt);
        doc.setTextColor(...PDF_AMBER_DARK);
        const ay = cy + m.attPt * PT * 1.05;
        const sz = m.attPt * PT * 0.85;
        drawAttaccaArrow(doc, textX + sz * 0.4, ay, sz);
        doc.text("attacca", textX + sz * 0.4 + 2, ay);
      }
      doc.setTextColor(0);
    }

    function drawPdfHeader(doc, sl, pageIdx) {
      const w = A4_W - 2 * PDF_MARGIN_X;
      let y = PDF_TOP;
      if (pageIdx > 0) {
        doc.setFont("helvetica", "bold");
        doc.setFontSize(10);
        doc.setTextColor(90);
        doc.text(fitLine(doc, (pdfSafe(sl.name) || "Setlist") + "  (Fortsetzung)", w), PDF_MARGIN_X, y + 3);
        doc.setDrawColor(...PDF_AMBER);
        doc.setLineWidth(0.5);
        doc.line(PDF_MARGIN_X, y + 5.5, A4_W - PDF_MARGIN_X, y + 5.5);
        doc.setTextColor(0);
        return;
      }
      doc.setFont("helvetica", "bold");
      doc.setFontSize(22);
      doc.setTextColor(10);
      const tl = doc.splitTextToSize(pdfSafe(sl.name) || "Setlist", w).slice(0, 2);
      tl.forEach((ln, i) => doc.text(ln, PDF_MARGIN_X, y + 22 * PT * 0.85 + i * 22 * PT * 1.15));
      y += tl.length * 22 * PT * 1.15;
      const meta = [pdfSafe(sl.venue), sl.eventDate ? new Date(sl.eventDate).toLocaleDateString("de-DE") : ""].filter(Boolean).join("   ·   ");
      if (meta) {
        doc.setFont("helvetica", "normal");
        doc.setFontSize(10);
        doc.setTextColor(95);
        doc.text(fitLine(doc, meta, w), PDF_MARGIN_X, y + 3.5);
        y += 6;
      }
      doc.setDrawColor(...PDF_AMBER);
      doc.setLineWidth(0.8);
      doc.line(PDF_MARGIN_X, y + 1.5, A4_W - PDF_MARGIN_X, y + 1.5);
      doc.setTextColor(0);
    }

    function drawPdfFooter(doc, info, pageIdx, pageCount) {
      const y = A4_H - 9;
      doc.setFont("helvetica", "normal");
      doc.setFontSize(7.5);
      doc.setTextColor(140);
      const bits = [`${info.songCount} Song${info.songCount === 1 ? "" : "s"}`];
      if (info.totalSec != null) {
        const h = Math.floor(info.totalSec / 3600);
        const mi = Math.floor((info.totalSec % 3600) / 60);
        const se = info.totalSec % 60;
        bits.push("Spielzeit " + (h ? `${h}:${String(mi).padStart(2, "0")}:${String(se).padStart(2, "0")} h` : `${mi}:${String(se).padStart(2, "0")} min`));
      }
      doc.text("SongBase  ·  " + bits.join("  ·  "), PDF_MARGIN_X, y);
      if (pageCount > 1) doc.text(`Seite ${pageIdx + 1} / ${pageCount}`, A4_W - PDF_MARGIN_X, y, { align: "right" });
      doc.setTextColor(0);
    }

    // Used by both the PDF export and the little layout hint in the view.
    function planPdf(sl) {
      if (!window.jspdf) return null;
      const { jsPDF } = window.jspdf;
      const doc = new jsPDF({ unit: "mm", format: "a4" });
      const info = buildPdfItems(sl);
      const L = choosePdfLayout(doc, sl, info.items);
      return { doc, info, L };
    }

    function buildPrintPdfBlob(sl) {
      const plan = planPdf(sl);
      if (!plan) return null;
      const { doc, info, L } = plan;
      doc.setProperties({ title: `Setlist – ${pdfSafe(sl.name)}`, creator: "SongBase" });
      L.pages.forEach((page, pi) => {
        if (pi > 0) doc.addPage();
        drawPdfHeader(doc, sl, pi);
        if (L.cols === 2) {
          // thin divider between the two columns
          const lastY = Math.max(...page.placed.map((p) => p.y + p.meas.h), page.colTop);
          const mx = PDF_MARGIN_X + L.colW + PDF_COL_GAP / 2;
          if (page.placed.some((p) => p.col === 1)) {
            doc.setDrawColor(215);
            doc.setLineWidth(0.25);
            doc.line(mx, page.colTop + 1, mx, lastY - 1);
          }
        }
        page.placed.forEach((p) => drawPdfItem(doc, p, L));
        drawPdfFooter(doc, info, pi, L.pages.length);
      });
      return doc.output("blob");
    }

    archiveBtn.addEventListener("click", () => {
      if (!currentSl) return;
      const blob = buildPrintPdfBlob(currentSl);
      if (!blob) {
        showBanner("PDF-Bibliothek konnte nicht geladen werden (Internetverbindung nötig beim ersten Mal).", "error");
        return;
      }
      const filename = `setlist-${(currentSl.name || "setlist").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.pdf`;
      saveExport("pdf", `Setlist-Druck: ${currentSl.name}`, filename, blob).then(() => {
        showBanner("In der Ablage gespeichert.", "ok");
      });
    });

    select.addEventListener("change", renderSelected);
    renderSelected();
    return wrap;
  }

  window.__views.renderSetlistPrint = renderSetlistPrint;
})();

// ============================================================
// Ablage — persisted copies of generated exports (GEMA-CSV, annotated
// song-PDFs, printed setlist PDFs), browsable/downloadable/deletable later.
// ============================================================
(() => {
  const { state, esc, idbDelete, loadAll, render, showBanner, openPdfViewer, icon, showConfirm } = window.__setlistApp;

  function formatDate(ts) {
    return new Date(ts).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  // Simple read-only text preview for CSV exports (raw content, monospace,
  // scrollable) — reuses the app's existing modal look.
  function openCsvViewer(blob, title) {
    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop pdf-viewer-backdrop";
    backdrop.innerHTML = `
      <div class="pdf-viewer">
        <div class="pdf-viewer-header">
          <span class="pdf-viewer-title">${esc(title)}</span>
          <button class="btn btn-ghost btn-icon" id="closeCsvViewerBtn" aria-label="Schließen">${icon("x")}</button>
        </div>
        <div class="csv-preview-area"><pre id="csvPreviewText">Wird geladen…</pre></div>
      </div>
    `;
    document.body.appendChild(backdrop);
    blob.text().then((text) => {
      backdrop.querySelector("#csvPreviewText").textContent = text.replace(/^\uFEFF/, "");
    }).catch(() => {
      backdrop.querySelector("#csvPreviewText").textContent = "Vorschau konnte nicht geladen werden.";
    });
    function close() { backdrop.remove(); }
    backdrop.querySelector("#closeCsvViewerBtn").addEventListener("click", close);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
  }

  function openExport(exp) {
    if (exp.type === "pdf") openPdfViewer(exp.blob, exp.label);
    else openCsvViewer(exp.blob, exp.label);
  }

  function renderStorage() {
    const wrap = document.createElement("div");
    const header = document.createElement("div");
    header.className = "view-header";
    header.innerHTML = `<h1>Ablage / Exporte</h1>`;
    wrap.appendChild(header);

    if (state.exports.length === 0) {
      wrap.innerHTML += `<div class="empty-state card"><div class="emoji">${icon("archive")}</div><p>Noch keine gespeicherten Exporte. GEMA-CSVs, gedruckte Setlisten und exportierte Songtexte landen hier, sobald du sie über "In Ablage speichern" sicherst.</p></div>`;
      return wrap;
    }

    const list = document.createElement("div");
    list.className = "song-list";
    state.exports.forEach((exp) => {
      const row = document.createElement("div");
      row.className = "song-row";
      const typeIcon = exp.type === "pdf" ? icon("file") : icon("table");
      row.innerHTML = `
        <div class="song-main clickable">
          <div class="song-title">${typeIcon} ${esc(exp.label)}</div>
          <div class="song-sub">${esc(exp.filename)} · ${formatDate(exp.createdAt)}</div>
        </div>
      `;
      row.querySelector(".song-main").addEventListener("click", () => openExport(exp));
      const actions = document.createElement("div");
      actions.className = "song-actions";
      const viewBtn = document.createElement("button");
      viewBtn.className = "btn btn-ghost btn-icon";
      viewBtn.innerHTML = icon("eye");
      viewBtn.title = "Vorschau";
      viewBtn.setAttribute("aria-label", "Vorschau öffnen");
      viewBtn.addEventListener("click", () => openExport(exp));
      // Real, visible download link — not a JS-synthesized click.
      const dlLink = document.createElement("a");
      dlLink.className = "btn btn-ghost";
      dlLink.innerHTML = icon("download") + " Herunterladen";
      dlLink.href = URL.createObjectURL(exp.blob);
      dlLink.setAttribute("download", exp.filename);
      const delBtn = document.createElement("button");
      delBtn.className = "btn btn-ghost btn-icon";
      delBtn.innerHTML = icon("trash");
      delBtn.setAttribute("aria-label", "Löschen");
      delBtn.addEventListener("click", async () => {
        if (!(await showConfirm(`"${exp.label}" aus der Ablage löschen?`))) return;
        idbDelete("exports", exp.id).then(loadAll).then(render);
      });
      actions.appendChild(viewBtn);
      actions.appendChild(dlLink);
      actions.appendChild(delBtn);
      row.appendChild(actions);
      list.appendChild(row);
    });
    wrap.appendChild(list);
    return wrap;
  }

  window.__views.renderStorage = renderStorage;
})();

// ============================================================
// Settings — small persisted app-wide preferences (stored in
// localStorage; there's little enough here that a dedicated IndexedDB
// store isn't warranted) plus a data-management danger zone.
// ============================================================
(() => {
  const { esc, showBanner, idbGetAll, idbDelete, idbPut, loadAll, render, icon, showConfirm, getActiveUser } = window.__setlistApp;
  const SETTINGS_KEY = "songbase-settings";
  const LAST_BACKUP_KEY = "songbase-last-backup";
  const BACKUP_STORES = ["songs", "setlists", "annotations", "exports"];
  const BACKUP_FORMAT = "songbase-backup";

  // ---------------------------------------------------------
  // Backup / restore. One self-contained JSON file with every record of
  // the ACTIVE user's database. Blobs (song PDFs, Ablage files) can't go
  // into JSON directly, so they're stored as base64 and turned back into
  // real Blobs on import. Nothing leaves the device unless the user saves
  // or shares the file.
  // ---------------------------------------------------------
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",")[1] || "");
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  function base64ToBlob(b64, type) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: type || "application/octet-stream" });
  }
  async function encodeValue(v) {
    if (v instanceof Blob) return { __sbBlob: true, type: v.type || "", data: await blobToBase64(v) };
    if (Array.isArray(v)) { const out = []; for (const x of v) out.push(await encodeValue(x)); return out; }
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v)) out[k] = await encodeValue(v[k]);
      return out;
    }
    return v;
  }
  function decodeValue(v) {
    if (Array.isArray(v)) return v.map(decodeValue);
    if (v && typeof v === "object") {
      if (v.__sbBlob) return base64ToBlob(v.data || "", v.type);
      const out = {};
      for (const k of Object.keys(v)) out[k] = decodeValue(v[k]);
      return out;
    }
    return v;
  }
  function formatBytes(n) {
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + " KB";
    return (n / 1024 / 1024).toFixed(1).replace(".", ",") + " MB";
  }

  async function buildBackupBlob() {
    const stores = {};
    for (const name of BACKUP_STORES) {
      const all = await idbGetAll(name);
      stores[name] = await encodeValue(all);
    }
    let settings = null;
    try { settings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null"); } catch {}
    const user = getActiveUser();
    const payload = {
      format: BACKUP_FORMAT,
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      userName: user ? user.name : null,
      counts: Object.fromEntries(BACKUP_STORES.map((n) => [n, stores[n].length])),
      settings,
      stores,
    };
    return new Blob([JSON.stringify(payload)], { type: "application/json" });
  }

  async function restoreBackup(payload, mode) {
    if (mode === "replace") {
      for (const name of BACKUP_STORES) {
        const all = await idbGetAll(name);
        for (const rec of all) await idbDelete(name, rec.id);
      }
    }
    let n = 0;
    for (const name of BACKUP_STORES) {
      const recs = (payload.stores && payload.stores[name]) || [];
      for (const raw of recs) {
        const rec = decodeValue(raw);
        if (!rec || rec.id == null) continue;
        await idbPut(name, rec);
        n++;
      }
    }
    if (mode === "replace" && payload.settings && typeof payload.settings === "object") {
      try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(payload.settings)); } catch {}
    }
    await loadAll();
    return n;
  }

  // Three-way choice (replace / merge / cancel) — showConfirm only does two.
  function askRestoreMode(payload) {
    const c = payload.counts || {};
    const when = payload.createdAt ? new Date(payload.createdAt).toLocaleString("de-DE") : "unbekannt";
    return new Promise((resolve) => {
      const backdrop = document.createElement("div");
      backdrop.className = "modal-backdrop";
      backdrop.innerHTML = `
        <div class="modal">
          <h2>Sicherung einlesen</h2>
          <p class="settings-hint" style="margin-top:0">
            Erstellt: <b>${esc(when)}</b>${payload.userName ? ` · Benutzer: <b>${esc(payload.userName)}</b>` : ""}<br>
            ${c.songs ?? 0} Songs · ${c.setlists ?? 0} Setlisten · ${c.annotations ?? 0} Notizseiten · ${c.exports ?? 0} Ablage-Dateien
          </p>
          <p class="settings-hint"><b>Ersetzen:</b> Alle aktuellen Daten dieses Benutzers werden gelöscht und durch die Sicherung ersetzt.<br>
          <b>Ergänzen:</b> Die Sicherung wird dazugeladen. Einträge, die es schon gibt (gleiche ID), werden mit dem Stand aus der Sicherung überschrieben, alles andere bleibt.</p>
          <div class="modal-actions" style="flex-wrap:wrap">
            <button class="btn btn-ghost" data-m="">Abbrechen</button>
            <button class="btn" data-m="merge">Ergänzen</button>
            <button class="btn btn-danger-solid" data-m="replace">Ersetzen</button>
          </div>
        </div>`;
      document.body.appendChild(backdrop);
      const close = (m) => { backdrop.remove(); resolve(m || null); };
      backdrop.querySelectorAll("[data-m]").forEach((b) => b.addEventListener("click", () => close(b.dataset.m)));
      backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(null); });
    });
  }

  function backupCard() {
    const card = document.createElement("div");
    card.className = "card";
    card.style.marginBottom = "14px";
    let last = null;
    try { last = localStorage.getItem(LAST_BACKUP_KEY); } catch {}
    const user = getActiveUser();
    card.innerHTML = `
      <h3 class="gema-section-title" style="margin-top:0">Datensicherung</h3>
      <p class="settings-hint">Exportiert alle Songs (inkl. Songtext-PDFs und selbst geschriebener Texte), Setlisten, Stift-Notizen und die Ablage${user ? ` des Benutzers <b>${esc(user.name)}</b>` : ""} in eine einzige Datei. Damit lassen sich die Daten sichern oder auf ein anderes Gerät übertragen.</p>
      <p class="settings-hint" id="lastBackupLine">${last ? "Letzte Sicherung: " + esc(new Date(last).toLocaleString("de-DE")) : "Noch keine Sicherung erstellt."}</p>
      <div class="bulk-actions" id="backupActions">
        <button type="button" class="btn btn-primary" id="createBackupBtn">${icon("download")} Sicherung erstellen</button>
        <label class="file-drop" id="restoreDrop">
          <span id="restoreDropText">${icon("archive")} Sicherung einlesen …</span>
          <input type="file" id="restoreInput" accept=".json,application/json">
        </label>
      </div>
      <div id="backupResult" style="margin-top:10px"></div>
    `;

    const createBtn = card.querySelector("#createBackupBtn");
    const result = card.querySelector("#backupResult");
    let lastUrl = null;
    createBtn.addEventListener("click", async () => {
      createBtn.disabled = true;
      createBtn.innerHTML = `${icon("download")} Wird erstellt …`;
      result.innerHTML = "";
      try {
        const blob = await buildBackupBlob();
        const d = new Date();
        const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
        const userSlug = (user && user.name ? user.name : "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        const filename = `songbase-sicherung${userSlug ? "-" + userSlug : ""}_${stamp}.json`;
        if (lastUrl) URL.revokeObjectURL(lastUrl);
        lastUrl = URL.createObjectURL(blob);
        // Real, visible download link (no synthetic clicks — see CLAUDE.md).
        result.innerHTML = `
          <p class="settings-hint" style="margin-top:0">Sicherung fertig (${formatBytes(blob.size)}). Jetzt speichern:</p>
          <div class="bulk-actions">
            <a class="btn btn-primary" href="${lastUrl}" download="${esc(filename)}">${icon("download")} ${esc(filename)}</a>
          </div>`;
        const file = new File([blob], filename, { type: "application/json" });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          const shareBtn = document.createElement("button");
          shareBtn.type = "button";
          shareBtn.className = "btn";
          shareBtn.textContent = "Teilen / in Cloud speichern …";
          shareBtn.addEventListener("click", () => {
            navigator.share({ files: [file], title: "SongBase-Sicherung" }).catch(() => {});
          });
          result.querySelector(".bulk-actions").appendChild(shareBtn);
        }
        result.querySelector("a").addEventListener("click", () => {
          try { localStorage.setItem(LAST_BACKUP_KEY, new Date().toISOString()); } catch {}
          card.querySelector("#lastBackupLine").textContent = "Letzte Sicherung: " + new Date().toLocaleString("de-DE");
        });
      } catch (err) {
        showBanner("Sicherung fehlgeschlagen: " + err.message, "error");
      }
      createBtn.disabled = false;
      createBtn.innerHTML = `${icon("download")} Sicherung erstellen`;
    });

    const input = card.querySelector("#restoreInput");
    const dropText = card.querySelector("#restoreDropText");
    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      input.value = "";
      if (!file) return;
      let payload;
      try {
        payload = JSON.parse(await file.text());
      } catch {
        showBanner("Die Datei ist keine gültige SongBase-Sicherung.", "error");
        return;
      }
      if (!payload || payload.format !== BACKUP_FORMAT || !payload.stores) {
        showBanner("Die Datei ist keine SongBase-Sicherung.", "error");
        return;
      }
      const mode = await askRestoreMode(payload);
      if (!mode) return;
      if (mode === "replace" && !(await showConfirm("Alle aktuellen Daten dieses Benutzers werden durch die Sicherung ersetzt. Fortfahren?", { confirmLabel: "Ersetzen" }))) return;
      dropText.textContent = "Wird eingelesen …";
      try {
        const n = await restoreBackup(payload, mode);
        showBanner(`Sicherung eingelesen: ${n} Einträge ${mode === "replace" ? "wiederhergestellt" : "ergänzt"}.`, "ok");
        window.__setlistApp.setView("library");
      } catch (err) {
        showBanner("Einlesen fehlgeschlagen: " + err.message, "error");
        dropText.innerHTML = `${icon("archive")} Sicherung einlesen …`;
      }
    });
    return card;
  }

  function loadSettings() {
    try {
      return { defaultInvert: true, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
    } catch { return { defaultInvert: true }; }
  }
  function saveSettings(s) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch {}
  }

  function renderSettings() {
    const wrap = document.createElement("div");
    const header = document.createElement("div");
    header.className = "view-header";
    header.innerHTML = `<h1>Einstellungen</h1>`;
    wrap.appendChild(header);

    const settings = loadSettings();

    const generalCard = document.createElement("div");
    generalCard.className = "card";
    generalCard.style.marginBottom = "14px";
    generalCard.innerHTML = `
      <h3 class="gema-section-title" style="margin-top:0">Bühnenmodus</h3>
      <label class="settings-checkbox-row">
        <input type="checkbox" id="defaultInvertCheckbox" ${settings.defaultInvert ? "checked" : ""}>
        PDF-Songtexte standardmäßig invertiert anzeigen
      </label>
      <p class="settings-hint">Schützt vor grellen weißen Hintergründen auf einer dunklen Bühne. Lässt sich im Bühnenmodus jederzeit pro Song umschalten.</p>
    `;
    wrap.appendChild(generalCard);
    generalCard.querySelector("#defaultInvertCheckbox").addEventListener("change", (e) => {
      settings.defaultInvert = e.target.checked;
      saveSettings(settings);
    });

    wrap.appendChild(backupCard());

    const dangerCard = document.createElement("div");
    dangerCard.className = "card";
    dangerCard.innerHTML = `
      <h3 class="gema-section-title" style="margin-top:0">Daten verwalten</h3>
      <p class="settings-hint">Alle Songs, Setlisten, Notizen und Exporte liegen ausschließlich lokal auf diesem Gerät.</p>
    `;
    const clearBtn = document.createElement("button");
    clearBtn.className = "btn btn-danger";
    clearBtn.innerHTML = icon("trash") + " Alle Daten löschen";
    clearBtn.addEventListener("click", async () => {
      if (!(await showConfirm("Wirklich ALLE Songs, Setlisten, Notizen und Exporte unwiderruflich löschen?"))) return;
      if (!(await showConfirm("Letzte Sicherheitsabfrage: Das kann nicht rückgängig gemacht werden. Fortfahren?"))) return;
      for (const store of ["songs", "setlists", "annotations", "exports"]) {
        const all = await idbGetAll(store);
        for (const rec of all) await idbDelete(store, rec.id);
      }
      await loadAll();
      showBanner("Alle Daten wurden gelöscht.", "ok");
      window.__setlistApp.setView("library");
    });
    dangerCard.appendChild(clearBtn);
    wrap.appendChild(dangerCard);

    return wrap;
  }

  window.__views.renderSettings = renderSettings;
  window.__setlistApp.loadSettings = loadSettings;
})();

// ============================================================
// App-Info — version, Impressum, Kontakt.
// ============================================================
(() => {
  // The build number is NOT kept here: it's the number in CACHE_NAME in
  // service-worker.js ("songbase-shell-v28" → Build 28). That number has
  // to be bumped with every upload anyway, so it is the one reliable
  // marker of which code is actually running on a device.
  const APP_VERSION = "2.2";
  const { esc, icon } = window.__setlistApp;

  function buildFromCacheName(name) {
    const m = String(name || "").match(/-v(\d+)\s*$/);
    return m ? parseInt(m[1], 10) : null;
  }

  // Build of the service worker currently controlling this page.
  function getInstalledBuild() {
    return new Promise((resolve) => {
      const ctrl = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (!ctrl || !window.MessageChannel) { resolve(null); return; }
      const ch = new MessageChannel();
      const t = setTimeout(() => resolve(null), 1500);
      ch.port1.onmessage = (e) => { clearTimeout(t); resolve(buildFromCacheName(e.data && e.data.cacheName)); };
      ctrl.postMessage("GET_VERSION", [ch.port2]);
    });
  }

  // Build of the service-worker.js currently online (bypassing all caches).
  async function getOnlineBuild() {
    try {
      const res = await fetch("service-worker.js?check=" + Date.now(), { cache: "no-store" });
      if (!res.ok) return null;
      const txt = await res.text();
      const m = txt.match(/CACHE_NAME\s*=\s*["']([^"']+)["']/);
      return m ? buildFromCacheName(m[1]) : null;
    } catch { return null; }
  }

  function renderAppInfo() {
    const wrap = document.createElement("div");
    const header = document.createElement("div");
    header.className = "view-header";
    header.innerHTML = `<h1>App-Info</h1>`;
    wrap.appendChild(header);

    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `
      <h3 class="gema-section-title" style="margin-top:0">SongBase</h3>
      <p class="settings-hint" id="appVersionLine">Version ${APP_VERSION} · Build … · Installierbare PWA, läuft vollständig offline</p>
      <p class="settings-hint" id="appUpdateLine">Prüfe, ob eine neuere Version online ist …</p>
      <div id="appUpdateActions"></div>

      <h3 class="gema-section-title">Impressum</h3>
      <p class="settings-hint">
        [Bitte hier deine Angaben eintragen: Name / Firma, Anschrift, ggf. Vertretungsberechtigte Person]<br>
        [Kontakt: Telefon, E-Mail]<br>
        [Falls gewerblich genutzt: Umsatzsteuer-ID, Handelsregistereintrag o. Ä.]
      </p>

      <h3 class="gema-section-title">Kontakt</h3>
      <p class="settings-hint">[Bitte hier eine Kontakt-E-Mail-Adresse eintragen]</p>
    `;
    wrap.appendChild(card);

    const versionLine = card.querySelector("#appVersionLine");
    const updateLine = card.querySelector("#appUpdateLine");
    const updateActions = card.querySelector("#appUpdateActions");

    Promise.all([getInstalledBuild(), navigator.onLine === false ? Promise.resolve(null) : getOnlineBuild()]).then(([installed, online]) => {
      versionLine.innerHTML = `Version ${esc(APP_VERSION)} · <b style="color:var(--accent)">Build ${installed != null ? installed : "–"}</b> · Installierbare PWA, läuft vollständig offline`;
      if (online == null) {
        updateLine.textContent = navigator.onLine === false
          ? "Offline – ob es eine neuere Version gibt, wird geprüft, sobald wieder Internet da ist."
          : "Online-Version konnte nicht abgefragt werden.";
        return;
      }
      if (installed == null) {
        updateLine.textContent = `Online verfügbar: Build ${online}. Die Offline-Installation ist auf diesem Gerät noch nicht aktiv – App einmal schließen und neu öffnen.`;
        return;
      }
      if (online <= installed) {
        updateLine.innerHTML = `${icon("check")} Aktuell – online ist ebenfalls Build ${online}.`;
        return;
      }
      updateLine.innerHTML = `Neuere Version online: <b>Build ${online}</b>.`;
      const btn = document.createElement("button");
      btn.className = "btn btn-primary";
      btn.textContent = "Jetzt aktualisieren";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Wird geladen …";
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          if (reg) await reg.update();
        } catch {}
        // The controllerchange handler reloads automatically once the new
        // worker takes over; this is the fallback if that doesn't happen.
        setTimeout(() => window.location.reload(), 4000);
      });
      updateActions.appendChild(btn);
    });
    return wrap;
  }

  window.__views.renderAppInfo = renderAppInfo;
})();

// ============================================================
// Stage mode — fullscreen performance view
// ============================================================
(() => {
  const { esc, findSetlist, findSong, touchSetlist, renderPdfInto, attachPdfZoomPan, idbGet, wrapPageForAnnotations, drawStrokesOnCanvas, icon, showBanner } = window.__setlistApp;
  const overlay = document.getElementById("stageOverlay");

  let currentSetlist = null;
  let currentIndex = 0;
  let bpmTimer = null;
  let renderToken = 0;
  let brightness = 1;
  let inverted = true; // default ON, per earlier requirement: white-background PDFs shouldn't blind performers
  let setlistPanelOpen = false;
  let bpmEnlarged = false;
  let metronomeOn = false;
  let metronomeVolume = 0.6;
  let audioCtx = null;

  function ensureAudioCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      audioCtx = new AC();
    }
    if (audioCtx.state === "suspended") audioCtx.resume();
    return audioCtx;
  }

  function playMetronomeClick() {
    const ctx = audioCtx;
    if (!ctx) return;
    const vol = Math.min(1, Math.max(0, metronomeVolume));
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "square";
    osc.frequency.value = 1400;
    const now = ctx.currentTime;
    // A linear decay (not exponential) is used deliberately: an exponential
    // ramp throws if either endpoint is exactly 0, which broke the click
    // whenever the volume slider was dragged all the way down.
    gain.gain.setValueAtTime(vol, now);
    gain.gain.linearRampToValueAtTime(0, now + 0.045);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.05);
  }

  // Counts song-type entries from `fromIndex` onward up to (but not
  // including) the next entry that has a block divider (blockLabel).
  // Returns null if there's no further block ahead.
  function nextBlockInfo(entries, fromIndex) {
    let count = 0;
    for (let i = fromIndex; i < entries.length; i++) {
      if (entries[i].blockLabel) {
        return { count, label: entries[i].blockLabel };
      }
      if (entries[i].type !== "note") count++;
    }
    return null;
  }

  function open(setlistId) {
    currentSetlist = findSetlist(setlistId);
    if (!currentSetlist || currentSetlist.entries.length === 0) return;
    touchSetlist(setlistId);
    currentIndex = 0;
    setlistPanelOpen = false;
    const settings = window.__setlistApp.loadSettings ? window.__setlistApp.loadSettings() : { defaultInvert: true };
    inverted = settings.defaultInvert !== false;
    overlay.hidden = false;
    if (overlay.requestFullscreen) {
      overlay.requestFullscreen().catch(() => {/* fullscreen optional, ignore if denied */});
    }
    renderStage();
  }

  function close() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    stopBpm();
    metronomeOn = false;
    bpmEnlarged = false;
    renderToken++; // cancel any in-flight PDF render
    overlay.hidden = true;
    overlay.innerHTML = "";
  }

  function stopBpm() {
    if (bpmTimer) { clearInterval(bpmTimer); bpmTimer = null; }
  }

  function startBpm(bpm) {
    stopBpm();
    const n = parseFloat(bpm);
    if (!n || n <= 0) return;
    const intervalMs = 60000 / n;
    bpmTimer = setInterval(() => {
      const dot = overlay.querySelector(".bpm-dot");
      if (dot) {
        dot.classList.remove("pulse");
        void dot.offsetWidth; // restart animation
        dot.classList.add("pulse");
      }
      if (metronomeOn) playMetronomeClick();
    }, intervalMs);
  }

  function renderSetlistPanelHtml() {
    if (!setlistPanelOpen) return "";
    const rows = currentSetlist.entries.map((entry, i) => {
      const isNote = entry.type === "note";
      const s = isNote ? null : findSong(entry.songId);
      const entryIcon = isNote ? (entry.noteType === "break" ? "⏸" : "🎤") : (i + 1);
      const title = isNote ? esc(entry.text || (entry.noteType === "break" ? "Pause" : "Ansage")) : (s ? esc(s.title) : "(Song gelöscht)");
      const meta = !isNote && s ? [s.bpm ? "BPM " + esc(s.bpm) : "", s.key ? esc(s.key) : ""].filter(Boolean).join(" · ") : "";
      const dividerHtml = entry.blockLabel
        ? `<div class="stage-panel-divider"><span>${esc(entry.blockLabel)}</span></div>`
        : "";
      const isCurrent = i === currentIndex;
      return `
        ${dividerHtml}
        <button class="stage-panel-row ${isCurrent ? "current" : ""} ${isNote ? "is-note" : ""}" data-jump-index="${i}" ${isCurrent ? 'data-current="true"' : ""}>
          ${isCurrent ? '<span class="stage-panel-current-mark">' + icon("play") + '</span>' : ""}
          <span class="stage-panel-index">${entryIcon}</span>
          <span class="stage-panel-title">${title}</span>
          <span class="stage-panel-meta mono">${meta}</span>
        </button>`;
    }).join("");
    return `
      <div class="stage-panel-backdrop" id="stagePanelBackdrop"></div>
      <div class="stage-setlist-panel" id="stageSetlistPanel">
        <div class="stage-panel-header">
          <span>Setlist · Schnellzugriff</span>
          <button class="btn btn-ghost btn-icon" id="closePanelBtn" aria-label="Schließen">${icon("x")}</button>
        </div>
        <div class="stage-panel-list">${rows}</div>
      </div>`;
  }

  function renderStage() {
    const entry = currentSetlist.entries[currentIndex];
    const isNote = entry.type === "note";
    const song = isNote ? null : findSong(entry.songId);
    renderToken++;
    const myToken = renderToken;

    const titleHtml = isNote
      ? (entry.noteType === "break" ? "⏸ Pause" : "🎤 Ansage")
      : (song ? esc(song.title) : "—");

    const blockInfo = nextBlockInfo(currentSetlist.entries, currentIndex + 1);
    const blockBadgeHtml = blockInfo
      ? `<span class="block-countdown">${blockInfo.count === 0 ? `→ nächster Block: „${esc(blockInfo.label)}“` : `→ noch ${blockInfo.count} bis „${esc(blockInfo.label)}“`}</span>`
      : "";

    overlay.innerHTML = `
      <div class="stage-topbar">
        <span class="bpm-dot ${bpmEnlarged ? "enlarged" : ""}"></span>
        <div class="stage-song-info">
          <b>${titleHtml}</b>
          ${!isNote && song?.bpm ? `<button type="button" class="bpm-display ${bpmEnlarged ? "enlarged" : ""}" id="bpmDisplay" title="Antippen zum Vergrößern/Verkleinern">${esc(song.bpm)} <span class="bpm-unit">BPM</span></button>` : ""}
          <span class="mono">${!isNote && song?.key ? esc(song.key) : ""}</span>
          <span>${currentIndex + 1} / ${currentSetlist.entries.length}</span>
          ${blockBadgeHtml}
        </div>
        <div class="stage-controls">
          ${!isNote && song?.bpm ? `
          <div class="metronome-wrap">
            <button class="btn btn-ghost btn-icon" id="metronomeBtn" aria-pressed="${metronomeOn}" title="${metronomeOn ? "Metronom stoppen" : "Metronom starten"}">${metronomeOn ? icon("pause") : icon("play")}</button>
            <input type="range" id="metronomeVolume" min="0" max="100" value="${Math.round(metronomeVolume * 100)}" title="Lautstärke">
          </div>` : ""}
          <label class="dimmer-wrap">Dimmer
            <input type="range" id="dimmerSlider" min="20" max="100" value="${Math.round(brightness * 100)}">
          </label>
          <button class="btn btn-ghost btn-icon" id="setlistToggleBtn" aria-pressed="${setlistPanelOpen}">${icon("list")} Setlist</button>
          <button class="btn btn-ghost btn-icon" id="invertBtn" aria-pressed="${inverted}">${inverted ? icon("sun") + " Invert an" : icon("moon") + " Invert aus"}</button>
          <button class="btn btn-ghost btn-icon" id="closeStageBtn" aria-label="Bühnenmodus verlassen">${icon("x")}</button>
        </div>
      </div>
      <div class="stage-pdf-area ${inverted ? "inverted" : ""}" id="pdfArea"><div class="pdf-zoom-inner" id="pdfZoomInner"></div></div>
      <div class="stage-nav">
        <button id="prevBtn" ${currentIndex === 0 ? "disabled" : ""}>← Zurück</button>
        <button id="nextBtn" ${currentIndex === currentSetlist.entries.length - 1 ? "disabled" : ""}>Weiter →</button>
      </div>
      ${renderSetlistPanelHtml()}
    `;

    const pdfArea = overlay.querySelector("#pdfArea");
    const pdfZoomInner = overlay.querySelector("#pdfZoomInner");
    attachPdfZoomPan(pdfArea, pdfZoomInner);

    if (isNote) {
      const icon = entry.noteType === "break" ? "⏸" : "🎤";
      pdfZoomInner.innerHTML = `
        <div class="stage-note-screen">
          <div class="stage-note-icon">${icon}</div>
          <div class="stage-note-text">${esc(entry.text || (entry.noteType === "break" ? "Pause" : "Ansage"))}</div>
        </div>`;
    } else if (song && song.pdfBlob) {
      renderPdfInto(song.pdfBlob, pdfZoomInner, () => myToken !== renderToken, (pageCanvas, pageNum) => {
        if (!song.id) return;
        const { annCanvas } = wrapPageForAnnotations(pageCanvas);
        annCanvas.classList.add("readonly");
        idbGet("annotations", `${song.id}:${pageNum}`).then((rec) => {
          if (myToken !== renderToken) return;
          drawStrokesOnCanvas(annCanvas, (rec && rec.strokes) || []);
        }).catch(() => {});
      });
    } else {
      pdfZoomInner.innerHTML = `<div class="stage-empty-pdf">${song ? "Kein PDF für diesen Song hinterlegt." : "Song wurde gelöscht."}${song?.notes ? "<br><br>" + esc(song.notes) : ""}</div>`;
    }

    overlay.querySelector("#closeStageBtn").addEventListener("click", close);
    overlay.querySelector("#prevBtn").addEventListener("click", () => { if (currentIndex > 0) { currentIndex--; renderStage(); } });
    overlay.querySelector("#nextBtn").addEventListener("click", () => { if (currentIndex < currentSetlist.entries.length - 1) { currentIndex++; renderStage(); } });
    overlay.querySelector("#invertBtn").addEventListener("click", () => { inverted = !inverted; renderStage(); });
    overlay.querySelector("#setlistToggleBtn").addEventListener("click", () => { setlistPanelOpen = !setlistPanelOpen; renderStage(); });
    overlay.querySelector("#dimmerSlider").addEventListener("input", (e) => {
      brightness = e.target.value / 100;
      overlay.style.filter = `brightness(${brightness})`;
    });
    overlay.style.filter = `brightness(${brightness})`;

    const bpmDisplayEl = overlay.querySelector("#bpmDisplay");
    const bpmDotEl = overlay.querySelector(".bpm-dot");
    function toggleBpmSize() {
      bpmEnlarged = !bpmEnlarged;
      if (bpmDisplayEl) bpmDisplayEl.classList.toggle("enlarged", bpmEnlarged);
      if (bpmDotEl) bpmDotEl.classList.toggle("enlarged", bpmEnlarged);
    }
    if (bpmDisplayEl) bpmDisplayEl.addEventListener("click", toggleBpmSize);
    if (bpmDisplayEl && bpmDotEl) {
      bpmDotEl.style.cursor = "pointer";
      bpmDotEl.addEventListener("click", toggleBpmSize);
    }
    const metronomeBtn = overlay.querySelector("#metronomeBtn");
    if (metronomeBtn) {
      metronomeBtn.addEventListener("click", () => {
        metronomeOn = !metronomeOn;
        if (metronomeOn) {
          const ctx = ensureAudioCtx();
          if (!ctx) {
            showBanner("Ton konnte nicht aktiviert werden (Browser unterstützt keine Web Audio API).", "error");
            metronomeOn = false;
            return;
          }
        }
        metronomeBtn.innerHTML = metronomeOn ? icon("pause") : icon("play");
        metronomeBtn.setAttribute("aria-pressed", String(metronomeOn));
        metronomeBtn.title = metronomeOn ? "Metronom stoppen" : "Metronom starten";
      });
    }
    const metronomeVolumeEl = overlay.querySelector("#metronomeVolume");
    if (metronomeVolumeEl) {
      metronomeVolumeEl.addEventListener("input", (e) => {
        metronomeVolume = e.target.value / 100;
      });
    }

    const panel = overlay.querySelector("#stageSetlistPanel");
    if (panel) {
      overlay.querySelector("#closePanelBtn").addEventListener("click", () => { setlistPanelOpen = false; renderStage(); });
      overlay.querySelector("#stagePanelBackdrop").addEventListener("click", () => { setlistPanelOpen = false; renderStage(); });
      panel.querySelectorAll(".stage-panel-row").forEach((btn) => {
        btn.addEventListener("click", () => {
          currentIndex = parseInt(btn.dataset.jumpIndex, 10);
          setlistPanelOpen = false;
          renderStage();
        });
      });
      const currentRow = panel.querySelector('[data-current="true"]');
      if (currentRow) currentRow.scrollIntoView({ block: "center" });
    }

    startBpm(song?.bpm);
  }

  document.addEventListener("keydown", (e) => {
    if (overlay.hidden) return;
    if (e.key === "ArrowRight") overlay.querySelector("#nextBtn")?.click();
    if (e.key === "ArrowLeft") overlay.querySelector("#prevBtn")?.click();
    if (e.key === "Escape") close();
  });

  window.__stage = { open, close };
})();

// ============================================================
// Service worker registration + "Install app" prompt
// ============================================================
(() => {
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("service-worker.js", { updateViaCache: "none" }).then((reg) => {
        // Installed PWAs are often just resumed from the background (no new
        // page load), so the browser never checks for an update by itself.
        // Check on start, whenever the app comes back to the foreground,
        // and every 30 minutes while open.
        const check = () => reg.update().catch(() => {});
        check();
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") check();
        });
        setInterval(check, 30 * 60 * 1000);
        if (reg.waiting) reg.waiting.postMessage("SKIP_WAITING");
        reg.addEventListener("updatefound", () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener("statechange", () => {
            if (nw.state === "installed" && navigator.serviceWorker.controller) nw.postMessage("SKIP_WAITING");
          });
        });
      }).catch(() => {
        // Non-fatal: app still works, just without offline app-shell caching
        // (e.g. if served over plain http:// instead of https/localhost).
      });
    });

    // A new service worker took over → reload once so the new app.js/CSS
    // actually run. Not while stage mode is open (never interrupt a gig);
    // then the reload waits until the stage overlay is closed.
    let hadController = !!navigator.serviceWorker.controller;
    let reloadPending = false;
    const stageOpen = () => {
      const ov = document.querySelector(".stage-overlay");
      return ov && !ov.hidden;
    };
    const tryReload = () => {
      if (!reloadPending) return;
      if (stageOpen()) { setTimeout(tryReload, 5000); return; }
      reloadPending = false;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController) { hadController = true; return; } // first install, nothing to refresh
      reloadPending = true;
      tryReload();
    });
  }

  let deferredPrompt = null;
  const installBtn = document.getElementById("installBtn");

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.hidden = false;
  });

  installBtn.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    installBtn.hidden = true;
  });

  window.addEventListener("appinstalled", () => {
    installBtn.hidden = true;
  });
})();

// ============================================================
// Bootstrap
// ============================================================
(() => {
  const { loadAll, state, setView } = window.__setlistApp;
  // Routes through setView (fromHistory: true, so it doesn't push a
  // duplicate history entry) rather than calling render() directly, so the
  // topbar/side-menu "active" highlight is correctly set on first load too.
  loadAll().then(() => setView(state.view, { setlistId: state.currentSetlistId, fromHistory: true })).catch((err) => {
    window.__setlistApp.showBanner("Datenbank konnte nicht geladen werden: " + err.message, "error");
  });
})();
