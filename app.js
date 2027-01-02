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

  /* Section names: the band number as the owner writes it, no bare numbers
     floating on their own and no spelled-out words. */
  var BAND_NAMES = {
    '100': 'قسم فيلل 100',
    '200': 'قسم فيلل 200',
    '300': 'قسم فيلل 300',
    '400': 'قسم فيلل 400',
    '500': 'قسم فيلل 500',
    'أخرى': 'قسم أخرى'
  };
  function bandName(key) { return BAND_NAMES[key] || ('قسم ' + key); }

  var STAT_DEFS = [
    { key: 'total',       label: 'كل الفلل' },
    { key: 'delivered',   label: 'متسلمة' },
    { key: 'undelivered', label: 'مش متسلمة' },
    { key: 'finishing',   label: 'ساري' },
    { key: 'expired',     label: 'منتهي' },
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

  /* Today's date in Cairo, worked out fresh every time it is asked for, so a
     villa turns منتهي on the day its permit end passes even if the page has
     been left open for days. */
  function todayKey() {
    var parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    var o = {};
    parts.forEach(function (x) { o[x.type] = x.value; });
    return (+o.year) * 10000 + (+o.month) * 100 + (+o.day);
  }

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
    notes:       ['ملاحظات', 'ملاحظة', 'تعليقات'],
    owner:       ['اسم المالك', 'المالك', 'مالك', 'owner', 'owner_name'],
    delegate:    ['اسم المفوّض', 'اسم المفوض', 'المفوّض', 'المفوض', 'delegate', 'delegate_name']
  };

  var FIELD_ORDER = ['number', 'band', 'delivery', 'finishing', 'permitStart', 'permitEnd', 'violation', 'occupancy', 'notes', 'owner', 'delegate'];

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
    if (n.indexOf('منتهي') !== -1 || n.indexOf('خلص') !== -1) return 'done';
    if (n.indexOf('متوقف') !== -1 || n.indexOf('واقف') !== -1) return 'stopped';
    if (n.indexOf('شغال') !== -1 || n.indexOf('يعمل') !== -1) return 'running';
    return 'unknown';
  }

  function classifyViolation(raw) {
    var n = norm(raw);
    if (!n) return 'unknown';
    if (n.indexOf('مخالف') !== -1) return 'yes';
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
    return v.permitEnd.key >= todayKey() ? 'valid' : 'expired';
  }

  /* حالة التشطيب is never typed or picked by hand: it comes from the two
     permit dates only, so منتهي is simply a permit end that has passed. */
  function isExpired(v) {
    return permitState(v) === 'expired';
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
        owner: cell(r, 'owner'),
        delegate: cell(r, 'delegate'),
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
    if (isExpired(v)) return pill('pill--warn', 'منتهي');
    return '<span class="empty">—</span>';
  }

  function dateCell(d) {
    if (!d) return '<span class="empty">—</span>';
    return '<span class="dates" dir="ltr">' + fmtDate(d) + '</span>';
  }

  /* The word itself, or nothing: no أيوه / لأ anywhere. */
  function violationCell(v) {
    if (v.violation === 'yes') return pill('pill--warn', 'مخالفة');
    return '<span class="empty">—</span>';
  }

  function occupancyCell(v) {
    if (v.occupancy === 'occupied') return pill('pill--ok', 'ساكنة');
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
    var noViolation = v.violation !== 'yes';
    var noOccupancy = v.occupancy !== 'occupied';
    return '<tr>' +
      '<td class="cell-villa" data-label="الفيلا"><span class="villa-num">' + esc(v.number) + '</span>' +
        (v.owner ? '<span class="villa-owner"><span class="name-lbl">المالك:</span> ' + esc(v.owner) + '</span>' : '') +
        (isEditor() && CONTACTS[v.number] && CONTACTS[v.number].ownerPhone
          ? '<span class="villa-phone" dir="ltr">' + esc(CONTACTS[v.number].ownerPhone) + '</span>' : '') +
        (v.delegate ? '<span class="villa-delegate"><span class="name-lbl">المفوّض:</span> ' + esc(v.delegate) + '</span>' : '') +
        (isEditor() && CONTACTS[v.number] && CONTACTS[v.number].delegatePhone
          ? '<span class="villa-phone" dir="ltr">' + esc(CONTACTS[v.number].delegatePhone) + '</span>' : '') +
        (pendingMap[v.number] ? '<span class="pending-tag">مستني النت</span>' : '') +
        (isEditor() ? '<button class="edit-btn" type="button" data-villa="' + esc(v.number) + '" aria-label="تعديل الفيلا ' + esc(v.number) + '">✎</button>' : '') +
      '</td>' +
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
      if (isExpired(v)) c.expired++;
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

    /* Sections open only when he taps one, so keep whichever he opened open
       across a re-render (after a save, a refresh, a filter). */
    var openBefore = {};
    Array.prototype.slice.call(bandsEl.querySelectorAll('.band')).forEach(function (b) {
      if (b.open) openBefore[b.getAttribute('data-band')] = true;
    });

    bandsEl.innerHTML = order.map(function (key) {
      var rows = state.villas.filter(function (v) { return v.band === key; });
      var c = computeCounts(rows);
      var pct = c.total ? Math.round((c.delivered / c.total) * 100) : 0;
      return '<details class="band" data-band="' + esc(key) + '"' + (openBefore[key] ? ' open' : '') + '>' +
        '<summary>' +
          '<span class="band-head">' +
            '<span class="band-title">' + esc(bandName(key)) + '</span>' +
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

    /* One section open at a time: tapping a closed one closes the others. */
    bandEls.forEach(function (b) {
      var sum = b.querySelector('summary');
      if (!sum) return;
      sum.addEventListener('click', function () {
        if (b.open) return;
        bandEls.forEach(function (o) { if (o !== b) o.open = false; });
      });
    });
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
      case 'expired':     return isExpired(v);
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

  /* ------------------------------------------------------- offline state */
  var DATA_KEY = 'ag-data';
  var QUEUE_KEY = 'ag-queue';
  var pendingMap = {};

  function readJSON(key, fallback) {
    try { var raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; }
    catch (e) { return fallback; }
  }
  function writeJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }
  function saveDataCache(csv) { writeJSON(DATA_KEY, { csv: csv, at: new Date().toISOString() }); }
  function readDataCache() {
    var d = readJSON(DATA_KEY, null);
    return d && d.csv ? d : null;
  }
  function savedLabel(at) {
    var d = new Date(at);
    if (isNaN(d.getTime())) return 'آخر بيانات محفوظة';
    var day = d.getDate() + '/' + (d.getMonth() + 1);
    var time = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' }).format(d);
    return 'آخر بيانات محفوظة · ' + day + ' · ' + time;
  }

  function queueList() {
    var q = readJSON(QUEUE_KEY, []);
    return Array.isArray(q) ? q : [];
  }
  function queueWrite(q) { writeJSON(QUEUE_KEY, q); paintNetState(); }
  function queuePatch(villa, patch) {
    var q = queueList().filter(function (e) { return e.villa !== villa; });
    q.push({ villa: villa, patch: patch, at: new Date().toISOString() });
    /* a fresh edit is not marked as needing a sign-in */
    queueWrite(q);
  }
  function queueDrop(entry) {
    queueWrite(queueList().filter(function (x) { return !(x.villa === entry.villa && x.at === entry.at); }));
  }

  function applyPatchLocally(v, patch) {
    v.deliveryRaw = patch.delivery || '';
    v.delivery = classifyDelivery(v.deliveryRaw);
    v.permitStartRaw = patch.permit_start || '';
    v.permitStart = parseDate(v.permitStartRaw);
    v.permitEndRaw = patch.permit_end || '';
    v.permitEnd = parseDate(v.permitEndRaw);
    v.violationRaw = patch.violation || '';
    v.violation = classifyViolation(v.violationRaw);
    v.occupancyRaw = patch.occupancy || '';
    v.occupancy = classifyOccupancy(v.occupancyRaw);
    v.notes = patch.notes || '';
    if (Object.prototype.hasOwnProperty.call(patch, 'owner_name')) v.owner = patch.owner_name || '';
    if (Object.prototype.hasOwnProperty.call(patch, 'delegate_name')) v.delegate = patch.delegate_name || '';
  }

  /* Re-apply edits that have not reached the server yet, so they stay on screen. */
  function applyQueuedToState() {
    var q = queueList();
    if (!q.length || !state.total) return;
    var byNum = {};
    state.villas.forEach(function (v) { byNum[v.number] = v; });
    q.forEach(function (e) { if (byNum[e.villa]) applyPatchLocally(byNum[e.villa], e.patch); });
    renderStats();
    renderBands();
    applyFilters();
  }

  function isNetworkError(err) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    var m = String((err && err.message) || err || '');
    if (err && err.name === 'TypeError') return true;
    return /Failed to fetch|NetworkError|network error|load failed|TIMEOUT|aborted|HTTP 5\d\d/i.test(m);
  }

  var flushing = false;
  /* Send the edits that were saved while there was no connection. */
  function flushQueue() {
    var q = queueList();
    if (!q.length || flushing || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      return Promise.resolve(0);
    }
    flushing = true;
    var sent = 0;
    function next(i) {
      if (i >= q.length) return Promise.resolve(sent);
      var e = q[i];
      return patchVilla(e.villa, e.patch).then(function () {
        sent++;
        queueDrop(e);
        return next(i + 1);
      }, function (err) {
        var why = String((err && err.message) || '');
        if (isNetworkError(err)) return sent;      /* still offline: keep everything */
        if (why === 'SIGNED_OUT' || /HTTP 40[13]/.test(why) || /HTTP 429/.test(why)) {
          /* Needs a sign-in (or a moment): keep the edit and say so. */
          var q2 = queueList().map(function (x) {
            return x.villa === e.villa && x.at === e.at ? { villa: x.villa, patch: x.patch, at: x.at, needsLogin: true } : x;
          });
          queueWrite(q2);
          return sent;
        }
        queueDrop(e);                              /* the server rejected the values: drop this one only */
        return next(i + 1);
      });
    }
    return next(0).then(function (n) {
      flushing = false;
      if (sent) { renderStats(); renderBands(); applyFilters(); }
      return n;
    }, function () { flushing = false; return sent; });
  }

  /* A small, always-visible mark while the page is showing saved data instead
     of the live sheet, so an offline view never looks live. */
  function paintSourceBadge() {
    var b = el('src-badge');
    if (!b) return;
    var offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
    b.hidden = (state.source === 'live') && !offline;
  }

  function paintNetState() {
    var q = queueList();
    pendingMap = {};
    q.forEach(function (e) { pendingMap[e.villa] = true; });
    var bar = el('netbar');
    var text = el('netbar-text');
    if (!bar || !text) return;
    paintSourceBadge();
    var offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
    if (offline) {
      text.textContent = q.length
        ? 'مفيش نت دلوقتي. اللي على الشاشة آخر بيانات اتحفظت على الموبايل، وفي ' + fmtNum(q.length) + ' تعديل مستني النت — هيتّبعت لوحده أول ما يرجع.'
        : 'مفيش نت دلوقتي. اللي على الشاشة آخر بيانات اتحفظت على الموبايل، وأول ما النت يرجع هيتحدّث لوحده.';
      bar.hidden = false;
      bar.classList.remove('netbar--wait');
      return;
    }
    if (q.length) {
      var needsLogin = q.some(function (e) { return e.needsLogin; });
      text.textContent = needsLogin
        ? 'في ' + fmtNum(q.length) + ' تعديل محفوظ على الموبايل. ادخل بحسابك وهيتّبعت لوحده.'
        : 'في ' + fmtNum(q.length) + ' تعديل اتحفظ على الموبايل ومستني النت. هيتّبعت لوحده أول ما يرجع.';
      bar.hidden = false;
      bar.classList.add('netbar--wait');
      return;
    }
    bar.hidden = true;
    bar.classList.remove('netbar--wait');
  }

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
    paintSourceBadge();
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
    var text = 'تعذّر تحميل بيانات الفلل. تأكّد من اتصال الإنترنت ثم أعد المحاولة.';
    if (kind === 'notpublic') {
      text = 'البيانات مش متاحة للقراءة دلوقتي. جرّب تحديث الصفحة بعد شوية.';
    } else if (kind === 'empty') {
      title = 'لا توجد بيانات';
      text = 'مفيش صفوف فلل في البيانات دلوقتي.';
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

    var settled = false;
    var timer = null;
    var req = new Promise(function (resolve, reject) {
      timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('TIMEOUT'));
      }, LIVE_TIMEOUT);
      sbFetchVillas().then(function (text) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          applyCsv(text);
          saveDataCache(text);
          state.source = 'live';
          stampUpdated();
          resolve();
        } catch (e) { reject(e); }
      }, function (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });

    return req.then(
      function () { clearTimeout(timer); setBusy(false); return null; },
      function (err) {
        clearTimeout(timer);
        setBusy(false);
        var aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err.message || '')));
        return aborted ? new Error('TIMEOUT') : (err || new Error('FETCH_FAILED'));
      }
    );
  }

  /* Quiet background refresh: never blanks the page, keeps the saved data if the
     network is gone. */
  function refreshQuietly(onFail) {
    fetchLive(true).then(function (err) {
      if (!err) {
        applyQueuedToState();
        paintNetState();
        return;
      }
      var cached = readDataCache();
      if (state.source === 'snapshot') updatedEl.textContent = cached ? savedLabel(cached.at) : snapshotLabel();
      paintNetState();
      if (onFail) onFail(err);
    });
  }

  function boot() {
    /* 1. Paint what is already on the phone: the last data this page saved.
          Works with the network cut, before any request is made. */
    var cached = readDataCache();
    var painted = false;
    if (cached) {
      try {
        applyCsv(cached.csv);
        state.source = 'snapshot';
        updatedEl.textContent = savedLabel(cached.at);
        paintSourceBadge();
        applyQueuedToState();
        painted = true;
      } catch (e) { painted = false; }
    }

    if (painted) { refreshQuietly(); return; }

    /* 2. Nothing saved yet: paint the copy bundled with the page, which the
          offline cache also keeps, so it shows even with no network at all. */
    fetch(SNAPSHOT_URL + '?v=' + encodeURIComponent(SNAPSHOT_AT.slice(0, 16)), { cache: 'no-store', credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (text) {
        applyCsv(text);
        state.source = 'snapshot';
        updatedEl.textContent = snapshotLabel();
        paintSourceBadge();
        applyQueuedToState();
        refreshQuietly();
      })
      .catch(function () {
        /* No saved copy and no bundled sheet: try the live sheet, which still has
           a hard timeout, so the page can never sit loading forever. */
        setLoading();
        refreshQuietly(function (err) {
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
        if (!err) { applyQueuedToState(); paintNetState(); return; }
        var cached = readDataCache();
        if (state.source === 'snapshot') updatedEl.textContent = cached ? savedLabel(cached.at) : snapshotLabel();
        else stampUpdated();
        paintSourceBadge();
        paintNetState();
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


  /* ------------------------------------------------------------- editor */

  var SB_URL = 'https://jrcjlpmwfufwovxphlvp.supabase.co';
  var SB_KEY = 'sb_publishable_RpiqGg3IxSui9UuoExQQ_g_T1DIGWcd';
  var OWNER_EMAIL = 'alkarmagates1@gmail.com';
  var SESSION_KEY = 'ag-session';
  /* Nobody stays signed in: the session lives in this tab only, so opening the
     site or the installed app again asks for the email and PIN. A session also
     ends after this many minutes without any use. */
  var IDLE_LOCK_MINUTES = 30;

  var COLS = ['villa', 'band', 'delivery', 'permit_start', 'permit_end', 'finishing', 'violation', 'occupancy', 'notes', 'owner_name', 'delegate_name'];
  var CSV_HEAD = 'رقم الفيلا,القسم,التسليم,تصريح بداية,تصريح نهاية,حالة التشطيب,مخالفة,السكن,ملاحظات,اسم المالك,اسم المفوّض';

  /* Phone numbers are private: they live in their own table, are fetched only
     with a signed-in token, and are never written to the phone's storage, so
     an unsigned visitor never receives them at all. */
  var CONTACTS = {};

  var session = null;
  var veil = null;
  var editing = null;
  /* What the delegate fields held when the form opened, so an untouched pair
     is never written back (and an unloaded pair can never delete a record). */
  var contactOrig = { ownerPhone: '', delegatePhone: '' };

  function csvCell(v) {
    var t = v == null ? '' : String(v);
    return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  }

  function rowsToCsv(rows) {
    var out = [CSV_HEAD];
    rows.forEach(function (r) {
      out.push(COLS.map(function (k) { return csvCell(r[k]); }).join(','));
    });
    return out.join('\n');
  }

  function sbFetchVillas() {
    var url = SB_URL + '/rest/v1/villas?select=' + COLS.join(',') + '&order=villa.asc';
    return fetch(url, {
      cache: 'no-store',
      headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY }
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (rows) {
      if (!rows || !rows.length) throw new Error('EMPTY_SHEET');
      return rowsToCsv(rows);
    });
  }

  function readSession() {
    /* Anything an older version left in localStorage is dropped: that was the
       remembered login, and it must not keep anyone signed in. */
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
    try { session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { session = null; }
    return session;
  }

  function storeSession(s) {
    session = s;
    if (!s) {
      CONTACTS = {};
      if (state && state.total) { renderBands(); applyFilters(); }
    }
    try {
      if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
      else sessionStorage.removeItem(SESSION_KEY);
    } catch (e) {}
  }

  function adoptAuthHash() {
    var h = location.hash || '';
    if (h.indexOf('access_token=') === -1) return false;
    var q = {};
    h.replace(/^#/, '').split('&').forEach(function (kv) {
      var i = kv.indexOf('=');
      if (i > 0) q[decodeURIComponent(kv.slice(0, i))] = decodeURIComponent(kv.slice(i + 1));
    });
    if (!q.access_token) return false;
    var jw = null;
    try { jw = JSON.parse(atob(q.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { jw = null; }
    storeSession({
      access_token: q.access_token,
      refresh_token: q.refresh_token || '',
      expires_at: Date.now() + (parseInt(q.expires_in || '3600', 10) * 1000),
      email: (jw && jw.email) || OWNER_EMAIL
    });
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    return true;
  }

  function refreshSession() {
    if (!session || !session.refresh_token) return Promise.reject(new Error('NO_REFRESH'));
    return fetch(SB_URL + '/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      headers: { apikey: SB_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: session.refresh_token })
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      storeSession({
        access_token: d.access_token,
        refresh_token: d.refresh_token,
        expires_at: Date.now() + ((d.expires_in || 3600) * 1000),
        email: (session && session.email) || OWNER_EMAIL
      });
      return session;
    });
  }

  function validSession() {
    if (!session || !session.access_token) return Promise.resolve(null);
    if (session.expires_at && session.expires_at - 60000 > Date.now()) return Promise.resolve(session);
    return refreshSession().catch(function () { storeSession(null); return null; });
  }

  function isEditor() {
    return !!(session && session.access_token);
  }

  function sendMagicLink(email) {
    return fetch(SB_URL + '/auth/v1/otp', {
      method: 'POST',
      headers: { apikey: SB_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email || OWNER_EMAIL, create_user: false })
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error(t); });
      return true;
    });
  }

  function patchVilla(villa, patch) {
    return validSession().then(function (s) {
      if (!s) throw new Error('SIGNED_OUT');
      return fetch(SB_URL + '/rest/v1/villas?villa=eq.' + encodeURIComponent(villa), {
        method: 'PATCH',
        headers: {
          apikey: SB_KEY,
          Authorization: 'Bearer ' + s.access_token,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(patch)
      });
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error(t); });
      return r.json();
    }).then(function (rows) {
      if (!Array.isArray(rows) || !rows.length) throw new Error('NOT_SAVED');
      return rows;
    });
  }

  /* Private delegate records: only ever requested with the manager's token. */
  function loadContacts() {
    if (!isEditor()) return Promise.resolve();
    return validSession().then(function (s) {
      if (!s) return null;
      return fetch(SB_URL + '/rest/v1/villa_contacts?select=villa,owner_phone,delegate_phone', {
        cache: 'no-store',
        headers: authHeaders()
      }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (rows) {
        CONTACTS = {};
        (rows || []).forEach(function (r) {
          if (!r || !r.villa) return;
          CONTACTS[r.villa] = { ownerPhone: r.owner_phone || '', delegatePhone: r.delegate_phone || '' };
        });
        if (state.total) { renderBands(); applyFilters(); }
      });
    }).catch(function () { /* no private numbers on screen beats a broken page */ });
  }

  function saveContacts(villa, ownerPhone, delegatePhone) {
    return validSession().then(function (s) {
      if (!s) throw new Error('SIGNED_OUT');
      return fetch(SB_URL + '/rest/v1/villa_contacts', {
        method: 'POST',
        headers: authHeaders({
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal'
        }),
        body: JSON.stringify({
          villa: villa,
          owner_phone: ownerPhone || null,
          delegate_phone: delegatePhone || null
        })
      });
    }).then(function (r) {
      if (r && !r.ok) throw new Error('CONTACTS_NOT_SAVED');
    });
  }

  /* --------------------------------------------------------- editor chrome */

  function authToken(grant, body) {
    return fetch(SB_URL + '/auth/v1/token?grant_type=' + grant, {
      method: 'POST',
      headers: { apikey: SB_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      if (r.status === 429) throw new Error('THROTTLED');
      if (r.status === 400 || r.status === 401) {
        return r.text().then(function (t) {
          throw new Error(t.indexOf('user_banned') > -1 ? 'BANNED' : 'WRONG_PIN');
        });
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      storeSession({
        access_token: d.access_token,
        refresh_token: d.refresh_token,
        expires_at: Date.now() + ((d.expires_in || 3600) * 1000),
        email: (d.user && d.user.email) || OWNER_EMAIL
      });
      try { localStorage.setItem('ag-email', session.email); } catch (e) {}
      return session;
    });
  }

  function sessionEmail() {
    return (session && session.email) || OWNER_EMAIL;
  }

  function signInWithPin(email, pin) {
    return authToken('password', { email: email, password: pin });
  }

  /* The database counts wrong attempts per account and locks it for a while,
     so the same lock holds from any tab or any phone. If the guard itself is
     unreachable we fall back to the normal sign-in, so a database hiccup can
     never keep the owner out. */
  function loginGuard(email, pin) {
    return fetch(SB_URL + '/rest/v1/rpc/villa_login', {
      method: 'POST',
      headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_email: email, p_pin: pin })
    }).then(function (r) {
      if (!r.ok) throw new Error('GUARD_DOWN');
      return r.json();
    }).catch(function () { return null; });
  }

  function fetchUser() {
    return validSession().then(function (s) {
      if (!s) return null;
      return fetch(SB_URL + '/auth/v1/user', {
        headers: { apikey: SB_KEY, Authorization: 'Bearer ' + s.access_token }
      }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });
    });
  }

  function setPin(pin) {
    return validSession().then(function (s) {
      if (!s) throw new Error('SIGNED_OUT');
      return fetch(SB_URL + '/auth/v1/user', {
        method: 'PUT',
        headers: {
          apikey: SB_KEY,
          Authorization: 'Bearer ' + s.access_token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ password: pin, data: { has_pin: true } })
      });
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error('PIN_REJECTED'); });
      return true;
    });
  }

  function pinValid(pin) {
    return /^[0-9]{6}$/.test(pin);
  }

  var adminOpen = (location.hash === '#admin');

  function ensureAdminToggle() {
    var wrap = document.querySelector('.utility-actions') || document.querySelector('.utility-inner');
    if (!wrap || el('admin-toggle')) return;
    var b = document.createElement('button');
    b.type = 'button';
    b.id = 'admin-toggle';
    b.className = 'admin-toggle';
    b.setAttribute('aria-label', 'دخول');
    b.setAttribute('title', 'دخول');
    b.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.2" r="3.5"/><path d="M4.8 19.6c1.5-3.3 4.1-5 7.2-5s5.7 1.7 7.2 5"/></svg>';
    b.addEventListener('click', function () {
      adminOpen = !adminOpen;
      if (adminOpen) {
        if (!isEditor() && location.hash !== '#admin') {
          try { history.replaceState(null, '', location.pathname + location.search + '#admin'); } catch (e) {}
        }
        renderAdminBar();
        var pinEl = el('pin-in');
        if (pinEl) pinEl.focus();
        window.scrollTo(0, 0);
      }
      applyAdminVisibility();
    });
    wrap.appendChild(b);
  }

  function applyAdminVisibility() {
    var bar = el('admin-bar');
    if (bar) bar.hidden = !adminOpen;
    var t = el('admin-toggle');
    if (t) t.classList.toggle('is-on', adminOpen);
  }

  function refreshAdmin() {
    renderAdminBar();
    applyAdminVisibility();
  }

  function adminBar() {
    var bar = el('admin-bar');
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = 'admin-bar';
    bar.className = 'admin-bar';
    bar.hidden = true;
    document.body.appendChild(bar);
    return bar;
  }

  var hasPin = null;

  function renderAdminBar() {
    var bar = adminBar();

    if (isEditor()) {
      bar.hidden = false;
      if (hasPin === false) {
        bar.innerHTML =
          '<span class="admin-note">اختر رقماً سرياً من 6 أرقام، هتستخدمه للدخول بعد كده</span>' +
          '<input class="pin-input" id="pin-new" type="password" inputmode="numeric" autocomplete="new-password" maxlength="6" pattern="[0-9]*" dir="ltr" placeholder="••••••" aria-label="الرقم السري">' +
          '<button class="btn" type="button" id="pin-save">حفظ الرقم</button>' +
          '<p class="admin-msg" id="admin-msg" hidden></p>';
        var msg = el('admin-msg');
        var input = el('pin-new');
        el('pin-save').addEventListener('click', function () {
          var pin = (input.value || '').trim();
          msg.hidden = true;
          if (!pinValid(pin)) {
            msg.hidden = false;
            msg.textContent = 'الرقم لازم يكون 6 أرقام بالظبط.';
            return;
          }
          el('pin-save').disabled = true;
          setPin(pin).then(function () {
            hasPin = true;
            renderAdminBar();
          }, function () {
            el('pin-save').disabled = false;
            msg.hidden = false;
            msg.textContent = 'تعذّر حفظ الرقم، جرّب رقماً آخر.';
          });
        });
        return;
      }
      bar.innerHTML =
        '<span class="admin-note">أنت في وضع التعديل: اضغط القلم بجانب أي فيلا لتعديل بياناتها</span>' +
        '<button class="btn btn--ghost" type="button" id="open-settings">الإعدادات</button>' +
        '<button class="btn btn--ghost admin-out" type="button" id="admin-out">إنهاء التعديل</button>';
      el('admin-out').addEventListener('click', function () {
        storeSession(null);
        location.reload();
      });
      el('open-settings').addEventListener('click', openSettings);
      return;
    }

    if (location.hash === '#admin') {
      bar.hidden = false;
      bar.innerHTML =
        '<span class="admin-note">دخول: اكتب بريدك الإلكتروني والرقم السري</span>' +
        '<input class="pin-input pin-input--email" id="admin-email" type="email" dir="ltr" autocomplete="username" placeholder="بريدك الإلكتروني" aria-label="بريدك الإلكتروني">' +
        '<input class="pin-input" id="pin-in" type="password" inputmode="numeric" autocomplete="current-password" maxlength="6" pattern="[0-9]*" dir="ltr" placeholder="••••••" aria-label="الرقم السري">' +
        '<button class="btn" type="button" id="pin-login">دخول</button>' +
        '<button class="btn btn--ghost" type="button" id="pin-forgot">نسيت الرقم؟ ابعتلي رابط</button>' +
        '<p class="admin-msg" id="admin-msg" hidden></p>';
      var m3 = el('admin-msg');
      var mailIn = el('admin-email');
      /* Everyone signs in with their own address, so the field starts empty. */
      el('pin-login').addEventListener('click', function () {
        var pin = (el('pin-in').value || '').trim();
        var mail = (mailIn.value || '').trim().toLowerCase();
        m3.hidden = true;
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) {
          m3.hidden = false;
          m3.textContent = 'اكتب البريد الإلكتروني.';
          return;
        }
        if (!pinValid(pin)) {
          m3.hidden = false;
          m3.textContent = 'الرقم لازم يكون 6 أرقام بالظبط.';
          return;
        }
        el('pin-login').disabled = true;
        loginGuard(mail, pin).then(function (gate) {
          if (gate && gate.locked) {
            var mins = Math.max(1, Math.ceil((gate.seconds_left || 0) / 60));
            throw new Error('LOCKED:' + mins);
          }
          if (gate && gate.ok === false && typeof gate.left === 'number') {
            throw new Error('WRONG_LEFT:' + gate.left);
          }
          return signInWithPin(mail, pin);
        }).then(function () {
          location.reload();
        }, function (err) {
          el('pin-login').disabled = false;
          m3.hidden = false;
          var why = String(err.message);
          if (why.indexOf('LOCKED:') === 0) {
            m3.textContent = 'الحساب مقفول مؤقتًا بعد محاولات غلط كتير. جرّب تاني بعد ' + why.split(':')[1] + ' دقيقة.';
            return;
          }
          if (why.indexOf('WRONG_LEFT:') === 0) {
            var left = why.split(':')[1];
            m3.textContent = 'البريد أو الرقم مش صح. فاضل ' + left + ' محاولة قبل ما الحساب يتقفل ربع ساعة.';
            return;
          }
          m3.textContent = why === 'THROTTLED'
            ? 'محاولات كتير في وقت قصير. استنى شوية وجرّب تاني.'
            : (why === 'BANNED'
              ? 'الحساب ده موقوف. كلم صاحب الموقع.'
              : 'البريد أو الرقم مش صح. جرّب تاني.');
        });
      });
      el('pin-forgot').addEventListener('click', function () {
        var btn = el('pin-forgot');
        btn.disabled = true;
        btn.textContent = 'جارٍ الإرسال…';
        sendMagicLink((mailIn.value || '').trim().toLowerCase()).then(function () {
          btn.textContent = 'تم الإرسال، راجع بريدك';
        }, function () {
          btn.disabled = false;
          btn.textContent = 'الإرسال مش متاح دلوقتي، جرّب بعد شوية';
        });
      });
      return;
    }

    bar.hidden = true;
  }

  var COVER_KEY = 'cover_url';
  var THEME_KEY = 'theme';

  function authHeaders(extra) {
    var h = { apikey: SB_KEY, Authorization: 'Bearer ' + (session ? session.access_token : SB_KEY) };
    if (extra) { Object.keys(extra).forEach(function (k) { h[k] = extra[k]; }); }
    return h;
  }

  function publicCover() {
    return fetch(SB_URL + '/rest/v1/settings?key=eq.' + COVER_KEY + '&select=value', {
      cache: 'no-store', headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY }
    }).then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        var url = rows && rows.length ? rows[0].value : null;
        if (url) writeJSON('ag-cover', url);
        return url || readJSON('ag-cover', null);
      })
      .catch(function () { return readJSON('ag-cover', null); });
  }

  function applyCover(url) {
    var img = document.querySelector('.hero-img');
    if (!img || !url) return;
    img.removeAttribute('srcset');
    /* If the saved cover cannot be loaded (no connection and never stored),
       fall back to the photo that ships with the page instead of a broken image. */
    img.onerror = function () {
      img.onerror = null;
      img.src = 'hero-1280.jpg';
    };
    img.src = url;
  }

  function themeNow() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  function applyTheme(mode) {
    var dark = mode === 'dark';
    if (dark) document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
    try { localStorage.setItem('ag-theme', dark ? 'dark' : 'light'); } catch (e) {}
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#0a1014' : '#0a1018');
    updateThemeButton();
  }

  function publicTheme() {
    return fetch(SB_URL + '/rest/v1/settings?key=eq.' + THEME_KEY + '&select=value', {
      cache: 'no-store', headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY }
    }).then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        var v = rows && rows.length ? rows[0].value : null;
        if (v === 'dark' || v === 'light') applyTheme(v);
        return v;
      })
      .catch(function () { return null; });
  }

  function updateThemeButton() {
    var btn = el('set-theme');
    if (!btn) return;
    var dark = themeNow() === 'dark';
    btn.textContent = dark ? 'رجّعه فاتح' : 'خلّيه غامق';
    var st = el('set-theme-state');
    if (st) st.textContent = dark ? 'الموقع دلوقتي غامق.' : 'الموقع دلوقتي فاتح.';
  }

  function toggleTheme() {
    var next = themeNow() === 'dark' ? 'light' : 'dark';
    var btn = el('set-theme');
    var m = el('set-theme-msg');
    m.hidden = false;
    m.textContent = 'جارٍ الحفظ…';
    btn.disabled = true;
    validSession().then(function (s) {
      if (!s) throw new Error('SIGNED_OUT');
      return fetch(SB_URL + '/rest/v1/settings', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify([{ key: THEME_KEY, value: next }])
      });
    }).then(function (r) {
      if (!r.ok) throw new Error('SAVE');
      btn.disabled = false;
      applyTheme(next);
      m.textContent = 'تم تغيير اللون.';
    }, function () {
      btn.disabled = false;
      m.textContent = 'تعذّر تغيير اللون. جرّب تاني.';
    });
  }

  function uploadCover() {
    var f = el('set-file').files && el('set-file').files[0];
    var m = el('set-img-msg');
    m.hidden = false;
    if (!f) { m.textContent = 'اختار صورة الأول.'; return; }
    var ok = ['image/jpeg', 'image/png', 'image/webp'];
    if (ok.indexOf(f.type) === -1) { m.textContent = 'الصورة لازم تكون jpg أو png أو webp.'; return; }
    if (f.size > 3 * 1024 * 1024) { m.textContent = 'الصورة كبيرة. الحد الأقصى 3 ميجا.'; return; }

    var ext = f.type === 'image/png' ? 'png' : (f.type === 'image/webp' ? 'webp' : 'jpg');
    var name = 'cover-' + Date.now() + '.' + ext;
    var btn = el('set-upload');
    btn.disabled = true;
    m.textContent = 'جارٍ الرفع…';

    validSession().then(function (s) {
      if (!s) throw new Error('SIGNED_OUT');
      return fetch(SB_URL + '/storage/v1/object/covers/' + name, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': f.type, 'x-upsert': 'true' }),
        body: f
      });
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error('UPLOAD'); });
      var url = SB_URL + '/storage/v1/object/public/covers/' + name;
      return fetch(SB_URL + '/rest/v1/settings', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify([{ key: COVER_KEY, value: url }])
      }).then(function (r2) {
        if (!r2.ok) throw new Error('SAVE');
        return url;
      });
    }).then(function (url) {
      btn.disabled = false;
      m.textContent = 'تم تغيير الصورة.';
      applyCover(url);
    }, function () {
      btn.disabled = false;
      m.textContent = 'تعذّر رفع الصورة. جرّب صورة أصغر أو نوع تاني.';
    });
  }

  var PEOPLE = [];
  var MY_ROLE = null;

  function rpc(name, args) {
    return validSession().then(function (s) {
      if (!s) throw new Error('SIGNED_OUT');
      return fetch(SB_URL + '/rest/v1/rpc/' + name, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(args || {})
      });
    }).then(function (r) {
      return r.text().then(function (t) {
        if (!r.ok) {
          var msg = t;
          try { msg = (JSON.parse(t) || {}).message || t; } catch (e) {}
          throw new Error(msg);
        }
        return t ? JSON.parse(t) : null;
      });
    });
  }

  function errText(e) {
    var t = String((e && e.message) || '');
    if (t.indexOf('not_owner') > -1) return 'ده لصاحب الموقع بس.';
    if (t.indexOf('exists') > -1) return 'البريد ده متسجل قبل كده.';
    if (t.indexOf('bad_email') > -1) return 'اكتب بريد صحيح.';
    if (t.indexOf('bad_pin') > -1) return 'الرقم لازم 6 أرقام.';
    if (t.indexOf('bad_name') > -1) return 'اكتب الاسم.';
    if (t.indexOf('bad_role') > -1) return 'الدور غير معروف.';
    if (t.indexOf('owner') > -1) return 'مش ممكن تحظر أو تشيل صاحب الموقع.';
    if (t.indexOf('same_person') > -1) return 'ده حسابك إنت.';
    if (t.indexOf('not_a_member') > -1) return 'الحساب ده مش موجود في القايمة.';
    if (t.indexOf('SIGNED_OUT') > -1) return 'لازم تدخل الأول.';
    return 'حصلت مشكلة، جرّب تاني.';
  }

  function fmtWhen(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    var now = new Date();
    var hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    if (d.toDateString() === now.toDateString()) return 'النهاردة ' + hm;
    return d.getDate() + '/' + (d.getMonth() + 1) + '/' + d.getFullYear();
  }

  function telHref(p) {
    var d = String(p || '').replace(/[^0-9+]/g, '');
    if (d.indexOf('00') === 0) d = '+' + d.slice(2);
    else if (d.charAt(0) === '0') d = '+20' + d.slice(1);
    return 'tel:' + d;
  }

  /* ------------------------------------------------------------- engineers */

  function loadPeople() {
    var list = el('set-people');
    if (!list) return;
    list.innerHTML = '<li>جارٍ التحميل…</li>';
    rpc('people_list').then(function (rows) {
      PEOPLE = rows || [];
      var mine = PEOPLE.filter(function (p) { return p.email === sessionEmail(); })[0];
      MY_ROLE = mine ? mine.role : null;
      renderPeople();
    }, function () {
      list.innerHTML = '<li>تعذّر تحميل القايمة.</li>';
    });
  }

  function renderPeople() {
    var list = el('set-people');
    if (!list) return;
    var box = el('set-people-add');
    if (box) box.style.display = (MY_ROLE === 'owner') ? '' : 'none';
    if (!PEOPLE.length) { list.innerHTML = '<li>مفيش حد مسجل.</li>'; return; }
    list.innerHTML = PEOPLE.map(function (p) {
      var when = p.last_sign_in_at ? fmtWhen(p.last_sign_in_at) : 'لسه ما دخلش';
      var roleLabel = p.role === 'owner' ? '' : (p.role === 'engineer' ? '<span class="pill">مهندس</span>' : '<span class="pill">مدير</span>');
      var tags = (p.role === 'owner' ? '<span class="pill pill--ok">صاحب الموقع</span>' : '') + ' ' + roleLabel +
                 (p.blocked ? ' <span class="pill pill--warn">محظور</span>' : '');
      var acts = '';
      if (MY_ROLE === 'owner' && p.role !== 'owner') {
        acts = '<select class="role-sel" data-role="' + esc(p.email) + '" aria-label="الدور">' +
                 '<option value="admin"' + (p.role === 'engineer' ? '' : ' selected') + '>مدير</option>' +
                 '<option value="engineer"' + (p.role === 'engineer' ? ' selected' : '') + '>مهندس</option>' +
               '</select>' +
               '<button class="btn btn--ghost" type="button" data-pin="' + esc(p.email) + '">تغيير الرقم</button>' +
               '<button class="btn btn--ghost" type="button" data-block="' + esc(p.email) + '" data-on="' + (p.blocked ? '0' : '1') + '">' + (p.blocked ? 'إلغاء الحظر' : 'حظر') + '</button>' +
               '<button class="btn btn--ghost" type="button" data-del="' + esc(p.email) + '">إزالة</button>' +
               '<button class="btn btn--ghost" type="button" data-own="' + esc(p.email) + '">انقل الملكية</button>';
      }
      return '<li class="person" data-mail="' + esc(p.email) + '">' +
        '<div class="person-id"><span class="person-name">' + esc(p.name) + ' ' + tags + '</span>' +
        '<span class="person-mail" dir="ltr">' + esc(p.email) + '</span>' +
        '<span class="person-when">آخر دخول: ' + esc(when) + '</span></div>' +
        '<div class="person-acts">' + acts + '</div></li>';
    }).join('');
    Array.prototype.forEach.call(list.querySelectorAll('[data-role]'), function (sel) {
      sel.addEventListener('change', function () {
        var m = el('set-people-msg');
        m.hidden = false;
        m.textContent = 'جارٍ الحفظ…';
        rpc('people_set_role', { p_email: sel.getAttribute('data-role'), p_role: sel.value })
          .then(function () { m.textContent = 'تم.'; loadPeople(); }, function (e) { m.textContent = errText(e); });
      });
    });
    Array.prototype.forEach.call(list.querySelectorAll('[data-pin]'), function (b) {
      b.addEventListener('click', function () { askNewPin(b.getAttribute('data-pin'), b.closest('li')); });
    });
    Array.prototype.forEach.call(list.querySelectorAll('[data-block]'), function (b) {
      b.addEventListener('click', function () {
        var m = el('set-people-msg');
        m.hidden = false;
        m.textContent = 'جارٍ الحفظ…';
        rpc('people_block', { p_email: b.getAttribute('data-block'), p_block: b.getAttribute('data-on') === '1' })
          .then(function () { m.textContent = 'تم.'; loadPeople(); }, function (e) { m.textContent = errText(e); });
      });
    });
    Array.prototype.forEach.call(list.querySelectorAll('[data-own]'), function (b) {
      b.addEventListener('click', function () { askTransfer(b.getAttribute('data-own'), b.closest('li')); });
    });
    Array.prototype.forEach.call(list.querySelectorAll('[data-del]'), function (b) {
      b.addEventListener('click', function () {
        var m = el('set-people-msg');
        m.hidden = false;
        m.textContent = 'جارٍ الإزالة…';
        rpc('people_remove', { p_email: b.getAttribute('data-del') })
          .then(function () { m.textContent = 'تمت الإزالة.'; loadPeople(); }, function (e) { m.textContent = errText(e); });
      });
    });
  }

  /* Handing the site over: owner only, one person at a time, with the whole
     consequence spelled out before it happens. */
  function askTransfer(email, li) {
    var p = PEOPLE.filter(function (x) { return x.email === email; })[0] || { name: '', email: email };
    li.querySelector('.person-acts').innerHTML =
      '<p class="set-hint" style="margin:0 0 8px;line-height:1.7">هتنقل ملكية الموقع لـ <b>' + esc(p.name) + '</b> ' +
      '(<span dir="ltr">' + esc(p.email) + '</span>).<br>' +
      'بعد النقل: <b>' + esc(p.name) + '</b> يبقى صاحب الموقع، وإنت تنزل لمستوى مدير — نفس صلاحيات المهندسين، من غير صلاحيات المالك.</p>' +
      '<button class="btn" type="button" id="tr-ok">أيوة، انقل الملكية</button>' +
      '<button class="btn btn--ghost" type="button" id="tr-no">إلغاء</button>';
    el('tr-no').addEventListener('click', renderPeople);
    el('tr-ok').addEventListener('click', function () {
      var m = el('set-people-msg');
      m.hidden = false;
      m.textContent = 'جارٍ النقل…';
      rpc('transfer_ownership', { p_to_email: email }).then(function () {
        m.textContent = 'اتنقلت الملكية لـ ' + p.name + '. إنت دلوقتي مدير.';
        loadPeople();
        setTimeout(function () { location.reload(); }, 3000);
      }, function (e) { m.textContent = errText(e); });
    });
  }

  function askNewPin(email, li) {
    li.querySelector('.person-acts').innerHTML =
      '<input class="pin-input" id="pr-pin" type="password" inputmode="numeric" maxlength="6" pattern="[0-9]*" dir="ltr" placeholder="••••••" aria-label="الرقم الجديد">' +
      '<button class="btn" type="button" id="pr-save">حفظ</button>' +
      '<button class="btn btn--ghost" type="button" id="pr-cancel">إلغاء</button>';
    el('pr-cancel').addEventListener('click', renderPeople);
    el('pr-save').addEventListener('click', function () {
      var pin = (el('pr-pin').value || '').trim();
      var m = el('set-people-msg');
      m.hidden = false;
      if (!/^[0-9]{6}$/.test(pin)) { m.textContent = 'الرقم لازم 6 أرقام.'; return; }
      rpc('people_set_pin', { p_email: email, p_pin: pin }).then(function () {
        m.innerHTML = 'تم تغيير الرقم. الرقم الجديد: <b dir="ltr">' + esc(pin) + '</b> — قوله له.';
        loadPeople();
      }, function (e) { m.textContent = errText(e); });
    });
  }

  function addPerson() {
    var name = (el('set-person-name').value || '').trim();
    var email = (el('set-person-email').value || '').trim().toLowerCase();
    var pin = (el('set-person-pin').value || '').trim();
    var m = el('set-people-msg');
    m.hidden = false;
    if (name.length < 2) { m.textContent = 'اكتب اسم المهندس.'; return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { m.textContent = 'اكتب بريد صحيح.'; return; }
    if (!/^[0-9]{6}$/.test(pin)) { m.textContent = 'الرقم السري لازم 6 أرقام.'; return; }
    var btn = el('set-person-add');
    btn.disabled = true;
    m.textContent = 'جارٍ الإضافة…';
    rpc('people_add', { p_name: name, p_email: email, p_pin: pin }).then(function () {
      btn.disabled = false;
      el('set-person-name').value = '';
      el('set-person-email').value = '';
      el('set-person-pin').value = '';
      m.innerHTML = 'تمت الإضافة. الرقم المؤقت بتاعه: <b dir="ltr">' + esc(pin) + '</b><br>' +
        '<span class="set-hint">الإيميل مابعتش من الموقع. قوله الرقم بنفسك.</span>';
      loadPeople();
    }, function (e) {
      btn.disabled = false;
      m.textContent = errText(e);
    });
  }

  /* -------------------------------------------------------------- contacts */

  function loadContactRows() {
    var list = el('set-contacts');
    if (!list) return;
    list.innerHTML = '<li>جارٍ التحميل…</li>';
    fetch(SB_URL + '/rest/v1/contacts?select=id,name,phone,is_emergency&order=is_emergency.desc,name.asc', {
      cache: 'no-store', headers: authHeaders()
    }).then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) { renderContactRows(rows || []); })
      .catch(function () { list.innerHTML = '<li>تعذّر تحميل الأرقام.</li>'; });
  }

  function renderContactRows(rows) {
    var list = el('set-contacts');
    if (!list) return;
    if (!rows.length) { list.innerHTML = '<li class="contacts-empty">مفيش أرقام لسه.</li>'; return; }
    list.innerHTML = rows.map(function (c) {
      return '<li class="person" data-cid="' + esc(c.id) + '">' +
        '<div class="person-id"><span class="person-name">' + esc(c.name) +
          (c.is_emergency ? ' <span class="pill pill--warn">طوارئ</span>' : '') + '</span>' +
        '<span class="person-mail" dir="ltr">' + esc(c.phone) + '</span></div>' +
        '<div class="person-acts">' +
          '<button class="btn btn--ghost" type="button" data-emg="' + esc(c.id) + '" data-on="' + (c.is_emergency ? '0' : '1') + '">' +
            (c.is_emergency ? 'شيل علامة الطوارئ' : 'خليه طوارئ') + '</button>' +
          '<button class="btn btn--ghost" type="button" data-cedit="' + esc(c.id) + '">تعديل</button>' +
          '<button class="btn btn--ghost" type="button" data-cdel="' + esc(c.id) + '">إزالة</button>' +
        '</div></li>';
    }).join('');
    Array.prototype.forEach.call(list.querySelectorAll('[data-emg]'), function (b) {
      b.addEventListener('click', function () {
        setEmergency(b.getAttribute('data-emg'), b.getAttribute('data-on') === '1');
      });
    });
    Array.prototype.forEach.call(list.querySelectorAll('[data-cedit]'), function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-cedit');
        var c = rows.filter(function (x) { return x.id === id; })[0];
        var li = b.closest('li');
        li.innerHTML = '<div class="person-id">' +
          '<input class="pin-input pin-input--email" id="ced-name" type="text" value="' + esc(c.name) + '" aria-label="الاسم">' +
          '<input class="pin-input pin-input--email" id="ced-phone" type="tel" dir="ltr" value="' + esc(c.phone) + '" aria-label="الرقم"></div>' +
          '<div class="person-acts"><button class="btn" type="button" id="ced-save">حفظ</button>' +
          '<button class="btn btn--ghost" type="button" id="ced-cancel">إلغاء</button></div>';
        el('ced-cancel').addEventListener('click', loadContactRows);
        el('ced-save').addEventListener('click', function () { saveContactEdit(id); });
      });
    });
    Array.prototype.forEach.call(list.querySelectorAll('[data-cdel]'), function (b) {
      b.addEventListener('click', function () {
        var m = el('set-contacts-msg');
        m.hidden = false;
        m.textContent = 'جارٍ الإزالة…';
        fetch(SB_URL + '/rest/v1/contacts?id=eq.' + encodeURIComponent(b.getAttribute('data-cdel')), {
          method: 'DELETE', headers: authHeaders()
        }).then(function (r) {
          m.textContent = r.ok ? 'تمت الإزالة.' : 'تعذّرت الإزالة.';
          loadContactRows(); loadPublicContacts();
        }, function () { m.textContent = 'تعذّرت الإزالة.'; });
      });
    });
  }

  function saveContactEdit(id) {
    var name = (el('ced-name').value || '').trim();
    var phone = (el('ced-phone').value || '').trim();
    var m = el('set-contacts-msg');
    m.hidden = false;
    if (name.length < 2) { m.textContent = 'اكتب الاسم.'; return; }
    if (phone.replace(/[^0-9]/g, '').length < 7) { m.textContent = 'اكتب رقم صحيح.'; return; }
    fetch(SB_URL + '/rest/v1/contacts?id=eq.' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name: name, phone: phone })
    }).then(function (r) {
      m.textContent = r.ok ? 'تم الحفظ.' : 'تعذّر الحفظ.';
      loadContactRows(); loadPublicContacts();
    }, function () { m.textContent = 'تعذّر الحفظ.'; });
  }

  function setEmergency(id, on) {
    var m = el('set-contacts-msg');
    m.hidden = false;
    m.textContent = 'جارٍ الحفظ…';
    var clear = on
      ? fetch(SB_URL + '/rest/v1/contacts?is_emergency=eq.true', {
          method: 'PATCH',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ is_emergency: false })
        })
      : Promise.resolve();
    clear.then(function () {
      return fetch(SB_URL + '/rest/v1/contacts?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ is_emergency: on })
      });
    }).then(function (r) {
      m.textContent = r.ok ? 'تم.' : 'تعذّر الحفظ.';
      loadContactRows(); loadPublicContacts();
    }, function () { m.textContent = 'تعذّر الحفظ.'; });
  }

  function addContact() {
    var name = (el('set-contact-name').value || '').trim();
    var phone = (el('set-contact-phone').value || '').trim();
    var emg = !!(el('set-contact-emg') && el('set-contact-emg').checked);
    var m = el('set-contacts-msg');
    m.hidden = false;
    if (name.length < 2) { m.textContent = 'اكتب الاسم.'; return; }
    if (phone.replace(/[^0-9]/g, '').length < 7) { m.textContent = 'اكتب رقم صحيح.'; return; }
    var btn = el('set-contact-add');
    btn.disabled = true;
    m.textContent = 'جارٍ الإضافة…';
    var clear = emg
      ? fetch(SB_URL + '/rest/v1/contacts?is_emergency=eq.true', {
          method: 'PATCH',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ is_emergency: false })
        })
      : Promise.resolve();
    clear.then(function () {
      return fetch(SB_URL + '/rest/v1/contacts', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify([{ name: name, phone: phone, is_emergency: emg }])
      });
    }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) throw new Error('ADD');
      m.textContent = 'تمت الإضافة.';
      el('set-contact-name').value = '';
      el('set-contact-phone').value = '';
      if (el('set-contact-emg')) el('set-contact-emg').checked = false;
      loadContactRows(); loadPublicContacts();
    }, function () {
      btn.disabled = false;
      m.textContent = 'تعذّرت الإضافة. جرّب تاني.';
    });
  }

  var CONTACTS_KEY = 'ag-contacts';

  function cachedContacts() {
    var rows = readJSON(CONTACTS_KEY, null);
    return Array.isArray(rows) ? rows : null;
  }

  function loadPublicContacts() {
    var list = el('contacts-list');
    if (!list) return;

    /* Show the numbers already saved on the phone first, so they are readable
       with no connection and never blink away while the request runs. */
    var saved = cachedContacts();
    if (saved && saved.length) renderPublicContacts(saved);

    fetch(SB_URL + '/rest/v1/contacts?select=name,phone,is_emergency&order=is_emergency.desc,name.asc', {
      cache: 'no-store', headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY }
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    })
      .then(function (rows) {
        rows = rows || [];
        writeJSON(CONTACTS_KEY, rows);
        renderPublicContacts(rows);
      })
      .catch(function () {
        var keep = cachedContacts();
        if (keep && keep.length) renderPublicContacts(keep);
        else renderPublicContacts([], true);
      });
  }

  function renderPublicContacts(rows, failed) {
    var list = el('contacts-list');
    if (!list) return;
    if (!rows || !rows.length) {
      list.innerHTML = '<li class="contacts-empty">' + (failed
        ? 'مفيش نت دلوقتي، فالأرقام مش ظاهرة. هتظهر أول ما النت يرجع.'
        : 'لسه مفيش أرقام متسجلة. الأرقام هتظهر هنا أول ما تتضاف.') + '</li>';
      return;
    }
    list.innerHTML = rows.map(function (c) {
      return '<li class="contact' + (c.is_emergency ? ' contact--emergency' : '') + '">' +
        '<span class="contact-name">' + esc(c.name) +
          (c.is_emergency ? ' <span class="contact-badge">طوارئ</span>' : '') + '</span>' +
        '<a class="contact-phone" dir="ltr" href="' + esc(telHref(c.phone)) + '">' + esc(c.phone) + '</a>' +
        '</li>';
    }).join('');
  }

  var settingsEl = null;

  function buildSettings() {
    if (settingsEl) return settingsEl;
    settingsEl = document.createElement('div');
    settingsEl.className = 'veil';
    settingsEl.hidden = true;
    settingsEl.innerHTML =
      '<div class="veil-card" role="dialog" aria-modal="true" aria-labelledby="set-title">' +
        '<h2 id="set-title" class="veil-title">الإعدادات</h2>' +
        '<div class="set-block">' +
          '<h3 class="set-head">صورة الغلاف</h3>' +
          '<input id="set-file" type="file" accept="image/jpeg,image/png,image/webp">' +
          '<button class="btn" type="button" id="set-upload">حفظ الصورة</button>' +
          '<p class="admin-msg" id="set-img-msg" hidden></p>' +
        '</div>' +
        '<div class="set-block">' +
          '<h3 class="set-head">لون الموقع</h3>' +
          '<p class="set-hint" id="set-theme-state">الموقع دلوقتي فاتح.</p>' +
          '<button class="btn" type="button" id="set-theme">خلّيه غامق</button>' +
          '<p class="admin-msg" id="set-theme-msg" hidden></p>' +
        '</div>' +
        '<div class="set-block">' +
          '<h3 class="set-head">المهندسين</h3>' +
          '<ul class="admin-list" id="set-people"></ul>' +
          '<div class="admin-add admin-add--stack" id="set-people-add">' +
            '<input id="set-person-name" type="text" placeholder="اسم المهندس">' +
            '<input id="set-person-email" type="email" dir="ltr" placeholder="name@example.com">' +
            '<input id="set-person-pin" type="password" inputmode="numeric" maxlength="6" pattern="[0-9]*" dir="ltr" placeholder="رقم سري مؤقت (6 أرقام)">' +
            '<button class="btn" type="button" id="set-person-add">إضافة مهندس</button>' +
          '</div>' +
          '<p class="admin-msg" id="set-people-msg" hidden></p>' +
        '</div>' +
        '<div class="set-block">' +
          '<h3 class="set-head">أرقام للاستفسارات والطوارئ</h3>' +
          '<ul class="admin-list" id="set-contacts"></ul>' +
          '<div class="admin-add admin-add--stack">' +
            '<input id="set-contact-name" type="text" placeholder="الاسم">' +
            '<input id="set-contact-phone" type="tel" dir="ltr" inputmode="tel" placeholder="01xxxxxxxxx">' +
            '<label class="chk"><input id="set-contact-emg" type="checkbox"><span>خليه رقم الطوارئ</span></label>' +
            '<button class="btn" type="button" id="set-contact-add">إضافة رقم</button>' +
          '</div>' +
          '<p class="admin-msg" id="set-contacts-msg" hidden></p>' +
        '</div>' +
        '<div class="set-block">' +
          '<h3 class="set-head">تغيير الرقم السري</h3>' +
          '<label class="fld"><span>الرقم الحالي</span><input id="set-cur" type="password" inputmode="numeric" maxlength="6" pattern="[0-9]*" dir="ltr" placeholder="••••••"></label>' +
          '<label class="fld"><span>الرقم الجديد</span><input id="set-new" type="password" inputmode="numeric" maxlength="6" pattern="[0-9]*" dir="ltr" placeholder="••••••"></label>' +
          '<label class="fld"><span>تأكيد الرقم الجديد</span><input id="set-new2" type="password" inputmode="numeric" maxlength="6" pattern="[0-9]*" dir="ltr" placeholder="••••••"></label>' +
          '<button class="btn" type="button" id="set-save">حفظ الرقم الجديد</button>' +
          '<p class="admin-msg" id="set-msg" hidden></p>' +
        '</div>' +
        '<div class="veil-actions"><button class="btn btn--ghost" type="button" id="set-close">إغلاق</button></div>' +
      '</div>';
    document.body.appendChild(settingsEl);
    el('set-close').addEventListener('click', function () { settingsEl.hidden = true; });
    settingsEl.addEventListener('click', function (e) { if (e.target === settingsEl) settingsEl.hidden = true; });
    el('set-save').addEventListener('click', changePin);
    el('set-upload').addEventListener('click', uploadCover);
    el('set-person-add').addEventListener('click', addPerson);
    el('set-contact-add').addEventListener('click', addContact);
    el('set-theme').addEventListener('click', toggleTheme);
    return settingsEl;
  }

  function openSettings() {
    buildSettings();
    el('set-cur').value = '';
    el('set-new').value = '';
    el('set-new2').value = '';
    var m = el('set-msg');
    m.hidden = true;
    el('set-img-msg').hidden = true;
    el('set-people-msg').hidden = true;
    el('set-contacts-msg').hidden = true;
    el('set-theme-msg').hidden = true;
    updateThemeButton();
    settingsEl.hidden = false;
    loadPeople();
    loadContactRows();
    el('set-cur').focus();
  }

  function changePin() {
    var cur = (el('set-cur').value || '').trim();
    var nw = (el('set-new').value || '').trim();
    var nw2 = (el('set-new2').value || '').trim();
    var m = el('set-msg');
    var btn = el('set-save');
    m.hidden = false;

    if (!pinValid(cur)) { m.textContent = 'الرقم الحالي لازم يكون 6 أرقام.'; return; }
    if (!pinValid(nw)) { m.textContent = 'الرقم الجديد لازم يكون 6 أرقام بالظبط.'; return; }
    if (nw !== nw2) { m.textContent = 'الرقم الجديد والتأكيد مش زي بعض.'; return; }
    if (nw === cur) { m.textContent = 'اختار رقماً جديداً مختلف عن الحالي.'; return; }

    btn.disabled = true;
    m.textContent = 'جارٍ الحفظ…';
    authToken('password', { email: sessionEmail(), password: cur }).then(function () {
      return setPin(nw);
    }).then(function () {
      btn.disabled = false;
      m.textContent = 'تم تغيير الرقم السري.';
      el('set-cur').value = '';
      el('set-new').value = '';
      el('set-new2').value = '';
    }, function (err) {
      btn.disabled = false;
      var why = String(err.message || '');
      if (why === 'THROTTLED') m.textContent = 'محاولات كتير في وقت قصير. استنى شوية وجرّب تاني.';
      else if (why === 'WRONG_PIN') m.textContent = 'الرقم الحالي غير صحيح.';
      else m.textContent = 'تعذّر التغيير. جرّب تاني.';
    });
  }

  function buildVeil() {
    if (veil) return veil;
    veil = document.createElement('div');
    veil.className = 'veil';
    veil.hidden = true;
    veil.innerHTML =
      '<div class="veil-card" role="dialog" aria-modal="true" aria-labelledby="veil-title">' +
        '<h2 id="veil-title" class="veil-title">تعديل الفيلا <span id="veil-villa"></span></h2>' +
        '<label class="fld"><span>التسليم</span><select id="f-delivery">' +
          '<option value="متسلمة">متسلمة</option><option value="مش متسلمة">مش متسلمة</option>' +
        '</select></label>' +
        '<label class="fld"><span>اسم المالك</span><input id="f-owner" type="text" autocomplete="off"></label>' +
        '<label class="fld"><span>تصريح بداية</span><input id="f-start" type="date" dir="ltr"></label>' +
        '<label class="fld"><span>تصريح نهاية</span><input id="f-end" type="date" dir="ltr"></label>' +
        '<label class="fld"><span>مخالفة</span><select id="f-violation">' +
          '<option value="">—</option><option value="مخالفة">مخالفة</option>' +
        '</select></label>' +
        '<label class="fld"><span>السكن</span><select id="f-occupancy">' +
          '<option value="">—</option><option value="ساكنة">ساكنة</option>' +
        '</select></label>' +
        '<label class="fld fld--wide"><span>ملاحظات</span><textarea id="f-notes" rows="3"></textarea></label>' +
        '<label class="fld"><span>اسم المفوّض</span><input id="f-delegate-name" type="text" autocomplete="off"></label>' +
        '<div class="fld-group">' +
          '<p class="fld-group-title">أرقام التليفون <span class="fld-group-note">بتظهر للداخلين بس، مش للزوار</span></p>' +
          '<label class="fld"><span>تليفون المالك</span><input id="f-owner-phone" type="tel" dir="ltr" inputmode="tel" autocomplete="off"></label>' +
          '<label class="fld"><span>تليفون المفوّض</span><input id="f-delegate-phone" type="tel" dir="ltr" inputmode="tel" autocomplete="off"></label>' +
        '</div>' +
        '<p class="veil-msg" id="veil-msg" hidden></p>' +
        '<div class="veil-actions">' +
          '<button class="btn" type="button" id="veil-save">حفظ</button>' +
          '<button class="btn btn--ghost" type="button" id="veil-cancel">إلغاء</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(veil);
    el('veil-cancel').addEventListener('click', closeVeil);
    veil.addEventListener('click', function (e) { if (e.target === veil) closeVeil(); });
    el('veil-save').addEventListener('click', saveVeil);
    return veil;
  }

  function isoDate(d) {
    if (!d) return '';
    var m = String(d).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
    return '';
  }

  function closeVeil() {
    if (veil) veil.hidden = true;
    editing = null;
  }

  function openVeil(v) {
    buildVeil();
    editing = v;
    el('veil-villa').textContent = v.number;
    el('f-delivery').value = v.deliveryRaw || 'مش متسلمة';
    el('f-owner').value = v.owner || '';
    var ct = CONTACTS[v.number] || { ownerPhone: '', delegatePhone: '' };
    el('f-delegate-name').value = v.delegate || '';
    el('f-owner-phone').value = ct.ownerPhone || '';
    el('f-delegate-phone').value = ct.delegatePhone || '';
    contactOrig = { ownerPhone: ct.ownerPhone || '', delegatePhone: ct.delegatePhone || '' };
    el('f-start').value = isoDate(v.permitStartRaw);
    el('f-end').value = isoDate(v.permitEndRaw);
    el('f-violation').value = v.violation === 'yes' ? 'مخالفة' : '';
    el('f-occupancy').value = v.occupancy === 'occupied' ? 'ساكنة' : '';
    el('f-notes').value = v.notes || '';
    var msg = el('veil-msg');
    msg.hidden = true;
    msg.className = 'veil-msg';
    veil.hidden = false;
    el('f-delivery').focus();
  }

  function saveVeil() {
    if (!editing) return;
    var v = editing;
    var patch = {
      delivery: el('f-delivery').value || null,
      permit_start: el('f-start').value || null,
      permit_end: el('f-end').value || null,
      violation: el('f-violation').value || null,
      occupancy: el('f-occupancy').value || null,
      notes: el('f-notes').value.trim() || null,
      owner_name: el('f-owner').value.trim() || null
    };
    /* ساكنة clears المخالفة and both permit dates. The database enforces the
       same rule; this keeps the phone showing what the database will hold. */
    if (patch.occupancy && patch.occupancy.indexOf('ساكن') !== -1) {
      patch.violation = null;
      patch.permit_start = null;
      patch.permit_end = null;
    }
    var dName = el('f-delegate-name').value.trim();
    var oPhone = el('f-owner-phone').value.trim();
    var dPhone = el('f-delegate-phone').value.trim();
    patch.delegate_name = dName || null;
    var saveBtn = el('veil-save');
    var msg = el('veil-msg');
    saveBtn.disabled = true;
    msg.hidden = true;
    msg.className = 'veil-msg';
    patchVilla(v.number, patch).then(function (rows) {
      var saved = Array.isArray(rows) ? rows[0] : null;
      /* Take the stored row back, so fields the database cleared on its own
         (ساكنة wiping the dates and المخالفة) show as cleared straight away. */
      if (saved) {
        ['permit_start', 'permit_end', 'violation', 'occupancy'].forEach(function (k) {
          if (Object.prototype.hasOwnProperty.call(saved, k)) patch[k] = saved[k] || null;
        });
      }
      applyPatchLocally(v, patch);
      if (oPhone === contactOrig.ownerPhone && dPhone === contactOrig.delegatePhone) return null;
      return saveContacts(v.number, oPhone, dPhone).then(function () {
        CONTACTS[v.number] = { ownerPhone: oPhone, delegatePhone: dPhone };
      }, function () {
        throw new Error('CONTACTS_PENDING');
      });
    }).then(function () {
      saveBtn.disabled = false;
      closeVeil();
      renderStats();
      renderBands();
      applyFilters();
    }, function (err) {
      if (String(err && err.message) === 'CONTACTS_PENDING') {
        saveBtn.disabled = false;
        msg.hidden = false;
        msg.className = 'veil-msg veil-msg--wait';
        msg.textContent = 'بيانات الفيلا اتحفظت. أرقام التليفون لوحدها محتاجة نت، اضغط حفظ تاني لما النت يرجع.';
        renderBands();
        applyFilters();
        return;
      }
      saveBtn.disabled = false;
      msg.hidden = false;
      var why = String(err.message || '');
      if (why.indexOf('SIGNED_OUT') !== -1) {
        msg.textContent = 'انتهت الجلسة، أعد الدخول ثم حاول مرة أخرى.';
        return;
      }
      /* No connection: keep the change on the phone and send it when the
         connection is back, instead of failing and losing what he typed. */
      if (isNetworkError(err)) {
        queuePatch(v.number, patch);
        applyPatchLocally(v, patch);
        renderStats();
        renderBands();
        applyFilters();
        msg.className = 'veil-msg veil-msg--wait';
        msg.textContent = 'مفيش نت دلوقتي، فالتعديل اتحفظ على الموبايل. هيتّبعت لوحده أول ما النت يرجع.';
        return;
      }
      msg.textContent = 'تعذّر الحفظ، لم يتم تغيير أي شيء. حاول مرة أخرى.';
    });
  }

  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('.edit-btn') : null;
    if (!b) return;
    e.preventDefault();
    var num = b.getAttribute('data-villa');
    var v = (state.villas || []).filter(function (x) { return x.number === num; })[0];
    if (v) openVeil(v);
  });

  /* If the page is left open across midnight, re-render so a permit that ended
     yesterday reads منتهي without anyone touching anything. */
  (function watchDayChange() {
    var day = todayKey();
    function check() {
      if (todayKey() === day) return;
      day = todayKey();
      try { renderStats(); renderBands(); applyFilters(); } catch (e) {}
    }
    setInterval(check, 60000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
  })();

  /* ------------------------------------------------------- install (PWA) */

  /* Chrome offers install through beforeinstallprompt; iPhone Safari never
     does, so it gets a short hint instead of a button that would do nothing. */
  function setupInstall() {
    var btn = el('install-btn');
    var box = el('ios-install');
    var close = el('ios-install-close');
    var deferred = null;

    function standalone() {
      return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
             window.navigator.standalone === true;
    }
    function hideAll() {
      if (btn) btn.hidden = true;
      if (box) box.hidden = true;
    }
    if (standalone()) { hideAll(); return; }

    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferred = e;
      if (btn) btn.hidden = false;
      if (box) box.hidden = true;
    });

    window.addEventListener('appinstalled', function () {
      deferred = null;
      hideAll();
    });

    if (window.matchMedia) {
      var mq = window.matchMedia('(display-mode: standalone)');
      var onChange = function () { if (standalone()) hideAll(); };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
      else if (mq.addListener) mq.addListener(onChange);
    }

    if (btn) {
      btn.addEventListener('click', function () {
        if (!deferred) return;
        btn.disabled = true;
        var prompt = deferred;
        deferred = null;
        prompt.prompt();
        var choice = prompt.userChoice || Promise.resolve();
        choice.then(function () {
          btn.disabled = false;
          btn.hidden = true;
        }, function () {
          btn.disabled = false;
        });
      });
    }

    var ua = navigator.userAgent || '';
    var isIOS = /iPad|iPhone|iPod/.test(ua) ||
                (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var isSafari = isIOS && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    var off = false;
    try { off = localStorage.getItem('ag-ios-install-off') === '1'; } catch (e) {}
    if (box && isSafari && !off) {
      setTimeout(function () { if (!standalone()) box.hidden = false; }, 2500);
    }
    if (close) {
      close.addEventListener('click', function () {
        if (box) box.hidden = true;
        try { localStorage.setItem('ag-ios-install-off', '1'); } catch (e) {}
      });
    }
  }

  /* Leave the page open and unused for a while: ask for the PIN again. */
  (function idleLock() {
    var last = Date.now();
    function touch() { last = Date.now(); }
    ['pointerdown', 'keydown', 'touchstart', 'wheel', 'scroll'].forEach(function (ev) {
      window.addEventListener(ev, touch, { passive: true });
    });
    setInterval(function () {
      if (!session || !session.access_token) return;
      if (Date.now() - last < IDLE_LOCK_MINUTES * 60000) return;
      storeSession(null);
      location.reload();
    }, 30000);
  })();

  ensureAdminToggle();

  var footLogin = el('foot-login');
  if (footLogin) {
    footLogin.addEventListener('click', function (e) {
      e.preventDefault();
      adminOpen = true;
      if (location.hash !== '#admin') {
        try { history.replaceState(null, '', location.pathname + location.search + '#admin'); }
        catch (err) { location.hash = '#admin'; }
      }
      refreshAdmin();
      window.scrollTo(0, 0);
      var pinEl = el('pin-in');
      if (pinEl) pinEl.focus();
    });
  }

  window.addEventListener('hashchange', function () {
    adminOpen = (location.hash === '#admin');
    refreshAdmin();
  });

  var yearEl = el('foot-year');
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());

  adoptAuthHash();
  readSession();
  loadPublicContacts();
  paintNetState();
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    flushQueue().then(function (n) { if (n) load(); });
  }
  window.addEventListener('offline', function () { paintNetState(); });
  window.addEventListener('online', function () {
    paintNetState();
    flushQueue().then(function () {
      paintNetState();
      load();
      loadPublicContacts();
    });
  });
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      var hadController = !!navigator.serviceWorker.controller;
      var reloaded = false;
      /* When a newer shell takes over, show it straight away (once). */
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (!hadController || reloaded) return;
        reloaded = true;
        location.reload();
      });
      /* Ask the network for sw.js every visit instead of trusting the browser's
         cached copy, so a new version of the page lands the same day it ships. */
      navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(function (reg) {
        try { reg.update(); } catch (e) {}
      }).catch(function () {});
    });
  }
  validSession().then(function () {
    publicTheme();
    if (!isEditor()) { hasPin = null; refreshAdmin(); publicCover().then(applyCover); return load(); }
    publicCover().then(applyCover);
    return fetchUser().then(function (u) {
      hasPin = !!(u && u.user_metadata && u.user_metadata.has_pin);
      return rpc('my_status').then(function (blocked) {
        if (blocked) { storeSession(null); location.reload(); throw new Error('BLOCKED'); }
        refreshAdmin();
        load();
        loadContacts();
      }, function () {
        refreshAdmin();
        load();
        loadContacts();
      });
    }, function () {
      hasPin = true;
      refreshAdmin();
      load();
      loadContacts();
    });
  });
})();
