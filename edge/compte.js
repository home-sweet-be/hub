// Compte client HomeSweet « maison » (home-sweet.be/pages/mon-compte).
//
// HomeSweet est sur les nouveaux comptes clients Shopify, non modifiables :
// on sert donc notre propre compte, connexion par lien magique uniquement.
// Tourne dans le Routing Middleware (Edge) : ne compte pas dans la limite
// de 12 fonctions Vercel Hobby. Web Crypto + fetch uniquement.
//
//   POST /api/compte/lien      { email }  → envoie le lien magique (Resend)
//   POST /api/compte/session   { t }      → échange le lien contre une session
//   GET  /api/compte/commandes            → commandes du client (Bearer session)
//
// Secrets : métachamps boutique HomeSweet hub.compte_cle (signature des
// liens et sessions) et hub.facture_cle (liens facture, vérifiés par
// api/shopify/receptions.js). Rien à configurer côté Vercel.

const HS_DOMAIN = 'homesweet-eirsgivr.myshopify.com'
const SITE = 'https://home-sweet.be'
const PAGE = SITE + '/pages/mon-compte'
const HUB = 'https://home-sweet.vercel.app'
const FROM = 'Home Sweet <compte@send.home-sweet.be>'
const LIEN_TTL_MS = 30 * 60 * 1000 // lien magique : 30 min
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // session : 30 jours
const ALLOWED_ORIGINS = new Set([
  'https://home-sweet.be',
  'https://www.home-sweet.be',
  'https://homesweet-eirsgivr.myshopify.com',
])

const encoder = new TextEncoder()
const EMAIL_RE = /^[^\s@"'\\]{1,64}@[^\s@"'\\]{1,190}\.[a-z]{2,}$/i

function hex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(value)))
}

