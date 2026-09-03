# SongBase — PWA

Installierbare Web-App für Setlist-Verwaltung, Songtexte und Bühnen-Regie.
Alle Daten (Songs, Setlisten, PDFs, Notizen, Exporte) liegen in
**IndexedDB direkt im Browser/Tablet** — kein Server, keine Datenbank,
keine Internetverbindung im Betrieb nötig.

## Wichtig: Hosting-Voraussetzung

PWAs (Installierbarkeit + Service Worker + Offline-Betrieb) funktionieren
nur über **HTTPS** oder **http://localhost**. Ein einfaches Doppelklicken
der `index.html` (file://-Protokoll) reicht nicht aus.

**Optionen, um die Dateien "scharf" zu schalten:**

1. **Statisches Hosting (empfohlen):** Ordner auf
   [Netlify Drop](https://app.netlify.com/drop), GitHub Pages, Vercel oder
   einen eigenen Webspace hochladen. Automatisch HTTPS.
2. **Lokal testen:** `python3 -m http.server 8000` im Ordner ausführen,
   dann `http://<Rechner-IP>:8000` im gleichen WLAN öffnen.
3. **Auf dem Tablet selbst hosten:** zählt als "localhost", aktiviert alle
   PWA-Funktionen vollständig.

## Installation auf dem Tablet (Android/Chrome)

1. Seite über HTTPS öffnen.
2. Chrome-Menü (⋮) → **"App installieren"** — oder den Button oben rechts
   in der App, sobald er erscheint.
3. Die App startet danach im Vollbild-Standalone-Modus.

## Navigation

Oben in der Schnellauswahl: **Bibliothek** und **Setlisten**. Über das
**☰-Menü** (drei Balken, im Design des App-Logos) links öffnet sich ein
Seitenmenü mit Zugriff auf **Bibliothek**, **Setlisten**, **Ablage /
Exporte**, **Einstellungen** und **App-Info**. GEMA-Export und
Setlist-Druck sind bewusst nicht im Hauptmenü, sondern direkt bei der
jeweiligen Setlist in der Setlisten-Übersicht verlinkt (🖨 / 📄-Buttons).

## Offline-Verhalten

- **App-Gerüst** wird beim ersten Laden vom Service Worker gecacht.
- **Songs, Setlisten, PDFs, Notizen, Exporte** liegen in IndexedDB auf dem
  Gerät → bleiben dauerhaft offline verfügbar.
- **PDF.js und jsPDF** (für PDF-Anzeige und PDF-Erzeugung) werden von
  einem CDN geladen und beim ersten erfolgreichen Laden mitgecacht —
  danach funktioniert auch das offline.

## Bekannte Einschränkung: PDF-Anzeige im Bühnenmodus

Läuft über PDF.js (eigenes Rendering), nicht über den nativen
PDF-Viewer des Geräts — funktioniert deshalb zuverlässig auf allen
gängigen Browsern/WebViews.

## Dateien

```
index.html          Grundgerüst, Navigation, Seitenmenü
styles.css           Design (Dunkles Bühnen-UI, Dimmer, Invert)
app.js               Komplette App-Logik (IndexedDB, Views, Bühnenmodus)
manifest.json        PWA-Manifest (Installierbarkeit)
service-worker.js    Offline-Caching des App-Gerüsts + CDN-Bibliotheken
icons/               App-Icons (192px, 512px)
```

## Funktionen

- **Bibliothek**: Songs mit Titel, Komponist, Interpret, BPM, Tonart,
  Dauer, Notizen und PDF-Songtext anlegen/bearbeiten/löschen. Songbalken
  antippen öffnet den Songtext direkt. Dort steht ein Stift-Werkzeug
  (Ansehen/Stift/Radierer, freie Farbwahl, Linienstärke, Seite löschen,
  PDF-Export inkl. Notizen) zum Eintragen von Probe-Notizen bereit sowie
  ein Zwei-Finger-Zoom/Pan, das auch bei aktivem Stift funktioniert.
  Optionale GEMA-Zusatzangaben (Textautor, Verleger, Bearbeiter,
  GEMA-Werk-Nr.) sind einklappbar im Song-Formular. Über den
  Massenupload-Bereich lässt sich eine Excel-Vorlage herunterladen,
  lokal mit mehreren Songs befüllen und wieder hochladen — erzeugt alle
  enthaltenen Songs auf einmal (Titel ist Pflicht, Rest optional).
  PDF-Songtexte werden danach wie gewohnt einzeln pro Song ergänzt.
- **Setlisten**: Setlisten mit Name, Datum, Veranstaltungsort anlegen;
  Songs zuordnen (auch mehrfach), per ↑/↓ oder Long-Press-Drag neu
  sortieren, entfernen, duplizieren (⧉). Auch Ansagen (🎤) lassen sich als
  eigener Eintrag mit freiem Text einfügen. Zwischen zwei Einträgen lässt
  sich ein direkter Übergang ("attacca") markieren oder ein benannter
  Block-Trenner einfügen (z. B. "Zugabe" oder "Pause") — beides wirkt
  sich auf Druckansicht und Bühnenmodus aus und wandert beim Umsortieren
  automatisch mit. Direkt in der Setlisten-Übersicht: 🖨 Drucken und
  📄 GEMA-Export pro Setlist.
- **Setlist drucken**: Großformatige Druckansicht der Setlist selbst
  (nicht der Songtexte) — große Positionsnummern (zählen nur Songs),
  Blöcke mit Trennlinie und Label, Übergänge als Pfeil, Ansagen/Pausen
  kursiv im Ablauf. Per Browser-Druckdialog druckbar **oder** als echtes,
  eigenständiges PDF direkt in die Ablage speicherbar.
- **GEMA-Export**: Bildet das offizielle GEMA-Formular "Musikfolge für
  eine Einzelveranstaltung mit Live-Musik" ab — Angaben zum Veranstalter,
  Veranstaltungsort & Zeit, Kapelle/Band, sowie die Musikfolge mit
  Titel, Komponist, Textautor, Bearbeiter, Verleger, GEMA-Werk-Nr. und
  Dauer. Ansagen werden nicht aufgeführt, Pausen erscheinen als eigene,
  klar gekennzeichnete Zeile. Export als CSV (Semikolon-getrennt,
  Excel-kompatibel), Druck-PDF, oder direkt in die Ablage.
- **Ablage / Exporte**: Alle gespeicherten GEMA-CSVs und Setlist-PDFs an
  einem Ort, jederzeit erneut herunterladbar oder löschbar — ohne
  irgendetwas neu erzeugen zu müssen.
- **Einstellungen**: Standard-Invertierung für PDFs im Bühnenmodus,
  sowie eine "Alle Daten löschen"-Funktion (mit doppelter
  Sicherheitsabfrage) zum vollständigen Zurücksetzen.
- **App-Info**: Versionsnummer, Impressum- und Kontakt-Platzhalter zum
  Ausfüllen mit den eigenen Angaben.
- **Bühnenmodus**: Vollbild, dunkles UI, Helligkeits-Dimmer, PDF-Invertierung
  (Standard konfigurierbar in den Einstellungen), pulsierender BPM-Punkt,
  Vor/Zurück-Navigation (auch per Pfeiltasten), Setlist-Schnellzugriff
  (zeigt Block-Trenner, hebt den aktuellen Song hervor, springt beim
  Öffnen automatisch dorthin), Songtext-Notizen (nur lesend). Ansagen
  erscheinen als große Lesetafel. Ein Countdown in der Kopfzeile zeigt,
  wie viele Songs bis zum nächsten Block-Trenner verbleiben.

## Wichtiger Hinweis beim ersten Öffnen nach dem Update

Die Datenbankstruktur wurde erweitert (neue Ablage für Exporte,
GEMA-Zusatzfelder). Bestehende Songs und Setlisten werden beim ersten
Laden automatisch und verlustfrei ins neue Format überführt.
