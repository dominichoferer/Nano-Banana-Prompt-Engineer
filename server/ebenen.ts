import type { Request, Response } from 'express'
import { PNG } from 'pngjs'
import { rufeNb3 } from './generate.js'

// ── Ein Bild in Ebenen zerlegen (Nano Banana 3) ─────────────────────────────
//
// Nano Banana 3 liefert auf Wunsch 3–6 deckungsgleiche Ebenen in voller
// Leinwandgrösse: Ebene 0 ist der Hintergrund, aus dem die Vordergrund-
// elemente entfernt und die Lücken aufgefüllt sind, darüber je ein Element
// auf transparentem Grund — in derselben Position wie im Original. Damit lässt
// sich ein generiertes Bild in Photoshop & Co. weiterbearbeiten, statt es neu
// würfeln zu müssen.
//
// Ein eigenes Feld für „Ebenen" gibt es in der API nicht: Die Zerlegung wird
// im Text verlangt. `background: "transparent"` darf dabei NICHT gesetzt
// werden — das erzwingt Transparenz auch auf Ebene 0, und der Hintergrund
// wäre weg.
//
// Alternativ `svg`: eine einzige, editierbare SVG-Datei mit Gruppen und
// echten Textelementen (task „svg_layering") — gedacht für Grafiken, Logos,
// Plakate, weniger für Fotos.

interface EbenenBody {
  /** Das Bild als data:-URL. */
  bild: string
  anzahl?: number
  /** Was getrennt werden soll, in eigenen Worten (optional). */
  hinweis?: string
  art?: 'png' | 'svg'
  aspectRatio?: string
  resolution?: '1K' | '2K' | '4K'
}

/** Eine Ebene, auf ihren Inhalt zugeschnitten; x/y = Lage auf der Leinwand. */
interface Ebene { bild: string; x: number; y: number; breite: number; hoehe: number }

// Vercel lässt höchstens 4,5 MB je Antwort durch. Vier Ebenen in voller
// Leinwandgrösse wiegen schon bei 1K rund 9 MB — fast alles davon leere
// Fläche, in der das Modell obendrein noch Farbwerte und Alpha-Reste von 1–5
// stehen lässt. Deshalb: fast Transparentes wird ganz transparent, und jede
// Vordergrund-Ebene wird auf ihren Inhalt zugeschnitten. Der Browser setzt sie
// fürs Speichern wieder auf die volle Leinwand.
const ALPHA_LEER = 16

function verdichte(mimeType: string, data: string, istHintergrund: boolean): Ebene & { leinwand?: [number, number] } {
  if (!mimeType.includes('png')) return { bild: `data:${mimeType};base64,${data}`, x: 0, y: 0, breite: 0, hoehe: 0 }
  const png = PNG.sync.read(Buffer.from(data, 'base64'))
  const { width: w, height: h } = png
  if (istHintergrund) return { bild: `data:image/png;base64,${data}`, x: 0, y: 0, breite: w, hoehe: h, leinwand: [w, h] }

  let x0 = w, y0 = h, x1 = -1, y1 = -1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      if (png.data[i + 3] < ALPHA_LEER) {
        png.data[i] = png.data[i + 1] = png.data[i + 2] = png.data[i + 3] = 0
      } else {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
  }
  if (x1 < 0) { x0 = 0; y0 = 0; x1 = 0; y1 = 0 } // leere Ebene: ein Pixel genügt
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1
  const aus = new PNG({ width: bw, height: bh })
  PNG.bitblt(png, aus, x0, y0, bw, bh, 0, 0)
  return {
    bild: `data:image/png;base64,${PNG.sync.write(aus).toString('base64')}`,
    x: x0, y: y0, breite: bw, hoehe: bh, leinwand: [w, h],
  }
}

const RATIOS = new Set(['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4'])

function ebenenText(anzahl: number, hinweis: string): string {
  return [
    `Decompose this image into ${anzahl} separate full-canvas registered layers, keeping every element at its EXACT original pixel coordinates, size and rotation.`,
    'Layer 0: the clean background plate — every foreground element removed and the uncovered area filled in naturally, matching the surrounding texture, light and perspective.',
    `Layers 1 to ${anzahl - 1}: one distinct foreground element each (for example a person, a product, a text block, a logo), isolated on a fully transparent background.`,
    hinweis ? `Separate these elements in particular: ${hinweis}.` : '',
    'Do NOT restyle, recolor, redraw, sharpen or move anything — stacked in order, the layers must reproduce the input image exactly.',
    `Output exactly ${anzahl} images, ordered back to front.`,
  ].filter(Boolean).join('\n')
}

