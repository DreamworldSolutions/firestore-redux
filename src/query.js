import * as actions from "./redux/actions.js";
import * as selectors from "./redux/selectors.js";
import forEach from "lodash-es/forEach.js";
import get from "lodash-es/get.js";
import isEmpty from "lodash-es/isEmpty.js";
import map from 'lodash-es/map.js';
import find from 'lodash-es/find.js';
import difference from 'lodash-es/difference.js';
import { retry as reAttempt } from "@lifeomic/attempt";
import queryActionDispatcher, { actionPayload as querytActionPayload} from "./query-action-dispatcher.js";
import snapshotActionDispatcher from "./snapshot-action-dispatcher.js";
import { getAuth } from 'firebase/auth';

import {
  collectionGroup,
  getDocs,
  onSnapshot,
  query as fsQuery,
  where as fsWhere,
  orderBy as fsOrderBy,
  startAt as fsStartAt,
  startAfter as fsStartAfter,
  endAt as fsEndAt,
  endBefore as fsEndBefore,
  limit as fsLimit,
} from "firebase/firestore";
class Query {
  constructor(store, db, pollingConfig, reauthorizePollingConfig, reauthorize) {
    /**
     * A redux store which holds the whole state tree of firestore.
     */
    this.store = store;
    this.db = db;
    this.pollingConfig = pollingConfig;
    this.reauthorizePollingConfig = reauthorizePollingConfig;
    this.reauthorize = reauthorize;
    // `unsubscribe` method returned by firestore onSnapshot.
    this._unsubscribe = undefined;
  }

  /**
   * Reads documents of given collection/subcollection from firestore based on given query criteria.
   *  - Dispatches `FIRESTORE_REDUX_QUERY` redux action.
   *  - Requests query on firestore.
   *    - On success, dispatches `FIRESTORE_REDUX_QUERY_SNAPSHOT` action with `id`, `collection` & `docs` & resolves response promise.
   *    - On failure, dispatches `FIRESTORE_REDUX_QUERY_FAILED` action with `id` & `error` & resolves response promise.
   * @param {String} id Query Id.
   * @param {String} collection Collection / Subcollectin Id.
   * @param {Object} criteria Query criteria. e.g. `{ requesterId, where, orderBy, limit, startAt, endAt, once }`
   */
  query(id, collection, criteria = {}) {
    this.id = id;
    this._collection = collection;
    this._criteria = criteria;
    if (criteria.limit && !this._initialQueryLimit) {
      this._initialQueryLimit = criteria.limit;
    }
    const requesterId = criteria.requesterId;
    this.requesterId = requesterId;
    const where = criteria.where;
    const orderBy = criteria.orderBy;
    const startAt = criteria.startAt;
    const startAfter = criteria.startAfter;
    const endAt = criteria.endAt;
    const endBefore = criteria.endBefore;
    const limit = criteria.limit;
    const once = criteria.once;
    const waitTillSucceed = criteria.waitTillSucceed;

    if (!this._waiting) {
      queryActionDispatcher(
        {
          id,
          collection,
          requesterId,
          where,
          orderBy,
          startAt,
          startAfter,
          endAt,
          endBefore,
          limit,
          once,
          waitTillSucceed,
        },
        this.store
      );

      this.result = new Promise((resolve, reject) => {
        this._resolve = resolve;
        this._reject = reject;
      });

      this.waitTillResultAvailableInState = () => {
        return new Promise((resolve) => {
          let id = setInterval(() => {
            const state = this.store.getState();
            const status = selectors.queryStatus(state, this.id);
            const result = selectors.queryResult(state, this.id);
            if(!isEmpty(result) || status === 'LIVE' || status === 'CLOSED') {
              resolve(result);
              clearInterval(id);
              id = null;
            }
          }, 50);

          setTimeout(() => {
            if(id){
              clearInterval(id);
              resolve([]);
            }
          }, 30000);
        })
      }
    }

    const whereCriteria = this.__getWhereCriteria(where);
    const orderByCriteria = this.__getOrderByCriteria(orderBy);
    const startAtCriteria = this.__getStartAtCriteria(startAt);
    const startAfterCriteria = this.__getStartAfterCriteria(startAfter);
    const endAtCriteria = this.__getEndAtCriteria(endAt);
    const endBeforeCriteria = this.__getEndBeforeCriteria(endBefore);
    const limitCriteria = this.__getLimitCriteria(limit);

    let params = { id, collection };
    params.q = fsQuery(
      collectionGroup(this.db, collection),
      ...whereCriteria,
      ...orderByCriteria,
      ...startAtCriteria,
      ...startAfterCriteria,
      ...endAtCriteria,
      ...endBeforeCriteria,
      ...limitCriteria
    );

    this._firestoreQuery = params.q;

    if (once) {
      this.__queryOnce(params);
    } else {
      this.__queryRealTime(params);
    }

    return new Promise((resolve, reject) => {
      this._retryResolve = resolve;
      this._retryReject = reject;
    });
  }

