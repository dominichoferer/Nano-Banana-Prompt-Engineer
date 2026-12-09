import type { Request, Response } from 'express'

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> }
  }>
  error?: { message: string; code: number }
}

interface OpenAIImageResponse {
  data?: Array<{ b64_json?: string; url?: string }>
  error?: { message: string; type?: string; code?: string }
}

type GenModel = 'flare' | 'sunburst' | 'openai' | 'pro' | 'flash' | 'nb21' | 'nb3'
type OpenAIFormat = 'auto' | 'png' | 'jpeg' | 'webp'

interface GenerateBody {
  prompt: string
  aspectRatio?: string
  resolution?: string
  model?: GenModel
  outputFormat?: OpenAIFormat
  /** Freigestellt ausgeben. Können die gpt-image-2.5-Modelle und Nano Banana 3. */
  transparent?: boolean
  referenceImages?: Array<{ mimeType: string; data: string }>
}

// ── Gemini config ───────────────────────────────────────────────────────────

const GEMINI_RATIOS = new Set(['1:1', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4'])

const GEMINI_MODEL_IDS: Record<'pro' | 'flash' | 'nb21', string> = {
  pro:   'gemini-3-pro-image',     // Nano Banana Pro (nicht mehr -preview)
  flash: 'gemini-3.1-flash-image', // Nano Banana 2
  // Nano Banana 2.1, seit 6.10.2026 allgemein verfügbar. Die Kennung folgt
  // NICHT dem bisherigen Muster (kein „gemini-3.x-flash-image") — sie stammt
  // aus der Modellliste der API und ist per echtem Aufruf geprüft.
  nb21:  'gemini-nano-banana-2.1',
}

// Die Modellkennungen, wie sie im Feld `model` der OpenAI-Bild-API stehen.
const OPENAI_MODEL_IDS: Record<'openai' | 'flare' | 'sunburst', string> = {
  openai:   'gpt-image-2',
  flare:    'gpt-image-2.5-flare',
  sunburst: 'gpt-image-2.5-sunburst',
}

type OpenAIKey = keyof typeof OPENAI_MODEL_IDS

function istOpenAI(m: GenModel): m is OpenAIKey {
  return m === 'openai' || m === 'flare' || m === 'sunburst'
}

const MODEL_LABELS: Record<GenModel, string> = {
  pro:      'Nano Banana Pro (Gemini 3 Pro)',
  flash:    'Nano Banana 2 (Gemini 3.1 Flash)',
  nb21:     'Nano Banana 2.1',
  nb3:      'Nano Banana 3',
  openai:   'ChatGPT Image (gpt-image-2)',
  flare:    'GPT Image 2.5 Flare',
  sunburst: 'GPT Image 2.5 Sunburst',
}

const QUALITY_HINT: Record<string, string> = {
  '1K': 'high quality, detailed',
  '2K': 'ultra high quality, 2K resolution, highly detailed, sharp',
  '4K': 'ultra HD, 4K resolution, hyper-detailed, maximum sharpness, professional quality, ultra sharp edges, rich textures',
}

// ── OpenAI config ───────────────────────────────────────────────────────────

// gpt-image-2 accepts arbitrary sizes that satisfy:
//   • both edges divisible by 16
//   • max edge ≤ 3840
//   • total pixels 655,360–8,294,400
//   • long:short ratio ≤ 3:1
// We pick the largest mult-of-16 size that hits each tier for the chosen ratio.
const OPENAI_SIZES: Record<string, Record<'1K' | '2K' | '4K', string>> = {
  '1:1':  { '1K': '1024x1024', '2K': '2048x2048', '4K': '2880x2880' }, // 8.29MP
  '16:9': { '1K': '1280x720',  '2K': '2048x1152', '4K': '3840x2160' }, // 8.29MP
  '9:16': { '1K': '720x1280',  '2K': '1152x2048', '4K': '2160x3840' },
  '4:3':  { '1K': '1024x768',  '2K': '2048x1536', '4K': '2880x2160' }, // 6.22MP
  '3:4':  { '1K': '768x1024',  '2K': '1536x2048', '4K': '2160x2880' },
  '3:2':  { '1K': '1536x1024', '2K': '2304x1536', '4K': '3072x2048' }, // 6.29MP
  '2:3':  { '1K': '1024x1536', '2K': '1536x2304', '4K': '2048x3072' },
  '4:5':  { '1K': '1024x1280', '2K': '1536x1920', '4K': '2304x2880' }, // 6.63MP
  '5:4':  { '1K': '1280x1024', '2K': '1920x1536', '4K': '2880x2304' },
}

const OPENAI_QUALITY: Record<string, 'low' | 'medium' | 'high' | 'auto'> = {
  auto: 'auto',
  '1K': 'low',
  '2K': 'medium',
  '4K': 'high',
}

function openaiSize(ratio?: string, resolution?: string): string {
  // "auto" ratio + "auto" resolution → let OpenAI pick everything.
  if (ratio === 'auto' && (resolution === 'auto' || !resolution)) return 'auto'
  // "auto" ratio with specific resolution → default to 1:1 at that tier.
  const r = (!ratio || ratio === 'auto') ? '1:1'
    : (OPENAI_SIZES[ratio] ? ratio : '1:1')
  const tier: '1K' | '2K' | '4K' =
    resolution === '1K' || resolution === '2K' || resolution === '4K' ? resolution : '2K'
  return OPENAI_SIZES[r][tier]
}

// ── OpenAI caller ───────────────────────────────────────────────────────────

async function callOpenAI(
  body: GenerateBody,
  signal: AbortSignal,
  modelKey: OpenAIKey,
): Promise<{ image: string; prompt: string }> {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) throw new Error('OPENAI_API_KEY not configured')

  const modelId = OPENAI_MODEL_IDS[modelKey]
  const size = openaiSize(body.aspectRatio, body.resolution)
  const quality = OPENAI_QUALITY[body.resolution ?? '2K'] ?? 'medium'
  const prompt = body.prompt.trim()
  const hasRefs = (body.referenceImages?.length ?? 0) > 0
  // Freistellen kann nur gpt-image-2.5, und nur in ein Format mit Alphakanal.
  // JPEG kennt keine Transparenz — dort würde der Wunsch stillschweigend
  // verpuffen, deshalb wird auf PNG gewechselt statt ihn zu ignorieren.
  const transparent = Boolean(body.transparent) && (modelKey === 'flare' || modelKey === 'sunburst')
  const outputFormat: OpenAIFormat = transparent
    ? (body.outputFormat === 'webp' ? 'webp' : 'png')
    : (body.outputFormat ?? 'auto')
  console.log(`[openai] model=${modelId} ratio=${body.aspectRatio} resolution=${body.resolution} → size=${size} quality=${quality} format=${outputFormat} transparent=${transparent} hasRefs=${hasRefs}`)

  const headers = { Authorization: `Bearer ${apiKey}` }

  let fetchRes: globalThis.Response

  if (hasRefs) {
    // /v1/images/edits — multipart with reference image(s)
    const form = new FormData()
    form.append('model', modelId)
    form.append('prompt', prompt)
    form.append('size', size)
    form.append('quality', quality)
    if (outputFormat !== 'auto') form.append('output_format', outputFormat)
    if (transparent) form.append('background', 'transparent')
    form.append('n', '1')

    for (const [i, ref] of (body.referenceImages ?? []).entries()) {
      const bytes = Buffer.from(ref.data, 'base64')
      const blob = new Blob([new Uint8Array(bytes)], { type: ref.mimeType || 'image/jpeg' })
      const ext = (ref.mimeType?.split('/')[1] ?? 'jpg').replace('jpeg', 'jpg')
      form.append('image[]', blob, `reference-${i + 1}.${ext}`)
    }

    fetchRes = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers,
      body: form,
      signal,
    })
  } else {
    // /v1/images/generations — JSON
    fetchRes = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        prompt,
        size,
        quality,
        ...(outputFormat !== 'auto' ? { output_format: outputFormat } : {}),
        ...(transparent ? { background: 'transparent' } : {}),
        n: 1,
      }),
      signal,
    })
  }

  const data = await fetchRes.json() as OpenAIImageResponse
  if (!fetchRes.ok) {
    throw new Error(data.error?.message || `OpenAI error ${fetchRes.status}`)
  }

  const first = data.data?.[0]
  if (first?.b64_json) {
    // Detect actual MIME from magic bytes — OpenAI sometimes ignores output_format
    // (notably webp silently falls back to png), so trust the bytes, not the request.
    const mime = detectMime(first.b64_json)
    return { image: `data:${mime};base64,${first.b64_json}`, prompt }
  }
  if (first?.url) return { image: first.url, prompt }
  throw new Error('No image returned from OpenAI')
}

