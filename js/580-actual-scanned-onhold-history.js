/*
 * BADOC Hub — Actual Scanned by Riders: persistent OnHold history overlay
 * Version: 2.0.0
 * Load this AFTER actual-scanned.js.
 * This module preserves Ever OnHold history and reads rider attribution from
 * the shared Planning Board Assigned Today cloud ledger.
 */
(function () {
  "use strict";

  const DB_NAME = "BadocHubActualScannedHistoryV1";
  const STORE_NAME = "onhold";
  const DB_VERSION = 2;
  const HISTORY_KEY = "badoc_hold_history_v2"; // existing legacy TN-only history
  const INVALID_DRIVER = /^(?:0+|N\/?A|NONE|NULL|UNKNOWN|UNASSIGNED|-)$/i;
  const ALL_DATES_VALUE = "__ALL_DATES__";
  const UNATTRIBUTED_RIDER_KEY = "UNATTRIBUTED_ONHOLD";
  const STATUS_ALIASES = ["Parcel Status To", "Status To", "TO Status", "To Status", "Status To (Current)", "Status", "Parcel Status", "Delivery Status", "Current Status"];
  // Keep these pickup aliases aligned with badocOnholdPickupBeforeCutoff()
  // so historical capture uses the same fixed 3:00 PM Manila classifier.
  const PICKUP_ALIASES = ["Pick Up Time", "Pickup Time", "First Pick Up Time", "First Pickup Time", "First Pickup DateTime", "At Pick Up Time", "Pickup Date Time", "Pickup Datetime", "Pickup Timestamp", "Scanned Time"];
  const ONHOLD_TIME_ALIASES = ["OnHold Time", "On Hold Time", "OnHold Date Time", "On Hold Date Time", "OnHold Timestamp"];
  const RIDER_ID_ALIASES = ["Driver ID", "Rider ID", "Delivery Driver ID", "Delivery Rider ID", "Last Mile Driver ID", "LM Driver ID", "Scan Driver ID", "Actual Driver ID", "Courier ID"];
  const RIDER_NAME_ALIASES = ["Driver Name", "Rider Name", "Delivery Driver Name", "Delivery Rider Name", "Last Mile Driver Name", "LM Driver Name", "Scan Driver Name", "Actual Driver Name", "Courier Name", "Driver", "Rider"];
  const AT_NUMBER_ALIASES = ["AT Number", "AT No"];

  let dbPromise = null;
  let historyReady = false;
  let historyByKey = new Map();
  let writeChain = Promise.resolve();
  let cloudWriteChain = Promise.resolve();
  let pendingSharedHistoryRows = [];
  const sharedHistoryByKey = new Map();
  let renderQueued = false;
  let lastRenderManilaDayKey = "";
  let baseRender = null;
  let baseGetData = null;

  function norm(value) {
    return String(value ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  }
  function key(value) {
    return norm(value).replace(/[^A-Z0-9]/g, "");
  }
  function compact(value) {
    return String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }
  // Normalise each distinct column name once; headers repeat on every row.
  const compactCache = new Map();
  function compactCached(name) {
    let cached = compactCache.get(name);
    if (cached === undefined) {
      cached = compact(name);
      if (compactCache.size > 5000) compactCache.clear();
      compactCache.set(name, cached);
    }
    return cached;
  }
  function field(row, aliases) {
    const keys = Object.keys(row || {});
    for (const alias of aliases) {
      const wanted = compactCached(alias);
      let found = "";
      for (let i = 0; i < keys.length; i++) {
        const name = keys[i];
        if (compactCached(name) === wanted && String(row[name] ?? "").trim() !== "") { found = name; break; }
      }
      if (found) return String(row[found]).trim();
    }
    return "";
  }
  function trackingNumber(row) {
    try {
      if (typeof window.spxTN === "function") {
        const value = String(window.spxTN(row) || "").trim();
        if (value) return value;
      }
    } catch (_) {}
    return field(row, ["SPX TN", "SLS Tracking Number", "SPX Tracking Number", "Tracking Number", "SPX Tracking No", "AWB"]);
  }
  function manilaDateParts(date) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
    }).formatToParts(date);
    const result = {};
    parts.forEach(part => { if (part.type !== "literal") result[part.type] = part.value; });
    return result;
  }
  function todayManilaKey() {
    const p = manilaDateParts(new Date());
    return `${p.year}-${p.month}-${p.day}`;
  }
  function parseManilaStamp(rawValue) {
    const raw = String(rawValue ?? "").trim();
    if (!raw) return null;
    let match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(AM|PM)?$/i);
    if (match) {
      let hour = Number(match[4]);
      const meridiem = String(match[7] || "").toUpperCase();
      if (meridiem === "AM" && hour === 12) hour = 0;
      else if (meridiem === "PM" && hour < 12) hour += 12;
      return {
        dateKey: `${match[1]}-${String(Number(match[2])).padStart(2, "0")}-${String(Number(match[3])).padStart(2, "0")}`,
        minutes: hour * 60 + Number(match[5]) + Number(match[6] || 0) / 60
      };
    }
    match = raw.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    if (match) {
      let year = Number(match[3]);
      if (year < 100) year += 2000;
      let hour = Number(match[4]);
      const meridiem = String(match[7] || "").toUpperCase();
      if (meridiem === "AM" && hour === 12) hour = 0;
      else if (meridiem === "PM" && hour < 12) hour += 12;
      return {
        dateKey: `${year}-${String(Number(match[1])).padStart(2, "0")}-${String(Number(match[2])).padStart(2, "0")}`,
        minutes: hour * 60 + Number(match[5]) + Number(match[6] || 0) / 60
      };
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    const p = manilaDateParts(parsed);
    return { dateKey: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute || 0) + Number(p.second || 0) / 60 };
  }
  function onholdStatus(row) {
    const status = norm(field(row, STATUS_ALIASES)).replace(/[_-]+/g, " ").replace(/\s+/g, " ");
    if (!status || /(^|\s)(DELIVERING|DELIVERED)$/.test(status)) return false;
    const pickup = parseManilaStamp(field(row, PICKUP_ALIASES));
    return !!pickup && pickup.dateKey === todayManilaKey() && pickup.minutes < 900;
  }
  function explicitOnhold(row) {
    const status = norm(field(row, STATUS_ALIASES)).replace(/[_-]+/g, " ").replace(/\s+/g, " ");
    return ["ONHOLD", "ON HOLD", "LMHUB ONHOLD", "LMHUB ON HOLD"].includes(status);
  }
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error("IndexedDB is unavailable"));
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.createObjectStore(STORE_NAME, { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => reject(request.error || new Error("Could not open OnHold history storage"));
      request.onblocked = () => reject(new Error("OnHold history storage is blocked by another dashboard tab"));
    }).catch(error => {
      dbPromise = null;
      throw error;
    });
    return dbPromise;
  }
  function loadLegacyKeys() {
    try {
      const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      return new Set(Array.isArray(raw) ? raw.map(key).filter(Boolean) : []);
    } catch (_) { return new Set(); }
  }
  function saveLegacyKeys() {
    // Keep the legacy TN-only list in sync for older dashboard modules while
    // preserving the original tracking-number text and avoiding duplicates.
    try {
      const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      const saved = new Map();
      (Array.isArray(raw) ? raw : []).forEach(value => {
        const tn = String(value || "").trim();
        const normalized = key(tn);
        if (normalized && !saved.has(normalized)) saved.set(normalized, tn);
      });
      historyByKey.forEach(record => {
        const tn = String(record?.tn || "").trim();
        const normalized = key(tn);
        if (normalized && !saved.has(normalized)) saved.set(normalized, tn);
      });
      localStorage.setItem(HISTORY_KEY, JSON.stringify([...saved.values()]));
    } catch (error) {
      console.warn("BADOC legacy OnHold history could not be updated:", error);
    }
  }
  function dateKeyFromRaw(rawValue, fallback = "") {
    const raw = String(rawValue ?? "").trim();
    if (!raw) return fallback;
    let match = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (match) return match[1] + "-" + String(Number(match[2])).padStart(2, "0") + "-" + String(Number(match[3])).padStart(2, "0");
    match = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
    if (match) {
      let year = Number(match[3]); if (year < 100) year += 2000;
      const first = Number(match[1]), second = Number(match[2]);
      const month = first > 12 ? second : first, day = first > 12 ? first : second;
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return String(year) + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
      }
    }
    const parsed = parseManilaStamp(raw);
    return parsed?.dateKey || fallback;
  }
  function riderVehicle(riderId, riderName, fallback = "") {
    const roster = typeof ridersData !== "undefined" && Array.isArray(ridersData) ? ridersData : [];
    const matched = roster.find(row =>
      (riderId && key(row["Driver ID"]) === key(riderId)) ||
      (riderName && key(row["Driver Name"]) === key(riderName))
    );
    const rosterVehicle = matched
      ? field(matched, ["Vehicle Type", "Rider Vehicle Type", "Driver Vehicle Type", "Vehicle", "Vehicle Category", "Fleet Type"])
      : "";
    return rosterVehicle || fallback || "";
  }
  function findAssignedTodayLedgerMatch(tn, date) {
    const trackingKey = key(tn);
    const dateKey = dateKeyFromRaw(date, todayManilaKey());
    if (!trackingKey || !dateKey) return null;
    const rows = Array.isArray(window.__badocActualScannedAssignedLedgerRows)
      ? window.__badocActualScannedAssignedLedgerRows : [];
    const sameTrackingNumber = rows.filter(item =>
      key(item?.trackingKey || item?.trackingNumber) === trackingKey
    );
    let matches = sameTrackingNumber.filter(item => String(item?.dateKey || "") === dateKey);
    // A parcel can enter OnHold or receive a later status export after its
    // original Assigned Today date. For those history events, retain the
    // latest saved Planning Board assignment on or before the event date.
    if (!matches.length) {
      const eligible = sameTrackingNumber.filter(item => {
        const assignedDate = String(item?.dateKey || "");
        return assignedDate && assignedDate <= dateKey;
      });
      if (eligible.length) {
        const latestDate = eligible.reduce((latest,item) =>
          String(item.dateKey) > latest ? String(item.dateKey) : latest, "");
        matches = eligible.filter(item => String(item.dateKey) === latestDate);
      }
    }
    if (!matches.length) return null;
    const identities = new Map();
    matches.forEach(item => {
      const id = String(item?.riderId || "").trim();
      const name = String(item?.riderName || "").trim();
      const identity = id ? "ID:" + key(id) : (name ? "NAME:" + key(name) : "");
      if (identity) identities.set(identity, item);
    });
    return identities.size === 1 ? [...identities.values()][0] : null;
  }
  function resolveOnholdAttribution({ tn, row = null, event = null, date = "", actualId = "", actualName = "", hasScanner = false } = {}) {
    const dateKey = dateKeyFromRaw(date, todayManilaKey());
    const eventId = String(event?.riderId || "").trim();
    const eventName = String(event?.riderName || "").trim();
    const rowId = String(actualId || "").trim();
    const rowName = String(actualName || "").trim();
    const directId = eventId || (hasScanner ? rowId : "");
    const directName = eventName || (hasScanner ? rowName : "");
    if (directId || directName) {
      return {
        riderId: directId, riderName: directName || (directId ? "Driver " + directId : ""),
        riderKey: directId ? "ID:" + key(directId) : "NAME:" + key(directName),
        vehicle: event?.vehicle || riderVehicle(directId, directName, ""),
        atNumber: event?.atNumber || field(row, ["AT Number", "AT No"]),
        assignmentDate: "", source: eventId || eventName ? "OnHold event" : "SPX parcel export"
      };
    }
    const assigned = findAssignedTodayLedgerMatch(tn, dateKey);
    if (assigned?.riderId || assigned?.riderName) {
      const riderId = String(assigned.riderId || "").trim();
      const riderName = String(assigned.riderName || "").trim() || (riderId ? "Driver " + riderId : "");
      return {
        riderId, riderName,
        riderKey: riderId ? "ID:" + key(riderId) : "NAME:" + key(riderName),
        vehicle: riderVehicle(riderId, riderName, assigned.vehicle || event?.vehicle || ""),
        atNumber: event?.atNumber || field(row, ["AT Number", "AT No"]),
        assignmentDate: String(assigned.dateKey || dateKey),
        source: "Planning Board Assigned Today cloud ledger"
      };
    }
    return {
      riderId: "", riderName: "Unattributed OnHold", riderKey: "",
      vehicle: event?.vehicle || "", atNumber: event?.atNumber || field(row, ["AT Number", "AT No"]),
      source: "Unattributed OnHold"
    };
  }
  function makeHistoryRecord(row) {
    const tn = trackingNumber(row);
    const tnKey = key(tn);
    if (!tnKey) return null;
    const pickupRaw = field(row, PICKUP_ALIASES);
    const onholdRaw = field(row, ONHOLD_TIME_ALIASES);
    const eventRaw = onholdRaw || pickupRaw;
    const eventStamp = parseManilaStamp(eventRaw);
    const onholdDate = eventStamp?.dateKey || todayManilaKey();
    const historyKey = `${onholdDate}|${tnKey}`;
    const rawId = field(row, RIDER_ID_ALIASES);
    const rawName = field(row, RIDER_NAME_ALIASES);
    const riderId = INVALID_DRIVER.test(rawId) ? "" : rawId;
    const riderName = INVALID_DRIVER.test(rawName) ? "" : rawName;
    return {
      key: historyKey,
      tn,
      onholdDate,
      onholdAt: eventRaw || new Date().toISOString(),
      riderId,
      riderName,
      atNumber: field(row, AT_NUMBER_ALIASES),
      town: field(row, ["Town Name", "Town", "Delivery Town", "Municipality"]),
      vehicle: field(row, ["Vehicle Type", "Rider Vehicle Type", "Driver Vehicle Type"]),
      area: String(row?._area || "").trim().toUpperCase(),
      orderId: field(row, ["Order ID", "Shopee Order SN", "Order SN", "Order Number"]),
      recordedAt: Date.now()
    };
  }
  function collectRows(rows) {
    if (!Array.isArray(rows)) return [];
    const records = [];
    rows.forEach(row => {
      if (!row || typeof row !== "object") return;
      // Keep explicit OnHold history even after the live status changes to
      // Delivered/Delivering. OnHold Time is the strongest event evidence;
      // otherwise use the explicit status or the dashboard's fixed 3 PM rule.
      if (!field(row, ONHOLD_TIME_ALIASES) && !explicitOnhold(row) && !onholdStatus(row)) return;
      const record = makeHistoryRecord(row);
      if (record) records.push(record);
    });
    return records;
  }
  function mergeHistoryRecord(previous, record) {
    if (!previous) return { ...record };
    const previousId = String(previous.riderId || "").trim();
    const incomingId = String(record.riderId || "").trim();
    const idConflict = !!(previousId && incomingId && key(previousId) !== key(incomingId));
    return {
      ...previous,
      key: previous.key || record.key,
      tn: previous.tn || record.tn,
      onholdDate: previous.onholdDate || record.onholdDate,
      onholdAt: previous.onholdAt || record.onholdAt,
      riderId: previousId || incomingId,
      riderName: String(previous.riderName || "").trim() || (!idConflict ? String(record.riderName || "").trim() : ""),
      atNumber: previous.atNumber || record.atNumber,
      town: previous.town || record.town,
      vehicle: previous.vehicle || record.vehicle,
      area: previous.area || record.area,
      orderId: previous.orderId || record.orderId,
      recordedAt: Number(previous.recordedAt || record.recordedAt || 0)
    };
  }
  function setHistoryCloudStatus(message, state = "") {
    window.__badocActualScannedOnholdHistoryCloudState = state || message;
    const node = document.getElementById("actualScannedHistoryCloudStatus");
    if (node) node.textContent = message;
  }
  function queueCloudHistorySync(records) {
    if (!Array.isArray(records) || !records.length) return cloudWriteChain;
    cloudWriteChain = cloudWriteChain.then(async () => {
      const save = window.__badocCloudSaveActualScannedOnholdHistory;
      if (typeof save !== "function") {
        setHistoryCloudStatus("OnHold history: cloud sync is not available yet", "waiting");
        return;
      }
      setHistoryCloudStatus("OnHold history: syncing to shared cloud…", "syncing");
      try {
        const result = await save(records);
        setHistoryCloudStatus("OnHold history: synced to shared cloud · " + Number(result?.historyCount || records.length).toLocaleString() + " events", "synced");
      } catch (error) {
        console.warn("BADOC Actual Scanned OnHold cloud sync failed; local history remains saved:", error);
        setHistoryCloudStatus("OnHold history: cloud sync failed; saved locally and will retry on a later update", "error");
      }
    }).catch(error => console.warn("BADOC OnHold history sync queue:", error));
    return cloudWriteChain;
  }
  function persistRecords(records, options = {}) {
    if (!Array.isArray(records) || !records.length) return Promise.resolve();
    const changed = [];
    records.forEach(record => {
      if (!record?.key || !record?.tn) return;
      const previous = historyByKey.get(record.key);
      const merged = mergeHistoryRecord(previous, record);
      const fields = ["riderId","riderName","atNumber","town","vehicle","area","orderId","onholdAt"];
      const differs = !previous || fields.some(field => String(previous[field] || "") !== String(merged[field] || ""));
      if (differs) {
        historyByKey.set(record.key, merged);
        changed.push(merged);
      }
    });
    if (!changed.length) return Promise.resolve();
    saveLegacyKeys();
    writeChain = writeChain.then(async () => {
      const db = await openDb();
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      changed.forEach(record => store.put(historyByKey.get(record.key) || record));
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error("OnHold history write failed"));
        tx.onabort = () => reject(tx.error || new Error("OnHold history write was aborted"));
      });
    }).catch(error => {
      console.warn("BADOC Actual Scanned OnHold history could not be saved:", error);
    });
    return writeChain.then(async () => {
      window.__badocActualScannedOnholdHistoryRows = [...historyByKey.values()];
      if (options.syncCloud !== false) await queueCloudHistorySync(changed);
    });
  }
  function captureRows(rows) {
    return persistRecords(collectRows(rows));
  }
  // Rendering used to re-scan every parcel row (plus every saved batch) each time.
  // Data changes announce themselves through "badoc:parcel-data-updated", which still
  // forces a full capture; a plain re-render skips it while the input arrays are unchanged.
  let lastCaptureSignature = null;
  function captureSignature() {
    const rows = typeof getParcelCountRows === "function" ? getParcelCountRows() : [];
    const exportRows = Array.isArray(window.__badocOnholdExportRows) ? window.__badocOnholdExportRows : [];
    const batchList = typeof batches !== "undefined" && Array.isArray(batches) ? batches : [];
    return {
      rows, rowsLength: Array.isArray(rows) ? rows.length : -1,
      exportRows, exportLength: exportRows.length,
      batchList, batchLength: batchList.length,
      batchRows: batchList.map(batch => Array.isArray(batch?.rows) ? batch.rows : null),
      lengths: batchList.map(batch => Array.isArray(batch?.rows) ? batch.rows.length : -1)
    };
  }
  function sameCaptureSignature(a, b) {
    if (!a || !b) return false;
    if (a.rows !== b.rows || a.rowsLength !== b.rowsLength) return false;
    if (a.exportRows !== b.exportRows || a.exportLength !== b.exportLength) return false;
    if (a.batchList !== b.batchList || a.batchLength !== b.batchLength) return false;
    return a.batchRows.every((arr, i) => arr === b.batchRows[i] && a.lengths[i] === b.lengths[i]);
  }
  function captureCurrentStateIfChanged() {
    const signature = captureSignature();
    if (sameCaptureSignature(signature, lastCaptureSignature)) return Promise.resolve();
    return captureCurrentState();
  }
  function captureCurrentState() {
    lastCaptureSignature = captureSignature();
    const rows = typeof getParcelCountRows === "function" ? getParcelCountRows() : [];
    const all = Array.isArray(rows) ? rows.slice() : [];
    if (Array.isArray(window.__badocOnholdExportRows)) all.push(...window.__badocOnholdExportRows);
    if (typeof batches !== "undefined" && Array.isArray(batches)) {
      batches.forEach(batch => { if (Array.isArray(batch?.rows)) all.push(...batch.rows); });
    }
    return captureRows(all);
  }
  function rememberSharedHistoryRows(rows) {
    (Array.isArray(rows) ? rows : []).forEach(row => {
      if (row?.key && row?.tn) sharedHistoryByKey.set(row.key, row);
    });
    window.__badocActualScannedOnholdHistoryCloudRows = [...sharedHistoryByKey.values()];
  }
  async function mergeSharedHistoryRows(rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    rememberSharedHistoryRows(rows);
    if (!historyReady) {
      pendingSharedHistoryRows = [...pendingSharedHistoryRows, ...rows];
      return;
    }
    await persistRecords(rows, { syncCloud: false });
    window.__badocActualScannedOnholdHistoryRows = [...historyByKey.values()];
    setHistoryCloudStatus("OnHold history: synced from shared cloud · " + historyByKey.size.toLocaleString() + " events", "synced");
    window.__badocRenderActualScannedByRiders?.();
  }
  function localHistoryRowsPendingCloud(){
    const localRows=[...historyByKey.values()];
    return localRows.filter(row=>{
      const shared=sharedHistoryByKey.get(row.key);
      return !shared||["riderId","riderName","atNumber","town","vehicle","area","orderId"]
        .some(field=>String(row[field]||"")&&!String(shared[field]||""));
    });
  }
  let cloudHistoryRefreshPromise=null;
  async function refreshSharedHistoryFromCloud(){
    if(cloudHistoryRefreshPromise)return cloudHistoryRefreshPromise;
    cloudHistoryRefreshPromise=(async()=>{
      const loader=window.__badocCloudLoadActualScannedOnholdHistory;
      if(typeof loader!=="function")throw new Error("Shared cloud history loader is unavailable.");
      setHistoryCloudStatus("OnHold history: checking shared cloud…","checking");
      const result=await loader();
      const rows=Array.isArray(result?.rows)?result.rows:[];
      rememberSharedHistoryRows(rows);
      if(rows.length)await mergeSharedHistoryRows(rows);
      if(result?.available){
        setHistoryCloudStatus("OnHold history: synced from shared cloud · "+
          Number(result.count||0).toLocaleString()+" cloud events · "+
          historyByKey.size.toLocaleString()+" combined events","synced");
      }else{
        setHistoryCloudStatus("OnHold history: cloud checked · no shared events yet · "+
          historyByKey.size.toLocaleString()+" local events waiting to migrate","local-pending");
      }
      const pending=localHistoryRowsPendingCloud();
      if(pending.length)await queueCloudHistorySync(pending);
      return result;
    })().catch(error=>{
      console.warn("BADOC shared OnHold history refresh failed:",error);
      setHistoryCloudStatus("OnHold history: cloud refresh failed · local history kept","error");
      throw error;
    }).finally(()=>{cloudHistoryRefreshPromise=null});
    return cloudHistoryRefreshPromise;
  }
  async function loadHistory() {
    try {
      const db = await openDb();
      const records = await new Promise((resolve, reject) => {
        const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).getAll();
        request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : []);
        request.onerror = () => reject(request.error || new Error("Could not read OnHold history"));
      });
      records.forEach(record => {
        if (record?.key && record?.tn) historyByKey.set(record.key, record);
      });
    } catch (error) {
      console.warn("BADOC Actual Scanned OnHold history could not be loaded:", error);
    }

    historyReady = true;
    let cloudResult = null;
    let cloudError = null;
    setHistoryCloudStatus("OnHold history: checking shared cloud…", "checking");
    try {
      const loadCloud = window.__badocCloudLoadActualScannedOnholdHistory;
      if (typeof loadCloud !== "function") throw new Error("Shared cloud history loader is unavailable.");
      cloudResult = await loadCloud();
    } catch (error) {
      cloudError = error;
      console.warn("BADOC shared OnHold history could not be loaded:", error);
    }

    // Only the raw cloud list and cloud update events count as already shared.
    // The combined history variable also contains local IndexedDB rows.
    const sharedRows = [
      ...(Array.isArray(window.__badocActualScannedOnholdHistoryCloudRows) ? window.__badocActualScannedOnholdHistoryCloudRows : []),
      ...pendingSharedHistoryRows
    ];
    rememberSharedHistoryRows(sharedRows);
    pendingSharedHistoryRows = [];
    if (sharedRows.length) await persistRecords(sharedRows, { syncCloud: false });
    window.__badocActualScannedOnholdHistoryRows = [...historyByKey.values()];

    if (cloudResult?.available) {
      setHistoryCloudStatus(
        "OnHold history: loaded from shared cloud · " +
        Number(cloudResult.count || 0).toLocaleString() + " cloud events · " +
        historyByKey.size.toLocaleString() + " combined events",
        "synced"
      );
    } else if (cloudResult && cloudResult.available === false) {
      setHistoryCloudStatus(
        "OnHold history: cloud checked · no shared events yet · " +
        historyByKey.size.toLocaleString() + " local events waiting to migrate",
        "local-pending"
      );
    } else {
      setHistoryCloudStatus(
        "OnHold history: cloud check failed · " +
        historyByKey.size.toLocaleString() + " local events kept; will retry on next sync",
        "error"
      );
    }
    if (cloudError) window.__badocActualScannedOnholdHistoryCloudError = String(cloudError.message || cloudError);
    window.__badocRenderActualScannedByRiders?.();
  }
  function historiesForTrackingNumber(tn) {
    const tnKey = key(tn);
    if (!tnKey) return [];
    return [...historyByKey.values()]
      .filter(record => key(record.tn) === tnKey)
      .sort((a, b) => String(b.onholdDate || "").localeCompare(String(a.onholdDate || "")) || Number(b.recordedAt || 0) - Number(a.recordedAt || 0));
  }
  function findHistory(tn, row, preferredDate = "") {
    const matching = historiesForTrackingNumber(tn);
    if (!matching.length) return null;
    const eventRaw = field(row, ONHOLD_TIME_ALIASES) || field(row, PICKUP_ALIASES);
    const parsed = parseManilaStamp(eventRaw);
    const targetDate = parsed?.dateKey || String(preferredDate || "").trim();
    if (targetDate) return matching.find(record => record.onholdDate === targetDate) || null;
    return matching[0];
  }
  function historyRiderKey(record) {
    if (record?.riderId) return "ID:" + key(record.riderId);
    if (record?.riderName) return "NAME:" + key(record.riderName);
    return "";
  }
  function applyAssignedTodayLedgerAttribution(record) {
    if (!record?.tn) return false;
    const assigned = findAssignedTodayLedgerMatch(record.tn, record.assignmentDate || record.date || todayManilaKey());
    if (!assigned) return false;
    const rawId = String(assigned.riderId || "").trim();
    const rawName = String(assigned.riderName || "").trim();
    const riderId = INVALID_DRIVER.test(rawId) ? "" : rawId;
    const riderName = INVALID_DRIVER.test(rawName) ? "" : rawName;
    if (!riderId && !riderName) return false;
    const roster = typeof ridersData !== "undefined" && Array.isArray(ridersData) ? ridersData : [];
    const matched = roster.find(item =>
      (riderId && key(item["Driver ID"]) === key(riderId)) ||
      (riderName && key(item["Driver Name"]) === key(riderName))
    );
    record.actualId = riderId || String(matched?.["Driver ID"] || "").trim();
    record.actualName = (riderId && matched ? String(matched["Driver Name"] || "").trim() : "") ||
      riderName || String(matched?.["Driver Name"] || "").trim() ||
      (record.actualId ? "Driver " + record.actualId : "");
    if (!record.actualId && !record.actualName) return false;
    record.riderKey = record.actualId ? "ID:" + key(record.actualId) : "NAME:" + key(record.actualName);
    record.hasScanner = true; // legacy UI field: rider attribution exists, not scan-event proof
    record.vehicle = normalizedVehicle(riderVehicle(record.actualId, record.actualName, assigned.vehicle || record.vehicle));
    record.assignmentDate = String(assigned.dateKey || record.date || "");
    record.assignmentAttribution = "Planning Board Assigned Today";
    record.assignmentRecovered = true;
    record.attributionSource = "Planning Board Assigned Today cloud ledger";
    if (record.assigned) {
      const planned = roster.find(item => key(item["Driver Name"]) === key(record.assigned));
      const plannedId = String(planned?.["Driver ID"] || "").trim();
      record.comparison = record.actualId && plannedId
        ? (key(record.actualId) === key(plannedId) ? "Match" : "Mismatch")
        : (key(record.actualName) === key(record.assigned) ? "Match" : "Mismatch");
    } else record.comparison = "No planned rider";
    return true;
  }
  function applyHistory(data) {
    if (!data || !Array.isArray(data.records)) return data;
    data.records.forEach(record => {
      const matching = historiesForTrackingNumber(record.tn);
      const historical = findHistory(record.tn, record.row, record.onhold ? record.date : "");
      record.currentOnhold = record.onhold === true;
      record.everOnhold = matching.length > 0 || record.currentOnhold;
      record.onholdHistory = matching;
      record.onholdDates = [...new Set(matching.map(item => item.onholdDate).filter(Boolean))];
      // Keep current scan attribution and current activity date intact. OnHold
      // history has its own rider/town/vehicle fields so a later status or rider
      // update cannot rewrite who originally handled the OnHold parcel.
      applyAssignedTodayLedgerAttribution(record);
      const onholdAttribution = record.currentOnhold
        ? resolveOnholdAttribution({
            tn: record.tn, row: record.row, event: historical, date: record.date,
            actualId: record.actualId, actualName: record.actualName, hasScanner: record.hasScanner && !record.assignmentRecovered
          })
        : null;
      record.onholdRiderId = onholdAttribution?.riderId || "";
      record.onholdRiderName = onholdAttribution?.riderName || "";
      record.onholdRiderKey = onholdAttribution?.riderKey || "";
      record.onholdAtNumber = onholdAttribution?.atNumber || historical?.atNumber || field(record.row, AT_NUMBER_ALIASES);
      record.onholdAttribution = onholdAttribution?.source || (record.everOnhold ? "Historical OnHold" : "");
      record.onholdTown = historical?.town || (record.currentOnhold ? record.town : "");
      record.onholdVehicle = onholdAttribution?.vehicle || historical?.vehicle || (record.currentOnhold ? record.vehicle : "");
      record.onholdDate = historical?.onholdDate || "";
      if (!record.attributionSource) record.attributionSource = record.hasScanner ? "SPX parcel export" : "Unattributed";
    });
    data.historyRecords = [...historyByKey.values()];
    return data;
  }
  function selectedFilters() {
    return {
      date: document.getElementById("actualScanDate")?.value || todayManilaKey(),
      vehicle: document.getElementById("actualScanVehicle")?.value || "",
      rider: document.getElementById("actualScanRider")?.value || "",
      town: document.getElementById("actualScanTown")?.value || "",
      compare: document.getElementById("actualScanCompare")?.value || "",
      status: document.getElementById("actualScanStatus")?.value || "",
      search: norm(document.getElementById("actualScanSearch")?.value || "")
    };
  }
  function setNumber(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = Number(value || 0).toLocaleString();
  }
  function normalizedVehicle(value) {
    const valueKey = key(value);
    if (["2WH","2W","2WHEEL","2WHEELER","2WHEELERS","TWOWHEEL","TWOWHEELER","MOTORCYCLE"].includes(valueKey)) return "2WH";
    if (["3WH","3W","3WC","3WHEEL","3WHEELER","3WHEELERS","THREEWHEEL","THREEWHEELER","TRICYCLE"].includes(valueKey)) return "3WH";
    if (valueKey === "FLEXI" || valueKey === "FLEX" || valueKey.includes("FLEXI")) return "FLEXI";
    return "UNKNOWN";
  }
  function currentRowMatches(record, filters) {
    if (filters.date && filters.date !== ALL_DATES_VALUE && record.date !== filters.date) return false;
    if (filters.vehicle && record.vehicle !== filters.vehicle) return false;
    const effectiveRiderKey = record.currentOnhold
      ? (record.onholdRiderKey || (record.hasScanner ? record.riderKey : UNATTRIBUTED_RIDER_KEY))
      : record.riderKey;
    if (filters.rider && effectiveRiderKey !== filters.rider) return false;
    if (filters.town && record.town !== filters.town) return false;
    if (filters.compare && record.comparison !== filters.compare) return false;
    if (filters.status && record.status !== filters.status) return false;
    if (filters.search && ![record.actualName, record.actualId, record.tn, record.orderId, record.town, record.assigned, record.status].some(value => norm(value).includes(filters.search))) return false;
    return true;
  }
  function historyRowMatches(record, filters) {
    const resolved = resolveOnholdAttribution({ tn: record.tn, event: record, date: record.onholdDate });
    const riderKey = resolved.riderKey || UNATTRIBUTED_RIDER_KEY;
    if (filters.date && filters.date !== ALL_DATES_VALUE && record.onholdDate !== filters.date) return false;
    if (filters.vehicle && normalizedVehicle(record.vehicle) !== filters.vehicle) return false;
    if (filters.rider && riderKey !== filters.rider) return false;
    if (filters.town && norm(record.town) !== norm(filters.town)) return false;
    if (filters.compare && filters.compare !== "No planned rider") return false;
    if (filters.status && !["ONHOLD", "ON HOLD", "HISTORICAL ONHOLD"].includes(norm(filters.status).replace(/[_-]+/g, " "))) return false;
    if (filters.search && ![record.riderName, record.riderId, record.tn, record.orderId, record.town, "Historical OnHold"].some(value => norm(value).includes(filters.search))) return false;
    return true;
  }
  function rebuildFilterOptions(data, savedFilters) {
    const filters = savedFilters || selectedFilters();
    const history = [...historyByKey.values()];
    const current = Array.isArray(data?.records) ? data.records : [];
    const rebuild = (id, values, selected, placeholder) => {
      const element = document.getElementById(id);
      if (!element) return;
      const unique = [...new Set(values.map(value => String(value || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      element.innerHTML = '<option value="">' + esc(placeholder) + '</option>' + unique.map(value => '<option value="' + esc(value) + '">' + esc(value) + '</option>').join("");
      if (unique.includes(selected)) element.value = selected;
    };
    const dates = [...new Set([todayManilaKey(), ...current.map(record => record.date), ...history.map(record => record.onholdDate)])];
    const riderValues = new Map();
    current.filter(record => record.hasScanner).forEach(record => riderValues.set(record.riderKey, record.actualName));
    history.forEach(record => {
      const resolved = resolveOnholdAttribution({ tn: record.tn, event: record, date: record.onholdDate });
      const riderKey = resolved.riderKey || UNATTRIBUTED_RIDER_KEY;
      const name = resolved.riderName || "Unattributed OnHold";
      if (name && !riderValues.has(riderKey)) riderValues.set(riderKey, name);
    });
    const dateSelect = document.getElementById("actualScanDate");
    const uniqueDates = [...new Set(dates.map(value => String(value || "").trim()).filter(Boolean))].sort((a, b) => b.localeCompare(a));
    if (dateSelect) {
      dateSelect.innerHTML = '<option value="' + ALL_DATES_VALUE + '">All dates</option>' +
        uniqueDates.map(value => '<option value="' + esc(value) + '">' + esc(value) + '</option>').join("");
      const requestedDate = filters.date || todayManilaKey();
      dateSelect.value = requestedDate === ALL_DATES_VALUE
        ? ALL_DATES_VALUE
        : (uniqueDates.includes(requestedDate) ? requestedDate : todayManilaKey());
    }
    const riderSelect = document.getElementById("actualScanRider");
    if (riderSelect) {
      const values = [...riderValues.entries()].sort((a, b) => a[1].localeCompare(b[1]));
      riderSelect.innerHTML = '<option value="">All riders</option>' + values.map(([value, label]) => '<option value="' + esc(value) + '">' + esc(label) + '</option>').join("");
      if (riderValues.has(filters.rider)) riderSelect.value = filters.rider;
    }
    rebuild("actualScanTown", [...current.map(record => record.town), ...history.map(record => record.town)], filters.town, "All towns");
    rebuild("actualScanStatus", [...current.map(record => record.status), "Historical OnHold"], filters.status, "All statuses");
  }
  function refreshVisibleCounts(data, savedFilters) {
    const root = document.getElementById("actualScannedByRiders");
    if (!root) return;
    const filters = savedFilters || selectedFilters();
    rebuildFilterOptions(data, filters);
    const currentRows = (Array.isArray(data.records) ? data.records : []).filter(record => !record.historicalOnly && currentRowMatches(record, filters));
    const historyRows = [...historyByKey.values()].filter(record => historyRowMatches(record, filters));
    const riderStats = new Map();
    const ensureRider = (riderKey, id, name, vehicle) => {
      if (!riderKey) return null;
      if (!riderStats.has(riderKey)) riderStats.set(riderKey, {
        key: riderKey, id: id || "", name: name || (id ? "Driver " + id : "Unidentified"),
        vehicle: normalizedVehicle(vehicle), count: 0, delivered: 0, mismatch: 0,
        everTns: new Set(), currentTns: new Set(), towns: new Map()
      });
      const group = riderStats.get(riderKey);
      if (!group.id && id) group.id = id;
      if ((!group.name || group.name === "Unidentified") && name) group.name = name;
      if (group.vehicle === "UNKNOWN" && vehicle) group.vehicle = normalizedVehicle(vehicle);
      return group;
    };
    const ensureTown = (group, town) => {
      const townName = String(town || "").trim();
      if (!townName) return null;
      const townKey = norm(townName);
      if (!group.towns.has(townKey)) group.towns.set(townKey, {
        town: townName, scanned: 0, delivered: 0, mismatch: 0,
        everTns: new Set(), currentTns: new Set()
      });
      return group.towns.get(townKey);
    };
    currentRows.filter(record => record.hasScanner).forEach(record => {
      const group = ensureRider(record.riderKey, record.actualId, record.actualName, record.vehicle);
      if (!group) return;
      group.count++;
      if (record.delivered) group.delivered++;
      if (record.comparison === "Mismatch") group.mismatch++;
      const town = ensureTown(group, record.town);
      if (town) {
        town.scanned++;
        if (record.delivered) town.delivered++;
        if (record.comparison === "Mismatch") town.mismatch++;
      }
    });
    historyRows.forEach(record => {
      const resolved = resolveOnholdAttribution({ tn: record.tn, event: record, date: record.onholdDate });
      const riderKey = resolved.riderKey || UNATTRIBUTED_RIDER_KEY;
      const name = resolved.riderName || "Unattributed OnHold";
      const group = ensureRider(riderKey, resolved.riderId, name, resolved.vehicle || record.vehicle);
      if (!group) return;
      const tnKey = key(record.tn);
      if (tnKey) group.everTns.add(tnKey);
      const town = ensureTown(group, record.town);
      if (town && tnKey) town.everTns.add(tnKey);
    });
    // Current OnHold is a live status. Attribute every current OnHold parcel from
    // its matching same-day OnHold event first, then from an actual scanner field.
    // Never substitute a planned town assignment; unknowns remain explicitly visible.
    currentRows.filter(record => record.currentOnhold).forEach(record => {
      const historical = findHistory(record.tn, record.row, record.date);
      const resolved = resolveOnholdAttribution({
        tn: record.tn, row: record.row, event: historical, date: record.date,
        actualId: record.actualId, actualName: record.actualName, hasScanner: record.hasScanner && !record.assignmentRecovered
      });
      const id = resolved.riderId;
      const name = resolved.riderName || "Unattributed OnHold";
      const riderKey = resolved.riderKey || UNATTRIBUTED_RIDER_KEY;
      const group = ensureRider(riderKey, id, name, resolved.vehicle || historical?.vehicle || record.vehicle);
      if (!group) return;
      const tnKey = key(record.tn);
      if (tnKey) group.currentTns.add(tnKey);
      const town = ensureTown(group, historical?.town || record.town);
      if (town && tnKey) town.currentTns.add(tnKey);
    });
    const riders = [...riderStats.values()].map(group => ({
      ...group, ever: group.everTns.size, current: group.currentTns.size
    })).sort((a, b) => b.count - a.count || b.current - a.current || b.ever - a.ever || a.name.localeCompare(b.name));
    const body = document.getElementById("actualScannedRiderBody");
    if (body) body.innerHTML = riders.length ? riders.map(rider => {
      const townRows = [...rider.towns.values()].sort((a, b) =>
        (b.scanned + b.everTns.size) - (a.scanned + a.everTns.size) || a.town.localeCompare(b.town));
      const townList = townRows.length
        ? '<div class="actual-scan-town-dropdown-list">' + townRows.map(town =>
          '<div class="actual-scan-town-dropdown-item"><div class="actual-scan-town-dropdown-name">' + esc(town.town) + '</div>' +
          '<strong>' + town.scanned.toLocaleString() + ' scanned · ' + town.everTns.size.toLocaleString() + ' Ever OnHold</strong>' +
          '<small>Delivered ' + town.delivered.toLocaleString() + ' · Current OnHold ' + town.currentTns.size.toLocaleString() + ' · Mismatch ' + town.mismatch.toLocaleString() + '</small></div>'
        ).join("") + '</div>'
        : '<div class="actual-scan-town-dropdown-empty">No town data for this rider.</div>';
      return '<tr class="actual-scan-rider-row' + (window.__actualScannedSelectedRider === rider.key ? ' is-selected' : '') + '" data-rider-key="' + esc(rider.key) + '">' +
        '<td><strong>' + esc(rider.name) + '</strong><small style="display:block;color:var(--muted);font-size:9px">' + esc(rider.id || "") + '</small></td>' +
        '<td>' + esc(rider.vehicle === "UNKNOWN" ? "Unknown" : rider.vehicle) + '</td>' +
        '<td class="num">' + rider.count.toLocaleString() + '</td><td class="num">' + rider.delivered.toLocaleString() + '</td>' +
        '<td class="num" title="Ever OnHold / Current OnHold">' + rider.ever.toLocaleString() + ' / ' + rider.current.toLocaleString() + '</td>' +
        '<td class="num">' + rider.mismatch.toLocaleString() + '</td>' +
        '<td><details class="actual-scan-town-dropdown"><summary>' + rider.towns.size.toLocaleString() + ' towns <span aria-hidden="true">▾</span></summary>' + townList + '</details></td></tr>';
    }).join("") : '<tr><td colspan="7" class="actual-scan-empty">No rider scan or OnHold history for these filters.</td></tr>';

    const actualRiderKeys = new Set(currentRows.filter(record => record.hasScanner).map(record => record.riderKey));
    // A matching OnHold event is also evidence of an actual rider scan, even
    // when the current parcel snapshot has no Driver ID / Driver Name fields.
    historyRows.forEach(record => {
      const riderKey = resolveOnholdAttribution({ tn: record.tn, event: record, date: record.onholdDate }).riderKey;
      if (riderKey) actualRiderKeys.add(riderKey);
    });
    currentRows.filter(record => record.currentOnhold).forEach(record => {
      const riderKey = record.onholdRiderKey || "";
      if (riderKey && riderKey !== UNATTRIBUTED_RIDER_KEY) actualRiderKeys.add(riderKey);
    });
    const actualRiders = riders.filter(rider => actualRiderKeys.has(rider.key));
    setNumber("actualScannedParcels", currentRows.filter(record => record.hasScanner).length);
    setNumber("actualScannedRiders", actualRiders.length);
    setNumber("actualScanned2WH", actualRiders.filter(rider => rider.vehicle === "2WH").length);
    setNumber("actualScanned3WH", actualRiders.filter(rider => rider.vehicle === "3WH").length);
    setNumber("actualScannedFlexi", actualRiders.filter(rider => rider.vehicle === "FLEXI").length);
    setNumber("actualScannedMismatches", currentRows.filter(record => record.hasScanner && record.comparison === "Mismatch").length);
    const note = document.getElementById("actualScannedNote");
    if (note) {
      const currentOnholdRows = currentRows.filter(record => record.currentOnhold);
      const currentCount = currentOnholdRows.length;
      const attributedCurrentCount = currentOnholdRows.filter(record => !!record.onholdRiderKey).length;
      const unattributedCurrentCount = Math.max(0, currentCount - attributedCurrentCount);
      const historyCount = historyRows.length;
      const recoveredAssignmentCount = currentRows.filter(record => record.assignmentRecovered && record.hasScanner).length;
      const unattributedParcelCount = currentRows.filter(record => !record.hasScanner).length;
      note.textContent = currentRows.filter(record => record.hasScanner).length.toLocaleString() +
        ' current Assigned Today parcel(s) linked to a rider; ' + recoveredAssignmentCount.toLocaleString() +
        ' attributed from the shared Planning Board ledger. ' + currentCount.toLocaleString() + ' current OnHold (' +
        attributedCurrentCount.toLocaleString() + ' attributed and ' + unattributedCurrentCount.toLocaleString() +
        ' still unattributed). ' + historyCount.toLocaleString() +
        ' OnHold history event(s) in the selected filters. ' + unattributedParcelCount.toLocaleString() +
        ' Assigned Today parcel(s) still lack rider attribution. Rider mapping comes from Planning Board Assigned Today; it is not proof of a physical scan event.';
    }

    const selectedRider = filters.rider || window.__actualScannedSelectedRider || "";
    const detail = document.getElementById("actualScannedDetail");
    const detailBody = document.getElementById("actualScannedDetailBody");
    if (detailBody) detailBody.querySelectorAll("tr[data-history-event-row]").forEach(row => row.remove());
    const selectedHistory = historyRows.filter(record =>
      (resolveOnholdAttribution({ tn: record.tn, event: record, date: record.onholdDate }).riderKey || UNATTRIBUTED_RIDER_KEY) === selectedRider
    );
    if (detail && detailBody && selectedRider && selectedHistory.length) {
      detail.hidden = false;
      const rider = riderStats.get(selectedRider);
      const heading = document.getElementById("actualScannedDetailTitle");
      if (heading && rider) heading.textContent = rider.name + ' · ' + rider.ever.toLocaleString() + ' Ever OnHold';
      selectedHistory.forEach(record => {
        const row = document.createElement("tr");
        row.dataset.historyEventRow = "true";
        const resolved = resolveOnholdAttribution({ tn: record.tn, event: record, date: record.onholdDate });
        row.innerHTML = '<td>' + esc(record.orderId || "—") + '</td><td>' + esc(record.tn) + '</td><td>' + esc(record.town || "—") + '</td>' +
          '<td>Historical OnHold · ' + esc(record.onholdDate || "") + '</td><td>' + esc(resolved.riderName || "Unattributed OnHold") + '</td><td>—</td>' +
          '<td><span class="actual-scan-pill unplanned">' + esc(resolved.source) + '</span></td>';
        detailBody.appendChild(row);
      });
      const detailNote = document.getElementById("actualScannedDetailNote");
      if (detailNote) detailNote.textContent = 'Historical OnHold events are shown below the current parcel rows. Export Filtered CSV includes both current parcel records and these OnHold history events.';
    }

    const currentCsv = currentRows.map(record => {
      const histories = historiesForTrackingNumber(record.tn);
      const onholdEvent = record.currentOnhold ? findHistory(record.tn, record.row, record.date) : null;
      const resolved = record.currentOnhold ? resolveOnholdAttribution({
        tn: record.tn, row: record.row, event: onholdEvent, date: record.date,
        actualId: record.actualId, actualName: record.actualName, hasScanner: record.hasScanner && !record.assignmentRecovered
      }) : null;
      const onholdRiderId = resolved?.riderId || "";
      const onholdRiderName = resolved?.riderName || "";
      const onholdAttribution = record.currentOnhold ? (resolved?.source || "Unattributed OnHold") :
        (histories.length ? "Historical OnHold recorded" : "Not OnHold");
      return {
        "Record Type": "Current parcel", "Order ID": record.orderId, "SPX Tracking Number": record.tn,
        "Town": record.town, "Activity Date": record.date, "Status": record.status,
        "Actual Rider": record.actualName, "Actual Rider ID": record.actualId, "Vehicle": record.vehicle,
        "Rider Attribution Source": record.attributionSource || (record.hasScanner ? "Planning Board Assigned Today" : "Unattributed"),
        "Assigned Today Date": record.assignmentDate || "", "Rider Source": record.assignmentAttribution || "",
        "OnHold Rider": record.currentOnhold ? (onholdRiderName || "Unattributed OnHold") : "",
        "OnHold Rider ID": onholdRiderId, "OnHold AT Number": resolved?.atNumber || "",
        "OnHold Attribution": onholdAttribution,
        "Assigned Rider": record.assigned, "Assignment Result": record.comparison,
        "Ever OnHold": histories.length || record.currentOnhold ? "Yes" : "No",
        "Current OnHold": record.currentOnhold ? "Yes" : "No",
        "OnHold Dates": [...new Set(histories.map(item => item.onholdDate).filter(Boolean))].join("; ")
      };
    });
    const historyCsv = historyRows.map(record => {
      const resolved = resolveOnholdAttribution({ tn: record.tn, event: record, date: record.onholdDate });
      return {
        "Record Type": "OnHold history", "Order ID": record.orderId || "", "SPX Tracking Number": record.tn,
        "Town": record.town || "", "Activity Date": record.onholdDate || "", "Status": "Historical OnHold",
        "Actual Rider": record.riderName || "", "Actual Rider ID": record.riderId || "",
        "OnHold Rider": resolved.riderName || "Unattributed OnHold", "OnHold Rider ID": resolved.riderId || "",
        "OnHold AT Number": resolved.atNumber || record.atNumber || "", "OnHold Attribution": resolved.source,
        "Rider Attribution Source": resolved.source, "Assigned Today Date": resolved.assignmentDate || record.onholdDate || "",
        "Vehicle": normalizedVehicle(resolved.vehicle || record.vehicle), "Assigned Rider": "", "Assignment Result": "Historical event",
        "Ever OnHold": "Yes", "Current OnHold": "Unknown", "OnHold Dates": record.onholdDate || ""
      };
    });
    root.__actualCsv = [...currentCsv, ...historyCsv];
  }

  function patchedRender() {
    // Move to the new Manila operating date after midnight. Explicit All dates
    // remains a user choice until the next Manila date rollover.
    const today = todayManilaKey();
    const dateSelect = document.getElementById("actualScanDate");
    if (lastRenderManilaDayKey && lastRenderManilaDayKey !== today && dateSelect) dateSelect.value = today;
    lastRenderManilaDayKey = today;
    // Capture filter selections before the base renderer rebuilds its dropdowns;
    // the history module then restores values that exist only in OnHold history.
    const savedFilters = selectedFilters();
    // Save the old snapshot before the main message handler can replace it.
    captureCurrentStateIfChanged();
    if (baseRender) baseRender();
    if (!baseGetData || !historyReady) return;
    try {
      const data = applyHistory(baseGetData());
      refreshVisibleCounts(data, savedFilters);
      window.__badocActualScannedHistoryReady = true;
    } catch (error) {
      console.warn("BADOC Actual Scanned historical OnHold rendering failed:", error);
    }
  }

  // Capture OnHold evidence from the Planning Board Assigned Today export.
  // Rider attribution arrives through the shared cloud ledger event.
  window.addEventListener("message", event => {
    const message = event?.data;
    if (message?.type !== "BADOC_ASSIGNED_ONHOLD_TODAY_COMPLETE") return;
    captureRows(Array.isArray(window.__badocOnholdExportRows) ? window.__badocOnholdExportRows : []);
    captureRows(Array.isArray(message.onholdRows) ? message.onholdRows : []);
  }, true);
  window.addEventListener("badoc:parcel-data-updated", captureCurrentState);
  window.addEventListener("badoc:assigned-today-ledger-updated", function () {
    window.__badocRenderActualScannedByRiders?.();
    if(historyReady)refreshSharedHistoryFromCloud().catch(()=>{});
  });
  window.addEventListener("badoc:riders-data-updated", function () {
    window.__badocRenderActualScannedByRiders?.();
  });
  window.addEventListener("badoc:actual-scanned-onhold-history-updated", event => {
    mergeSharedHistoryRows(Array.isArray(event?.detail?.rows) ? event.detail.rows : [])
      .catch(error => console.warn("BADOC shared OnHold history merge:", error));
  });

  baseRender = window.__badocRenderActualScannedByRiders || null;
  baseGetData = window.__badocGetActualScannedByRidersData || null;
  if (baseGetData) {
    window.__badocGetActualScannedByRidersData = function () {
      captureCurrentState();
      return applyHistory(baseGetData());
    };
  }
  if (baseRender) window.__badocRenderActualScannedByRiders = patchedRender;

  // Load history first, then capture the currently available uploads/exports.
  loadHistory().then(async () => {
    await captureCurrentState();
    // Migrate history captured by older builds from this device into the shared
    // cloud ledger. The cloud writer merges by date + TN, so this is idempotent.
    const pendingRows = localHistoryRowsPendingCloud();
    if (pendingRows.length) await queueCloudHistorySync(pendingRows);
  });
  Promise.resolve(window.__badocOnholdExportsReady).then(() => captureCurrentState()).catch(() => {});
})();
