import * as _actions from "./redux/actions.js";
import * as _selectors from "./redux/selectors.js";
import firestoreReducer from "./redux/reducers.js";
import * as _translationActions from "./redux/translation/actions.js";
import * as _translationSelectors from "./redux/translation/selectors.js";
import translationReducer from "./redux/translation/reducers.js";
import Translation from "./translation/translation.js";
import { initializeFirestore } from "firebase/firestore";
import Query from "./query.js";
import GetDocById from "./get-doc-by-id.js";
import SaveDocs from "./save-docs.js";
import DeleteDocs from "./delete-docs.js";
import merge from "lodash-es/merge.js";
import forEach from "lodash-es/forEach.js";
import isEmpty from "lodash-es/isEmpty.js";
import isObject from "lodash-es/isObject.js";
import isArray from "lodash-es/isArray.js";
import cancelQueryActionDispatcher from "./cancel-query-action-dispatcher.js";
class FirestoreRedux {
  constructor() {
    /**
     * A redux store which holds the whole state tree of firestore.
     */
    this.store = undefined;

    /**
     * Holds queries. key is the id of the query, and value is it's instance.
     */
    this._queries = {};

    // Default configuration for wait till read succeed query.
    this._readPollingConfig = { timeout: 30000, maxAttempts: 20 };

    // Default configuration for reauthorize polling.
    this._reauthorizePollingConfig = { timeout: 10000, maxAttempts: 1 };

    /**
     * Translation capability. Translates document content at read time. See
     * wiki/translation/README.md.
     */
    this.translation = new Translation(this);
  }

  /**
   * Initialize library. (Sets store property & adds `firestore` reducer)
   * @param {Object} store Redux Store.
   * @param {Object} firebaseApp Firebase app. It's optional.
   * @param {Object} readPollingConfig. Query polling config.
   * @param {Function} reauthorize Called when a query/getDocById fails with `permission-denied` while
   *   no user is currently authenticated (e.g. session expired). Must return a Promise that resolves
   *   once the app has re-authenticated the user; the failed request is then retried automatically.
   *   Optional - when not provided, `permission-denied` failures are not retried.
   * @param {Object} reauthorizePollingConfig. Retry config for the request retried after `reauthorize`
   *   resolves. Default is `{ timeout: 10000, maxAttempts: 1 }`.
   */
  init({ store, firebaseApp, readPollingConfig, reauthorize = () => {}, reauthorizePollingConfig = {} }) {
    if (!store) {
      throw new Error("firestore-redux : redux store is not provided.");
    }
    this.store = store;
    store.addReducers({ firestore: firestoreReducer, translations: translationReducer });
    this.db = initializeFirestore(firebaseApp, {
      experimentalAutoDetectLongPolling: true,
      experimentalLongPollingOptions: { timeoutSeconds: 25 },
    });
    this.readPollingConfig = merge(this._readPollingConfig, readPollingConfig);
    this.reauthorizePollingConfig = merge(this._reauthorizePollingConfig, reauthorizePollingConfig);
    this.reauthorize = reauthorize;
  }

  /**
   * Reads documents of given collection/subcollection from firestore based on given query criteria.
   *  - Creates unique query Id.
   *  - Creates new instance of Query class.
   *  - trigger `query` method of it & returns that instance.
   * @param {String} collection Collection / Subcollection path.
   * @param {Object} criteria Query criteria. e.g. `{ requesterId, where, orderBy, limit, startAt, endAt, once, waitTillSucceed }`
   * @returns {Object} instance of the Query Class.
   */
  query(collection, criteria) {
    if (!this.store || !this.db) {
      throw new Error("firebase-redux > query : firestore-redux is not initialized yet.");
    }

    if (!collection) {
      throw new Error("firestore-redux > query : collection is not provided");
    }

    const id = (criteria && criteria.id) || selectors.getQueryId({collection, criteria});
    const instance = new Query(this.store, this.db, this.readPollingConfig, this.reauthorizePollingConfig, this.reauthorize);
    this._queries[id] = instance;
    instance.query(id, collection, criteria);
    this._queries[id] = instance;
    return instance;
  }

  /**
   * Reads single document of given collection/subcollection from firestore.
   *  - Creates unique query Id.
   *  - Creates new instance of GetDocById class.
   *  - trigger `getDoc` method of it & returns that instance.
   * @param {String} collectionPath Collection path.
   * @param {String} documentId Document ID.
   * @param {Object} options Options. e.g. {requesterId, once, waitTillSucceed }`
   */
  getDocById(collectionPath, documentId, options) {
    if (!this.store || !this.db) {
      throw new Error("firebase-redux > getDocById : firestore-redux is not initialized yet.");
    }

    if (!collectionPath || !documentId) {
      throw new Error(`firestore-redux > getDocById : Collection Path or document Id is not provided. > ${collectionPath} > ${documentId}`);
    }

    if (!this.__isValidCollectionPath(collectionPath)) {
      throw new Error(`firestore-redux > getDocById > Collection/Subcollection path is not valid. ${collectionPath}`);
    }

    const id = (options && options.id) || selectors.getQueryId({collection: collectionPath, criteria: { documentId, once: options && options.once }});
    const instance = new GetDocById(
      this.store,
      this.db,
      this.readPollingConfig,
      this.reauthorizePollingConfig,
      this.reauthorize
    );
    this._queries[id] = instance;
    instance.getDoc(id, collectionPath, documentId, options);
    this._queries[id] = instance;
    return instance;
  }

