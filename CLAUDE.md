# SongBase — Projektkontext für Claude Code

Dieses Dokument fasst zusammen, was du wissen musst, um an diesem Projekt
weiterzuarbeiten. Es ist über viele Chat-Sitzungen mit Claude entstanden;
dieses File ersetzt diesen Verlauf für den Einstieg in Claude Code.

## Was ist SongBase?

Eine installierbare Progressive Web App (PWA) für Musiker/Bands: Song-
Bibliothek mit PDF-Songtexten, Setlisten-Verwaltung, ein Bühnenmodus für
den Live-Auftritt, GEMA-Export (offizielles Formular "Musikfolge für eine
Einzelveranstaltung mit Live-Musik"), und Druckansichten. Zielgruppe: eine
Band, die auf einem Tablet/Smartphone auf der Bühne offline arbeitet.

**Kernprinzip: 100% clientseitig, kein Server, kein Build-Schritt.**
Alle Daten liegen in IndexedDB im Browser. Kein npm, kein Bundler, kein
Framework — reines HTML/CSS/JavaScript, direkt im Browser lauffähig.

## Dateien

```
index.html          HTML-Grundgerüst, Navigation, CDN-Script-Tags, Seitenmenü
styles.css           ~1370 Zeilen. Design-Tokens + alle Komponenten-Styles
app.js               ~2950 Zeilen. Komplette App-Logik (siehe Architektur unten)
manifest.json        PWA-Manifest
service-worker.js    Offline-Caching (App-Shell + CDN-Bibliotheken)
icons/               icon-192.png, icon-512.png (Logo: "SB" + Balken + Punkt)
README.md            Nutzer-/Betriebsdokumentation (Hosting, Funktionen)
```

## Architektur von app.js

Kein Modulsystem, keine Imports — der ganze Code läuft in einer Datei,
strukturiert als **Abfolge von IIFEs** (`(() => { ... })();`), jede
IIFE ist ein "Feature-Modul". Module kommunizieren über drei globale
Objekte, die absichtlich am `window` hängen:

- **`window.__setlistApp`** — geteilte Utilities: State, DB-Helfer
  (`idbPut`/`idbGet`/`idbGetAll`/`idbDelete`), `esc()` (HTML-Escaping),
  `showBanner()`, `icon()` (Icon-System, siehe unten), `showConfirm()`
  (Ersatz für `window.confirm()`), `openRowMenu()`, `openPdfViewer()`,
  `renderPdfInto()`, `attachPdfZoomPan()`, `saveExport()`, `setView()`,
  `loadSettings()`.
- **`window.__views`** — Render-Funktionen pro Ansicht: `renderLibrary`,
  `renderSetlists`, `renderSetlistEditor`, `renderGema`,
  `renderSetlistPrint`, `renderStorage`, `renderSettings`, `renderAppInfo`.
- **`window.__stage`** — `open(setlistId)` / `close()` für den
  Bühnenmodus-Vollbild-Overlay.

Die erste IIFE (ganz oben in app.js) ist der **Utils-Block**: IndexedDB-
Setup, `state`-Objekt, Migration alter Datenformate, das Icon-System, der
Bestätigungsdialog, das Zeilen-Menü. Jede spätere IIFE destructured sich
das, was sie braucht, aus `window.__setlistApp` — **Achtung bei neuen
lokalen Variablen namens `icon`**: das hat schon einmal die importierte
`icon()`-Funktion überschattet und eine Ansicht zum Absturz gebracht
(Bühnenmodus-Schnellzugriffspanel). Immer kurz grep'en, ob `icon` im
Scope schon anderweitig belegt ist, bevor man's als Variablennamen nimmt.

Grobe Reihenfolge der Module in app.js (per `grep "^// [A-Z]"` auffindbar):
Utils/DB → Router (inkl. Browser-History-Integration) → Bibliotheks-Ansicht
→ Setlisten-Übersicht → Setlist-Editor → PDF-Viewer-Modal (Stift/Radierer)
→ GEMA-Export → Setlist-Druckansicht → Ablage → Einstellungen → App-Info
→ Bühnenmodus → Service-Worker-Registrierung → Bootstrap.

## Datenmodell (IndexedDB, DB-Name `setlist-manager-db`, aktuell Version 3)

Object Stores: `songs`, `setlists`, `annotations`, `exports`.

**`songs`**: `{ id, title, composer, performer, bpm, key, duration, notes,
textAuthor, publisher, arranger, workNumber, readiness, pdfBlob, pdfName,
createdAt }`. `pdfBlob` ist ein echter `Blob` (IndexedDB kann das nativ
speichern). `readiness` ist `null | "green" | "yellow" | "red"` (Übungs-
Ampel, zyklisch per Klick im Setlist-Editor gesetzt).

**`setlists`**: `{ id, name, eventDate, venue, entries, gema, createdAt }`.
`entries` ist ein Array von `{ entryId, type, songId, transitionToNext,
blockLabel, noteType, text }` — `type` ist `"song"` oder `"note"` (Ansage/
Pause). `transitionToNext` markiert einen direkten Übergang ("attacca")
zum nächsten Eintrag, `blockLabel` fügt einen Block-Trenner **vor** diesem
Eintrag ein. Beide Markierungen hängen am Entry-Objekt, nicht an einer
Position — sie wandern beim Umsortieren automatisch mit. `gema` ist ein
Sub-Objekt mit den Feldern des offiziellen GEMA-Formulars (Veranstalter,
Veranstaltungsort, Kapelle — siehe `renderGema()` für die volle Liste).

**Wichtig — alte Datenformate**: Es gab zwei Migrationen (`songIds: []`
→ `entries: []`, sowie das Nachrüsten von `entries[].type`). Die Funktion
`migrateSetlist()` in der ersten IIFE macht das transparent beim Laden.
Wenn du das Datenmodell nochmal änderst, nach demselben Muster verfahren
(defensive Defaults beim Lesen, keine harten Breaking Changes).

**`annotations`**: `{ id: "<songId>:<pageNumber>", songId, page, strokes }`.
Stift-Notizen auf Songtext-PDFs, in normalisierten Koordinaten (0–1
relativ zur Seite) gespeichert, damit sie unabhängig von Zoomstufe/
Bildschirmgröße richtig sitzen. Nur in der Bibliotheks-PDF-Vorschau
editierbar; im Bühnenmodus nur lesend eingeblendet.

**`exports`**: `{ id, type: "csv"|"pdf", label, filename, blob,
createdAt }`. Die "Ablage" — generierte GEMA-CSVs und Setlist-Druck-PDFs,
persistiert zum späteren erneuten Herunterladen.

## Design-System

- Farben (CSS-Variablen in `styles.css`): `--bg-void: #0a0a0c` (nahezu
  Schwarz), `--accent: #e6a84a` (warmes Bühnenlicht-Amber). Dunkles,
  reduziertes "Backstage-Werkzeug"-Design, bewusst kein generischer
  Tech-Look.
- Typografie: Systemfonts (kein Web-Font-Download nötig, funktioniert
  garantiert offline). `--font-mono` für technische Werte (BPM, Tonart).
- **Icon-System**: Eigenes, minimalistisches SVG-Icon-Set in `ICON_PATHS`
  (erste IIFE), Feather/Lucide-artige Strichzeichnungen, 24×24 Viewbox,
  `stroke=currentColor`. Aufruf über `icon("name")` → gibt HTML-String
  zurück. **Keine Emoji mehr in der UI-Chrome** (Buttons, Menüs, Icons) —
  das war ein explizites Nutzer-Feedback ("Bibliothekszeichen/Papierkorb
  passen nicht zum Design"). Ausnahme: 🎤/⏸ für Ansage/Pause im
  Bühnenmodus und in der Druckansicht sind bewusst als expressive
  Inhalts-Symbole (nicht Chrome) erhalten geblieben.
- Logo: "SB"-Schriftzug + drei Balken abnehmender Breite (im Stil des
  Hamburger-Menü-Icons) + Lichtpunkt darüber + Balken darunter. Die
  App-Icons (`icons/*.png`) werden per Python/PIL generiert (nicht von
  Hand gemalt) — falls das Logo nochmal geändert wird, das Python-Snippet
  aus der Chat-Historie verwenden oder neu aufsetzen; wichtig ist, dass
  PNG und das ursprüngliche SVG-Mockup exakt gleich aussehen (das gab
  schon mal einen Bug: doppelte Card/Void-Ebene im PNG, die im SVG nicht
  existierte).

## Eingebundene CDN-Bibliotheken (bewusst gepinnte Versionen)

```
pdf.js  3.11.174   — PDF-Rendering (Songtexte, eigenes Rendering statt
                      nativer Browser-PDF-Viewer, da der in vielen
                      Android-WebViews fehlt)
jsPDF   2.5.1       — Export von Setlist-Druckansicht und annotierten
                      Songtext-PDFs
xlsx    0.18.5      — Massenupload-Excel-Vorlage (SheetJS)
```

**Lektion aus der Praxis**: Bei einer früheren jsPDF-Version (2.5.2) stellte
sich heraus, dass diese exakte Version auf cdnjs gar nicht existierte (404) —
das sah aus wie ein Lautstärke-/Verbindungsproblem, war aber ein simpler
Tippfehler in der Versionsnummer. **Vor dem Ändern einer CDN-URL immer
per `web_fetch` verifizieren, dass die Datei unter der exakten URL
tatsächlich lädt**, nicht nur raten.

Alle drei Bibliotheken sind zusätzlich im Service Worker (`CDN_FILES` in
`service-worker.js`) vorgecacht, damit sie nach dem ersten Online-Laden
auch offline funktionieren.

## Bekannte Bugs, die schon gefixt wurden (nicht wiederholen)

1. **Pinch-Zoom-Formel**: Die ursprüngliche Zwei-Finger-Zoom-Logik
   berücksichtigte nur die Fingerspreizung (Distanzänderung), nicht die
   reine Bewegung des Mittelpunkts — dadurch funktionierte Verschieben
   mit zwei Fingern nicht, nur Zoomen. Fix: `lastCenter`/`pinchCenter`
   zwischen den Frames tracken und die Positionsänderung zusätzlich als
   Pan anwenden (siehe `attachPdfZoomPan()` und die Touch-Routing-Logik
   im PDF-Viewer-Modal).
2. **Metronom-Lautstärke bei 0**: `exponentialRampToValueAtTime()` wirft
   einen Fehler, sobald einer der beiden Werte exakt 0 ist — brach den
   Klick-Ton, sobald der Lautstärkeregler ganz nach unten gezogen wurde.
   Fix: linearer statt exponentieller Ausklinge-Ramp.
3. **Drag-Reorder vs. Scroll**: Long-Press-Verschieben war ursprünglich
   auf der ganzen Zeile aktiv, wodurch der Browser parallel eine
   Scroll-Geste startete. Fix: Der Long-Press-Trigger sitzt jetzt
   ausschließlich auf dem Greif-Punkt (`.drag-handle`, hat
   `touch-action: none` in CSS); der Rest der Zeile bleibt normal
   scrollbar.
4. **`[hidden]`-Attribut vs. CSS-Spezifität**: Der Bühnenmodus-Overlay
   blieb sichtbar, obwohl `hidden` gesetzt war, weil eine spätere
   Klassen-Regel (`.stage-overlay { display: flex }`) bei gleicher
   Spezifität gewann. Fix: globale Regel `[hidden] { display: none
   !important; }` ganz oben in `styles.css`.
5. **Variablen-Shadowing**: Siehe oben — lokale `const icon = ...` in
   einer Zeilen-Render-Funktion überschattete die globale `icon()`-
   Funktion im selben Scope.

## UX-Konventionen (bitte beibehalten)

- **Kein `window.alert()` / `window.confirm()`** — beides wird in
  manchen sandboxed WebViews blockiert oder sieht nicht nach der App
  aus. Stattdessen: `showBanner()` für Meldungen, `showConfirm()` für
  Ja/Nein-Rückfragen (beide in `window.__setlistApp`).
- **Kein programmatisches `.click()` auf `<input type="file">`** —
  ebenfalls in manchen WebViews blockiert. Datei-Uploads laufen über ein
  `<label>`, das den `<input>` umschließt (natives Label/For-Verhalten
  öffnet den Picker, kein JS-Klick nötig).
- **Downloads über echte, sichtbare `<a href download>`-Links**, nicht
  über synthetisierte Klicks auf unsichtbare Anker — aus demselben Grund.
- **Zurück-Button**: Die App nutzt die Browser-History-API (`pushState`/
  `popstate`), damit der Hardware-/Geste-Zurück-Button erst durch die
  App-Ansichten navigiert, bevor er die App tatsächlich schließt. Siehe
  Router-IIFE (`closeAnyOpenOverlay()`, `history.replaceState`,
  `history.pushState`). Neue Overlays/Modals sollten idealerweise auch
  darüber schließbar sein — aktuell deckt `closeAnyOpenOverlay()` Seiten-
  menü, Bühnenmodus und alle `.modal-backdrop`/`.row-menu-backdrop`
  generisch ab.

## Setlist-PDF (Druckansicht → "Als PDF in Ablage speichern")

`buildPrintPdfBlob()` nutzt eine kleine Layout-Engine (`layoutPdf()` /
`choosePdfLayout()`): Ziel ist immer **eine DIN-A4-Seite**. Reihenfolge der
Versuche: einspaltig mit Schriftskala 1.35 → 1.0, dann zweispaltig 1.1 →
0.7, sonst zweispaltig 0.85 über mehrere Seiten. Songnummern, Block-Trenner
und "attacca" in Amber (#e6a84a). Text läuft durch `pdfSafe()`, weil die
jsPDF-Standardschrift nur WinAnsi kann (Emoji/Pfeile → Zeichensalat; der
attacca-Pfeil wird deshalb als Linie gezeichnet). Die Browser-Druckansicht
(`@media print`) nutzt ab 15 Songs ebenfalls zwei Spalten.

## Songtext-Editor (selbst geschriebene Texte statt PDF-Upload)

Eigene IIFE direkt nach der Bibliothek. Songs ohne hochgeladene PDF
bekommen `lyricsDoc: { html, fontSize, updatedAt }`; beim Speichern wird
daraus per jsPDF eine PDF mit **einer durchgehenden Seite** (A4-Breite,
Höhe = Textlänge, keine Seitenumbrüche) erzeugt und als ganz normales
`pdfBlob` abgelegt (`pdfLayout: "continuous"`; Bühnenmodus/Viewer/Notizen
unverändert). DIN-A4-Seiten entstehen **nur beim Export** (Viewer →
Exportieren): `buildLyricsPdf(..., { paged: true, withLayout: true })`,
Stift-Notizen werden per `strokesToPaged()` auf die passende Seite
umgerechnet. Alte mehrseitige Songtext-PDFs werden beim Laden einmalig per
`migrateLyricsLayout()` umgestellt (Notizen von Seite 2…n wandern mit). Neuer Song ohne PDF →
automatisch leeres Blatt. Formatierung: Fett/Kursiv/Unterstrichen,
Überschrift (`h2`), Akkordzeile (`pre`, Courier, Amber, Leerzeichen
bleiben), links/zentriert, Grundschriftgröße. HTML wird über
`sanitizeHtml()` auf diese Tags reduziert; Einfügen nur als reiner Text.
Hochladen einer PDF setzt `lyricsDoc` auf null. Achtung: Wird ein Text
stark umformatiert, können vorhandene Stift-Notizen verrutschen.

## Datensicherung (Einstellungen)

Ein JSON-File (`format: "songbase-backup"`, `formatVersion: 1`) mit allen
Stores des **aktiven Benutzers**; Blobs als `{__sbBlob, type, data(base64)}`.
Einlesen: "Ersetzen" (Stores leeren, dann einspielen) oder "Ergänzen"
(put per ID). Download über sichtbaren `<a download>`, zusätzlich
`navigator.share` mit Datei, wo verfügbar.

## Setlist-Editor: Position per Nummer

Songnummer ist ein Button → Zahlenfeld. `moveEntryToSongNumber()` zählt nur
Songs (Ansagen haben keine Nummer), verschiebt den Eintrag, Rest rückt nach.
Block-Trenner/attacca hängen weiter am Eintrag (wie beim Ziehen).

## Nach jeder Code-Änderung

**Service-Worker-Cache-Version hochzählen** (`CACHE_NAME` in
`service-worker.js`, z. B. `songbase-shell-v14` → `v15`) — sonst laden
Nutzer mit bereits installierter PWA die alte, gecachte Version weiter.
Die Zahl hinter `-v` ist zugleich die **Build-Nummer in der App-Info**
(per `postMessage("GET_VERSION")` vom laufenden Service Worker abgefragt;
zusätzlich wird `service-worker.js` online gelesen und verglichen →
"Aktuell" bzw. "Jetzt aktualisieren"). `APP_VERSION` in app.js ist nur
noch die grobe Versionslinie (z. B. "2.2").

Update-Mechanik (seit v27): Service Worker ist für eigene Dateien
**network-first** (3,5 s Timeout, danach Cache → offline-tauglich), CDN-
Bibliotheken cache-first. Die App prüft beim Start, beim Zurückholen in den
Vordergrund und alle 30 min auf ein neues `service-worker.js`
(`updateViaCache: "none"`), aktiviert es sofort und lädt die Seite einmal
neu — außer der Bühnenmodus ist offen, dann wird gewartet.

## Deployment

Statisches Hosting mit HTTPS nötig (PWA-Anforderung: Service Worker +
Installierbarkeit funktionieren nicht über `file://`). Bisher genutzt:
Netlify Drop (Credits aufgebraucht) → empfohlen: **Cloudflare Pages**
("Upload assets", kein Git nötig, unbegrenzte Bandbreite im Free-Tier,
kein 100-GB-Deckel wie bei GitHub Pages).

## Offene Ideen (noch nicht umgesetzt)

Der Nutzer hat eine separate, nativ gebaute Android-App (Kotlin/Jetpack
Compose, ebenfalls "SongBase" genannt, per Google AI Studio erstellt)
gezeigt, die einen echten Musiknotation-Editor, Klaviatur-Eingabe und
Audio-Synthese von Tonhöhen enthält (nicht nur Metronom-Klicks wie
aktuell hier). Besprochen, aber **noch nicht begonnen**:

- Instrument-/Tonart-Zusatzfelder — geringer Aufwand, ähnlich BPM/Tonart
- Klaviatur-Eingabe-Widget — mittlerer Aufwand, reines UI-Bauteil
- Echte Tonhöhen-Synthese (nicht nur Metronom-Klick) — Web Audio API,
  mittlerer Aufwand, ähnliches Prinzip wie das bestehende Metronom
- Interaktiver Notenblatt-Editor mit echtem Notensatz — hoher Aufwand;
  empfohlen wurde, dafür eine bestehende JS-Bibliothek zu nutzen
  (z. B. VexFlow oder OpenSheetMusicDisplay) statt eigenem Renderer
- Gemini-KI-Anbindung aus der Android-App wurde **nicht** empfohlen zur
  Übernahme (Server-seitiger API-Key lässt sich in einer reinen
  Client-Web-App nicht sicher verstecken)

Priorität laut letztem Stand: noch nicht festgelegt, der Nutzer wollte
das "im Hinterkopf behalten".
