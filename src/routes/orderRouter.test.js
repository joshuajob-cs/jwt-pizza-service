const request = require('supertest');
const app = require('../service');
const config = require('../config.js');
const pizzaVerifier = require('../pizzaVerifier.js');
const logger = require('../logger.js');
const { randomName, createAdminUser, registerUser } = require('./testHelpers.js');

let adminAuthToken;
let store;

beforeAll(async () => {
  const adminUser = await createAdminUser();
  const loginRes = await request(app).put('/api/auth').send(adminUser);
  adminAuthToken = loginRes.body.token;

  // Orders go to a store made here, never a hard-coded id, so they can't land in another test's store and change its revenue.
  const franchise = { name: randomName(), admins: [{ email: adminUser.email }] };
  const franchiseRes = await request(app).post('/api/franchise').set('Authorization', `Bearer ${adminAuthToken}`).send(franchise);
  const storeRes = await request(app).post(`/api/franchise/${franchiseRes.body.id}/store`).set('Authorization', `Bearer ${adminAuthToken}`).send({ name: randomName() });
  store = storeRes.body;
});

// Put back anything a test replaced (like fetch), even if that test failed partway through.
afterEach(() => {
  jest.restoreAllMocks();
});

test('get menu', async () => {
  const item = newMenuItem();
  await request(app).put('/api/order/menu').set('Authorization', `Bearer ${adminAuthToken}`).send(item);

  const menuRes = await request(app).get('/api/order/menu');
  expect(menuRes.status).toBe(200);
  expect(menuRes.body).toContainEqual({ ...item, id: expect.any(Number) });
});

test('add menu item', async () => {
  const item = newMenuItem();

  const addRes = await request(app).put('/api/order/menu').set('Authorization', `Bearer ${adminAuthToken}`).send(item);
  expect(addRes.status).toBe(200);
  expect(addRes.body).toContainEqual({ ...item, id: expect.any(Number) });
});

test('add menu item fails for a non-admin', async () => {
  const { token: dinerAuthToken } = await registerUser();
  const item = newMenuItem();

  const addRes = await request(app).put('/api/order/menu').set('Authorization', `Bearer ${dinerAuthToken}`).send(item);
  expect(addRes.status).toBe(403);
  expect(addRes.body.message).toBe('unable to add menu item');
});

