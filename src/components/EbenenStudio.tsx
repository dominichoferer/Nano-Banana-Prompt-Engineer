import { useEffect, useMemo, useState } from 'react'

// ── Ebenen (Nano Banana 3) ──────────────────────────────────────────────────
//
// Nano Banana 3 zerlegt ein fertiges Bild in Ebenen: Hintergrund (mit
// aufgefüllten Lücken) plus je ein freigestelltes Element. Hier lassen sie
// sich einzeln weiterbearbeiten — ein-/ausblenden, umsortieren, verschieben,
// löschen oder per Anweisung von Nano Banana 3 ändern lassen —, ohne dass der
// Rest des Bildes neu gewürfelt wird. Am Ende: als PSD mit echten Ebenen, als
// einzelne PNGs oder zusammengesetzt als neues Ergebnis.
//
// Der Server schickt Vordergrund-Ebenen auf ihren Inhalt zugeschnitten (wegen
// Vercels 4,5-MB-Grenze), mit Lage x/y auf der Leinwand. Erst beim Speichern
// werden sie wieder auf die volle Leinwand gesetzt.

interface Ebene {
  id: number
  name: string
  bild: string
  x: number
  y: number
  breite: number
  hoehe: number
  sichtbar: boolean
}

interface Props {
  /** Fehlt es, lädt man im Baustein selbst ein Bild hoch. */
  imageDataUrl?: string
  /** Setzt das zusammengesetzte Bild als neues Ergebnis. */
  onUebernehmen?: (url: string) => void
}

const RATIOS: Array<[string, number]> = [
  ['1:1', 1], ['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3], ['3:4', 3 / 4], ['4:5', 4 / 5], ['5:4', 5 / 4],
]

function naechstesFormat(b: number, h: number): string {
  const r = b / h
  return RATIOS.reduce((best, k) => Math.abs(Math.log(k[1] / r)) < Math.abs(Math.log(best[1] / r)) ? k : best)[0]
}

function ladeBild(url: string): Promise<HTMLImageElement> {
  return new Promise((fertig, fehler) => {
    const img = new Image()
    img.onload = () => fertig(img)
    img.onerror = () => fehler(new Error('Bild konnte nicht geladen werden'))
    img.src = url
  })
}

/** Für die Anfrage verkleinern — Vercel nimmt höchstens 4,5 MB an. */
async function fuerAnfrage(url: string, maxKante: number, png: boolean): Promise<string> {
  const img = await ladeBild(url)
  const s = Math.min(1, maxKante / Math.max(img.width, img.height))
  const c = document.createElement('canvas')
  c.width = Math.round(img.width * s); c.height = Math.round(img.height * s)
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height)
  return png ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.92)
}

/** Ebenen auf eine Leinwand malen, in Reihenfolge (unten zuerst). */
async function male(ebenen: Ebene[], w: number, h: number): Promise<HTMLCanvasElement> {
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  const ctx = c.getContext('2d')!
  for (const e of ebenen) ctx.drawImage(await ladeBild(e.bild), e.x, e.y, e.breite, e.hoehe)
  return c
}

function speichere(url: string, name: string) {
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
}

async function fehlerAus(res: Response): Promise<string> {
  if (res.status === 413) return 'Die Anfrage war zu gross für den Server (Grenze 4,5 MB).'
  const d = await res.json().catch(() => null)
  return d?.error ?? `Fehler ${res.status}`
}

/**
 * Antwort von /api/ebene-bearbeiten auf die Leinwand umrechnen — liefert das
 * Modell eine andere Grösse als beim Zerlegen, stimmt die Lage sonst nicht.
 */
function aufLeinwand(d: { bild: string; x: number; y: number; breite: number; hoehe: number;
  leinwandBreite?: number; leinwandHoehe?: number }, w: number, h: number) {
  const sx = d.leinwandBreite ? w / d.leinwandBreite : 1
  const sy = d.leinwandHoehe ? h / d.leinwandHoehe : 1
  return { bild: d.bild, x: Math.round(d.x * sx), y: Math.round(d.y * sy),
    breite: Math.round(d.breite * sx), hoehe: Math.round(d.hoehe * sy) }
}

