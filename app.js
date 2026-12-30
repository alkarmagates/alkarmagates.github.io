/* ==========================================================================
   Alkarma Gates — villa tracker
   Reads the villa sheet as CSV on every page load. Read-only: nothing here
   writes back to the sheet.
   ========================================================================== */
'use strict';

(function () {
  var SHEET_ID = '1FxL4dpZ_LcaulMy6BvyvEwR3VhaSwNHDRfbTD-utJFY';
  var CSV_URL = 'https://docs.google.com/spreadsheets/d/' + SHEET_ID + '/gviz/tq?tqx=out:csv';
  var KNOWN_BANDS = ['100', '200', '300', '400', '500'];
  var OTHER_BAND = 'أخرى';

  var STAT_DEFS = [
    { key: 'total',       label: 'كل الفلل' },
    { key: 'delivered',   label: 'متسلمة' },
    { key: 'undelivered', label: 'مش متسلمة' },
    { key: 'finishing',   label: 'تشطيب شغال' },
    { key: 'expired',     label: 'تشطيب منتهي' },
    { key: 'violation',   label: 'مخالفة' },
    { key: 'occupied',    label: 'ساكنة' }
  ];

  var el = function (id) { return document.getElementById(id); };
  var statsEl = el('stats');
  var bandsEl = el('bands');
  var statusEl = el('status');
  var resultEl = el('result');
  var searchEl = el('q');
  var updatedEl = el('updated');
  var refreshEl = el('refresh');
  var chips = Array.prototype.slice.call(document.querySelectorAll('.chip'));
  var controlsEl = el('controls');

  var state = { bands: [], total: 0, filter: 'all', query: '', loading: false, source: '' };

  var today = new Date();
  var TODAY_KEY = today.getFullYear() * 10000 + (today.getMonth() + 1) * 100 + today.getDate();

  /* ------------------------------------------------------------ helpers */

  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }

  function toLatinDigits(s) {
    return String(s).replace(/[\u0660-\u0669\u06F0-\u06F9]/g, function (d) {
      var c = d.charCodeAt(0);
      return String(c >= 0x06F0 ? c - 0x06F0 : c - 0x0660);
    });
  }

  /* Loose Arabic folding for comparisons only — never for display. */
  function norm(v) {
    if (v == null) return '';
    return toLatinDigits(String(v))
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
      .replace(/\u0640/g, '')
      .replace(/[\u064B-\u0652\u0670]/g, '')
      .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
      .replace(/\u0649/g, '\u064A')
      .replace(/\u0626/g, '\u064A')
      .replace(/\u0624/g, '\u0648')
      .replace(/\u0629/g, '\u0647')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function fmtNum(n) { return new Intl.NumberFormat('en-US').format(n); }

  /* --------------------------------------------------------- CSV parser */

  /* RFC 4180: quoted fields, "" escapes, commas and newlines inside quotes. */
  function parseCSV(text) {
    var rows = [];
    var row = [];
    var field = '';
    var inQuotes = false;
    var i = 0;
    var ch;
    text = String(text).replace(/^\uFEFF/, '');

    while (i < text.length) {
      ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
          inQuotes = false; i++; continue;
        }
        field += ch; i++; continue;
      }
      if (ch === '"') { inQuotes = true; i++; continue; }
      if (ch === ',') { row.push(field); field = ''; i++; continue; }
      if (ch === '\r') { i++; continue; }
      if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
      field += ch; i++;
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }

    return rows.filter(function (r) {
      return r.some(function (c) { return String(c).trim() !== ''; });
    });
  }

  /* ----------------------------------------------------- header mapping */

  var FIELD_ALIASES = {
    number:      ['رقم الفيلا', 'الفيلا', 'رقم', 'villa', 'number'],
    band:        ['القسم', 'قسم', 'section', 'band'],
    delivery:    ['التسليم', 'تسليم', 'حالة التسليم'],
    finishing:   ['حالة التشطيب', 'التشطيبات', 'تشطيب', 'التشطيب', 'finishing'],
    permitStart: ['تصريح بداية', 'تاريخ بداية التصريح', 'بداية التصريح', 'تاريخ البداية'],
    permitEnd:   ['تصريح نهاية', 'تاريخ نهاية التصريح', 'نهاية التصريح', 'تاريخ النهاية', 'تاريخ انتهاء التصريح'],
    violation:   ['مخالفة', 'المخالفة'],
    occupancy:   ['السكن', 'سكن', 'الإقامة'],
    notes:       ['ملاحظات', 'ملاحظة', 'تعليقات']
  };

  var FIELD_ORDER = ['number', 'band', 'delivery', 'finishing', 'permitStart', 'permitEnd', 'violation', 'occupancy', 'notes'];

  function mapHeader(headerRow) {
    var normed = headerRow.map(norm);
    var map = {};
    FIELD_ORDER.forEach(function (field, pos) {
      var aliases = FIELD_ALIASES[field].map(norm);
      var found = -1;
      for (var a = 0; a < aliases.length && found === -1; a++) {
        var idx = normed.indexOf(aliases[a]);
        if (idx !== -1) found = idx;
      }
      map[field] = found !== -1 ? found : (normed.length > pos ? pos : -1);
    });
    return map;
  }

  /* -------------------------------------------------------------- dates */

  var AR_MONTHS = {
    'يناير': 1, 'فبراير': 2, 'مارس': 3, 'أبريل': 4, 'ابريل': 4, 'إبريل': 4,
    'مايو': 5, 'يونيو': 6, 'يونيه': 6, 'يوليو': 7, 'يوليه': 7,
    'أغسطس': 8, 'اغسطس': 8, 'سبتمبر': 9, 'أكتوبر': 10, 'اكتوبر': 10,
    'نوفمبر': 11, 'ديسمبر': 12
  };
  var EN_MONTHS = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7,
    aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
  };

  function mkDate(y, m, d) {
    if (!y || !m || !d) return null;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    var probe = new Date(y, m - 1, d);
    if (probe.getFullYear() !== y || probe.getMonth() !== m - 1 || probe.getDate() !== d) return null;
    return { y: y, m: m, d: d, key: y * 10000 + m * 100 + d };
  }

  function parseDate(raw) {
    var s = toLatinDigits(String(raw == null ? '' : raw)).trim();
    if (!s) return null;

    /* drop a trailing time part: "15/01/2026 12:00:00" */
    var withTime = s.match(/^(.+?)[\sT]+\d{1,2}:\d{2}(:\d{2})?/);
    if (withTime) s = withTime[1].trim();

    var m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/);
    if (m) return mkDate(+m[1], +m[2], +m[3]);

    /* Egypt writes day first: 15/01/2026 */
    m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})$/);
    if (m) {
      var y = +m[3];
      if (y < 100) y += 2000;
      return mkDate(y, +m[2], +m[1]);
    }

    /* 15 يناير 2026 / 15 يناير، 2026 */
    m = s.match(/^(\d{1,2})\s+([^\s\d,،]+)\s*,?\s*(\d{4})$/);
    if (m) {
      var mon = AR_MONTHS[m[2]] || EN_MONTHS[m[2].slice(0, 3).toLowerCase()];
      if (mon) return mkDate(+m[3], mon, +m[1]);
    }

    /* يناير 15, 2026 / Jan 15 2026 */
    m = s.match(/^([^\s\d,،]+)\s+(\d{1,2})\s*,?\s*(\d{4})$/);
    if (m) {
      var mon2 = AR_MONTHS[m[1]] || EN_MONTHS[m[1].slice(0, 3).toLowerCase()];
      if (mon2) return mkDate(+m[3], mon2, +m[2]);
    }

    /* Sheets/Excel serial day number */
    if (/^\d{5}$/.test(s)) {
      var n = +s;
      if (n > 20000 && n < 80000) {
        var dt = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
        return mkDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
      }
    }
    return null;
  }

  function fmtDate(d) {
    if (!d) return '';
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.d) + '/' + p(d.m) + '/' + d.y;
  }

  /* ------------------------------------------------------- value logic */

  function classifyDelivery(raw) {
    var n = norm(raw);
    if (!n) return 'unknown';
    if (n.indexOf('مش متسلم') !== -1 || n.indexOf('غير متسلم') !== -1 || n.indexOf('لم تسلم') !== -1) return 'undelivered';
    if (n.indexOf('متسلم') !== -1 || n.indexOf('تم التسليم') !== -1) return 'delivered';
    return 'unknown';
  }

  function classifyFinishing(raw) {
    var n = norm(raw);
    if (!n) return 'unknown';
    if (n.indexOf('متوقف') !== -1 || n.indexOf('واقف') !== -1) return 'stopped';
    if (n.indexOf('شغال') !== -1 || n.indexOf('يعمل') !== -1) return 'running';
    return 'unknown';
  }

  function classifyViolation(raw) {
    var n = norm(raw);
    if (!n) return 'unknown';
    if (n === 'ايوه' || n === 'نعم' || n === 'yes' || n === 'true' || n === '1' || n.indexOf('ايوه') !== -1 || n.indexOf('موجود') !== -1) return 'yes';
    if (n === 'لا' || n === 'لأ' || n === 'no' || n === 'false' || n === '0' || n.indexOf('لا ') === 0 || n.indexOf('مفيش') !== -1 || n.indexOf('لا يوجد') !== -1) return 'no';
    return 'unknown';
  }

  function classifyOccupancy(raw) {
    var n = norm(raw);
    if (!n) return 'unknown';
    if (n.indexOf('ساكن') !== -1 || n.indexOf('مسكون') !== -1) return 'occupied';
    if (n.indexOf('فاضي') !== -1 || n.indexOf('خالي') !== -1 || n.indexOf('غير مسكون') !== -1) return 'vacant';
    return 'unknown';
  }

  /* The finishing stage runs between the two permit dates. No start date means
     no state at all; no end date means the permit is still running. */
  function permitState(v) {
    if (!v.permitStart) return 'none';
    if (!v.permitEnd) return 'valid';
    return v.permitEnd.key >= TODAY_KEY ? 'valid' : 'expired';
  }

  /* ------------------------------------------------------------- sheet */

  function buildVillas(rows) {
    if (!rows.length) return [];
    var header = rows[0].map(norm);
    var looksLikeHeader = header.some(function (h) {
      return h.indexOf('فيلا') !== -1 || h.indexOf('قسم') !== -1 || h.indexOf('تسليم') !== -1;
    });
    var map = mapHeader(rows[0]);
    var body = looksLikeHeader ? rows.slice(1) : rows;
    if (!looksLikeHeader) {
      map = {};
      FIELD_ORDER.forEach(function (f, i) { map[f] = i; });
    }

    var cell = function (r, f) {
      var i = map[f];
      return i == null || i < 0 || i >= r.length ? '' : String(r[i]).trim();
    };

    var villas = [];
    body.forEach(function (r) {
      var number = cell(r, 'number');
      if (!number) return;
      var bandRaw = norm(cell(r, 'band'));
      var band = KNOWN_BANDS.indexOf(bandRaw) !== -1 ? bandRaw : '';
      if (!band) {
        var lead = norm(number).match(/^(\d)/);
        band = lead ? (lead[1] + '00') : '';
        if (KNOWN_BANDS.indexOf(band) === -1) band = OTHER_BAND;
      }
      villas.push({
        number: number,
        band: band,
        delivery: classifyDelivery(cell(r, 'delivery')),
        deliveryRaw: cell(r, 'delivery'),
        finishing: classifyFinishing(cell(r, 'finishing')),
        finishingRaw: cell(r, 'finishing'),
        permitStart: parseDate(cell(r, 'permitStart')),
        permitEnd: parseDate(cell(r, 'permitEnd')),
        permitStartRaw: cell(r, 'permitStart'),
        permitEndRaw: cell(r, 'permitEnd'),
        violation: classifyViolation(cell(r, 'violation')),
        violationRaw: cell(r, 'violation'),
        occupancy: classifyOccupancy(cell(r, 'occupancy')),
        occupancyRaw: cell(r, 'occupancy'),
        notes: cell(r, 'notes'),
        searchKey: norm(number).replace(/\s+/g, '').toLowerCase()
      });
    });

    villas.sort(function (a, b) {
      return a.number.localeCompare(b.number, 'ar', { numeric: true, sensitivity: 'base' });
    });
    return villas;
  }

  function bandOrder(list) {
    var keys = [];
    list.forEach(function (v) { if (keys.indexOf(v.band) === -1) keys.push(v.band); });
    keys.sort(function (a, b) {
      if (a === OTHER_BAND) return 1;
      if (b === OTHER_BAND) return -1;
      return (+a || 0) - (+b || 0);
    });
    return keys;
  }

  /* -------------------------------------------------------------- pills */

  function pill(cls, text) {
    return '<span class="pill ' + cls + '">' + esc(text) + '</span>';
  }

  function deliveryCell(v) {
    if (v.delivery === 'delivered') return pill('pill--ok', 'متسلمة');
    if (v.delivery === 'undelivered') return pill('pill--off', 'مش متسلمة');
    if (v.deliveryRaw) return pill('pill--plain', v.deliveryRaw);
    return '<span class="empty">—</span>';
  }

  function finishingCell(v) {
    var st = permitState(v);
    if (st === 'valid') return pill('pill--ok', 'ساري');
    if (st === 'expired') return pill('pill--warn', 'منتهي');
    return '<span class="empty">—</span>';
  }

  function dateCell(d) {
    if (!d) return '<span class="empty">—</span>';
    return '<span class="dates" dir="ltr">' + fmtDate(d) + '</span>';
  }

  function violationCell(v) {
    if (v.violation === 'yes') return pill('pill--warn', 'أيوه');
    if (v.violation === 'no') return pill('pill--off', 'لأ');
    if (v.violationRaw) return pill('pill--plain', v.violationRaw);
    return '<span class="empty">—</span>';
  }

  function occupancyCell(v) {
    if (v.occupancy === 'occupied') return pill('pill--ok', 'ساكنة');
    if (v.occupancy === 'vacant') return pill('pill--off', 'فاضية');
    if (v.occupancyRaw) return pill('pill--plain', v.occupancyRaw);
    return '<span class="empty">—</span>';
  }

  function notesCell(v) {
    if (!v.notes) return '<span class="empty">—</span>';
    return '<span class="notes-text">' + esc(v.notes) + '</span>';
  }

  /* ------------------------------------------------------------- render */

  function cls(base, empty) {
    return 'class="' + base + (empty ? ' is-empty' : '') + '"';
  }

  function rowHTML(v) {
    var noFinish = permitState(v) === 'none';
    var noViolation = v.violation === 'unknown' && !v.violationRaw;
    var noOccupancy = v.occupancy === 'unknown' && !v.occupancyRaw;
    return '<tr>' +
      '<td class="cell-villa" data-label="الفيلا"><span class="villa-num">' + esc(v.number) + '</span></td>' +
      '<td class="cell-delivery" data-label="التسليم">' + deliveryCell(v) + '</td>' +
      '<td ' + cls('cell-permit-start', !v.permitStart) + ' data-label="تصريح بداية">' + dateCell(v.permitStart) + '</td>' +
      '<td ' + cls('cell-permit-end', !v.permitEnd) + ' data-label="تصريح نهاية">' + dateCell(v.permitEnd) + '</td>' +
      '<td ' + cls('cell-finish', noFinish) + ' data-label="حالة التشطيب">' + finishingCell(v) + '</td>' +
      '<td ' + cls('cell-violation', noViolation) + ' data-label="مخالفة">' + violationCell(v) + '</td>' +
      '<td ' + cls('cell-occupancy', noOccupancy) + ' data-label="السكن">' + occupancyCell(v) + '</td>' +
      '<td ' + cls('cell-notes', !v.notes) + ' data-label="ملاحظات">' + notesCell(v) + '</td>' +
    '</tr>';
  }

  function computeCounts(list) {
    var c = { total: list.length, delivered: 0, undelivered: 0, finishing: 0, expired: 0, violation: 0, occupied: 0 };
    list.forEach(function (v) {
      if (v.delivery === 'delivered') c.delivered++;
      if (v.delivery === 'undelivered') c.undelivered++;
      if (permitState(v) === 'valid') c.finishing++;
      if (v.violation === 'yes') c.violation++;
      if (v.occupancy === 'occupied') c.occupied++;
      if (permitState(v) === 'expired') c.expired++;
    });
    return c;
  }

  function renderStats() {
    var c = computeCounts(state.villas);
    statsEl.innerHTML = STAT_DEFS.map(function (d) {
      var n = c[d.key] || 0;
      var hot = (d.key === 'expired' || d.key === 'violation') && n > 0 ? ' is-hot' : '';
      var zero = n === 0 && d.key !== 'total' ? ' is-zero' : '';
      return '<div class="stat stat--' + d.key + hot + zero + '">' +
        '<span class="stat-num">' + fmtNum(n) + '</span>' +
        '<span class="stat-label">' + d.label + '</span>' +
      '</div>';
    }).join('');
    statsEl.hidden = false;
  }

  function renderBands() {
    var order = bandOrder(state.villas);
    state.bands = [];

    bandsEl.innerHTML = order.map(function (key) {
      var rows = state.villas.filter(function (v) { return v.band === key; });
      var c = computeCounts(rows);
      var pct = c.total ? Math.round((c.delivered / c.total) * 100) : 0;
      return '<details class="band" open>' +
        '<summary>' +
          '<span class="band-head">' +
            '<span class="band-title">قسم <span class="band-key">' + esc(key) + '</span></span>' +
            '<span class="band-tally">' +
              '<span class="tally tally--ok"><b>' + fmtNum(c.delivered) + '</b> متسلمة</span>' +
              '<span class="tally tally--no"><b>' + fmtNum(c.undelivered) + '</b> مش متسلمة</span>' +
            '</span>' +
          '</span>' +
          '<span class="band-count"><b>' + fmtNum(c.total) + '</b> فيلا</span>' +
          '<span class="chev" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></span>' +
          '<span class="band-bar" aria-hidden="true"><span class="band-bar-fill" style="width:' + pct + '%"></span></span>' +
        '</summary>' +
        '<div class="table-wrap">' +
          '<table>' +
            '<colgroup>' +
              '<col class="c-villa"><col class="c-delivery">' +
              '<col class="c-permit-start"><col class="c-permit-end"><col class="c-finish">' +
              '<col class="c-violation"><col class="c-occupancy"><col class="c-notes">' +
            '</colgroup>' +
            '<thead><tr>' +
              '<th scope="col">الفيلا</th>' +
              '<th scope="col">التسليم</th>' +
              '<th scope="col">تصريح بداية</th>' +
              '<th scope="col">تصريح نهاية</th>' +
              '<th scope="col">حالة التشطيب</th>' +
              '<th scope="col">مخالفة</th>' +
              '<th scope="col">السكن</th>' +
              '<th scope="col">ملاحظات</th>' +
            '</tr></thead>' +
            '<tbody>' + rows.map(rowHTML).join('') + '</tbody>' +
          '</table>' +
        '</div>' +
      '</details>';
    }).join('');

    var bandEls = Array.prototype.slice.call(bandsEl.querySelectorAll('.band'));
    state.bands = order.map(function (key, i) {
      var bEl = bandEls[i];
      return {
        key: key,
        el: bEl,
        rows: Array.prototype.slice.call(bEl.querySelectorAll('tbody tr')),
        villas: state.villas.filter(function (v) { return v.band === key; }),
        countEl: bEl.querySelector('.band-count'),
        total: bEl.querySelectorAll('tbody tr').length
      };
    });
  }

  /* ------------------------------------------------------------ filters */

  function matchesFilter(v) {
    switch (state.filter) {
      case 'undelivered': return v.delivery === 'undelivered';
      case 'violation':   return v.violation === 'yes';
      case 'expired':     return permitState(v) === 'expired';
      default:            return true;
    }
  }

  function applyFilters() {
    if (!state.bands.length) return;
    var q = norm(state.query).replace(/\s+/g, '').toLowerCase();
    var active = q !== '' || state.filter !== 'all';
    var shownTotal = 0;

    state.bands.forEach(function (band) {
      var shown = 0;
      band.villas.forEach(function (v, i) {
        var ok = (!q || v.searchKey.indexOf(q) !== -1) && matchesFilter(v);
        band.rows[i].hidden = !ok;
        if (ok) shown++;
      });
      band.el.hidden = shown === 0;
      if (shown === 0) return;
      shownTotal += shown;
      if (active) {
        band.countEl.innerHTML = '<b>' + fmtNum(shown) + '</b> من ' + fmtNum(band.total);
        band.el.open = true;
      } else {
        band.countEl.innerHTML = '<b>' + fmtNum(band.total) + '</b> فيلا';
      }
    });

    if (active) {
      resultEl.textContent = shownTotal
        ? 'عرض ' + fmtNum(shownTotal) + ' من ' + fmtNum(state.total) + ' فيلا'
        : '';
    } else {
      resultEl.textContent = '';
    }

    if (active && shownTotal === 0) {
      statusEl.innerHTML = '<div class="note"><h2>لا توجد فلل مطابقة</h2>' +
        '<p>جرّب رقماً آخر أو أزل التصفية لعرض كل الفلل.</p>' +
        '<button class="btn btn--ghost" type="button" id="reset">عرض كل الفلل</button></div>';
      var reset = el('reset');
      if (reset) reset.addEventListener('click', resetFilters);
    } else if (statusEl.querySelector('#reset')) {
      statusEl.innerHTML = '';
    }
  }

  function resetFilters() {
    state.filter = 'all';
    state.query = '';
    searchEl.value = '';
    chips.forEach(function (c) { c.setAttribute('aria-pressed', String(c.dataset.filter === 'all')); });
    applyFilters();
    searchEl.focus();
  }

  /* --------------------------------------------------------- page state */

  var SNAPSHOT_URL = 'data.csv';
  /* Capture time of data.csv. Rewrite this line whenever the snapshot is refreshed. */
  var SNAPSHOT_AT = '2026-12-30T15:11:00+02:00';
  var LIVE_TIMEOUT = 6000;

  var stampFmt = new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
    day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit'
  });

  function snapshotLabel() {
    var d = new Date(SNAPSHOT_AT);
    return isNaN(d.getTime()) ? 'بيانات محفوظة' : 'بيانات محفوظة · ' + stampFmt.format(d);
  }

  function setBusy(on) {
    refreshEl.disabled = on;
    if (on) refreshEl.classList.add('is-busy');
    else refreshEl.classList.remove('is-busy');
  }

  function setLoading() {
    state.loading = true;
    controlsEl.classList.add('is-idle');
    statusEl.innerHTML = '<div class="note note--loading"><span class="spinner" aria-hidden="true"></span><span>جارٍ تحميل بيانات الفلل…</span></div>';
    updatedEl.textContent = 'جارٍ التحميل…';
    setBusy(true);
  }

  function stampUpdated() {
    var t = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' }).format(new Date());
    updatedEl.textContent = 'آخر تحديث ' + t;
  }

  function showError(kind, detail) {
    state.loading = false;
    controlsEl.classList.add('is-idle');
    setBusy(false);
    updatedEl.textContent = 'لم يتم التحديث';
    statsEl.hidden = true;
    bandsEl.innerHTML = '';
    resultEl.textContent = '';

    var title = 'تعذّر تحميل البيانات';
    var text = 'لم نتمكّن من قراءة جدول الفلل. تأكّد من اتصال الإنترنت ثم أعد المحاولة.';
    if (kind === 'notpublic') {
      text = 'الجدول غير متاح للقراءة العامة. تأكّد من أن المشاركة مضبوطة على «أي شخص لديه الرابط يمكنه العرض».';
    } else if (kind === 'empty') {
      title = 'لا توجد بيانات';
      text = 'تم الوصول إلى الجدول لكنه لا يحتوي على صفوف فلل.';
    }

    statusEl.innerHTML = '<div class="note note--error">' +
      '<h2>' + esc(title) + '</h2>' +
      '<p>' + esc(text) + '</p>' +
      (detail ? '<p class="note-detail">' + esc(detail) + '</p>' : '') +
      '<button class="btn" type="button" id="retry">إعادة المحاولة</button>' +
    '</div>';
    var retry = el('retry');
    if (retry) retry.addEventListener('click', load);
  }

  /* Parse one CSV body and paint it. Throws on an unusable sheet. */
  function applyCsv(text) {
    var head = text.trim().slice(0, 1);
    if (head === '<') throw new Error('SHEET_NOT_PUBLIC');

    var rows = parseCSV(text);
    var villas = buildVillas(rows);
    if (!villas.length) throw new Error('EMPTY_SHEET');

    state.villas = villas;
    state.total = villas.length;
    state.loading = false;
    statusEl.innerHTML = '';
    controlsEl.classList.remove('is-idle');
    renderStats();
    renderBands();
    applyFilters();
    return villas.length;
  }

  /* Fetch the live sheet in the background. Always settles: the request is
     aborted after LIVE_TIMEOUT, so a stalled network can never hang the page. */
  function fetchLive(quiet) {
    if (!quiet) setBusy(true);

    var url = CSV_URL + (CSV_URL.indexOf('?') === -1 ? '?' : '&') + 'cb=' + Date.now();
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, LIVE_TIMEOUT);

    var req = fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    }).then(function (text) {
      applyCsv(text);
      state.source = 'live';
      stampUpdated();
    });

    return new Promise(function (resolve) {
      req.then(
        function () { clearTimeout(timer); setBusy(false); resolve(null); },
        function (err) {
          clearTimeout(timer);
          setBusy(false);
          var aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err.message || '')));
          resolve(aborted ? new Error('TIMEOUT') : (err || new Error('FETCH_FAILED')));
        }
      );
    });
  }

  function boot() {
    /* 1. Paint the bundled snapshot first: same origin, no external request,
          so the header, counters and table show even with no network at all. */
    fetch(SNAPSHOT_URL + '?v=' + encodeURIComponent(SNAPSHOT_AT.slice(0, 16)), { cache: 'no-store', credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (text) {
        applyCsv(text);
        state.source = 'snapshot';
        updatedEl.textContent = snapshotLabel();
        /* 3. Then refresh from the live sheet in the background. */
        fetchLive(true).then(function (err) {
          if (err && state.source === 'snapshot') updatedEl.textContent = snapshotLabel();
        });
      })
      .catch(function () {
        /* No usable snapshot: go straight to the live sheet, which still has a
           hard timeout, so the page can never sit in a loading state forever. */
        setLoading();
        fetchLive(true).then(function (err) {
          if (!err) return;
          var msg = String(err && err.message ? err.message : err);
          if (msg === 'SHEET_NOT_PUBLIC') showError('notpublic', '');
          else if (msg === 'EMPTY_SHEET') showError('empty', '');
          else if (msg === 'TIMEOUT') showError('network', '');
          else showError('network', msg);
        });
      });
  }

  function load() {
    /* The refresh button: re-check the live sheet without hiding what is on screen. */
    if (state.total) {
      fetchLive(false).then(function (err) {
        if (!err) return;
        if (state.source === 'snapshot') updatedEl.textContent = snapshotLabel();
        else stampUpdated();
      });
      return;
    }
    boot();
  }

  /* ------------------------------------------------------------- events */

  var searchTimer = null;
  searchEl.addEventListener('input', function () {
    clearTimeout(searchTimer);
    var val = searchEl.value;
    searchTimer = setTimeout(function () {
      state.query = val;
      applyFilters();
    }, 90);
  });

  searchEl.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && searchEl.value) {
      searchEl.value = '';
      state.query = '';
      applyFilters();
    }
  });

  chips.forEach(function (chip) {
    chip.addEventListener('click', function () {
      state.filter = chip.dataset.filter;
      chips.forEach(function (c) { c.setAttribute('aria-pressed', String(c === chip)); });
      applyFilters();
    });
  });

  refreshEl.addEventListener('click', load);

  var controls = controlsEl;
  var sentinel = document.createElement('div');
  sentinel.setAttribute('aria-hidden', 'true');
  controls.parentNode.insertBefore(sentinel, controls);
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      controls.classList.toggle('is-stuck', !entries[0].isIntersecting);
    }, { threshold: 0 }).observe(sentinel);
  }

  var yearEl = el('foot-year');
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());

  load();
})();
