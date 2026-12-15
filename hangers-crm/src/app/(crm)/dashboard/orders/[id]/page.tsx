'use client'
// ─────────────────────────────────────────────────────────────────────────────
// ORDER DETAIL PAGE
//   ✅ Pricing fetched from single source of truth — /api/v1/services
//   ✅ No hardcoded catalog or prices anywhere in this file
//   ✅ TBD shown for items with price = 0
// ─────────────────────────────────────────────────────────────────────────────
import { useEffect, useState, useCallback, useRef } from 'react'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { authAPI, deliveryAPI, metadataAPI, ordersAPI, staffAPI, servicesAPI } from '@/lib/api'
import toast from 'react-hot-toast'
import PaymentPanel from '@/components/PaymentPanel'
import { itemServiceCode } from '@/lib/serviceCode'
import { collapseQueuedWhatsAppEvents } from '@/lib/notificationTimeline'
import { downloadInvoicePdf, viewInvoicePdf } from '@/lib/invoiceDocuments'
import { businessDateToEffectiveIso, currentBusinessDateKey, formatBusinessDate, formatBusinessDateTime } from '@/lib/businessTime'
import { AlertTriangle, Bike, CalendarRange, ClipboardList, Clock3, IndianRupee, Lock, MapPin, MessageSquareText, PackageCheck, Printer, Receipt, RotateCcw, ScrollText, Shirt, Smartphone, Tag, User, XCircle } from 'lucide-react'

// ── Constants ─────────────────────────────────────────────────────────────────
const getStatusLabel = (status: string, source?: string, labels: Record<string, string> = {}) => {
  if (status === 'ORDER_EDITED') return 'Order Updated'
  if (status === 'PAYMENT_ENTRY_VOIDED') return 'Payment Entry Voided'
  if (status === 'ORDER_STATUS_ATTEMPTED') return 'Status Update Requested'
  if (status === 'ORDER_STATUS_SUCCEEDED') return 'Status Update Completed'
  if (status === 'ORDER_STATUS_FAILED') return 'Status Update Failed'
  if (status === 'WHATSAPP_SENT') return 'WhatsApp Sent'
  if (status === 'WHATSAPP_FAILED') return 'WhatsApp Failed'
  if (status === 'WHATSAPP_SKIPPED') return 'WhatsApp Skipped'
  if (status === 'FABKLEAN_ORDER_CREATED') return 'Order Created'
  if (status === 'PICKED_UP' && (source === 'counter' || source === 'COUNTER' || source === 'walk-in')) return 'Received'
  return labels[status] || status
}

const roundOrderCash = (value: number) => {
  const cents = Math.round(Math.max(0, value) * 100)
  const rupees = Math.floor(cents / 100)
  return cents % 100 > 50 ? rupees + 1 : rupees
}

const inferLegacyOrderDiscount = (order: any): { type: 'FLAT' | 'PERCENT'; value: number } => {
  const amount = Number(order.discount || 0)
  const subtotal = Number(order.subtotal || 0)
  if (!(amount > 0) || !(subtotal > 0)) return { type: 'FLAT', value: amount }
  const matches = Array.from({ length: 100 }, (_, index) => index + 1)
    .filter((percent) => roundOrderCash(subtotal * percent / 100) === amount)
  return matches.length === 1 ? { type: 'PERCENT', value: matches[0] } : { type: 'FLAT', value: amount }
}
const EMPTY_WORKFLOW = {
  next: {} as Record<string, string>,
  allowedForward: {} as Record<string, string[]>,
  allowedBackward: {} as Record<string, string[]>,
  crmEditableStatuses: [] as string[],
  plantLockedStatuses: [] as string[],
  requiresItems: [] as string[],
  cancellableStatuses: [] as string[],
  deliveredCorrectionTargets: [] as string[],
  riderAssignableStatuses: [] as string[],
}
const formatCurrency = (value: number) => `₹${(value || 0).toLocaleString('en-IN')}`
const getOutstandingAmount = (order: any) => Math.max(0, (order?.totalAmount || 0) - (order?.paidAmount || 0) - (order?.writeOffAmount || 0))
const openPrintWindow = (href: string) => {
  const url = new URL(href, window.location.origin)
  url.searchParams.set('autoprint', '1')
  url.searchParams.delete('frame')
  const win = window.open(url.toString(), `hangers-print-${Date.now()}`, 'width=980,height=760,menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=yes')
  if (!win) {
    toast.error('Pop-up blocked. Allow pop-ups for CRM printing.')
    return
  }
  const onMessage = (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return
    if (event.data?.type === 'HANGERS_PRINT_DONE') {
      window.removeEventListener('message', onMessage)
    }
    if (event.data?.type === 'HANGERS_PRINT_ERROR') {
      window.removeEventListener('message', onMessage)
      toast.error(event.data?.message || 'Failed to prepare print')
    }
  }
  window.addEventListener('message', onMessage)
}
const getTimelineNote = (notes?: string | null) => {
  if (!notes) return ''

  const trimmed = String(notes).trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('[ORDER_EDIT]')) return trimmed.replace('[ORDER_EDIT]', 'Order edited:').trim()

  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object') return trimmed

    if (parsed.source === 'FABKLEAN_REPAIR') {
      if (parsed.dateSource === 'orderLog.eventTime') {
        const movement = parsed.from && parsed.to ? `${getStatusLabel(String(parsed.from))} to ${getStatusLabel(String(parsed.to))}` : 'Fabklean status update'
        return parsed.generatedName ? `${movement} by ${parsed.generatedName}` : movement
      }

      if (parsed.dateSource === 'order.actualPickupDate') return 'Fabklean order created date'
      if (parsed.dateSource === 'order.actualDeliveryDate') return 'Fabklean delivery date'
      if (parsed.dateSource === 'order.updatedTime') return 'Fabklean latest status date'
      if (parsed.dateSource === 'challan.plantsentDate') return parsed.challanNo ? `Sent to plant on challan ${parsed.challanNo}` : 'Sent to plant from Fabklean challan'
      if (parsed.dateSource === 'challan.orderDate') return parsed.challanNo ? `Plant challan ${parsed.challanNo}` : 'Fabklean challan date'
      if (parsed.dateSource === 'challan.plantDeliveryDate') return parsed.challanNo ? `Received from plant on challan ${parsed.challanNo}` : 'Received from plant date'

      return 'Fabklean migration date'
    }

    if (parsed.source && String(parsed.source).startsWith('FABKLEAN')) return 'Fabklean migration note'
  } catch {
    return trimmed
  }

  return trimmed
}

const getActionFailureDisplay = (stage: any) => {
  const metadata = stage?.metadata || {}
  const code = metadata.errorDisplayCode || metadata.displayCode || metadata.errorCode || stage?.reasonCode || ''
  const message = String(metadata.errorMessage || stage?.notes || 'Action failed').trim()
  return { code, message }
}
const getWhatsAppTimelineKey = (stage: any) => {
  const metadata = stage?.metadata || {}
  if (stage?.eventType !== 'NOTIFICATION' || !String(stage?.stage || '').startsWith('WHATSAPP_')) return ''
  if (metadata.outboxEventType === 'PAYMENT_RECEIVED' && metadata.payload?.paymentId) return `PAYMENT_RECEIVED:${metadata.payload.paymentId}`
  if (metadata.outboxEventType === 'ORDER_UPDATED') return `ORDER_UPDATED:${JSON.stringify(metadata.payload || {})}`
  if (metadata.status) return `ORDER_STATUS:${metadata.status}`
  const note = String(stage?.notes || '')
  if (note.includes('Payment received') && metadata.payload?.paymentId) return `PAYMENT_RECEIVED:${metadata.payload.paymentId}`
  return ''
}
const getResolvedWhatsAppFailureIds = (stages: any[] = []) => {
  const resolved = new Set<string>()
  const sentByKey = new Map<string, Date[]>()

  stages.forEach((stage) => {
    if (stage.stage !== 'WHATSAPP_SENT') return
    if (stage.metadata?.retryOfStageId) resolved.add(stage.metadata.retryOfStageId)
    const key = getWhatsAppTimelineKey(stage)
    if (!key) return
    const list = sentByKey.get(key) || []
    list.push(new Date(stage.createdAt))
    sentByKey.set(key, list)
  })

  stages.forEach((stage) => {
    if (stage.stage !== 'WHATSAPP_FAILED') return
    if (stage.metadata?.retryResolved || stage.metadata?.retryResolvedAt) {
      resolved.add(stage.id)
      return
    }
    const key = getWhatsAppTimelineKey(stage)
    if (!key) return
    const failedAt = new Date(stage.createdAt)
    if ((sentByKey.get(key) || []).some((sentAt) => sentAt > failedAt)) resolved.add(stage.id)
  })

  return resolved
}
const ORDER_TONE = {
  blue: { color: '#023c62', soft: '#e8f0f7', border: '#d6e5f0' },
  amber: { color: '#9a4d00', soft: '#fff4e5', border: '#f1dcc0' },
  green: { color: '#0d7a4e', soft: '#e8f7f0', border: '#cdebdc' },
  violet: { color: '#5b2fb0', soft: '#f0ebff', border: '#dfd3fb' },
} as const

interface CartItem {
  lineKey: string
  serviceId?: string | null
  category: string
  name: string
  qty: number
  price: number
  basePrice?: number
  notes?: string | null
}

