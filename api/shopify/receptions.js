import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { resolveStore } from '../_lib/store.js'
const API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-04'

// withTx ajoute les transactions + montants reçus/dus (diagnostic paiements,
// activé via ?withTx=1). Off par défaut pour ne pas alourdir la liste normale.
const buildQuery = (withTx) => `
  query receptions($first: Int!, $query: String!, $after: String) {
    orders(first: $first, query: $query, sortKey: CREATED_AT, reverse: true, after: $after) {
      edges {
        node {
          id
          name
          email
          phone
          createdAt
          tags
          totalPriceSet { shopMoney { amount currencyCode } }
          currentTotalPriceSet { shopMoney { amount currencyCode } }
          displayFinancialStatus
          ${withTx ? `
          totalReceivedSet { shopMoney { amount } }
          totalOutstandingSet { shopMoney { amount } }
          transactions(first: 20) {
            kind
            status
            gateway
            processedAt
            amountSet { shopMoney { amount } }
          }
          ` : ''}
          coutBackfill: metafield(namespace: "custom", key: "cout_backfill") { value }
          shippingAddress {
            name
            address1
            address2
            city
            province
            provinceCode
            zip
            country
            countryCode
            latitude
            longitude
          }
          customer {
            id
            firstName
            lastName
            tags
          }
          shippingLines(first: 1) {
            edges {
              node {
                title
                code
                discountedPriceSet { shopMoney { amount currencyCode } }
              }
            }
          }
          lineItems(first: 20) {
            edges {
              node {
                id
                title
                quantity
                currentQuantity
                variantTitle
                vendor
                sku
                image { url altText }
                discountedTotalSet { shopMoney { amount currencyCode } }
                originalUnitPriceSet { shopMoney { amount } }
                customAttributes { key value }
                variant {
                  id
                  sku
                  inventoryQuantity
                  inventoryItem {
                    id
                    unitCost { amount currencyCode }
                  }
                }
              }
            }
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`

// Clé des liens facture : métachamp boutique `hub.facture_cle` (Dazzuro),
// lue aussi par le thème (filtre Liquid hmac_sha256) pour signer le lien.
// Gardée en mémoire le temps de vie de l'instance.
let factureKeyCache = null

async function getFactureKey(shop) {
  if (factureKeyCache && Date.now() - factureKeyCache.at < 10 * 60 * 1000) {
    return factureKeyCache.value
  }
  const r = await fetch(
    `https://${shop.domain}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: 'POST',
      headers: {
        'X-Shopify-Access-Token': shop.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query:
          '{ shop { metafield(namespace: "hub", key: "facture_cle") { value } } }',
      }),
    }
  )
  if (!r.ok) return null
  const data = await r.json()
  const value = data?.data?.shop?.metafield?.value || null
  if (value) factureKeyCache = { value, at: Date.now() }
  return value
}

async function verifyFactureKey(shop, q, k) {
  if (shop.id !== 'dazzuro') return false
  const m = /^name:#?(\d{1,10})$/.exec(String(q || ''))
  if (!m || !/^[0-9a-f]{64}$/.test(String(k || ''))) return false
  const secret = await getFactureKey(shop)
  if (!secret || secret.length < 32) return false
  const expected = createHmac('sha256', secret)
    .update(`dazzuro:${m[1]}`)
    .digest('hex')
  return timingSafeEqual(Buffer.from(expected), Buffer.from(String(k)))
}

export default async function handler(req, res) {
  const shop = resolveStore(req)
  const domain = shop.domain
  const token = shop.token

  if (!domain || !token) {
    return res.status(500).json({
      error: 'Missing SHOPIFY_STORE_DOMAIN or SHOPIFY_ADMIN_TOKEN env vars',
    })
  }

  // Accès public par lien signé (facture depuis le compte client) : le
  // middleware n'a laissé passer qu'un `name:NNNN` + `k` sur Dazzuro ; on
  // vérifie ici la signature avant de lire quoi que ce soit.
  if (req.query.k !== undefined) {
    const ok = await verifyFactureKey(shop, req.query.q, req.query.k)
    if (!ok) return res.status(403).json({ error: 'forbidden' })
    req.query.first = '1'
  }

  const first = Math.min(Number(req.query.first) || 250, 250)
  const after = req.query.after || null
  const withTx = !!req.query.withTx
  const filter =
    req.query.q ||
    '(tag:SentToSupplier OR tag:ProduitEnStock) AND NOT tag:removed AND NOT fulfillment_status:fulfilled AND NOT financial_status:refunded AND NOT financial_status:partially_refunded AND total_price:>1'

  try {
    const response = await fetch(
      `https://${domain}/admin/api/${API_VERSION}/graphql.json`,
      {
        method: 'POST',
        headers: {
          'X-Shopify-Access-Token': token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: buildQuery(withTx),
          variables: { first, query: filter, after },
        }),
      }
    )

    if (!response.ok) {
      const text = await response.text()
      return res.status(response.status).json({
        error: 'Shopify API error',
        status: response.status,
        details: text,
      })
    }

    const data = await response.json()
    if (data.errors) {
      return res
        .status(500)
        .json({ error: 'GraphQL errors', errors: data.errors })
    }

    const orders = (data.data?.orders?.edges || [])
      .map((edge) => {
        const o = edge.node
        const numericId = (o.id || '').split('/').pop()
        const customerNumericId = (o.customer?.id || '').split('/').pop()
        return {
          id: o.id,
          name: o.name,
          email: o.email,
          phone: o.phone,
          createdAt: o.createdAt,
          tags: o.tags,
          // Total courant (après édition / retour d'articles) plutôt que le
          // total figé à la création : les line items retirés (currentQuantity
          // à 0) ne sont plus comptés. Repli sur totalPriceSet si absent.
          total:
            o.currentTotalPriceSet?.shopMoney?.amount ??
            o.totalPriceSet?.shopMoney?.amount,
          currency:
            o.currentTotalPriceSet?.shopMoney?.currencyCode ??
            o.totalPriceSet?.shopMoney?.currencyCode,
          financialStatus: o.displayFinancialStatus,
          // Order-level manual cost backfill (HT) from the custom.cout_backfill
          // metafield — overrides the per-line-item cost when present.
          costBackfill: (() => {
            const raw = o.coutBackfill?.value
            if (raw == null || raw === '') return null
            const n = parseFloat(String(raw).replace(',', '.'))
            return Number.isFinite(n) ? n : null
          })(),
          shippingAddress: o.shippingAddress,
          customer: o.customer
            ? {
                ...o.customer,
                adminUrl: customerNumericId
                  ? `https://${domain}/admin/customers/${customerNumericId}`
                  : null,
              }
            : null,
          adminUrl: numericId
            ? `https://${domain}/admin/orders/${numericId}`
            : null,
          shippingLine: o.shippingLines?.edges?.[0]?.node || null,
          lineItems: (o.lineItems?.edges || []).map((le) => le.node),
          ...(withTx
            ? {
                received: o.totalReceivedSet?.shopMoney?.amount,
                outstanding: o.totalOutstandingSet?.shopMoney?.amount,
                transactions: o.transactions || [],
              }
            : {}),
        }
      })
      .filter((o) => Number(o.total) > 1)

    res.setHeader('Cache-Control', 'private, max-age=10')
    return res.status(200).json({
      orders,
      pageInfo: data.data?.orders?.pageInfo,
    })
  } catch (err) {
    return res
      .status(500)
      .json({ error: 'Fetch failed', message: err.message })
  }
}
