// ─────────────────────────────────────────────────────────────────────────────
// ORDERS CONTROLLER — Phase 3 CRM Backend
// Endpoints: list, get, create, update status, archive
// ─────────────────────────────────────────────────────────────────────────────

const prisma                                       = require('../config/database');
const { log, writeAuditEvent, getRequestMeta }     = require('../services/activity.service');
const { success, badRequest, error, notFound, forbidden }     = require('../utils/response');
const { generateOrderNumber }                      = require('../utils/order-number');
const { hasPermission }                            = require('../middleware/rbac');
const { orderStatusUpdateSchema, createOrderSchema, editOrderSchema, orderPaymentSchema, orderRefundSchema, orderPaymentReversalSchema, addItemsSchema, manualOrderNotificationSchema } = require('../validation/orders.schemas');
const { normalizeOrderItem, roundMoney, roundCashAmount } = require('../utils/line-pricing');
const { emitOrderUpdate }                          = require('../services/sse.service');
const { buildOrderSearchOr }                       = require('../utils/order-search');
const { normalizePaymentMethod }                   = require('../utils/payment-method');
const { withDerivedPaymentState }                  = require('../utils/order-payment-state');
const { normalizeOrderSource }                     = require('../utils/order-source');
const { normalizeCustomerPhone, normalizeCustomerName } = require('../utils/customer-normalization');
const { getCapturedPaymentStatusValues, getCorePaymentMethods, getErrorCatalog, getOrderSources, getOrderStatuses, getOrderWorkflow, getWebsitePickupRequestStatuses } = require('../services/masterData.service');
const { CommercialRuleError, commitPricingBenefits, resolveOrderPricing } = require('../services/pricing.service');
const { PaymentRuleError, recordOrderRefund, recordOrderSettlement, reverseOrderPaymentCorrection }  = require('../services/payment.service');
const { OUTBOX_EVENT, enqueueOutboxEvent }          = require('../services/outbox.service');
const { sendOrderStatusMessage, sendOrderUpdatedMessage, sendPaymentReceivedMessage, sendPaymentReminderMessage } = require('../services/whatomate.service');
const { BillingRuleError, ensureOrderInvoice, refreshOrderInvoice } = require('../services/billing.service');
const { getCustomerReceivablesSummary }             = require('../services/receivables.service');
const { createPublicShareToken }                    = require('../services/publicShare.service');
const { nextDocumentNumber } = require('../services/document-number.service');
const { GarmentUnitError, syncOrderGarmentUnits } = require('../services/garment-unit.service');
const { getDefaultPaymentAccount, getPaymentAccountQrMediaUrl } = require('../services/payment-account-settings.service');
const { createRazorpayRefund, reconcileRazorpayRefundAttempt, serializeRefundAttempt } = require('../services/razorpay-refund.service');
const { paymentApiError, validationFieldErrors } = require('../utils/payment-api-error');
const { currentBusinessDateKey, parseBusinessDateBoundary } = require('../utils/business-time');

const STATUS_CORRECTION_ROLES = ['SUPER_ADMIN', 'MANAGER'];
const HIGH_RISK_STATUS_CORRECTION_ROLES = ['SUPER_ADMIN'];
const ORDER_ONLY_WHERE = { documentType: 'ORDER' };
const MANUAL_WHATSAPP_COOLDOWN_MS = 60 * 1000;

const FALLBACK_ERROR_ENTRY = {
  code: 'ORDER_ACTION_FAILED',
  displayCode: 'E-ORD-001',
  severity: 'error',
  title: 'Order action failed',
  message: 'This order action could not be completed. Refresh and retry once.',
  retryable: true,
};

const getRawTimelineError = (err, fallback = 'Action failed') => {
  const rawMessage = String(err?.message || fallback);
  const rawCode = err?.code || err?.name || 'ORDER_ACTION_FAILED';
  const postgresCode = rawMessage.match(/code:\s*"([^"]+)"/)?.[1] || err?.meta?.code || null;
  return { rawMessage, rawCode, postgresCode };
};

const matchErrorCatalogEntry = (catalog, { rawMessage, rawCode, postgresCode }) => {
  const entries = Object.values(catalog || {});
  return entries.find((entry) => {
    const match = entry?.match || {};
    if (Array.isArray(match.prismaCodes) && match.prismaCodes.includes(rawCode)) return true;
    if (Array.isArray(match.postgresCodes) && postgresCode && match.postgresCodes.includes(postgresCode)) return true;
    if (Array.isArray(match.names) && match.names.includes(rawCode)) return true;
    if (Array.isArray(match.messageIncludes) && match.messageIncludes.some((needle) => rawMessage.toLowerCase().includes(String(needle).toLowerCase()))) return true;
    return false;
  });
};

const normalizeTimelineError = async (err, fallback = 'Action failed') => {
  const raw = getRawTimelineError(err, fallback);
  if (err instanceof CommercialRuleError || err instanceof BillingRuleError || err instanceof PaymentRuleError || err instanceof GarmentUnitError) {
    return {
      code: raw.rawCode,
      displayCode: raw.rawCode,
      message: raw.rawMessage.slice(0, 220),
      rawCode: raw.rawCode,
      rawMessage: raw.rawMessage,
      postgresCode: raw.postgresCode,
      retryable: false,
      severity: 'warning',
    };
  }

  let catalog = null;
  try {
    catalog = await getErrorCatalog();
  } catch (catalogErr) {
    console.error('getErrorCatalog error:', catalogErr);
  }
  const matched = matchErrorCatalogEntry(catalog, raw) || catalog?.ORDER_ACTION_FAILED || FALLBACK_ERROR_ENTRY;
  return {
    code: matched.code || FALLBACK_ERROR_ENTRY.code,
    displayCode: matched.displayCode || matched.code || FALLBACK_ERROR_ENTRY.displayCode,
    message: matched.message || FALLBACK_ERROR_ENTRY.message,
    rawCode: raw.rawCode,
    rawMessage: raw.rawMessage,
    postgresCode: raw.postgresCode,
    retryable: Boolean(matched.retryable),
    severity: matched.severity || 'error',
  };
};

const requestMetaForTimeline = (req) => {
  const meta = getRequestMeta(req);
  return {
    route: meta.route || null,
    method: meta.method || null,
    requestId: meta.requestId || null,
    ipAddress: meta.ipAddress || null,
    userAgent: meta.userAgent || null,
  };
};

const logOrderActionEvent = async ({ orderId, stage, eventType, attemptedStatus, notes, reasonCode, staff, metadata = {} }) => {
  if (!orderId) return;
  try {
    const order = await prisma.order.findFirst({
      where: { id: orderId, ...ORDER_ONLY_WHERE },
      select: { id: true, orderNumber: true, status: true, version: true },
    });
    if (!order) return;
    await prisma.orderStage.create({
      data: {
        orderId,
        stage,
        eventType,
        fromStatus: order.status || null,
        toStatus: attemptedStatus || null,
        reasonCode,
        notes,
        changedById: staff?.id || null,
        metadata: {
          ...metadata,
          orderNumber: order.orderNumber || null,
          currentStatus: order.status || null,
          currentVersion: order.version || null,
          actorId: staff?.id || null,
          actorName: staff?.name || null,
          actorRole: staff?.role || null,
        },
      },
    });
  } catch (logErr) {
    console.error('logOrderActionEvent error:', logErr);
  }
};

const logOrderActionFailure = async ({ orderId, stage, attemptedStatus, err, staff, metadata = {} }) => {
  const normalized = await normalizeTimelineError(err);
  return logOrderActionEvent({
    orderId,
    stage,
    eventType: 'ACTION_FAILED',
    attemptedStatus,
    reasonCode: normalized.code,
    notes: normalized.message,
    staff,
    metadata: {
      ...metadata,
      outcome: 'FAILED',
      errorCode: normalized.code,
      errorDisplayCode: normalized.displayCode,
      errorMessage: normalized.message,
      errorSeverity: normalized.severity,
      retryable: normalized.retryable,
      rawErrorCode: normalized.rawCode,
      rawErrorMessage: normalized.rawMessage.slice(0, 1000),
      postgresErrorCode: normalized.postgresCode,
    },
  });
};

const getOrderViewStatuses = (workflow, viewKey) => {
  const viewConfig = workflow.views?.[viewKey];
  if (Array.isArray(viewConfig)) return viewConfig;
  return Array.isArray(viewConfig?.statuses) ? viewConfig.statuses : null;
};

const parsePositiveInt = (value) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const hasCorrectionAuthority = (staff) =>
  STATUS_CORRECTION_ROLES.includes(staff?.role) || hasPermission(staff, 'orders.edit');

const hasHighRiskCorrectionAuthority = (staff) =>
  HIGH_RISK_STATUS_CORRECTION_ROLES.includes(staff?.role);

const getTransitionContext = (currentStatus, nextStatus, workflow) => {
  const orderStatusSequence = workflow.sequence || [];
  const backwardTransitions = workflow.allowedBackward || {};
  const forwardTransitions = workflow.allowedForward || {};
  const cancellableStatuses = new Set(workflow.cancellableStatuses || []);
  const deliveredCorrectionTargets = new Set(workflow.deliveredCorrectionTargets || []);

  if (currentStatus === nextStatus) return { kind: 'noop' };

  if (currentStatus === 'DELIVERED') {
    if (nextStatus === 'CANCELLED') return { kind: 'forbidden_delivered_cancel' };
    if (deliveredCorrectionTargets.has(nextStatus)) return { kind: 'delivered_correction' };
    return { kind: 'forbidden_delivered_change' };
  }

  if (currentStatus === 'CANCELLED') {
    if (nextStatus === 'PENDING') return { kind: 'restore' };
    return { kind: 'forbidden_cancelled_change' };
  }

  if (nextStatus === 'CANCELLED') {
    return cancellableStatuses.has(currentStatus)
      ? { kind: 'cancel' }
      : { kind: 'forbidden_cancel' };
  }

  const currentIndex = orderStatusSequence.indexOf(currentStatus);
  const nextIndex = orderStatusSequence.indexOf(nextStatus);

  if (currentIndex !== -1 && nextIndex !== -1 && nextIndex > currentIndex) {
    return forwardTransitions[currentStatus]?.includes(nextStatus)
      ? { kind: 'forward' }
      : { kind: 'forbidden_forward' };
  }

  if (currentIndex !== -1 && nextIndex !== -1 && nextIndex < currentIndex) {
    if (backwardTransitions[currentStatus]?.includes(nextStatus)) {
      return { kind: 'backward' };
    }
    return { kind: 'forbidden_backward' };
  }

  if (forwardTransitions[currentStatus]?.includes(nextStatus)) return { kind: 'forward' };
  return { kind: 'forbidden_unknown' };
};

const calculatePaymentState = (order, incomingAmount, writeOffAmount = 0) => {
  const requestedAmount = Number.parseFloat(incomingAmount);
  const writeOff = Math.max(0, Number.parseFloat(writeOffAmount) || 0);
  const currentPaid = Number(order?.paidAmount || 0);
  const currentWriteOff = Number(order?.writeOffAmount || 0);
  const totalAmount = Number(order?.totalAmount || 0);
  const balanceDue = Math.max(0, Number((totalAmount - currentPaid - currentWriteOff).toFixed(2)));
  const cappedWriteOff = Math.min(writeOff, Math.max(0, balanceDue - requestedAmount));
  const payableAfterWriteOff = Math.max(0, Number((balanceDue - cappedWriteOff).toFixed(2)));
  const appliedAmount = Math.min(requestedAmount, payableAfterWriteOff);
  const overpayment = Math.max(0, Number((requestedAmount - appliedAmount).toFixed(2)));
  const nextPaidAmount = Number((currentPaid + appliedAmount).toFixed(2));
  const nextWriteOffAmount = Number((currentWriteOff + cappedWriteOff).toFixed(2));
  const effectivePaid = Number((nextPaidAmount + nextWriteOffAmount).toFixed(2));
  const paymentStatus = effectivePaid >= totalAmount ? 'PAID' : effectivePaid > 0 ? 'PARTIAL' : 'UNPAID';

  return {
    requestedAmount,
    balanceDue,
    cappedWriteOff,
    appliedAmount,
    overpayment,
    nextPaidAmount,
    nextWriteOffAmount,
    paymentStatus,
  };
};

