/* @tableau/data-app 0.2.0 -- Tableau adapter; imports ./data-app.js */
var __defProp = Object.defineProperty;
var __typeError = (msg) => {
  throw TypeError(msg);
};
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);
var __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));
var __privateAdd = (obj, member, value) => member.has(obj) ? __typeError("Cannot add the same private member more than once") : member instanceof WeakSet ? member.add(obj) : member.set(obj, value);
var __privateSet = (obj, member, value, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value) : member.set(obj, value), value);
var __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);

// src/providers/tableau/index.ts
import { createDataApp as createCoreApp, LIBRARY_VERSION as LIBRARY_VERSION2 } from "./data-app.js";
import {
  DataAppError,
  invalidTemplate
} from "./data-app.js";

// src/providers/tableau/hbi.ts
var isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var hbiDialect = {
  name: "hbi",
  elementArrays: ["fields", "filters", "parameters", "sets"],
  refSections: ["filters", "sets"],
  callOptions: ["debug", "returnFormat", "bypassMetadataCache"],
  checkTemplate(queryId, template, invalid) {
    if (!Array.isArray(template.fields)) throw invalid(`query ${queryId} needs query.fields`);
  },
  resultColumns(template) {
    if (!Array.isArray(template.fields)) return void 0;
    const columns = [];
    for (const field of template.fields) {
      if (!isObject(field)) return void 0;
      if (typeof field.fieldAlias === "string") columns.push(field.fieldAlias);
      else if (typeof field.fieldCaption !== "string") return void 0;
      else {
        columns.push(field.fieldCaption);
        if (typeof field.function === "string") columns.push(`${field.function}(${field.fieldCaption})`);
      }
    }
    return columns;
  },
  checkExpansion(_queryId, query, invalid) {
    const fields = query.fields;
    if (!Array.isArray(fields) || fields.length === 0) throw invalid("query.fields", "every field was omitted");
    fields.forEach((field, i) => {
      if (!isObject(field) || typeof field.fieldCaption !== "string") {
        throw invalid(`query.fields[${i}]`, "a field needs a string fieldCaption after substitution");
      }
    });
  }
};

// src/version.ts
var LIBRARY_VERSION = "0.2.0";

// src/providers/tableau/named-query.ts
var SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function planNamedCall(mode, tableau, host, options) {
  if (mode === "never" || mode === "auto" && !reportedPackage(tableau)?.useNamedQueries) return { kind: "expanded" };
  const identity = resolveIdentity(tableau, host, options);
  if (identity) return { kind: "named", identity };
  return { kind: "unavailable", missing: missingIdentity(tableau, host, options) };
}
function serializeState(state, declarations) {
  return Object.keys(state).map((name) => {
    const cardinality = declarations[name]?.cardinality;
    const value = state[name];
    const asIs = (cardinality === "list" || cardinality === "tuples") && Array.isArray(value);
    return { name, values: asIs ? value : [value] };
  });
}
function namedOptions(callOptions) {
  if (!callOptions) return void 0;
  const picked = {};
  if (callOptions.returnFormat !== void 0) picked.returnFormat = callOptions.returnFormat;
  if (callOptions.bypassMetadataCache !== void 0) picked.bypassMetadataCache = callOptions.bypassMetadataCache;
  return Object.keys(picked).length > 0 ? picked : void 0;
}
function resolveIdentity(tableau, host, options) {
  const { workbookLuid, manifestId, packageLuid } = candidates(tableau, host, options);
  if (!workbookLuid || !manifestId) return void 0;
  return {
    workbookLuid,
    manifestId,
    ...packageLuid && { packageLuid }
  };
}
function missingIdentity(tableau, host, options) {
  const { workbookLuid, manifestId } = candidates(tableau, host, options);
  return !workbookLuid ? "workbookLuid" : !manifestId ? "manifestId" : void 0;
}
function reportedPackage(tableau) {
  try {
    return tableau.extensions?.environment?.workbookPackage;
  } catch {
    return void 0;
  }
}
function candidates(tableau, host, options) {
  const discovered = reportedPackage(tableau);
  return {
    workbookLuid: options.workbookLuid ?? discovered?.workbookLuid,
    manifestId: options.manifestId ?? discovered?.manifestId ?? host?.packageId,
    packageLuid: options.packageLuid ?? discovered?.packageLuid
  };
}
function toNamedCall(request, identity, sdkVersion = LIBRARY_VERSION) {
  return {
    type: "NAMEDQUERY",
    workbookLuid: identity.workbookLuid,
    manifestId: identity.manifestId,
    ...identity.packageLuid && { packageLuid: identity.packageLuid },
    name: request.queryId,
    state: serializeState(request.state, request.stateDeclarations),
    ...SEMVER.test(sdkVersion) && { sdkVersion }
  };
}

