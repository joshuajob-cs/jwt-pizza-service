/**
 * @fileoverview Checks that a pizza JWT really came from the JWT Pizza Factory.
 *
 * The Factory signs every pizza with its private key and publishes the matching public key at
 * `/.well-known/jwks.json`. A pizza whose signature doesn't check out against that key is fake.
 */
const { createPublicKey } = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('./config.js');
const logger = require('./logger.js');

class PizzaVerifier {
  /** The Factory's public keys by key ID (`kid`), from the last fetch. Empty until the first pizza. */
  keys = new Map();

  /**
   * Resolves true if `pizzaJwt` was signed by the Factory and is the pizza for `expected` ({ orderId, dinerId }),
   * false if not. Never throws; every false is logged with its reason.
   */
  async verify(pizzaJwt, expected) {
    const kid = keyIdOf(pizzaJwt);
    if (!kid) {
      return this.reject('not a JWT');
    }
    // A key we haven't seen may be one the Factory rotated in since the last fetch.
    if (!this.keys.has(kid)) {
      try {
        await this.fetchKeys();
      } catch (error) {
        return this.reject('keys unavailable', error.message);
      }
    }
    const key = this.keys.get(kid);
    if (!key) {
      return this.reject('unknown key', kid);
    }
    let pizza;
    try {
      // Throws if the signature doesn't match. Only RS256 is accepted, so a pizza can't pick a weaker algorithm.
      pizza = jwt.verify(pizzaJwt, key, { algorithms: ['RS256'] });
    } catch (error) {
      return this.reject('bad signature', error.message);
    }
    // A real Factory pizza, but it must also be the one made for this order and this diner.
    const found = { orderId: pizza.order?.id, dinerId: pizza.diner?.id };
    if (found.orderId !== expected.orderId || found.dinerId !== expected.dinerId) {
      return this.reject('wrong order', JSON.stringify({ expected, found }));
    }
    return true;
  }

  /** Logs why a pizza was rejected, then answers false. A warning, not an error: the order route's error line is the one that pages. */
  reject(reason, detail) {
    logger.log('warn', 'verify', { reason, detail });
    return false;
  }

  /** Replaces the saved keys with the Factory's current set. Throws if the Factory can't be reached. */
  async fetchKeys() {
    const res = await fetch(`${config.factory.url}/.well-known/jwks.json`);
    if (!res.ok) {
      throw new Error(`Factory keys unavailable: ${res.status}`);
    }
    const { keys } = await res.json();
    this.keys = new Map(keys.map((jwk) => [jwk.kid, createPublicKey({ key: jwk, format: 'jwk' })]));
  }
}

/** The key ID (`kid`) a pizza's header names, or undefined for anything that isn't a JWT. */
function keyIdOf(pizzaJwt) {
  try {
    return jwt.decode(pizzaJwt, { complete: true })?.header.kid;
  } catch {
    return undefined;
  }
}

module.exports = new PizzaVerifier();