// ── GET /api/v1/orders ────────────────────────────────────────────────────────
const listOrders = async (req, res) => {
  try {
    const {
      page   = 1,
      limit  = 30,
      status,
      view,
      search,
      dateFrom,
      dateTo,
      customerId,
    } = req.query;

    const orderWorkflow = await getOrderWorkflow();
    const parsedPage = parsePositiveInt(page);
    const parsedLimit = parsePositiveInt(limit);
    if (!parsedPage) return badRequest(res, 'page must be a positive integer');
    if (!parsedLimit || parsedLimit > 100) return badRequest(res, 'limit must be an integer between 1 and 100');
    const where = { ...ORDER_ONLY_WHERE };
    if (customerId) {
      where.customerId = String(customerId);
    }
    if (view && view !== 'all') {
      const statuses = getOrderViewStatuses(orderWorkflow, view);
      if (!statuses) return badRequest(res, 'Invalid order view');
      if (view === 'cancelled') {
        where.AND = [
          ...(where.AND || []),
          { OR: [
            { status: { in: statuses } },
            { isReturn: true },
            { orderNumber: { contains: '-RT-', mode: 'insensitive' } },
          ] },
        ];
      } else {
        where.status = { in: statuses };
      }
    } else if (status === 'PROCESSING') {
      where.status = { in: getOrderViewStatuses(orderWorkflow, 'in_process') || [] };
    } else if (status) {
      where.status = status;
    }
    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) {
        const parsedFrom = parseBusinessDateBoundary(String(dateFrom), 'start');
        if (!parsedFrom) return badRequest(res, 'dateFrom must be a valid date');
        where.createdAt.gte = parsedFrom;
      }
      if (dateTo) {
        const parsedTo = parseBusinessDateBoundary(String(dateTo), 'end');
        if (!parsedTo) return badRequest(res, 'dateTo must be a valid date');
        where.createdAt.lte = parsedTo;
      }
    }
    if (search) {
      where.OR = buildOrderSearchOr(search);
    }

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: {
          customer:   { select: { id: true, name: true, phone: true, walletBalance: true } },
          items:      { include: { service: { select: { name: true, category: true } } } },
          payments:   { select: { amount: true, status: true } },
          invoice:    { select: { id: true, invoiceNumber: true, status: true } },
          assignedTo: { select: { id: true, name: true, role: true } },
        },
        orderBy:  { createdAt: 'desc' },
        skip:     (parsedPage - 1) * parsedLimit,
        take:     parsedLimit,
      }),
      prisma.order.count({ where }),
    ]);

    return success(res, {
      orders: orders.map(withDerivedPaymentState),
      pagination: {
        total,
        page:     parsedPage,
        limit:    parsedLimit,
        pages:    Math.ceil(total / parsedLimit),
      },
    });
  } catch (err) {
    console.error('listOrders error:', err);
    return error(res, 'Failed to fetch orders');
  }
};

// ── GET /api/v1/orders/stats ──────────────────────────────────────────────────
const getOrderStats = async (req, res) => {
  try {
    const todayKey = currentBusinessDateKey();
    const todayStart = parseBusinessDateBoundary(todayKey, 'start');
    const todayEnd = parseBusinessDateBoundary(todayKey, 'end');
    const [orderWorkflow, capturedPaymentStatuses] = await Promise.all([
      getOrderWorkflow(),
      getCapturedPaymentStatusValues(),
    ]);

    const [
      totalToday,
      pendingCount,
      readyCount,
      deliveredCount,
      totalCollections,
      todayCollections,
      recentOrders,
    ] = await Promise.all([
      prisma.order.count({ where: { ...ORDER_ONLY_WHERE, createdAt: { gte: todayStart, lte: todayEnd } } }),
      prisma.order.count({ where: { ...ORDER_ONLY_WHERE, status: { in: getOrderViewStatuses(orderWorkflow, 'in_process') || [] } } }),
      prisma.order.count({ where: { ...ORDER_ONLY_WHERE, status: { in: getOrderViewStatuses(orderWorkflow, 'ready') || [] } } }),
      prisma.order.count({ where: { ...ORDER_ONLY_WHERE, status: { in: getOrderViewStatuses(orderWorkflow, 'delivered') || [] }, createdAt: { gte: todayStart, lte: todayEnd } } }),
      prisma.payment.aggregate({
        _sum: { amount: true },
        where: { status: { in: capturedPaymentStatuses } },
      }),
      prisma.payment.aggregate({
        _sum: { amount: true },
        where: {
          status: { in: capturedPaymentStatuses },
          createdAt: { gte: todayStart, lte: todayEnd },
        },
      }),
      prisma.order.findMany({
        where: ORDER_ONLY_WHERE,
        take:    8,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { name: true, phone: true } },
          payments: { select: { amount: true, status: true } },
        },
      }),
    ]);

    return success(res, {
      today: {
        orders:    totalToday,
        delivered: deliveredCount,
        revenue:   todayCollections._sum.amount || 0,
      },
      active: {
        pending: pendingCount,
        ready:   readyCount,
      },
      allTime: {
        revenue: totalCollections._sum.amount || 0,
      },
      recentOrders: recentOrders.map(withDerivedPaymentState),
    });
  } catch (err) {
    console.error('getOrderStats error:', err);
    return error(res, 'Failed to fetch stats');
  }
};

// ── GET /api/v1/orders/:id ────────────────────────────────────────────────────
const getOrder = async (req, res) => {
  try {
    const order = await prisma.order.findFirst({
      where:   { id: req.params.id, ...ORDER_ONLY_WHERE },
      include: {
        customer:   { select: { id: true, name: true, phone: true, walletBalance: true } },
        items:      {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { service: true, garmentUnits: { where: { status: { not: 'VOID' } }, orderBy: { sequence: 'asc' } } },
        },
        stages:     { orderBy: { createdAt: 'asc' } },
        assignedTo: { select: { id: true, name: true, role: true } },
        payments:   true,
        invoice:    { select: { id: true, invoiceNumber: true, status: true } },
        ...((hasPermission(req.staff, 'finance.view') || hasPermission(req.staff, 'finance.refund')) ? { razorpayRefundAttempts: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true, sourcePaymentId: true, amountPaise: true, currency: true, status: true,
            providerStatus: true, razorpayRefundId: true, reasonCode: true, reason: true,
            failureCode: true, createdAt: true, updatedAt: true, completedAt: true,
          },
        } } : {}),
      },
    });
    if (!order) return notFound(res, 'Order not found');
    const allocatedPayments = await prisma.payment.findMany({
      where: { orderId: null, allocations: { some: { orderId: order.id, status: 'POSTED' } } },
      include: { allocations: { where: { orderId: order.id, status: 'POSTED' } } },
    });
    const safeOrder = {
      ...order,
      payments: [...order.payments, ...allocatedPayments.map((payment) => ({
        ...payment,
        totalPaymentAmount: payment.amount,
        amount: payment.allocations.reduce((sum, allocation) => sum + Number(allocation.amount), 0),
      }))].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)),
      razorpayRefundAttempts: (order.razorpayRefundAttempts || []).map(serializeRefundAttempt),
    };
    return success(res, { order: withDerivedPaymentState(safeOrder) });
  } catch (err) {
    return error(res, 'Failed to fetch order');
  }
};

const logWhatsAppRetrySent = async ({ order, failedStage, label, metadata = {} }) => prisma.orderStage.create({
  data: {
    orderId: order.id,
    stage: 'WHATSAPP_SENT',
    eventType: 'NOTIFICATION',
    reasonCode: 'WHATSAPP_SENT',
    notes: `WhatsApp sent: ${label}`,
    metadata: {
      channel: 'WHATSAPP',
      provider: 'WHATOMATE',
      outcome: 'SENT',
      orderNumber: order.orderNumber,
      customerId: order.customer?.id || null,
      retryOfStageId: failedStage.id,
      manualRetry: true,
      ...metadata,
    },
  },
});

const appendWhatsAppRetryAttempt = async (failedStage, { outcome, error: retryError, staff }) => {
  const existing = failedStage.metadata && typeof failedStage.metadata === 'object' ? failedStage.metadata : {};
  const retryAttempts = Array.isArray(existing.retryAttempts) ? existing.retryAttempts : [];
  const attempt = {
    attemptedAt: new Date().toISOString(),
    outcome,
    error: retryError ? String(retryError).slice(0, 500) : null,
    staffId: staff?.id || null,
    staffName: staff?.name || null,
  };
  return prisma.orderStage.update({
    where: { id: failedStage.id },
    data: {
      metadata: {
        ...existing,
        retryAttempts: [...retryAttempts, attempt],
        lastRetryAt: attempt.attemptedAt,
        lastRetryOutcome: outcome,
        lastRetryError: attempt.error,
      },
    },
  });
};

const markWhatsAppFailureResolved = async (failedStage, staff) => {
  const updated = await appendWhatsAppRetryAttempt(failedStage, { outcome: 'SENT', staff });
  const existing = updated.metadata && typeof updated.metadata === 'object' ? updated.metadata : {};
  return prisma.orderStage.update({
    where: { id: failedStage.id },
    data: {
      metadata: {
        ...existing,
        retryResolvedAt: new Date().toISOString(),
        retryResolved: true,
      },
    },
  });
};

const getOrderOutstanding = (order) => Math.max(0, Number((
  Number(order?.totalAmount || 0)
  - Number(order?.paidAmount || 0)
  - Number(order?.writeOffAmount || 0)
).toFixed(2)));

const getPaymentReminderSettings = async () => {
  const { account } = await getDefaultPaymentAccount();
  const qrMediaUrl = getPaymentAccountQrMediaUrl(account);
  if (!account || (!account.vpa && !account.gpayNumber)) {
    throw new Error('Default payment account is not configured');
  }
  if (!qrMediaUrl) {
    throw new Error('Default payment account QR image is not configured for WhatsApp payment reminders');
  }
  return { ...account, qrMediaUrl };
};

const logManualWhatsAppAttempt = async ({ order, type, outcome, notes, staff, metadata = {} }) => prisma.orderStage.create({
  data: {
    orderId: order.id,
    stage: outcome === 'SENT' ? 'WHATSAPP_SENT' : outcome === 'SKIPPED' ? 'WHATSAPP_SKIPPED' : 'WHATSAPP_FAILED',
    eventType: 'NOTIFICATION',
    reasonCode: `MANUAL_${type}_${outcome}`,
    notes,
    changedById: staff?.id || null,
    metadata: {
      channel: 'WHATSAPP',
      provider: 'WHATOMATE',
      outcome,
      manualSend: true,
      manualType: type,
      orderNumber: order.orderNumber,
      customerId: order.customer?.id || null,
      staffId: staff?.id || null,
      staffName: staff?.name || null,
      ...metadata,
    },
  },
});

const assertManualWhatsAppCooldown = async (orderId, type) => {
  const waitSeconds = await getManualWhatsAppCooldownSeconds(orderId, type);
  if (!waitSeconds) return;
  const cooldownError = new Error(`Please wait ${waitSeconds}s before sending this WhatsApp message again`);
  cooldownError.statusCode = 429;
  throw cooldownError;
};

const getManualWhatsAppCooldownSeconds = async (orderId, type) => {
  const since = new Date(Date.now() - MANUAL_WHATSAPP_COOLDOWN_MS);
  const recent = await prisma.orderStage.findFirst({
    where: {
      orderId,
      eventType: 'NOTIFICATION',
      createdAt: { gte: since },
      metadata: { path: ['manualType'], equals: type },
    },
    orderBy: { createdAt: 'desc' },
  });
  if (!recent) return 0;
  const waitSeconds = Math.max(1, Math.ceil((MANUAL_WHATSAPP_COOLDOWN_MS - (Date.now() - new Date(recent.createdAt).getTime())) / 1000));
  return waitSeconds;
};

const getCustomerOutstandingSummary = getCustomerReceivablesSummary;
const getOrderCreationNotificationSource = async (source) =>
  (await getOrderSources()).find((item) => item.value === source) || null;

