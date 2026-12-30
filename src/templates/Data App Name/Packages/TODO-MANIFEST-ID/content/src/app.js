(function () {
  'use strict';

  var root = document.getElementById('app');

  // Desktop scaffolding replaces this with the Extensions API DataSource.id.
  // An empty value falls back to the first datasource (web scaffold never substitutes).
  var BOUND_DATASOURCE_ID = '';

  // queryAsync/readMetadataAsync return the standard VizQL Data Service shape: { data: [...] }.
  function extractData(result) {
    return result && Array.isArray(result.data) ? result.data : [];
  }

  // This is a viz extension: it is hosted on a worksheet (tableau.extensions.worksheetContent) rather
  // than a dashboard. The workbook-level list reaches EVERY datasource wired into the workbook (not
  // just the host worksheet's), which is what we query live; fall back to the host worksheet's own
  // datasources if the workbook list is unavailable.
  function getDataSources() {
    var wb = tableau.extensions.workbook;
    if (wb && typeof wb.getAllDataSourcesAsync === 'function') {
      return wb.getAllDataSourcesAsync();
    }
    var wc = tableau.extensions.worksheetContent;
    if (wc && wc.worksheet && typeof wc.worksheet.getDataSourcesAsync === 'function') {
      return wc.worksheet.getDataSourcesAsync();
    }
    return Promise.resolve([]);
  }

  function findDataSource(list) {
    if (!BOUND_DATASOURCE_ID) {
      return (list && list.length) ? list[0] : null;
    }
    var found = null;
    (list || []).forEach(function (ds) {
      if (ds && ds.id === BOUND_DATASOURCE_ID) {
        found = ds;
      }
    });
    if (!found) {
      var ids = (list || []).map(function (ds) { return ds && ds.id; }).filter(Boolean);
      throw new Error(
        'Datasource "' + BOUND_DATASOURCE_ID + '" is not in this workbook. Available: ' +
        (ids.length ? ids.join(', ') : '(none)')
      );
    }
    return found;
  }

  function renderError(msg) {
    root.textContent = '';
    var p = document.createElement('p');
    p.className = 'error';
    p.textContent = 'Live query unavailable: ' + msg;
    root.appendChild(p);
  }

  // Starter render: proves the live datasource + metadata are reachable. REPLACE THIS with the real
  // visualization once you have authored a queryAsync(...) call for this app.
  function renderStarter(ds, fields) {
    root.textContent = '';
    var h = document.createElement('h1');
    h.textContent = ds.name || ds.id;
    root.appendChild(h);
    var note = document.createElement('p');
    note.textContent = 'Live datasource connected. ' + fields.length +
      ' fields available. Author your query + visualization in src/app.js.';
    root.appendChild(note);
    var ul = document.createElement('ul');
    fields.forEach(function (f) {
      var li = document.createElement('li');
      li.textContent = (f.fieldCaption || f.fieldName) + ' (' + f.dataType + ')';
      ul.appendChild(li);
    });
    root.appendChild(ul);
  }

  // Tableau never refreshes a data app on its own: it re-queries only when this code tells it to.
  // Registered below on filter, data and parameter changes. Workbook data source filters are
  // applied by the host inside queryAsync, so the app code never sees them; editing one reloads
  // the app. A worksheet filter fires FilterChanged but does not change the query: to follow one,
  // read it with worksheet.getFiltersAsync() and add it to the query in loadAndRender.
  var REQUERY_DEBOUNCE_MS = 250;

  var ds = null;
  var fields = [];
  var querySeq = 0;
  var debounceTimer = null;
  var unregisterFns = [];

  // The author's query + render. Runs once at boot and again on every change event. Check
  // ctx.isCurrent() after each await and before rendering: a slower, older query must not
  // overwrite a newer one.
  function loadAndRender(ctx) {
    // ---------------------------------------------------------------------------------------
    // AUTHOR YOUR APP HERE.
    // Put the query AND the render in this function: it re-runs on filter, data and parameter
    // changes. Keep it free of one-time setup; ds and fields are already loaded.
    //   1. Build a VDS query (fields + optional filters), e.g.:
    //        var query = { fields: [ { fieldCaption: 'Category' },
    //                                 { fieldCaption: 'Sales', function: 'SUM' } ] };
    //        return ds.queryAsync(query).then(function (result) {
    //          if (!ctx.isCurrent()) { return; }
    //          var rows = extractData(result);
    //          // ...chart rows...
    //        });
    //   2. Default charting library: Vega-Lite (vega.github.io). Vendor vega/vega-lite/vega-embed
    //      locally (no CDN), build a spec from the rows, and render with vegaEmbed(el, spec).
    //      Vega-Lite draws to SVG/Canvas, so it renders inside the sandbox. If dataapp.json records
    //      a different chartingLibrary (a user override), use that library instead.
    //   3. For plain text/DOM use safe APIs (textContent / createElement): never raw HTML with
    //      live data.
    // Until then, the starter view below confirms the live wiring works.
    // ---------------------------------------------------------------------------------------
    renderStarter(ds, fields);
    return Promise.resolve();
  }

  function runLoadAndRender() {
    var seq = ++querySeq;
    var ctx = { isCurrent: function () { return seq === querySeq; } };
    return Promise.resolve().then(function () {
      return loadAndRender(ctx);
    }).catch(function (err) {
      if (ctx.isCurrent()) {
        renderError((err && (err.message || err.errorCode)) || String(err));
      }
    });
  }

  // One user action can fire several events (e.g. a filter edit raises both FilterChanged and
  // SummaryDataChanged); the debounce collapses them into one query.
  function scheduleRequery() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      runLoadAndRender();
    }, REQUERY_DEBOUNCE_MS);
  }

  function listen(target, eventType) {
    unregisterFns.push(target.addEventListener(eventType, scheduleRequery));
  }

  // Host worksheet only: a viz extension has no confirmed way to reach the extra "wire worksheets"
  // that carry additional datasources.
  function registerRequeryListeners() {
    var wc = tableau.extensions.worksheetContent;
    var worksheet = wc && wc.worksheet;
    if (!worksheet) {
      return Promise.resolve();
    }
    listen(worksheet, tableau.TableauEventType.SummaryDataChanged);
    listen(worksheet, tableau.TableauEventType.FilterChanged);
    if (typeof worksheet.getParametersAsync !== 'function') {
      return Promise.resolve();
    }
    return worksheet.getParametersAsync().then(function (params) {
      (params || []).forEach(function (p) {
        listen(p, tableau.TableauEventType.ParameterChanged);
      });
    });
  }

  function teardown() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    querySeq++;
    unregisterFns.forEach(function (fn) {
      if (typeof fn === 'function') { fn(); }
    });
    unregisterFns = [];
  }

  function boot() {
    if (!window.tableau || !tableau.extensions) {
      renderError('Extensions API not loaded');
      return;
    }
    if (!root) {
      return;
    }
    window.addEventListener('pagehide', teardown);
    tableau.extensions.initializeAsync().then(function () {
      return getDataSources();
    }).then(function (list) {
      ds = findDataSource(list);
      if (!ds) { renderError('no data source found in the workbook'); return; }

      // read-metadata -> the fields VDS knows about for this datasource.
      var metaP = (typeof ds.readMetadataAsync === 'function')
        ? ds.readMetadataAsync().then(function (m) { return extractData(m); })
        : Promise.resolve([]);

      return metaP.then(function (f) {
        fields = f;
        return registerRequeryListeners();
      }).then(function () {
        return runLoadAndRender();
      });
    }).catch(function (err) {
      renderError((err && (err.message || err.errorCode)) || String(err));
    });
  }

  boot();
})();
