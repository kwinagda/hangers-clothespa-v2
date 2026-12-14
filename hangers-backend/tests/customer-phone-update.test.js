const test = require('node:test');
const assert = require('node:assert/strict');
const prisma = require('../src/config/database');
const { updateCustomer } = require('../src/controllers/customers.controller');

const makeResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test('CRM phone update validates uniqueness, invalidates sessions, and writes a redacted audit event', async (t) => {
  const originalTransaction = prisma.$transaction;
  const customer = { id: 'customer-1', phone: '9876543211', sessionVersion: 4 };
  const otherCustomer = { id: 'customer-2', phone: '9123456789' };
  const auditEvents = [];
  const activityEvents = [];
  let transactionCalls = 0;

  const tx = {
    customer: {
      async findUnique({ where }) {
        if (where.id) return where.id === customer.id ? { ...customer } : null;
        if (where.phone === customer.phone) return { id: customer.id };
        if (where.phone === otherCustomer.phone) return { id: otherCustomer.id };
        return null;
      },
      async update({ data }) {
        if (data.phone) customer.phone = data.phone;
        if (data.sessionVersion?.increment) customer.sessionVersion += data.sessionVersion.increment;
        return { ...customer };
      },
    },
    activityLog: { async create({ data }) { activityEvents.push(data); return data; } },
    auditLog: { async create({ data }) { auditEvents.push(data); return data; } },
  };

  prisma.$transaction = async (callback) => {
    transactionCalls += 1;
    return callback(tx);
  };
  t.after(async () => {
    prisma.$transaction = originalTransaction;
    await prisma.$disconnect();
  });

  const invalid = makeResponse();
  await updateCustomer({ params: { id: customer.id }, body: { phone: '123' } }, invalid);
  assert.equal(invalid.statusCode, 400);
  assert.equal(transactionCalls, 0);

  const duplicate = makeResponse();
  await updateCustomer({ params: { id: customer.id }, body: { phone: otherCustomer.phone } }, duplicate);
  assert.equal(duplicate.statusCode, 409);
  assert.equal(customer.phone, '9876543211');
  assert.equal(auditEvents.length, 0);

  const updated = makeResponse();
  await updateCustomer({
    params: { id: customer.id },
    body: { phone: '987 654 3210' },
    staff: { id: 'staff-1', name: 'CRM Operator' },
    headers: { 'user-agent': 'customer-phone-test' },
    method: 'PATCH',
    originalUrl: '/api/v1/customers/customer-1',
  }, updated);

  assert.equal(updated.statusCode, 200);
  assert.equal(updated.body.data.customer.phone, '9876543210');
  assert.equal(customer.sessionVersion, 5);
  assert.equal(auditEvents.length, 1);
  assert.equal(activityEvents.length, 1);
  assert.equal(auditEvents[0].action, 'CUSTOMER_PHONE_UPDATED');
  assert.equal(auditEvents[0].metadata.phoneChanged, true);
  assert.equal(auditEvents[0].metadata.customerSessionsInvalidated, true);
  assert.doesNotMatch(JSON.stringify(auditEvents[0].metadata), /9876543210|9876543211/);

  const unchanged = makeResponse();
  await updateCustomer({ params: { id: customer.id }, body: { phone: customer.phone } }, unchanged);
  assert.equal(unchanged.statusCode, 200);
  assert.equal(customer.sessionVersion, 5);
  assert.equal(auditEvents.length, 1);
});