const sendManualOrderNotification = async (req, res) => {
  const parsed = manualOrderNotificationSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error.issues[0]?.message || 'Invalid notification payload');

  const { type } = parsed.data;
  let order = null;
  let templateStatus = null;
  try {
    order = await prisma.order.findFirst({
      where: { id: req.params.id, ...ORDER_ONLY_WHERE },
      include: {
        customer: { select: { id: true, name: true, phone: true, notifWhatsApp: true } },
      },
    });
    if (!order) return notFound(res, 'Order not found');
    if (order.customer?.notifWhatsApp === false) return badRequest(res, 'Customer WhatsApp notifications are disabled');

    await assertManualWhatsAppCooldown(order.id, type);

    let label = 'Order details';
    let sent = false;
    let reminder = null;

    if (type === 'ORDER_DETAILS') {
      label = 'Order details';
      const orderSource = await getOrderCreationNotificationSource(order.source);
      templateStatus = orderSource?.initialStatus || null;
      if (!templateStatus) {
        throw Object.assign(new Error('No order-created WhatsApp template is configured for this order source'), {
          code: 'ORDER_CREATION_TEMPLATE_NOT_CONFIGURED',
          retryable: false,
        });
      }
      sent = await sendOrderStatusMessage(order, templateStatus, {
        idempotencyKey: `manual-order-details:${order.id}:${Date.now()}`,
        throwOnFailure: true,
      });
    } else {
      const balanceDue = getOrderOutstanding(order);
      const paymentSettings = await getPaymentReminderSettings();
      if (type === 'PAYMENT_REMINDER_ORDER') {
        if (!(balanceDue > 0)) return badRequest(res, 'This order has no outstanding balance');
        label = 'Payment reminder';
        reminder = {
          mode: 'ORDER',
          outstandingAmount: balanceDue,
          outstandingOrderCount: 1,
          paymentSettings,
        };
      } else {
        const summary = await getCustomerOutstandingSummary(order.customerId);
        if (!(summary.outstandingAmount > 0)) return badRequest(res, 'This customer has no outstanding balance');
        const buttonSlug = await createPublicShareToken({
          resourceType: 'CUSTOMER',
          resourceId: order.customerId,
          purpose: 'INVOICE_VIEW',
          createdByType: 'STAFF',
          createdById: req.staff?.id || null,
          creationSource: 'CRM_ORDER_MESSAGE',
          creationReason: 'OUTSTANDING_SUMMARY',
        });
        label = 'Outstanding payment summary';
        reminder = {
          mode: 'OUTSTANDING_SUMMARY',
          ...summary,
          buttonSlug,
          paymentSettings,
        };
      }
      sent = await sendPaymentReminderMessage(order, reminder, {
        idempotencyKey: `manual-payment-reminder:${order.id}:${type}:${Date.now()}`,
        throwOnFailure: true,
      });
    }

    if (!sent) throw new Error('WhatsApp provider did not accept the message');
    await logManualWhatsAppAttempt({
      order,
      type,
      outcome: 'SENT',
      notes: `WhatsApp sent: ${label}`,
      staff: req.staff,
      metadata: reminder ? {
        outstandingAmount: reminder.outstandingAmount,
        outstandingOrderCount: reminder.outstandingOrderCount,
        orderNumbers: reminder.orderNumbers || [order.orderNumber],
      } : { status: templateStatus || order.status, currentOrderStatus: order.status },
    });
    return success(res, { sent: true, type }, `${label} sent on WhatsApp`);
  } catch (err) {
    console.error('sendManualOrderNotification error:', err);
    if (err?.statusCode === 429) return error(res, err.message, 429);
    const skipped = err?.code === 'TEMPLATE_PAUSED';
    if (order?.id) {
      await logManualWhatsAppAttempt({
        order,
        type,
        outcome: skipped ? 'SKIPPED' : 'FAILED',
        notes: `${skipped ? 'WhatsApp skipped' : 'WhatsApp failed'}: ${type.replace(/_/g, ' ').toLowerCase()} - ${String(err?.message || err).slice(0, 180)}`,
        staff: req.staff,
        metadata: {
          error: String(err?.message || err).slice(0, 500),
          errorCode: err?.code || null,
          templateName: err?.templateName || null,
          ...(templateStatus ? { status: templateStatus } : {}),
        },
      }).catch((stageErr) => console.error('sendManualOrderNotification stage log error:', stageErr));
    }
    return error(res, err?.message || 'Failed to send WhatsApp message', skipped ? 409 : undefined);
  }
};

const previewManualOrderNotification = async (req, res) => {
  const parsed = manualOrderNotificationSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error.issues[0]?.message || 'Invalid notification payload');

  try {
    const order = await prisma.order.findFirst({
      where: { id: req.params.id, ...ORDER_ONLY_WHERE },
      include: { customer: { select: { id: true, name: true, phone: true, notifWhatsApp: true } } },
    });
    if (!order) return notFound(res, 'Order not found');

    const { type } = parsed.data;
    const cooldownSeconds = await getManualWhatsAppCooldownSeconds(order.id, type);
    const customerName = order.customer?.name || 'Customer';
    const balanceDue = getOrderOutstanding(order);
    let title = 'Order details';
    let body = '';
    let paymentAccount = null;
    let qrImage = '';

    if (type === 'ORDER_DETAILS') {
      const orderSource = await getOrderCreationNotificationSource(order.source);
      const sourceLabel = orderSource?.label || 'this order source';
      const expectedDelivery = order.deliveryDate
        ? new Date(order.deliveryDate).toLocaleDateString('en-IN', { timeZone: process.env.BUSINESS_TIMEZONE || 'Asia/Kolkata' })
        : 'Not scheduled';
      body = [
        `Hi ${customerName},`,
        '',
        `This uses the standard order-created template for ${sourceLabel}.`,
        `Order: ${order.orderNumber}`,
        `Order total: Rs ${Number(order.totalAmount || 0).toFixed(2)}`,
        `Expected delivery: ${expectedDelivery}`,
        '',
        'Use the invoice link button to view the order invoice.',
      ].join('\n');
    } else {
      const account = await getPaymentReminderSettings();
      paymentAccount = account;
      qrImage = account?.qrMediaUrl || account?.qrImageUrl || account?.qrImageDataUrl || '';
      if (type === 'PAYMENT_REMINDER_ORDER') {
        title = 'Payment reminder';
        body = [
          `Hi ${customerName},`,
          '',
          'This is a payment reminder from Hangers Clothes Spa.',
          `Order: ${order.orderNumber}`,
          `Pending amount: Rs ${balanceDue.toFixed(2)}`,
          '',
          'You can pay using:',
          `UPI ID: ${account?.vpa || ''}`,
          `GPay: ${account?.gpayNumber || ''}`,
          '',
          'Please use the invoice link button to view order details and payment QR.',
        ].join('\n');
      } else {
        title = 'Outstanding summary';
        const summary = await getCustomerOutstandingSummary(order.customerId);
        body = [
          `Hi ${customerName},`,
          '',
          'This is a payment reminder from Hangers Clothes Spa.',
          `Pending bills/orders: ${summary.outstandingOrderCount}`,
          `Total outstanding: Rs ${summary.outstandingAmount.toFixed(2)}`,
          '',
          'You can pay using:',
          `UPI ID: ${account?.vpa || ''}`,
          `GPay: ${account?.gpayNumber || ''}`,
          '',
          'Please use the payment link button to view payment details.',
        ].join('\n');
      }
    }

    return success(res, {
      type,
      title,
      body,
      buttonLabel: type === 'PAYMENT_REMINDER_SUMMARY' ? 'View Payment Details' : 'View Invoice',
      paymentAccount,
      qrImage,
      cooldown: cooldownSeconds > 0 ? { waitSeconds: cooldownSeconds } : null,
      source: 'DB',
    });
  } catch (err) {
    return error(res, err?.message || 'Failed to preview WhatsApp message');
  }
};

const retryWhatsAppNotification = async (req, res) => {
  let failedStage = null;
  try {
    failedStage = await prisma.orderStage.findFirst({
      where: {
        id: req.params.stageId,
        orderId: req.params.id,
        stage: 'WHATSAPP_FAILED',
        eventType: 'NOTIFICATION',
      },
    });
    if (!failedStage) return notFound(res, 'WhatsApp failed timeline entry not found');

    const order = await prisma.order.findFirst({
      where: { id: req.params.id, ...ORDER_ONLY_WHERE },
      include: { customer: { select: { id: true, name: true, phone: true, notifWhatsApp: true } } },
    });
    if (!order) return notFound(res, 'Order not found');
    if (order.customer?.notifWhatsApp === false) return badRequest(res, 'Customer WhatsApp notifications are disabled');

    const metadata = failedStage.metadata && typeof failedStage.metadata === 'object' ? failedStage.metadata : {};
    const failedType = metadata.outboxEventType || null;
    const manualType = metadata.manualType || null;

    if (manualType === 'PAYMENT_REMINDER_ORDER' || manualType === 'PAYMENT_REMINDER_SUMMARY') {
      const paymentSettings = await getPaymentReminderSettings();
      let reminder;
      let label;

      if (manualType === 'PAYMENT_REMINDER_ORDER') {
        const balanceDue = getOrderOutstanding(order);
        if (!(balanceDue > 0)) return badRequest(res, 'This order has no outstanding balance');
        label = 'Payment reminder';
        reminder = {
          mode: 'ORDER',
          outstandingAmount: balanceDue,
          outstandingOrderCount: 1,
          paymentSettings,
        };
      } else {
        const summary = await getCustomerOutstandingSummary(order.customerId);
        if (!(summary.outstandingAmount > 0)) return badRequest(res, 'This customer has no outstanding balance');
        const buttonSlug = await createPublicShareToken({
          resourceType: 'CUSTOMER',
          resourceId: order.customerId,
          purpose: 'INVOICE_VIEW',
          createdByType: 'STAFF',
          createdById: req.staff?.id || null,
          creationSource: 'CRM_ORDER_RETRY',
          creationReason: 'OUTSTANDING_SUMMARY',
        });
        label = 'Outstanding payment summary';
        reminder = {
          mode: 'OUTSTANDING_SUMMARY',
          ...summary,
          buttonSlug,
          paymentSettings,
        };
      }

      const sent = await sendPaymentReminderMessage(order, reminder, {
        idempotencyKey: `manual-retry:payment-reminder:${order.id}:${manualType}:${failedStage.id}`,
        throwOnFailure: true,
      });
      if (!sent) return error(res, 'WhatsApp provider did not accept the payment reminder');
      await logWhatsAppRetrySent({
        order,
        failedStage,
        label,
        metadata: {
          manualType,
          outstandingAmount: reminder.outstandingAmount,
          outstandingOrderCount: reminder.outstandingOrderCount,
          orderNumbers: reminder.orderNumbers || [order.orderNumber],
        },
      });
      await markWhatsAppFailureResolved(failedStage, req.staff);
      return success(res, { sent: true }, `${label} resent on WhatsApp`);
    }

    if (failedType === OUTBOX_EVENT.PAYMENT_RECEIVED) {
      const paymentId = metadata.payload?.paymentId;
      if (!paymentId) return badRequest(res, 'Failed payment notification has no payment reference');
      const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
      if (!payment) return notFound(res, 'Payment not found for failed notification');
      let templateName = null;
      const sent = await sendPaymentReceivedMessage(order, payment.amount, payment.method, {
        providerMethod: payment.providerMethod,
        onTemplateSelected: (name) => { templateName = name; },
        idempotencyKey: `manual-retry:payment-received:${payment.id}:${failedStage.id}`,
        throwOnFailure: true,
      });
      if (!sent) return error(res, 'WhatsApp provider did not accept the payment message');
      await logWhatsAppRetrySent({
        order,
        failedStage,
        label: 'Payment received',
        metadata: { outboxEventType: failedType, payload: { paymentId }, templateName },
      });
      await markWhatsAppFailureResolved(failedStage, req.staff);
      await prisma.outboxEvent.updateMany({
        where: {
          eventType: OUTBOX_EVENT.PAYMENT_RECEIVED,
          aggregateId: order.id,
          status: { in: ['FAILED', 'DEAD'] },
          payload: { path: ['paymentId'], equals: paymentId },
        },
        data: { status: 'PROCESSED', processedAt: new Date(), lockedAt: null, lastError: null },
      });
      return success(res, { sent: true }, 'WhatsApp payment message resent');
    }

    if (failedType === OUTBOX_EVENT.ORDER_UPDATED) {
      const sent = await sendOrderUpdatedMessage(order, { throwOnFailure: true });
      if (!sent) return error(res, 'WhatsApp provider did not accept the order update message');
      await logWhatsAppRetrySent({
        order,
        failedStage,
        label: 'Order updated',
        metadata: { outboxEventType: failedType, payload: metadata.payload || {} },
      });
      await markWhatsAppFailureResolved(failedStage, req.staff);
      return success(res, { sent: true }, 'WhatsApp order update message resent');
    }

    const status = metadata.status || failedStage.toStatus || order.status;
    const label = (await getOrderStatuses()).find((item) => item.key === status)?.label || 'Order status';
    const sent = await sendOrderStatusMessage(order, status, {
      idempotencyKey: `manual-retry:order-status:${order.id}:${status}:${failedStage.id}`,
      throwOnFailure: true,
    });
    if (!sent) return error(res, 'WhatsApp provider did not accept the order status message');
    await logWhatsAppRetrySent({
      order,
      failedStage,
      label,
      metadata: { status },
    });
    await markWhatsAppFailureResolved(failedStage, req.staff);
    return success(res, { sent: true }, 'WhatsApp order status message resent');
  } catch (err) {
    console.error('retryWhatsAppNotification error:', err);
    if (failedStage?.id) {
      await appendWhatsAppRetryAttempt(failedStage, {
        outcome: 'FAILED',
        error: err?.message || err,
        staff: req.staff,
      }).catch((stageErr) => console.error('retryWhatsAppNotification attempt log error:', stageErr));
    }
    return error(res, err?.message || 'Failed to retry WhatsApp notification');
  }
};