function svgText(hinweis: string): string {
  return [
    'Recreate this image as a layered, editable SVG: one group per visual element, ordered back to front, real <text> elements for all lettering (same wording, font style, size and color).',
    hinweis ? `Keep these elements as separate groups: ${hinweis}.` : '',
    'Match the composition, proportions and colors of the input as closely as possible.',
  ].filter(Boolean).join('\n')
}

export async function zerlegeInEbenen(req: Request, res: Response) {
  try {
    const body = req.body as EbenenBody
    const m = /^data:([^;,]+);base64,(.+)$/s.exec(body.bild?.trim() ?? '')
    if (!m) return res.status(400).json({ error: 'Kein Bild übergeben' })
    const anzahl = Math.min(6, Math.max(3, Math.round(body.anzahl ?? 4)))
    const hinweis = (body.hinweis ?? '').trim().slice(0, 500)
    const art = body.art === 'svg' ? 'svg' : 'png'
    const aspect_ratio = body.aspectRatio && RATIOS.has(body.aspectRatio) ? body.aspectRatio : undefined
    const image_size = body.resolution === '1K' || body.resolution === '4K' ? body.resolution : '2K'
    console.log(`[ebenen] art=${art} anzahl=${anzahl} ratio=${aspect_ratio} size=${image_size}`)

    const abortController = new AbortController()
    const abortTimeout = setTimeout(() => abortController.abort(), 285_000)
    try {
      const bilder = await rufeNb3({
        bilder: [{ mimeType: m[1], data: m[2] }],
        text: art === 'svg' ? svgText(hinweis) : ebenenText(anzahl, hinweis),
        format: { aspect_ratio, image_size, mime_type: art === 'png' ? 'image/png' : undefined },
        generationConfig: art === 'svg'
          ? { image_config: { task: 'svg_layering' }, thinking_level: 'medium' }
          // „high" brauchte über eine Minute. Die Pixeltreue holt ohnehin der
          // Browser nach (Original-Pixel behalten), deshalb reicht „medium".
          : { thinking_level: 'medium' },
        signal: abortController.signal,
      })

      if (art === 'svg') {
        const svg = bilder.find((b) => b.mimeType.includes('svg'))
        if (!svg) throw new Error('Nano Banana 3 hat kein SVG geliefert')
        const vorschau = bilder.find((b) => !b.mimeType.includes('svg'))
        return res.json({
          svg: Buffer.from(svg.data, 'base64').toString('utf8'),
          vorschau: vorschau ? `data:${vorschau.mimeType};base64,${vorschau.data}` : undefined,
        })
      }

      const verdichtet = bilder.map((b, i) => verdichte(b.mimeType, b.data, i === 0))
      const leinwand = verdichtet[0].leinwand ?? verdichtet.find((e) => e.leinwand)?.leinwand
      const ebenen: Ebene[] = verdichtet.map(({ leinwand: _l, ...e }) => e)
      const groesse = ebenen.reduce((s, e) => s + e.bild.length, 0)
      console.log(`[ebenen] ${ebenen.length} Ebenen, ${(groesse / 1e6).toFixed(1)} MB`)
      if (process.env.VERCEL && groesse > 4_300_000) {
        throw new Error(`Die Ebenen sind zusammen ${(groesse / 1e6).toFixed(1)} MB gross — mehr, als der Server `
          + 'zurückschicken kann (4,5 MB). Bitte 1K oder weniger Ebenen wählen.')
      }
      res.json({ ebenen, breite: leinwand?.[0], hoehe: leinwand?.[1] })
    } finally {
      clearTimeout(abortTimeout)
    }
  } catch (err) {
    const message = err instanceof Error
      ? (err.name === 'AbortError' ? 'Zeitüberschreitung — Nano Banana 3 hat nicht rechtzeitig geantwortet' : err.message)
      : 'Unknown error'
    console.error('[ebenen] error:', message)
    res.status(500).json({ error: message })
  }
}