  /**
   * Waits until the whole result of the query is available in the redux state.
   * When some documents of the collection are already read by another live query, first answer of firestore
   * may hold only those documents. So `result` & `waitTillResultAvailableInState` can resolve with a partial
   * result. This method waits for the answer of the server.
   * It doesn't cost any extra read: firestore serves its listener from the running listen of this query.
   * @param {Number} timeout Maximum wait (in milliseconds) for the server, e.g. when the device is offline.
   * @returns {Promise} Resolved with ids of the documents, as available in the state. After `timeout`, or when
   *  the query is cancelled, resolved with the ids available so far. Rejected when the query is failed.
   */
  async waitTillWholeResultAvailableInState(timeout = 30000) {
    await this.result;
    await this.waitTillResultAvailableInState();

    const resultInState = () => selectors.queryResult(this.store.getState(), this.id);
    const status = () => selectors.queryStatus(this.store.getState(), this.id);
    const error = () => selectors.queryError(this.store.getState(), this.id);
    // The server can refuse a query after it's first answer is given from the already read documents.
    if (status() === "FAILED") {
      throw error();
    }
    // One time query is always answered by the server. A cancelled query has no running listen to share.
    if (this._criteria.once || status() !== "LIVE") {
      return resultInState();
    }

    const unsubscribes = [];
    try {
      await new Promise((resolve, reject) => {
        let serverDocIds;
        const check = () => {
          if (status() === "FAILED") {
            reject(error());
            return;
          }
          if (status() !== "LIVE" || (serverDocIds && isEmpty(difference(serverDocIds, resultInState())))) {
            resolve();
          }
        };
        const timeoutId = setTimeout(resolve, timeout);
        unsubscribes.push(
          () => clearTimeout(timeoutId),
          this.store.subscribe(check),
          onSnapshot(this._firestoreQuery, { includeMetadataChanges: true }, (snapshot) => {
            if (!snapshot.metadata.fromCache) {
              serverDocIds = map(snapshot.docs, "id");
              check();
            }
          }, reject)
        );
      });
    } finally {
      forEach(unsubscribes, (unsubscribe) => {
        unsubscribe();
      });
    }
    return resultInState();
  }

  /**
   * - Disconnects firestore query.
   */
  cancel() {
    this.__unsubscribe();
  }

  /**
   * Loads next page documents from firestore.
   * Note: This will work only when `limit` query criteria is given & query is realtime.
   */
  loadNextPage() {
    if (!this._initialQueryLimit) {
      throw new Error("firestore-redux > loadNextPage: Limit criteria is not provided.");
    }
    this.__unsubscribe();
    this._criteria.limit = this._criteria.limit + this._initialQueryLimit;
    this.query(this.id, this._collection, this._criteria);
  }

  /**
   * Retries if query is failed.
   */
  retry() {
    const status = selectors.queryStatus(this.store.getState(), this.id);
    if (status !== "FAILED") {
      return;
    }
    this.query(this.id, this._collection, this._criteria);
  }