// ── POST /api/v1/orders ───────────────────────────────────────────────────────
const createOrder = async (req, res) => {
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error.issues[0]?.message || 'Invalid order payload');

  const {
    customerId,
    customerPhone,
    customerName,
    pickupRequestId,
    items,
    pickupDate,
    deliveryDate,
    pickupAddress,
    pickupSlot,
    notes,
    source: rawSource = 'COUNTER',
    discount = 0,
    discountType,
    discountValue,
    couponCode,
    loyaltyPointsRedeemed = 0,
    walletAmount = 0,
    commercialReason,
    paymentMethod,
    paidAmount = 0,
    writeOffAmount = 0,
    writeOffReason,
  } = parsed.data;

  try {
    if (pickupDate && deliveryDate && new Date(deliveryDate) < new Date(pickupDate)) {
      return badRequest(res, 'deliveryDate cannot be before pickupDate');
    }

    const [corePaymentMethods, orderSources, pickupRequestStatuses] = await Promise.all([
      getCorePaymentMethods(),
      getOrderSources(),
      getWebsitePickupRequestStatuses(),
    ]);
    const sourceMeta = normalizeOrderSource(rawSource, orderSources);
    if (!sourceMeta) return badRequest(res, 'Invalid order source');
    if (!sourceMeta.initialStatus) return badRequest(res, 'Order source is missing its initial status');
    const source = sourceMeta.value;
    const initialStatus = sourceMeta.initialStatus;
    const pickupConversionStatus = pickupRequestStatuses.find((item) => item.conversionTarget)?.value;
    if (pickupRequestId && !pickupConversionStatus) return error(res, 'Pickup request workflow is missing its conversion status');

    const externalAmount = Number(paidAmount || 0);
    const storedValueAmount = Number(walletAmount || 0);
    const normalizedPaymentMethod = externalAmount > 0 ? normalizePaymentMethod(paymentMethod) : null;
    if (externalAmount > 0 && !corePaymentMethods.includes(normalizedPaymentMethod)) {
      return badRequest(res, `Payment method must be one of: ${corePaymentMethods.join(', ')}`);
    }

    const result = await prisma.$transaction(async (tx) => {
      const pickupRequest = pickupRequestId ? await tx.websitePickupRequest.findUnique({ where: { id: pickupRequestId } }) : null;
      if (pickupRequestId && !pickupRequest) throw new CommercialRuleError('PICKUP_REQUEST_NOT_FOUND', 'Pickup request not found');
      if (pickupRequest?.orderId) throw new CommercialRuleError('PICKUP_REQUEST_CONVERTED', 'This pickup request is already linked to an order');
      if (pickupRequest && !pickupRequestStatuses.find((item) => item.value === pickupRequest.status)?.canCreateOrder) {
        throw new CommercialRuleError('PICKUP_REQUEST_STATUS_BLOCKED', 'This pickup request status does not allow order creation');
      }
      let customer;
      let customerCreated = false;
      if (customerId) {
        customer = await tx.customer.findUnique({ where: { id: customerId } });
        if (!customer) throw new CommercialRuleError('CUSTOMER_NOT_FOUND', 'Customer not found', 404);
      } else {
        const phone = normalizeCustomerPhone(customerPhone);
        if (!phone) throw new CommercialRuleError('INVALID_CUSTOMER_PHONE', 'A valid 10-digit customer phone is required');
        const existing = await tx.customer.findUnique({ where: { phone } });
        customer = existing || await tx.customer.create({ data: { phone, name: normalizeCustomerName(customerName) } });
        customerCreated = !existing;
      }

      const serviceIds = [...new Set(items.map((item) => item.serviceId).filter(Boolean))];
      if (serviceIds.length) {
        const selectedServices = await tx.service.findMany({
          where: { id: { in: serviceIds } },
          select: { id: true, category: true },
        });
        if (selectedServices.some((service) => service.category === 'SOFA CLEANING')) {
          throw new CommercialRuleError(
            'FIELD_SERVICE_REQUIRED',
            'Sofa Cleaning must be scheduled from Sofa / Field Service, not created as a garment order'
          );
        }
      }

      const pricing = await resolveOrderPricing(tx, {
        items,
        customerId: customer.id,
        couponCode,
        loyaltyPointsRedeemed,
        discount,
        discountType,
        discountValue,
        commercialReason,
        staff: req.staff,
      });
      const orderNumber = await generateOrderNumber({ client: tx });
      const newOrder = await tx.order.create({
        data: {
          orderNumber,
          documentType: 'ORDER',
          customerId:   customer.id,
          status:       initialStatus,
          source,
          subtotal: pricing.subtotal,
          discount: pricing.discount,
          discountReason: pricing.discount > 0 ? pricing.commercialReason : null,
          discountApprovedById: pricing.discount > 0 ? req.staff?.id || null : null,
          couponCode: pricing.couponCode,
          couponDiscount: pricing.couponDiscount,
          loyaltyPointsRedeemed: pricing.loyaltyPointsRedeemed,
          loyaltyDiscount: pricing.loyaltyDiscount,
          totalAmount: pricing.totalAmount,
          paymentStatus: pricing.totalAmount <= 0 ? 'PAID' : 'UNPAID',
          pickupDate:   pickupDate  ? new Date(pickupDate)  : null,
          deliveryDate: deliveryDate ? new Date(deliveryDate) : null,
          pickupAddress: pickupAddress || null,
          pickupSlot: pickupSlot || null,
          notes:        notes || null,
          assignedToId: req.staff?.id || null,
          pricingSnapshot: {
            resolvedAt: new Date().toISOString(),
            source: 'CRM_CATALOG',
            overrides: pricing.overrideDetails,
            subtotal: pricing.subtotal,
            discount: pricing.discount,
            orderDiscount: pricing.discountInput,
            couponDiscount: pricing.couponDiscount,
            loyaltyDiscount: pricing.loyaltyDiscount,
            totalAmount: pricing.totalAmount,
          },
          items: {
            create: pricing.items.map((item, index) => {
              const override = pricing.overrideDetails.find((entry) => entry.line === index + 1 && ['CUSTOM_ITEM', 'PRICE_OVERRIDE'].includes(entry.kind));
              return {
              serviceId:   item.serviceId   || null,
              serviceName: item.serviceName,
              garmentType: item.garmentType || '',
              variant:     item.variant     || null,
              quantity:    item.quantity    || 1,
              baseUnitPrice: item.baseUnitPrice,
              unitPrice:   item.unitPrice   || 0,
              lineDiscountType: item.lineDiscountType,
              lineDiscountValue: item.lineDiscountValue || 0,
              lineDiscountAmount: item.lineDiscountAmount || 0,
              subtotal:    item.subtotal,
              upcharges:   item.upcharges   ? JSON.stringify(item.upcharges) : null,
              notes:       item.notes       || null,
              catalogUnitPrice: item.baseUnitPrice,
              priceSource: override?.kind || 'CATALOG',
              priceOverrideReason: override?.reason || null,
              priceOverriddenById: override ? req.staff?.id || null : null,
              pricingSnapshot: {
                catalogUnitPrice: item.baseUnitPrice,
                unitPrice: item.unitPrice,
                lineDiscountType: item.lineDiscountType,
                lineDiscountValue: item.lineDiscountValue,
                lineDiscountAmount: item.lineDiscountAmount,
                upcharges: item.upcharges,
              },
            };
            }),
          },
          stages: {
            create: {
              stage:       initialStatus,
              notes:       `Order created from ${sourceMeta.label}`,
              changedById: req.staff?.id || null,
            },
          },
        },
      });

      if (pickupRequest) {
        if (pickupRequest.customerId && pickupRequest.customerId !== customer.id) {
          throw new CommercialRuleError('PICKUP_CUSTOMER_MISMATCH', 'The selected customer does not match this pickup request');
        }
        await tx.websitePickupRequest.update({
          where: { id: pickupRequest.id },
          data: {
            customerId: customer.id,
            orderId: newOrder.id,
            status: pickupConversionStatus,
            handledById: req.staff?.id || null,
            handledAt: new Date(),
          },
        });
        await writeAuditEvent(tx, {
          actorType: 'staff', actorId: req.staff?.id, actorName: req.staff?.name,
          action: 'WEBSITE_PICKUP_REQUEST_CONVERTED', resource: 'website_pickup_request', resourceId: pickupRequest.id,
          description: `${pickupRequest.requestNumber} converted to order ${newOrder.orderNumber}`,
          metadata: { requestNumber: pickupRequest.requestNumber, orderId: newOrder.id, orderNumber: newOrder.orderNumber, customerId: customer.id },
          ...getRequestMeta(req),
        });
      }

      await syncOrderGarmentUnits(tx, newOrder.id);
      await ensureOrderInvoice(tx, newOrder.id, req.staff?.id);
      await commitPricingBenefits(tx, pricing, { customerId: customer.id, orderId: newOrder.id });

      let settlement = null;
      if (externalAmount > 0 || storedValueAmount > 0 || Number(writeOffAmount || 0) > 0) {
        settlement = await recordOrderSettlement(tx, {
          orderId: newOrder.id,
          amount: externalAmount,
          walletAmount: storedValueAmount,
          method: normalizedPaymentMethod,
          writeOffAmount,
          writeOffReason: writeOffReason || commercialReason,
          staff: req.staff,
          idempotencyKey: req.idempotencyKey,
        });
      }

      const order = await tx.order.findUnique({
        where: { id: newOrder.id },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          items: true,
          stages: { orderBy: { createdAt: 'asc' } },
          payments: { orderBy: { createdAt: 'asc' } },
          financialAdjustments: { orderBy: { createdAt: 'asc' } },
        },
      });

      await writeAuditEvent(tx, {
        actorType: 'staff',
        actorId: req.staff?.id,
        actorName: req.staff?.name,
        action: 'ORDER_CREATED',
        resource: 'order',
        resourceId: newOrder.id,
        description: `Order ${order.orderNumber} created for ${customer.name || customer.phone}`,
        metadata: {
          orderNumber: order.orderNumber,
          source,
          initialStatus,
          customerCreated,
          pickupRequestId: pickupRequest?.id || null,
          pricing: {
            subtotal: pricing.subtotal,
            discount: pricing.discount,
            couponCode: pricing.couponCode,
            couponDiscount: pricing.couponDiscount,
            loyaltyPointsRedeemed: pricing.loyaltyPointsRedeemed,
            loyaltyDiscount: pricing.loyaltyDiscount,
            totalAmount: pricing.totalAmount,
            overrides: pricing.overrideDetails,
          },
          settlement: settlement ? {
            paidAmount: settlement.paidAmount,
            writeOffAmount: settlement.writeOffAmount,
            paymentStatus: settlement.paymentStatus,
          } : null,
        },
        ...getRequestMeta(req),
      });

      await enqueueOutboxEvent(tx, {
        eventType: OUTBOX_EVENT.ORDER_STATUS,
        aggregateType: 'order',
        aggregateId: newOrder.id,
        payload: { status: initialStatus },
        dedupeKey: `order-created-status:${newOrder.id}:${initialStatus}`,
      });
      for (const payment of settlement?.payments || []) {
        await enqueueOutboxEvent(tx, {
          eventType: OUTBOX_EVENT.PAYMENT_RECEIVED,
          aggregateType: 'order',
          aggregateId: newOrder.id,
          payload: { paymentId: payment.id },
          dedupeKey: `payment-received:${payment.id}`,
        });
      }
      if (settlement?.paymentStatus === 'PAID') {
        await enqueueOutboxEvent(tx, {
          eventType: OUTBOX_EVENT.REFERRAL_QUALIFY,
          aggregateType: 'order',
          aggregateId: newOrder.id,
          payload: {},
          dedupeKey: `referral-qualify:${newOrder.id}:paid`,
        });
      }

      return { order, customer, settlement };
    }, { isolationLevel: 'Serializable' });

    return success(res, { order: result.order }, `Order ${result.order.orderNumber} created successfully`, 201);
  } catch (err) {
    console.error('createOrder error:', err);
    if (err instanceof CommercialRuleError || err instanceof PaymentRuleError || err instanceof BillingRuleError || err instanceof GarmentUnitError) {
      if (err.statusCode === 404) return notFound(res, err.message);
      if (err.statusCode === 403) return forbidden(res, err.message);
      return badRequest(res, err.message);
    }
    if (err?.code === 'P2034' || err?.code === 'P2002') return badRequest(res, 'Order changed concurrently; retry with the same idempotency key');
    return error(res, 'Failed to create order');
  }
};

