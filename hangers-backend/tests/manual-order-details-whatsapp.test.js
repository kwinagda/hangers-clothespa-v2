const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/config/database');
const masterData = require('../src/services/masterData.service');
const whatomate = require('../src/services/whatomate.service');

let orderSources = [
  { value: 'COUNTER', label: 'Store / Counter', initialStatus: 'PICKED_UP' },
  { value: 'CUSTOMER_APP', label: 'Customer App', initialStatus: 'PENDING' },
  { value: 'FABKLEAN_IMPORT', label: 'Fabklean Import', initialStatus: 'PICKED_UP', aliases: ['FABKLEAN'] },
];
let sendOrderStatusHandler = async () => true;
masterData.getOrderSources = async () => orderSources;
whatomate.sendOrderStatusMessage = (...args) => sendOrderStatusHandler(...args);

delete require.cache[require.resolve('../src/controllers/orders.controller')];
const { sendManualOrderNotification } = require('../src/controllers/orders.controller');

test('manual order details resends the source creation template and never logs a paused template as sent', async (t) => {
  const original = {
    orderFindFirst: prisma.order.findFirst,
    stageFindFirst: prisma.orderStage.findFirst,
    stageCreate: prisma.orderStage.create,
  };
  t.after(() => {
    prisma.order.findFirst = original.orderFindFirst;
    prisma.orderStage.findFirst = original.stageFindFirst;
    prisma.orderStage.create = original.stageCreate;
  });

  const order = {
    id: 'order-test',
    orderNumber: 'HCS-TEST',
    source: 'COUNTER',
    status: 'READY_FOR_DELIVERY',
    totalAmount: 500,
    paidAmount: 0,
    writeOffAmount: 0,
    customer: { id: 'customer-test', name: 'QA Customer', phone: '9999999999', notifWhatsApp: true },
  };
  const sends = [];
  const stages = [];
  prisma.order.findFirst = async () => order;
  prisma.orderStage.findFirst = async () => null;
  prisma.orderStage.create = async ({ data }) => {
    stages.push(data);
    return data;
  };

  const invoke = async () => {
    const response = {
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await sendManualOrderNotification({
      params: { id: order.id },
      body: { type: 'ORDER_DETAILS' },
      staff: { id: 'staff-test', name: 'QA Staff' },
    }, response);
    return response;
  };

  sendOrderStatusHandler = async (sentOrder, status, options) => {
    sends.push({ sentOrder, status, options });
    return true;
  };
  const sentResponse = await invoke();
  assert.equal(sentResponse.statusCode, 200);
  assert.equal(sends[0].status, 'PICKED_UP', 'store orders reuse their configured creation status template');
  assert.match(sends[0].options.idempotencyKey, /^manual-order-details:order-test:/);
  assert.equal(stages[0].stage, 'WHATSAPP_SENT');
  assert.equal(stages[0].metadata.status, 'PICKED_UP');

  order.source = 'FABKLEAN';
  const aliasResponse = await invoke();
  assert.equal(aliasResponse.statusCode, 200);
  assert.equal(sends[1].status, 'PICKED_UP', 'legacy imported aliases resolve to their configured creation template');

  sendOrderStatusHandler = async () => {
    throw Object.assign(new Error('WhatsApp template is paused; no message was sent'), {
      code: 'TEMPLATE_PAUSED',
      retryable: false,
      templateName: 'hangers_crm_order_received',
    });
  };
  const skippedResponse = await invoke();
  assert.equal(skippedResponse.statusCode, 409);
  assert.equal(stages[2].stage, 'WHATSAPP_SKIPPED');
  assert.equal(stages[2].metadata.outcome, 'SKIPPED');
  assert.equal(stages.filter((stage) => stage.stage === 'WHATSAPP_SENT').length, 2);
});
