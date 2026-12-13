import { useCallback, useEffect, useMemo, useState } from 'react'
import OrdersTableSkeleton from '../components/OrdersTableSkeleton'
import { useReload } from '../lib/reload'

// Suivi des nuanciers textile prêtés aux clients (voir api/_lib/nuanciers.js
// pour le calendrier et les règles). Dazzuro uniquement.
const API = '/api/notifications?vue=nuanciers&store=dazzuro'

const JOUR_RECU = 5
const JOURS_RAPPEL = [20, 24, 27, 30]
const JOUR_ECHEANCE = 30
// Fin de la frise : un peu après l'échéance, pour voir les retards.
const FRISE_JOURS = 40

const STATUTS = {
  envoi: { label: 'En route', cls: 'is-sent', famille: 'cours' },
  chez_client: { label: 'Chez le client', cls: 'is-sent', famille: 'cours' },
  relances: { label: 'Relances en cours', cls: 'is-problem', famille: 'relances' },
  retard: { label: 'En retard · caution à retenir', cls: 'is-missing', famille: 'retard' },
  livreur: { label: 'Récupéré par le livreur', cls: 'is-received', famille: 'livreur' },
  retourne: { label: 'Retourné', cls: 'is-received', famille: 'clos' },
  retenue: { label: 'Caution retenue', cls: 'is-missing', famille: 'clos' },
  rembourse: { label: 'Remboursé / annulé', cls: 'is-sent', famille: 'clos' },
}

const FILTRES = [
  { id: 'actifs', label: 'À suivre' },
  { id: 'cours', label: 'Chez le client' },
  { id: 'relances', label: 'Relances' },
  { id: 'retard', label: 'En retard' },
  { id: 'livreur', label: 'Livreur' },
  { id: 'clos', label: 'Clôturés' },
  { id: 'all', label: 'Tous' },
]

const ACTIFS = new Set(['cours', 'relances', 'retard', 'livreur'])

function fmtDate(iso) {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('fr-BE', { day: '2-digit', month: '2-digit', year: '2-digit' })
}

function fmtMoney(n, devise = 'EUR') {
  return new Intl.NumberFormat('fr-BE', { style: 'currency', currency: devise }).format(n || 0)
}

function famille(r) {
  return STATUTS[r.statut]?.famille || 'cours'
}

function Frise({ r }) {
  const pct = (j) => `${Math.min(100, (j / FRISE_JOURS) * 100)}%`
  const envoyes = new Map((r.rappels || []).map((x) => [x.n, x]))
  const clos = ['retourne', 'retenue', 'rembourse', 'livreur'].includes(r.statut)
  const today = Math.min(r.age, FRISE_JOURS)
  const etapes = [
    { j: 0, label: 'Commande', cls: 'is-done' },
    { j: JOUR_RECU, label: 'Reçu ≈', cls: r.age >= JOUR_RECU ? 'is-done' : '' },
    ...JOURS_RAPPEL.map((j, i) => {
      const e = envoyes.get(i + 1)
      return {
        j,
        label: j === JOUR_ECHEANCE ? 'Échéance' : `Rappel ${i + 1}`,
        cls: e ? 'is-mail' : r.age > j && !clos ? 'is-missed' : '',
        title: e ? `Rappel ${i + 1} envoyé le ${fmtDate(e.at)}` : `Rappel ${i + 1} prévu J+${j}`,
        rappel: true,
      }
    }),
  ]
  return (
    <div className={'nuan-frise' + (r.age > JOUR_ECHEANCE && !clos ? ' is-late' : '')}>
      <div className="nuan-frise__track">
        <div className="nuan-frise__zone" style={{ left: pct(JOURS_RAPPEL[0]), width: `calc(${pct(JOUR_ECHEANCE)} - ${pct(JOURS_RAPPEL[0])})` }} />
        <div className="nuan-frise__fill" style={{ width: pct(today) }} />
        {etapes.map((e) => (
          <span
            key={e.j}
            className={'nuan-frise__dot ' + e.cls + (e.rappel ? ' is-rappel' : '')}
            style={{ left: pct(e.j) }}
            title={e.title || `${e.label} · J+${e.j}`}
          />
        ))}
        {!clos && <span className="nuan-frise__today" style={{ left: pct(today) }} title={`Aujourd’hui · J+${r.age}`} />}
      </div>
      <div className="nuan-frise__labels">
        <span style={{ left: pct(0) }}>{fmtDate(r.createdAt)}</span>
        <span style={{ left: pct(JOUR_RECU) }}>reçu ≈ {fmtDate(r.dates.recu)}</span>
        <span style={{ left: pct(JOURS_RAPPEL[0]) }}>1er rappel {fmtDate(r.dates.premierRappel)}</span>
        <span style={{ left: pct(JOUR_ECHEANCE) }} className="is-end">à rendre {fmtDate(r.dates.echeance)}</span>
      </div>
    </div>
  )
}