// ── Eine einzelne Ebene ändern oder eine neue hinzufügen ────────────────────
//
// Eine eigene API-Funktion für „bearbeite Ebene 2" gibt es nicht. Googles Weg:
// die Ebene als RGBA-PNG mit Anweisung schicken und `background: "transparent"`
// setzen — dann bleibt der Alphakanal erhalten. Das Gesamtbild geht als
// zweites Bild mit, nur als Bezug für Licht, Perspektive und Grössenverhältnis.
// Beim Hintergrund (Ebene 0) entfällt die Transparenz.

interface EbeneBearbeitenBody {
  /** Die Ebene auf voller Leinwand, als PNG-data:-URL. Fehlt bei `neu`. */
  ebene?: string
  gesamtbild?: string
  anweisung: string
  hintergrund?: boolean
  /** Ein neues Element als zusätzliche Ebene erzeugen. */
  neu?: boolean
  aspectRatio?: string
  resolution?: '1K' | '2K' | '4K'
}

function ausUrl(url?: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(url?.trim() ?? '')
  return m ? { mimeType: m[1], data: m[2] } : null
}

export async function bearbeiteEbene(req: Request, res: Response) {
  try {
    const body = req.body as EbeneBearbeitenBody
    const anweisung = (body.anweisung ?? '').trim().slice(0, 1000)
    if (!anweisung) return res.status(400).json({ error: 'Keine Anweisung' })
    const ebene = ausUrl(body.ebene)
    const gesamt = ausUrl(body.gesamtbild)
    if (!body.neu && !ebene) return res.status(400).json({ error: 'Keine Ebene übergeben' })
    if (body.neu && !gesamt) return res.status(400).json({ error: 'Kein Gesamtbild übergeben' })
    const hintergrund = Boolean(body.hintergrund) && !body.neu
    const aspect_ratio = body.aspectRatio && RATIOS.has(body.aspectRatio) ? body.aspectRatio : undefined
    const image_size = body.resolution === '1K' || body.resolution === '4K' ? body.resolution : '2K'

    const text = body.neu
      ? [
          'The image shows a finished composition. Create ONE new element for it as a separate layer:',
          anweisung,
          'Output a single full-canvas image of the same size in which ONLY this new element is visible, at the position and scale where it naturally belongs in the scene, matching its perspective, light direction and color grading.',
          'Everything else must be fully transparent — do not repeat any part of the existing composition.',
        ].join('\n')
      : [
          hintergrund
            ? 'Image 1 is the background plate of a layered composition.'
            : 'Image 1 is ONE isolated layer of a layered composition (transparent PNG, full canvas).',
          gesamt ? 'Image 2 shows the whole composition — use it ONLY as reference for light, perspective and scale; do not copy anything from it into the output.' : '',
          `Change: ${anweisung}`,
          hintergrund
            ? 'Keep the canvas, perspective and everything not mentioned exactly as it is.'
            : 'Keep the element at exactly the same position, size and silhouette on the same canvas unless the change requires otherwise. Keep the transparency intact — everything outside the element stays fully transparent. Do not add a background.',
        ].filter(Boolean).join('\n')

    const bilder = body.neu ? [gesamt!] : [ebene!, ...(gesamt ? [gesamt] : [])]
    console.log(`[ebene] ${body.neu ? 'neu' : hintergrund ? 'hintergrund' : 'ebene'} ratio=${aspect_ratio} size=${image_size}`)

    const abortController = new AbortController()
    const abortTimeout = setTimeout(() => abortController.abort(), 285_000)
    try {
      const [b] = await rufeNb3({
        bilder,
        text,
        format: {
          aspect_ratio, image_size, mime_type: 'image/png',
          ...(hintergrund ? {} : { background: 'transparent' }),
        },
        generationConfig: { thinking_level: 'medium' },
        signal: abortController.signal,
      })
      const { leinwand, ...e } = verdichte(b.mimeType, b.data, hintergrund)
      res.json({ ...e, leinwandBreite: leinwand?.[0], leinwandHoehe: leinwand?.[1] })
    } finally {
      clearTimeout(abortTimeout)
    }
  } catch (err) {
    const message = err instanceof Error
      ? (err.name === 'AbortError' ? 'Zeitüberschreitung — Nano Banana 3 hat nicht rechtzeitig geantwortet' : err.message)
      : 'Unknown error'
    console.error('[ebene] error:', message)
    res.status(500).json({ error: message })
  }
}