function pixel(c: HTMLCanvasElement): ImageData {
  return c.getContext('2d')!.getImageData(0, 0, c.width, c.height)
}

/**
 * Original-Pixel behalten: Das Modell liefert nur noch die Masken. Jede
 * Vordergrund-Ebene bekommt die Farben aus dem Original (ihr Alphakanal
 * bleibt), und der Hintergrund ist überall das Original — KI-Füllung nur
 * dort, wo ein Element davor steht. Zusammengesetzt ergibt das wieder das
 * Original; verändert ist nur, was hinter den Elementen verborgen war.
 */
async function mitOriginalPixeln(ebenen: Ebene[], original: string, w: number, h: number): Promise<Ebene[]> {
  const orig = document.createElement('canvas')
  orig.width = w; orig.height = h
  orig.getContext('2d')!.drawImage(await ladeBild(original), 0, 0, w, h)
  const o = pixel(orig).data

  // Deckung aller Vordergrund-Ebenen je Pixel (0–255).
  const deckung = new Uint8ClampedArray(w * h)
  const vorne: Ebene[] = []
  for (const e of ebenen.slice(1)) {
    const c = await male([e], w, h)
    const bild = pixel(c)
    const d = bild.data
    for (let i = 0; i < w * h; i++) {
      const a = d[i * 4 + 3]
      if (a > deckung[i]) deckung[i] = a
      d[i * 4] = o[i * 4]; d[i * 4 + 1] = o[i * 4 + 1]; d[i * 4 + 2] = o[i * 4 + 2]
    }
    c.getContext('2d')!.putImageData(bild, 0, 0)
    vorne.push({ ...e, bild: c.toDataURL('image/png'), x: 0, y: 0, breite: w, hoehe: h })
  }

  const c = await male([ebenen[0]], w, h)
  const bild = pixel(c)
  const d = bild.data
  for (let i = 0; i < w * h; i++) {
    const a = deckung[i] / 255
    for (let k = 0; k < 3; k++) d[i * 4 + k] = o[i * 4 + k] * (1 - a) + d[i * 4 + k] * a
    d[i * 4 + 3] = 255
  }
  c.getContext('2d')!.putImageData(bild, 0, 0)
  return [{ ...ebenen[0], bild: c.toDataURL('image/png'), x: 0, y: 0, breite: w, hoehe: h }, ...vorne]
}

function standardName(i: number): string {
  return i === 0 ? 'Hintergrund' : `Ebene ${i}`
}