  /**
   * Requests one time query to firestore by given query criteria.
   *  - On successfull query, dispatches `FIRESTORE_REDUX_QUERY_SNAPSHOT` action with query Id & docs.
   *  - On failure, dispatches `FIRESTORE_REDUX_QUERY_FAILED` action with error details.
   */
  async __queryOnce({ q, id, collection }) {
    try {
      const snapshot = await getDocs(q);
      let docs = [];
      let i = 0;
      snapshot.forEach((doc) => {
        docs.push({
          id: doc.id,
          data: { ...doc.data() },
          newIndex: i,
          oldIndex: -1,
        });
        i += 1;
      });
      if (
        !this._criteria.waitTillSucceed ||
        (this._criteria.waitTillSucceed && !isEmpty(docs))
      ) {
        this.__dispatchQuerySnapshot({
          id,
          collection,
          docs,
          status: "CLOSED",
          requesterId: this.requesterId,
        });

        const result = map(docs, 'data');
        this._resolve(result);
        if (this._criteria.waitTillSucceed) {
          this._retryResolve(result);
        }
        return;
      }

      if (!this._waiting) {
        this.__retryTillSucceed();
      } else {
        this._retryResolve([]);
      }
    } catch (error) {
      this.__onQueryFailed(error);
    }
  }

  /**
   * Requests real time query to firestore by given query criteria.
   *  - On result update, dispatches `FIRESTORE_REDUX_QUERY_SNAPSHOT` action with query Id & docs.
   *  - On failure, dispatches `FIRESTORE_REDUX_QUERY_FAILED` action with error details.
   */
  __queryRealTime({ q, id, collection }) {
    let queryResolved;
    this._unsubscribe = onSnapshot(
      q,
      async (snapshot) => {
        const docs = [];
        snapshot.docChanges().forEach((change) => {
          if (change.type === "added") {
            docs.push({
              id: change.doc.id,
              data: { ...change.doc.data() },
              newIndex: change.newIndex,
              oldIndex: change.oldIndex,
            });
          }
          if (change.type === "modified") {
            docs.push({
              id: change.doc.id,
              data: { ...change.doc.data() },
              newIndex: change.newIndex,
              oldIndex: change.oldIndex,
            });
          }
          if (change.type === "removed") {
            docs.push({
              id: change.doc.id,
              data: undefined,
              newIndex: change.newIndex,
              oldIndex: change.oldIndex,
            });
          }
        });

        if (
          !this._criteria.waitTillSucceed ||
          (this._criteria.waitTillSucceed && !isEmpty(docs))
        ) {
          this.__dispatchQuerySnapshot({
            id,
            collection,
            docs,
            status: "LIVE",
            requesterId: this.requesterId,
          });
          if (!queryResolved) {
            const result = map(docs, 'data');
            this._resolve(result);
            if (this._criteria.waitTillSucceed) {
              this._retryResolve(result);
            }
            queryResolved = true;
          }
          return;
        }

        if (!this._waiting) {
          this.__retryTillSucceed();
        } else {
          this._retryResolve([]);
        }
      },
      (error) => {
        this.__onQueryFailed(error);
      }
    );
  }

  /**
   * @param {Array} where List of where conditions.
   * @returns List of firestore where methods e.g. [where("firstName", "==", "Nirmal"), where("lastSeen", ">=", 1929939939399)]
   * @private
   */
  __getWhereCriteria(where) {
    let arr = [];
    try {
      Array.isArray(where) &&
        forEach(where, (val) => {
          if (!Array.isArray(val) || val.length !== 3) {
            throw new Error("Invalid where condition provided", where);
          }
          arr.push(fsWhere(get(val, "0"), get(val, "1"), get(val, "2")));
        });
    } catch (err) {
      throw err;
    }
    return arr;
  }

  /**
   * @param {Array} orderBy List of orderBy conditions.
   * @returns List of firestore orderBy methods e.g. [orderBy("firstName", "asc"), orderBy("lastSeen", "desc")]
   * @private
   */
  __getOrderByCriteria(orderBy) {
    let arr = [];
    try {
      Array.isArray(orderBy) &&
        forEach(orderBy, (val) => {
          if (!Array.isArray(val)) {
            throw new Error("Invalid orderBy provided", orderBy);
          }
          arr.push(fsOrderBy(get(val, "0"), get(val, "1")));
        });
    } catch (err) {
      throw err;
    }
    return arr;
  }

  /**
   * @param {Any} startAt
   * @returns {Array} firestore startAt method e.g. [startAt(1000)]
   * @private
   */
  __getStartAtCriteria(startAt) {
    return startAt !== undefined ? [fsStartAt(startAt)] : [];
  }

