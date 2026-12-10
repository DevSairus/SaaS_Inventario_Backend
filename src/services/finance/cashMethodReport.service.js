// backend/src/services/finance/cashMethodReport.service.js
//
// Informe de una caja discriminado y agrupado por medio de pago: cada
// movimiento del turno (los mismos que el cuadre, ver
// cashSessions.controller.js#filterBySession) bajo su medio -- efectivo,
// tarjeta, transferencia, otros --, con subtotal de entradas, salidas y neto
// por medio y un gran total al final. La base de apertura va como primera
// línea del efectivo.
//
// Los medios se agrupan en los mismos 4 baldes del cuadre; la columna "Medio"
// conserva el nombre original del pago (p.ej. "Nequi", "Tarjeta débito") y la
// cuenta bancaria, para no perder el detalle.
const ExcelJS = require('exceljs');
const { startReportDoc, finishReportDoc, ensureSpace } = require('../accounting/reportsPdf.service');

const DEFAULT_TZ = 'America/Bogota';
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const GROUPS = [
  ['efectivo', 'Efectivo'],
  ['tarjeta', 'Tarjeta'],
  ['transferencia', 'Transferencia'],
  ['otro', 'Otros medios'],
];

const SOURCE_LABELS = {
  opening: 'Base de apertura',
  sale: 'Venta',
  work_order: 'Abono OT',
  purchase: 'Compra',
  expense: 'Gasto',
  customer_advance: 'Anticipo recibido',
  customer_advance_refund: 'Devolución de anticipo',
  customer_return_refund: 'Reintegro por devolución',
  supplier_return_refund: 'Reintegro de proveedor',
  customer_return_reversal: 'Reversión de devolución (cliente)',
  supplier_return_reversal: 'Reversión de devolución (proveedor)',
  opening_receivable: 'Abono a saldo inicial',
  opening_payable: 'Pago de saldo inicial',
};

const METHOD_LABELS = {
  efectivo: 'Efectivo', cash: 'Efectivo', contado: 'Efectivo',
  tarjeta: 'Tarjeta', card: 'Tarjeta', credit_card: 'Tarjeta crédito', debit_card: 'Tarjeta débito',
  tarjeta_credito: 'Tarjeta crédito', tarjeta_debito: 'Tarjeta débito', credito: 'Tarjeta crédito', debito: 'Tarjeta débito',
  transferencia: 'Transferencia', transfer: 'Transferencia', pse: 'PSE', nequi: 'Nequi', daviplata: 'Daviplata',
  bancolombia: 'Bancolombia', cheque: 'Cheque', otro: 'Otro',
};

// Misma regla de baldes que el cuadre (cashSessions.controller.js#normalizeMethod).
function normalizeMethod(method) {
  const m = String(method || '').toLowerCase().trim();
  if (['efectivo', 'cash', 'contado'].includes(m)) return 'efectivo';
  if (['tarjeta', 'card', 'credit_card', 'debit_card', 'credito', 'debito', 'tarjeta_credito', 'tarjeta_debito', 'tarjeta credito', 'tarjeta debito', 'tarjeta de crédito', 'tarjeta de débito'].includes(m)) return 'tarjeta';
  if (['transferencia', 'transfer', 'transferencia bancaria', 'nequi', 'daviplata', 'pse', 'bancolombia'].includes(m)) return 'transferencia';
  return 'otro';
}

function methodLabel(method) {
  const raw = String(method || '').trim();
  if (!raw) return 'Sin medio';
  const known = METHOD_LABELS[raw.toLowerCase()];
  return known || raw.charAt(0).toUpperCase() + raw.slice(1).replace(/_/g, ' ');
}

// 'dd/mm hh:mm' en hora local; si el pago solo trae fecha, 'dd/mm'.
function formatWhen(value, timeZone = DEFAULT_TZ) {
  if (!value) return '';
  const str = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return `${str.slice(8, 10)}/${str.slice(5, 7)}`;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t) => String(parts.find((p) => p.type === t)?.value || '').padStart(2, '0');
  const day = `${get('day')}/${get('month')}`;
  // Pagos antiguos guardados solo con fecha: medianoche local => sin hora.
  return get('hour') === '00' && get('minute') === '00' ? day : `${day} ${get('hour')}:${get('minute')}`;
}