export default function Nuanciers() {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [filtre, setFiltre] = useState('actifs')
  const [search, setSearch] = useState('')
  const [busy, setBusy] = useState({}) // orderId -> 'en cours' | { err } | 'ok'
  const { reloadKey } = useReload()

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await fetch(API)
      const json = await r.json().catch(() => null)
      if (!r.ok || !json) throw new Error(json?.error || `HTTP ${r.status}`)
      setData(json)
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load, reloadKey])

  const post = useCallback(
    async (r, body, confirmText) => {
      if (confirmText && !window.confirm(confirmText)) return
      setBusy((s) => ({ ...s, [r.id]: 'en cours' }))
      try {
        const res = await fetch(API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: r.id, ...body }),
        })
        const json = await res.json().catch(() => null)
        if (!res.ok || !json?.ok) throw new Error(json?.error || `HTTP ${res.status}`)
        setBusy((s) => ({ ...s, [r.id]: 'ok' }))
        await load()
      } catch (e) {
        setBusy((s) => ({ ...s, [r.id]: { err: e.message || String(e) } }))
      }
    },
    [load]
  )

  const rows = useMemo(() => {
    const all = data?.rows || []
    const term = search.trim().toLowerCase()
    return all.filter((r) => {
      const f = famille(r)
      if (filtre === 'actifs' && !ACTIFS.has(f)) return false
      if (!['actifs', 'all'].includes(filtre) && f !== filtre) return false
      if (!term) return true
      return [r.client, r.email, r.orderName, r.ville].some((v) => (v || '').toLowerCase().includes(term))
    })
  }, [data, filtre, search])

  const stats = useMemo(() => {
    const all = data?.rows || []
    const c = { actifs: 0, all: all.length }
    let enJeu = 0
    let aRetenir = 0
    for (const r of all) {
      const f = famille(r)
      c[f] = (c[f] || 0) + 1
      if (ACTIFS.has(f)) c.actifs += 1
      if (['cours', 'relances', 'retard'].includes(f)) enJeu += r.caution
      if (f === 'retard') aRetenir += r.caution
    }
    return { c, enJeu, aRetenir }
  }, [data])

  return (
    <div className="page notif nuan">
      <header className="rapports__head">
        <h1 className="rapports__title">Nuanciers</h1>
      </header>

      <p className="nuan__intro">
        Reçu estimé à J+{JOUR_RECU}. Rappels automatiques par e-mail à J+{JOURS_RAPPEL.join(', J+')} (le dernier le jour
        de l’échéance). Au-delà de J+{JOUR_ECHEANCE}, la caution (montant payé pour le nuancier) est à retenir.
        En Belgique et au Luxembourg, le livreur peut le récupérer en livrant le canapé.
      </p>

      <nav className="notif__filters" aria-label="Filtres">
        {FILTRES.map((f) => (
          <button
            key={f.id}
            type="button"
            className={'notif__chip' + (f.id === 'retard' ? ' notif__chip--missing' : '') + (filtre === f.id ? ' is-active' : '')}
            onClick={() => setFiltre(f.id)}
          >
            {f.label}
            {data && <span className="notif__chip-count">{stats.c[f.id] || 0}</span>}
          </button>
        ))}
        <label className="notif__search">
          <input type="search" placeholder="Client, e-mail, n°…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
      </nav>

      {error && <p style={{ color: '#c00' }}>Erreur de chargement : {error}</p>}
      {loading && !data && <OrdersTableSkeleton columns={5} rows={6} />}

      {data && (
        <>
          <div className="notif__summary">
            <span>
              Cautions chez les clients : <strong>{fmtMoney(stats.enJeu)}</strong>
            </span>
            {stats.aRetenir > 0 && (
              <span className="notif__summary-warn">À retenir (en retard) : {fmtMoney(stats.aRetenir)}</span>
            )}
          </div>

          {rows.length === 0 && <p className="reception-table__empty">Aucun nuancier dans cette vue.</p>}

          <div className="nuan__list">
            {rows.map((r) => {
              const st = STATUTS[r.statut] || STATUTS.chez_client
              const b = busy[r.id]
              const enCours = b === 'en cours'
              const clos = ['retourne', 'retenue', 'rembourse'].includes(r.statut)
              const manuelPose = ['retourne', 'retenue', 'livreur'].includes(r.statut) && !r.statutAuto
              const nRappel = Math.min((r.rappels?.length || 0) + 1, 4)
              return (
                <article key={r.id} className="nuan-card">
                  <div className="nuan-card__head">
                    <span className={'notif-status ' + st.cls}>{st.label}</span>
                    <strong className="nuan-card__order">#{String(r.orderName).replace(/^#/, '')}</strong>
                    <span className="nuan-card__client">{r.client || '—'}</span>
                    <span className="nuan-card__meta">
                      {[r.ville, r.pays].filter(Boolean).join(' · ')}
                      {r.email && <> · {r.email}</>}
                    </span>
                    <span className="nuan-card__caution" title="Montant payé pour le nuancier">
                      Caution {fmtMoney(r.caution, r.devise)}
                    </span>
                  </div>

                  <Frise r={r} />

                  <div className="nuan-card__foot">
                    <span className="nuan-card__info">
                      {r.statutAuto && <>🚚 {r.statutAuto}. </>}
                      {r.rappels?.length > 0 && (
                        <>
                          {r.rappels.length} rappel{r.rappels.length > 1 ? 's' : ''} envoyé{r.rappels.length > 1 ? 's' : ''}{' '}
                          (dernier le {fmtDate(r.rappels[r.rappels.length - 1].at)}).{' '}
                        </>
                      )}
                      {r.prochain && r.autoRappels && <>Prochain rappel auto : {fmtDate(r.prochain.date)}. </>}
                      {!r.autoRappels && !clos && r.statut !== 'livreur' && <>Commande antérieure au {fmtDate('2026-12-01')} : rappels manuels. </>}
                      {b && b.err && <span className="notif__summary-warn">⚠ {b.err}</span>}
                    </span>
                    {r.statut !== 'rembourse' && <div className="nuan-card__actions">
                      {!clos && r.statut !== 'livreur' && (
                        <button
                          type="button"
                          className="nuan-btn"
                          disabled={enCours || !r.email}
                          onClick={() =>
                            post(r, { action: 'rappel', n: nRappel }, `Envoyer le rappel ${nRappel} à ${r.email} ?`)
                          }
                        >
                          📨 Rappel {nRappel}
                        </button>
                      )}
                      {r.statut !== 'retourne' && (
                        <button type="button" className="nuan-btn nuan-btn--ok" disabled={enCours} onClick={() => post(r, { action: 'statut', statut: 'retourne' })}>
                          ✓ Retourné
                        </button>
                      )}
                      {r.livreurPossible && !clos && r.statut !== 'livreur' && (
                        <button type="button" className="nuan-btn" disabled={enCours} onClick={() => post(r, { action: 'statut', statut: 'livreur' })}>
                          🚚 Livreur
                        </button>
                      )}
                      {!clos && (
                        <button
                          type="button"
                          className="nuan-btn nuan-btn--danger"
                          disabled={enCours}
                          onClick={() => post(r, { action: 'statut', statut: 'retenue' }, `Retenir la caution de ${fmtMoney(r.caution, r.devise)} ?`)}
                        >
                          Retenir la caution
                        </button>
                      )}
                      {manuelPose && (
                        <button type="button" className="nuan-btn nuan-btn--ghost" disabled={enCours} onClick={() => post(r, { action: 'statut', statut: null })}>
                          Annuler
                        </button>
                      )}
                    </div>}
                  </div>
                </article>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}
