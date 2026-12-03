/**
 * @fileoverview Checks that a pizza JWT really came from the JWT Pizza Factory.
 *
 * The Factory signs every pizza with its private key and publishes the matching public key at
 * `/.well-known/jwks.json`. A pizza whose signature doesn't check out against that key is fake.
 */
const { createPublicKey } = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('./config.js');

class PizzaVerifier {
  /** The Factory's public keys by key ID (`kid`), from the last fetch. Empty until the first pizza. */
  keys = new Map();

  /** Resolves true if `pizzaJwt` was signed by the Factory, false if not. Never throws. */
  async verify(pizzaJwt) {
    try {
      // The header names the key that signed the pizza. Garbage has no header, so decode gives null.
      const kid = jwt.decode(pizzaJwt, { complete: true })?.header.kid;
      if (!kid) {
        return false;
      }
      // A key we haven't seen may be one the Factory rotated in since the last fetch.
      if (!this.keys.has(kid)) {
        await this.fetchKeys();
      }
      const key = this.keys.get(kid);
      if (!key) {
        return false;
      }
      // Throws if the signature doesn't match. Only RS256 is accepted, so a pizza can't pick a weaker algorithm.
      jwt.verify(pizzaJwt, key, { algorithms: ['RS256'] });
      return true;
    } catch {
      // Bad signature, or the keys couldn't be fetched: either way the pizza can't be trusted.
      return false;
    }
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

module.exports = new PizzaVerifier();