// ── PATCH /api/v1/orders/:id ─────────────────────────────────────────────────
// Replace editable order commercial details: item lines, discount, notes, delivery date.
const updateOrder = async (req, res) => {
  const parsed = editOrderSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error.issues[0]?.message || 'Invalid order edit payload');

  try {
    const { id } = req.params;
    const { items, discount = 0, discountType, discountValue, deliveryDate, notes, reason, commercialReason, version } = parsed.data;
    const orderWorkflow = await getOrderWorkflow();
    const transactionResult = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${id} FOR UPDATE`;
      const order = await tx.order.findFirst({
        where: { id, ...ORDER_ONLY_WHERE },
        include: {
          items: true,
          challanOrders: { include: { challan: { select: { challanNo: true, status: true } } } },
          customer: { select: { id: true, name: true, phone: true } },
        },
      });
      if (!order) throw new CommercialRuleError('ORDER_NOT_FOUND', 'Order not found', 404);
      if (order.version !== version) {
        throw new CommercialRuleError('STALE_ORDER_VERSION', 'This order changed after it was opened. Refresh before editing.', 409);
      }
      if (order.isReturn) throw new CommercialRuleError('RETURN_EDIT_FORBIDDEN', 'Return or re-clean orders cannot be edited here');
      if (['DELIVERED', 'CANCELLED', 'RETURNED'].includes(order.status)) {
        throw new CommercialRuleError('ORDER_EDIT_FORBIDDEN', `Cannot edit a ${order.status.toLowerCase()} order. Use a correction document.`);
      }

      const plantLockedStatuses = new Set(orderWorkflow.plantLockedStatuses || []);
      const activeChallan = order.challanOrders.find((entry) => ['DISPATCHED', 'PARTIAL', 'PROCESSED'].includes(entry.challan?.status));
      if (plantLockedStatuses.has(order.status) || activeChallan) {
        throw new CommercialRuleError('PLANT_LOCKED', activeChallan
          ? `Cannot edit items after plant challan ${activeChallan.challan?.challanNo || ''} is active`
          : 'Cannot edit items while the order is in the plant workflow');
      }

      const pricing = await resolveOrderPricing(tx, {
        items,
        customerId: order.customerId,
        discount,
        discountType,
        discountValue,
        commercialReason: commercialReason || reason,
        staff: req.staff,
      });
      const retainedIncentives = roundCashAmount(Number(order.couponDiscount || 0) + Number(order.loyaltyDiscount || 0));
      if (retainedIncentives > pricing.totalAmount) {
        throw new CommercialRuleError('INCENTIVE_EXCEEDS_REPRICED_TOTAL', 'Existing coupon or loyalty value exceeds the repriced order. Reverse the incentive before editing.');
      }
      const totalAmount = roundCashAmount(pricing.totalAmount - retainedIncentives);
      const settledAmount = roundMoney(Number(order.paidAmount || 0) + Number(order.writeOffAmount || 0));
      if (totalAmount < settledAmount) {
        throw new CommercialRuleError(
          'TOTAL_BELOW_SETTLED_AMOUNT',
          `Repriced total cannot be below the settled amount of Rs ${settledAmount.toFixed(2)}. Create a refund or credit adjustment first.`
        );
      }

      const existingIds = new Set(order.items.map((item) => item.id));
      const suppliedIds = items.map((item) => item.id).filter(Boolean);
      const invalidIds = suppliedIds.filter((itemId) => !existingIds.has(itemId));
      if (invalidIds.length) throw new CommercialRuleError('INVALID_ORDER_ITEM', 'One or more edited lines do not belong to this order');
      const removedIds = order.items.map((item) => item.id).filter((itemId) => !suppliedIds.includes(itemId));
      if (removedIds.length) {
        const referenced = await tx.challanItem.count({ where: { orderItemId: { in: removedIds } } });
        if (referenced > 0) throw new CommercialRuleError('HISTORICAL_LINE_LOCKED', 'A line referenced by a plant challan cannot be removed');
        await tx.orderItem.deleteMany({ where: { id: { in: removedIds }, orderId: id } });
      }

      for (let index = 0; index < pricing.items.length; index += 1) {
        const item = pricing.items[index];
        const input = items[index];
        const override = pricing.overrideDetails.find((entry) => entry.line === index + 1 && ['CUSTOM_ITEM', 'PRICE_OVERRIDE'].includes(entry.kind));
        const data = {
          serviceId: item.serviceId || null,
          serviceName: item.serviceName,
          garmentType: item.garmentType || '',
          variant: item.variant || null,
          quantity: item.quantity,
          baseUnitPrice: item.baseUnitPrice,
          catalogUnitPrice: item.baseUnitPrice,
          unitPrice: item.unitPrice,
          lineDiscountType: item.lineDiscountType,
          lineDiscountValue: item.lineDiscountValue || 0,
          lineDiscountAmount: item.lineDiscountAmount || 0,
          subtotal: item.subtotal,
          upcharges: item.upcharges?.length ? JSON.stringify(item.upcharges) : null,
          notes: item.notes || null,
          priceSource: override?.kind || 'CATALOG',
          priceOverrideReason: override?.reason || null,
          priceOverriddenById: override ? req.staff?.id || null : null,
          pricingSnapshot: {
            catalogUnitPrice: item.baseUnitPrice,
            unitPrice: item.unitPrice,
            lineDiscountType: item.lineDiscountType,
            lineDiscountValue: item.lineDiscountValue,
            lineDiscountAmount: item.lineDiscountAmount,
            upcharges: item.upcharges,
          },
        };
        if (input.id) await tx.orderItem.update({ where: { id: input.id }, data });
        else await tx.orderItem.create({ data: { ...data, orderId: id } });
      }

      const effectivePaid = settledAmount;
      const paymentStatus = effectivePaid >= totalAmount ? 'PAID' : effectivePaid > 0 ? 'PARTIAL' : 'UNPAID';
      const beforeSummary = {
        version: order.version,
        subtotal: order.subtotal,
        discount: order.discount,
        totalAmount: order.totalAmount,
        itemCount: order.items.length,
        pieces: order.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
      };
      const afterSummary = {
        version: order.version + 1,
        subtotal: pricing.subtotal,
        discount: pricing.discount,
        totalAmount,
        itemCount: pricing.items.length,
        pieces: pricing.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
      };

      await tx.order.update({
        where: { id },
        data: {
          subtotal: pricing.subtotal,
          discount: pricing.discount,
          discountReason: pricing.discount > 0 ? pricing.commercialReason || reason : null,
          discountApprovedById: pricing.discount > 0 ? req.staff?.id || null : null,
          totalAmount,
          paymentStatus,
          version: { increment: 1 },
          pricingSnapshot: {
            resolvedAt: new Date().toISOString(),
            source: 'CRM_CATALOG_REPRICE',
            reason,
            overrides: pricing.overrideDetails,
            retainedCouponDiscount: Number(order.couponDiscount || 0),
            retainedLoyaltyDiscount: Number(order.loyaltyDiscount || 0),
            totalAmount,
            orderDiscount: pricing.discountInput,
          },
          deliveryDate: Object.prototype.hasOwnProperty.call(parsed.data, 'deliveryDate') ? deliveryDate : order.deliveryDate,
          notes: Object.prototype.hasOwnProperty.call(parsed.data, 'notes') ? notes : order.notes,
        },
      });
      await syncOrderGarmentUnits(tx, id, { voidReason: reason });
      await refreshOrderInvoice(tx, id, req.staff?.id, reason);
      await tx.orderStage.create({
        data: {
          orderId: id,
          stage: 'ORDER_EDITED',
          notes: `[ORDER_EDIT] ${reason}. Total ${Number(order.totalAmount).toFixed(2)} -> ${totalAmount.toFixed(2)}`,
          changedById: req.staff?.id || null,
        },
      });
      await writeAuditEvent(tx, {
        actorType: 'staff', actorId: req.staff?.id, actorName: req.staff?.name,
        action: 'ORDER_EDITED', resource: 'order', resourceId: id,
        description: `Order ${order.orderNumber} edited: Rs ${Number(order.totalAmount).toFixed(2)} -> Rs ${totalAmount.toFixed(2)}`,
        metadata: { orderNumber: order.orderNumber, reason, before: beforeSummary, after: afterSummary, discountInput: pricing.discountInput, overrides: pricing.overrideDetails },
        ...getRequestMeta(req),
      });
      await enqueueOutboxEvent(tx, {
        eventType: OUTBOX_EVENT.ORDER_UPDATED,
        aggregateType: 'order',
        aggregateId: id,
        payload: { version: order.version + 1 },
        dedupeKey: `order-updated:${id}:v${order.version + 1}`,
      });

      const updatedOrder = await tx.order.findUnique({
        where: { id },
        include: {
          items: true,
          stages: { orderBy: { createdAt: 'asc' } },
          payments: true,
          customer: { select: { id: true, name: true, phone: true } },
        },
      });
      return { updatedOrder, beforeSummary, afterSummary };
    }, { isolationLevel: 'Serializable' });

    const { updatedOrder, beforeSummary, afterSummary } = transactionResult;
    emitOrderUpdate(updatedOrder.id, { status: updatedOrder.status, orderNumber: updatedOrder.orderNumber, totalAmount: updatedOrder.totalAmount });
    return success(res, { order: updatedOrder, before: beforeSummary, after: afterSummary }, 'Order updated successfully');
  } catch (err) {
    console.error('updateOrder error:', err);
    if (err instanceof CommercialRuleError || err instanceof BillingRuleError || err instanceof GarmentUnitError) {
      if (err.statusCode === 404) return notFound(res, err.message);
      if (err.statusCode === 403) return forbidden(res, err.message);
      if (err.statusCode === 409) return res.status(409).json({ success: false, message: err.message });
      return badRequest(res, err.message);
    }
    if (err?.code === 'P2034') return res.status(409).json({ success: false, message: 'Order changed concurrently; refresh and retry' });
    return error(res, 'Failed to update order');
  }
};

// ── PATCH /api/v1/orders/:id/status ──────────────────────────────────────────
const updateOrderStatus = async (req, res) => {
  const parsed = orderStatusUpdateSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error.issues[0]?.message || 'Invalid status update payload');
  const { status, notes, reasonCode, expectedVersion, effectiveAt } = parsed.data;

  try {
    const [orderWorkflow, orderStatuses] = await Promise.all([
      getOrderWorkflow(),
      getOrderStatuses(),
    ]);
    const orderStatusKeys = orderStatuses.map((item) => item.key);
    if (!orderStatusKeys.includes(status)) return badRequest(res, 'Invalid order status');
    const trimmedNotes = notes?.trim() || '';
    await logOrderActionEvent({
      orderId: req.params.id,
      stage: 'ORDER_STATUS_ATTEMPTED',
      eventType: 'ACTION_ATTEMPTED',
      attemptedStatus: status,
      reasonCode: 'UPDATE_ORDER_STATUS_ATTEMPTED',
      notes: `Status update requested: ${status}`,
      staff: req.staff,
      metadata: {
        action: 'UPDATE_ORDER_STATUS',
        requestedStatus: status,
        expectedVersion: expectedVersion || null,
        effectiveAt: effectiveAt ? effectiveAt.toISOString() : null,
        request: requestMetaForTimeline(req),
      },
    });
    const transactionResult = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${req.params.id} FOR UPDATE`;
      const order = await tx.order.findFirst({
        where: { id: req.params.id, ...ORDER_ONLY_WHERE },
        include: {
          items: { select: { id: true } },
          walletTxns: { select: { id: true } },
          financialAdjustments: { where: { status: 'POSTED' }, select: { id: true, kind: true, amount: true } },
        },
      });
      if (!order) throw new CommercialRuleError('ORDER_NOT_FOUND', 'Order not found', 404);
      if (expectedVersion && order.version !== expectedVersion) {
        throw new CommercialRuleError('STALE_ORDER_VERSION', 'This order changed after it was opened. Refresh before changing status.', 409);
      }
      if (order.status === 'RETURNED') throw new CommercialRuleError('RETURNED_ORDER_LOCKED', 'This order has been returned and cannot be updated');
      if (order.status === 'SENT_TO_PLANT') throw new CommercialRuleError('PLANT_ORDER_LOCKED', 'This order is at the plant. Receive the challan before changing status');

      const transition = getTransitionContext(order.status, status, orderWorkflow);
      const requiresCorrectionAuthority = ['backward', 'cancel', 'restore'].includes(transition.kind);
      const requiresHighRiskAuthority = transition.kind === 'delivered_correction';
      const requiresReason = ['backward', 'cancel', 'restore', 'delivered_correction'].includes(transition.kind);
      if (transition.kind === 'noop') throw new CommercialRuleError('STATUS_NOOP', 'Order is already in that status');
      if (requiresCorrectionAuthority && !hasCorrectionAuthority(req.staff)) {
        throw new CommercialRuleError('STATUS_AUTHORITY_REQUIRED', 'Only managers or staff with order edit authority can make status corrections', 403);
      }
      if (requiresHighRiskAuthority && !hasHighRiskCorrectionAuthority(req.staff)) {
        throw new CommercialRuleError('HIGH_RISK_AUTHORITY_REQUIRED', 'Only super admins can change a delivered order', 403);
      }
      if (requiresReason && !trimmedNotes) throw new CommercialRuleError('STATUS_REASON_REQUIRED', 'A reason note is required for this status correction');

      const forbiddenTransitions = {
        forbidden_backward: 'That backward status change is not allowed. Use the approved correction steps only.',
        forbidden_forward: 'That status change is not allowed in the current workflow.',
        forbidden_unknown: 'This status combination is not defined in the active workflow.',
        forbidden_cancel: 'This order can no longer be cancelled from its current workflow state.',
        forbidden_cancelled_change: 'Cancelled orders can only be restored back to Pending.',
        forbidden_delivered_cancel: 'Delivered orders cannot be cancelled. Use the return or re-clean flow instead.',
        forbidden_delivered_change: 'Delivered orders are locked from normal workflow changes.',
      };
      if (forbiddenTransitions[transition.kind]) {
        throw new CommercialRuleError('STATUS_TRANSITION_FORBIDDEN', forbiddenTransitions[transition.kind]);
      }
      if (transition.kind === 'cancel') {
        const hasFinancialImpact = Number(order.paidAmount || 0) > 0
          || Number(order.writeOffAmount || 0) > 0
          || order.walletTxns.length > 0
          || order.financialAdjustments.length > 0;
        if (hasFinancialImpact) {
          throw new CommercialRuleError('CANCELLATION_REVERSAL_REQUIRED', 'This order has financial activity. Post refunds or reversals before cancellation.');
        }
        const checkoutAttempt = await tx.razorpayCheckoutAttempt.findFirst({
          where: { orderId: order.id, status: { in: ['CREATING', 'CREATED', 'AUTHORIZED', 'PENDING', 'REVIEW'] } },
          select: { id: true },
        });
        if (checkoutAttempt) {
          throw new CommercialRuleError('CHECKOUT_ATTEMPT_UNRESOLVED', 'An online payment is active or needs review. Check its status before cancelling this order.', 409, { checkoutAttemptId: checkoutAttempt.id });
        }
      }
      if ((orderWorkflow.requiresItems || []).includes(status) && order.items.length === 0) {
        throw new CommercialRuleError('ITEMS_REQUIRED', 'Add garment items before moving this order to processing', 422);
      }

      const canonicalReasonCode = reasonCode || {
        backward: 'WORKFLOW_CORRECTION',
        cancel: 'ORDER_CANCELLATION',
        restore: 'ORDER_RESTORATION',
        delivered_correction: 'DELIVERED_ORDER_CORRECTION',
        forward: 'NORMAL_PROGRESSION',
      }[transition.kind] || 'WORKFLOW_TRANSITION';
      const action = transition.kind === 'backward'
        ? 'ORDER_STATUS_REVERSED'
        : transition.kind === 'cancel'
          ? 'ORDER_CANCELLED'
          : transition.kind === 'restore'
            ? 'ORDER_RESTORED'
            : transition.kind === 'delivered_correction'
              ? 'ORDER_HIGH_RISK_CORRECTION'
              : 'ORDER_STATUS_UPDATED';

      const effectiveDate = effectiveAt || new Date();
      const updated = await tx.order.update({
        where: { id: req.params.id },
        data:  {
          status,
          version: { increment: 1 },
          deliveredAt: status === 'DELIVERED'
            ? effectiveDate
            : transition.kind === 'delivered_correction'
              ? null
              : undefined,
        },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          items:    true,
        },
      });
      await tx.orderStage.create({
        data: {
          orderId:     req.params.id,
          stage:       status,
          eventType:   transition.kind === 'forward' ? 'WORKFLOW_TRANSITION' : 'WORKFLOW_CORRECTION',
          fromStatus:  order.status,
          toStatus:    status,
	          reasonCode:  canonicalReasonCode,
	          notes:       trimmedNotes || null,
	          metadata:    { transitionType: transition.kind, beforeVersion: order.version, afterVersion: order.version + 1, effectiveAt: effectiveAt ? effectiveAt.toISOString() : null },
	          createdAt:   effectiveAt || undefined,
	          changedById: req.staff?.id || null,
	        },
	      });
      await writeAuditEvent(tx, {
        actorType: 'staff', actorId: req.staff?.id, actorName: req.staff?.name,
        action, resource: 'order', resourceId: order.id,
        description: `Order ${order.orderNumber}: ${order.status} -> ${status}`,
        metadata: {
          fromStatus: order.status,
          toStatus: status,
          transitionType: transition.kind,
          reasonCode: canonicalReasonCode,
          reason: trimmedNotes || null,
          beforeVersion: order.version,
          afterVersion: order.version + 1,
        },
        ...getRequestMeta(req),
      });
      const liveStatus = (orderWorkflow.liveStatuses || []).includes(status) && status !== 'RETURNED';
      if (liveStatus) {
        await enqueueOutboxEvent(tx, {
          eventType: OUTBOX_EVENT.ORDER_STATUS,
          aggregateType: 'order',
          aggregateId: order.id,
          payload: { status, push: orderWorkflow.pushNotifications?.[status] || null },
          dedupeKey: `order-status:${order.id}:v${order.version + 1}:${status}`,
        });
      }
      if (status === 'DELIVERED') {
        await enqueueOutboxEvent(tx, {
          eventType: OUTBOX_EVENT.REFERRAL_QUALIFY,
          aggregateType: 'order',
          aggregateId: order.id,
          payload: {},
          dedupeKey: `referral-qualify:${order.id}:delivered`,
        });
      }
      return { updated, transition };
    }, { isolationLevel: 'Serializable' });
    const { updated } = transactionResult;

    await logOrderActionEvent({
      orderId: updated.id,
      stage: 'ORDER_STATUS_SUCCEEDED',
      eventType: 'ACTION_SUCCEEDED',
      attemptedStatus: status,
      reasonCode: 'UPDATE_ORDER_STATUS_SUCCEEDED',
      notes: `Status update completed: ${status}`,
      staff: req.staff,
      metadata: {
        action: 'UPDATE_ORDER_STATUS',
        requestedStatus: status,
        newStatus: updated.status,
        newVersion: updated.version || null,
        request: requestMetaForTimeline(req),
      },
    });

    // Emit real-time update to all CRM SSE subscribers immediately
    emitOrderUpdate(updated.id, { status, orderNumber: updated.orderNumber });

    return success(res, { order: updated }, `Status updated to ${status}`);
  } catch (err) {
    console.error('updateOrderStatus error:', err);
    await logOrderActionFailure({
      orderId: req.params.id,
      stage: 'ORDER_STATUS_FAILED',
      attemptedStatus: status,
      err,
      staff: req.staff,
      metadata: {
        action: 'UPDATE_ORDER_STATUS',
        requestedStatus: status,
        expectedVersion: expectedVersion || null,
        effectiveAt: effectiveAt ? effectiveAt.toISOString() : null,
        request: requestMetaForTimeline(req),
      },
    });
    if (err instanceof CommercialRuleError || err instanceof BillingRuleError) {
      if (err.statusCode === 404) return notFound(res, err.message);
      if (err.statusCode === 403) return forbidden(res, err.message);
      if (err.statusCode === 409) return res.status(409).json({ success: false, message: err.message });
      if (err.statusCode === 422) return res.status(422).json({ success: false, code: err.code, message: err.message });
      return badRequest(res, err.message);
    }
    if (err?.code === 'P2034') return res.status(409).json({ success: false, message: 'Order changed concurrently; refresh and retry' });
    return error(res, 'Failed to update status');
  }
};