export default function EbenenStudio({ imageDataUrl: vorgabe, onUebernehmen }: Props) {
  const [offen, setOffen] = useState(!vorgabe)
  const [hochgeladen, setHochgeladen] = useState<string | null>(null)
  const imageDataUrl = vorgabe ?? hochgeladen
  // Standard: Vom Original wird nichts neu gemalt, nur die verdeckten Stellen.
  const [originalTreu, setOriginalTreu] = useState(true)
  const [sekunden, setSekunden] = useState(0)
  const [anzahl, setAnzahl] = useState<3 | 4 | 5 | 6>(4)
  const [hinweis, setHinweis] = useState('')
  // Lokal 2K; im Betrieb (Vercel) passt 2K meist nicht durch die 4,5-MB-Grenze.
  const [aufloesung, setAufloesung] = useState<'1K' | '2K'>(
    () => (/^(localhost|127\.)/.test(location.hostname) ? '2K' : '1K'))
  const [laeuft, setLaeuft] = useState<string | null>(null)
  const [fehler, setFehler] = useState<string | null>(null)
  const [ebenen, setEbenen] = useState<Ebene[]>([])
  const [leinwand, setLeinwand] = useState<[number, number]>([0, 0])
  const [format, setFormat] = useState('1:1')
  const [auswahl, setAuswahl] = useState<number | null>(null)
  const [anweisung, setAnweisung] = useState('')
  const [svg, setSvg] = useState<string | null>(null)

  // Mitlaufende Sekunden, damit man sieht, dass noch gerechnet wird.
  useEffect(() => {
    if (!laeuft) return
    setSekunden(0)
    const t = setInterval(() => setSekunden((s) => s + 1), 1000)
    return () => clearInterval(t)
  }, [laeuft])

  const ladeHoch = (datei?: File) => {
    if (!datei) return
    const leser = new FileReader()
    leser.onload = () => {
      setHochgeladen(leser.result as string)
      setEbenen([]); setAuswahl(null); setSvg(null); setFehler(null)
    }
    leser.readAsDataURL(datei)
  }

  const gewaehlt = ebenen.find((e) => e.id === auswahl) ?? null
  const sichtbare = useMemo(() => ebenen.filter((e) => e.sichtbar), [ebenen])

  const zerlege = async (art: 'png' | 'svg') => {
    if (!imageDataUrl) return
    setLaeuft(art === 'svg' ? 'SVG wird erstellt…' : 'Wird in Ebenen zerlegt…')
    setFehler(null)
    try {
      const img = await ladeBild(imageDataUrl)
      const fmt = naechstesFormat(img.width, img.height)
      setFormat(fmt)
      const res = await fetch('/api/ebenen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bild: await fuerAnfrage(imageDataUrl, aufloesung === '2K' ? 2048 : 1024, false),
          anzahl, hinweis, art, aspectRatio: fmt, resolution: aufloesung,
        }),
      })
      if (!res.ok) throw new Error(await fehlerAus(res))
      const d = await res.json()
      if (art === 'svg') {
        setSvg(d.svg)
        return
      }
      let neu: Ebene[] = (d.ebenen as Array<Omit<Ebene, 'id' | 'name' | 'sichtbar'>>)
        .map((e, i) => ({ ...e, id: Date.now() + i, name: standardName(i), sichtbar: true }))
      const lw = d.breite ?? neu[0].breite, lh = d.hoehe ?? neu[0].hoehe
      if (originalTreu) neu = await mitOriginalPixeln(neu, imageDataUrl, lw, lh)
      setLeinwand([lw, lh])
      setEbenen(neu)
      setAuswahl(neu[1]?.id ?? neu[0]?.id ?? null)
    } catch (e) {
      setFehler(e instanceof Error ? e.message : 'Unbekannter Fehler')
    } finally {
      setLaeuft(null)
    }
  }

  const aendere = (id: number, teil: Partial<Ebene>) =>
    setEbenen((alt) => alt.map((e) => e.id === id ? { ...e, ...teil } : e))

  const verschiebeInStapel = (id: number, richtung: -1 | 1) => setEbenen((alt) => {
    const i = alt.findIndex((e) => e.id === id)
    const j = i + richtung
    if (i < 0 || j < 0 || j >= alt.length) return alt
    const neu = [...alt]
    ;[neu[i], neu[j]] = [neu[j], neu[i]]
    return neu
  })

  const loesche = (id: number) => {
    setEbenen((alt) => alt.filter((e) => e.id !== id))
    if (auswahl === id) setAuswahl(null)
  }

  // Eine Ebene von Nano Banana 3 ändern lassen. Geschickt wird die Ebene auf
  // voller Leinwand (damit Lage und Grösse erhalten bleiben) und das
  // Gesamtbild als Bezug für Licht und Perspektive.
  const bearbeite = async () => {
    if (!gewaehlt || !anweisung.trim()) return
    setLaeuft(`„${gewaehlt.name}" wird bearbeitet…`)
    setFehler(null)
    try {
      const [w, h] = leinwand
      const ebeneVoll = (await male([gewaehlt], w, h)).toDataURL('image/png')
      const gesamt = (await male(sichtbare, w, h)).toDataURL('image/jpeg', 0.85)
      const res = await fetch('/api/ebene-bearbeiten', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ebene: ebeneVoll,
          gesamtbild: await fuerAnfrage(gesamt, 1024, false),
          anweisung: anweisung.trim(),
          hintergrund: ebenen[0]?.id === gewaehlt.id,
          aspectRatio: format,
          resolution: aufloesung,
        }),
      })
      if (!res.ok) throw new Error(await fehlerAus(res))
      const d = await res.json()
      aendere(gewaehlt.id, aufLeinwand(d, w, h))
      setAnweisung('')
    } catch (e) {
      setFehler(e instanceof Error ? e.message : 'Unbekannter Fehler')
    } finally {
      setLaeuft(null)
    }
  }

  // Ebene neu hinzufügen: Nano Banana 3 malt ein Element freigestellt, passend
  // ins Bild gesetzt.
  const fuegeHinzu = async () => {
    if (!anweisung.trim() || ebenen.length === 0) return
    setLaeuft('Neue Ebene wird erstellt…')
    setFehler(null)
    try {
      const [w, h] = leinwand
      const gesamt = (await male(sichtbare, w, h)).toDataURL('image/jpeg', 0.85)
      const res = await fetch('/api/ebene-bearbeiten', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gesamtbild: await fuerAnfrage(gesamt, 1024, false),
          anweisung: anweisung.trim(),
          neu: true,
          aspectRatio: format,
          resolution: aufloesung,
        }),
      })
      if (!res.ok) throw new Error(await fehlerAus(res))
      const d = await res.json()
      const id = Date.now()
      setEbenen((alt) => [...alt, {
        id, name: anweisung.trim().slice(0, 24), ...aufLeinwand(d, w, h), sichtbar: true,
      }])
      setAuswahl(id)
      setAnweisung('')
    } catch (e) {
      setFehler(e instanceof Error ? e.message : 'Unbekannter Fehler')
    } finally {
      setLaeuft(null)
    }
  }

  const alsPsd = async () => {
    const [w, h] = leinwand
    const children = await Promise.all(ebenen.map(async (e) => {
      const img = await ladeBild(e.bild)
      const c = document.createElement('canvas')
      c.width = e.breite; c.height = e.hoehe
      c.getContext('2d')!.drawImage(img, 0, 0, e.breite, e.hoehe)
      return { name: e.name, left: e.x, top: e.y, hidden: !e.sichtbar, canvas: c }
    }))
    // Erst hier laden — die PSD-Bibliothek braucht nur, wer speichert.
    const { writePsd } = await import('ag-psd')
    const daten = writePsd({ width: w, height: h, children, canvas: await male(sichtbare, w, h) })
    const url = URL.createObjectURL(new Blob([daten], { type: 'image/vnd.adobe.photoshop' }))
    speichere(url, `heron-ebenen-${Date.now()}.psd`)
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  const alsPngs = async () => {
    const [w, h] = leinwand
    const stempel = Date.now()
    for (const [i, e] of ebenen.entries()) {
      speichere((await male([e], w, h)).toDataURL('image/png'),
        `heron-${stempel}-${String(i).padStart(2, '0')}-${e.name.replace(/[^\wäöüÄÖÜß-]+/g, '-')}.png`)
      await new Promise((r) => setTimeout(r, 250)) // sonst blockt der Browser Mehrfach-Downloads
    }
  }

  const uebernehmen = async () => {
    if (!onUebernehmen) return
    const [w, h] = leinwand
    onUebernehmen((await male(sichtbare, w, h)).toDataURL('image/png'))
  }

  const [w, h] = leinwand
  const pfeil = (dx: number, dy: number) => gewaehlt && aendere(gewaehlt.id, {
    x: gewaehlt.x + dx * Math.round(w / 100), y: gewaehlt.y + dy * Math.round(h / 100),
  })

  return (
    <div className="flex flex-col gap-3 animate-slide-up">
      <button
        onClick={() => setOffen((o) => !o)}
        className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl border-2 border-dashed border-heron-300 bg-heron-50/60 text-heron-700 text-sm font-sans font-semibold hover:bg-heron-50 hover:border-heron-400 transition-all duration-150"
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3l9 5-9 5-9-5 9-5zm-9 9l9 5 9-5m-18 4l9 5 9-5" />
        </svg>
        {vorgabe ? 'In Ebenen zerlegen & bearbeiten' : 'Eigenes Bild in Ebenen zerlegen'} — Nano Banana 3
        <svg className={`w-3.5 h-3.5 transition-transform duration-200 ${offen ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {offen && (
        <div className="bg-heron-50 border border-heron-200 rounded-2xl p-4 flex flex-col gap-4 animate-scale-in">
          <div>
            <p className="label-step mb-1">Ebenen</p>
            <p className="text-xs font-sans text-ink-400 leading-relaxed">
              Hintergrund plus je ein freigestelltes Element. Jede Ebene lässt sich einzeln
              ändern, verschieben oder ausblenden — der Rest bleibt, wie er ist. Lage und Grösse
              trifft das Modell nicht immer pixelgenau; vor dem Weitergeben kurz prüfen.
            </p>
          </div>

          {ebenen.length === 0 && (
            <>
              {!vorgabe && (
                <label className="flex items-center gap-3 cursor-pointer bg-white border border-dashed border-cream-300 hover:border-heron-400 rounded-xl p-3">
                  {hochgeladen
                    ? <img src={hochgeladen} alt="" className="w-14 h-14 object-cover rounded-lg" />
                    : <span className="w-14 h-14 rounded-lg bg-cream-100 flex items-center justify-center text-ink-400 text-xl">+</span>}
                  <span className="text-xs font-sans text-ink-600">
                    {hochgeladen ? 'Anderes Bild wählen' : 'Bild hochladen (JPG, PNG, WebP)'}
                  </span>
                  <input type="file" accept="image/*" className="hidden" disabled={!!laeuft}
                    onChange={(e) => { ladeHoch(e.target.files?.[0]); e.target.value = '' }} />
                </label>
              )}
              <label className="flex items-start gap-3 cursor-pointer bg-white border border-cream-200 rounded-xl p-3">
                <input type="checkbox" checked={originalTreu} onChange={(e) => setOriginalTreu(e.target.checked)}
                  disabled={!!laeuft} className="mt-0.5 accent-heron-500" />
                <span className="flex flex-col">
                  <span className="text-xs font-sans font-medium text-ink-700">Original-Pixel behalten</span>
                  <span className="text-[10px] font-sans text-ink-400 leading-snug">
                    Die Elemente werden aus dem Originalbild ausgeschnitten, nicht neu gemalt. Die KI füllt
                    nur auf, was hinter ihnen verdeckt war — übereinander ergibt das wieder exakt das Original.
                  </span>
                </span>
              </label>
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <span className="label-section">Anzahl Ebenen</span>
                <div className="bg-cream-100 rounded-xl p-1 flex gap-1">
                  {([3, 4, 5, 6] as const).map((n) => (
                    <button key={n} type="button" onClick={() => setAnzahl(n)} disabled={!!laeuft}
                      className={`mode-btn text-xs py-2 px-4 ${anzahl === n ? 'mode-btn-active' : 'mode-btn-inactive'}`}>
                      {n}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <span className="label-section">Auflösung</span>
                <div className="bg-cream-100 rounded-xl p-1 flex gap-1">
                  {(['1K', '2K'] as const).map((r) => (
                    <button key={r} type="button" onClick={() => setAufloesung(r)} disabled={!!laeuft}
                      className={`mode-btn text-xs py-2 px-4 ${aufloesung === r ? 'mode-btn-active' : 'mode-btn-inactive'}`}>
                      {r}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <span className="label-section">
                  Was soll getrennt werden? <span className="normal-case font-normal text-ink-300">(optional)</span>
                </span>
                <input value={hinweis} onChange={(e) => setHinweis(e.target.value)} disabled={!!laeuft}
                  placeholder="z. B. Person, Produkt, Logo oben rechts, Headline"
                  className="input-field text-sm" />
              </div>
              <div className="flex gap-2">
                <button onClick={() => zerlege('png')} disabled={!!laeuft || !imageDataUrl} className="btn-primary flex-1 py-3 text-sm">
                  {laeuft ? `${laeuft} ${sekunden} s` : 'In Ebenen zerlegen'}
                </button>
                <button onClick={() => zerlege('svg')} disabled={!!laeuft || !imageDataUrl}
                  title="Eine SVG-Datei mit Gruppen und echten Texten — für Grafiken, Logos, Plakate"
                  className="btn-secondary py-3 px-4 text-sm">
                  Als SVG
                </button>
              </div>
              {laeuft && (
                <p className="text-[11px] font-sans text-ink-400 text-center">
                  Dauert meist 30–90 Sekunden{aufloesung === '2K' ? ' — mit 1K geht es schneller' : ''}.
                </p>
              )}
              {svg && (
                <div className="flex items-center justify-between gap-2 bg-white border border-cream-200 rounded-xl px-3 py-2">
                  <span className="text-xs font-sans text-ink-600">SVG fertig ({Math.round(svg.length / 1024)} KB)</span>
                  <button className="btn-primary py-1.5 px-3 text-xs" onClick={() => {
                    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
                    speichere(url, `heron-ebenen-${Date.now()}.svg`)
                    setTimeout(() => URL.revokeObjectURL(url), 10_000)
                  }}>SVG speichern</button>
                </div>
              )}
            </>
          )}

          {ebenen.length > 0 && (
            <>
              {/* Vorschau: alle sichtbaren Ebenen übereinander, auf Schachbrett */}
              <div className="relative w-full rounded-xl overflow-hidden border border-cream-200"
                style={{
                  aspectRatio: `${w} / ${h}`,
                  backgroundImage: 'repeating-conic-gradient(#e7e2d9 0% 25%, #ffffff 0% 50%)',
                  backgroundSize: '20px 20px',
                }}>
                {sichtbare.map((e) => (
                  <img key={e.id} src={e.bild} alt={e.name} draggable={false}
                    onClick={() => setAuswahl(e.id)}
                    className={`absolute ${auswahl === e.id ? 'outline outline-2 outline-heron-500' : ''}`}
                    style={{
                      left: `${(e.x / w) * 100}%`, top: `${(e.y / h) * 100}%`,
                      width: `${(e.breite / w) * 100}%`, height: `${(e.hoehe / h) * 100}%`,
                    }} />
                ))}
                {laeuft && (
                  <div className="absolute inset-0 bg-white/60 flex items-center justify-center">
                    <span className="text-xs font-sans font-semibold text-heron-700">{laeuft} {sekunden} s</span>
                  </div>
                )}
              </div>

              {/* Ebenenliste — oben die oberste, wie in Photoshop */}
              <div className="flex flex-col gap-1">
                {[...ebenen].reverse().map((e) => (
                  <div key={e.id} onClick={() => setAuswahl(e.id)}
                    className={`flex items-center gap-2 rounded-lg px-2 py-1.5 cursor-pointer border transition-colors
                      ${auswahl === e.id ? 'bg-white border-heron-400' : 'bg-cream-50 border-transparent hover:border-cream-300'}`}>
                    <button type="button" title={e.sichtbar ? 'Ausblenden' : 'Einblenden'}
                      onClick={(ev) => { ev.stopPropagation(); aendere(e.id, { sichtbar: !e.sichtbar }) }}
                      className={`w-6 text-center text-sm ${e.sichtbar ? 'text-ink-700' : 'text-ink-300'}`}>
                      {e.sichtbar ? '👁' : '–'}
                    </button>
                    <img src={e.bild} alt="" className="w-9 h-9 object-contain rounded bg-cream-100" />
                    <input value={e.name} onClick={(ev) => ev.stopPropagation()}
                      onChange={(ev) => aendere(e.id, { name: ev.target.value })}
                      className="flex-1 min-w-0 bg-transparent text-xs font-sans text-ink-700 focus:outline-none" />
                    <button type="button" title="Nach oben" onClick={(ev) => { ev.stopPropagation(); verschiebeInStapel(e.id, 1) }}
                      className="text-ink-400 hover:text-ink-800 text-xs px-1">▲</button>
                    <button type="button" title="Nach unten" onClick={(ev) => { ev.stopPropagation(); verschiebeInStapel(e.id, -1) }}
                      className="text-ink-400 hover:text-ink-800 text-xs px-1">▼</button>
                    <button type="button" title="Ebene löschen" onClick={(ev) => { ev.stopPropagation(); loesche(e.id) }}
                      className="text-ink-300 hover:text-red-500 text-xs px-1">✕</button>
                  </div>
                ))}
              </div>

              {/* Ausgewählte Ebene bearbeiten */}
              <div className="flex flex-col gap-2 bg-white border border-cream-200 rounded-xl p-3">
                <span className="label-section">
                  {gewaehlt ? `„${gewaehlt.name}" bearbeiten` : 'Ebene wählen oder neue hinzufügen'}
                </span>
                {gewaehlt && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px] font-sans text-ink-400 mr-1">Verschieben</span>
                    {([['←', -1, 0], ['→', 1, 0], ['↑', 0, -1], ['↓', 0, 1]] as const).map(([z, dx, dy]) => (
                      <button key={z} type="button" onClick={() => pfeil(dx, dy)} disabled={!!laeuft}
                        className="w-7 h-7 rounded-md bg-cream-100 hover:bg-cream-200 text-xs text-ink-600">{z}</button>
                    ))}
                  </div>
                )}
                <textarea value={anweisung} onChange={(e) => setAnweisung(e.target.value)} disabled={!!laeuft} rows={2}
                  placeholder={gewaehlt
                    ? 'z. B. Tasse in Dunkelblau, Logo entfernen, Pflanze durch eine Orchidee ersetzen'
                    : 'z. B. ein Smartphone links neben der Tasse'}
                  className="input-field resize-none text-sm leading-relaxed" />
                <div className="flex gap-2">
                  <button onClick={bearbeite} disabled={!!laeuft || !gewaehlt || !anweisung.trim()}
                    className="btn-primary flex-1 py-2.5 text-sm">
                    Ebene ändern
                  </button>
                  <button onClick={fuegeHinzu} disabled={!!laeuft || !anweisung.trim()}
                    title="Beschreibung als neue, freigestellte Ebene ins Bild setzen"
                    className="btn-secondary py-2.5 px-3 text-sm">
                    + Als neue Ebene
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button onClick={alsPsd} disabled={!!laeuft} className="btn-primary py-2.5 text-sm">PSD speichern</button>
                <button onClick={alsPngs} disabled={!!laeuft} className="btn-secondary py-2.5 text-sm">Ebenen als PNG</button>
                {onUebernehmen && (
                  <button onClick={uebernehmen} disabled={!!laeuft} className="btn-secondary py-2.5 text-sm">
                    Als Ergebnis übernehmen
                  </button>
                )}
                <button onClick={() => { setEbenen([]); setAuswahl(null); setSvg(null) }} disabled={!!laeuft}
                  className="btn-secondary py-2.5 text-sm">Neu zerlegen</button>
              </div>
            </>
          )}

          {fehler && (
            <p className="text-xs font-sans text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{fehler}</p>
          )}
        </div>
      )}
    </div>
  )
}