// src/providers/tableau/index.ts
var ADAPTER_BUILD = true ? "0.2.0" : void 0;
var DATA_TYPES = /* @__PURE__ */ new Set(["STRING", "INTEGER", "REAL", "BOOLEAN", "DATE", "DATETIME"]);
function readEnvironment(tableau) {
  try {
    return tableau?.extensions?.environment;
  } catch {
    return void 0;
  }
}
var _dataSources, _TableauProvider_instances, attribution_fn, fields_fn, find_fn, incompatible_fn, listDataSources_fn;
var TableauProvider = class {
  constructor(tableau, host, mode = "auto", identity = {}) {
    __publicField(this, "tableau", tableau);
    __publicField(this, "host", host);
    __publicField(this, "mode", mode);
    __publicField(this, "identity", identity);
    __privateAdd(this, _TableauProvider_instances);
    __publicField(this, "dialect", hbiDialect);
    __privateAdd(this, _dataSources);
  }
  async query(request) {
    const dataSource = await __privateMethod(this, _TableauProvider_instances, find_fn).call(this, request.datasource, request.queryId);
    const plan = planNamedCall(this.mode, this.tableau, this.host, this.identity);
    if (plan.kind === "unavailable") throw __privateMethod(this, _TableauProvider_instances, incompatible_fn).call(this, plan.missing);
    if (typeof dataSource.queryAsync !== "function") throw __privateMethod(this, _TableauProvider_instances, incompatible_fn).call(this, "queryAsync");
    if (plan.kind === "named") {
      const result2 = await dataSource.queryAsync(toNamedCall(request, plan.identity), namedOptions(request.callOptions), ...__privateMethod(this, _TableauProvider_instances, attribution_fn).call(this, request));
      return { ...result2, via: "named" };
    }
    const result = await dataSource.queryAsync(request.query, request.options, ...__privateMethod(this, _TableauProvider_instances, attribution_fn).call(this, request));
    return { ...result, via: "expanded" };
  }
  async datasourceMetadata(datasource) {
    const dataSource = await __privateMethod(this, _TableauProvider_instances, find_fn).call(this, datasource);
    if (typeof dataSource.readMetadataAsync !== "function") throw __privateMethod(this, _TableauProvider_instances, incompatible_fn).call(this, "readMetadataAsync");
    const response = await dataSource.readMetadataAsync();
    return { fields: __privateMethod(this, _TableauProvider_instances, fields_fn).call(this, response.data ?? []) };
  }
};
_dataSources = new WeakMap();
_TableauProvider_instances = new WeakSet();
// Attribution needs the host request API, so the extra argument exists only when Tableau has it.
// Unconfirmed for named calls (open question 3); this is the one place to drop it.
attribution_fn = function(request) {
  return this.host ? [{ attribution: request.attribution }] : [];
};
fields_fn = function(metadata) {
  return metadata.flatMap(
    (f) => typeof f.fieldCaption === "string" ? [
      {
        caption: f.fieldCaption,
        ...DATA_TYPES.has(f.dataType ?? "") && {
          dataType: f.dataType
        },
        ...typeof f.description === "string" && f.description !== "" && { description: f.description }
      }
    ] : []
  );
};
find_fn = async function(datasource, queryId) {
  const datasourceId = datasource.datasourceId;
  if (!datasourceId) {
    const reason = `datasource ${datasource.id} has no datasourceId`;
    throw queryId ? invalidTemplate(queryId, "datasource", reason) : new DataAppError("DATASOURCE_NOT_FOUND", reason);
  }
  const dataSource = (await __privateMethod(this, _TableauProvider_instances, listDataSources_fn).call(this)).find((d) => d.id === datasourceId || d.name === datasourceId);
  if (!dataSource) {
    throw new DataAppError("DATASOURCE_NOT_FOUND", `no datasource ${datasourceId}${queryId ? ` for query ${queryId}` : ""}`, {
      ...queryId && { queryId }
    });
  }
  return dataSource;
};
/** `what` is a DataSource method, or `workbookLuid`/`manifestId` when a named call cannot identify its app. */
incompatible_fn = function(what) {
  const apiVersion = readEnvironment(this.tableau)?.apiVersion;
  const reason = what === "workbookLuid" || what === "manifestId" ? `named queries need the ${what}, which the host does not expose; pass namedQueryIdentity.${what}` : `DataSource.${what} is unavailable`;
  return new DataAppError("INCOMPATIBLE_HOST_API", `${reason} (Extensions API ${apiVersion ?? "unknown"})`, { apiVersion });
};
listDataSources_fn = function() {
  __privateGet(this, _dataSources) ?? __privateSet(this, _dataSources, (async () => {
    const ext = this.tableau.extensions;
    if (typeof ext.workbook?.getAllDataSourcesAsync === "function") return ext.workbook.getAllDataSourcesAsync();
    const worksheets = ext.worksheetContent ? [ext.worksheetContent.worksheet] : ext.dashboardContent?.dashboard.worksheets ?? [];
    const lists = await Promise.all(worksheets.map((w) => w.getDataSourcesAsync()));
    const byId = /* @__PURE__ */ new Map();
    for (const ds of lists.flat()) if (!byId.has(ds.id)) byId.set(ds.id, ds);
    return [...byId.values()];
  })());
  __privateGet(this, _dataSources).catch(() => __privateSet(this, _dataSources, void 0));
  return __privateGet(this, _dataSources);
};
function checkCoreVersion(core = LIBRARY_VERSION2, adapter = ADAPTER_BUILD) {
  if (adapter === void 0 || adapter === core) return true;
  console.warn(`[data-app] data-app-tableau.js is version ${adapter} but data-app.js is ${core}; copy both files from the same build.`);
  return false;
}
function tableauAdapter(tableau = globalThis.tableau, options = {}) {
  if (!tableau || !readEnvironment(tableau)) {
    throw new DataAppError("NOT_INITIALIZED", "call tableau.extensions.initializeAsync() before createDataApp()");
  }
  checkCoreVersion();
  const host = hostChannel(tableau.extensions);
  if (!host) {
    console.warn("[data-app] Extensions API host requests are unavailable; custom views, agent writes, persistence and query attribution are disabled.");
  }
  return {
    provider: new TableauProvider(tableau, host, options.namedQueries, options.namedQueryIdentity),
    ...host && { host }
  };
}
function hostChannel(ext) {
  const { setHostRequestHandler, notifyViewStateChanged, notifyInspectingChanged } = ext;
  if (typeof setHostRequestHandler !== "function" || typeof notifyViewStateChanged !== "function") return void 0;
  return {
    initialSnapshot: ext.initialViewState,
    reportState: ({ revision, canUndo, canRedo }) => notifyViewStateChanged.call(ext, { revision, canUndo, canRedo }),
    onRequest: (handler) => setHostRequestHandler.call(ext, {
      getViewStateAsync: async () => await handler({ type: "getSnapshot" }),
      undoAsync: async () => {
        await handler({ type: "undo" });
      },
      redoAsync: async () => {
        await handler({ type: "redo" });
      },
      setInspectingAsync: async (inspecting) => {
        await handler({ type: "inspect", inspecting });
      }
    }),
    ...typeof notifyInspectingChanged === "function" && {
      reportInspecting: (inspecting) => notifyInspectingChanged.call(ext, inspecting)
    }
  };
}
async function createDataApp(options = {}) {
  const { tableau = globalThis.tableau, namedQueries, namedQueryIdentity, ...rest } = options;
  const now = rest.now ?? Date.now;
  const startedAt = rest.startedAt ?? now();
  const spans = [...rest.spans ?? []];
  if (tableau && !readEnvironment(tableau) && typeof tableau.extensions?.initializeAsync === "function") {
    const initStart = now();
    await tableau.extensions.initializeAsync();
    spans.push({ name: "host.initialize", startedAt: initStart, at: now() });
  }
  return createCoreApp({
    ...rest,
    ...tableauAdapter(tableau, {
      namedQueries,
      namedQueryIdentity
    }),
    startedAt,
    spans
  });
}
export {
  checkCoreVersion,
  createDataApp,
  hbiDialect,
  tableauAdapter
};