function OrderShellCard({
  title,
  subtitle,
  action,
  children,
}: {
  title: string
  subtitle?: string
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section
      style={{
        background: '#fff',
        borderRadius: 24,
        border: '1px solid #e4edf5',
        boxShadow: '0 12px 28px rgba(2,60,98,0.06)',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          padding: '20px 24px 18px',
          borderBottom: '1px solid #edf3f8',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div>
          <h2 style={{ margin: '0 0 4px', fontSize: 18, fontWeight: 800, color: '#023c62', fontFamily: 'var(--crm-font-display)' }}>{title}</h2>
          {subtitle && <p style={{ margin: 0, fontSize: 13, color: '#6b7fa3', lineHeight: 1.45 }}>{subtitle}</p>}
        </div>
        {action}
      </div>
      <div style={{ padding: 24 }}>{children}</div>
    </section>
  )
}

function OrderMetric({
  icon: Icon,
  label,
  value,
  note,
  tone = 'blue',
}: {
  icon: any
  label: string
  value: string
  note: string
  tone?: keyof typeof ORDER_TONE
}) {
  const palette = ORDER_TONE[tone]
  return (
    <div
      style={{
        background: '#fff',
        borderRadius: 22,
        border: `1px solid ${palette.border}`,
        padding: '18px 18px 16px',
        boxShadow: '0 10px 24px rgba(2,60,98,0.05)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
        <div style={{ width: 42, height: 42, borderRadius: 14, background: palette.soft, color: palette.color, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
          <Icon size={20} />
        </div>
        <span style={{ fontSize: 11, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#6b7fa3', fontWeight: 700 }}>{label}</span>
      </div>
      <div style={{ fontSize: 30, lineHeight: 1, fontWeight: 800, color: '#142033' }}>{value}</div>
      <div style={{ marginTop: 8, fontSize: 12, lineHeight: 1.45, color: '#8ba0bb' }}>{note}</div>
    </div>
  )
}

function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, padding: '10px 0', borderBottom: '1px solid #edf3f8', fontSize: 13 }}>
      <span style={{ color: '#6b7fa3' }}>{label}</span>
      <span style={{ color: '#142033', fontWeight: 600, textAlign: 'right' }}>{value}</span>
    </div>
  )
}

const getTransitionKind = (currentStatus: string, nextStatus: string, workflow: typeof EMPTY_WORKFLOW) => {
  if (currentStatus === nextStatus) return 'noop'
  if (currentStatus === 'DELIVERED') {
    if (nextStatus === 'CANCELLED') return 'forbidden_delivered_cancel'
    return workflow.deliveredCorrectionTargets.includes(nextStatus) ? 'delivered_correction' : 'forbidden_delivered_change'
  }
  if (currentStatus === 'CANCELLED') return nextStatus === 'PENDING' ? 'restore' : 'forbidden_cancelled_change'
  if (nextStatus === 'CANCELLED') return 'cancel'
  if (workflow.allowedBackward[currentStatus]?.includes(nextStatus)) return 'backward'
  return 'forward'
}

const getCorrectionMeta = (kind: string) => {
  if (kind === 'cancel') return { title: 'Cancel Order', hint: 'A cancellation reason will be saved to the order history.', tone: '#991b1b', bg: '#fff1f2' }
  if (kind === 'restore') return { title: 'Restore Order', hint: 'Explain why this cancelled order is being restored to Pending.', tone: '#1d4ed8', bg: '#eff6ff' }
  if (kind === 'delivered_correction') return { title: 'High-Risk Correction', hint: 'This delivered order is being moved back to Ready for Delivery. A clear reason is required.', tone: '#9a3412', bg: '#fff7ed' }
  return { title: 'Workflow Correction', hint: 'Explain why this order needs to move backward in the workflow.', tone: '#5b21b6', bg: '#f5f3ff' }
}

const renderStageNote = (note?: string | null) => {
  if (!note) return null
  const match = note.match(/^\[(REVERSAL|CANCELLED|RESTORED|HIGH_RISK_CORRECTION)\]\s*(.*)$/)
  if (!match) return <span style={{ color: '#6b7fa3' }}> · {note}</span>
  const labels: Record<string, string> = {
    REVERSAL: 'Reversal',
    CANCELLED: 'Cancelled',
    RESTORED: 'Restored',
    HIGH_RISK_CORRECTION: 'High-risk correction',
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 6 }}>
      <span style={{ fontSize: 10, fontWeight: 700, borderRadius: 999, padding: '2px 7px', background: '#edf3f8', color: '#42556f', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
        {labels[match[1]]}
      </span>
      {match[2] ? <span style={{ color: '#6b7fa3' }}>{match[2]}</span> : null}
    </span>
  )
}

const getTimelineTitle = (stage: string, note: string, statusLabel: (status: string) => string) => {
  if (stage === 'ORDER_EDITED' || String(note || '').trim().startsWith('[ORDER_EDIT]')) return 'Order Updated'
  if (stage === 'PAYMENT_ENTRY_VOIDED') return 'Payment Entry Voided'
  if (stage === 'ORDER_STATUS_ATTEMPTED') return 'Status Update Requested'
  if (stage === 'ORDER_STATUS_SUCCEEDED') return 'Status Update Completed'
  if (stage === 'ORDER_STATUS_FAILED') return 'Status Update Failed'
  if (stage === 'WHATSAPP_PENDING') return 'WhatsApp Queued'
  if (stage === 'WHATSAPP_SENT') return 'WhatsApp Sent'
  if (stage === 'WHATSAPP_FAILED') return 'WhatsApp Failed'
  if (stage === 'WHATSAPP_SKIPPED') return 'WhatsApp Skipped'
  return statusLabel(stage)
}

const hasCorrectionAuthority = (staff: any) => {
  const perms = staff?.effectivePermissions || staff?.permissions || []
  return staff?.role === 'SUPER_ADMIN' || staff?.role === 'MANAGER' || perms.includes('*') || perms.includes('orders.edit')
}

const hasHighRiskCorrectionAuthority = (staff: any) => {
  const perms = staff?.effectivePermissions || staff?.permissions || []
  return staff?.role === 'SUPER_ADMIN' || perms.includes('*')
}

const getStatusChoices = (
  currentStatus: string,
  workflow: typeof EMPTY_WORKFLOW,
  staff: any
) => {
  const next = new Set<string>([currentStatus])
  ;(workflow.allowedForward[currentStatus] || []).forEach((status) => {
    if (workflow.crmEditableStatuses.includes(status)) next.add(status)
  })
  const forwardStatus = workflow.next[currentStatus]
  if (forwardStatus && workflow.crmEditableStatuses.includes(forwardStatus)) next.add(forwardStatus)
  if (hasCorrectionAuthority(staff)) {
    ;(workflow.allowedBackward[currentStatus] || []).forEach((status) => next.add(status))
    if (workflow.crmEditableStatuses.includes('CANCELLED') && workflow.cancellableStatuses.includes(currentStatus)) {
      next.add('CANCELLED')
    }
  }
  if (currentStatus === 'DELIVERED' && hasHighRiskCorrectionAuthority(staff)) {
    workflow.deliveredCorrectionTargets.forEach((status) => next.add(status))
  }
  return Array.from(next)
}

// ── Inline Edit Order Panel ──────────────────────────────────────────────────
function EditOrderPanel({ order, mode = 'edit', onSaved, onCancel }: { order: any; mode?: 'edit' | 'add'; onSaved: () => void; onCancel?: () => void }) {
  const orderId = order.id
  const [catalog,    setCatalog]    = useState<Record<string, { id?: string; name: string; price: number }[]>>({})
  const [categories, setCategories] = useState<string[]>([])
  const [activeCat,  setActiveCat]  = useState('')
  const [search,     setSearch]     = useState('')
  const [cart,       setCart]       = useState<CartItem[]>(() => (order.items || []).map((item: any) => ({
    lineKey: item.id || `${item.serviceName}-${item.garmentType}-${Math.random()}`,
    serviceId: item.serviceId || null,
    category: item.garmentType || 'Uncategorised',
    name: item.serviceName,
    qty: Number(item.quantity || 1),
    price: Number(item.unitPrice || 0),
    basePrice: Number(item.baseUnitPrice ?? item.unitPrice ?? 0),
    notes: item.notes || null,
  })))
  const storedDiscount = order.pricingSnapshot?.orderDiscount || inferLegacyOrderDiscount(order)
  const [discountType, setDiscountType] = useState<'FLAT' | 'PERCENT'>(storedDiscount.type === 'PERCENT' ? 'PERCENT' : 'FLAT')
  const [discountValue, setDiscountValue] = useState(String(storedDiscount.value || ''))
  const rememberedFlatDiscount = useRef<string | null>(storedDiscount.type === 'FLAT' ? String(storedDiscount.value || '') : null)
  const rememberedPercentDiscount = useRef<string | null>(storedDiscount.type === 'PERCENT' ? String(storedDiscount.value || '') : null)
  const [deliveryDate, setDeliveryDate] = useState(order.deliveryDate ? String(order.deliveryDate).slice(0, 10) : '')
  const [notes, setNotes] = useState(order.notes || '')
  const [reason, setReason] = useState(mode === 'add' ? 'Garments logged after pickup' : '')
  const [saving,     setSaving]     = useState(false)
  const [loadingCat, setLoadingCat] = useState(true)

  useEffect(() => {
    servicesAPI.getCatalog()
      .then((res: any) => {
        const map: Record<string, { id?: string; name: string; price: number }[]> = {}
        const items = Array.isArray(res) ? res : (res.catalog ? res.catalog.flatMap((c: any) => c.items.map((i: any) => ({...i, category: c.category}))) : []);
        items.forEach((item: any) => {
          if (!map[item.category]) map[item.category] = [];
          map[item.category].push({ id: item.id, name: item.name, price: item.basePrice || item.price || 0 });
        });
        if (false) {
        } setCatalog(map)
        const cats = Object.keys(map)
        setCategories(cats)
        if (cats.length) setActiveCat(cats[0])
      })
      .catch(() => toast.error('Failed to load catalog'))
      .finally(() => setLoadingCat(false))
  }, [])

  const addToCart = (cat: string, item: { id?: string; name: string; price: number }) => {
    setCart(prev => {
      const idx = prev.findIndex(i => i.category === cat && i.name === item.name)
      if (idx >= 0) { const n=[...prev]; n[idx]={...n[idx],qty:n[idx].qty+1}; return n }
      return [...prev, { lineKey:`new-${Date.now()}-${Math.random()}`, serviceId:item.id || null, category:cat, name:item.name, qty:1, price:item.price, basePrice:item.price }]
    })
  }
  const updateQty = (idx: number, delta: number) => {
    setCart(prev => {
      const n=[...prev]; const nq=n[idx].qty+delta
      if (nq<=0) return n.filter((_,i)=>i!==idx)
      n[idx]={...n[idx],qty:nq}; return n
    })
  }
  const updatePrice = (idx: number, price: number) => {
    setCart(prev => {
      const n = [...prev]
      n[idx] = { ...n[idx], price: Math.max(0, price || 0) }
      return n
    })
  }
  const removeLine = (idx: number) => setCart(prev => prev.filter((_, i) => i !== idx))

  const cartSubtotal = cart.reduce((s,i)=>s+i.qty*i.price, 0)
  const parsedDiscountValue = Math.max(0, Number(discountValue) || 0)
  const effectiveDiscount = discountType === 'PERCENT'
    ? Math.round(cartSubtotal * Math.min(100, parsedDiscountValue) / 100)
    : Math.min(cartSubtotal, parsedDiscountValue)
  const cartTotal    = Math.max(0, cartSubtotal - effectiveDiscount)
  const switchDiscountType = (nextType: 'FLAT' | 'PERCENT') => {
    if (nextType === discountType) return
    if (nextType === 'PERCENT') {
      rememberedFlatDiscount.current = discountValue
      const remembered = Number(rememberedPercentDiscount.current)
      const canRestore = rememberedPercentDiscount.current !== null
        && roundOrderCash(cartSubtotal * remembered / 100) === effectiveDiscount
      const converted = cartSubtotal > 0 ? (effectiveDiscount / cartSubtotal) * 100 : 0
      const nextValue = canRestore ? rememberedPercentDiscount.current! : converted ? String(Number(converted.toFixed(2))) : ''
      setDiscountValue(nextValue)
      rememberedPercentDiscount.current = nextValue
    } else {
      rememberedPercentDiscount.current = discountValue
      const nextValue = effectiveDiscount ? String(effectiveDiscount) : ''
      setDiscountValue(nextValue)
      rememberedFlatDiscount.current = nextValue
    }
    setDiscountType(nextType)
  }
  const totalItems   = cart.reduce((s,i)=>s+i.qty, 0)
  const filtered     = (catalog[activeCat]||[]).filter(i => !search || i.name.toLowerCase().includes(search.toLowerCase()))

  const save = async () => {
    if (!cart.length) { toast.error('Add at least one item'); return }
    if (!reason.trim() || reason.trim().length < 3) { toast.error('Reason is required for order edits'); return }
    setSaving(true)
    try {
      await ordersAPI.update(orderId, {
        version: Number(order.version || 1),
        items: cart.map(i => ({
          id: i.lineKey.startsWith('new-') ? undefined : i.lineKey,
          serviceId: i.serviceId || undefined,
          serviceName:i.name,
          garmentType:i.category,
          quantity:i.qty,
          unitPrice:i.price,
          baseUnitPrice:i.basePrice ?? i.price,
          notes:i.notes || undefined,
        })),
        discount: effectiveDiscount,
        discountType,
        discountValue: parsedDiscountValue,
        deliveryDate: deliveryDate || null,
        notes,
        reason: reason.trim(),
        commercialReason: reason.trim(),
      })
      toast.success('Order updated')
      onSaved()
    } catch (e: any) {
      toast.error(e?.message || 'Failed to update order')
    } finally { setSaving(false) }
  }

  if (loadingCat) return (
    <div style={{background:'#fff',borderRadius:20,border:'1.5px solid #023c62',padding:32,textAlign:'center',color:'#9dafc8'}}>
      Loading catalog…
    </div>
  )

  return (
    <div style={{background:'#fff',borderRadius:20,border:'1.5px solid #023c62',overflow:'hidden',boxShadow:'0 4px 20px rgba(2,60,98,0.12)'}}>
      <div style={{background:'linear-gradient(135deg,#023c62,#035a8f)',padding:'16px 24px',display:'flex',alignItems:'center',justifyContent:'space-between'}}>
        <div>
          <div style={{color:'#fff',fontFamily:"var(--crm-font-ui)",fontWeight:700,fontSize:16}}>{mode === 'add' ? '＋ Add Garment Items' : 'Edit Order Items & Pricing'}</div>
          <div style={{color:'rgba(184,208,232,0.7)',fontSize:12,marginTop:2}}>{mode === 'add' ? 'Select garments collected during pickup' : 'Correct wrong items, quantities, pricing, discount, notes, and delivery date'}</div>
        </div>
        {cart.length > 0 && (
          <div style={{background:'rgba(255,255,255,0.15)',borderRadius:20,padding:'4px 14px',color:'#fff',fontSize:13,fontWeight:700}}>
            {totalItems} item{totalItems!==1?'s':''} · ₹{cartTotal.toLocaleString('en-IN')}
          </div>
        )}
      </div>

      <div style={{padding:20}}>
        <div style={{display:'flex',gap:6,flexWrap:'wrap',marginBottom:12}}>
          {categories.map(cat => (
            <button key={cat} onClick={()=>{setActiveCat(cat);setSearch('')}}
              style={{padding:'5px 12px',borderRadius:20,border:`1.5px solid ${activeCat===cat?'#023c62':'#dce8f0'}`,background:activeCat===cat?'#023c62':'#fff',color:activeCat===cat?'#fff':'#6b7fa3',fontSize:11,fontWeight:600,cursor:'pointer',whiteSpace:'nowrap'}}>
              {cat}
            </button>
          ))}
        </div>

        <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search item..."
          style={{width:'100%',border:'1.5px solid #dce8f0',borderRadius:10,padding:'9px 13px',fontSize:13,outline:'none',marginBottom:10,boxSizing:'border-box'}}/>

        <div style={{maxHeight:260,overflowY:'auto',marginBottom:16}}>
          {filtered.map(item => {
            const inCart = cart.find(i=>i.category===activeCat&&i.name===item.name)
            return (
              <div key={item.name} style={{display:'flex',alignItems:'center',padding:'9px 4px',borderBottom:'1px solid #f0f4f8'}}>
                <div style={{flex:1}}>
                  <div style={{fontSize:13,fontWeight:500,color:'#1a2332'}}>{item.name}</div>
                  <div style={{fontSize:11,color:item.price===0?'#f59e0b':'#9dafc8'}}>
                    {item.price===0 ? 'TBD' : `₹${item.price}`} per piece
                  </div>
                </div>
                {inCart ? (
                  <div style={{display:'flex',alignItems:'center',gap:8}}>
                    <button onClick={()=>updateQty(cart.indexOf(inCart),-1)}
                      style={{width:28,height:28,borderRadius:7,background:'#023c62',border:'none',color:'#fff',fontWeight:700,cursor:'pointer',fontSize:16,lineHeight:'1'}}>−</button>
                    <span style={{fontWeight:700,color:'#023c62',minWidth:18,textAlign:'center',fontSize:14}}>{inCart.qty}</span>
                    <button onClick={()=>updateQty(cart.indexOf(inCart),+1)}
                      style={{width:28,height:28,borderRadius:7,background:'#023c62',border:'none',color:'#fff',fontWeight:700,cursor:'pointer',fontSize:16,lineHeight:'1'}}>+</button>
                  </div>
                ) : (
                    <button onClick={()=>addToCart(activeCat,item)}
                    style={{background:'#f0f5fa',border:'1.5px solid #023c62',borderRadius:8,padding:'5px 14px',color:'#023c62',fontWeight:700,cursor:'pointer',fontSize:12}}>
                    + Add
                  </button>
                )}
              </div>
            )
          })}
        </div>

        {cart.length > 0 && (
          <div style={{background:'#f7f9fc',borderRadius:14,padding:16,borderTop:'2px solid #e8f0f7'}}>
            <div style={{fontWeight:700,color:'#023c62',fontSize:14,marginBottom:10}}>
              Cart — {totalItems} garment{totalItems!==1?'s':''}
            </div>
            {cart.map((it,i)=>(
              <div key={it.lineKey} style={{display:'grid',gridTemplateColumns:'minmax(0,1fr) auto auto auto',gap:10,alignItems:'center',fontSize:13,padding:'8px 0',borderBottom:'1px solid #e8f0f7'}}>
                <div style={{minWidth:0}}>
                  <div style={{color:'#142033',fontWeight:700,overflowWrap:'anywhere'}}>{it.name}</div>
                  <div style={{fontSize:11,color:'#6b7fa3'}}>{it.category}</div>
                </div>
                <div style={{display:'flex',alignItems:'center',gap:6}}>
                  <button onClick={()=>updateQty(i,-1)} style={{width:26,height:26,borderRadius:7,background:'#edf3f8',border:'1px solid #dce8f0',color:'#023c62',fontWeight:800,cursor:'pointer'}}>−</button>
                  <span style={{minWidth:18,textAlign:'center',fontWeight:800,color:'#023c62'}}>{it.qty}</span>
                  <button onClick={()=>updateQty(i,+1)} style={{width:26,height:26,borderRadius:7,background:'#edf3f8',border:'1px solid #dce8f0',color:'#023c62',fontWeight:800,cursor:'pointer'}}>+</button>
                </div>
                <input type="number" min={0} value={it.price} onChange={e=>updatePrice(i, Number(e.target.value)||0)}
                  style={{width:82,border:'1.5px solid #dce8f0',borderRadius:8,padding:'6px 8px',fontSize:13,textAlign:'right',outline:'none'}}/>
                <button onClick={()=>removeLine(i)} style={{border:'1px solid #f3c7bf',background:'#fff',color:'#c0392b',borderRadius:8,padding:'6px 9px',fontWeight:700,cursor:'pointer'}}>Remove</button>
              </div>
            ))}
            <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:10,marginTop:12}}>
              <label style={{fontSize:12,color:'#6b7fa3',fontWeight:700}}>
                Delivery date
                <input type="date" value={deliveryDate} onChange={e=>setDeliveryDate(e.target.value)}
                  style={{display:'block',width:'100%',marginTop:5,border:'1.5px solid #dce8f0',borderRadius:8,padding:'7px 8px',fontSize:13,outline:'none',boxSizing:'border-box'}}/>
              </label>
              <label style={{fontSize:12,color:'#6b7fa3',fontWeight:700}}>
                Edit reason
                <input value={reason} onChange={e=>setReason(e.target.value)} placeholder="Required"
                  style={{display:'block',width:'100%',marginTop:5,border:'1.5px solid #dce8f0',borderRadius:8,padding:'7px 8px',fontSize:13,outline:'none',boxSizing:'border-box'}}/>
              </label>
            </div>
            <label style={{display:'block',fontSize:12,color:'#6b7fa3',fontWeight:700,marginTop:10}}>
              Order notes
              <textarea value={notes} onChange={e=>setNotes(e.target.value)} rows={2}
                style={{display:'block',width:'100%',marginTop:5,border:'1.5px solid #dce8f0',borderRadius:8,padding:'7px 8px',fontSize:13,outline:'none',resize:'vertical',boxSizing:'border-box'}}/>
            </label>
            <div className="order-edit-discount" style={{display:'flex',alignItems:'center',gap:8,marginTop:10}}>
              <label style={{fontSize:12,color:'#6b7fa3',flexShrink:0}}>Order discount</label>
              <div role="group" aria-label="Discount type" style={{display:'flex',border:'1.5px solid #dce8f0',borderRadius:8,overflow:'hidden'}}>
                {(['FLAT', 'PERCENT'] as const).map((type) => <button key={type} type="button" onClick={() => switchDiscountType(type)} aria-pressed={discountType === type}
                  style={{minWidth:42,height:34,border:0,borderRight:type==='FLAT'?'1px solid #dce8f0':0,background:discountType===type?'#023c62':'#fff',color:discountType===type?'#fff':'#52657f',fontWeight:800,cursor:'pointer'}}>{type === 'FLAT' ? '₹' : '%'}</button>)}
              </div>
              <input type="number" inputMode="decimal" value={discountValue} onChange={e=>{
                setDiscountValue(e.target.value)
                if (discountType === 'FLAT') rememberedFlatDiscount.current = e.target.value
                else rememberedPercentDiscount.current = e.target.value
              }} min={0} max={discountType === 'PERCENT' ? 100 : undefined}
                placeholder={discountType === 'PERCENT' ? '0-100' : 'Amount'}
                style={{width:96,border:'1.5px solid #dce8f0',borderRadius:8,padding:'7px 9px',fontSize:13,textAlign:'right',outline:'none'}}/>
              {effectiveDiscount > 0 && <span style={{fontSize:11,color:'#166534',fontWeight:700}}>-₹{effectiveDiscount.toLocaleString('en-IN')}</span>}
            </div>
            <div style={{marginTop:10,display:'flex',justifyContent:'space-between',fontWeight:700,color:'#023c62',fontSize:15}}>
              <span>Order Total</span>
              <span>₹{cartTotal.toLocaleString('en-IN')}</span>
            </div>
            <div style={{display:'flex',gap:10,marginTop:12}}>
              {onCancel && (
                <button onClick={onCancel} disabled={saving}
                  style={{flex:1,background:'#fff',color:'#51657f',border:'1.5px solid #dce8f0',borderRadius:12,padding:'13px',fontWeight:700,cursor:'pointer',fontSize:14}}>
                  Cancel
                </button>
              )}
              <button onClick={save} disabled={saving}
                style={{flex:2,background:'#023c62',color:'#fff',border:'none',borderRadius:12,padding:'13px',fontWeight:700,cursor:'pointer',fontSize:14,fontFamily:"var(--crm-font-ui)"}}>
                {saving ? 'Saving…' : `Save Order Update`}
              </button>
            </div>
          </div>
        )}
      </div>

    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Order Detail Page
// ─────────────────────────────────────────────────────────────────────────────
export default function OrderDetailPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const params = useParams<{ id: string }>()
  const orderId = typeof params?.id === 'string' ? params.id : ''
  const returnTo = searchParams.get('returnTo') || '/dashboard/orders'
  const [order,            setOrder]            = useState<any>(null)
  const [statusLabels, setStatusLabels] = useState<Record<string, string>>({})
  const [plantStatuses, setPlantStatuses] = useState<string[]>([])
  const [orderWorkflow, setOrderWorkflow] = useState(EMPTY_WORKFLOW)
  const [deliveryRoles, setDeliveryRoles] = useState<string[]>([])
  const [currentStaff, setCurrentStaff] = useState<any>(null)
  const [loading,          setLoading]          = useState(true)
  const [updating,         setUpdating]         = useState(false)
  const [retryingStageId, setRetryingStageId] = useState('')
  const [statusEffectiveDate, setStatusEffectiveDate] = useState(currentBusinessDateKey())
  const [timelineExpanded, setTimelineExpanded] = useState(false)
  const [showPaymentPanel, setShowPaymentPanel] = useState(false)
  const [showEditPanel, setShowEditPanel] = useState(false)
  const [riders,           setRiders]           = useState<any[]>([])
  const [assigning,        setAssigning]        = useState(false)
  const leftColumnRef = useRef<HTMLDivElement>(null)
  const [leftColumnHeight, setLeftColumnHeight] = useState(0)
  const [statusModal, setStatusModal] = useState<{ open: boolean; target: string; kind: string; reason: string }>({
    open: false,
    target: '',
    kind: 'forward',
    reason: '',
  })
  const [manualWhatsApp, setManualWhatsApp] = useState<{ open: boolean; type: 'ORDER_DETAILS' | 'PAYMENT_REMINDER_ORDER' | 'PAYMENT_REMINDER_SUMMARY'; confirm: boolean }>({
    open: false,
    type: 'ORDER_DETAILS',
    confirm: false,
  })
  const [manualWhatsAppBusy, setManualWhatsAppBusy] = useState(false)
  const [manualWhatsAppPreview, setManualWhatsAppPreview] = useState<any>(null)
  const [manualWhatsAppPreviewLoading, setManualWhatsAppPreviewLoading] = useState(false)
  const [manualWhatsAppCooldownTick, setManualWhatsAppCooldownTick] = useState(0)

  const loadOrder = useCallback(async () => {
    if (!orderId) return
    try {
      const [orderR, staffR]: [any, any] = await Promise.all([
        ordersAPI.get(orderId),
        ['SUPER_ADMIN', 'MANAGER'].includes(currentStaff?.role)
          ? staffAPI.list()
          : Promise.resolve({ data: { staff: [] } }),
      ])
      setOrder(orderR.data?.order || orderR.data)
      const allStaff = staffR.data?.staff || []
      setRiders(allStaff.filter((s: any) =>
        deliveryRoles.includes(s.role) && s.isActive
      ))
    } catch {
      toast.error('Order not found')
      router.push('/dashboard/orders')
    } finally { setLoading(false) }
  }, [currentStaff?.role, deliveryRoles, orderId])

  useEffect(() => { loadOrder() }, [loadOrder])
  useEffect(() => {
    setShowPaymentPanel(searchParams.get('payment') === '1')
  }, [orderId, searchParams])
  useEffect(() => {
    if (!order || !showPaymentPanel || searchParams.get('payment') !== '1') return
    document.getElementById('payment-panel')?.scrollIntoView({ block: 'start' })
  }, [order?.id, showPaymentPanel, searchParams])
  useEffect(() => {
    const node = leftColumnRef.current
    if (!node) return

    const updateHeight = () => setLeftColumnHeight(Math.ceil(node.getBoundingClientRect().height))
    updateHeight()

    const observer = new ResizeObserver(updateHeight)
    observer.observe(node)
    window.addEventListener('resize', updateHeight)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updateHeight)
    }
  }, [order, showPaymentPanel, showEditPanel])

  useEffect(() => {
    authAPI.me().then((r:any) => setCurrentStaff(r?.staff || r?.data?.staff || null)).catch(() => setCurrentStaff(null))
    metadataAPI.getAll().then((r:any) => {
      const metadata = r?.metadata || r?.data?.metadata || {}
      const orderStatuses = metadata.orderStatuses || []
      setStatusLabels(orderStatuses.reduce((acc: Record<string, string>, item: any) => {
        acc[item.key] = item.label || item.key
        return acc
      }, {}))
      const workflow = { ...EMPTY_WORKFLOW, ...(metadata.orderWorkflow || {}) }
      setOrderWorkflow(workflow)
      setPlantStatuses(workflow.plantLockedStatuses || orderStatuses.filter((item: any) => item.plantManaged).map((item: any) => item.key))
      setDeliveryRoles((metadata.staffRoles || []).filter((item: any) => String(item.value || '').startsWith('DELIVERY_')).map((item: any) => item.value))
    }).catch(() => {
      setStatusLabels({})
      setPlantStatuses([])
      setOrderWorkflow(EMPTY_WORKFLOW)
      setDeliveryRoles([])
      toast.error('Failed to load order metadata')
    })
  }, [])

  const noItems     = !order?.items?.length
  const isAppOrder  = order?.source === 'APP'
  const canProgress = (targetStatus: string) => !(orderWorkflow.requiresItems.includes(targetStatus) && noItems)
  const statusChoices = getStatusChoices(order?.status, orderWorkflow, currentStaff)
  const statusLabel = (status: string) => getStatusLabel(status, order?.source, statusLabels)

  const updateStatus = async (status: string) => {
    if (!canProgress(status)) {
      toast.error('Add garment items first — cannot move to processing without items', { duration: 4000 })
      return
    }
    const transitionKind = getTransitionKind(order.status, status, orderWorkflow)
    if (transitionKind === 'forbidden_delivered_cancel') {
      toast.error('Delivered orders cannot be cancelled. Use the return / re-clean flow instead.')
      return
    }
    if (transitionKind === 'forbidden_delivered_change') {
      toast.error('Delivered orders can only be corrected back to Ready for Delivery by Super Admin.')
      return
    }
    if (transitionKind === 'forbidden_cancelled_change') {
      toast.error('Cancelled orders can only be restored back to Pending.')
      return
    }

    if (['backward', 'cancel', 'restore', 'delivered_correction'].includes(transitionKind)) {
      setStatusModal({ open: true, target: status, kind: transitionKind, reason: '' })
      return
    }
    setUpdating(true)
    try {
      await ordersAPI.updateStatus(orderId, status, undefined, Number(order.version || 1), businessDateToEffectiveIso(statusEffectiveDate) || undefined)
      await loadOrder()
      toast.success(`Status updated → ${statusLabel(status)}`)
    } catch (e: any) {
      if (e?.message?.includes('items') || e?.message?.includes('ITEMS_REQUIRED')) {
        toast.error('Add garment items before moving to processing', { duration: 4000 })
      } else {
        toast.error(e?.message || 'Failed to update status')
      }
    } finally { setUpdating(false) }
  }

	  const retryWhatsAppStage = async (stageId: string) => {
    setRetryingStageId(stageId)
    const addLocalFailedRetryAttempt = (message: string) => {
      const attemptedAt = new Date().toISOString()
      setOrder((current: any) => {
        if (!current?.stages) return current
        return {
          ...current,
          stages: current.stages.map((stage: any) => {
            if (stage.id !== stageId) return stage
            const metadata = stage.metadata || {}
            const retryAttempts = Array.isArray(metadata.retryAttempts) ? metadata.retryAttempts : []
            return {
              ...stage,
              metadata: {
                ...metadata,
                retryAttempts: [
                  ...retryAttempts,
                  {
                    attemptedAt,
                    outcome: 'FAILED',
                    error: message,
                    optimistic: true,
                  },
                ],
                lastRetryAt: attemptedAt,
                lastRetryOutcome: 'FAILED',
                lastRetryError: message,
              },
		  }
          }),
        }
      })
    }
    try {
      await ordersAPI.retryWhatsApp(orderId, stageId)
      await loadOrder()
      toast.success('WhatsApp message resent')
    } catch (e: any) {
      const message = e?.message || 'Failed to retry WhatsApp message'
      addLocalFailedRetryAttempt(message)
      toast.error(message)
      window.setTimeout(() => {
        loadOrder().catch(() => undefined)
      }, 900)
	    } finally {
	      setRetryingStageId('')
	    }
	  }

  useEffect(() => {
    if (!manualWhatsApp.open || !order?.id) {
      setManualWhatsAppPreview(null)
      return
    }
    let cancelled = false
    setManualWhatsAppPreviewLoading(true)
    ordersAPI.previewManualNotification(order.id, { type: manualWhatsApp.type })
      .then((response: any) => {
        if (cancelled) return
        const nextPreview = response?.data || response
        setManualWhatsAppPreview(nextPreview)
        setManualWhatsAppCooldownTick(Number(nextPreview?.cooldown?.waitSeconds || 0))
      })
      .catch((e: any) => {
        if (cancelled) return
        setManualWhatsAppPreview({ error: e?.message || 'Failed to load WhatsApp preview' })
      })
      .finally(() => {
        if (!cancelled) setManualWhatsAppPreviewLoading(false)
      })
    return () => { cancelled = true }
  }, [manualWhatsApp.open, manualWhatsApp.type, order?.id])

  useEffect(() => {
    if (!manualWhatsApp.open || !manualWhatsAppPreview?.cooldown?.waitSeconds) return
    const startedAt = Date.now()
    const interval = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000)
      const remaining = Math.max(0, Number(manualWhatsAppPreview.cooldown.waitSeconds || 0) - elapsed)
      setManualWhatsAppCooldownTick(remaining)
      if (remaining <= 0) {
        window.clearInterval(interval)
        if (order?.id) {
          setManualWhatsAppPreviewLoading(true)
          ordersAPI.previewManualNotification(order.id, { type: manualWhatsApp.type })
            .then((response: any) => {
              const nextPreview = response?.data || response
              setManualWhatsAppPreview(nextPreview)
              setManualWhatsAppCooldownTick(Number(nextPreview?.cooldown?.waitSeconds || 0))
            })
            .catch((e: any) => setManualWhatsAppPreview({ error: e?.message || 'Failed to load WhatsApp preview' }))
            .finally(() => setManualWhatsAppPreviewLoading(false))
        }
      }
    }, 1000)
    return () => window.clearInterval(interval)
  }, [manualWhatsApp.open, manualWhatsApp.type, manualWhatsAppPreview?.cooldown?.waitSeconds, order?.id])

  const submitManualWhatsApp = async () => {
    if (!order?.id) return
    if (!manualWhatsApp.confirm) {
      toast.error('Confirm before sending WhatsApp')
      return
    }
    if (manualWhatsAppPreview?.cooldown?.waitSeconds) {
      toast.error(`Wait ${Math.max(1, manualWhatsAppCooldownTick || manualWhatsAppPreview.cooldown.waitSeconds)}s before sending again`)
      return
    }
    setManualWhatsAppBusy(true)
    try {
      if (!manualWhatsAppPreview || manualWhatsAppPreview.error) {
        toast.error('Preview must load before sending')
        return
      }
      await ordersAPI.sendManualNotification(order.id, { type: manualWhatsApp.type })
      toast.success('WhatsApp request sent')
      setManualWhatsApp({ open: false, type: 'ORDER_DETAILS', confirm: false })
      await loadOrder()
    } catch (e: any) {
      toast.error(e?.message || 'Failed to send WhatsApp')
      await loadOrder()
    } finally {
      setManualWhatsAppBusy(false)
    }
  }

	  const submitStatusModal = async () => {
    if (!statusModal.reason.trim()) {
      toast.error('Reason is required for this status correction')
      return
    }
    setUpdating(true)
    try {
      await ordersAPI.updateStatus(orderId, statusModal.target, statusModal.reason.trim(), Number(order.version || 1), businessDateToEffectiveIso(statusEffectiveDate) || undefined)
      await loadOrder()
      setStatusModal({ open: false, target: '', kind: 'forward', reason: '' })
      toast.success(`Status updated → ${statusLabel(statusModal.target)}`)
    } catch (e: any) {
      toast.error(e?.message || 'Failed to update status')
    } finally {
      setUpdating(false)
    }
  }

  const assignRider = async (riderId: string) => {
    if (!riderId) return
    setAssigning(true)
    try {
      await deliveryAPI.assignOrder(orderId, riderId)
      await loadOrder()
      const rider = riders.find((r: any) => r.id === riderId)
      toast.success(`Order assigned to ${rider?.name}`)
    } catch (e: any) {
      toast.error(e?.message || 'Failed to assign rider')
    } finally { setAssigning(false) }
  }

  if (loading) return <div style={{padding:64,textAlign:'center',color:'#9dafc8',fontFamily:"var(--crm-font-ui)",fontSize:16}}>Loading order…</div>
  if (!order)  return null

  const isReturnedOriginal = order.status === 'CANCELLED' && order.notes?.includes('[RETURNED')
  const isLocked       = order.status === 'RETURNED' || isReturnedOriginal
  const nextSt         = orderWorkflow.next[order.status]
  const nextBlocked    = Boolean(nextSt && !canProgress(nextSt))
  const resolvedWhatsAppFailureIds = getResolvedWhatsAppFailureIds(order.stages || [])
  const timelineStages = collapseQueuedWhatsAppEvents(order.stages || [])
  const forwardActionStatuses = statusChoices.filter((status) => {
    if (status === order.status) return false
    return status === nextSt || (orderWorkflow.allowedForward[order.status] || []).includes(status)
  })
  const showItemsPanel = !order.isReturn && !isLocked && !plantStatuses.includes(order.status) && noItems && statusChoices.some((status) => orderWorkflow.requiresItems.includes(status))
  const canEditOrder = !order.isReturn && !isLocked && !plantStatuses.includes(order.status) && !['DELIVERED', 'CANCELLED', 'RETURNED'].includes(order.status) && hasCorrectionAuthority(currentStaff)
  const manualWhatsAppCooldownRemaining = manualWhatsApp.open && manualWhatsAppPreview?.cooldown?.waitSeconds
    ? Math.max(0, manualWhatsAppCooldownTick || Number(manualWhatsAppPreview.cooldown.waitSeconds || 0))
    : 0
  const currentPermissions = currentStaff?.effectivePermissions || currentStaff?.permissions || []
  const canRefund = currentPermissions.includes('*') || currentPermissions.includes('finance.refund')
  const canAssignRider = orderWorkflow.riderAssignableStatuses.includes(order.status)
  const outstandingAmount = getOutstandingAmount(order)
  const totalPieces = order.items?.reduce((sum: number, item: any) => sum + (item.quantity || 0), 0) || 0

  return (
    <div className="order-detail-page" style={{padding:'30px 36px 60px',maxWidth:1180,margin:'0 auto',fontFamily:"var(--crm-font-ui)"}}>
      {order.status === 'RETURNED' && (
        <div style={{background:'#fef2f2',border:'1px solid #fca5a5',borderRadius:14,padding:'12px 16px',marginBottom:16,fontSize:13,color:'#991b1b'}}>
          This order has been returned. {order.notes?.includes('[RETURNED') && <span>{order.notes.match(/[RETURNED[^]]+]/)?.[0]?.replace(/[[]]/g,'')}</span>}
        </div>
      )}

      {order.isReturn && order.originalOrderId && (
        <div style={{background:'#eff6ff',border:'1px solid #bfdbfe',borderRadius:14,padding:'12px 16px',marginBottom:16,fontSize:13,color:'#1d4ed8'}}>
          ↩ Return / Re-clean order — <Link href={'/dashboard/orders/'+order.originalOrderId} style={{color:'#1d4ed8',fontWeight:600}}>View original order</Link>
        </div>
      )}

      <div style={{marginBottom:22}}>
        <Link href={returnTo} style={{display:'inline-flex',alignItems:'center',gap:6,fontSize:13,color:'#6b7fa3',fontWeight:600,textDecoration:'none',marginBottom:18}}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
          Back to Orders
        </Link>
        <div style={{display:'flex',alignItems:'flex-start',justifyContent:'space-between',gap:20,flexWrap:'wrap' as const}}>
          <div>
            <div style={{fontFamily:'var(--crm-font-display)',fontWeight:800,fontSize:26,color:'#023c62',lineHeight:1.1}}>{order.orderNumber}</div>
            <div style={{fontSize:13,color:'#6b7fa3',marginTop:4}}>
              Placed {formatBusinessDateTime(order.createdAt)} · {order.createdBy?.name || order.customer?.name || 'Staff'}
            </div>
          </div>
          <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap' as const}}>
            <span className={`status-badge status-${order.status}`}>{statusLabel(order.status)}</span>
            {outstandingAmount > 0
              ? <span style={{padding:'4px 10px',borderRadius:999,fontSize:12,fontWeight:700,background:'#fee2e2',color:'#991b1b'}}>Unpaid</span>
              : <span style={{padding:'4px 10px',borderRadius:999,fontSize:12,fontWeight:700,background:'#dcfce7',color:'#166534'}}>Paid</span>
            }
            {isAppOrder && <span style={{padding:'4px 10px',borderRadius:999,fontSize:12,fontWeight:700,background:'#eff6ff',color:'#1d4ed8'}}>App Pickup</span>}
          </div>
        </div>
      </div>

      {showItemsPanel && (
        <div style={{background:'#fff8e6',border:'1.5px solid #f59e0b',borderRadius:18,padding:'16px 20px',marginBottom:22,display:'flex',alignItems:'flex-start',gap:14}}>
          <AlertTriangle size={22} color="#f59e0b" style={{flexShrink:0}} />
          <div>
            <div style={{fontWeight:800,color:'#92400e',fontSize:15,marginBottom:4}}>No garments logged yet</div>
            <div style={{fontSize:13,color:'#b45309',lineHeight:1.7}}>
              {isAppOrder
                ? 'This order started as an app pickup request. Log the garments collected during pickup before pushing it deeper into processing.'
                : 'This order does not have garment items yet. Add them before moving ahead in the workflow.'}
            </div>
          </div>
        </div>
      )}

      <div className="order-detail-metrics" style={{display:'grid',gridTemplateColumns:'repeat(4,minmax(0,1fr))',gap:14,marginBottom:20}}>
        <OrderMetric icon={IndianRupee} label="Order Total" value={formatCurrency(order.totalAmount || 0)} note="Current billed total from the order record." tone="blue" />
        <OrderMetric icon={PackageCheck} label="Garments" value={String(totalPieces)} note={noItems ? 'Items still need to be logged.' : `${order.items?.length || 0} distinct item line(s) added.`} tone="amber" />
        <OrderMetric icon={Receipt} label="Collected" value={formatCurrency((order.paidAmount || 0) + (order.writeOffAmount || 0))} note={order.writeOffAmount ? `Includes write-off of ${formatCurrency(order.writeOffAmount)}` : 'Payments and approved write-offs booked so far.'} tone="green" />
        <OrderMetric icon={Clock3} label="Outstanding" value={formatCurrency(outstandingAmount)} note={outstandingAmount === 0 ? 'No pending collection remains.' : 'Remaining amount still to be collected.'} tone="violet" />
      </div>

      <div className="order-detail-layout" style={{display:'grid',gridTemplateColumns:'minmax(0,1.6fr) minmax(340px,1fr)',gap:20,alignItems:'start'}}>
        {/* LEFT COLUMN */}
        <div ref={leftColumnRef} style={{minWidth:0}}>
          {showItemsPanel && (
            <EditOrderPanel order={order} mode="add" onSaved={() => { setShowEditPanel(false); loadOrder() }} />
          )}

          {showEditPanel && !showItemsPanel && (
            <div style={{ marginBottom: 20 }}>
              <EditOrderPanel order={order} mode="edit" onSaved={() => { setShowEditPanel(false); loadOrder() }} onCancel={() => setShowEditPanel(false)} />
            </div>
          )}

          {/* Customer panel */}
          <div style={{background:'#fff',border:'1px solid #e3edf6',borderRadius:14,marginBottom:20}}>
            <div style={{padding:'16px 20px',borderBottom:'1px solid #edf3f8',fontFamily:'var(--crm-font-display)',fontWeight:700,fontSize:15,color:'#023c62',display:'flex',justifyContent:'space-between',alignItems:'center'}}>
              Customer
              <Link href={'/dashboard/customers/'+(order.customer?.id||'')} style={{fontSize:12.5,fontWeight:600,color:'#035a8f',textDecoration:'none'}}>View Profile</Link>
            </div>
            {[
              ['Name', order.customer?.name || '—'],
              ['Phone', order.customer?.phone || '—'],
              ['Address', order.pickupAddress || 'No address on file'],
            ].map(([label,val]:any) => (
              <div key={label} style={{display:'flex',justifyContent:'space-between',padding:'10px 20px',fontSize:13.5,borderBottom:'1px solid #f3f7fa'}}>
                <span style={{color:'#6b7fa3'}}>{label}</span>
                <span style={{
                  color: label === 'Phone' ? '#9dafc8' : '#1a2332',
                  fontWeight: label === 'Phone' ? 800 : 600,
                  fontFamily: label === 'Phone' ? 'var(--crm-font-mono)' : 'var(--crm-font-ui)',
                  letterSpacing: label === 'Phone' ? '0.01em' : 0,
                  textAlign:'right' as const,
                  maxWidth:'60%',
                }}>{val}</span>
              </div>
            ))}
          </div>

          {/* Items panel */}
          <div style={{background:'#fff',border:'1px solid #e3edf6',borderRadius:14,marginBottom:20}}>
            <div style={{padding:'16px 20px',borderBottom:'1px solid #edf3f8',fontFamily:'var(--crm-font-display)',fontWeight:700,fontSize:15,color:'#023c62',display:'flex',justifyContent:'space-between',alignItems:'center'}}>
              {'Items'+(order.items?.length>0?' ('+order.items.length+')':'')}
              <div style={{display:'flex',alignItems:'center',gap:8}}>
                {noItems && <span style={{fontSize:12,padding:'4px 10px',background:'#fff8e6',color:'#b45309',borderRadius:20,fontWeight:700}}>No items yet</span>}
                {canEditOrder && !showItemsPanel && (
                  <button onClick={() => setShowEditPanel((open) => !open)}
                    style={{fontSize:12,padding:'6px 11px',background:showEditPanel?'#023c62':'#fff',color:showEditPanel?'#fff':'#023c62',border:'1.5px solid #dce8f0',borderRadius:9,fontWeight:800,cursor:'pointer'}}>
                    {showEditPanel ? 'Close Edit' : 'Edit Order'}
                  </button>
                )}
              </div>
            </div>
            {noItems ? (
              <div style={{padding:'28px 20px',textAlign:'center' as const,color:'#9dafc8',fontSize:13}}>No garments logged yet</div>
            ) : (
              <>
                {order.items.map((it:any) => {
                  const code = itemServiceCode(it)
                  return (
                    <div key={it.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'12px 20px',borderBottom:'1px solid #f3f7fa'}}>
                      <div>
                        <div style={{fontWeight:600,fontSize:13.5,color:'#1a2332'}}>{it.serviceName}{code && !it.serviceName?.includes(code) ? ` (${code})` : ''}</div>
                        <div style={{fontSize:11.5,color:'#9dafc8',marginTop:2}}>Qty {it.quantity} · ₹{it.unitPrice} each</div>
                      </div>
                      <div style={{fontFamily:'var(--crm-font-mono)',fontWeight:700,color:'#023c62',fontSize:13.5}}>₹{(it.subtotal||it.unitPrice*it.quantity).toLocaleString('en-IN')}</div>
                    </div>
                  )
                })}
                <div style={{display:'flex',justifyContent:'space-between',padding:'12px 20px',fontSize:14}}>
                  <span style={{color:'#6b7fa3'}}>Subtotal</span>
                  <span style={{fontFamily:'var(--crm-font-mono)'}}>₹{(order.subtotal||order.totalAmount||0).toLocaleString('en-IN')}</span>
                </div>
                {(order.discount||0)>0 && (
                  <div style={{display:'flex',justifyContent:'space-between',padding:'12px 20px',fontSize:14}}>
                    <span style={{color:'#6b7fa3'}}>Discount</span>
                    <span style={{fontFamily:'var(--crm-font-mono)'}}>−₹{order.discount.toLocaleString('en-IN')}</span>
                  </div>
                )}
                <div style={{display:'flex',justifyContent:'space-between',padding:'14px 20px',fontSize:16,fontFamily:'var(--crm-font-display)',fontWeight:700,color:'#023c62',borderTop:'2px solid #023c62'}}>
                  <span>Total</span>
                  <span style={{fontFamily:'var(--crm-font-mono)'}}>₹{(order.totalAmount||0).toLocaleString('en-IN')}</span>
                </div>
              </>
            )}
          </div>

          {/* Delivery panel */}
          <div style={{background:'#fff',border:'1px solid #e3edf6',borderRadius:14}}>
            <div style={{padding:'16px 20px',borderBottom:'1px solid #edf3f8',fontFamily:'var(--crm-font-display)',fontWeight:700,fontSize:15,color:'#023c62'}}>Delivery</div>
            {[
              ['Pickup Date', order.pickupDate ? formatBusinessDate(order.pickupDate) : 'Not scheduled'],
              ['Expected Delivery', order.deliveryDate ? formatBusinessDate(order.deliveryDate) : 'Not scheduled'],
              ['Assigned Staff', order.assignedTo?.name || '—'],
            ].map(([label,val]:any) => (
              <div key={label} style={{display:'flex',justifyContent:'space-between',padding:'10px 20px',fontSize:13.5,borderBottom:'1px solid #f3f7fa'}}>
                <span style={{color:'#6b7fa3'}}>{label}</span>
                <span style={{color:'#1a2332',fontWeight:600}}>{val}</span>
              </div>
            ))}
          </div>
        </div>

        {/* RIGHT COLUMN */}
        <div
          className="order-detail-sidebox"
          style={{
            display:'flex',
            flexDirection:'column' as const,
            gap:12,
            height:leftColumnHeight ? leftColumnHeight : undefined,
            maxHeight:leftColumnHeight ? leftColumnHeight : undefined,
          }}
        >
          {/* Actions panel */}
          <div style={{background:'#fff',border:'1px solid #e3edf6',borderRadius:14}}>
            <div style={{padding:'16px 20px',borderBottom:'1px solid #edf3f8',fontFamily:'var(--crm-font-display)',fontWeight:700,fontSize:15,color:'#023c62'}}>Actions</div>
            <div style={{padding:16,display:'flex',flexDirection:'column' as const,gap:8}}>
              <label style={{display:'grid',gap:5,fontSize:11.5,color:'#6b7fa3',fontWeight:700,textTransform:'uppercase' as const,letterSpacing:'0.05em'}}>
                Action Date
                <input type="date" value={statusEffectiveDate} max={currentBusinessDateKey()} onChange={(event) => setStatusEffectiveDate(event.target.value)}
                  style={{padding:'9px 10px',border:'1.5px solid #dce8f0',borderRadius:9,fontSize:12.5,color:'#142033',fontWeight:600,textTransform:'none' as const,letterSpacing:0}} />
              </label>
              {forwardActionStatuses.length > 0 && !isLocked && !order.isReturn && forwardActionStatuses.map((targetStatus, index) => {
                const blocked = !canProgress(targetStatus)
                const isPrimary = targetStatus === nextSt || index === 0
                const isDirectDelivered = targetStatus === 'DELIVERED'
                return (
                  <button key={targetStatus} onClick={()=>updateStatus(targetStatus)} disabled={updating||blocked}
                    style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,width:'100%',padding:11,borderRadius:9,fontSize:13.5,fontWeight:700,border:isPrimary?'none':'1.5px solid #dce8f0',cursor:blocked?'not-allowed':'pointer',background:blocked?'#f1f5f9':isPrimary?'#023c62':'#fff',color:blocked?'#9dafc8':isPrimary?'#fff':'#023c62',opacity:updating?0.6:1,whiteSpace:'normal' as const,lineHeight:1.35}}>
                    {blocked && <AlertTriangle size={14} color="#f59e0b"/>}
                    {updating ? 'Updating…' : isDirectDelivered ? 'Mark as Delivered / Store Pickup' : 'Mark as '+statusLabel(targetStatus)}
                  </button>
                )
              })}
              {(outstandingAmount>0 || (order.payments || []).length > 0) && (
                <button onClick={()=>setShowPaymentPanel(v=>!v)}
                  style={{display:'flex',alignItems:'center',justifyContent:'center',width:'100%',padding:11,borderRadius:9,fontSize:13.5,fontWeight:700,background:'#fff',color:'#023c62',border:'1.5px solid #dce8f0',cursor:'pointer'}}>
                  {showPaymentPanel ? 'Hide Payment Panel' : outstandingAmount > 0 ? 'Record / Manage Payment' : 'Manage Payments'}
                </button>
              )}
              {canEditOrder && (
                <button onClick={()=>setShowEditPanel(v=>!v)}
                  style={{display:'flex',alignItems:'center',justifyContent:'center',width:'100%',padding:11,borderRadius:9,fontSize:13.5,fontWeight:700,background:showEditPanel?'#023c62':'#fff',color:showEditPanel?'#fff':'#023c62',border:'1.5px solid #dce8f0',cursor:'pointer'}}>
                  {showEditPanel ? 'Close Order Edit' : 'Edit Items / Pricing'}
                </button>
              )}
	              <div style={{display:'flex',gap:8}}>
	                {order.customer?.phone && (
	                  <button onClick={() => setManualWhatsApp({ open: true, type: 'ORDER_DETAILS', confirm: false })}
	                    style={{flex:'1 1 0',minWidth:0,display:'flex',alignItems:'center',justifyContent:'center',gap:6,padding:9,borderRadius:8,background:'#fff',border:'1px solid #dce8f0',color:'#3d5470',fontSize:12,fontWeight:600,textDecoration:'none'}}>
	                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 20l1.3-3.9A7.5 7.5 0 1 1 9 18.5L4 20z"/></svg>
	                    Message
	                  </button>
	                )}
                <button onClick={() => openPrintWindow('/dashboard/print?orderId='+order.id+'&type=receipt&autoprint=1')}
                  style={{flex:'1 1 0',minWidth:0,display:'flex',alignItems:'center',justifyContent:'center',gap:6,padding:9,borderRadius:8,background:'#fff',border:'1px solid #dce8f0',color:'#3d5470',fontSize:12,fontWeight:600,cursor:'pointer',fontFamily:'var(--crm-font-ui)'}}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9V4h12v5"/><path d="M6 18h12v3H6z"/><path d="M4 9h16v7H4z"/></svg>
                  Print
                </button>
              </div>
              {order.invoice?.id && <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:8}}>
                <button onClick={() => viewInvoicePdf(order.invoice.id).catch((error) => toast.error(error.message))}
                  style={{display:'flex',alignItems:'center',justifyContent:'center',gap:6,padding:9,borderRadius:8,background:'#eef7fb',border:'1px solid #bcd7e7',color:'#023c62',fontSize:12,fontWeight:700,cursor:'pointer',fontFamily:'var(--crm-font-ui)'}}>
                  View / Print Invoice
                </button>
                <button onClick={() => downloadInvoicePdf(order.invoice.id, order.invoice.invoiceNumber).catch((error) => toast.error(error.message))}
                  style={{display:'flex',alignItems:'center',justifyContent:'center',gap:6,padding:9,borderRadius:8,background:'#fff',border:'1px solid #bcd7e7',color:'#023c62',fontSize:12,fontWeight:700,cursor:'pointer',fontFamily:'var(--crm-font-ui)'}}>
                  Download Invoice
                </button>
              </div>}
              {orderWorkflow.cancellableStatuses.includes(order.status)&&!order.isReturn&&(
                <button onClick={()=>updateStatus('CANCELLED')}
                  style={{display:'flex',alignItems:'center',justifyContent:'center',width:'100%',padding:11,borderRadius:9,fontSize:13.5,fontWeight:700,background:'#fff',color:'#c0392b',border:'1.5px solid #f3c7bf',cursor:'pointer',marginTop:4}}>
                  Cancel Order
                </button>
              )}
            </div>
          </div>

          {/* Timeline panel */}
          <div style={{background:'#fff',border:'1px solid #e3edf6',borderRadius:14}}>
            <div style={{padding:'16px 20px',borderBottom:'1px solid #edf3f8',fontFamily:'var(--crm-font-display)',fontWeight:700,fontSize:15,color:'#023c62'}}>Timeline</div>
            <div style={{paddingTop:16}}>
              {!timelineStages.length ? (
                <div style={{padding:'20px',color:'#9dafc8',fontSize:13}}>No timeline entries yet</div>
              ) : timelineStages.map((st:any,i:number,arr:any[])=>{
                const isWhatsAppFailed = st.stage === 'WHATSAPP_FAILED'
                const isWhatsAppSent = st.stage === 'WHATSAPP_SENT'
                const isActionFailed = st.eventType === 'ACTION_FAILED' || st.stage === 'ORDER_STATUS_FAILED'
                const isActionAttempted = st.eventType === 'ACTION_ATTEMPTED'
                const isActionSucceeded = st.eventType === 'ACTION_SUCCEEDED'
                const actionFailureDisplay = isActionFailed ? getActionFailureDisplay(st) : null
                const timelineNote = actionFailureDisplay?.message || getTimelineNote(st.notes)
                const timelineErrorCode = actionFailureDisplay?.code || ''
                const retryResolved = resolvedWhatsAppFailureIds.has(st.id)
                const failedRetryAttempts = Array.isArray(st.metadata?.retryAttempts)
                  ? st.metadata.retryAttempts.filter((attempt: any) => attempt?.outcome === 'FAILED')
                  : []
                return (
		                <div key={st.id} style={{display:'flex',gap:12,padding:'0 20px 18px',position:'relative' as const,minWidth:0}}>
                    <div style={{display:'flex',flexDirection:'column' as const,alignItems:'center'}}>
	                      <div style={{width:isWhatsAppFailed||isActionFailed?18:10,height:isWhatsAppFailed||isActionFailed?18:10,borderRadius:999,background:isWhatsAppFailed||isActionFailed?'#fee2e2':isWhatsAppSent||isActionSucceeded?'#dcfce7':isActionAttempted?'#fef3c7':'#023c62',color:isWhatsAppFailed||isActionFailed?'#dc2626':isWhatsAppSent||isActionSucceeded?'#16a34a':isActionAttempted?'#b45309':'#fff',marginTop:isWhatsAppFailed||isActionFailed?1:4,flexShrink:0,display:'flex',alignItems:'center',justifyContent:'center'}}>
                          {isWhatsAppFailed || isActionFailed ? <XCircle size={16} strokeWidth={2.4}/> : null}
                        </div>
	                      {i<arr.length-1&&<div style={{width:2,flex:1,background:'#e3edf6',margin:'3px 0'}}/>}
	                    </div>
		                  <div style={{minWidth:0,flex:1,border:isWhatsAppFailed||isActionFailed?'1px solid #fecaca':'none',background:isWhatsAppFailed||isActionFailed?'#fff7f7':'transparent',borderRadius:isWhatsAppFailed||isActionFailed?12:0,padding:isWhatsAppFailed||isActionFailed?'10px 12px':0,marginTop:isWhatsAppFailed||isActionFailed?-5:0}}>
                        <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:12}}>
		                      <div style={{fontSize:13,fontWeight:800,color:isWhatsAppFailed||isActionFailed?'#b91c1c':'#142033'}}>{getTimelineTitle(st.stage, st.notes, statusLabel)}</div>
                          {isWhatsAppFailed && retryResolved && (
                            <span style={{display:'inline-flex',alignItems:'center',gap:5,border:'1px solid #bbf7d0',background:'#f0fdf4',color:'#15803d',borderRadius:999,padding:'5px 10px',fontSize:11.5,fontWeight:800,whiteSpace:'nowrap' as const}}>
                              Retried successfully
                            </span>
                          )}
                          {isWhatsAppFailed && !retryResolved && (
                            <button
                              onClick={() => retryWhatsAppStage(st.id)}
                              disabled={retryingStageId === st.id}
                              style={{display:'inline-flex',alignItems:'center',gap:5,border:'1px solid #fecaca',background:'#fff',color:'#b91c1c',borderRadius:999,padding:'5px 10px',fontSize:11.5,fontWeight:800,cursor:retryingStageId === st.id ? 'wait' : 'pointer',whiteSpace:'nowrap' as const,opacity:retryingStageId === st.id ? 0.7 : 1}}
                            >
                              <RotateCcw size={12}/>
                              {retryingStageId === st.id ? 'Retrying' : 'Retry'}
                            </button>
                          )}
                        </div>
                        <div style={{fontSize:11.5,color:isWhatsAppFailed||isActionFailed?'#b45353':'#9dafc8',marginTop:2,overflowWrap:'anywhere' as const,lineHeight:1.45}}>{st.notificationQueuedAt ? `Queued ${formatBusinessDateTime(st.notificationQueuedAt)} · outcome recorded ${formatBusinessDateTime(st.createdAt)}` : formatBusinessDateTime(st.createdAt)}{timelineNote ? ` · ${timelineNote}` : ''}</div>
                          {timelineErrorCode && (
                            <div style={{marginTop:7,display:'inline-flex',alignItems:'center',gap:6,border:'1px solid #fecaca',background:'#fff',color:'#991b1b',borderRadius:999,padding:'4px 8px',fontSize:11,fontWeight:800,letterSpacing:'0.02em'}}>
                              Ref: {timelineErrorCode}
                            </div>
                          )}
                          {isWhatsAppFailed && failedRetryAttempts.length > 0 && (
                            <div style={{marginTop:9,display:'grid',gap:6}}>
                              {failedRetryAttempts.map((attempt: any, attemptIndex: number) => {
                                const attemptedAt = attempt?.attemptedAt ? new Date(attempt.attemptedAt) : null
                              const attemptedAtLabel = attemptedAt && !Number.isNaN(attemptedAt.getTime()) ? formatBusinessDateTime(attemptedAt) : 'Unknown time'
                                return (
                                  <div key={`${st.id}-retry-${attemptIndex}`} style={{border:'1px solid #fecaca',background:'#fff',borderRadius:10,padding:'7px 9px',fontSize:11.5,color:'#991b1b',lineHeight:1.4,overflowWrap:'anywhere' as const}}>
                                    <strong>Retry failed</strong> at {attemptedAtLabel}{attempt?.error ? ` · ${attempt.error}` : ''}
                                  </div>
                                )
                              })}
                            </div>
                          )}
                    </div>
	                  </div>
                )
              })}
            </div>
          </div>

          {/* Payment panel (toggled) */}
          {showPaymentPanel && (
            <section id="payment-panel" aria-label="Record and manage order payments">
            <PaymentPanel orderId={order.id} customerId={order.customer?.id} walletBalance={Number(order.customer?.walletBalance || 0)} totalAmount={order.totalAmount||0} paidAmount={order.paidAmount||0} paymentStatus={order.paymentStatus||'UNPAID'} writeOffAlreadyDone={order.writeOffAmount||0} payments={order.payments || []} refundAttempts={order.razorpayRefundAttempts || []} canRefund={canRefund} onPaymentRecorded={loadOrder} />
            </section>
          )}

          {/* Rider assignment */}
          {canAssignRider && riders.length>0 && (
            <div style={{background:'#fff',border:'1px solid #e3edf6',borderRadius:14,padding:16}}>
              <div style={{fontSize:11,color:'#6b7fa3',fontWeight:600,letterSpacing:'0.08em',textTransform:'uppercase' as const,marginBottom:12}}>Assign Rider</div>
              <select defaultValue={order.assignedToId||''} onChange={e=>assignRider(e.target.value)} disabled={assigning}
                style={{width:'100%',border:'1.5px solid #dce8f0',borderRadius:10,padding:'10px 12px',fontSize:13,color:'#1a2332',opacity:assigning?0.6:1}}>
                <option value="">— Select a rider —</option>
                {riders.map((r:any)=><option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </div>
          )}

          {/* Status correction */}
          {statusChoices.length>1 && (
            <div style={{background:'#fff',border:'1px solid #e3edf6',borderRadius:14,padding:16}}>
              <div style={{fontSize:11,fontWeight:600,color:'#6b7fa3',textTransform:'uppercase' as const,letterSpacing:'0.06em',marginBottom:10}}>Correct Status</div>
              {noItems && (
                <div style={{fontSize:12,color:'#b45309',background:'#fff8e6',borderRadius:8,padding:'7px 12px',marginBottom:10}}>Add items first to unlock processing statuses</div>
              )}
              <div style={{display:'flex',gap:8,flexWrap:'wrap' as const}}>
                {statusChoices.map((s:string)=>{
                  const isCurrent=s===order.status; const isBlocked=!isCurrent&&!canProgress(s)
                  return (
                    <button key={s} onClick={()=>updateStatus(s)} disabled={isCurrent||updating}
                      style={{padding:'6px 12px',borderRadius:8,fontSize:11,fontWeight:600,cursor:isCurrent||updating?'default':isBlocked?'not-allowed':'pointer',border:'1px solid '+(isCurrent?'#023c62':isBlocked?'#f59e0b':'#dce8f0'),background:isCurrent?'#023c62':isBlocked?'#fff8e6':'#fff',color:isCurrent?'#fff':isBlocked?'#b45309':'#6b7fa3',opacity:updating?0.6:1}}>
                      {statusLabel(s)}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {/* Print options */}
          <div style={{background:'#fff',border:'1px solid #e3edf6',borderRadius:14,padding:16}}>
            <div style={{fontSize:11,fontWeight:600,color:'#6b7fa3',textTransform:'uppercase' as const,letterSpacing:'0.06em',marginBottom:10}}>More Print Options</div>
            <div style={{display:'grid',gap:8}}>
              {([
                ['/dashboard/print?orderId='+order.id+'&type=thermal&autoprint=1','80mm Thermal'],
                ['/dashboard/print?orderId='+order.id+'&type=garment&autoprint=1','Garment Tags'],
                ['/dashboard/print?orderId='+order.id+'&type=label&autoprint=1','Label Tags'],
                ['/dashboard/print?orderId='+order.id+'&type=bag&autoprint=1','Bag Tags'],
              ] as Array<[string, string]>).map(([href,label])=>(
                <button key={href} onClick={() => openPrintWindow(href)} style={{display:'flex',alignItems:'center',padding:'9px 12px',borderRadius:10,border:'1px solid #dce8f0',background:'#fff',color:'#023c62',fontSize:13,fontWeight:600,cursor:'pointer',fontFamily:'var(--crm-font-ui)'}}>
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
      {manualWhatsApp.open && (
        <div className="crm-whatsapp-backdrop" style={{position:'fixed',inset:0,background:'rgba(15,23,42,0.42)',display:'flex',alignItems:'center',justifyContent:'center',zIndex:1000,padding:'18px',boxSizing:'border-box'}}>
          <div className="crm-whatsapp-dialog" style={{width:'min(720px,100%)',maxHeight:'min(760px,calc(100vh - 36px))',background:'#fff',borderRadius:18,border:'1px solid #e4edf5',boxShadow:'0 28px 64px rgba(2,60,98,0.22)',overflow:'hidden',display:'flex',flexDirection:'column'}}>
            <div style={{padding:'18px 22px',borderBottom:'1px solid #edf3f8',flexShrink:0}}>
              <div style={{fontSize:18,fontWeight:900,color:'#023c62'}}>Send WhatsApp</div>
              <div style={{fontSize:12.5,color:'#6b7fa3',marginTop:4}}>
                {order.orderNumber} · {order.customer?.name || 'Customer'} · Balance {formatCurrency(outstandingAmount)}
              </div>
            </div>
            <div className="crm-whatsapp-body" style={{padding:22,display:'grid',gap:12,overflowY:'auto',minHeight:0}}>
              {[
                { type: 'ORDER_DETAILS', title: 'Resend order details', detail: 'Resends the order-created template used for this order source, with the invoice link.' },
                { type: 'PAYMENT_REMINDER_ORDER', title: 'Payment reminder for this order', detail: 'Sends this order outstanding amount with payment details.' },
                { type: 'PAYMENT_REMINDER_SUMMARY', title: 'Customer full O/S summary', detail: 'Sends customer-level pending order count and total outstanding.' },
              ].map((option: any) => (
                <label key={option.type} style={{display:'grid',gridTemplateColumns:'18px 1fr',gap:10,padding:12,border:'1px solid #dce8f0',borderRadius:12,cursor:'pointer',background:manualWhatsApp.type === option.type ? '#eff6ff' : '#fff'}}>
                  <input type="radio" checked={manualWhatsApp.type === option.type} onChange={() => setManualWhatsApp((current) => ({ ...current, type: option.type, confirm: false }))} />
                  <span>
                    <strong style={{display:'block',fontSize:13.5,color:'#142033'}}>{option.title}</strong>
                    <span style={{display:'block',fontSize:12,color:'#6b7fa3',marginTop:2,lineHeight:1.4}}>{option.detail}</span>
                  </span>
                </label>
              ))}
              <label style={{display:'flex',gap:9,alignItems:'flex-start',fontSize:12.5,color:'#51657f',lineHeight:1.45}}>
                <input type="checkbox" checked={manualWhatsApp.confirm} onChange={(e) => setManualWhatsApp((current) => ({ ...current, confirm: e.target.checked }))} />
                I confirm this will send a WhatsApp template to the customer and create a timeline log.
              </label>
              <div style={{border:'1px solid #dce8f0',borderRadius:12,background:'#f8fafc',padding:12,minHeight:260}}>
                <div style={{display:'flex',justifyContent:'space-between',gap:10,alignItems:'center',marginBottom:8}}>
                  <div style={{fontSize:11,fontWeight:800,color:'#6b7fa3',textTransform:'uppercase',letterSpacing:'0.06em'}}>Message Preview</div>
                  {manualWhatsAppPreviewLoading && <div style={{fontSize:11.5,color:'#6b7fa3',fontWeight:800}}>Updating...</div>}
                </div>
                {manualWhatsAppPreview?.error ? (
                  <div style={{fontSize:12,color:'#b91c1c',fontWeight:700}}>{manualWhatsAppPreview.error}</div>
                ) : (
                  <>
                    {(manualWhatsAppPreview?.paymentAccount?.qrImageDataUrl || manualWhatsAppPreview?.qrImage) && <img src={manualWhatsAppPreview.paymentAccount?.qrImageDataUrl || manualWhatsAppPreview.qrImage} alt="Payment QR preview" style={{width:96,height:96,objectFit:'contain',border:'1px solid #dce8f0',borderRadius:10,background:'#fff',marginBottom:10}} />}
                    {manualWhatsAppCooldownRemaining > 0 && (
                      <div style={{border:'1px solid #fde68a',background:'#fffbeb',borderRadius:10,padding:10,marginBottom:10}}>
                        <div style={{display:'flex',justifyContent:'space-between',gap:10,fontSize:12,color:'#92400e',fontWeight:900}}>
                          <span>Cooldown active</span>
                          <span>{manualWhatsAppCooldownRemaining}s</span>
                        </div>
                        <div style={{height:5,background:'#fde68a',borderRadius:999,overflow:'hidden',marginTop:8}}>
                          <div style={{height:'100%',width:`${Math.max(0, Math.min(100, (manualWhatsAppCooldownRemaining / Number(manualWhatsAppPreview.cooldown.waitSeconds || 60)) * 100))}%`,background:'#f59e0b',borderRadius:999,transition:'width 1s linear'}} />
                        </div>
                        <div style={{fontSize:11.5,color:'#a16207',marginTop:7,lineHeight:1.35}}>Send will unlock only after the CRM rechecks the server.</div>
                      </div>
                    )}
                    <pre style={{whiteSpace:'pre-wrap',margin:0,fontFamily:'var(--crm-font-ui)',fontSize:12.5,lineHeight:1.5,color:'#142033',maxHeight:220,overflowY:'auto',background:'#fff',border:'1px solid #edf3f8',borderRadius:10,padding:12}}>{manualWhatsAppPreview?.body || 'Preview not available'}</pre>
                    <div style={{marginTop:10,fontSize:12,color:'#023c62',fontWeight:800}}>Button: {manualWhatsAppPreview?.buttonLabel || 'View Invoice'}</div>
                  </>
                )}
              </div>
            </div>
            <div className="crm-whatsapp-footer" style={{display:'flex',justifyContent:'flex-end',gap:10,padding:'14px 22px',borderTop:'1px solid #edf3f8',background:'#f8fafc',flexShrink:0}}>
              <button onClick={() => setManualWhatsApp({ open:false, type:'ORDER_DETAILS', confirm:false })} disabled={manualWhatsAppBusy}
                style={{padding:'9px 14px',borderRadius:10,border:'1px solid #dce8f0',background:'#fff',color:'#51657f',fontWeight:700,cursor:manualWhatsAppBusy?'wait':'pointer'}}>
                Cancel
              </button>
              <button onClick={submitManualWhatsApp} disabled={manualWhatsAppBusy || !manualWhatsApp.confirm || manualWhatsAppPreviewLoading || Boolean(manualWhatsAppPreview?.error) || manualWhatsAppCooldownRemaining > 0}
                style={{padding:'9px 16px',borderRadius:10,border:'none',background:'#0d7a4e',color:'#fff',fontWeight:800,cursor:manualWhatsAppBusy?'wait':'pointer',opacity:(!manualWhatsApp.confirm || manualWhatsAppBusy || manualWhatsAppCooldownRemaining > 0)?0.6:1}}>
                {manualWhatsAppBusy ? 'Sending...' : manualWhatsAppCooldownRemaining > 0 ? `Wait ${manualWhatsAppCooldownRemaining}s` : 'Send WhatsApp'}
              </button>
            </div>
          </div>
        </div>
      )}
      {statusModal.open && (() => {
        const meta = getCorrectionMeta(statusModal.kind)
        return (
          <div style={{ position:'fixed', inset:0, background:'rgba(15,23,42,0.42)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:80, padding:20 }}>
            <div style={{ width:'100%', maxWidth:560, background:'#fff', borderRadius:24, border:'1px solid #e4edf5', boxShadow:'0 28px 64px rgba(2,60,98,0.22)', overflow:'hidden' }}>
              <div style={{ padding:'20px 24px 16px', background:meta.bg, borderBottom:'1px solid #edf3f8' }}>
                <div style={{ fontFamily:'var(--crm-font-display)', fontWeight:800, fontSize:22, color:meta.tone }}>{meta.title}</div>
                <div style={{ marginTop:6, fontSize:13, lineHeight:1.55, color:'#51657f' }}>
                  {statusLabel(order.status)} → {statusLabel(statusModal.target)}. {meta.hint}
                </div>
              </div>
              <div style={{ padding:24 }}>
                <label style={{ display:'block', fontSize:12, fontWeight:700, color:'#6b7fa3', textTransform:'uppercase', letterSpacing:'0.08em', marginBottom:8 }}>
                  Reason
                </label>
                <textarea
                  value={statusModal.reason}
                  onChange={(e) => setStatusModal((current) => ({ ...current, reason: e.target.value }))}
                  placeholder="Enter the operational reason for this correction"
                  rows={4}
                  style={{ width:'100%', resize:'vertical', border:'1.5px solid #dce8f0', borderRadius:14, padding:'12px 14px', fontSize:14, lineHeight:1.5, color:'#142033', outline:'none', boxSizing:'border-box' }}
                />
                <div style={{ marginTop:16, display:'flex', justifyContent:'flex-end', gap:10 }}>
                  <button
                    onClick={() => setStatusModal({ open: false, target: '', kind: 'forward', reason: '' })}
                    style={{ padding:'11px 16px', borderRadius:12, border:'1px solid #dce8f0', background:'#fff', color:'#51657f', fontWeight:700, cursor:'pointer' }}
                  >
                    Cancel
                  </button>
                  <button
                    onClick={submitStatusModal}
                    disabled={updating}
                    style={{ padding:'11px 16px', borderRadius:12, border:'none', background:'#023c62', color:'#fff', fontWeight:800, cursor:'pointer', opacity: updating ? 0.65 : 1 }}
                  >
                    {updating ? 'Saving…' : 'Confirm Change'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
