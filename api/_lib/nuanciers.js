// Suivi des nuanciers textile (échantillons de couleur) prêtés aux clients.
// Dossier « _lib » : pas une fonction Vercel (limite Hobby de 12), importé
// par api/notifications/index.js (?vue=nuanciers).
//
// Une commande « nuancier » = une commande qui contient le produit
// echantillons-de-textile (ou une ligne dont le titre parle de nuancier /
// échantillons). Le montant payé pour ces lignes sert de caution.
//
// Calendrier, compté en jours depuis la commande :
//   J+0   commande
//   J+5   reçu (estimation, on ne suit pas le colis)
//   J+20  1er rappel « pensez à nous renvoyer le nuancier »
//   J+24, J+27  relances
//   J+30  dernier rappel = échéance. Au-delà : caution à retenir.
//
// État porté par Shopify, comme le reste du hub :
//   tags de commande  NuancierRetourne | NuancierLivreur | NuancierCautionRetenue
//   métachamp commande hub.nuancier_rappels (json) : [{ n, at, id }]

import { Resend } from 'resend'

export const PRODUIT_HANDLE = 'echantillons-de-textile'
export const JOUR_RECU = 5
export const JOURS_RAPPEL = [20, 24, 27, 30]
export const JOUR_ECHEANCE = 30
// Rappels automatiques seulement pour les commandes passées à partir de
// cette date : les nuanciers plus anciens (déjà tous au-delà de J+20)
// recevraient sinon une salve de mails le jour de la mise en service.
// Pour eux, le hub propose l'envoi manuel.
export const AUTO_DEPUIS = '2026-12-01'
const LOOKBACK_JOURS = 200

export const TAG = {
  retourne: 'NuancierRetourne',
  livreur: 'NuancierLivreur',
  retenue: 'NuancierCautionRetenue',
}
const TAGS_STATUT = Object.values(TAG)

const MF_NS = 'hub'
const MF_KEY = 'nuancier_rappels'

const FROM = process.env.EMAIL_FROM || 'Dazzuro <livraison@send.home-sweet.be>'
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'commandes@dazzuro.com'
const SUPPORT_PHONE = (process.env.SUPPORT_PHONE || '+32 71 18 88 63').trim()
const ADRESSE_RETOUR = [
  'SILK ROAD INVEST',
  'Rue d’Insevaux 151',
  '5020 Malonne',
  'Belgique',
]
const PAYS_LIVREUR = new Set(['BE', 'LU'])

const DAY = 86400000

// ── Shopify ────────────────────────────────────────────────────────────────

