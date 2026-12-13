import { next } from '@vercel/functions'
import { handleCompte, isCompteRoute } from './edge/compte.js'

// Vercel Routing Middleware — tourne AVANT les fonctions api/*.js, sur une
// couche à part qui ne compte pas dans la limite de 12 fonctions Hobby.
// Protège les endpoints internes du hub par un token partagé ; laisse
// passer les endpoints utilisés par les pages publiques (réservation
// client, facture) sans authentification.
// Runtime Edge (par défaut) : Web Crypto uniquement, pas d'API Node.
export const config = {
  matcher: ['/api/:path*'],
}

const LOGIN_PATH = '/api/__login'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 jours

// Endpoints appelés directement par les pages publiques (planification
// livraison, facture) — pas de mot de passe Alessandro à ce stade.
const PUBLIC_API_PATHS = new Set([
  '/api/shopify/verify-order',
  '/api/shopify/order-set-delivery-date',
  '/api/email/booking-notify',
])

const encoder = new TextEncoder()

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(value))
  return toHex(sig)
}

async function makeToken(secret) {
  const exp = Date.now() + SESSION_TTL_MS
  return `${exp}.${await sign(String(exp), secret)}`
}

async function verifyToken(token, secret) {
  if (!token) return false
  const [exp, sig] = String(token).split('.')
  if (!exp || !sig) return false
  if (!Number.isFinite(Number(exp)) || Date.now() > Number(exp)) return false
  const expected = await sign(exp, secret)
  if (expected.length !== sig.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i)
  }
  return diff === 0
}

function unauthorized(message) {
  return new Response(JSON.stringify({ error: message || 'unauthorized' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })
}

export default async function middleware(request) {
  const url = new URL(request.url)
  const { pathname } = url

  // Lookup facture publique (lien « Facture » du compte client Dazzuro) :
  // un seul numéro de commande, et une clé signée `k` que receptions.js
  // vérifie (HMAC du numéro avec le métachamp boutique hub.facture_cle).
  // Sans `k`, la requête passe par la vérification du token du hub.
  // Compte client HomeSweet (lien magique) : routes servies ici même.
  if (isCompteRoute(pathname)) return handleCompte(request)

  if (pathname === '/api/shopify/receptions') {
    const q = url.searchParams.get('q') || ''
    const k = url.searchParams.get('k') || ''
    const store = (url.searchParams.get('store') || 'dazzuro').toLowerCase()
    if (
      /^name:#?[A-Za-z]{0,4}\d{1,10}$/.test(q) &&
      /^[0-9a-f]{64}$/.test(k) &&
      (store === 'dazzuro' || store === 'homesweet')
    ) {
      return next()
    }
  } else if (PUBLIC_API_PATHS.has(pathname)) {
    return next()
  } else if (
    pathname === '/api/notifications' &&
    url.searchParams.get('vue') === 'nuanciers' &&
    url.searchParams.get('run') === 'cron' &&
    request.method === 'GET'
  ) {
    // Cron Vercel des rappels nuanciers. Avec CRON_SECRET posé sur Vercel,
    // le cron envoie « Bearer <CRON_SECRET> » et on l'exige. Sans, on laisse
    // passer : le passage est idempotent (chaque rappel n'est envoyé qu'une
    // fois, à sa date) et ne renvoie que les n° de commande traités.
    const cronSecret = process.env.CRON_SECRET
    const auth = request.headers.get('authorization') || ''
    if (!cronSecret || auth === `Bearer ${cronSecret}`) return next()
  }

  const secret = process.env.HUB_AUTH_SECRET
  const password = process.env.HUB_PASSWORD
  if (!secret || !password) {
    // Pas configuré : ne pas casser le hub tant que les variables d'env
    // ne sont pas posées côté Vercel.
    return next()
  }

  if (pathname === LOGIN_PATH) {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'method not allowed' }), {
        status: 405,
        headers: { 'content-type': 'application/json' },
      })
    }
    let supplied
    try {
      const body = await request.json()
      supplied = String(body?.password || '')
    } catch {
      return unauthorized('bad request')
    }
    if (supplied !== password) return unauthorized('invalid password')
    return new Response(JSON.stringify({ token: await makeToken(secret) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const authHeader = request.headers.get('authorization') || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  if (!(await verifyToken(token, secret))) return unauthorized()

  return next()
}