// ── DELETE /api/v1/orders/:id ─────────────────────────────────────────────────
const deleteOrder = async (req, res) => {
  try {
    const orderWorkflow = await getOrderWorkflow();
    const deletableStatuses = new Set(orderWorkflow.deletableStatuses || []);
    const archived = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${req.params.id} FOR UPDATE`;
      const order = await tx.order.findFirst({
        where: { id: req.params.id, ...ORDER_ONLY_WHERE },
        include: {
          payments: { select: { id: true } },
          paymentAllocations: { select: { id: true } },
          financialAdjustments: { select: { id: true } },
          challanOrders: { select: { id: true } },
          walletTxns: { select: { id: true } },
        },
      });
      if (!order) throw new CommercialRuleError('ORDER_NOT_FOUND', 'Order not found', 404);
      if (!deletableStatuses.has(order.status)) {
        throw new CommercialRuleError('ORDER_ARCHIVE_FORBIDDEN', `Only ${[...deletableStatuses].join(' or ')} orders can be archived`);
      }
      const hasFinancialEvidence = order.payments.length > 0
        || order.paymentAllocations.length > 0
        || order.financialAdjustments.length > 0
        || order.walletTxns.length > 0;
      if (hasFinancialEvidence || order.challanOrders.length > 0) {
        throw new CommercialRuleError('ORDER_EVIDENCE_LOCKED', 'This order has financial or plant evidence. Use cancellation, refund, or correction workflows.');
      }

      const notes = [
        order.notes || '',
        `[ARCHIVED_NOT_DELETED] ${new Date().toISOString()} by ${req.staff?.name || req.staff?.id || 'staff'}`,
      ].filter(Boolean).join('\n');

      const updated = await tx.order.update({
        where: { id: req.params.id },
        data: {
          status: 'CANCELLED',
          notes,
          version: { increment: 1 },
        },
      });

      await tx.orderStage.create({
        data: {
          orderId: req.params.id,
          stage: 'ARCHIVED_NOT_DELETED',
          eventType: 'ARCHIVE',
          fromStatus: order.status,
          toStatus: 'CANCELLED',
          reasonCode: 'ARCHIVE_REQUEST',
          notes: 'Delete request converted to archive. Order, items, and audit history retained.',
          metadata: { beforeVersion: order.version, afterVersion: order.version + 1 },
          changedById: req.staff?.id || null,
        },
      });

      await writeAuditEvent(tx, {
        actorType: 'staff', actorId: req.staff?.id, actorName: req.staff?.name,
        action: 'ORDER_ARCHIVED_NOT_DELETED', resource: 'order', resourceId: updated.id,
        description: `Order ${updated.orderNumber} archive requested; physical deletion blocked by policy`,
        metadata: { orderNumber: updated.orderNumber, previousStatus: order.status, newStatus: updated.status, beforeVersion: order.version, afterVersion: order.version + 1 },
        ...getRequestMeta(req),
      });

      return updated;
    }, { isolationLevel: 'Serializable' });

    emitOrderUpdate(archived.id, { status: archived.status, orderNumber: archived.orderNumber });
    return success(res, { order: archived }, 'Order archived. No financial or audit records were deleted.');
  } catch (err) {
    if (err instanceof CommercialRuleError || err instanceof GarmentUnitError) {
      if (err.statusCode === 404) return notFound(res, err.message);
      return badRequest(res, err.message);
    }
    return error(res, 'Failed to archive order');
  }
};

// ── PATCH /api/v1/orders/:id/items ───────────────────────────────────────────
// Add garments to an existing order (e.g. app-booked pickup with no items)
const addItemsToOrder = async (req, res) => {
  const parsed = addItemsSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error.issues[0]?.message || 'Invalid order itemization payload');

  try {
    const { id } = req.params;
    const { items, discount = 0, commercialReason, version } = parsed.data;
    const updatedOrder = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${id} FOR UPDATE`;
      const order = await tx.order.findFirst({
        where: { id, ...ORDER_ONLY_WHERE },
        include: { items: { select: { id: true } } },
      });
      if (!order) throw new CommercialRuleError('ORDER_NOT_FOUND', 'Order not found', 404);
      if (order.version !== version) throw new CommercialRuleError('STALE_ORDER_VERSION', 'This order changed after it was opened. Refresh before itemizing.', 409);
      if (order.items.length) throw new CommercialRuleError('ORDER_ALREADY_ITEMIZED', 'This endpoint only itemizes an empty pickup order. Use full order edit for existing lines.');
      if (['DELIVERED', 'CANCELLED', 'RETURNED'].includes(order.status)) {
        throw new CommercialRuleError('ORDER_EDIT_FORBIDDEN', `Cannot itemize a ${order.status.toLowerCase()} order`);
      }
      if (Number(order.paidAmount || 0) > 0 || Number(order.writeOffAmount || 0) > 0) {
        throw new CommercialRuleError('SETTLED_EMPTY_ORDER', 'A settled empty order must be corrected before itemization');
      }

      const pricing = await resolveOrderPricing(tx, {
        items,
        customerId: order.customerId,
        discount,
        commercialReason,
        staff: req.staff,
      });
      for (let index = 0; index < pricing.items.length; index += 1) {
        const item = pricing.items[index];
        const override = pricing.overrideDetails.find((entry) => entry.line === index + 1 && ['CUSTOM_ITEM', 'PRICE_OVERRIDE'].includes(entry.kind));
        await tx.orderItem.create({
          data: {
            orderId: id,
            serviceId: item.serviceId || null,
            serviceName: item.serviceName,
            garmentType: item.garmentType || '',
            variant: item.variant || null,
            quantity: item.quantity,
            baseUnitPrice: item.baseUnitPrice,
            catalogUnitPrice: item.baseUnitPrice,
            unitPrice: item.unitPrice,
            lineDiscountType: item.lineDiscountType,
            lineDiscountValue: item.lineDiscountValue || 0,
            lineDiscountAmount: item.lineDiscountAmount || 0,
            subtotal: item.subtotal,
            upcharges: item.upcharges?.length ? JSON.stringify(item.upcharges) : null,
            notes: item.notes || null,
            priceSource: override?.kind || 'CATALOG',
            priceOverrideReason: override?.reason || null,
            priceOverriddenById: override ? req.staff?.id || null : null,
          },
        });
      }
      await tx.order.update({
        where: { id },
        data: {
          subtotal: pricing.subtotal,
          discount: pricing.discount,
          discountReason: pricing.discount > 0 ? pricing.commercialReason : null,
          discountApprovedById: pricing.discount > 0 ? req.staff?.id || null : null,
          totalAmount: pricing.totalAmount,
          paymentStatus: pricing.totalAmount <= 0 ? 'PAID' : 'UNPAID',
          pricingSnapshot: { resolvedAt: new Date().toISOString(), source: 'PICKUP_ITEMIZATION', overrides: pricing.overrideDetails },
          version: { increment: 1 },
        },
      });
      await syncOrderGarmentUnits(tx, id, { voidReason: commercialReason || 'PICKUP_ITEMIZATION' });
      await refreshOrderInvoice(tx, id, req.staff?.id, commercialReason || 'PICKUP_ITEMIZATION');
      const pieceCount = pricing.items.reduce((sum, item) => sum + item.quantity, 0);
      await tx.orderStage.create({
        data: {
          orderId: id,
          stage: 'ORDER_ITEMIZED',
          notes: `${pieceCount} garment(s) itemized. Total Rs ${pricing.totalAmount.toFixed(2)}`,
          changedById: req.staff?.id || null,
        },
      });
      await writeAuditEvent(tx, {
        actorType: 'staff', actorId: req.staff?.id, actorName: req.staff?.name,
        action: 'ORDER_ITEMIZED', resource: 'order', resourceId: id,
        description: `${order.orderNumber} itemized with ${pieceCount} garment(s)`,
        metadata: { orderNumber: order.orderNumber, beforeVersion: version, afterVersion: version + 1, pricing },
        ...getRequestMeta(req),
      });
      return tx.order.findUnique({
        where: { id },
        include: { items: true, stages: { orderBy: { createdAt: 'asc' } }, customer: { select: { id: true, name: true, phone: true } } },
      });
    }, { isolationLevel: 'Serializable' });

    return success(res, { order: updatedOrder }, 'Order itemized successfully');
  } catch (err) {
    console.error('addItemsToOrder error:', err);
    if (err instanceof CommercialRuleError || err instanceof BillingRuleError || err instanceof GarmentUnitError) {
      if (err.statusCode === 404) return notFound(res, err.message);
      if (err.statusCode === 403) return forbidden(res, err.message);
      if (err.statusCode === 409) return res.status(409).json({ success: false, message: err.message });
      return badRequest(res, err.message);
    }
    return error(res, 'Failed to add items');
  }
};

