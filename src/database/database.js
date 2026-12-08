/**
 * @fileoverview The whole data layer: a DB class with one method per database operation. Routers never
 * write SQL themselves; they call these methods.
 *
 * Patterns that repeat in every method:
 *   - Each method opens its own MySQL connection with getConnection() and closes it in `finally`.
 *     There is no connection pool.
 *   - `?` placeholders in SQL are filled from the params array by mysql2, which keeps user input out
 *     of the SQL text. Anything pasted in with `${...}` instead is not protected.
 *   - A single shared instance is created when this file is first required (bottom of file), and that
 *     starts initializeDatabase(). Every method waits for that to finish before querying.
 */
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const config = require('../config.js');
const logger = require('../logger.js');
const { StatusCodeError } = require('../endpointHelper.js');
const { Role } = require('../model/model.js');
const dbModel = require('./dbModel.js');

// getUser compares against this when the email is unknown, so every login costs one bcrypt and the response time can't
// reveal which emails have accounts. Same cost (10) as real hashes; no password matches it.
const dummyHash = bcrypt.hashSync(Math.random().toString(36), 10);

class DB {
  /**
   * Starts creating the database and tables. Every query waits on `tablesReady`; `initialized` waits for the
   * default admin too. They're separate because adding the admin is itself a query: if it waited on a promise that
   * includes itself, startup would hang forever.
   */
  constructor() {
    this.tablesReady = this.initializeDatabase();
    this.initialized = this.tablesReady
      .then((created) => (created ? this.addDefaultAdmin() : undefined))
      .catch((err) => console.error(JSON.stringify({ message: 'Error adding the default admin', exception: err.message })));
  }

  /**
   * All menu items.
   * SQL: SELECT * FROM menu
   * @returns {Promise<Array<{id, title, image, price, description}>>}
   */
  async getMenu() {
    const connection = await this.getConnection();
    try {
      const rows = await this.query(connection, `SELECT * FROM menu`);
      return rows;
    } finally {
      connection.end();
    }
  }

  /**
   * Adds one pizza to the menu.
   * SQL: INSERT INTO menu (title, description, image, price) VALUES (?, ?, ?, ?)
   * @param {{title: string, description: string, image: string, price: number}} item
   * @returns {Promise<object>} the item plus its new `id`
   */
  async addMenuItem(item) {
    const connection = await this.getConnection();
    try {
      const addResult = await this.query(connection, `INSERT INTO menu (title, description, image, price) VALUES (?, ?, ?, ?)`, [item.title, item.description, item.image, item.price]);
      return { ...item, id: addResult.insertId };
    } finally {
      connection.end();
    }
  }