  /**
   * Reads count of the documents from the server, without reading the documents. Nothing is stored in redux state.
   * @param {String} collection Collection / Subcollection ID.
   * @param {Object} criteria Query criteria. e.g. `{ where }`
   * @returns {Promise} Resolved with the count, rejected when read is failed.
   */
  getCount(collection, criteria) {
    if (!this.store || !this.db) {
      throw new Error("firebase-redux > getCount : firestore-redux is not initialized yet.");
    }

    if (!collection) {
      throw new Error("firestore-redux > getCount : collection is not provided");
    }

    const instance = new Query(this.store, this.db, this.readPollingConfig, this.reauthorizePollingConfig, this.reauthorize);
    return instance.getCount(collection, criteria);
  }

  /**
   * Saves documents in redux state + remote.
   * @param {String} collectionPath Collection/Subcollection path.
   * @param {Object|Array} docs Single Document or list of documents to be saved.
   * @param {Object} options Save options. e.g. `{ localWrite: true, remoteWrite: true }`
   * @returns {Promise} Promise resolved when saved on firestore, rejected when save fails.
   */
  save(
    collectionPath,
    docs,
    options = { localWrite: true, remoteWrite: true }
  ) {
    if (!this.store || !this.db) {
      throw new Error("firebase-redux > save : firestore-redux is not initialized yet.");
    }

    if (!collectionPath || isEmpty(docs)) {
      throw new Error(`firestore-redux > save : collection path or documents are not provided. ${collectionPath}, ${docs}`);
    }

    if (!this.__isValidCollectionPath(collectionPath)) {
      throw new Error(`firestore-redux > save > Collection/Subcollection path is not valid. ${collectionPath}`);
    }

    if (!isObject(docs)) {
      throw new Error(`firestore-redux > save : provided docs is not valid object or array. ${docs}`);
    }

    const instance = new SaveDocs(this.store, this.db);
    return instance.save(collectionPath, docs, options);
  }

  /**
   * Deletes documents from redux state + remote.
   * @param {String} collectionPath Collection/Subcollection path.
   * @param {String|Array} docIds Single document Id or list of document Ids.
   * @param {Object} options Delete options. e.g. `{ localWrite: true, remoteWrite: true }`
   * @returns {Promise} Promise resolved when deleted from firestore, rejected when delete fails.
   */
  delete(
    collectionPath,
    docIds,
    options = { localWrite: true, remoteWrite: true }
  ) {
    if (!this.store || !this.db) {
      throw new Error("firebase-redux > delete : firestore-redux is not initialized yet.");
    }

    if (!collectionPath || isEmpty(docIds)) {
      throw new Error(`firestore-redux > delete : collection path or document ids are not provided. ${collectionPath}, ${docIds}`);
    }

    if (typeof docIds !== "string" && !isArray(docIds)) {
      throw new Error(`firestore-redux > delete : document ids must be string or array of string. ${docIds}`);
    }

    const instance = new DeleteDocs(this.store, this.db);
    return instance.delete(collectionPath, docIds, options);
  }

  /**
   * Cancels LIVE query by it's id.
   * @param {String} id Query Id.
   */
  cancelQuery(id) {
    const status = _selectors.queryStatus(this.store.getState(), id);
    if (!id || !status || (status !== "LIVE" && status !== "PENDING")) {
      return;
    }
    cancelQueryActionDispatcher({ id }, this.store);
    this.__cancel(id);
  }

  /**
   * Cancels all live queries by requester id.
   * @param {String} requesterId Requester Id.
   */
  cancelQueryByRequester(requesterId) {
    const liveQueries = _selectors.liveQueriesByRequester(this.store.getState(),requesterId);
    // By id, not by requester: the action is debounced, and by then the same requester may have started a new query,
    // which must stay open.
    forEach(liveQueries, (id) => {
      this.__cancel(id);
      cancelQueryActionDispatcher({ id }, this.store);
    });
  }

  /**
   * Unsubscribes firestore query.
   * @param {String} id Query Id.
   * @private
   */
  __cancel(id) {
    if (this._queries[id]) {
      this._queries[id].cancel();
      delete this._queries[id];
    }
  }

  /**
   * @param {String} path Collection/Subcollection path.
   * @returns {Boolean} `true` when given path is valid collection/subcollection path.
   * @private
   */
  __isValidCollectionPath = (path) => {
    return (
      path &&
      !path.startsWith("/") &&
      !path.endsWith("/") &&
      (path.match(/\//g) || []).length % 2 === 0
    );
  };

}

const firestoreRedux = new FirestoreRedux();

// Translation's actions/selectors are namespaced under `translation` so they never shadow the
// existing query/document ones. e.g. `firestoreRedux.selectors.translation.language(state)`.
const _allActions = { ..._actions, translation: _translationActions };
const _allSelectors = { ..._selectors, translation: _translationSelectors };

firestoreRedux.selectors = _allSelectors;
firestoreRedux.actions = _allActions;
export const actions = _allActions;
export const selectors = _allSelectors;
export default firestoreRedux;