test('get orders', async () => {
  const { user: diner, token: dinerAuthToken } = await registerUser();
  const menuItem = await addMenuItem();
  const orderReq = orderFor(menuItem);
  mockFactory(true, { jwt: 'factory-jwt', reportUrl: 'factory-report' });
  const orderRes = await request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(orderReq);

  const getRes = await request(app).get('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`);
  expect(getRes.status).toBe(200);
  expect(getRes.body).toEqual({
    dinerId: diner.id,
    orders: [{ id: orderRes.body.order.id, franchiseId: store.franchiseId, storeId: store.id, date: expect.any(String), items: [{ ...orderReq.items[0], id: expect.any(Number) }] }],
    page: 1,
  });
});

test('get orders when there are none', async () => {
  const { user: diner, token: dinerAuthToken } = await registerUser();

  const getRes = await request(app).get('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`);
  expect(getRes.status).toBe(200);
  expect(getRes.body).toEqual({ dinerId: diner.id, orders: [], page: 1 });
});

test('create order', async () => {
  const { user: diner, token: dinerAuthToken } = await registerUser();
  const menuItem = await addMenuItem();
  const orderReq = orderFor(menuItem);

  // Stand in for the Factory: no network call, and a known answer to check against.
  const fetchSpy = mockFactory(true, { jwt: 'factory-jwt', reportUrl: 'factory-report' });
  const orderRes = await request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(orderReq);

  expect(orderRes.status).toBe(200);
  expect(orderRes.body).toEqual({ order: { ...orderReq, id: expect.any(Number) }, jwt: 'factory-jwt', followLinkToEndChaos: 'factory-report' });

  const [url, options] = fetchSpy.mock.calls[0];
  expect(url).toBe(`${config.factory.url}/api/order`);
  expect(JSON.parse(options.body)).toEqual({ diner: { id: diner.id, name: diner.name, email: diner.email }, order: orderRes.body.order });

  // The response alone could be echoed back without saving; reading it back proves it was stored.
  const getRes = await request(app).get('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`);
  expect(getRes.body.orders.map((order) => order.id)).toEqual([orderRes.body.order.id]);
});

test('create order charges the menu price, not the price the client sent', async () => {
  const { user: diner, token: dinerAuthToken } = await registerUser();
  const menuItem = await addMenuItem();
  const tampered = orderFor(menuItem);
  tampered.items[0] = { ...tampered.items[0], price: 0, description: 'free pizza' };

  mockFactory(true, { jwt: 'factory-jwt', reportUrl: 'factory-report' });
  const logSpy = jest.spyOn(logger, 'log');
  const orderRes = await request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(tampered);

  // The order goes through, at the menu's price and title.
  expect(orderRes.status).toBe(200);
  expect(orderRes.body.order).toEqual({ ...orderFor(menuItem), id: expect.any(Number) });
  const getRes = await request(app).get('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`);
  expect(getRes.body.orders[0].items).toEqual([expect.objectContaining({ menuId: menuItem.id, description: menuItem.title, price: menuItem.price })]);

  // The tampering leaves a trace.
  expect(logSpy).toHaveBeenCalledWith('warn', 'order', { dinerId: diner.id, menuId: menuItem.id, sentPrice: 0, menuPrice: menuItem.price });
});

test('create order fails when the factory fails', async () => {
  const { token: dinerAuthToken } = await registerUser();
  const menuItem = await addMenuItem();
  const orderReq = orderFor(menuItem);

  mockFactory(false, { reportUrl: 'factory-report' });
  const orderRes = await request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(orderReq);

  expect(orderRes.status).toBe(500);
  expect(orderRes.body).toEqual({ message: 'Failed to fulfill order at factory', followLinkToEndChaos: 'factory-report' });
});

test('create order fails when the factory pizza is fake', async () => {
  const { user: diner, token: dinerAuthToken } = await registerUser();
  const menuItem = await addMenuItem();
  const orderReq = orderFor(menuItem);

  // The Factory says yes (200), but the pizza fails verification. afterEach puts back the always-true stand-in.
  mockFactory(true, { jwt: 'fake-jwt', reportUrl: 'factory-report' });
  const verifySpy = jest.spyOn(pizzaVerifier, 'verify').mockResolvedValue(false);
  const orderRes = await request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(orderReq);

  // Asked about the pizza it got, and which order and diner that pizza must be for.
  const getRes = await request(app).get('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`);
  expect(verifySpy).toHaveBeenCalledWith('fake-jwt', { orderId: getRes.body.orders[0].id, dinerId: diner.id });
  expect(orderRes.status).toBe(500);
  // The customer never receives the fake pizza, but does get the chaos link.
  expect(orderRes.body).toEqual({ message: 'Failed to fulfill order at factory', followLinkToEndChaos: 'factory-report' });
});

/** A menu item with a unique title, not yet added. */
function newMenuItem() {
  return { title: randomName(), description: 'test pizza', image: 'pizza1.png', price: 0.0042 };
}

/** An order for one of `menuItem` at the store made in beforeAll. */
function orderFor(menuItem) {
  return { franchiseId: store.franchiseId, storeId: store.id, items: [{ menuId: menuItem.id, description: menuItem.title, price: menuItem.price }] };
}

/** Stands in for the Factory: fetch resolves with `ok` and `body` instead of calling the network. Returns the spy. */
function mockFactory(ok, body) {
  return jest.spyOn(global, 'fetch').mockResolvedValue({ ok, json: async () => body });
}

/** Adds a pizza to the menu as the admin. Returns the new menu item with its id. */
async function addMenuItem() {
  const item = newMenuItem();
  const addRes = await request(app).put('/api/order/menu').set('Authorization', `Bearer ${adminAuthToken}`).send(item);
  return addRes.body.find((menuItem) => menuItem.title === item.title);
}