/**
 * Agrupa los movimientos de la caja por medio de pago.
 * @param {object} p
 * @param {Array}  p.transactions  movimientos de buildCashFlow ya filtrados a la caja
 * @param {number} p.openingAmount base de apertura (efectivo)
 * @param {object} p.bankNames     { [bank_account_id]: 'Bancolombia ···1234' }
 */
function groupTransactionsByMethod({ transactions = [], openingAmount = 0, bankNames = {}, timeZone = DEFAULT_TZ, openedAt = null }) {
  const groups = Object.fromEntries(GROUPS.map(([key, label]) => [key, { key, label, rows: [], total_in: 0, total_out: 0, net: 0 }]));

  const opening = Number(openingAmount) || 0;
  if (opening > 0) {
    groups.efectivo.rows.push({
      when: formatWhen(openedAt, timeZone), sort: openedAt ? new Date(openedAt).getTime() : 0,
      source: 'opening', source_label: SOURCE_LABELS.opening, reference: '', detail: '',
      method_label: 'Efectivo', in: round2(opening), out: 0,
    });
  }

  transactions.forEach((t) => {
    const amount = round2(t.amount);
    if (!amount) return;
    const key = normalizeMethod(t.method);
    const bank = t.bank_account_id ? bankNames[t.bank_account_id] : null;
    const at = t.at || t.date;
    const time = at ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(at)) ? `${at}T12:00:00` : at).getTime() : 0;
    groups[key].rows.push({
      when: formatWhen(at, timeZone),
      sort: Number.isNaN(time) ? 0 : time,
      source: t.source,
      source_label: SOURCE_LABELS[t.source] || t.source,
      reference: t.reference || '',
      detail: t.detail || '',
      method_label: [methodLabel(t.method), bank].filter(Boolean).join(' · '),
      in: t.direction === 'in' ? amount : 0,
      out: t.direction === 'in' ? 0 : amount,
    });
  });

  const out = GROUPS.map(([key]) => groups[key]).filter((g) => g.rows.length > 0);
  out.forEach((g) => {
    g.rows.sort((a, b) => (a.source === 'opening' ? -1 : b.source === 'opening' ? 1 : a.sort - b.sort));
    g.rows.forEach((r) => { delete r.sort; });
    g.total_in = round2(g.rows.reduce((s, r) => s + r.in, 0));
    g.total_out = round2(g.rows.reduce((s, r) => s + r.out, 0));
    g.net = round2(g.total_in - g.total_out);
    g.count = g.rows.filter((r) => r.source !== 'opening').length;
  });

  const total_in = round2(out.reduce((s, g) => s + g.total_in, 0));
  const total_out = round2(out.reduce((s, g) => s + g.total_out, 0));
  return {
    groups: out,
    opening_amount: round2(opening),
    total_in,
    total_out,
    net: round2(total_in - total_out),
    count: out.reduce((s, g) => s + g.count, 0),
  };
}

const personName = (u) => (u ? `${u.first_name || ''} ${u.last_name || ''}`.trim() : '');
const fmtDay = (d) => (d ? `${String(d).slice(8, 10)}/${String(d).slice(5, 7)}/${String(d).slice(0, 4)}` : '');

function sessionSubtitle(session, timeZone = DEFAULT_TZ) {
  const when = (v) => (v ? new Date(v).toLocaleString('es-CO', { timeZone, dateStyle: 'short', timeStyle: 'short' }) : '');
  const parts = [`Caja del ${fmtDay(session.session_date)}`];
  if (session.branch?.name) parts.push(`Sede ${session.branch.name}`);
  return {
    title: parts.join(' · '),
    opened: `Abierta ${when(session.opened_at || session.created_at)}${personName(session.opener) ? ` por ${personName(session.opener)}` : ''}`,
    closed: session.status === 'closed' || session.closed_at
      ? `Cerrada ${when(session.closed_at)}${personName(session.closer) ? ` por ${personName(session.closer)}` : ''}`
      : 'Caja abierta (informe parcial)',
  };
}

const COP = (v) => new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(v || 0);