function b64url(str) {
  const bytes = encoder.encode(str)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function unb64url(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(s + '==='.slice((s.length + 3) % 4))
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function makeToken(secret, purpose, email, ttl) {
  const payload = b64url(JSON.stringify({ p: purpose, e: email, x: Date.now() + ttl }))
  return `${payload}.${await hmac(secret, purpose + '.' + payload)}`
}

async function readToken(secret, purpose, token) {
  const [payload, sig] = String(token || '').split('.')
  if (!payload || !sig || !/^[0-9a-f]{64}$/.test(sig)) return null
  if (!safeEqual(await hmac(secret, purpose + '.' + payload), sig)) return null
  let data
  try {
    data = JSON.parse(unb64url(payload))
  } catch {
    return null
  }
  if (data?.p !== purpose || !data.e || !(Date.now() < Number(data.x))) return null
  return String(data.e)
}

async function shopify(query, variables) {
  const token = process.env.SHOPIFY_ADMIN_TOKEN_HOMESWEET
  const version = process.env.SHOPIFY_API_VERSION || '2025-07'
  const r = await fetch(`https://${HS_DOMAIN}/admin/api/${version}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  if (!r.ok) throw new Error(`Shopify HTTP ${r.status}`)
  const data = await r.json()
  if (data.errors) throw new Error('Shopify: ' + JSON.stringify(data.errors).slice(0, 300))
  return data.data
}

let keysCache = null
async function getKeys() {
  if (keysCache && Date.now() - keysCache.at < 10 * 60 * 1000) return keysCache
  const d = await shopify(`{ shop {
    compte: metafield(namespace: "hub", key: "compte_cle") { value }
    facture: metafield(namespace: "hub", key: "facture_cle") { value }
  } }`)
  const compte = d?.shop?.compte?.value || ''
  const facture = d?.shop?.facture?.value || ''
  if (compte.length < 32) throw new Error('hub.compte_cle manquant')
  keysCache = { compte, facture, at: Date.now() }
  return keysCache
}

function json(body, status, origin) {
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' }
  if (origin) {
    headers['access-control-allow-origin'] = origin
    headers['vary'] = 'Origin'
  }
  return new Response(JSON.stringify(body), { status, headers })
}

const ORDER_FIELDS = `
  id name email createdAt cancelledAt cancelReason
  displayFinancialStatus displayFulfillmentStatus tags
  customAttributes { key value }
  subtotalPriceSet { shopMoney { amount currencyCode } }
  totalDiscountsSet { shopMoney { amount } }
  totalShippingPriceSet { shopMoney { amount } }
  totalTaxSet { shopMoney { amount } }
  totalRefundedSet { shopMoney { amount } }
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  totalOutstandingSet { shopMoney { amount } }
  shippingLine { title }
  discountCodes
  shippingAddress { name address1 address2 zip city country }
  billingAddress { name address1 address2 zip city country }
  fulfillments(first: 5) { createdAt trackingInfo { url number company } }
  metafield(namespace: "custom", key: "date_de_livraison_client") { value }
  lineItems(first: 50) { nodes {
    title variantTitle quantity currentQuantity
    image { url(transform: { maxWidth: 240, maxHeight: 240, crop: CENTER }) }
    product { handle onlineStoreUrl }
    customAttributes { key value }
    originalUnitPriceSet { shopMoney { amount } }
    discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } }
    originalTotalSet { shopMoney { amount } }
    discountedTotalSet { shopMoney { amount } }
  } }
`

async function ordersFor(email) {
  // Recherche Shopify approximative : on revérifie l'email exact ensuite.
  const d = await shopify(
    `query($q: String!) {
      orders(first: 50, sortKey: CREATED_AT, reverse: true, query: $q) { nodes { ${ORDER_FIELDS} } }
      customers(first: 1, query: $q) { nodes { firstName lastName defaultAddress { name address1 address2 zip city country } } }
    }`,
    { q: `email:"${email}"` }
  )
  const orders = (d?.orders?.nodes || []).filter(
    (o) => String(o.email || '').toLowerCase() === email
  )
  return { orders, customer: d?.customers?.nodes?.[0] || null }
}

const n = (set) => Number(set?.shopMoney?.amount || 0)

async function shapeOrder(o, keys) {
  const num = String(o.name).replace(/^#/, '')
  const attrs = Object.fromEntries((o.customAttributes || []).map((a) => [a.key, a.value]))
  let facture = null
  if (keys.facture && keys.facture.length >= 32 && !o.cancelledAt) {
    const k = await hmac(keys.facture, `homesweet:${num}`)
    facture = `${HUB}/facture/${encodeURIComponent(num)}?store=homesweet&k=${k}`
  }
  return {
    name: o.name,
    createdAt: o.createdAt,
    cancelledAt: o.cancelledAt,
    cancelReason: o.cancelReason,
    financial: o.displayFinancialStatus,
    fulfillment: o.displayFulfillmentStatus,
    tags: o.tags || [],
    deliveryDate: attrs['Delivery Date'] || o.metafield?.value || '',
    currency: o.currentTotalPriceSet?.shopMoney?.currencyCode || 'EUR',
    subtotal: n(o.subtotalPriceSet),
    discounts: n(o.totalDiscountsSet),
    discountCodes: o.discountCodes || [],
    shipping: n(o.totalShippingPriceSet),
    shippingTitle: o.shippingLine?.title || '',
    tax: n(o.totalTaxSet),
    refunded: n(o.totalRefundedSet),
    total: n(o.currentTotalPriceSet),
    outstanding: n(o.totalOutstandingSet),
    shippingAddress: o.shippingAddress,
    billingAddress: o.billingAddress,
    fulfillments: (o.fulfillments || []).map((f) => ({
      createdAt: f.createdAt,
      tracking: (f.trackingInfo || [])[0] || null,
    })),
    items: (o.lineItems?.nodes || []).map((li) => ({
      title: li.title,
      variant: li.variantTitle && !/default title/i.test(li.variantTitle) ? li.variantTitle : '',
      qty: li.currentQuantity ?? li.quantity,
      image: li.image?.url || '',
      url: li.product?.onlineStoreUrl ? `/products/${li.product.handle}` : '',
      props: (li.customAttributes || [])
        .filter((a) => a.value && !String(a.key).startsWith('_'))
        .map((a) => [a.key, a.value]),
      unit: n(li.originalUnitPriceSet),
      unitFinal: n(li.discountedUnitPriceAfterAllDiscountsSet),
      lineOriginal: n(li.originalTotalSet),
      lineFinal: n(li.discountedTotalSet),
    })),
    facture,
  }
}

function emailHtml(link) {
  return `<!doctype html><html><body style="margin:0;background:#f6f3ef;font-family:Helvetica,Arial,sans-serif;color:#2b2522">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:4px">
  <tr><td style="padding:40px 40px 8px;font-size:22px;letter-spacing:.04em">Home Sweet</td></tr>
  <tr><td style="padding:8px 40px 0;font-size:15px;line-height:1.6">Bonjour,<br><br>Voici votre lien de connexion à votre espace client Home Sweet. Il est valable 30 minutes.</td></tr>
  <tr><td style="padding:28px 40px"><a href="${link}" style="display:inline-block;background:#2b2522;color:#fff;text-decoration:none;padding:16px 32px;font-size:13px;letter-spacing:.1em;text-transform:uppercase">Accéder à mon compte</a></td></tr>
  <tr><td style="padding:0 40px 40px;font-size:12px;line-height:1.6;color:#8a7f78">Si vous n'avez pas demandé ce lien, ignorez simplement cet e-mail : personne ne pourra accéder à votre compte sans lui.</td></tr>
  </table></td></tr></table></body></html>`
}

export function isCompteRoute(pathname) {
  return pathname.startsWith('/api/compte/')
}

export async function handleCompte(request) {
  const url = new URL(request.url)
  const reqOrigin = request.headers.get('origin') || ''
  const origin = ALLOWED_ORIGINS.has(reqOrigin) ? reqOrigin : null

  if (request.method === 'OPTIONS') {
    if (!origin) return new Response(null, { status: 403 })
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, authorization',
        'access-control-max-age': '86400',
        vary: 'Origin',
      },
    })
  }

  try {
    const keys = await getKeys()

    if (url.pathname === '/api/compte/lien' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}))
      const email = String(body?.email || '').trim().toLowerCase()
      if (!EMAIL_RE.test(email)) return json({ error: 'email' }, 400, origin)
      // N'envoie que si l'adresse a passé commande ; réponse identique sinon
      // (on ne révèle pas qui est client).
      const { orders } = await ordersFor(email)
      if (orders.length) {
        const t = await makeToken(keys.compte, 'lien', email, LIEN_TTL_MS)
        const link = `${PAGE}?t=${encodeURIComponent(t)}`
        const r = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: FROM,
            to: [email],
            subject: 'Votre lien de connexion Home Sweet',
            html: emailHtml(link),
          }),
        })
        if (!r.ok) {
          console.error('[compte/lien] resend', r.status, (await r.text()).slice(0, 200))
          return json({ error: 'envoi' }, 502, origin)
        }
      }
      return json({ ok: true }, 200, origin)
    }

    if (url.pathname === '/api/compte/session' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}))
      const email = await readToken(keys.compte, 'lien', body?.t)
      if (!email) return json({ error: 'lien' }, 401, origin)
      const session = await makeToken(keys.compte, 'session', email, SESSION_TTL_MS)
      return json({ session, email }, 200, origin)
    }

    if (url.pathname === '/api/compte/commandes' && request.method === 'GET') {
      const auth = request.headers.get('authorization') || ''
      const email = await readToken(
        keys.compte,
        'session',
        auth.startsWith('Bearer ') ? auth.slice(7) : ''
      )
      if (!email) return json({ error: 'session' }, 401, origin)
      const { orders, customer } = await ordersFor(email)
      const shaped = []
      for (const o of orders) shaped.push(await shapeOrder(o, keys))
      return json(
        {
          email,
          customer: customer
            ? {
                firstName: customer.firstName || '',
                lastName: customer.lastName || '',
                address: customer.defaultAddress || null,
              }
            : null,
          orders: shaped,
        },
        200,
        origin
      )
    }

    return json({ error: 'not found' }, 404, origin)
  } catch (e) {
    console.error('[compte]', e?.message || e)
    return json({ error: 'serveur' }, 500, origin)
  }
}
