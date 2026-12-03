const { generateKeyPairSync } = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('./config.js');

// Stand-ins for the Factory's signing key, and for someone else's. Real RSA keys, so the signature check is real.
const factoryKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const strangerKey = generateKeyPairSync('rsa', { modulusLength: 2048 });

// The order the service just sent: the pizza must be for this order and this diner.
const thisOrder = { orderId: 1, dinerId: 2 };

let pizzaVerifier;
let logSpy;
let fetchMock;

beforeEach(() => {
  // A fresh copy each test: no key left over from the last one, and not the always-true stand-in from trustFactoryPizzas.js.
  jest.resetModules();
  pizzaVerifier = require('./pizzaVerifier.js');
  // The fresh copy brings a fresh logger, without silenceLogging.js's stand-in, so stop it sending (and calling fetch) here.
  logSpy = jest.spyOn(require('./logger.js'), 'log').mockImplementation(() => {});
  fetchMock = serveKeys([publicJwk(factoryKey, 'factory-1')]);
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('a pizza signed with the Factory key is genuine', async () => {
  expect(await pizzaVerifier.verify(pizza(factoryKey, 'factory-1'), thisOrder)).toBe(true);
  expect(logSpy).not.toHaveBeenCalled();
});

test('a pizza signed with another key is fake', async () => {
  expect(await pizzaVerifier.verify(pizza(strangerKey, 'factory-1'), thisOrder)).toBe(false);
  expectReason('bad signature');
});

test('something that is not a JWT is fake', async () => {
  expect(await pizzaVerifier.verify('deadxe6M.not.a-pizza', thisOrder)).toBe(false);
  expect(await pizzaVerifier.verify(undefined, thisOrder)).toBe(false);
  expectReason('not a JWT');
});

test('a genuine pizza for another order is fake', async () => {
  expect(await pizzaVerifier.verify(pizza(factoryKey, 'factory-1', { orderId: 99, dinerId: 2 }), thisOrder)).toBe(false);
  expectReason('wrong order');
});

test('a genuine pizza for another diner is fake', async () => {
  expect(await pizzaVerifier.verify(pizza(factoryKey, 'factory-1', { orderId: 1, dinerId: 99 }), thisOrder)).toBe(false);
  expectReason('wrong order');
});

test('the Factory key is fetched once, then reused', async () => {
  await pizzaVerifier.verify(pizza(factoryKey, 'factory-1'), thisOrder);
  await pizzaVerifier.verify(pizza(factoryKey, 'factory-1'), thisOrder);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe(`${config.factory.url}/.well-known/jwks.json`);
});

test('a pizza naming a new key fetches the keys again (the Factory rotated its key)', async () => {
  await pizzaVerifier.verify(pizza(factoryKey, 'factory-1'), thisOrder);
  const newKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  serveKeys([publicJwk(factoryKey, 'factory-1'), publicJwk(newKey, 'factory-2')]);

  expect(await pizzaVerifier.verify(pizza(newKey, 'factory-2'), thisOrder)).toBe(true);
});

test('a pizza naming a key the Factory does not have is fake', async () => {
  expect(await pizzaVerifier.verify(pizza(strangerKey, 'made-up'), thisOrder)).toBe(false);
  expectReason('unknown key');
});

test('when the Factory key cannot be fetched, the pizza is fake', async () => {
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Factory unreachable'));
  expect(await pizzaVerifier.verify(pizza(factoryKey, 'factory-1'), thisOrder)).toBe(false);
  expectReason('keys unavailable');
});

/** Every rejection logs why, as a warning: the order route's error line pages; this line says which failure it was. */
function expectReason(reason) {
  expect(logSpy).toHaveBeenLastCalledWith('warn', 'verify', expect.objectContaining({ reason }));
}

/** A pizza JWT signed with `keyPair`, its header naming key `kid`, made for `forOrder` — the same shape the Factory sends. */
function pizza(keyPair, kid, forOrder = thisOrder) {
  const payload = { vendor: { id: 'test' }, diner: { id: forOrder.dinerId }, order: { id: forOrder.orderId } };
  return jwt.sign(payload, keyPair.privateKey, { algorithm: 'RS256', keyid: kid });
}

/** The public half of `keyPair` as one JWKS entry. */
function publicJwk(keyPair, kid) {
  return { ...keyPair.publicKey.export({ format: 'jwk' }), kid };
}

/** Stands in for the Factory's /.well-known/jwks.json. Returns the fetch spy. */
function serveKeys(keys) {
  return jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ keys }) });
}