// ── PDF ─────────────────────────────────────────────────────────────────
async function generateMethodReportPdf(res, report, { tenant, session, generatedByName, timeZone } = {}) {
  const sub = sessionSubtitle(session, timeZone);
  const ctx = await startReportDoc(res, {
    title: 'Caja por medio de pago',
    subtitle: sub.title,
    filenamePrefix: `caja-medios-${session.session_date}`,
    tenant,
    generatedByName,
  });
  const { doc, MARGIN, INNER_W } = ctx;

  doc.font('Helvetica').fontSize(8).fillColor('#6b7280')
    .text(`${sub.opened}   ·   ${sub.closed}`, MARGIN, ctx.y, { width: INNER_W });
  ctx.y += 18;

  // Columnas: hora, origen, documento, tercero/detalle, medio, entrada, salida
  const W = INNER_W;
  const cols = [
    ['Fecha/hora', 52, 'left'], ['Origen', 78, 'left'], ['Documento', 66, 'left'],
    ['Detalle', W - 52 - 78 - 66 - 92 - 70 - 70, 'left'], ['Medio', 92, 'left'],
    ['Entrada', 70, 'right'], ['Salida', 70, 'right'],
  ];
  const xs = [];
  cols.reduce((x, c) => { xs.push(x); return x + c[1]; }, MARGIN);

  const header = () => {
    doc.rect(MARGIN, ctx.y, W, 15).fill('#f3f4f6');
    doc.font('Helvetica-Bold').fontSize(7).fillColor('#374151');
    cols.forEach(([label, w, align], i) => doc.text(label, xs[i] + 3, ctx.y + 4, { width: w - 6, align }));
    ctx.y += 17;
  };

  const totalLine = (label, tin, tout, net, { strong = false, fill = '#f9fafb' } = {}) => {
    ensureSpace(ctx, 18);
    doc.rect(MARGIN, ctx.y, W, 16).fill(fill);
    doc.font('Helvetica-Bold').fontSize(strong ? 8.5 : 7.5).fillColor('#111827');
    doc.text(label, xs[0] + 3, ctx.y + 4, { width: cols[0][1] + cols[1][1] + cols[2][1] + cols[3][1] - 6 });
    doc.text(`Neto ${net < 0 ? '-' : ''}${COP(Math.abs(net))}`, xs[4] + 3, ctx.y + 4, { width: cols[4][1] - 6, align: 'left' });
    doc.fillColor('#059669').text(COP(tin), xs[5] + 3, ctx.y + 4, { width: cols[5][1] - 6, align: 'right' });
    doc.fillColor('#dc2626').text(tout ? COP(tout) : '—', xs[6] + 3, ctx.y + 4, { width: cols[6][1] - 6, align: 'right' });
    ctx.y += 20;
  };

  if (!report.groups.length) {
    doc.font('Helvetica').fontSize(9).fillColor('#6b7280').text('La caja no tiene movimientos.', MARGIN, ctx.y);
  }

  report.groups.forEach((g) => {
    ensureSpace(ctx, 60);
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#8b0000')
      .text(`${g.label}  (${g.count} movimiento${g.count === 1 ? '' : 's'})`, MARGIN, ctx.y);
    ctx.y += 14;
    header();
    g.rows.forEach((r) => {
      doc.font('Helvetica').fontSize(7);
      const detailH = doc.heightOfString(r.detail || ' ', { width: cols[3][1] - 6 });
      const methodH = doc.heightOfString(r.method_label || ' ', { width: cols[4][1] - 6 });
      const h = Math.max(13, Math.min(detailH, 30) + 4, methodH + 4);
      ensureSpace(ctx, h + 2, header);
      doc.font('Helvetica').fontSize(7).fillColor('#374151');
      doc.text(r.when, xs[0] + 3, ctx.y + 2, { width: cols[0][1] - 6 });
      doc.text(r.source_label, xs[1] + 3, ctx.y + 2, { width: cols[1][1] - 6 });
      doc.text(r.reference, xs[2] + 3, ctx.y + 2, { width: cols[2][1] - 6 });
      doc.text(r.detail, xs[3] + 3, ctx.y + 2, { width: cols[3][1] - 6, height: 30, ellipsis: true });
      doc.text(r.method_label, xs[4] + 3, ctx.y + 2, { width: cols[4][1] - 6 });
      doc.fillColor('#059669').text(r.in ? COP(r.in) : '', xs[5] + 3, ctx.y + 2, { width: cols[5][1] - 6, align: 'right' });
      doc.fillColor('#dc2626').text(r.out ? COP(r.out) : '', xs[6] + 3, ctx.y + 2, { width: cols[6][1] - 6, align: 'right' });
      ctx.y += h;
      doc.moveTo(MARGIN, ctx.y).lineTo(MARGIN + W, ctx.y).strokeColor('#e5e7eb').lineWidth(0.4).stroke();
      ctx.y += 1;
    });
    ctx.y += 2;
    totalLine(`Total ${g.label.toLowerCase()}`, g.total_in, g.total_out, g.net);
    ctx.y += 6;
  });

  if (report.groups.length) {
    ensureSpace(ctx, 30 + report.groups.length * 14);
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#8b0000').text('Resumen por medio de pago', MARGIN, ctx.y);
    ctx.y += 14;
    report.groups.forEach((g) => totalLine(g.label, g.total_in, g.total_out, g.net, { fill: '#ffffff' }));
    totalLine('GRAN TOTAL', report.total_in, report.total_out, report.net, { strong: true, fill: '#e5e7eb' });
    doc.font('Helvetica').fontSize(7).fillColor('#6b7280').text(
      report.opening_amount > 0
        ? `Las entradas del efectivo incluyen la base de apertura (${COP(report.opening_amount)}).`
        : '',
      MARGIN, ctx.y, { width: W },
    );
  }

  return finishReportDoc(ctx);
}