  /**
   * Creates a user with a bcrypt-hashed password and one userRole row per role.
   * SQL: INSERT INTO user (name, email, password) VALUES (?, ?, ?)
   *      INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)   (once per role)
   * For a franchisee role, `role.object` is the franchise *name*, which is looked up to get the objectId.
   * @param {{name: string, email: string, password: string, roles: Array<{role: string, object?: string}>}} user
   * @returns {Promise<object>} the user with its new `id` and `password` removed
   */
  async addUser(user) {
    const connection = await this.getConnection();
    try {
      const hashedPassword = await bcrypt.hash(user.password, 10);

      const userResult = await this.query(connection, `INSERT INTO user (name, email, password) VALUES (?, ?, ?)`, [user.name, user.email, hashedPassword]);
      const userId = userResult.insertId;
      for (const role of user.roles) {
        switch (role.role) {
          case Role.Franchisee: {
            const franchiseId = await this.getID(connection, 'name', role.object, 'franchise');
            await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [userId, role.role, franchiseId]);
            break;
          }
          default: {
            await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [userId, role.role, 0]);
            break;
          }
        }
      }
      return { ...user, id: userId, password: undefined };
    } finally {
      connection.end();
    }
  }

  /**
   * Looks up a user by email, checks the password, and attaches their roles. Used by login.
   * SQL: SELECT * FROM user WHERE email=?
   *      SELECT * FROM userRole WHERE userId=?
   * The password is checked with bcrypt.compare against the stored hash. A missing or empty password is
   * rejected as 'unknown user' — this is the only password-checking path, so it can never be bypassed by
   * omitting the field. An unknown email is still compared against a dummy hash, so it takes as long as a wrong
   * password and login timing can't be used to find which emails exist. Internal re-reads that already trust the caller use getUserById instead.
   * @param {string} email
   * @param {string} [password]
   * @returns {Promise<object>} `{ id, name, email, roles: [{ role, objectId }] }` with password removed
   * @throws {StatusCodeError} 404 'unknown user' when the email doesn't exist or the password is wrong
   */
  async getUser(email, password) {
    const connection = await this.getConnection();
    try {
      const userResult = await this.query(connection, `SELECT * FROM user WHERE email=?`, [email]);
      const user = userResult[0];
      const passwordMatches = password && (await bcrypt.compare(password, user ? user.password : dummyHash));
      if (!user || !passwordMatches) {
        throw new StatusCodeError('unknown user', 404);
      }

      const roleResult = await this.query(connection, `SELECT * FROM userRole WHERE userId=?`, [user.id]);
      const roles = roleResult.map((r) => {
        return { objectId: r.objectId || undefined, role: r.role };
      });

      return { ...user, roles, password: undefined };
    } finally {
      connection.end();
    }
  }

  /**
   * Looks up a user by their id and attaches their roles. The id is a trusted primary key, not a
   * credential, so there is no password check — this is the internal re-read updateUser uses after a
   * change, and it is never reachable from a login. getUser stays the only password-checking path.
   * SQL: SELECT * FROM user WHERE id=?
   *      SELECT * FROM userRole WHERE userId=?
   * @param {number} userId
   * @returns {Promise<object>} `{ id, name, email, roles: [{ role, objectId }] }` with password removed
   * @throws {StatusCodeError} 404 'unknown user' when the id doesn't exist
   */
  async getUserById(userId) {
    const connection = await this.getConnection();
    try {
      const userResult = await this.query(connection, `SELECT * FROM user WHERE id=?`, [userId]);
      const user = userResult[0];
      if (!user) {
        throw new StatusCodeError('unknown user', 404);
      }

      const roleResult = await this.query(connection, `SELECT * FROM userRole WHERE userId=?`, [user.id]);
      const roles = roleResult.map((r) => {
        return { objectId: r.objectId || undefined, role: r.role };
      });

      return { ...user, roles, password: undefined };
    } finally {
      connection.end();
    }
  }

  /**
   * Lists one page of users with their roles, optionally filtered by name. Used by the admin dashboard.
   * SQL: SELECT id, name, email FROM user WHERE name LIKE ? LIMIT ? OFFSET ?; then SELECT role, objectId FROM userRole per user.
   * Never selects the password column. Pages count from 0, like getFranchises.
   * Like getFranchises, it asks for one extra row to learn whether there is a next page (`more`), then trims it off.
   * `*` in the filter becomes SQL's `%` wildcard, like getFranchises. Unlike getFranchises, `%`, `_`, and `\` typed in
   * the filter are escaped first, so they match only themselves; `*` is the one wildcard.
   * Unlike getFranchises, limit and offset go through `?` placeholders, sent as strings (mysql2's execute needs that for LIMIT).
   * @param {number|string} [page] - 0-based; from HTTP it arrives as a string
   * @param {number|string} [limit] - users per page
   * @param {string} [nameFilter] - exact name, or `*` wildcards; `*` alone matches everyone
   * @returns {Promise<[object[], boolean]>} `[[{ id, name, email, roles: [{ role, objectId }] }], more]`
   */
  async getUsers(page = 0, limit = 10, nameFilter = '*') {
    page = Number(page);
    limit = Number(limit);
    const offset = page * limit;
    nameFilter = nameFilter.replace(/[\\%_]/g, '\\$&').replace(/\*/g, '%');

    const connection = await this.getConnection();
    try {
      let users = await this.query(connection, `SELECT id, name, email FROM user WHERE name LIKE ? LIMIT ? OFFSET ?`, [nameFilter, String(limit + 1), String(offset)]);

      const more = users.length > limit;
      if (more) {
        users = users.slice(0, limit);
      }

      for (const user of users) {
        const roleResult = await this.query(connection, `SELECT role, objectId FROM userRole WHERE userId=?`, [user.id]);
        user.roles = roleResult.map((r) => {
          return { objectId: r.objectId || undefined, role: r.role };
        });
      }
      return [users, more];
    } finally {
      connection.end();
    }
  }

  /**
   * Updates whichever of name, email, and password were provided, then re-reads the user.
   * SQL: UPDATE user SET name=?, email=?, password=? WHERE id=? (only the columns that were provided)
   * A password change also deletes every auth row for the user (DELETE FROM auth WHERE userId=?),
   * so all existing tokens stop working; the route then issues a fresh one for the caller.
   * Re-reads by id (not by the email sent), so an update without an email still works.
   * @returns {Promise<object>} the updated user, as getUser returns it
   */
  async updateUser(userId, name, email, password) {
    const connection = await this.getConnection();
    try {
      // Only the column names go in the SQL text; the values travel as params, so they are never logged or run as SQL.
      const columns = [];
      const params = [];
      if (password) {
        columns.push('password=?');
        params.push(await bcrypt.hash(password, 10));
      }
      if (email) {
        columns.push('email=?');
        params.push(email);
      }
      if (name) {
        columns.push('name=?');
        params.push(name);
      }
      if (columns.length > 0) {
        await this.query(connection, `UPDATE user SET ${columns.join(', ')} WHERE id=?`, [...params, userId]);
      }
      // A new password ends every existing session. The route issues a fresh token right after, so the
      // caller stays logged in, but any other token — including one an attacker stole — stops working.
      if (password) {
        await this.query(connection, `DELETE FROM auth WHERE userId=?`, [userId]);
      }
      return this.getUserById(userId);
    } finally {
      connection.end();
    }
  }

  /**
   * Deletes a user, their roles, and their login tokens, in one transaction.
   * SQL: DELETE FROM auth WHERE userId=?
   *      DELETE FROM userRole WHERE userId=?
   *      DELETE FROM user WHERE id=?
   * auth rows must go, or the user's token would keep passing isLoggedIn (auth has no foreign key to user).
   * userRole rows go before the user because userRole.userId is a foreign key to user.
   * Their orders stay: dinerOrder has no foreign key to user, and the order history is worth keeping.
   * @param {number} userId
   * @throws {StatusCodeError} 404 'unknown user' when no user has that id; 500 when the transaction fails
   */
  async deleteUser(userId) {
    const connection = await this.getConnection();
    try {
      await connection.beginTransaction();
      let deleteResult;
      try {
        await this.query(connection, `DELETE FROM auth WHERE userId=?`, [userId]);
        await this.query(connection, `DELETE FROM userRole WHERE userId=?`, [userId]);
        deleteResult = await this.query(connection, `DELETE FROM user WHERE id=?`, [userId]);
        await connection.commit();
      } catch {
        await connection.rollback();
        throw new StatusCodeError('unable to delete user', 500);
      }
      if (deleteResult.affectedRows === 0) {
        throw new StatusCodeError('unknown user', 404);
      }
    } finally {
      connection.end();
    }
  }

  /**
   * Records a token as logged in by storing its signature.
   * SQL: INSERT INTO auth (token, userId) VALUES (?, ?) ON DUPLICATE KEY UPDATE token=token
   * `ON DUPLICATE KEY UPDATE token=token` does nothing if the same token is already there, instead of erroring.
   */
  async loginUser(userId, token) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      await this.query(connection, `INSERT INTO auth (token, userId) VALUES (?, ?) ON DUPLICATE KEY UPDATE token=token`, [token, userId]);
    } finally {
      connection.end();
    }
  }

  /**
   * Is this token still logged in? Called by setAuthUser on every request that carries a token.
   * SQL: SELECT userId FROM auth WHERE token=?
   * @returns {Promise<boolean>}
   */
  async isLoggedIn(token) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      const authResult = await this.query(connection, `SELECT userId FROM auth WHERE token=?`, [token]);
      return authResult.length > 0;
    } finally {
      connection.end();
    }
  }

  /**
   * Logs a token out by deleting its row.
   * SQL: DELETE FROM auth WHERE token=?
   */
  async logoutUser(token) {
    token = this.getTokenSignature(token);
    const connection = await this.getConnection();
    try {
      await this.query(connection, `DELETE FROM auth WHERE token=?`, [token]);
    } finally {
      connection.end();
    }
  }

  /**
   * One page of a diner's orders, each with its items.
   * SQL: SELECT id, franchiseId, storeId, date FROM dinerOrder WHERE dinerId=? LIMIT offset,listPerPage
   *      SELECT id, menuId, description, price FROM orderItem WHERE orderId=?   (once per order)
   * @param {{id: number}} user - the diner (from the token)
   * @param {number} [page=1] - 1-based page number; page size is config.db.listPerPage
   * @returns {Promise<{dinerId: number, orders: object[], page: number}>}
   */
  async getOrders(user, page = 1) {
    const connection = await this.getConnection();
    try {
      const offset = this.getOffset(page, config.db.listPerPage);
      const orders = await this.query(connection, `SELECT id, franchiseId, storeId, date FROM dinerOrder WHERE dinerId=? LIMIT ${offset},${config.db.listPerPage}`, [user.id]);
      for (const order of orders) {
        const items = await this.query(connection, `SELECT id, menuId, description, price FROM orderItem WHERE orderId=?`, [order.id]);
        order.items = items;
      }
      return { dinerId: user.id, orders, page };
    } finally {
      connection.end();
    }
  }

  /**
   * Saves a new order and its items. Called by POST /api/order before the Factory is contacted.
   * SQL: INSERT INTO dinerOrder (dinerId, franchiseId, storeId, date) VALUES (?, ?, ?, now())
   *      SELECT id, title, price FROM menu WHERE id=?   (per item; throws 'No ID found' if the menu item doesn't exist)
   *      INSERT INTO orderItem (orderId, menuId, description, price) VALUES (?, ?, ?, ?)   (per item)
   * Each item's price and description (the pizza's title) are taken from the menu, never from the client. When the
   * client sent a different price, a warn line (type order) records it, since only a tampered request can do that.
   * The returned order carries the menu's items, so the response and the Factory see what was actually charged.
   * @param {{id: number}} user - the diner
   * @param {{franchiseId: number, storeId: number, items: Array<{menuId, description, price}>}} order
   * @returns {Promise<object>} the order plus its new `id`
   */
  async addDinerOrder(user, order) {
    const connection = await this.getConnection();
    try {
      const orderResult = await this.query(connection, `INSERT INTO dinerOrder (dinerId, franchiseId, storeId, date) VALUES (?, ?, ?, now())`, [user.id, order.franchiseId, order.storeId]);
      const orderId = orderResult.insertId;
      const items = [];
      for (const item of order.items) {
        // Price and title come from the menu; the client's copies are ignored, so an edited price can't change what is charged.
        const [menuItem] = await this.query(connection, `SELECT id, title, price FROM menu WHERE id=?`, [item.menuId]);
        if (!menuItem) {
          throw new Error('No ID found');
        }
        if (item.price !== menuItem.price) {
          logger.log('warn', 'order', { dinerId: user.id, menuId: menuItem.id, sentPrice: item.price, menuPrice: menuItem.price });
        }
        await this.query(connection, `INSERT INTO orderItem (orderId, menuId, description, price) VALUES (?, ?, ?, ?)`, [orderId, menuItem.id, menuItem.title, menuItem.price]);
        items.push({ menuId: menuItem.id, description: menuItem.title, price: menuItem.price });
      }
      return { ...order, items, id: orderId };
    } finally {
      connection.end();
    }
  }

  /**
   * Creates a franchise and gives each listed admin the franchisee role for it.
   * SQL: SELECT id, name FROM user WHERE email=?   (per admin; 404 if not found, before anything is inserted)
   *      INSERT INTO franchise (name) VALUES (?)
   *      INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)   (per admin, objectId = franchise id)
   * @param {{name: string, admins: Array<{email: string}>}} franchise
   * @returns {Promise<object>} the franchise with its `id`, and each admin filled in with `id` and `name`
   * @throws {StatusCodeError} 404 when an admin email is not a user
   */
  async createFranchise(franchise) {
    const connection = await this.getConnection();
    try {
      for (const admin of franchise.admins) {
        const adminUser = await this.query(connection, `SELECT id, name FROM user WHERE email=?`, [admin.email]);
        if (adminUser.length === 0) {
          throw new StatusCodeError(`unknown user for franchise admin ${admin.email} provided`, 404);
        }
        admin.id = adminUser[0].id;
        admin.name = adminUser[0].name;
      }

      const franchiseResult = await this.query(connection, `INSERT INTO franchise (name) VALUES (?)`, [franchise.name]);
      franchise.id = franchiseResult.insertId;

      for (const admin of franchise.admins) {
        await this.query(connection, `INSERT INTO userRole (userId, role, objectId) VALUES (?, ?, ?)`, [admin.id, Role.Franchisee, franchise.id]);
      }

      return franchise;
    } finally {
      connection.end();
    }
  }

  /**
   * Deletes a franchise with its stores and franchisee roles, all-or-nothing in one transaction.
   * SQL: DELETE FROM store WHERE franchiseId=?
   *      DELETE FROM userRole WHERE objectId=?
   *      DELETE FROM franchise WHERE id=?
   * Stores go first because store.franchiseId is a foreign key to franchise. If any delete fails, rollback
   * undoes the others.
   * NOTE: `userRole WHERE objectId=?` doesn't check the role, and objectId is only meaningful for franchisees.
   * @throws {StatusCodeError} 500 when the transaction fails
   */
  async deleteFranchise(franchiseId) {
    const connection = await this.getConnection();
    try {
      await connection.beginTransaction();
      try {
        await this.query(connection, `DELETE FROM store WHERE franchiseId=?`, [franchiseId]);
        await this.query(connection, `DELETE FROM userRole WHERE objectId=?`, [franchiseId]);
        await this.query(connection, `DELETE FROM franchise WHERE id=?`, [franchiseId]);
        await connection.commit();
      } catch {
        await connection.rollback();
        throw new StatusCodeError('unable to delete franchise', 500);
      }
    } finally {
      connection.end();
    }
  }

  /**
   * One page of franchises whose name matches a filter, with their stores.
   * SQL: SELECT id, name FROM franchise WHERE name LIKE ? LIMIT limit+1 OFFSET offset
   *   then, for each franchise:
   *   - admin caller:  getFranchise (admins, plus stores with totalRevenue)
   *   - anyone else:   SELECT id, name FROM store WHERE franchiseId=?
   * It asks for one extra row to learn whether there is a next page (`more`), then trims it off.
   * `*` in the filter becomes SQL's `%` wildcard, so `*pizza*` matches names containing "pizza".
   *
   * page and limit are converted to numbers first, because from HTTP they arrive as strings.
   * NOTE: limit and offset are pasted into the SQL string rather than using placeholders.
   * @param {object} [authUser] - req.user, or undefined when not logged in
   * @returns {Promise<[object[], boolean]>} `[franchises, more]`
   */
  async getFranchises(authUser, page = 0, limit = 10, nameFilter = '*') {
    const connection = await this.getConnection();

    page = Number(page);
    limit = Number(limit);
    const offset = page * limit;
    nameFilter = nameFilter.replace(/\*/g, '%');

    try {
      let franchises = await this.query(connection, `SELECT id, name FROM franchise WHERE name LIKE ? LIMIT ${limit + 1} OFFSET ${offset}`, [nameFilter]);

      const more = franchises.length > limit;
      if (more) {
        franchises = franchises.slice(0, limit);
      }

      for (const franchise of franchises) {
        if (authUser?.isRole(Role.Admin)) {
          await this.getFranchise(franchise);
        } else {
          franchise.stores = await this.query(connection, `SELECT id, name FROM store WHERE franchiseId=?`, [franchise.id]);
        }
      }
      return [franchises, more];
    } finally {
      connection.end();
    }
  }

  /**
   * The franchises a user is a franchisee of, fully filled in. Used by the franchise dashboard.
   * SQL: SELECT objectId FROM userRole WHERE role='franchisee' AND userId=?
   *      (stops here and returns [] if there are none, which is the case for a plain diner)
   *      SELECT id, name FROM franchise WHERE id in (...)
   *      getFranchise for each (admins, stores with revenue)
   * Reads roles from the database, not the token, so a franchise created after login still shows up.
   * @returns {Promise<object[]>}
   */
  async getUserFranchises(userId) {
    const connection = await this.getConnection();
    try {
      let franchiseIds = await this.query(connection, `SELECT objectId FROM userRole WHERE role='franchisee' AND userId=?`, [userId]);
      if (franchiseIds.length === 0) {
        return [];
      }

      franchiseIds = franchiseIds.map((v) => v.objectId);
      const franchises = await this.query(connection, `SELECT id, name FROM franchise WHERE id in (${franchiseIds.join(',')})`);
      for (const franchise of franchises) {
        await this.getFranchise(franchise);
      }
      return franchises;
    } finally {
      connection.end();
    }
  }

  /**
   * Fills in a franchise object's `admins` and `stores` (each store with its total revenue). Modifies and
   * returns the object passed in, which only needs an `id`.
   * SQL: SELECT id FROM franchise WHERE id=?  (existence check)
   *      SELECT u.id, u.name, u.email FROM userRole AS ur JOIN user AS u ON u.id=ur.userId WHERE ur.objectId=? AND ur.role='franchisee'
   *      SELECT s.id, s.name, COALESCE(SUM(oi.price), 0) AS totalRevenue FROM dinerOrder AS do JOIN orderItem AS oi ON do.id=oi.orderId RIGHT JOIN store AS s ON s.id=do.storeId WHERE s.franchiseId=? GROUP BY s.id
   * How the revenue query works: join orders to their items, then RIGHT JOIN stores so a store with no orders
   * still appears; SUM adds up item prices per store, and COALESCE turns "no orders" (NULL) into 0.
   * @param {{id: number}} franchise
   * @returns {Promise<object>} the same object, with `admins` and `stores` filled in
   * @throws {StatusCodeError} 404 'franchise not found' when no franchise has this id
   */
  async getFranchise(franchise) {
    const connection = await this.getConnection();
    try {
      const franchiseResult = await this.query(connection, `SELECT id FROM franchise WHERE id=?`, [franchise.id]);
      if (franchiseResult.length === 0) {
        throw new StatusCodeError('franchise not found', 404);
      }

      franchise.admins = await this.query(connection, `SELECT u.id, u.name, u.email FROM userRole AS ur JOIN user AS u ON u.id=ur.userId WHERE ur.objectId=? AND ur.role='franchisee'`, [franchise.id]);

      franchise.stores = await this.query(
        connection,
        `SELECT s.id, s.name, COALESCE(SUM(oi.price), 0) AS totalRevenue FROM dinerOrder AS do JOIN orderItem AS oi ON do.id=oi.orderId RIGHT JOIN store AS s ON s.id=do.storeId WHERE s.franchiseId=? GROUP BY s.id`,
        [franchise.id],
      );

      return franchise;
    } finally {
      connection.end();
    }
  }

  /**
   * Adds a store to a franchise.
   * SQL: INSERT INTO store (franchiseId, name) VALUES (?, ?)
   * @param {number} franchiseId
   * @param {{name: string}} store
   * @returns {Promise<{id: number, franchiseId: number, name: string}>}
   */
  async createStore(franchiseId, store) {
    const connection = await this.getConnection();
    try {
      const insertResult = await this.query(connection, `INSERT INTO store (franchiseId, name) VALUES (?, ?)`, [franchiseId, store.name]);
      return { id: insertResult.insertId, franchiseId, name: store.name };
    } finally {
      connection.end();
    }
  }

  /**
   * Deletes a store. Requiring the franchiseId too means you can't delete another franchise's store by id alone.
   * SQL: DELETE FROM store WHERE franchiseId=? AND id=?
   */
  async deleteStore(franchiseId, storeId) {
    const connection = await this.getConnection();
    try {
      await this.query(connection, `DELETE FROM store WHERE franchiseId=? AND id=?`, [franchiseId, storeId]);
    } finally {
      connection.end();
    }
  }

  /**
   * Rows to skip for a 1-based page: page 1 -> 0, page 2 -> listPerPage, and so on.
   * (`[listPerPage]` is an array, but JavaScript converts a one-element array to its number when multiplying.)
   */
  getOffset(currentPage = 1, listPerPage) {
    return (currentPage - 1) * [listPerPage];
  }

  /**
   * Returns the signature, the third dot-separated part of a JWT (`header.payload.signature`).
   * Only the signature is stored in the auth table: it is unique per token and much shorter than the whole thing.
   * @returns {string} the signature, or '' if the string isn't shaped like a JWT
   */
  getTokenSignature(token) {
    const parts = token.split('.');
    if (parts.length > 2) {
      return parts[2];
    }
    return '';
  }

  /**
   * Runs one SQL statement as a prepared statement (the `?`s are filled from params) and returns just the
   * result: rows for a SELECT, or an info object with `insertId` for an INSERT.
   * Every statement the service runs passes through here, so this is the one place SQL is logged.
   */
  async query(connection, sql, params) {
    // SQL text only: params carry JWTs and password hashes, and the HTTP log already has the values that matter.
    logger.log('info', 'db', { sql });
    const [results] = await connection.execute(sql, params);
    return results;
  }

  /**
   * Finds the id of the row in `table` whose `key` column equals `value`.
   * SQL: SELECT id FROM <table> WHERE <key>=?
   * @throws {Error} 'No ID found' when there is no such row
   */
  async getID(connection, key, value, table) {
    const [rows] = await connection.execute(`SELECT id FROM ${table} WHERE ${key}=?`, [value]);
    if (rows.length > 0) {
      return rows[0].id;
    }
    throw new Error('No ID found');
  }

  /** Waits for initialization, then opens a new connection with the pizza database selected. Callers must end() it. */
  async getConnection() {
    // Make sure the database and tables exist before trying to get a connection.
    await this.tablesReady;
    return this._getConnection();
  }

  /**
   * Opens a raw MySQL connection using config.db.connection.
   * `decimalNumbers: true` makes DECIMAL prices come back as numbers instead of strings.
   * @param {boolean} [setUse=true] - select the pizza database; false during init, before the database exists
   */
  async _getConnection(setUse = true) {
    const connection = await mysql.createConnection({
      host: config.db.connection.host,
      user: config.db.connection.user,
      password: config.db.connection.password,
      connectTimeout: config.db.connection.connectTimeout,
      decimalNumbers: true,
    });
    if (setUse) {
      await connection.query(`USE ${config.db.connection.database}`);
    }
    return connection;
  }

  /**
   * Adds the admin described by config.defaultAdmin (`{ name, email, password }`).
   * With no defaultAdmin in config it adds nobody. The code is public, so a fixed login like a@jwt.com / admin would
   * work on every deployment that forgot to change it; a missing setting has to mean no admin, not a known one.
   */
  async addDefaultAdmin() {
    const admin = config.defaultAdmin;
    if (!admin) {
      console.log('No defaultAdmin in config, so no admin was created');
      return;
    }
    await this.addUser({ ...admin, roles: [{ role: Role.Admin }] });
  }

  /**
   * Runs once at startup: creates the database and tables if needed.
   * Errors are logged, not thrown, so the server still starts. Queries will fail later if MySQL is down.
   * @returns {Promise<boolean>} true when this run created the database (so the constructor adds the default admin)
   */
  async initializeDatabase() {
    try {
      const connection = await this._getConnection(false);
      try {
        const dbExists = await this.checkDatabaseExists(connection);
        console.log(dbExists ? 'Database exists' : 'Database does not exist, creating it');

        await connection.query(`CREATE DATABASE IF NOT EXISTS ${config.db.connection.database}`);
        await connection.query(`USE ${config.db.connection.database}`);

        if (!dbExists) {
          console.log('Successfully created database');
        }

        for (const statement of dbModel.tableCreateStatements) {
          await connection.query(statement);
        }

        return !dbExists;
      } finally {
        connection.end();
      }
    } catch (err) {
      console.error(JSON.stringify({ message: 'Error initializing database', exception: err.message, connection: config.db.connection }));
      return false;
    }
  }

  /**
   * Does the pizza database exist yet?
   * SQL: SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?
   * @returns {Promise<boolean>}
   */
  async checkDatabaseExists(connection) {
    const [rows] = await connection.execute(`SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?`, [config.db.connection.database]);
    return rows.length > 0;
  }
}

/** The one shared DB instance. Requiring this file anywhere gets this same object. */
const db = new DB();
module.exports = { Role, DB: db };