async function gql(store, query, variables) {
  const version = process.env.SHOPIFY_API_VERSION || '2025-04'
  const r = await fetch(`https://${store.domain}/admin/api/${version}/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': store.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const json = await r.json().catch(() => ({}))
  if (!r.ok || json.errors) throw new Error('Shopify: ' + JSON.stringify(json.errors || json))
  return json.data
}

const ORDERS_QUERY = `
  query nuanciers($q: String!, $after: String) {
    orders(first: 100, query: $q, sortKey: CREATED_AT, reverse: true, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        name
        createdAt
        cancelledAt
        displayFinancialStatus
        displayFulfillmentStatus
        tags
        email
        currencyCode
        customer { id firstName lastName email }
        shippingAddress { firstName lastName city countryCodeV2 }
        billingAddress { countryCodeV2 }
        metafield(namespace: "${MF_NS}", key: "${MF_KEY}") { value }
        lineItems(first: 30) {
          nodes {
            title
            quantity
            product { handle }
            discountedTotalSet { shopMoney { amount } }
          }
        }
      }
    }
  }
`

async function fetchOrders(store) {
  const since = new Date(Date.now() - LOOKBACK_JOURS * DAY).toISOString().slice(0, 10)
  const out = []
  let after = null
  for (let i = 0; i < 10; i++) {
    const data = await gql(store, ORDERS_QUERY, { q: `created_at:>=${since}`, after })
    out.push(...data.orders.nodes)
    if (!data.orders.pageInfo.hasNextPage) break
    after = data.orders.pageInfo.endCursor
  }
  return out
}

function isNuancierLine(l) {
  if (l?.product?.handle === PRODUIT_HANDLE) return true
  return /nuancier|échantillons? de (textile|tissu)/i.test(l?.title || '')
}

// ── Calcul des lignes ──────────────────────────────────────────────────────

function addDays(iso, n) {
  return new Date(new Date(iso).getTime() + n * DAY).toISOString()
}

// Jours écoulés, en dates calendaires de Bruxelles (un rappel « J+20 » part le
// 20e jour, quelle que soit l'heure de la commande).
function brusselsDay(d) {
  const s = new Date(d).toLocaleDateString('en-CA', { timeZone: 'Europe/Brussels' })
  return Date.parse(s + 'T00:00:00Z') / DAY
}
function ageJours(iso, now = Date.now()) {
  return brusselsDay(now) - brusselsDay(iso)
}

function parseRappels(mf) {
  try {
    const v = JSON.parse(mf?.value || '[]')
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

function clientName(o) {
  const c = o.customer
  const n = [c?.firstName, c?.lastName].filter(Boolean).join(' ').trim()
  if (n) return n
  return [o.shippingAddress?.firstName, o.shippingAddress?.lastName].filter(Boolean).join(' ').trim()
}

export function buildRows(orders, now = Date.now()) {
  // Commandes « meuble » (au moins une ligne hors nuancier), par client, pour
  // repérer ceux qui ont commandé leur canapé après le nuancier.
  const meublesParClient = new Map()
  for (const o of orders) {
    if (o.cancelledAt) continue
    const lignes = o.lineItems?.nodes || []
    const meuble = lignes.some(
      (l) => !isNuancierLine(l) && Number(l.discountedTotalSet?.shopMoney?.amount || 0) > 0
    )
    if (!meuble) continue
    const key = o.customer?.id || (o.email || '').toLowerCase()
    if (!key) continue
    if (!meublesParClient.has(key)) meublesParClient.set(key, [])
    meublesParClient.get(key).push({ name: o.name, createdAt: o.createdAt })
  }

  const rows = []
  for (const o of orders) {
    const lignes = (o.lineItems?.nodes || []).filter(isNuancierLine)
    if (!lignes.length) continue

    const caution = lignes.reduce(
      (s, l) => s + Number(l.discountedTotalSet?.shopMoney?.amount || 0),
      0
    )
    const pays = o.shippingAddress?.countryCodeV2 || o.billingAddress?.countryCodeV2 || null
    const age = ageJours(o.createdAt, now)
    const rappels = parseRappels(o.metafield)
    const tags = o.tags || []

    const key = o.customer?.id || (o.email || '').toLowerCase()
    const canape = (meublesParClient.get(key) || []).find(
      (m) => m.name !== o.name && new Date(m.createdAt) >= new Date(o.createdAt) - DAY
    )

    let statut
    let auto = null // raison si le statut est déduit plutôt que posé à la main
    if (o.cancelledAt || o.displayFinancialStatus === 'REFUNDED') statut = 'rembourse'
    else if (tags.includes(TAG.retourne)) statut = 'retourne'
    else if (tags.includes(TAG.retenue)) statut = 'retenue'
    else if (tags.includes(TAG.livreur)) statut = 'livreur'
    else if (canape && PAYS_LIVREUR.has(pays)) {
      statut = 'livreur'
      auto = `Canapé commandé (${canape.name}) : récupération à la livraison`
    } else if (age < JOUR_RECU) statut = 'envoi'
    else if (age < JOURS_RAPPEL[0]) statut = 'chez_client'
    else if (age <= JOUR_ECHEANCE) statut = 'relances'
    else statut = 'retard'

    const actif = ['envoi', 'chez_client', 'relances'].includes(statut)
    const envoyes = new Set(rappels.map((r) => r.n))
    const prochainIdx = JOURS_RAPPEL.findIndex((_, i) => !envoyes.has(i + 1))
    const prochain =
      actif && prochainIdx >= 0
        ? { n: prochainIdx + 1, jour: JOURS_RAPPEL[prochainIdx], date: addDays(o.createdAt, JOURS_RAPPEL[prochainIdx]) }
        : null

    rows.push({
      id: o.id,
      orderName: o.name,
      createdAt: o.createdAt,
      client: clientName(o),
      email: (o.email || o.customer?.email || '').trim(),
      pays,
      ville: o.shippingAddress?.city || null,
      caution: Math.round(caution * 100) / 100,
      devise: o.currencyCode || 'EUR',
      fulfillment: o.displayFulfillmentStatus,
      age,
      statut,
      statutAuto: auto,
      canapeCommande: canape ? canape.name : null,
      livreurPossible: PAYS_LIVREUR.has(pays),
      autoRappels: o.createdAt.slice(0, 10) >= AUTO_DEPUIS,
      rappels,
      prochain,
      dates: {
        recu: addDays(o.createdAt, JOUR_RECU),
        premierRappel: addDays(o.createdAt, JOURS_RAPPEL[0]),
        echeance: addDays(o.createdAt, JOUR_ECHEANCE),
      },
    })
  }
  return rows
}

export async function listNuanciers(store) {
  const orders = await fetchOrders(store)
  return buildRows(orders)
}

// ── Email ──────────────────────────────────────────────────────────────────

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]
  )
}

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString('fr-BE', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'Europe/Brussels',
  })
}

function fmtMoney(n, devise = 'EUR') {
  return new Intl.NumberFormat('fr-BE', { style: 'currency', currency: devise }).format(n)
}

// Ton selon le rang du rappel : d'abord un rappel aimable, puis de plus en
// plus net à l'approche de l'échéance.
const TON = {
  1: {
    sujet: (o) => `N’oubliez pas de nous retourner votre nuancier (commande ${o})`,
    titre: 'Pensez à nous retourner votre nuancier',
    intro: (d) =>
      `Il y a quelques semaines, vous avez reçu notre nuancier textile. Nous espérons qu’il vous a aidé à trouver la bonne matière ! Merci de nous le retourner au plus tard le <strong>${d}</strong>.`,
  },
  2: {
    sujet: (o) => `Rappel : votre nuancier est à nous retourner (commande ${o})`,
    titre: 'Votre nuancier est toujours chez vous',
    intro: (d) =>
      `Petit rappel : nous n’avons pas encore reçu votre nuancier textile en retour. Merci de nous le renvoyer avant le <strong>${d}</strong>.`,
  },
  3: {
    sujet: (o) => `Plus que quelques jours pour retourner votre nuancier (commande ${o})`,
    titre: 'Plus que quelques jours',
    intro: (d) =>
      `Votre nuancier textile doit nous parvenir au plus tard le <strong>${d}</strong>. Il ne reste que quelques jours.`,
  },
  4: {
    sujet: (o) => `Dernier rappel : retour de votre nuancier (commande ${o})`,
    titre: 'Dernier rappel',
    intro: (d) =>
      `C’est aujourd’hui, le <strong>${d}</strong>, la date limite pour nous retourner votre nuancier textile. Si vous l’avez déjà posté, merci de nous envoyer la preuve de dépôt en réponse à cet e-mail.`,
  },
}

export function renderRappel(row, n) {
  const ton = TON[Math.min(Math.max(n, 1), 4)]
  const prenom = (row.client || '').split(/\s+/)[0]
  const greeting = prenom ? `Bonjour ${esc(prenom)},` : 'Bonjour,'
  const echeance = fmtDate(row.dates.echeance)
  const caution =
    row.caution > 0
      ? `<p style="margin:0 0 16px;color:#4a4a4f;font-size:14px;line-height:1.55;">
          Le montant payé pour le nuancier (<strong>${esc(fmtMoney(row.caution, row.devise))}</strong>)
          tient lieu de caution : sans retour de votre part à cette date, nous serons
          contraints de la conserver.
        </p>`
      : ''

  const livreur = row.livreurPossible
    ? `<div style="margin:0 0 16px;padding:16px 18px;background:#eef6f0;border:1px solid #cfe5d6;border-radius:12px;">
        <p style="margin:0 0 6px;font-size:14px;font-weight:600;color:#1d1d1f;">🚚 Vous commandez votre canapé ?</p>
        <div style="margin:0;color:#4a4a4f;font-size:14px;line-height:1.55;">
          Vous êtes livré en Belgique ou au Luxembourg : si vous passez commande, notre livreur
          peut <strong>récupérer le nuancier le jour de la livraison de votre canapé</strong>.
          Inutile alors de nous l’envoyer : gardez-le de côté et prévenez-nous en répondant à cet e-mail.
        </div>
      </div>`
    : ''

  const tel = SUPPORT_PHONE
    ? ` ou appelez-nous au <a href="tel:${esc(SUPPORT_PHONE.replace(/\s/g, ''))}" style="color:#1c1a17;">${esc(SUPPORT_PHONE)}</a>`
    : ''

  const html = `<!doctype html>
<html lang="fr">
  <body style="margin:0;padding:0;background:#f6f5f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
    <div style="max-width:560px;margin:0 auto;padding:32px 16px;">
      <div style="background:#ffffff;border-radius:16px;padding:32px 28px;box-shadow:0 1px 3px rgba(0,0,0,0.04);">
        <h1 style="margin:0 0 18px;font-size:22px;font-weight:600;color:#1d1d1f;letter-spacing:-0.01em;">${ton.titre}</h1>
        <p style="margin:0 0 14px;color:#1d1d1f;font-size:15px;">${greeting}</p>
        <p style="margin:0 0 18px;color:#4a4a4f;font-size:15px;line-height:1.5;">${ton.intro(esc(echeance))}</p>

        <div style="margin:0 0 18px;padding:16px 18px;background:#f6f5f2;border-radius:12px;">
          <p style="margin:0 0 6px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#8a8a8e;">Adresse de retour</p>
          <p style="margin:0;color:#1d1d1f;font-size:15px;line-height:1.5;">${ADRESSE_RETOUR.map(esc).join('<br/>')}</p>
          <p style="margin:8px 0 0;color:#8a8a8e;font-size:13px;">Merci d’indiquer votre numéro de commande <strong>${esc(row.orderName)}</strong> dans le colis.</p>
        </div>

        ${caution}
        ${livreur}

        <p style="margin:0 0 16px;color:#4a4a4f;font-size:14px;line-height:1.55;">
          Une question ? Écrivez-nous à <a href="mailto:${SUPPORT_EMAIL}" style="color:#1c1a17;">${SUPPORT_EMAIL}</a>${tel}.
        </p>
        <p style="margin:0;color:#8a8a8e;font-size:12px;line-height:1.5;">
          Si vous nous avez déjà retourné le nuancier, merci et ne tenez pas compte de ce message.<br/>— L’équipe Dazzuro
        </p>
      </div>
    </div>
  </body>
</html>`
  return { subject: ton.sujet(row.orderName), html }
}

// ── Actions ────────────────────────────────────────────────────────────────

async function saveRappels(store, orderId, rappels) {
  const data = await gql(
    store,
    `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { message } } }`,
    { m: [{ ownerId: orderId, namespace: MF_NS, key: MF_KEY, type: 'json', value: JSON.stringify(rappels) }] }
  )
  const err = data.metafieldsSet.userErrors
  if (err.length) throw new Error(err.map((e) => e.message).join(', '))
}

export async function sendRappel(store, row, n) {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) throw new Error('Missing RESEND_API_KEY')
  if (!row.email) throw new Error('Pas d’e-mail sur la commande')
  const { subject, html } = renderRappel(row, n)
  const { data, error } = await new Resend(apiKey).emails.send({
    from: FROM,
    to: row.email,
    replyTo: SUPPORT_EMAIL,
    subject,
    html,
  })
  if (error) throw new Error(error.message || String(error))
  const rappels = [...row.rappels, { n, at: new Date().toISOString(), id: data?.id || null }]
  await saveRappels(store, row.id, rappels)
  return { n, id: data?.id || null }
}

export async function setStatut(store, orderId, statut) {
  const add = statut ? TAG[statut] : null
  if (statut && !add) throw new Error('Statut inconnu : ' + statut)
  const remove = TAGS_STATUT.filter((t) => t !== add)
  await gql(
    store,
    `mutation($id: ID!, $t: [String!]!) { tagsRemove(id: $id, tags: $t) { userErrors { message } } }`,
    { id: orderId, t: remove }
  )
  if (add) {
    await gql(
      store,
      `mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`,
      { id: orderId, t: [add] }
    )
  }
}

// Passage quotidien (cron Vercel) : pour chaque nuancier encore chez le
// client, envoie le rappel du jour s'il n'est pas déjà parti. Un seul mail
// par commande et par passage, même si plusieurs échéances ont été manquées.
export async function runCron(store, { dryRun = false } = {}) {
  const rows = await listNuanciers(store)
  const report = []
  for (const row of rows) {
    if (!row.autoRappels || row.statut !== 'relances' || !row.email) continue
    const envoyes = new Set(row.rappels.map((r) => r.n))
    let du = 0
    JOURS_RAPPEL.forEach((j, i) => {
      if (row.age >= j) du = i + 1
    })
    if (!du || envoyes.has(du)) continue
    if (dryRun) {
      report.push({ order: row.orderName, n: du, dryRun: true })
      continue
    }
    try {
      const r = await sendRappel(store, row, du)
      report.push({ order: row.orderName, ...r })
    } catch (e) {
      report.push({ order: row.orderName, n: du, error: e.message || String(e) })
    }
  }
  return report
}