// ── Excel ───────────────────────────────────────────────────────────────
async function generateMethodReportExcel(report, { tenant, session, timeZone } = {}) {
  const sub = sessionSubtitle(session, timeZone);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Caja por medio');
  ws.columns = [
    { key: 'when', width: 13 }, { key: 'source', width: 22 }, { key: 'reference', width: 16 },
    { key: 'detail', width: 40 }, { key: 'method', width: 26 }, { key: 'in', width: 15 }, { key: 'out', width: 15 },
  ];
  const money = '"$"#,##0;[Red]-"$"#,##0';
  ws.addRow([tenant?.company_name || '']).font = { bold: true, size: 12 };
  ws.addRow(['Caja por medio de pago — ' + sub.title]).font = { bold: true };
  ws.addRow([`${sub.opened} · ${sub.closed}`]);
  ws.addRow([]);

  const head = ['Fecha/hora', 'Origen', 'Documento', 'Detalle', 'Medio', 'Entrada', 'Salida'];
  const totalRow = (label, tin, tout, net, bold = true) => {
    const row = ws.addRow([label, '', '', '', `Neto: ${net}`, tin, tout]);
    row.font = { bold };
    row.getCell(5).value = net;
    row.getCell(5).numFmt = `"Neto "${money}`;
    [6, 7].forEach((c) => { row.getCell(c).numFmt = money; });
    row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
    return row;
  };

  report.groups.forEach((g) => {
    ws.addRow([`${g.label} (${g.count})`]).font = { bold: true, color: { argb: 'FF8B0000' }, size: 11 };
    const h = ws.addRow(head);
    h.font = { bold: true };
    h.eachCell((c) => { c.border = { bottom: { style: 'thin' } }; });
    g.rows.forEach((r) => {
      const row = ws.addRow([r.when, r.source_label, r.reference, r.detail, r.method_label, r.in || null, r.out || null]);
      [6, 7].forEach((c) => { row.getCell(c).numFmt = money; });
    });
    totalRow(`Total ${g.label.toLowerCase()}`, g.total_in, g.total_out, g.net);
    ws.addRow([]);
  });

  if (report.groups.length) {
    ws.addRow(['Resumen por medio de pago']).font = { bold: true, color: { argb: 'FF8B0000' }, size: 11 };
    const h = ws.addRow(['Medio', '', '', '', 'Neto', 'Entradas', 'Salidas']);
    h.font = { bold: true };
    report.groups.forEach((g) => totalRow(g.label, g.total_in, g.total_out, g.net, false));
    totalRow('GRAN TOTAL', report.total_in, report.total_out, report.net).font = { bold: true, size: 12 };
    if (report.opening_amount > 0) ws.addRow([`Las entradas del efectivo incluyen la base de apertura (${report.opening_amount}).`]);
  }

  return wb.xlsx.writeBuffer();
}

module.exports = {
  groupTransactionsByMethod,
  generateMethodReportPdf,
  generateMethodReportExcel,
  normalizeMethod,
  methodLabel,
};