// ── Record Payment ─────────────────────────────────────────────────────────────
const recordPayment = async (req, res) => {
  const parsed = orderPaymentSchema.safeParse(req.body);
  if (!parsed.success) return paymentApiError(res, {
    statusCode: 400,
    code: 'ORDER_PAYMENT_VALIDATION_FAILED',
    message: 'Payment request contains invalid fields.',
    requestId: req.id,
    retryable: false,
    fieldErrors: validationFieldErrors(parsed.error.issues),
  });

  try {
    const { id } = req.params;
    const { amount, walletAmount = 0, method, reference, notes, writeOffAmount = 0, writeOffReason, effectiveAt } = parsed.data;
    const normalizedMethod = amount > 0 ? normalizePaymentMethod(method) : null;
    const corePaymentMethods = await getCorePaymentMethods();
    if (amount > 0 && !corePaymentMethods.includes(normalizedMethod)) {
      return paymentApiError(res, {
        statusCode: 400,
        code: 'ORDER_PAYMENT_METHOD_INVALID',
        message: `Payment method must be one of: ${corePaymentMethods.join(', ')}.`,
        requestId: req.id,
        retryable: false,
        fieldErrors: [{ field: 'method', code: 'INVALID_ENUM_VALUE', message: `Choose one of: ${corePaymentMethods.join(', ')}.` }],
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const before = await tx.order.findFirst({ where: { id, ...ORDER_ONLY_WHERE } });
      if (!before) throw new PaymentRuleError('ORDER_NOT_FOUND', 'Order not found', 404);
      const settlement = await recordOrderSettlement(tx, {
        orderId: id,
        amount,
        walletAmount,
        method: normalizedMethod,
        reference,
        notes,
        writeOffAmount,
	        writeOffReason,
	        staff: req.staff,
	        idempotencyKey: req.idempotencyKey,
	        effectiveAt,
	      });
      const order = await tx.order.findUnique({
        where: { id },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          payments: { orderBy: { createdAt: 'asc' } },
          financialAdjustments: { orderBy: { createdAt: 'asc' } },
        },
      });

      await writeAuditEvent(tx, {
        actorType: 'staff',
        actorId: req.staff?.id,
        actorName: req.staff?.name,
        action: 'PAYMENT_RECORDED',
        resource: 'order',
        resourceId: id,
        description: `Settlement recorded for ${before.orderNumber}`,
        metadata: {
          orderNumber: before.orderNumber,
          paymentIds: settlement.payments.map((payment) => payment.id),
          adjustmentId: settlement.adjustment?.id || null,
          method: normalizedMethod,
          walletAmount,
          reference: reference || null,
          before: {
            paidAmount: before.paidAmount,
            writeOffAmount: before.writeOffAmount,
            paymentStatus: before.paymentStatus,
          },
          after: {
            paidAmount: settlement.paidAmount,
            writeOffAmount: settlement.writeOffAmount,
            paymentStatus: settlement.paymentStatus,
            balanceDue: settlement.balanceDue,
          },
        },
        ...getRequestMeta(req),
      });
      for (const payment of settlement.payments) {
        await enqueueOutboxEvent(tx, {
          eventType: OUTBOX_EVENT.PAYMENT_RECEIVED,
          aggregateType: 'order',
          aggregateId: id,
          payload: { paymentId: payment.id },
          dedupeKey: `payment-received:${payment.id}`,
        });
      }
      if (settlement.paymentStatus === 'PAID') {
        await enqueueOutboxEvent(tx, {
          eventType: OUTBOX_EVENT.REFERRAL_QUALIFY,
          aggregateType: 'order',
          aggregateId: id,
          payload: {},
          dedupeKey: `referral-qualify:${id}:paid-v${order.version}`,
        });
      }

      return { settlement, order };
    }, { isolationLevel: 'Serializable' });

    return success(res, {
      order: result.order,
      payments: result.settlement.payments,
      adjustment: result.settlement.adjustment,
      balanceDue: result.settlement.balanceDue,
    }, 'Payment recorded successfully');
  } catch (err) {
    console.error('recordPayment error:', err);
    if (err instanceof PaymentRuleError) {
      return paymentApiError(res, {
        statusCode: err.statusCode || 400,
        code: err.code || 'ORDER_PAYMENT_REJECTED',
        message: err.message || 'Payment request was rejected.',
        requestId: req.id,
        retryable: false,
        action: err.statusCode === 403 ? 'CONTACT_ADMIN' : undefined,
      });
    }
    if (err instanceof BillingRuleError) return paymentApiError(res, { statusCode: err.statusCode || 400, code: err.code || 'ORDER_PAYMENT_BILLING_REJECTED', message: err.message, requestId: req.id, retryable: false });
    if (err?.code === 'P2034') return paymentApiError(res, { statusCode: 409, code: 'ORDER_PAYMENT_CONCURRENT_CONFLICT', message: 'Payment conflicted with another update; retry using the same idempotency key.', requestId: req.id, retryable: true, action: 'RETRY_SAME_REQUEST' });
    return paymentApiError(res, { code: 'ORDER_PAYMENT_RECORD_FAILED', message: 'Failed to record payment.', requestId: req.id });
  }
};

const refundPayment = async (req, res) => {
  const parsed = orderRefundSchema.safeParse(req.body);
  if (!parsed.success) return paymentApiError(res, {
    statusCode: 400,
    code: 'ORDER_REFUND_VALIDATION_FAILED',
    message: 'Refund request contains invalid fields.',
    requestId: req.id,
    retryable: false,
    fieldErrors: validationFieldErrors(parsed.error.issues),
  });
  try {
    const sourcePayment = await prisma.payment.findFirst({
      where: { id: parsed.data.sourcePaymentId, orderId: req.params.id, kind: 'RECEIPT' },
      select: { id: true, razorpayPaymentId: true },
    });
    if (sourcePayment?.razorpayPaymentId) {
      if (parsed.data.method) return paymentApiError(res, {
        statusCode: 400,
        code: 'RAZORPAY_REFUND_METHOD_NOT_SELECTABLE',
        message: 'Razorpay refunds are returned to the original payment method; do not choose a refund method.',
        requestId: req.id,
        retryable: false,
        action: 'CORRECT_REQUEST',
        fieldErrors: [{ field: 'method', code: 'METHOD_NOT_ALLOWED', message: 'Omit the refund method for Razorpay payments.' }],
      });
      const result = await createRazorpayRefund({
        orderId: req.params.id,
        ...parsed.data,
        staff: req.staff,
        idempotencyKey: req.idempotencyKey,
        requestId: req.id,
      });
      const body = {
        success: true,
        message: result.pending
          ? 'Razorpay is processing the refund; CRM balances update after provider confirmation.'
          : result.failed
            ? 'Razorpay could not process this refund. No CRM refund was posted.'
            : result.alreadyRecorded
              ? 'Razorpay refund is confirmed and recorded.'
              : 'Razorpay refund and CRM credit note posted.',
        data: {
          attempt: serializeRefundAttempt(result.attempt),
          refundPayment: result.refundPayment,
          creditNote: result.creditNote,
          pending: Boolean(result.pending),
          failed: Boolean(result.failed),
          review: Boolean(result.review),
          alreadyRecorded: Boolean(result.alreadyRecorded),
          ...(result.balanceDue !== undefined ? { balanceDue: result.balanceDue } : {}),
        },
      };
      return res.status(result.pending || result.review ? 202 : 200).json(body);
    }
    if (!sourcePayment) return paymentApiError(res, {
      statusCode: 404,
      code: 'REFUND_SOURCE_PAYMENT_NOT_FOUND',
      message: 'Captured source payment not found for this order.',
      requestId: req.id,
      retryable: false,
    });
    const normalizedMethod = parsed.data.method ? normalizePaymentMethod(parsed.data.method) : undefined;
    if (normalizedMethod) {
      const methods = await getCorePaymentMethods();
      if (!methods.includes(normalizedMethod)) return paymentApiError(res, {
        statusCode: 400,
        code: 'REFUND_METHOD_INVALID',
        message: `Refund method must be one of: ${methods.join(', ')}.`,
        requestId: req.id,
        retryable: false,
        fieldErrors: [{ field: 'method', code: 'INVALID_ENUM_VALUE', message: `Choose one of: ${methods.join(', ')}.` }],
      });
    }
    const result = await prisma.$transaction(async (tx) => {
      const refund = await recordOrderRefund(tx, {
        orderId: req.params.id,
        ...parsed.data,
        method: normalizedMethod,
        staff: req.staff,
        idempotencyKey: req.idempotencyKey,
      });
      await writeAuditEvent(tx, {
        actorType: 'staff', actorId: req.staff?.id, actorName: req.staff?.name,
        action: 'ORDER_REFUND_ISSUED', resource: 'payment', resourceId: refund.refundPayment.id,
        description: `${refund.creditNote.creditNoteNumber}: Rs ${Number(refund.refundPayment.amount).toFixed(2)} refunded`,
        metadata: {
          orderId: req.params.id,
          sourcePaymentId: parsed.data.sourcePaymentId,
          refundPaymentId: refund.refundPayment.id,
          creditNoteId: refund.creditNote.id,
          invoiceId: refund.invoice.id,
          method: refund.refundPayment.method,
          reasonCode: parsed.data.reasonCode,
          reason: parsed.data.reason,
          balanceDue: refund.balanceDue,
        },
        ...getRequestMeta(req),
      });
      return refund;
    }, { isolationLevel: 'Serializable' });
    return success(res, result, 'Refund and credit note posted');
  } catch (err) {
    console.error('refundPayment error:', err);
    if (err instanceof PaymentRuleError) {
      return paymentApiError(res, {
        statusCode: err.statusCode || 400,
        code: err.code || 'ORDER_REFUND_REJECTED',
        message: err.message || 'Refund request was rejected.',
        requestId: req.id,
        retryable: false,
        action: err.statusCode === 403 ? 'CONTACT_ADMIN' : undefined,
      });
    }
    if (err?.code === 'P2034') return paymentApiError(res, {
      statusCode: 409,
      code: 'ORDER_REFUND_CONCURRENT_UPDATE',
      message: 'Refund conflicted with another update. Check the current refund status before retrying with the same idempotency key.',
      requestId: req.id,
      retryable: false,
      action: 'CHECK_CURRENT_STATE',
    });
    return paymentApiError(res, { code: 'ORDER_REFUND_FAILED', message: 'Failed to post refund.', requestId: req.id });
  }
};

const reconcileRefundPayment = async (req, res) => {
  try {
    const result = await reconcileRazorpayRefundAttempt({
      orderId: req.params.id,
      attemptId: req.params.attemptId,
      staff: req.staff,
      requestId: req.id,
    });
    const pending = Boolean(result.pending || result.review);
    return res.status(pending ? 202 : 200).json({
      success: true,
      message: pending
        ? 'Refund is not final yet. CRM balances remain unchanged until Razorpay confirms processing.'
        : result.failed
          ? 'Razorpay reports the refund failed. No CRM refund was posted.'
          : 'Razorpay refund status reconciled with CRM.',
      data: {
        attempt: serializeRefundAttempt(result.attempt),
        refundPayment: result.refundPayment || null,
        creditNote: result.creditNote || null,
        pending,
        failed: Boolean(result.failed),
        review: Boolean(result.review),
        alreadyRecorded: Boolean(result.alreadyRecorded),
      },
    });
  } catch (err) {
    console.error('reconcileRefundPayment error:', err);
    if (err instanceof PaymentRuleError) {
      return paymentApiError(res, {
        statusCode: err.statusCode || 400,
        code: err.code || 'RAZORPAY_REFUND_RECONCILIATION_REJECTED',
        message: err.message || 'Refund reconciliation was rejected.',
        requestId: req.id,
        retryable: false,
        action: err.statusCode === 403 ? 'CONTACT_ADMIN' : undefined,
      });
    }
    return paymentApiError(res, {
      statusCode: 503,
      code: 'RAZORPAY_REFUND_STATUS_UNAVAILABLE',
      message: 'Could not verify refund status with Razorpay. CRM balances were not changed; retry the status check later.',
      requestId: req.id,
      retryable: true,
      action: 'RETRY_SAME_REQUEST',
    });
  }
};

