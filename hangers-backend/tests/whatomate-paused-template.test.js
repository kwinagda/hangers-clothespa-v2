const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const prisma = require('../src/config/database');
const masterData = require('../src/services/masterData.service');

const originalGetWhatsAppTemplates = masterData.getWhatsAppTemplates;
const originalGetOrderStatuses = masterData.getOrderStatuses;
masterData.getWhatsAppTemplates = async () => ({
  orderStatus: {
    READY_FOR_DELIVERY: {
      templateName: 'hangers_crm_order_ready',
      params: ['customerName', 'orderNumber', 'balanceDue'],
      paused: true,
    },
  },
});
masterData.getOrderStatuses = async () => [{ key: 'READY_FOR_DELIVERY', label: 'Ready' }];

const { sendOrderStatusMessage } = require('../src/services/whatomate.service');
const { handleOutboxEvent, OUTBOX_EVENT } = require('../src/services/outbox.service');
const { _internals: notificationQueue } = require('../src/queues/notifications.queue');

test('paused order status templates fail closed instead of reporting a send', async (t) => {
  const original = {
    post: axios.post,
    orderFindUnique: prisma.order.findUnique,
    stageCreate: prisma.orderStage.create,
  };
  let providerCalls = 0;
  const stages = [];
  axios.post = async () => { providerCalls += 1; };
  prisma.order.findUnique = async () => ({
    id: 'order-test',
    orderNumber: 'HCS-TEST',
    status: 'READY_FOR_DELIVERY',
    customer: { id: 'customer-test', name: 'QA Customer', phone: '9999999999', notifWhatsApp: true, notifPush: false },
  });
  prisma.orderStage.create = async ({ data }) => {
    stages.push(data);
    return data;
  };
  t.after(() => {
    axios.post = original.post;
    prisma.order.findUnique = original.orderFindUnique;
    prisma.orderStage.create = original.stageCreate;
    masterData.getWhatsAppTemplates = originalGetWhatsAppTemplates;
    masterData.getOrderStatuses = originalGetOrderStatuses;
  });

  const order = { id: 'order-test', customer: { phone: '9999999999' } };
  await assert.rejects(
    sendOrderStatusMessage(order, 'READY_FOR_DELIVERY'),
    (error) => error.code === 'TEMPLATE_PAUSED'
      && error.retryable === false
      && error.templateName === 'hangers_crm_order_ready',
  );

  await handleOutboxEvent({
    id: 'outbox-test',
    eventType: OUTBOX_EVENT.ORDER_STATUS,
    aggregateId: 'order-test',
    payload: { status: 'READY_FOR_DELIVERY' },
  });
  assert.equal(stages[0].stage, 'WHATSAPP_SKIPPED', 'outbox audit must not record a paused template as sent or failed');

  const queuedResult = await notificationQueue.performNotification('ORDER_STATUS', {
    order: { id: 'order-test', orderNumber: 'HCS-TEST', customer: { phone: '9999999999' } },
    status: 'READY_FOR_DELIVERY',
  }, { throwOnFailure: true });
  assert.equal(queuedResult, false);
  assert.equal(stages[1].stage, 'WHATSAPP_SKIPPED', 'legacy queue audit must record a paused template as skipped');
  assert.equal(providerCalls, 0, 'paused templates must not call Whatomate');
});
