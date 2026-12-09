import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import multer from 'multer'
import path from 'path'
import { fileURLToPath } from 'url'
import { analyzeImages } from './analyze.js'
import { generateImage } from './generate.js'
import { zerlegeInEbenen, bearbeiteEbene } from './ebenen.js'
import { holeBild } from './bildholen.js'
import { pruefeErgebnis } from './pruefung.js'
import { optimierePrompt } from './optimieren.js'
import { mountAuthRoutes, requireAuth, isAuthEnabled } from './auth.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const app = express()

// Multer: memory storage, max 10 files, 50MB each
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']
    // Also allow by extension when MIME type is missing (e.g. drag-and-drop on macOS)
    const ext = (file.originalname.split('.').pop() ?? '').toLowerCase()
    const allowedExts = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'pdf']
    if (allowed.includes(file.mimetype) || allowedExts.includes(ext)) {
      cb(null, true)
    } else {
      cb(new Error(`Unsupported file type: ${file.mimetype}`))
    }
  }
})

app.use(cors())
app.use(express.json({ limit: '100mb' }))

// Auth routes (login/logout/me) — always mounted; no-op if AUTH_USERS not set
mountAuthRoutes(app)

// API Routes (protected by requireAuth — pass-through if auth disabled)
app.post('/api/analyze', requireAuth, upload.array('images', 10), analyzeImages)
app.post('/api/generate', requireAuth, generateImage)
// Bild von einer Adresse holen — für das Einfügen aus dem Browser, wenn in der
// Zwischenablage nur ein Verweis statt eines Bildes liegt.
app.post('/api/bild-holen', requireAuth, holeBild)
// Das erzeugte Bild gegen Referenzen und Auftrag halten — die Grundlage
// fürs Nachschärfen.
app.post('/api/pruefen', requireAuth, pruefeErgebnis)
// Den Prompt selbst verbessern, wenn ein Ergebnis nicht getaugt hat.
app.post('/api/optimieren', requireAuth, optimierePrompt)
// Ein Bild in Ebenen zerlegen (Nano Banana 3) — zum Weiterbearbeiten.
app.post('/api/ebenen', requireAuth, zerlegeInEbenen)
// Eine einzelne Ebene ändern oder eine neue hinzufügen.
app.post('/api/ebene-bearbeiten', requireAuth, bearbeiteEbene)

// Serve React build in production
const clientBuildPath = path.join(__dirname, '../client')
app.use(express.static(clientBuildPath))
app.get('*', (_req, res) => {
  res.sendFile(path.join(clientBuildPath, 'index.html'))
})

const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3001

app.listen(PORT, () => {
  console.log(`🍌 HERON AI Studio`)
  console.log(`   Server running on http://localhost:${PORT}`)
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('   ⚠️  ANTHROPIC_API_KEY not set — prompt analysis will fail')
  }
  if (!process.env.GOOGLE_AI_API_KEY) {
    console.warn('   ⚠️  GOOGLE_AI_API_KEY not set — image generation will fail')
  }
  console.log(`   🔐 Auth: ${isAuthEnabled() ? 'enabled' : 'disabled (no AUTH_USERS/AUTH_SECRET)'}`)
})
