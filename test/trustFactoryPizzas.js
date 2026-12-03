/**
 * @fileoverview Lets the tests that mock the Factory keep their placeholder pizza ('factory-jwt').
 *
 * Runs before each test file (jest `setupFiles`). Those tests are about orders, metrics, and logs, not signatures,
 * so every pizza counts as genuine. Like silenceLogging.js, it is a plain function, not a jest.spyOn, so the
 * jest.restoreAllMocks() in the route tests' afterEach can't undo it. pizzaVerifier.test.js deletes it to test the real check.
 */
const pizzaVerifier = require('../src/pizzaVerifier.js');

pizzaVerifier.verify = async () => true;