function detectMime(b64: string): string {
  const head = Buffer.from(b64.slice(0, 24), 'base64').subarray(0, 12)
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png'
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return 'image/webp'
  return 'image/png'
}

// ── Gemini caller ───────────────────────────────────────────────────────────

async function callGemini(
  body: GenerateBody,
  signal: AbortSignal,
  modelKey: 'pro' | 'flash' | 'nb21',
): Promise<{ image: string; prompt: string }> {
  const apiKey = process.env.GOOGLE_AI_API_KEY
  if (!apiKey) throw new Error('GOOGLE_AI_API_KEY not configured')

  const qualityHint = body.resolution ? QUALITY_HINT[body.resolution] ?? '' : ''
  const isAutoRatio = body.aspectRatio === 'auto'
  const nativeRatio = !isAutoRatio && body.aspectRatio && GEMINI_RATIOS.has(body.aspectRatio)
  const ratioHint = !isAutoRatio && body.aspectRatio && !nativeRatio ? `, ${body.aspectRatio} aspect ratio` : ''
  const enrichedPrompt = [body.prompt.trim(), qualityHint, ratioHint].filter(Boolean).join(', ')

  const imageConfig: Record<string, string> = {}
  if (body.resolution === '4K') imageConfig.imageSize = '4K'
  else if (body.resolution === '2K') imageConfig.imageSize = '2K'
  if (nativeRatio && body.aspectRatio) imageConfig.aspectRatio = body.aspectRatio

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_IDS[modelKey]}:generateContent?key=${apiKey}`

  const refParts = (body.referenceImages ?? []).map((img) => ({
    inlineData: { mimeType: img.mimeType, data: img.data },
  }))

  const fetchRes = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      contents: [{ parts: [...refParts, { text: enrichedPrompt }] }],
      generationConfig: {
        responseModalities: ['IMAGE', 'TEXT'],
        ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
      },
    }),
  })

  const data = await fetchRes.json() as GeminiResponse
  if (!fetchRes.ok) throw new Error(data.error?.message || `Gemini API error ${fetchRes.status}`)

  const parts = data.candidates?.[0]?.content?.parts ?? []
  const img = parts.find((part) => part.inlineData?.mimeType?.startsWith('image/'))
  if (!img?.inlineData) throw new Error('No image returned from Gemini')

  return {
    image: `data:${img.inlineData.mimeType};base64,${img.inlineData.data}`,
    prompt: enrichedPrompt,
  }
}

// ── Nano Banana 3 (Interactions-API) ────────────────────────────────────────
//
// Nano Banana 3 (seit 8.12.2026) läuft über Googles neuen Endpunkt
// /v1beta/interactions statt über generateContent: Felder in snake_case,
// Bilder als `{ type: 'image', mime_type, data }`, die Antwort in `steps[]`
// statt `candidates[]`. Neu gegenüber 2.1: echte Freistellung (Alphakanal)
// und das Zerlegen in Ebenen — beides hängt an diesem Aufruf.

export const NB3_MODEL_ID = 'gemini-nano-banana-3'

interface InteractionsResponse {
  steps?: Array<{
    type?: string
    content?: Array<{ type?: string; text?: string; data?: string; mime_type?: string }>
  }>
  error?: { message: string; code?: number }
}

export interface Nb3Anfrage {
  bilder: Array<{ mimeType: string; data: string }>
  text: string
  /** Wird zu `response_format`; leere Felder bleiben weg. */
  format: { aspect_ratio?: string; image_size?: string; mime_type?: string; background?: string }
  generationConfig?: Record<string, unknown>
  signal: AbortSignal
}

/** Ein Aufruf an Nano Banana 3. Liefert ALLE Bilder der Antwort, in Reihenfolge. */
export async function rufeNb3(a: Nb3Anfrage): Promise<Array<{ mimeType: string; data: string }>> {
  const apiKey = process.env.GOOGLE_AI_API_KEY
  if (!apiKey) throw new Error('GOOGLE_AI_API_KEY not configured')

  const format = Object.fromEntries(Object.entries(a.format).filter(([, w]) => w))
  const fetchRes = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, 'Api-Revision': '2026-05-20' },
    signal: a.signal,
    body: JSON.stringify({
      model: NB3_MODEL_ID,
      input: [
        ...a.bilder.map((b) => ({ type: 'image', mime_type: b.mimeType, data: b.data })),
        { type: 'text', text: a.text },
      ],
      response_modalities: ['text', 'image'],
      ...(a.generationConfig ? { generation_config: a.generationConfig } : {}),
      response_format: { type: 'image', ...format },
    }),
  })

  const data = await fetchRes.json().catch(() => ({})) as InteractionsResponse
  if (!fetchRes.ok) throw new Error(data.error?.message || `Gemini API error ${fetchRes.status}`)

  const bilder: Array<{ mimeType: string; data: string }> = []
  for (const step of data.steps ?? []) {
    if (step.type !== 'model_output') continue
    for (const teil of step.content ?? []) {
      if (teil.type === 'image' && teil.data) {
        bilder.push({ mimeType: teil.mime_type ?? detectMime(teil.data), data: teil.data })
      }
    }
  }
  if (bilder.length === 0) throw new Error('No image returned from Nano Banana 3')
  return bilder
}

async function callNb3(body: GenerateBody, signal: AbortSignal): Promise<{ image: string; prompt: string }> {
  const isAutoRatio = body.aspectRatio === 'auto'
  const nativeRatio = !isAutoRatio && body.aspectRatio && GEMINI_RATIOS.has(body.aspectRatio)
  const ratioHint = !isAutoRatio && body.aspectRatio && !nativeRatio ? `, ${body.aspectRatio} aspect ratio` : ''
  const prompt = [body.prompt.trim(), ratioHint].filter(Boolean).join(', ')
  // Freigestellt geht nur als PNG — JPEG mit Transparenz lehnt die API mit 400 ab.
  const transparent = Boolean(body.transparent)
  console.log(`[nb3] ratio=${body.aspectRatio} resolution=${body.resolution} transparent=${transparent} refs=${body.referenceImages?.length ?? 0}`)

  const [bild] = await rufeNb3({
    bilder: body.referenceImages ?? [],
    text: prompt,
    format: {
      aspect_ratio: nativeRatio ? body.aspectRatio : undefined,
      image_size: body.resolution === '1K' || body.resolution === '4K' ? body.resolution : '2K',
      ...(transparent ? { background: 'transparent', mime_type: 'image/png' } : {}),
    },
    signal,
  })
  return { image: `data:${bild.mimeType};base64,${bild.data}`, prompt }
}

// ── Route handler ───────────────────────────────────────────────────────────

export async function generateImage(req: Request, res: Response) {
  try {
    const body = req.body as GenerateBody
    if (!body.prompt?.trim()) return res.status(400).json({ error: 'Prompt is required' })

    // Unbekanntes fällt ausdrücklich auf die Voreinstellung zurück. Wichtig:
    // Die Liste muss jedes gültige Modell nennen — stand hier ein Name nicht
    // drin, landete er stillschweigend bei Gemini und der Nutzer bekam ein Bild
    // (und eine Rechnung) vom falschen Anbieter, ohne dass irgendwo ein Fehler
    // auftauchte. Kommt ein Modell dazu, gehört es HIER hinein.
    const ALLE_MODELLE: GenModel[] = ['flare', 'sunburst', 'openai', 'pro', 'flash', 'nb21', 'nb3']
    const gewuenscht = body.model as GenModel | undefined
    const modelKey: GenModel = ALLE_MODELLE.includes(gewuenscht as GenModel)
      ? (gewuenscht as GenModel)
      : 'nb3'
    if (gewuenscht && gewuenscht !== modelKey) {
      console.warn(`[generate] unbekanntes Modell "${gewuenscht}" — Rückfall auf ${modelKey}`)
    }
    console.log(`[generate] model=${modelKey} resolution=${body.resolution} ratio=${body.aspectRatio}`)

    const abortController = new AbortController()
    const abortTimeout = setTimeout(() => abortController.abort(), 270_000)

    try {
      const result = istOpenAI(modelKey)
        ? await callOpenAI(body, abortController.signal, modelKey)
        : modelKey === 'nb3'
        ? await callNb3(body, abortController.signal)
        : await callGemini(body, abortController.signal, modelKey)

      res.json({
        image: result.image,
        prompt: result.prompt,
        model: MODEL_LABELS[modelKey],
      })
    } finally {
      clearTimeout(abortTimeout)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    console.error('[generate] error:', message)
    res.status(500).json({ error: message })
  }
}
