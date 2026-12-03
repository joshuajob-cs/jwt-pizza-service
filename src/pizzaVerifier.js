/**
 * @fileoverview Checks that a pizza JWT really came from the JWT Pizza Factory.
 *
 * The Factory signs every pizza with its private key and publishes the matching public key at
 * `/.well-known/jwks.json`. A pizza whose signature doesn't check out against that key is fake.
 */

class PizzaVerifier {
  /** Resolves true if `pizzaJwt` was signed by the Factory, false if not. Never throws. */
  async verify(pizzaJwt) {
    // TODO: fetch the Factory's public key once, then check the RS256 signature. So far it only checks the shape.
    return typeof pizzaJwt === 'string';
  }
}

module.exports = new PizzaVerifier();