  /**
   * @param {Any} startAfter
   * @returns {Array} firestore startAfter method e.g. [startAfter(1000)]
   */
  __getStartAfterCriteria(startAfter) {
    return startAfter !== undefined ? [fsStartAfter(startAfter)] : [];
  }

  /**
   * @param {Any} endAt
   * @returns {Array} firestore endAt method e.g. [endAt(1000)]
   * @private
   */
  __getEndAtCriteria(endAt) {
    return endAt !== undefined ? [fsEndAt(endAt)] : [];
  }

  /**
   * @param {Any} endBefore
   * @returns {Array} firestore endBefore method e.g. [endBefore(1000)]
   * @private
   */
  __getEndBeforeCriteria(endBefore) {
    return endBefore !== undefined ? [fsEndBefore(endBefore)] : [];
  }

  /**
   * @param {Number} limit
   * @returns {Array} firestore endBefore method e.g. [limit(1000)]
   * @private
   */
  __getLimitCriteria(limit) {
    return limit !== undefined ? [fsLimit(limit)] : [];
  }

  /**
   * @param {Object} error Error details.
   * @private
   */
  __onQueryFailed(error) {
    this.__unsubscribe();

    if (error.code === 'permission-denied') {
      const auth = getAuth();
      const currentUser = auth.currentUser;
      if (!currentUser && !this._waitingReauthorizedRetry) {
        this.__retryOnReauthorized();
        return;
      }
    }

    if (!this._criteria.waitTillSucceed) {
      this.__dispatchQueryFailed(error);
      this._reject(`${error?.message || error?.code || JSON.stringify(error)} for collection: ${this._collection}, criteria: ${JSON.stringify(this._criteria)}`);
      return;
    }

    if (!this._waiting) {
      this.__retryTillSucceed();
    } else {
      this._retryReject(
        `${error?.message || error?.code || JSON.stringify(error)} after retry for collection: ${this._collection}`
      );
    }
  }

  /**
   * Dispatches `FIRESTORE_REDUX_QUERY_SNAPSHOT` redux action.
   * @private
   */
  __dispatchQuerySnapshot({ id, collection, docs, status, requesterId }) {
    snapshotActionDispatcher(
      { id, collection, docs, status, requesterId },
      this.store
    );
  }

  /**
   * Dispatches `FIRESTORE_REDUX_QUERY_FAILED` redux action.
   * @private
   */
  __dispatchQueryFailed(error) {
    this.store.dispatch(
      actions._queryFailed({
        id: this.id,
        error: { code: error.code, message: error.message },
      })
    );
  }

  /**
   * Retries the query after the user has been reauthorized.
   * Called when the query fails due to a `permission-denied` error while no user is currently
   * authenticated (e.g. session expired). Waits for the app's `reauthorize` callback to resolve, then
   * retries the query with its original criteria.
   * @private
   */
  async __retryOnReauthorized() {
    this._waitingReauthorizedRetry = true;
    try {
      await this.reauthorize();
      await reAttempt(
        () => this.query(this.id, this._collection, this._criteria),
        {
          timeout: this.reauthorizePollingConfig.timeout,
          maxAttempts: this.reauthorizePollingConfig.maxAttempts,
          factor: 2,
          maxDelay: 1000,
        }
      );
    } catch (error) {
      this.__dispatchQueryFailed(error);
      this._reject(`${error?.message || error?.code || JSON.stringify(error)} for collection: ${this._collection}, criteria: ${JSON.stringify(this._criteria)}`);
    }
  }

  /**
   * Retries query till result found.
   * @private
   */
  async __retryTillSucceed() {
    this._waiting = true;
    try {
      await reAttempt(
        () => this.query(this.id, this._collection, this._criteria),
        {
          timeout: this.pollingConfig.timeout,
          maxAttempts: this.pollingConfig.maxAttempts,
          factor: 2,
          maxDelay: 1000,
        }
      );
    } catch (error) {
      console.warn(`Documents not found after retry for collection: ${this._collection}, criteria: ${JSON.stringify(this._criteria)}`);
      this._retryResolve([]);
    }
  }

  /**
   * Unsubscribes firestore query.
   * @private
   */
  __unsubscribe() {
    if(!!find(querytActionPayload, {id: this.id})) {
      return;
    }
    this._unsubscribe && this._unsubscribe();
    this._unsubscribe = undefined;
  }
}

export default Query;