const reversePaymentCorrection = async (req, res) => {
  const parsed = orderPaymentReversalSchema.safeParse(req.body);
  if (!parsed.success) return paymentApiError(res, {
    statusCode: 400,
    code: 'ORDER_PAYMENT_REVERSAL_VALIDATION_FAILED',
    message: 'Payment correction request contains invalid fields.',
    requestId: req.id,
    retryable: false,
    fieldErrors: validationFieldErrors(parsed.error.issues),
  });
  try {
    const result = await prisma.$transaction(async (tx) => {
      const before = await tx.order.findFirst({
        where: { id: req.params.id, ...ORDER_ONLY_WHERE },
        select: {
          id: true,
          orderNumber: true,
          paidAmount: true,
          writeOffAmount: true,
          paymentStatus: true,
          version: true,
        },
      });
      if (!before) throw new PaymentRuleError('ORDER_NOT_FOUND', 'Order not found', 404);
      const reversal = await reverseOrderPaymentCorrection(tx, {
        orderId: req.params.id,
        paymentId: req.params.paymentId,
        reason: parsed.data.reason,
        staff: req.staff,
      });
      const order = await tx.order.findUnique({
        where: { id: req.params.id },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          payments: { orderBy: { createdAt: 'asc' } },
          financialAdjustments: { orderBy: { createdAt: 'asc' } },
        },
      });
      await writeAuditEvent(tx, {
        actorType: 'staff',
        actorId: req.staff?.id,
        actorName: req.staff?.name,
        action: 'PAYMENT_ENTRY_VOIDED',
        resource: 'payment',
        resourceId: req.params.paymentId,
        description: `Mistaken payment entry voided for ${before.orderNumber}`,
        metadata: {
          orderId: req.params.id,
          orderNumber: before.orderNumber,
          paymentId: req.params.paymentId,
          reason: parsed.data.reason,
          before: {
            paidAmount: before.paidAmount,
            writeOffAmount: before.writeOffAmount,
            paymentStatus: before.paymentStatus,
          },
          after: {
            paidAmount: reversal.paidAmount,
            writeOffAmount: reversal.writeOffAmount,
            paymentStatus: reversal.paymentStatus,
            balanceDue: reversal.balanceDue,
          },
        },
        ...getRequestMeta(req),
      });
      await enqueueOutboxEvent(tx, {
        eventType: OUTBOX_EVENT.ORDER_UPDATED,
        aggregateType: 'order',
        aggregateId: req.params.id,
        payload: { reason: 'PAYMENT_ENTRY_VOIDED', paymentId: req.params.paymentId },
        dedupeKey: `order-updated:${req.params.id}:payment-reversal:${req.params.paymentId}:v${order.version}`,
      });
      return { reversal, order };
    }, { isolationLevel: 'Serializable' });

    return success(res, {
      order: result.order,
      payment: result.reversal.payment,
      balanceDue: result.reversal.balanceDue,
    }, 'Payment entry voided; order balance restored');
  } catch (err) {
    console.error('reversePaymentCorrection error:', err);
    if (err instanceof PaymentRuleError) {
      return paymentApiError(res, {
        statusCode: err.statusCode || 400,
        code: err.code || 'ORDER_PAYMENT_REVERSAL_REJECTED',
        message: err.message || 'Payment correction was rejected.',
        requestId: req.id,
        retryable: false,
        action: err.statusCode === 403 ? 'CONTACT_ADMIN' : undefined,
      });
    }
    if (err?.code === 'P2034') return paymentApiError(res, { statusCode: 409, code: 'ORDER_PAYMENT_REVERSAL_CONCURRENT_CONFLICT', message: 'Payment correction conflicted with another update; retry using the same idempotency key.', requestId: req.id, retryable: true, action: 'RETRY_SAME_REQUEST' });
    return paymentApiError(res, { code: 'ORDER_PAYMENT_REVERSAL_FAILED', message: 'Failed to void payment entry.', requestId: req.id });
  }
};

// ── POST /api/v1/orders/return ────────────────────────────────────────────────
const { z } = require('zod');
const returnOrderSchema = z.object({
  originalOrderId: z.string().trim().min(1),
  kind: z.enum(['RECLEAN', 'RETURN', 'DAMAGE']).default('RECLEAN'),
  reasonCode: z.string().trim().min(2).max(64),
  reasonNarrative: z.string().trim().max(500).optional().nullable(),
  responsibility: z.enum(['UNDER_REVIEW', 'COMPANY', 'PLANT', 'CUSTOMER']).default('UNDER_REVIEW'),
  disposition: z.enum(['RECLEAN', 'REPAIR', 'REFUND', 'REPLACE', 'RETURN_TO_CUSTOMER']).default('RECLEAN'),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).default('NORMAL'),
  lines: z.array(z.object({
    orderItemId: z.string().trim().min(1),
    quantity: z.coerce.number().int().min(1).max(999),
    garmentUnitIds: z.array(z.string().trim().min(1)).max(999).optional(),
    conditionCode: z.string().trim().max(64).optional().nullable(),
    conditionNotes: z.string().trim().max(500).optional().nullable(),
  }).strict()).min(1).max(200),
}).strict();

const createReturnOrder = async (req, res) => {
  try {
    const parsed = returnOrderSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(res, parsed.error.issues[0]?.message || 'Invalid return order payload');
    const result = await prisma.$transaction(async (tx) => {
      const found = await tx.order.findFirst({
        where: { ...ORDER_ONLY_WHERE, OR: [{ id: parsed.data.originalOrderId }, { orderNumber: parsed.data.originalOrderId }] },
        select: { id: true },
      });
      if (!found) throw new CommercialRuleError('ORIGINAL_ORDER_NOT_FOUND', 'Original order not found', 404);
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${found.id} FOR UPDATE`;
      const original = await tx.order.findFirst({
        where: { id: found.id, ...ORDER_ONLY_WHERE },
        include: { customer: true, items: { include: { garmentUnits: { where: { status: { not: 'VOID' } }, orderBy: { sequence: 'asc' } } } } },
      });
      if (original.isReturn) throw new CommercialRuleError('RETURN_OF_RETURN_FORBIDDEN', 'Return or re-clean orders cannot be returned again');
      if (original.status !== 'DELIVERED') throw new CommercialRuleError('RETURN_NOT_ELIGIBLE', 'Only a delivered order can enter the return or re-clean workflow');
      const existingOpenCase = await tx.returnCase.findFirst({
        where: { originalOrderId: original.id, status: { in: ['OPEN', 'IN_PROGRESS', 'AWAITING_RESOLUTION'] } },
        select: { caseNumber: true },
      });
      if (existingOpenCase) throw new CommercialRuleError('ACTIVE_RETURN_CASE_EXISTS', `An active return case already exists: ${existingOpenCase.caseNumber}`);

      const originalItemById = new Map(original.items.map((item) => [item.id, item]));
      const selectedLines = parsed.data.lines.map((line) => {
        const originalItem = originalItemById.get(line.orderItemId);
        if (!originalItem) throw new CommercialRuleError('INVALID_RETURN_LINE', 'A selected return line does not belong to the original order');
        if (line.quantity > originalItem.quantity) {
          throw new CommercialRuleError('RETURN_QUANTITY_EXCEEDED', `${originalItem.serviceName} return quantity exceeds the delivered quantity`);
        }
        const requestedIds = line.garmentUnitIds || [];
        if (requestedIds.length && requestedIds.length !== line.quantity) {
          throw new CommercialRuleError('RETURN_UNIT_COUNT_MISMATCH', `${originalItem.serviceName} requires one selected garment tag per returned piece`);
        }
        const availableById = new Map(originalItem.garmentUnits.map((unit) => [unit.id, unit]));
        const selectedUnits = requestedIds.length
          ? requestedIds.map((unitId) => availableById.get(unitId))
          : originalItem.garmentUnits.slice(0, line.quantity);
        if (selectedUnits.length !== line.quantity || selectedUnits.some((unit) => !unit)) {
          throw new CommercialRuleError('INVALID_RETURN_UNIT', `${originalItem.serviceName} has invalid or unavailable garment tags`);
        }
        return { ...line, originalItem, selectedUnits };
      });
      const orderNumber = await generateOrderNumber({ isReturn: true, documentType: 'ORDER', client: tx });
      const createdReturn = await tx.order.create({
        data: {
          orderNumber,
          documentType: 'ORDER',
          customerId: original.customerId,
          status: 'PICKED_UP',
          source: 'COUNTER',
          items: {
            create: selectedLines.map(({ originalItem, quantity }) => ({
              serviceId: originalItem.serviceId, serviceName: originalItem.serviceName,
              garmentType: originalItem.garmentType, variant: originalItem.variant, quantity,
              baseUnitPrice: originalItem.baseUnitPrice, catalogUnitPrice: originalItem.catalogUnitPrice,
              unitPrice: 0, subtotal: 0, priceSource: 'NO_CHARGE_REWORK',
              pricingSnapshot: { originalOrderId: original.id, originalOrderItemId: originalItem.id, originalUnitPrice: Number(originalItem.unitPrice || 0) },
            }))
          },
          totalAmount: 0,
          subtotal: 0,
          isReturn: true,
          returnReason: parsed.data.reasonNarrative || parsed.data.reasonCode,
          originalOrderId: original.id,
          paymentStatus: 'PAID',
          notes: `No-charge ${parsed.data.kind.toLowerCase()} linked to ${original.orderNumber}`,
          stages: {
            create: {
              stage: 'RETURN_RECEIVED', eventType: 'RETURN_EVENT', toStatus: 'PICKED_UP',
              reasonCode: parsed.data.reasonCode, notes: parsed.data.reasonNarrative || null,
              changedById: req.staff?.id || null,
            },
          },
        }
      });
      await syncOrderGarmentUnits(tx, createdReturn.id);

      const dueAt = new Date(Date.now() + (parsed.data.priority === 'URGENT' ? 24 : 72) * 60 * 60 * 1000);
      const returnCase = await tx.returnCase.create({
        data: {
          caseNumber: await nextDocumentNumber({ tx, documentType: 'RETURN_CASE', prefix: 'RC-', padding: 6 }),
          customerId: original.customerId,
          originalOrderId: original.id,
          reworkOrderId: createdReturn.id,
          kind: parsed.data.kind,
          status: 'OPEN',
          reasonCode: parsed.data.reasonCode,
          reasonNarrative: parsed.data.reasonNarrative || null,
          responsibility: parsed.data.responsibility,
          disposition: parsed.data.disposition,
          financialResolution: parsed.data.disposition === 'REFUND' ? 'REFUND_PENDING' : 'NO_CHARGE_REWORK',
          priority: parsed.data.priority,
          dueAt,
          createdById: req.staff.id,
          lines: {
            create: selectedLines.map((line) => ({
              originalOrderItemId: line.orderItemId,
              quantity: line.quantity,
              conditionCode: line.conditionCode || null,
              conditionNotes: line.conditionNotes || null,
              disposition: parsed.data.disposition,
              responsibility: parsed.data.responsibility,
              garmentUnits: { create: line.selectedUnits.map((unit) => ({ garmentUnitId: unit.id })) },
            })),
          },
        },
      });

      await tx.garmentUnit.updateMany({
        where: { id: { in: selectedLines.flatMap((line) => line.selectedUnits.map((unit) => unit.id)) } },
        data: { status: 'RETURN_RECEIVED', currentPlantPartnerId: null, version: { increment: 1 } },
      });

      await writeAuditEvent(tx, {
        actorType: 'staff', actorId: req.staff?.id, actorName: req.staff?.name,
        action: 'RETURN_CASE_OPENED', resource: 'return_case', resourceId: returnCase.id,
        description: `${returnCase.caseNumber} opened for delivered order ${original.orderNumber}`,
        metadata: {
          originalOrderId: original.id,
          reworkOrderId: createdReturn.id,
          reasonCode: parsed.data.reasonCode,
          responsibility: parsed.data.responsibility,
          disposition: parsed.data.disposition,
          lines: selectedLines.map((line) => ({ orderItemId: line.orderItemId, quantity: line.quantity })),
          dueAt,
        },
        ...getRequestMeta(req),
      });
      await enqueueOutboxEvent(tx, {
        eventType: OUTBOX_EVENT.ORDER_STATUS,
        aggregateType: 'order', aggregateId: createdReturn.id,
        payload: { status: 'PICKED_UP' },
        dedupeKey: `return-case-order:${returnCase.id}:${createdReturn.id}`,
      });
      return { returnOrder: createdReturn, returnCase };
    }, { isolationLevel: 'Serializable' });

    return success(res, result, `${result.returnCase.caseNumber} created`, 201);
  } catch (err) {
    if (err instanceof CommercialRuleError || err instanceof GarmentUnitError) {
      if (err.statusCode === 404) return notFound(res, err.message);
      return badRequest(res, err.message);
    }
    if (err?.code === 'P2002') return res.status(409).json({ success: false, message: 'An active return case or duplicate return record already exists' });
    console.error('createReturnOrder error:', err);
    return error(res, 'Failed to create return order');
  }
};

module.exports = {
  listOrders,
  getOrderStats,
  getOrder,
  createOrder,
  updateOrder,
  updateOrderStatus,
  previewManualOrderNotification,
  sendManualOrderNotification,
  retryWhatsAppNotification,
  addItemsToOrder,
  deleteOrder,
  recordPayment,
  refundPayment,
  reconcileRefundPayment,
  reversePaymentCorrection,
  createReturnOrder,
};
