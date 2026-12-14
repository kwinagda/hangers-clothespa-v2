'use client'
import { useEffect, useState, useCallback } from 'react'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { authAPI, customersAPI, statsAPI, ordersAPI, walletAPI, ironAPI, servicesAPI, metadataAPI } from '@/lib/api'
import toast from 'react-hot-toast'
import { CreditCard, Info, IndianRupee, MapPin, PackageCheck, Sparkles, Wallet } from 'lucide-react'
import { downloadInvoicePdf, viewInvoicePdf } from '@/lib/invoiceDocuments'
import WalletTenderInput from '@/components/WalletTenderInput'
import { businessDateKey, currentBusinessDateKey, formatBusinessDate, formatBusinessDateTime } from '@/lib/businessTime'

const TAG_COLORS: Record<string, { bg: string; color: string }> = {
  VIP:       { bg: '#fef9c3', color: '#854d0e' },
  CORPORATE: { bg: '#dbeafe', color: '#1e40af' },
  REGULAR:   { bg: '#f3f4f6', color: '#374151' },
  NEW:       { bg: '#dcfce7', color: '#166534' },
  INACTIVE:  { bg: '#fee2e2', color: '#991b1b' },
}
const fmt = (n: number) => `₹${(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
const s = { fontFamily: "var(--crm-font-ui)" }

type Tab = 'overview' | 'wallet' | 'addresses' | 'orders' | 'iron'

const normalizeAddress = (addr: any) => ({
  ...addr,
  line1: addr?.line1 || addr?.addressLine1 || '',
  line2: addr?.line2 || addr?.addressLine2 || '',
  address:
    addr?.address ||
    [
      addr?.line1 || addr?.addressLine1,
      addr?.line2 || addr?.addressLine2,
      addr?.landmark,
      addr?.city,
      addr?.pincode,
    ].filter(Boolean).join(', '),
  lat: addr?.lat ?? addr?.latitude ?? null,
  lng: addr?.lng ?? addr?.longitude ?? null,
})
const asArray = (value: any, keys: string[] = []) => {
  if (Array.isArray(value)) return value
  for (const key of keys) {
    if (Array.isArray(value?.[key])) return value[key]
  }
  return []
}
const paymentSourceLabel = (payment: any) => {
  if (payment.order?.orderNumber) return `Order ${payment.order.orderNumber}`
  const invoice = payment.allocations?.[0]?.invoice
  if (invoice?.ironBill?.billNumber) return `Daily Iron ${invoice.ironBill.billNumber}`
  if (invoice?.serviceAppointment?.appointmentNumber) return `Sofa Cleaning ${invoice.serviceAppointment.appointmentNumber}`
  if (invoice?.invoiceNumber) return `Invoice ${invoice.invoiceNumber}`
  return 'Unlinked payment'
}

function CustomerMetric({
  label,
  value,
  note,
}: {
  label: string
  value: string
  note: string
}) {
  return (
    <div style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', padding: '18px 20px' }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: '#6b7fa3', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: 10 }}>{label}</div>
      <div style={{ fontSize: 30, fontWeight: 800, lineHeight: 1, color: '#142033' }}>{value}</div>
      <div style={{ marginTop: 8, fontSize: 12, color: '#8ba0bb', lineHeight: 1.45 }}>{note}</div>
    </div>
  )
}

function ProfileSection({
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
    <section style={{ background: '#fff', borderRadius: 24, border: '1px solid #e4edf5', boxShadow: '0 12px 28px rgba(2,60,98,0.06)', overflow: 'hidden' }}>
      <div style={{ padding: '20px 24px 18px', borderBottom: '1px solid #edf3f8', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h2 style={{ margin: '0 0 4px', fontFamily: 'var(--crm-font-display)', fontWeight: 700, fontSize: 19, color: '#023c62' }}>{title}</h2>
          {subtitle && <p style={{ margin: 0, fontSize: 13, color: '#6b7fa3', lineHeight: 1.45 }}>{subtitle}</p>}
        </div>
        {action}
      </div>
      <div style={{ padding: 24 }}>{children}</div>
    </section>
  )
}

export default function CustomerProfilePage() {
  const { id } = useParams()
  const router  = useRouter()
  const searchParams = useSearchParams()

  const [customer, setCustomer]     = useState<any>(null)
  const [referralSummary, setReferralSummary] = useState<any>(null)
  const [notificationSummary, setNotificationSummary] = useState<any>(null)
  const [paymentSummary, setPaymentSummary] = useState<any>(null)
  const [paymentEvents, setPaymentEvents] = useState<any[]>([])
  const [stats, setStats]           = useState<any>(null)
  const [orders, setOrders]         = useState<any[]>([])
  const [wallet, setWallet]         = useState<any>(null)
  const [walletPage, setWalletPage] = useState(1)
  const [loading, setLoading]       = useState(true)
  const [tab, setTab]               = useState<Tab>('overview')

  // Edit state
  const [editing, setEditing]       = useState(false)
  const [saving, setSaving]         = useState(false)
  const [editForm, setEditForm]     = useState<any>({})

  // Wallet modal
  const [showWalletModal, setShowWalletModal] = useState(false)
  const [walletAction, setWalletAction]       = useState<'credit' | 'deduct'>('credit')
  const [walletAmount, setWalletAmount]       = useState('')
  const [walletReasonCode, setWalletReasonCode] = useState('')
  const [walletNote, setWalletNote]           = useState('')
  const [walletLoading, setWalletLoading]     = useState(false)
  const [walletReversal, setWalletReversal]   = useState<any>(null)
  const [currentStaff, setCurrentStaff]       = useState<any>(null)
  const [walletAdjustmentReasons, setWalletAdjustmentReasons] = useState<Record<string, Array<{ value: string; label: string }>>>({ CREDIT: [], DEBIT: [], REVERSAL: [] })

  // Address modal
  const [showAddressModal, setShowAddressModal] = useState(false)
  const [addresses, setAddresses]               = useState<any[]>([])
  const [addrForm, setAddrForm] = useState({ label: 'Home', address: '', line1: '', landmark: '', city: 'Mumbai', pincode: '', lat: '', lng: '' })
  const [addrLoading, setAddrLoading]           = useState(false)
  const [tagOptions, setTagOptions]             = useState<Array<{ value: string; label: string }>>([])
  const [languageOptions, setLanguageOptions]   = useState<Array<{ value: string; label: string }>>([])
  const [addressLabels, setAddressLabels]       = useState<Array<{ value: string; label: string }>>([])
  const [paymentMethods, setPaymentMethods]     = useState<Array<{ value: string; label: string }>>([])
  const [paymentStatusMeta, setPaymentStatusMeta] = useState<Record<string, { label: string; color: string; bg: string }>>({})

  // Daily Iron
  const [ironLoading, setIronLoading]           = useState(false)
  const [ironLoaded, setIronLoaded]             = useState(false)
  const [ironSubscription, setIronSubscription] = useState<any>(null)
  const [ironLogs, setIronLogs]                 = useState<any[]>([])
  const [ironBills, setIronBills]               = useState<any[]>([])
  const [ironRates, setIronRates]               = useState<any[]>([])
  const [ironBusy, setIronBusy]                 = useState<string | null>(null)
  const [ironForm, setIronForm]                 = useState({ date: currentBusinessDateKey(), serviceId: '', pieces: '', notes: '' })
  const [billForm, setBillForm]                 = useState({ billingPeriodStart: currentBusinessDateKey(), carryForwardNotes: '', notes: '' })
  const [paymentForm, setPaymentForm]           = useState<Record<string, { amount: string; walletAmount: string; paymentMethod: string }>>({})

  const languageLabel = useCallback((value?: string | null) => {
    if (!value) return 'English'
    return languageOptions.find((item) => item.value === value)?.label || value
  }, [languageOptions])

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [c, st, o, w] = await Promise.all([
        customersAPI.get(id as string),
        statsAPI.customer(id as string),
        ordersAPI.list({ customerId: id, limit: 10 }),
        walletAPI.get(id as string, { page: 1, limit: 50 }),
      ])
      const cust = c.data?.customer || c.data
      setReferralSummary(c.data?.referralSummary || null)
      setNotificationSummary(c.data?.notificationSummary || null)
      setPaymentSummary(c.data?.paymentSummary || null)
      setPaymentEvents(asArray(c.data, ['paymentEvents', 'payments', 'items']))
      setCustomer(cust)
      setEditForm({
        phone:          cust?.phone || '',
        name:           cust?.name || '',
        dob:            cust?.dob ? cust.dob.split('T')[0] : '',
        mapLocation:    cust?.mapLocation || '',
        tag:            cust?.tag || 'REGULAR',
        notes:          cust?.notes || '',
        notifWhatsApp:  cust?.notifWhatsApp !== false,
        preferredLanguage: cust?.preferredLanguage || 'ENGLISH',
      })
      setStats(st.data)
      setOrders(asArray(o.data, ['orders', 'items']))
      setWallet(w.data)
      setWalletPage(1)
      setAddresses(asArray(cust?.addresses).map(normalizeAddress))
    } catch { toast.error('Failed to load customer') }
    setLoading(false)
  }, [id])

  const loadWalletPage = useCallback(async (page: number) => {
    try {
      const response: any = await walletAPI.get(id as string, { page, limit: 50 })
      setWallet(response.data)
      setWalletPage(page)
    } catch (e: any) {
      toast.error(e.message || 'Failed to load wallet history')
    }
  }, [id])

  const loadIron = useCallback(async () => {
    setIronLoading(true)
    try {
      const [subscriptionRes, logsRes, billsRes, ratesRes] = await Promise.all([
        ironAPI.getSubscription(id as string),
        ironAPI.getLogs(id as string),
        ironAPI.getBills(id as string),
        servicesAPI.getDailyIronRates(),
      ])

      const nextSubscription = subscriptionRes?.data?.subscription || null
      const nextLogs = asArray(logsRes?.data, ['logs', 'items'])
      const nextBills = asArray(billsRes?.data, ['bills', 'items'])
      const dailyIronCatalog = asArray(ratesRes?.data?.catalog, ['catalog']).flatMap((section: any) => asArray(section?.items))

      setIronSubscription(nextSubscription)
      setIronLogs(nextLogs)
      setIronBills(nextBills)
      setIronRates(dailyIronCatalog)
      setIronForm((prev) => ({
        ...prev,
        serviceId: prev.serviceId || dailyIronCatalog[0]?.id || '',
      }))
      setBillForm((prev) => ({
        ...prev,
        billingPeriodStart: prev.billingPeriodStart || businessDateKey(nextLogs[0]?.date) || currentBusinessDateKey(),
      }))
      setIronLoaded(true)
    } catch {
      toast.error('Failed to load Daily Iron details')
    } finally {
      setIronLoading(false)
    }
  }, [id])

  useEffect(() => { loadAll() }, [loadAll])
  useEffect(() => {
    authAPI.me().then((r: any) => setCurrentStaff(r?.staff || r?.data?.staff || null)).catch(() => setCurrentStaff(null))
  }, [])
  useEffect(() => {
    metadataAPI.getAll().then((r: any) => {
      const metadata = r?.metadata || r?.data?.metadata || {}
      setTagOptions(asArray(metadata.customerTags))
      setLanguageOptions(asArray(metadata.languages))
      setAddressLabels(asArray(metadata.addressLabels))
      setPaymentMethods(asArray(metadata.collectablePaymentMethods).length ? asArray(metadata.collectablePaymentMethods) : asArray(metadata.paymentMethods).filter((method: any) => asArray(metadata.corePaymentMethods).includes(method.value)))
      setPaymentStatusMeta(Object.fromEntries(asArray(metadata.paymentStatuses).map((item: any) => [item.value, { label: item.label || item.value, color: item.color || '#023c62', bg: item.bg || '#f4f7fb' }])))
      setWalletAdjustmentReasons(metadata.walletAdjustmentReasons || { CREDIT: [], DEBIT: [], REVERSAL: [] })
    }).catch(() => {
      setTagOptions([])
      setLanguageOptions([])
      setAddressLabels([])
      setPaymentMethods([])
      setPaymentStatusMeta({})
      setWalletAdjustmentReasons({ CREDIT: [], DEBIT: [], REVERSAL: [] })
      toast.error('Failed to load customer metadata')
    })
  }, [])
  useEffect(() => {
    if (!addressLabels.length) return
    setAddrForm((prev) => ({
      ...prev,
      label: addressLabels.some((item) => item.value === prev.label) ? prev.label : addressLabels[0].value,
    }))
  }, [addressLabels])
  useEffect(() => {
    const nextTab = searchParams.get('tab')
    if (nextTab === 'overview' || nextTab === 'wallet' || nextTab === 'addresses' || nextTab === 'orders' || nextTab === 'iron') {
      setTab(nextTab as Tab)
    }
  }, [searchParams])
  useEffect(() => {
    if (tab === 'iron' && !ironLoaded) loadIron()
  }, [tab, ironLoaded, loadIron])

  const setActiveTab = useCallback((nextTab: Tab) => {
    setTab(nextTab)
    const nextParams = new URLSearchParams(searchParams.toString())
    if (nextTab === 'overview') nextParams.delete('tab')
    else nextParams.set('tab', nextTab)
    const query = nextParams.toString()
    router.replace(query ? `/dashboard/customers/${id}?${query}` : `/dashboard/customers/${id}`)
  }, [id, router, searchParams])

  const saveEdit = async () => {
    setSaving(true)
    try {
      const phoneChanged = editForm.phone !== customer.phone
      await customersAPI.update(id as string, editForm)
      toast.success(phoneChanged ? 'Mobile number updated; customer app sessions were signed out' : 'Customer updated')
      setEditing(false)
      loadAll()
    } catch (e: any) { toast.error(e?.response?.data?.message || e?.message || 'Failed to save') }
    setSaving(false)
  }

  const handleWalletAction = async () => {
    if (!walletAmount || parseFloat(walletAmount) <= 0) { toast.error('Enter a valid amount'); return }
    if (!walletReasonCode) { toast.error('Select a reason'); return }
    if (walletNote.trim().length < 3) { toast.error('Enter a clear note of at least 3 characters'); return }
    setWalletLoading(true)
    try {
      if (walletAction === 'credit') {
        await walletAPI.credit(id as string, { amount: parseFloat(walletAmount), reasonCode: walletReasonCode, note: walletNote.trim() })
        toast.success(`₹${walletAmount} credited to wallet`)
      } else {
        await walletAPI.deduct(id as string, { amount: parseFloat(walletAmount), reasonCode: walletReasonCode, note: walletNote.trim() })
        toast.success(`₹${walletAmount} deducted from wallet`)
      }
      setShowWalletModal(false)
      setWalletAmount('')
      setWalletReasonCode('')
      setWalletNote('')
      loadAll()
    } catch (e: any) { toast.error(e.message || 'Failed') }
    setWalletLoading(false)
  }

  const handleWalletReversal = async () => {
    if (!walletReversal) return
    if (!walletReasonCode) { toast.error('Select a correction reason'); return }
    if (walletNote.trim().length < 3) { toast.error('Enter a clear correction note'); return }
    setWalletLoading(true)
    try {
      await walletAPI.reverse(id as string, walletReversal.id, { reasonCode: walletReasonCode, note: walletNote.trim() })
      toast.success('Wallet adjustment reversed')
      setWalletReversal(null)
      setWalletReasonCode('')
      setWalletNote('')
      await loadAll()
    } catch (e: any) { toast.error(e.message || 'Failed to reverse wallet adjustment') }
    setWalletLoading(false)
  }

  const saveAddress = async () => {
    if (!addrForm.address && !addrForm.line1) { toast.error('Enter an address'); return }
    setAddrLoading(true)
    try {
      await customersAPI.addAddress(id as string, {
        label: addrForm.label,
        address: addrForm.address,
        line1: addrForm.line1,
        landmark: addrForm.landmark,
        city: addrForm.city,
        pincode: addrForm.pincode,
        lat: addrForm.lat ? parseFloat(addrForm.lat) : null,
        lng: addrForm.lng ? parseFloat(addrForm.lng) : null,
      })
      toast.success('Address saved')
      setShowAddressModal(false)
      setAddrForm({
        label: addressLabels[0]?.value || 'Home',
        address: '',
        line1: '',
        landmark: '',
        city: 'Mumbai',
        pincode: '',
        lat: '',
        lng: '',
      })
      loadAll()
    } catch { toast.error('Failed to save address') }
    setAddrLoading(false)
  }

  const refreshIron = async () => {
    await Promise.all([loadAll(), loadIron()])
  }

  const createIronSubscription = async (applicationStatus: 'ACTIVE' | 'PENDING_REVIEW' = 'ACTIVE') => {
    setIronBusy('subscription-create')
    try {
      await ironAPI.createSubscription({ customerId: id, applicationStatus })
      toast.success(applicationStatus === 'ACTIVE' ? 'Daily Iron enrolled' : 'Application created')
      await refreshIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to create subscription')
    }
    setIronBusy(null)
  }

  const confirmIronSubscription = async () => {
    if (!ironSubscription?.id) return
    setIronBusy('subscription-confirm')
    try {
      await ironAPI.confirmSubscription(ironSubscription.id)
      toast.success('Subscription confirmed')
      await refreshIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to confirm subscription')
    }
    setIronBusy(null)
  }

  const updateIronSubscriptionStatus = async (status: string) => {
    if (!ironSubscription?.id) return
    setIronBusy(`subscription-${status}`)
    try {
      await ironAPI.updateSubscriptionStatus(ironSubscription.id, status)
      toast.success(`Subscription set to ${status}`)
      await refreshIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to update subscription')
    }
    setIronBusy(null)
  }

  const createIronLog = async () => {
    if (!ironForm.serviceId || !ironForm.pieces) {
      toast.error('Select garment type and pieces')
      return
    }
    setIronBusy('log-create')
    try {
      await ironAPI.createLog({
        customerId: id,
        serviceId: ironForm.serviceId,
        date: ironForm.date,
        pieces: Number(ironForm.pieces),
        notes: ironForm.notes || undefined,
      })
      toast.success('Log saved')
      setIronForm((prev) => ({ ...prev, pieces: '', notes: '' }))
      await loadIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to save log')
    }
    setIronBusy(null)
  }

  const deleteIronLog = async (logId: string) => {
    const reason = window.prompt('Reason for voiding this unbilled Daily Iron log')?.trim()
    if (!reason || reason.length < 3) {
      toast.error('A void reason is required')
      return
    }
    setIronBusy(`log-delete-${logId}`)
    try {
      await ironAPI.deleteLog(logId, reason)
      toast.success('Log voided and retained in audit history')
      await loadIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to delete log')
    }
    setIronBusy(null)
  }

  const generateIronBill = async () => {
    if (!billForm.billingPeriodStart) {
      toast.error('Choose a billing period start date')
      return
    }
    setIronBusy('bill-generate')
    try {
      await ironAPI.generateBill({
        customerId: id,
        billingPeriodStart: billForm.billingPeriodStart,
        carryForwardNotes: billForm.carryForwardNotes || undefined,
        notes: billForm.notes || undefined,
      })
      toast.success('Bill generated')
      setBillForm((prev) => ({ ...prev, carryForwardNotes: '', notes: '' }))
      await loadIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to generate bill')
    }
    setIronBusy(null)
  }

  const sendIronBill = async (billId: string) => {
    setIronBusy(`bill-send-${billId}`)
    try {
      await ironAPI.sendBill(billId)
      toast.success('Bill sent on WhatsApp')
      await loadIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to send bill')
    }
    setIronBusy(null)
  }

  const recordIronPayment = async (billId: string) => {
    const form = paymentForm[billId]
    const amount = Number(form?.amount || 0)
    const walletAmount = Number(form?.walletAmount || 0)
    const bill = ironBills.find((item) => item.id === billId)
    const balance = Number(bill?.invoice?.balanceDue ?? (Number(bill?.totalAmount || 0) - Number(bill?.paidAmount || 0)))
    if (!(amount + walletAmount > 0) || amount + walletAmount > balance || walletAmount > Number(customer?.walletBalance || 0)) {
      toast.error('Enter external and wallet amounts within the available balances')
      return
    }
    if (amount > 0 && !form?.paymentMethod) { toast.error('Select a payment method'); return }
    setIronBusy(`bill-pay-${billId}`)
    try {
      await ironAPI.recordPayment(billId, { amount, walletAmount, ...(amount > 0 ? { paymentMethod: form.paymentMethod } : {}) })
      toast.success('Payment recorded')
      setPaymentForm((prev) => ({ ...prev, [billId]: { amount: '', walletAmount: '', paymentMethod: prev[billId]?.paymentMethod || paymentMethods[0]?.value || '' } }))
      await loadIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to record payment')
    }
    setIronBusy(null)
  }

  const writeOffIronBillBalance = async (bill: any, balance: number) => {
    if (!(balance > 0)) {
      toast.error('No balance to write off')
      return
    }
    const reason = window.prompt(`Reason to write off ${fmt(balance)} for ${bill.billNumber}`)?.trim()
    if (!reason || reason.length < 3) {
      toast.error('A write-off reason is required')
      return
    }
    setIronBusy(`bill-writeoff-${bill.id}`)
    try {
      await ironAPI.recordPayment(bill.id, { writeOffAmount: balance, writeOffReason: reason })
      toast.success('Balance written off')
      await loadIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to write off balance')
    }
    setIronBusy(null)
  }

  const voidIronBillPayment = async (billId: string, paymentId: string) => {
    const reason = window.prompt('Reason for voiding this mistaken payment entry')?.trim()
    if (!reason || reason.length < 3) {
      toast.error('A correction reason is required')
      return
    }
    setIronBusy(`bill-payment-void-${paymentId}`)
    try {
      await ironAPI.reversePayment(billId, paymentId, { reason })
      toast.success('Payment entry voided')
      await loadIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to void payment entry')
    }
    setIronBusy(null)
  }

  const voidIronBill = async (bill: any) => {
    const reason = window.prompt(`Reason for voiding ${bill.billNumber}`)?.trim()
    if (!reason || reason.length < 3) {
      toast.error('A void reason is required')
      return
    }
    setIronBusy(`bill-void-${bill.id}`)
    try {
      await ironAPI.voidBill(bill.id, { reason })
      toast.success('Bill voided; clothes are unbilled again')
      await loadIron()
    } catch (e: any) {
      toast.error(e.message || 'Failed to void bill')
    }
    setIronBusy(null)
  }

  if (loading) return <div style={{ padding: 40, color: '#6b7fa3', ...s }}>Loading...</div>
  if (!customer) return <div style={{ padding: 40, color: '#e53e3e', ...s }}>Customer not found</div>

  const selectedBillMonthKey = (() => {
    const selected = billForm.billingPeriodStart ? new Date(billForm.billingPeriodStart) : new Date()
    if (Number.isNaN(selected.getTime())) return ''
    return `${selected.getFullYear()}-${String(selected.getMonth() + 1).padStart(2, '0')}`
  })()
  const monthKey = (value: any) => {
    return businessDateKey(value)?.slice(0, 7) || ''
  }
  const lockedIronBillStatuses = new Set(['SENT', 'PARTIAL', 'PAID'])
  const periodBills = ironBills.filter((bill: any) => monthKey(bill.billingPeriodStart) === selectedBillMonthKey)
  const hasDraftBillForPeriod = periodBills.some((bill: any) => !lockedIronBillStatuses.has(String(bill.status || '').toUpperCase()))
  const hasLockedBillForPeriod = periodBills.some((bill: any) => lockedIronBillStatuses.has(String(bill.status || '').toUpperCase()))
  const selectedPeriodOpenLogs = ironLogs.filter((log: any) => (
    monthKey(log.date) === selectedBillMonthKey
    && String(log.status || '').toUpperCase() !== 'VOID'
    && !log.billId
  ))
  const billActionLabel = hasDraftBillForPeriod
    ? 'Regenerate Draft Bill'
    : hasLockedBillForPeriod
      ? 'Generate Supplemental Bill'
      : 'Generate Monthly Bill'
  const staffPermissions = currentStaff?.effectivePermissions || currentStaff?.permissions || []
  const canAdjustWallet = currentStaff?.role === 'SUPER_ADMIN' || staffPermissions.includes('*') || staffPermissions.includes('finance.wallet_adjust')
  const openWalletAdjustment = () => {
    setWalletReversal(null)
    setWalletAction('credit')
    setWalletAmount('')
    setWalletReasonCode('')
    setWalletNote('')
    setShowWalletModal(true)
  }
  const openWalletReversal = (transaction: any) => {
    setShowWalletModal(false)
    setWalletReversal(transaction)
    setWalletReasonCode('')
    setWalletNote('')
  }

  const tabBtn = (t: Tab, l: string, count?: number) => (
    <button onClick={() => setActiveTab(t)} style={{ padding: '10px 18px', borderRadius: 999, fontSize: 13, fontWeight: 700, border: 'none', cursor: 'pointer', background: tab === t ? '#fff' : 'transparent', color: tab === t ? '#023c62' : '#6b7fa3', boxShadow: tab === t ? '0 8px 18px rgba(2,60,98,0.08)' : 'none' }}>
      {l}{count !== undefined ? ` (${count})` : ''}
    </button>
  )

  const ironStatusTone = (status?: string) => {
    const map: Record<string, { bg: string; color: string; label: string }> = {
      PENDING_REVIEW: { bg: '#fef3c7', color: '#92400e', label: 'Pending Review' },
      ACTIVE: { bg: '#dcfce7', color: '#166534', label: 'Active' },
      PAUSED: { bg: '#dbeafe', color: '#1d4ed8', label: 'Paused' },
      CANCELLED: { bg: '#fee2e2', color: '#991b1b', label: 'Cancelled' },
    }
    return map[status || ''] || { bg: '#f3f4f6', color: '#374151', label: status || 'Not Enrolled' }
  }

  return (
    <div className="customer-detail-page" style={{ padding: '30px 36px 60px', maxWidth: 1180, margin: '0 auto', ...s }}>
      <div style={{marginBottom:22}}>
        <button onClick={() => router.back()} style={{display:'inline-flex',alignItems:'center',gap:6,fontSize:13,color:'#6b7fa3',fontWeight:600,background:'none',border:'none',cursor:'pointer',padding:0,marginBottom:18}}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
          Back to Customers
        </button>
        <div className="customer-detail-header" style={{display:'flex',alignItems:'center',gap:16,marginBottom:22}}>
          <div style={{width:56,height:56,borderRadius:14,background:'#e8f0f7',color:'#023c62',display:'flex',alignItems:'center',justifyContent:'center',fontFamily:'var(--crm-font-display)',fontWeight:700,fontSize:20,flexShrink:0}}>
            {(customer.name||'?').split(' ').map((n:string)=>n[0]).join('').slice(0,2).toUpperCase()}
          </div>
          <div>
            <div style={{fontFamily:'var(--crm-font-display)',fontWeight:800,fontSize:22,color:'#023c62'}}>{customer.name || 'Unknown Customer'}</div>
            <div style={{fontSize:13,color:'#6b7fa3',marginTop:3,fontFamily:'var(--crm-font-mono)'}}>
              +91 {customer.phone}{customer.createdAt ? ` · Customer since ${formatBusinessDate(customer.createdAt)}` : ''}
            </div>
          </div>
          <div style={{marginLeft:'auto',display:'flex',gap:8,alignItems:'center',flexWrap:'wrap' as const}}>
            {!editing ? (
              <button onClick={() => setEditing(true)} style={{padding:'9px 16px',border:'1.5px solid #dce8f0',borderRadius:10,fontSize:13,background:'#fff',color:'#023c62',cursor:'pointer',fontWeight:700}}>
                Edit Profile
              </button>
            ) : (
              <>
                <button onClick={() => setEditing(false)} style={{padding:'9px 14px',border:'1.5px solid #dce8f0',borderRadius:10,fontSize:13,background:'#fff',color:'#6b7fa3',cursor:'pointer',fontWeight:700}}>Cancel</button>
                <button onClick={saveEdit} disabled={saving} style={{padding:'9px 16px',background:'#023c62',color:'#fff',border:'none',borderRadius:10,fontSize:13,fontWeight:700,cursor:'pointer',opacity:saving?0.5:1}}>
                  {saving ? 'Saving...' : 'Save'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="customer-detail-metrics" style={{ display: 'grid', gridTemplateColumns: 'repeat(5,minmax(0,1fr))', gap: 18, marginBottom: 22 }}>
        <CustomerMetric label="Total Orders" value={String(stats?.totalOrders || 0)} note="Lifetime order count for this customer." />
        <CustomerMetric label="Total Spend" value={fmt(stats?.totalSpend || 0)} note="Sum of recorded collections across orders." />
        <CustomerMetric label="Outstanding" value={fmt(stats?.outstanding || 0)} note={(stats?.outstanding || 0) > 0 ? 'Customer still has unpaid balance pending.' : 'No open outstanding balance right now.'} />
        <CustomerMetric label="Loyalty" value={String(customer.loyaltyPoints || 0)} note="Available loyalty points on the customer record." />
      </div>

      <div className="customer-detail-tabs" style={{ display: 'flex', gap: 6, marginBottom: 20, background: '#eef4f8', borderRadius: 18, padding: 6, width: 'fit-content', border: '1px solid #dde9f2' }}>
        {tabBtn('overview', 'Overview')}
        {tabBtn('iron', 'Daily Iron', ironSubscription ? ironLogs.length : undefined)}
        {tabBtn('wallet', 'Wallet', wallet?.transactions?.length)}
        {tabBtn('addresses', 'Addresses', addresses.length)}
        {tabBtn('orders', 'Orders', stats?.totalOrders)}
      </div>

      {/* ── OVERVIEW TAB ─────────────────────────────────────────── */}
      {tab === 'overview' && (
        <div className="customer-detail-overview" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          {/* Details card */}
          <ProfileSection title="Customer Details" subtitle="Core profile, preferences, and communication settings from the live customer record.">
            {editing ? (
              <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 14 }}>
                {[
                  { label: 'Name', key: 'name', type: 'text' },
                  { label: 'Mobile Number', key: 'phone', type: 'tel', placeholder: '10-digit Indian mobile number' },
                  { label: 'Date of Birth', key: 'dob', type: 'date' },
                  { label: 'Google Maps Location', key: 'mapLocation', type: 'text', placeholder: 'Paste Google Maps link or coordinates' },
                ].map((f: any) => (
                  <div key={f.key}>
                    <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>{f.label}</label>
                    <div style={{ display: 'flex', alignItems: 'center', border: '1px solid #e2e8f0', borderRadius: 8, overflow: 'hidden' }}>
                      {f.key === 'phone' && <span style={{ padding: '8px 0 8px 12px', fontSize: 13, color: '#6b7fa3', background: '#f8fafc' }}>+91</span>}
                      <input type={f.type} inputMode={f.key === 'phone' ? 'numeric' : undefined} maxLength={f.key === 'phone' ? 10 : undefined}
                        value={editForm[f.key] || ''}
                        onChange={e => setEditForm({ ...editForm, [f.key]: f.key === 'phone' ? e.target.value.replace(/\D/g, '').slice(0, 10) : e.target.value })}
                        placeholder={f.placeholder}
                        style={{ width: '100%', border: 0, outline: 'none', padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
                    </div>
                    {f.key === 'phone' && <div style={{ marginTop: 4, fontSize: 11, color: '#8a9ab2' }}>Changing this number signs the customer out of active app sessions.</div>}
                  </div>
                ))}
                <div>
                  <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Tag</label>
                  <select value={editForm.tag} onChange={e => setEditForm({ ...editForm, tag: e.target.value })}
                    style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
                    {tagOptions.map((tag) => <option key={tag.value} value={tag.value}>{tag.label}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>WhatsApp Language</label>
                  <select value={editForm.preferredLanguage} onChange={e => setEditForm({ ...editForm, preferredLanguage: e.target.value })}
                    style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
                    {languageOptions.map((language) => <option key={language.value} value={language.value}>{language.label}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Notes</label>
                  <textarea value={editForm.notes} onChange={e => setEditForm({ ...editForm, notes: e.target.value })}
                    style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, height: 70, resize: 'none' as const, boxSizing: 'border-box' as const }} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span style={{ fontSize: 13 }}>WhatsApp Notifications</span>
                  <button onClick={() => setEditForm({ ...editForm, notifWhatsApp: !editForm.notifWhatsApp })}
                    style={{ padding: '4px 12px', borderRadius: 20, fontSize: 12, fontWeight: 600, border: 'none', cursor: 'pointer', background: editForm.notifWhatsApp ? '#dcfce7' : '#fee2e2', color: editForm.notifWhatsApp ? '#166534' : '#991b1b' }}>
                    {editForm.notifWhatsApp ? 'ON' : 'OFF'}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {[
                  ['Phone', `+91 ${customer.phone}`],
                  ['Date of Birth', customer.dob ? formatBusinessDate(customer.dob) : '—'],
                  ['Member Since', formatBusinessDate(customer.createdAt)],
                  ['Tag', customer.tag || 'REGULAR'],
                  ['WhatsApp Language', languageLabel(customer.preferredLanguage)],
                  ['Daily Iron Status', customer.ironSubStatus || 'Not enrolled'],
                  ['WhatsApp Notif', customer.notifWhatsApp !== false ? 'Enabled' : 'Disabled'],
                  ['Push Notif', customer.notifPush !== false ? 'Enabled' : 'Disabled'],
                ].map(([k, v]) => (
                  <div key={k} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #f1f5f9', fontSize: 13 }}>
                    <span style={{ color: '#9dafc8' }}>{k}</span>
                    <span style={{ fontWeight: 500 }}>{v}</span>
                  </div>
                ))}
                {customer.mapLocation && (
                  <div style={{ marginTop: 10 }}>
                    <a href={customer.mapLocation} target="_blank" rel="noreferrer"
                      style={{ fontSize: 12, color: '#023c62', display: 'flex', alignItems: 'center', gap: 4 }}>
                      <MapPin size={12} /> View on Google Maps →
                    </a>
                  </div>
                )}
                {customer.notes && (
                  <div style={{ marginTop: 12, background: '#fefce8', borderRadius: 8, padding: '10px 12px', fontSize: 13, color: '#713f12' }}>
                    {customer.notes}
                  </div>
                )}
              </>
            )}
          </ProfileSection>

          {/* Quick actions */}
          <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 12 }}>
            <ProfileSection title="Notification Preferences" subtitle="Visibility into the customer app notification state using existing customer profile data.">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>WhatsApp</div>
                  <div style={{ fontWeight: 700, color: notificationSummary?.notifWhatsApp !== false ? '#166534' : '#991b1b' }}>
                    {notificationSummary?.notifWhatsApp !== false ? 'Enabled' : 'Disabled'}
                  </div>
                  <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 2 }}>CRM can edit this preference.</div>
                </div>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Push</div>
                  <div style={{ fontWeight: 700, color: notificationSummary?.notifPush !== false ? '#166534' : '#991b1b' }}>
                    {notificationSummary?.notifPush !== false ? 'Enabled' : 'Disabled'}
                  </div>
                  <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 2 }}>Customer app controlled.</div>
                </div>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Push Token</div>
                  <div style={{ fontWeight: 700, color: '#023c62', fontFamily: 'monospace', fontSize: 12 }}>
                    {notificationSummary?.pushTokenPreview || 'Not registered'}
                  </div>
                  <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 2 }}>{notificationSummary?.hasPushToken ? 'Device is available for push delivery.' : 'No device token saved yet.'}</div>
                </div>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Preferred Language</div>
                  <div style={{ fontWeight: 700, color: '#023c62' }}>{languageLabel(notificationSummary?.preferredLanguage || customer.preferredLanguage)}</div>
                  <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 2 }}>Used for customer-facing messaging.</div>
                </div>
              </div>
            </ProfileSection>
            <ProfileSection title="Referral Program" subtitle="Referral code, referral source, and earned referral credits from the existing customer referral system.">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 14 }}>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Referral Code</div>
                  <div style={{ fontFamily: 'monospace', fontWeight: 700, color: '#023c62' }}>{referralSummary?.referralCode || customer.referralCode || 'Not generated'}</div>
                </div>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Referral Earned</div>
                  <div style={{ fontWeight: 700, color: '#023c62' }}>{fmt(referralSummary?.totalEarned || 0)}</div>
                </div>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Friends Referred</div>
                  <div style={{ fontWeight: 700, color: '#023c62' }}>{referralSummary?.referredCount || 0}</div>
                </div>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Pending</div>
                  <div style={{ fontWeight: 700, color: '#b45309' }}>{referralSummary?.pendingCount || 0}</div>
                </div>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Joined Via</div>
                  <div style={{ fontWeight: 700, color: '#023c62' }}>{referralSummary?.referredBy?.name || 'Direct signup'}</div>
                  <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 2 }}>{referralSummary?.referredBy?.phone ? `+91 ${referralSummary.referredBy.phone}` : 'No referral source recorded'}</div>
                </div>
              </div>
              <div style={{ fontSize: 12, color: '#6b7fa3', background: '#fbfdff', borderRadius: 10, border: '1px solid #edf3f8', padding: '12px 14px', marginBottom: 12 }}>
                Program rule: {referralSummary?.program?.rewardPercent || 20}% wallet reward per side after the referred customer’s first delivered and fully paid order, capped at {fmt(referralSummary?.program?.rewardCap || 0)} with a minimum order of {fmt(referralSummary?.program?.minOrderAmount || 0)}.
              </div>
              {referralSummary?.recentReferrals?.length ? (
                <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 8 }}>
                  {referralSummary.recentReferrals.map((referral: any) => (
                    <div key={referral.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', borderRadius: 10, background: '#fbfdff', border: '1px solid #edf3f8' }}>
                      <div>
                        <div style={{ fontWeight: 700, color: '#023c62', fontSize: 13 }}>{referral.referred?.name || 'Unnamed customer'}</div>
                        <div style={{ fontSize: 12, color: '#6b7fa3' }}>
                          {referral.referred?.phone ? `+91 ${referral.referred.phone}` : 'Phone unavailable'} · Joined {referral.referred?.createdAt ? formatBusinessDate(referral.referred.createdAt) : 'recently'}
                        </div>
                      </div>
                      <div style={{ fontWeight: 700, color: referral.status === 'PENDING' ? '#b45309' : '#166534' }}>
                        {referral.status === 'PENDING' ? 'Pending' : `+${fmt(referral.creditAwarded || 0)}`}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 13, color: '#6b7fa3', background: '#fbfdff', borderRadius: 10, border: '1px solid #edf3f8', padding: '12px 14px' }}>
                  No successful referrals recorded for this customer yet.
                </div>
              )}
            </ProfileSection>
            <ProfileSection title="Payment Activity" subtitle="Recent payment events recorded against this customer through existing order and Razorpay payment rows.">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 14 }}>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Recorded</div>
                  <div style={{ fontWeight: 700, color: '#023c62' }}>{fmt(paymentSummary?.totalRecorded || 0)}</div>
                </div>
                <div style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                  <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>Events</div>
                  <div style={{ fontWeight: 700, color: '#023c62' }}>{paymentSummary?.totalEvents || 0}</div>
                  <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 2 }}>{paymentSummary?.onlineEvents || 0} online payments</div>
                </div>
              </div>
              {!paymentEvents.length ? (
                <div style={{ fontSize: 13, color: '#6b7fa3', background: '#fbfdff', borderRadius: 10, border: '1px solid #edf3f8', padding: '12px 14px' }}>
                  No payment events recorded for this customer yet.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 8 }}>
                  {paymentEvents.slice(0, 6).map((payment: any) => (
                    <div key={payment.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', padding: '10px 12px', borderRadius: 10, background: '#fbfdff', border: '1px solid #edf3f8' }}>
                      <div>
                        <div style={{ fontWeight: 700, color: '#023c62', fontSize: 13 }}>
                          {fmt(payment.amount || 0)} via {payment.method || 'Unknown'}
                        </div>
                        <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 2 }}>
                          {paymentSourceLabel(payment)}{payment.reference ? ` · Ref ${payment.reference}` : ''}{payment.collectedByStaff?.name ? ` · Collected by ${payment.collectedByStaff.name}` : ''}
                        </div>
                        {payment.notes && <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 2 }}>{payment.notes}</div>}
                        {payment.allocations?.[0]?.invoice?.id && <div style={{display:'flex',gap:7,flexWrap:'wrap',marginTop:7}}>
                          <button type="button" onClick={() => viewInvoicePdf(payment.allocations[0].invoice.id).catch((error) => toast.error(error.message))} style={{border:'1px solid #c9ddea',borderRadius:7,background:'#fff',color:'#023c62',padding:'5px 8px',fontSize:11,fontWeight:700,cursor:'pointer'}}>View / Print Invoice</button>
                          <button type="button" onClick={() => downloadInvoicePdf(payment.allocations[0].invoice.id, payment.allocations[0].invoice.invoiceNumber).catch((error) => toast.error(error.message))} style={{border:'1px solid #c9ddea',borderRadius:7,background:'#fff',color:'#023c62',padding:'5px 8px',fontSize:11,fontWeight:700,cursor:'pointer'}}>Download PDF</button>
                        </div>}
                      </div>
                      <div style={{ textAlign: 'right' as const }}>
                        <div style={{ fontSize: 12, color: '#6b7fa3' }}>Payment date {payment.createdAt ? formatBusinessDate(payment.createdAt) : '—'}</div>
                        <div style={{ fontSize: 11, color: '#9dafc8', marginTop: 2 }}>CRM entry {payment.recordedAt ? formatBusinessDateTime(payment.recordedAt) : 'time not recorded'}</div>
                        <div style={{ marginTop: 4, fontSize: 11, fontWeight: 700, color: payment.status === 'FAILED' ? '#991b1b' : '#166534' }}>
                          {payment.status || 'RECORDED'}
                        </div>
                      </div>
                    </div>
                  ))}
                  {paymentEvents.length > 6 && (
                    <div style={{ fontSize: 12, color: '#6b7fa3' }}>
                      Showing latest 6 of {paymentEvents.length} payment events on this profile.
                    </div>
                  )}
                </div>
              )}
            </ProfileSection>
            <ProfileSection title="Quick Actions" subtitle="Common customer operations routed directly from this profile.">
              <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 8 }}>
                <Link href={`/dashboard/orders/new?customerId=${id}`}
                  style={{ padding: '10px 16px', background: '#023c62', color: '#fff', borderRadius: 10, fontSize: 13, fontWeight: 700, textDecoration: 'none', textAlign: 'center' as const }}>
                  + New Order
                </Link>
                <Link href={`/dashboard/orders/new?mode=quotation&customerId=${id}`}
                  style={{ padding: '10px 16px', background: '#fff', color: '#023c62', borderRadius: 10, fontSize: 13, fontWeight: 700, textDecoration: 'none', textAlign: 'center' as const, border: '1px solid #dce8f0' }}>
                  + New Quotation
                </Link>
                {canAdjustWallet && <button onClick={openWalletAdjustment}
                  style={{ padding: '10px 16px', background: '#eef7fb', color: '#023c62', border: '1px solid #bcd7e7', borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>
                  Adjust Wallet
                </button>}
                <button onClick={() => setActiveTab('addresses')}
                  style={{ padding: '10px 16px', background: '#f8fafc', color: '#374151', border: '1px solid #e2e8f0', borderRadius: 10, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                  <span style={{display:'inline-flex',alignItems:'center',gap:6}}><MapPin size={14} />Manage Addresses</span>
                </button>
                <button onClick={() => setActiveTab('iron')}
                  style={{ padding: '10px 16px', background: '#eefbf3', color: '#166534', border: '1px solid #bbf7d0', borderRadius: 10, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                  <span style={{display:'inline-flex',alignItems:'center',gap:6}}><Sparkles size={14} />Open Daily Iron</span>
                </button>
              </div>
            </ProfileSection>
            {stats?.lastOrderDate && (
              <div style={{ background: '#eff6ff', borderRadius: 12, padding: 16, fontSize: 13, color: '#1d4ed8' }}>
                Last order: <strong>{formatBusinessDate(stats.lastOrderDate)}</strong>
                {stats.lastOrderStatus && <> — <strong>{stats.lastOrderStatus}</strong></>}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── WALLET TAB ───────────────────────────────────────────── */}
      {tab === 'wallet' && (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: canAdjustWallet ? '2fr 1fr' : '1fr', gap: 12, marginBottom: 20 }}>
            <div style={{ background: '#023c62', borderRadius: 12, padding: 20, color: '#fff' }}>
              <div style={{ fontSize: 11, opacity: 0.7, marginBottom: 4, textTransform: 'uppercase' as const, letterSpacing: '0.06em' }}>Wallet Balance</div>
              <div style={{ fontFamily: "var(--crm-font-ui)", fontWeight: 800, fontSize: 28 }}>{fmt(wallet?.balance || 0)}</div>
            </div>
            {canAdjustWallet && <button onClick={openWalletAdjustment}
              style={{ background: '#eef7fb', borderRadius: 12, padding: 20, border: '1px solid #bcd7e7', cursor: 'pointer', textAlign: 'left' as const }}>
              <div style={{ fontSize: 11, color: '#52718d', marginBottom: 4, textTransform: 'uppercase' as const, letterSpacing: '0.06em' }}>Controlled correction</div>
              <div style={{ fontFamily: "var(--crm-font-ui)", fontWeight: 700, fontSize: 20, color: '#023c62' }}>Adjust Wallet</div>
            </button>}
          </div>
          <div style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', overflow: 'hidden' }}>
            {!wallet?.transactions?.length ? (
              <div style={{ padding: 40, textAlign: 'center', color: '#9dafc8' }}>No wallet transactions yet</div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead><tr style={{ background: '#f8fafc' }}>
                  {['Date', 'Movement', 'Amount', 'Balance', 'Evidence', 'Actor', 'Action'].map(h => (
                    <th key={h} style={{ padding: '10px 16px', textAlign: 'left', fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.06em', borderBottom: '1px solid #e8f0f7' }}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {wallet.transactions.map((t: any) => (
                    <tr key={t.id} style={{ borderBottom: '1px solid #f8fafc' }}>
                      <td style={{ padding: '10px 16px', color: '#6b7fa3' }}>{formatBusinessDateTime(t.createdAt)}</td>
                      <td style={{ padding: '10px 16px' }}>
                        <span style={{ padding: '3px 10px', borderRadius: 20, fontSize: 11, fontWeight: 600, background: t.type === 'CREDIT' ? '#dcfce7' : '#fee2e2', color: t.type === 'CREDIT' ? '#166534' : '#991b1b' }}>
                          {t.reversalOfId ? 'REVERSAL' : t.type}
                        </span>
                        {t.reversals?.length > 0 && <div style={{ marginTop: 5, fontSize: 10, fontWeight: 800, color: '#9a3412' }}>REVERSED</div>}
                      </td>
                      <td style={{ padding: '10px 16px', fontWeight: 700, color: t.type === 'CREDIT' ? '#166534' : '#991b1b' }}>
                        {t.type === 'CREDIT' ? '+' : '-'}{fmt(t.amount)}
                      </td>
                      <td style={{ padding: '10px 16px', color: '#374151', whiteSpace: 'nowrap' }}>{fmt(t.balanceBefore)} → {fmt(t.balanceAfter)}</td>
                      <td style={{ padding: '10px 16px', color: '#374151', maxWidth: 280 }}>
                        <div style={{ fontWeight: 700 }}>{t.reason}</div>
                        <div style={{ marginTop: 3, fontSize: 10, color: '#8ba0bb', fontFamily: 'monospace' }}>{t.reasonCode}{t.order?.orderNumber ? ` · ${t.order.orderNumber}` : ''}</div>
                      </td>
                      <td style={{ padding: '10px 16px', color: '#52718d', fontSize: 12 }}>
                        {t.createdBy?.name || (t.origin === 'SYSTEM' ? 'System' : t.origin?.replaceAll('_', ' ') || 'System')}
                      </td>
                      <td style={{ padding: '10px 16px' }}>
                        {canAdjustWallet && t.origin === 'CRM_MANUAL_ADJUSTMENT' && !t.reversalOfId && !t.reversals?.length ? (
                          <button onClick={() => openWalletReversal(t)} style={{ border: '1px solid #fed7aa', background: '#fff7ed', color: '#9a3412', borderRadius: 8, padding: '6px 9px', fontSize: 11, fontWeight: 800, cursor: 'pointer' }}>Reverse</button>
                        ) : <span style={{ color: '#b3c1d1' }}>—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
            {(wallet?.total || 0) > 50 && (
              <div style={{ padding: '12px 16px', borderTop: '1px solid #edf3f8', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ fontSize: 12, color: '#6b7fa3' }}>Page {walletPage} of {Math.ceil(wallet.total / 50)} · {wallet.total} entries</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button onClick={() => loadWalletPage(walletPage - 1)} disabled={walletPage <= 1} style={{ border: '1px solid #dce8f0', background: '#fff', borderRadius: 8, padding: '6px 10px', color: '#023c62', cursor: walletPage <= 1 ? 'not-allowed' : 'pointer', opacity: walletPage <= 1 ? 0.45 : 1 }}>Previous</button>
                  <button onClick={() => loadWalletPage(walletPage + 1)} disabled={walletPage >= Math.ceil(wallet.total / 50)} style={{ border: '1px solid #dce8f0', background: '#fff', borderRadius: 8, padding: '6px 10px', color: '#023c62', cursor: walletPage >= Math.ceil(wallet.total / 50) ? 'not-allowed' : 'pointer', opacity: walletPage >= Math.ceil(wallet.total / 50) ? 0.45 : 1 }}>Next</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── ADDRESSES TAB ────────────────────────────────────────── */}
      {tab === 'addresses' && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 16 }}>
            <button onClick={() => setShowAddressModal(true)}
              style={{ padding: '10px 20px', background: '#023c62', color: '#fff', borderRadius: 10, fontSize: 13, fontWeight: 700, border: 'none', cursor: 'pointer' }}>
              + Add Address
            </button>
          </div>
          {!addresses.length ? (
            <div style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', padding: 40, textAlign: 'center', color: '#9dafc8' }}>No addresses saved yet</div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2,1fr)', gap: 12 }}>
              {addresses.map((addr: any) => (
                <div key={addr.id} style={{ background: '#fff', borderRadius: 12, border: `1px solid ${addr.isDefault ? '#023c62' : '#e8f0f7'}`, padding: 16 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <span style={{ fontWeight: 700, fontSize: 13, color: '#023c62' }}>{addressLabels.find((option) => option.value === addr.label)?.label || addr.label}</span>
                    {addr.isDefault && <span style={{ fontSize: 10, background: '#dbeafe', color: '#1e40af', padding: '2px 8px', borderRadius: 10, fontWeight: 600 }}>Default</span>}
                  </div>
                  {addr.line1 && <div style={{ fontSize: 13, color: '#374151', marginBottom: 2 }}>{addr.line1}</div>}
                  {addr.landmark && <div style={{ fontSize: 12, color: '#6b7fa3' }}>Near: {addr.landmark}</div>}
                  <div style={{ fontSize: 12, color: '#6b7fa3' }}>{[addr.city, addr.pincode].filter(Boolean).join(' - ')}</div>
                  {addr.address && !addr.line1 && <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 4 }}>{addr.address}</div>}
                  {addr.lat && addr.lng && (
                    <a href={`https://www.google.com/maps?q=${addr.lat},${addr.lng}`} target="_blank" rel="noreferrer"
                      style={{ fontSize: 11, color: '#023c62', display: 'inline-block', marginTop: 6 }}>
                      View on Maps →
                    </a>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── DAILY IRON TAB ──────────────────────────────────────── */}
      {tab === 'iron' && (
        ironLoading && !ironLoaded ? (
          <div style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', padding: 40, textAlign: 'center', color: '#9dafc8' }}>Loading Daily Iron…</div>
        ) : (
          <div className="customer-iron-layout" style={{ display: 'grid', gridTemplateColumns: '1.05fr 0.95fr', gap: 16 }}>
            <div className="customer-iron-column" style={{ display: 'flex', flexDirection: 'column' as const, gap: 16 }}>
              <div className="customer-iron-card" style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', padding: 20 }}>
                <div className="customer-iron-subscription-head" style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', marginBottom: 16 }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13, color: '#6b7fa3', textTransform: 'uppercase' as const, letterSpacing: '0.06em', marginBottom: 6 }}>Subscription</div>
                    <div style={{ fontFamily: "var(--crm-font-ui)", fontSize: 22, fontWeight: 800, color: '#023c62' }}>Daily Iron</div>
                    <div style={{ fontSize: 13, color: '#6b7fa3', marginTop: 4 }}>Monthly billing with garment-level daily logs.</div>
                  </div>
                  <span style={{ padding: '6px 12px', borderRadius: 999, fontSize: 12, fontWeight: 700, background: ironStatusTone(ironSubscription?.applicationStatus).bg, color: ironStatusTone(ironSubscription?.applicationStatus).color }}>
                    {ironStatusTone(ironSubscription?.applicationStatus).label}
                  </span>
                </div>

                {ironSubscription ? (
                  <>
                    <div className="customer-iron-metrics" style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 10, marginBottom: 16 }}>
                      {[
                        { label: 'Applied', value: ironSubscription.appliedAt ? formatBusinessDate(ironSubscription.appliedAt, { year: '2-digit' }) : '—' },
                        { label: 'Confirmed', value: ironSubscription.confirmedAt ? formatBusinessDate(ironSubscription.confirmedAt, { year: '2-digit' }) : '—' },
                        { label: 'Logs', value: ironLogs.length },
                        { label: 'Bills', value: ironBills.length },
                      ].map((item) => (
                        <div key={item.label} style={{ background: '#f8fafc', borderRadius: 10, padding: '12px 14px', border: '1px solid #eef4f8' }}>
                          <div style={{ fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.05em', marginBottom: 4 }}>{item.label}</div>
                          <div style={{ fontWeight: 700, color: '#023c62' }}>{item.value}</div>
                        </div>
                      ))}
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap' as const, gap: 8 }}>
                      {ironSubscription.applicationStatus === 'PENDING_REVIEW' && (
                        <>
                          <button onClick={confirmIronSubscription} disabled={ironBusy === 'subscription-confirm'} style={{ padding: '10px 16px', background: '#166534', color: '#fff', border: 'none', borderRadius: 10, fontWeight: 700, cursor: 'pointer' }}>
                            {ironBusy === 'subscription-confirm' ? 'Confirming…' : 'Confirm Application'}
                          </button>
                          <button onClick={() => updateIronSubscriptionStatus('CANCELLED')} disabled={ironBusy === 'subscription-CANCELLED'} style={{ padding: '10px 16px', background: '#fff1f2', color: '#991b1b', border: '1px solid #fecdd3', borderRadius: 10, fontWeight: 600, cursor: 'pointer' }}>
                            Decline
                          </button>
                        </>
                      )}
                      {ironSubscription.applicationStatus === 'ACTIVE' && (
                        <>
                          <button onClick={() => updateIronSubscriptionStatus('PAUSED')} disabled={ironBusy === 'subscription-PAUSED'} style={{ padding: '10px 16px', background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', borderRadius: 10, fontWeight: 600, cursor: 'pointer' }}>
                            Pause
                          </button>
                          <button onClick={() => updateIronSubscriptionStatus('CANCELLED')} disabled={ironBusy === 'subscription-CANCELLED'} style={{ padding: '10px 16px', background: '#fff1f2', color: '#991b1b', border: '1px solid #fecdd3', borderRadius: 10, fontWeight: 600, cursor: 'pointer' }}>
                            Cancel
                          </button>
                        </>
                      )}
                      {(ironSubscription.applicationStatus === 'PAUSED' || ironSubscription.applicationStatus === 'CANCELLED') && (
                        <button onClick={() => updateIronSubscriptionStatus('ACTIVE')} disabled={ironBusy === 'subscription-ACTIVE'} style={{ padding: '10px 16px', background: '#023c62', color: '#fff', border: 'none', borderRadius: 10, fontWeight: 700, cursor: 'pointer' }}>
                          {ironBusy === 'subscription-ACTIVE' ? 'Updating…' : 'Reactivate'}
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="customer-iron-empty" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, background: '#f8fafc', borderRadius: 10, padding: 16, border: '1px solid #eef4f8' }}>
                    <div>
                      <div style={{ fontWeight: 700, color: '#023c62', marginBottom: 4 }}>Customer is not enrolled yet</div>
                      <div style={{ fontSize: 13, color: '#6b7fa3' }}>Create the subscription directly from CRM or wait for an app application.</div>
                    </div>
                    <button onClick={() => createIronSubscription('ACTIVE')} disabled={ironBusy === 'subscription-create'} style={{ padding: '10px 16px', background: '#023c62', color: '#fff', border: 'none', borderRadius: 10, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' as const }}>
                      {ironBusy === 'subscription-create' ? 'Creating…' : 'Enroll Now'}
                    </button>
                  </div>
                )}
              </div>

              <div className="customer-iron-card customer-iron-history" style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', overflow: 'hidden' }}>
                <div className="customer-iron-section-head" style={{ padding: '18px 20px', borderBottom: '1px solid #e8f0f7', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <div style={{ fontWeight: 700, color: '#023c62' }}>Log History</div>
                    <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 3 }}>Grouped here newest first for quick review.</div>
                  </div>
                  <button onClick={loadIron} style={{ padding: '8px 12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, color: '#6b7fa3', cursor: 'pointer' }}>Refresh</button>
                </div>
                {!ironLogs.length ? (
                  <div style={{ padding: 32, textAlign: 'center', color: '#9dafc8' }}>No Daily Iron logs yet</div>
                ) : (
                  <table className="customer-iron-log-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                    <thead><tr style={{ background: '#f8fafc' }}>
                      {['Date', 'Garment', 'Pieces', 'Rate', 'Amount', 'Bill', ''].map((h) => (
                        <th key={h} style={{ padding: '10px 16px', textAlign: 'left', fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.06em', borderBottom: '1px solid #e8f0f7' }}>{h}</th>
                      ))}
                    </tr></thead>
                    <tbody>
                      {ironLogs.map((log: any) => {
                        const isVoid = String(log.status || '').toUpperCase() === 'VOID'
                        return (
                        <tr key={log.id} style={{ borderBottom: '1px solid #f8fafc', opacity: isVoid ? 0.68 : 1 }}>
                          <td data-label="Date" style={{ padding: '10px 16px', color: '#6b7fa3' }}>{formatBusinessDate(log.date)}</td>
                          <td data-label="Garment" style={{ padding: '10px 16px', fontWeight: 600, color: '#023c62' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' as const }}>
                              <span style={{ textDecoration: isVoid ? 'line-through' : 'none' }}>{log.serviceName}</span>
                              {isVoid && (
                                <span style={{ padding: '3px 8px', borderRadius: 999, background: '#fee2e2', color: '#991b1b', fontSize: 10, fontWeight: 800, letterSpacing: '0.04em' }}>
                                  VOID
                                </span>
                              )}
                            </div>
                            {isVoid && log.voidReason && (
                              <div style={{ marginTop: 3, color: '#991b1b', fontSize: 11, fontWeight: 500 }}>Reason: {log.voidReason}</div>
                            )}
                          </td>
                          <td data-label="Pieces" style={{ padding: '10px 16px', textDecoration: isVoid ? 'line-through' : 'none' }}>{log.pieces}</td>
                          <td data-label="Rate" style={{ padding: '10px 16px', textDecoration: isVoid ? 'line-through' : 'none' }}>{fmt(log.ratePerPiece)}</td>
                          <td data-label="Amount" style={{ padding: '10px 16px', fontWeight: 700, textDecoration: isVoid ? 'line-through' : 'none' }}>{fmt(log.amount)}</td>
                          <td data-label="Bill" style={{ padding: '10px 16px', color: '#6b7fa3', fontSize: 12 }}>{log.bill?.billNumber || 'Open'}</td>
                          <td data-label="Action" style={{ padding: '10px 16px', textAlign: 'right' }}>
                            {!log.billId && !isVoid ? (
                              <button onClick={() => deleteIronLog(log.id)} disabled={ironBusy === `log-delete-${log.id}`} style={{ background: 'transparent', border: 'none', color: '#991b1b', cursor: 'pointer', fontSize: 12 }}>
                                Void
                              </button>
                            ) : isVoid ? (
                              <span style={{ color: '#9dafc8', fontSize: 12 }}>Voided</span>
                            ) : (
                              <span style={{ color: '#9dafc8', fontSize: 12 }}>Billed</span>
                            )}
                          </td>
                        </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            <div className="customer-iron-column" style={{ display: 'flex', flexDirection: 'column' as const, gap: 16 }}>
              <div className="customer-iron-card" style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', padding: 20 }}>
                <div style={{ fontWeight: 700, fontSize: 13, color: '#6b7fa3', marginBottom: 16, textTransform: 'uppercase' as const, letterSpacing: '0.06em' }}>Quick Log Entry</div>
                <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 12 }}>
                  <div>
                    <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Date</label>
                    <input type="date" value={ironForm.date} onChange={e => setIronForm({ ...ironForm, date: e.target.value })} style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Garment Type</label>
                    <select value={ironForm.serviceId} onChange={e => setIronForm({ ...ironForm, serviceId: e.target.value })} style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
                      <option value="">Select garment</option>
                      {ironRates.map((rate: any) => <option key={rate.id} value={rate.id}>{rate.name} {rate.price ? `(${fmt(rate.price)})` : '(TBD)'}</option>)}
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Pieces</label>
                    <input type="number" value={ironForm.pieces} onChange={e => setIronForm({ ...ironForm, pieces: e.target.value })} placeholder="0" style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Notes</label>
                    <textarea value={ironForm.notes} onChange={e => setIronForm({ ...ironForm, notes: e.target.value })} style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, height: 72, resize: 'none' as const, boxSizing: 'border-box' as const }} />
                  </div>
                  <button onClick={createIronLog} disabled={!ironSubscription || ironSubscription.applicationStatus !== 'ACTIVE' || ironBusy === 'log-create'} style={{ padding: '12px 16px', background: !ironSubscription || ironSubscription.applicationStatus !== 'ACTIVE' ? '#cbd5e1' : '#023c62', color: '#fff', border: 'none', borderRadius: 10, fontWeight: 700, cursor: !ironSubscription || ironSubscription.applicationStatus !== 'ACTIVE' ? 'not-allowed' : 'pointer' }}>
                    {ironBusy === 'log-create' ? 'Saving…' : 'Save Log Entry'}
                  </button>
                </div>
              </div>

              <div className="customer-iron-card" style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', padding: 20 }}>
                <div style={{ fontWeight: 700, fontSize: 13, color: '#6b7fa3', marginBottom: 16, textTransform: 'uppercase' as const, letterSpacing: '0.06em' }}>Generate Bill</div>
                <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 12 }}>
                  <div>
                    <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Billing Period Start</label>
                    <input type="date" value={billForm.billingPeriodStart} onChange={e => setBillForm({ ...billForm, billingPeriodStart: e.target.value })} style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
                  </div>
                  <div style={{ background: hasLockedBillForPeriod && selectedPeriodOpenLogs.length ? '#eff6ff' : '#f8fafc', border: `1px solid ${hasLockedBillForPeriod && selectedPeriodOpenLogs.length ? '#bfdbfe' : '#e2e8f0'}`, borderRadius: 10, padding: '10px 12px', color: hasLockedBillForPeriod && selectedPeriodOpenLogs.length ? '#1d4ed8' : '#6b7fa3', fontSize: 12, lineHeight: 1.45 }}>
                    {hasDraftBillForPeriod
                      ? 'A draft bill exists for this month. Generating will refresh that draft with currently open logs.'
                      : hasLockedBillForPeriod
                        ? selectedPeriodOpenLogs.length
                          ? `${selectedPeriodOpenLogs.length} late unbilled log${selectedPeriodOpenLogs.length === 1 ? '' : 's'} found for this month. A supplemental bill will be created without editing the sent/paid bill.`
                          : 'This month already has a sent/paid bill. Add new unbilled logs before creating a supplemental bill.'
                        : 'This will create the monthly Daily Iron bill for all open logs in the selected month.'}
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Carry Forward Notes</label>
                    <input value={billForm.carryForwardNotes} onChange={e => setBillForm({ ...billForm, carryForwardNotes: e.target.value })} placeholder="Optional note for late-month entries" style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 4 }}>Internal Notes</label>
                    <textarea value={billForm.notes} onChange={e => setBillForm({ ...billForm, notes: e.target.value })} style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, height: 72, resize: 'none' as const, boxSizing: 'border-box' as const }} />
                  </div>
                  <button onClick={generateIronBill} disabled={!ironSubscription || ironBusy === 'bill-generate'} style={{ padding: '12px 16px', background: !ironSubscription ? '#cbd5e1' : '#166534', color: '#fff', border: 'none', borderRadius: 10, fontWeight: 700, cursor: !ironSubscription ? 'not-allowed' : 'pointer' }}>
                    {ironBusy === 'bill-generate' ? 'Generating…' : billActionLabel}
                  </button>
                </div>
              </div>

              <div className="customer-iron-card customer-iron-bills" style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', overflow: 'hidden' }}>
                <div style={{ padding: '18px 20px', borderBottom: '1px solid #e8f0f7' }}>
                  <div style={{ fontWeight: 700, color: '#023c62' }}>Bills</div>
                  <div style={{ fontSize: 12, color: '#6b7fa3', marginTop: 3 }}>Send on WhatsApp or mark payments here.</div>
                </div>
                {!ironBills.length ? (
                  <div style={{ padding: 24, textAlign: 'center', color: '#9dafc8' }}>No bills generated yet</div>
                ) : (
                  <div style={{ padding: 14, display: 'flex', flexDirection: 'column' as const, gap: 12 }}>
                    {ironBills.map((bill: any) => {
                      const billTotal = Number(bill.totalAmount || 0)
                      const billPaid = Number(bill.paidAmount || 0)
                      const invoiceBalance = bill.invoice ? Number(bill.invoice.balanceDue || 0) : null
                      const billBalance = Math.max(0, invoiceBalance ?? (billTotal - billPaid))
                      const billStatus = String(bill.status || '').toUpperCase()
                      const isBillVoid = billStatus === 'VOID'
                      const isBillPaid = billStatus === 'PAID' || billBalance <= 0.005
                      const paymentEntries = (bill.invoice?.allocations || [])
                        .filter((allocation: any) => allocation.payment)
                        .map((allocation: any) => ({
                          ...allocation.payment,
                          allocationStatus: allocation.status,
                          allocatedAmount: Number(allocation.amount || 0),
                        }))
                      return (
                      <div key={bill.id} style={{ border: '1px solid #e3edf6', borderRadius: 10, padding: 14 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, marginBottom: 8 }}>
                          <div>
                            <div style={{ fontWeight: 700, color: '#023c62', marginBottom: 2 }}>{bill.billNumber}</div>
                            <div style={{ fontSize: 12, color: '#6b7fa3' }}>{formatBusinessDate(bill.billingPeriodStart, { year: undefined })} to {formatBusinessDate(bill.billingPeriodEnd)}</div>
                          </div>
                          <span style={{ minHeight: 24, padding: '0 10px', borderRadius: 999, fontSize: 11, fontWeight: 800, lineHeight: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: isBillVoid ? '#fee2e2' : isBillPaid ? '#dcfce7' : billStatus === 'SENT' ? '#dbeafe' : billStatus === 'PARTIAL' ? '#ede9fe' : '#fef3c7', color: isBillVoid ? '#991b1b' : isBillPaid ? '#166534' : billStatus === 'SENT' ? '#1d4ed8' : billStatus === 'PARTIAL' ? '#6d28d9' : '#92400e' }}>
                            {isBillVoid ? 'VOID' : isBillPaid ? 'PAID' : billStatus}
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 8, marginBottom: 10 }}>
                          <div style={{ background: '#f8fafc', borderRadius: 8, padding: '10px 12px' }}>
                            <div style={{ fontSize: 10, color: '#9dafc8', textTransform: 'uppercase' as const }}>Pieces</div>
                            <div style={{ fontWeight: 700, color: '#023c62' }}>{bill.totalPieces}</div>
                          </div>
                          <div style={{ background: '#f8fafc', borderRadius: 8, padding: '10px 12px' }}>
                            <div style={{ fontSize: 10, color: '#9dafc8', textTransform: 'uppercase' as const }}>Amount</div>
                            <div style={{ fontWeight: 700, color: '#023c62' }}>{fmt(bill.totalAmount)}</div>
                          </div>
                          <div style={{ background: '#f8fafc', borderRadius: 8, padding: '10px 12px' }}>
                            <div style={{ fontSize: 10, color: '#9dafc8', textTransform: 'uppercase' as const }}>Paid</div>
                            <div style={{ fontWeight: 700, color: '#023c62' }}>{fmt(bill.paidAmount || 0)}</div>
                          </div>
                          <div style={{ background: isBillPaid ? '#f0fdf4' : '#fff7ed', borderRadius: 8, padding: '10px 12px' }}>
                            <div style={{ fontSize: 10, color: isBillPaid ? '#16a34a' : '#c2410c', textTransform: 'uppercase' as const }}>Balance</div>
                            <div style={{ fontWeight: 700, color: isBillPaid ? '#166534' : '#9a3412' }}>{fmt(billBalance)}</div>
                          </div>
                        </div>
                        {!isBillVoid && <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' as const }}>
                          <button onClick={() => sendIronBill(bill.id)} disabled={ironBusy === `bill-send-${bill.id}` || isBillPaid} style={{ padding: '8px 12px', background: isBillPaid ? '#cbd5e1' : '#023c62', color: '#fff', border: 'none', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: isBillPaid ? 'not-allowed' : 'pointer' }}>
                            {ironBusy === `bill-send-${bill.id}` ? 'Sending…' : 'Send Bill'}
                          </button>
                          {bill.invoice?.id && <button onClick={() => viewInvoicePdf(bill.invoice.id).catch((error) => toast.error(error.message))} style={{ padding: '8px 12px', background: '#fff', color: '#023c62', border: '1px solid #bcd7e7', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>View / Print Invoice</button>}
                          {bill.invoice?.id && <button onClick={() => downloadInvoicePdf(bill.invoice.id, bill.invoice.invoiceNumber).catch((error) => toast.error(error.message))} style={{ padding: '8px 12px', background: '#fff', color: '#023c62', border: '1px solid #bcd7e7', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>Download PDF</button>}
                          {!isBillPaid && (
                            <button onClick={() => voidIronBill(bill)} disabled={Boolean(ironBusy)} style={{ padding: '8px 12px', background: '#fff7ed', color: '#9a3412', border: '1px solid #fed7aa', borderRadius: 8, fontSize: 12, fontWeight: 800, cursor: ironBusy ? 'not-allowed' : 'pointer' }}>
                              {ironBusy === `bill-void-${bill.id}` ? 'Voiding...' : 'Void Bill'}
                            </button>
                          )}
                        </div>}
                        {isBillVoid ? (
                          <div style={{ border: '1px solid #fecaca', background: '#fff7f7', color: '#991b1b', borderRadius: 10, padding: '10px 12px', fontSize: 12, fontWeight: 700 }}>
                            Bill voided. Linked clothes are available for fresh billing.
                          </div>
                        ) : isBillPaid ? (
                          <div style={{ border: '1px solid #bbf7d0', background: '#f0fdf4', color: '#166534', borderRadius: 10, padding: '10px 12px', fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                            <span>Bill settled. No further payment can be recorded.</span>
                            {bill.paidAt && <span style={{ fontWeight: 600, color: '#15803d' }}>{formatBusinessDate(bill.paidAt)}</span>}
                          </div>
                        ) : (
                          <div style={{ display: 'grid', gap: 8 }}>
                            <div style={{ display:'grid', gridTemplateColumns:'minmax(0,1fr) 130px auto', gap:8 }}>
                            <input type="number" min="0" step="0.01" max={Math.max(0, billBalance - Number(paymentForm[bill.id]?.walletAmount || 0))} value={paymentForm[bill.id]?.amount || ''} onChange={e => setPaymentForm({ ...paymentForm, [bill.id]: { amount: e.target.value, walletAmount: paymentForm[bill.id]?.walletAmount || '', paymentMethod: paymentForm[bill.id]?.paymentMethod || paymentMethods[0]?.value || '' } })} placeholder={`Balance ${fmt(billBalance)}`}
                              style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
                            <select disabled={Number(paymentForm[bill.id]?.amount || 0) <= 0} value={paymentForm[bill.id]?.paymentMethod || paymentMethods[0]?.value || ''} onChange={e => setPaymentForm({ ...paymentForm, [bill.id]: { amount: paymentForm[bill.id]?.amount || '', walletAmount: paymentForm[bill.id]?.walletAmount || '', paymentMethod: e.target.value } })}
                              style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
                              {paymentMethods.map((method) => <option key={method.value} value={method.value}>{method.label}</option>)}
                            </select>
                            <button onClick={() => recordIronPayment(bill.id)} disabled={ironBusy === `bill-pay-${bill.id}`} style={{ padding: '8px 12px', background: '#166534', color: '#fff', border: 'none', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
                              {ironBusy === `bill-pay-${bill.id}` ? 'Saving…' : 'Record Pay'}
                            </button>
                            </div>
                            <WalletTenderInput availableBalance={Number(customer?.walletBalance || 0)} outstandingBalance={billBalance} externalAmount={Number(paymentForm[bill.id]?.amount || 0)} onExternalAmountChange={(amount) => setPaymentForm((current) => ({ ...current, [bill.id]: { ...current[bill.id], amount } }))} value={paymentForm[bill.id]?.walletAmount || ''} onChange={(walletAmount) => setPaymentForm({ ...paymentForm, [bill.id]: { amount: paymentForm[bill.id]?.amount || '', walletAmount, paymentMethod: paymentForm[bill.id]?.paymentMethod || paymentMethods[0]?.value || '' } })} disabled={Boolean(ironBusy)} />
                          </div>
                        )}
                        {!isBillPaid && billBalance > 0.005 && (
                          <button onClick={() => writeOffIronBillBalance(bill, billBalance)} disabled={ironBusy === `bill-writeoff-${bill.id}`} style={{ marginTop: 8, width: '100%', padding: '8px 12px', background: '#fff7ed', color: '#9a3412', border: '1px solid #fed7aa', borderRadius: 8, fontSize: 12, fontWeight: 800, cursor: 'pointer' }}>
                            {ironBusy === `bill-writeoff-${bill.id}` ? 'Writing off...' : `Write Off Balance ${fmt(billBalance)}`}
                          </button>
                        )}
                        {paymentEntries.length > 0 && (
                          <div style={{ marginTop: 10, borderTop: '1px solid #e8f0f7', paddingTop: 10, display: 'grid', gap: 8 }}>
                            <div style={{ fontSize: 11, fontWeight: 800, color: '#6b7fa3', letterSpacing: '0.06em', textTransform: 'uppercase' as const }}>Payment History</div>
                            {paymentEntries.map((payment: any) => {
                              const isVoided = ['VOIDED', 'REVERSED'].includes(String(payment.status || '').toUpperCase()) || String(payment.allocationStatus || '').toUpperCase() === 'REVERSED'
                              return (
                                <div key={payment.id} style={{ border: '1px solid #e8f0f7', background: isVoided ? '#f8fafc' : '#fff', borderRadius: 8, padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                                  <div style={{ minWidth: 0 }}>
                                    <div style={{ fontSize: 12, fontWeight: 800, color: isVoided ? '#64748b' : '#142033' }}>{fmt(Number(payment.amount || payment.allocatedAmount || 0))} · {payment.method}</div>
                                    <div style={{ fontSize: 11, color: '#6b7fa3', marginTop: 2 }}>{payment.status} · {formatBusinessDate(payment.createdAt)}</div>
                                    {payment.reversalReason && <div style={{ fontSize: 11, color: '#9a3412', marginTop: 2 }}>Correction: {payment.reversalReason}</div>}
                                  </div>
                                  {!isVoided && (
                                    <button onClick={() => voidIronBillPayment(bill.id, payment.id)} disabled={ironBusy === `bill-payment-void-${payment.id}`} style={{ flexShrink: 0, padding: '6px 9px', border: '1px solid #fed7aa', background: '#fff7ed', color: '#9a3412', borderRadius: 8, fontSize: 11, fontWeight: 800, cursor: 'pointer' }}>
                                      {ironBusy === `bill-payment-void-${payment.id}` ? 'Voiding...' : 'Void Entry'}
                                    </button>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )})}
                  </div>
                )}
              </div>
            </div>
          </div>
        )
      )}

      {/* ── ORDERS TAB ───────────────────────────────────────────── */}
      {tab === 'orders' && (
        <div style={{ background: '#fff', borderRadius: 14, border: '1px solid #e3edf6', overflow: 'hidden' }}>
          {!orders.length ? (
            <div style={{ padding: 40, textAlign: 'center', color: '#9dafc8' }}>No orders yet</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead><tr style={{ background: '#f8fafc' }}>
                {['Order #', 'Date', 'Status', 'Amount', 'Payment'].map(h => (
                  <th key={h} style={{ padding: '10px 16px', textAlign: 'left', fontSize: 11, color: '#9dafc8', textTransform: 'uppercase' as const, letterSpacing: '0.06em', borderBottom: '1px solid #e8f0f7' }}>{h}</th>
                ))}
              </tr></thead>
              <tbody>
                {orders.map((o: any) => (
                  <tr key={o.id} style={{ borderBottom: '1px solid #f8fafc' }}>
                    <td style={{ padding: '10px 16px' }}>
                      <Link href={`/dashboard/orders/${o.id}`} style={{ color: '#023c62', fontFamily: 'monospace', fontSize: 12, fontWeight: 700 }}>{o.orderNumber}</Link>
                    </td>
                    <td style={{ padding: '10px 16px', color: '#6b7fa3' }}>{formatBusinessDate(o.createdAt, { year: '2-digit' })}</td>
                    <td style={{ padding: '10px 16px' }}><span style={{ padding: '3px 8px', background: '#f1f5f9', borderRadius: 4, fontSize: 11 }}>{o.status}</span></td>
                    <td style={{ padding: '10px 16px', fontWeight: 600 }}>{fmt(o.totalAmount || 0)}</td>
                    <td style={{ padding: '10px 16px' }}>
                      {(() => {
                        const paymentStyle = paymentStatusMeta[o.paymentStatus || 'UNPAID'] || { label: o.paymentStatus || 'UNPAID', color: '#023c62', bg: '#f4f7fb' }
                        return (
                          <span style={{
                            padding: '3px 8px',
                            borderRadius: 4,
                            fontSize: 11,
                            background: paymentStyle.bg,
                            color: paymentStyle.color
                          }}>
                            {paymentStyle.label}
                          </span>
                        )
                      })()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div style={{ padding: 12, borderTop: '1px solid #e8f0f7', textAlign: 'right' }}>
            <Link href={`/dashboard/orders?customerId=${id}`} style={{ fontSize: 13, color: '#023c62' }}>View all orders →</Link>
          </div>
        </div>
      )}

      {/* ── WALLET MODAL ─────────────────────────────────────────── */}
      {showWalletModal && (
        <div className="crm-dialog-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50 }}>
          <div className="crm-responsive-dialog crm-dialog-sm" style={{ background: '#fff', borderRadius: 16, width: '100%', maxWidth: 380, boxShadow: '0 20px 60px rgba(0,0,0,0.15)' }}>
            <div className="crm-dialog-header">
            <h2 style={{ fontFamily: "var(--crm-font-ui)", fontWeight: 700, fontSize: 18, margin: 0 }}>
              Adjust Wallet
            </h2>
            <p style={{ fontSize: 13, color: '#6b7fa3', margin: '4px 0 0' }}>Creates an immutable ledger entry. Current balance: <strong>{fmt(wallet?.balance || 0)}</strong></p>
            </div>
            <div className="crm-dialog-body">
            <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 14 }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <button type="button" onClick={() => { setWalletAction('credit'); setWalletReasonCode('') }} style={{ padding: '9px 12px', borderRadius: 8, border: walletAction === 'credit' ? '1px solid #166534' : '1px solid #e2e8f0', background: walletAction === 'credit' ? '#f0fdf4' : '#fff', color: walletAction === 'credit' ? '#166534' : '#6b7fa3', fontWeight: 800, cursor: 'pointer' }}>Credit</button>
                <button type="button" onClick={() => { setWalletAction('deduct'); setWalletReasonCode('') }} style={{ padding: '9px 12px', borderRadius: 8, border: walletAction === 'deduct' ? '1px solid #991b1b' : '1px solid #e2e8f0', background: walletAction === 'deduct' ? '#fef2f2' : '#fff', color: walletAction === 'deduct' ? '#991b1b' : '#6b7fa3', fontWeight: 800, cursor: 'pointer' }}>Debit</button>
              </div>
              <div>
                <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 6 }}>Amount (₹) *</label>
                <input type="number" value={walletAmount} onChange={e => setWalletAmount(e.target.value)} placeholder="0"
                  style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 16, fontWeight: 700, boxSizing: 'border-box' as const }} />
              </div>
              <div>
                <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 6 }}>Reason *</label>
                <select value={walletReasonCode} onChange={e => setWalletReasonCode(e.target.value)}
                  style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
                  <option value="">Select reason</option>
                  {(walletAdjustmentReasons[walletAction === 'credit' ? 'CREDIT' : 'DEBIT'] || []).map((reason) => <option key={reason.value} value={reason.value}>{reason.label}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 6 }}>Audit note *</label>
                <textarea value={walletNote} onChange={e => setWalletNote(e.target.value)} maxLength={500} placeholder="Explain why this balance correction is required"
                  style={{ width: '100%', minHeight: 76, resize: 'vertical', border: '1px solid #e2e8f0', borderRadius: 8, padding: '9px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
              </div>
            </div>
            </div>
            <div className="crm-dialog-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button onClick={() => setShowWalletModal(false)} style={{ padding: '8px 16px', fontSize: 13, color: '#6b7fa3', background: 'none', border: 'none', cursor: 'pointer' }}>Cancel</button>
              <button onClick={handleWalletAction} disabled={walletLoading}
                style={{ padding: '10px 20px', background: walletAction === 'credit' ? '#166534' : '#991b1b', color: '#fff', borderRadius: 8, fontSize: 13, fontWeight: 700, border: 'none', cursor: 'pointer', opacity: walletLoading ? 0.5 : 1 }}>
                {walletLoading ? 'Processing...' : walletAction === 'credit' ? `Credit ₹${walletAmount || '0'}` : `Deduct ₹${walletAmount || '0'}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {walletReversal && (
        <div className="crm-dialog-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50 }}>
          <div className="crm-responsive-dialog crm-dialog-sm" style={{ background: '#fff', borderRadius: 16, width: '100%', maxWidth: 420, boxShadow: '0 20px 60px rgba(0,0,0,0.15)' }}>
            <div className="crm-dialog-header">
              <h2 style={{ fontFamily: "var(--crm-font-ui)", fontWeight: 700, fontSize: 18, margin: 0 }}>Reverse Wallet Adjustment</h2>
              <p style={{ fontSize: 13, color: '#6b7fa3', margin: '4px 0 0' }}>The original entry stays unchanged. An opposite entry for <strong>{fmt(walletReversal.amount)}</strong> will be posted.</p>
            </div>
            <div className="crm-dialog-body" style={{ display: 'grid', gap: 14 }}>
              <div style={{ border: '1px solid #e5edf4', background: '#f8fafc', borderRadius: 10, padding: 12, fontSize: 12, color: '#52718d' }}>{walletReversal.reason}</div>
              <div>
                <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 6 }}>Correction reason *</label>
                <select value={walletReasonCode} onChange={e => setWalletReasonCode(e.target.value)} style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
                  <option value="">Select reason</option>
                  {(walletAdjustmentReasons.REVERSAL || []).map((reason) => <option key={reason.value} value={reason.value}>{reason.label}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 6 }}>Correction note *</label>
                <textarea value={walletNote} onChange={e => setWalletNote(e.target.value)} maxLength={500} placeholder="Explain the error and correction"
                  style={{ width: '100%', minHeight: 76, resize: 'vertical', border: '1px solid #e2e8f0', borderRadius: 8, padding: '9px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
              </div>
            </div>
            <div className="crm-dialog-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button onClick={() => setWalletReversal(null)} style={{ padding: '8px 16px', fontSize: 13, color: '#6b7fa3', background: 'none', border: 'none', cursor: 'pointer' }}>Cancel</button>
              <button onClick={handleWalletReversal} disabled={walletLoading} style={{ padding: '10px 20px', background: '#9a3412', color: '#fff', borderRadius: 8, fontSize: 13, fontWeight: 800, border: 'none', cursor: 'pointer', opacity: walletLoading ? 0.5 : 1 }}>{walletLoading ? 'Reversing...' : 'Post Reversal'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ── ADDRESS MODAL ────────────────────────────────────────── */}
      {showAddressModal && (
        <div className="crm-dialog-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50 }}>
          <div className="crm-responsive-dialog crm-dialog-md" style={{ background: '#fff', borderRadius: 16, width: '100%', maxWidth: 440, boxShadow: '0 20px 60px rgba(0,0,0,0.15)', maxHeight: '90vh' }}>
            <div className="crm-dialog-header"><h2 style={{ fontFamily: "var(--crm-font-ui)", fontWeight: 700, fontSize: 18, margin: 0 }}>Add Address</h2></div>
            <div className="crm-dialog-body">
            <div style={{ display: 'flex', flexDirection: 'column' as const, gap: 14 }}>
              <div>
                <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 6 }}>Label</label>
                <select value={addrForm.label} onChange={e => setAddrForm({ ...addrForm, label: e.target.value })}
                  style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' as const }}>
                  {addressLabels.map((label) => <option key={label.value} value={label.value}>{label.label}</option>)}
                </select>
              </div>
              {[
                { label: 'Building / Flat / Line 1', key: 'line1', type: 'text', placeholder: 'e.g. Flat 4B, Sunrise Apartments' },
                { label: 'Landmark', key: 'landmark', type: 'text', placeholder: 'e.g. Near Mulund Station' },
                { label: 'City', key: 'city', type: 'text' },
                { label: 'PIN Code', key: 'pincode', type: 'text' },
                { label: 'Latitude (optional)', key: 'lat', type: 'number', placeholder: 'e.g. 19.1648' },
                { label: 'Longitude (optional)', key: 'lng', type: 'number', placeholder: 'e.g. 72.9441' },
              ].map((f: any) => (
                <div key={f.key}>
                  <label style={{ fontSize: 12, color: '#6b7fa3', display: 'block', marginBottom: 6 }}>{f.label}</label>
                  <input type={f.type} value={(addrForm as any)[f.key]} onChange={e => setAddrForm({ ...addrForm, [f.key]: e.target.value })}
                    placeholder={f.placeholder}
                    style={{ width: '100%', border: '1px solid #e2e8f0', borderRadius: 8, padding: '8px 12px', fontSize: 13, boxSizing: 'border-box' as const }} />
                </div>
              ))}
              <div style={{ background: '#eff6ff', borderRadius: 8, padding: '10px 12px', fontSize: 12, color: '#1d4ed8' }}>
                <span style={{display:'inline-flex',alignItems:'center',gap:6}}><Info size={12} />Tip: Open Google Maps, drop a pin, click Share → copy coordinates (lat, lng) for precise location.</span>
              </div>
            </div>
            </div>
            <div className="crm-dialog-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button onClick={() => setShowAddressModal(false)} style={{ padding: '8px 16px', fontSize: 13, color: '#6b7fa3', background: 'none', border: 'none', cursor: 'pointer' }}>Cancel</button>
              <button onClick={saveAddress} disabled={addrLoading}
                style={{ padding: '10px 20px', background: '#023c62', color: '#fff', borderRadius: 8, fontSize: 13, fontWeight: 700, border: 'none', cursor: 'pointer', opacity: addrLoading ? 0.5 : 1 }}>
                {addrLoading ? 'Saving...' : 'Save Address'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
