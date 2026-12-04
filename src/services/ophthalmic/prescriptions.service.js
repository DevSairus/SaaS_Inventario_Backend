// backend/src/services/ophthalmic/prescriptions.service.js
// Consultorio oftálmico, Fase 2: fórmula óptica (oc_prescriptions).
//
// Contenido mínimo del art. 17 del Decreto 1030 de 2007: prestador, lugar y
// fecha, paciente y documento, número de historia clínica (el documento del
// paciente, Res. 1995 de 1999), tipo de usuario, dispositivo, agudeza visual,
// forma de uso, distancia pupilar, filtro, duración, cantidad en números y
// letras, indicaciones, vigencia, firma y registro profesional.
//
// Se emite desde una atención FIRMADA (toma su última versión) y la firma un
// profesional con perfil activo. Es inmutable: se anula, no se edita. Los
// datos del prestador, del paciente y del profesional quedan copiados en la
// fórmula, así el PDF sale igual aunque después cambien.
const PDFDocument = require('pdfkit');
const { sequelize } = require('../../config/database');
const {
  OcPrescription, OcClinicalRecord, OcPatient, OcSettings, OcProfessional, OcDocumentAnnulment,
} = require('../../models/ophthalmic/OphthalmicModels');
const rips = require('../../data/ophthalmic/ripsCatalogs');
const { sha256, VA_RE } = require('./clinicalContent');
const professionals = require('./professionals.service');
const encounters = require('./encounters.service');
const { DIVIPOLA_CITIES_BY_CODE } = require('../../data/divipola-colombia');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const LENS_TYPES = ['Monofocal', 'Bifocal', 'Progresivo', 'Ocupacional'];
const USES = ['Permanente', 'Visión lejana', 'Visión próxima', 'Visión intermedia', 'Ocasional'];
const CL_TYPES = ['Blando esférico', 'Blando tórico', 'Blando multifocal', 'Rígido gas permeable', 'Esclerales', 'Cosmético'];
const PRISM_BASES = ['BI', 'BO', 'BU', 'BD'];

// ── Cantidad en letras (art. 17 pide números y letras) ──────────────────────
const UNITS = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez',
  'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte'];
function quantityInWords(n, noun = { one: 'par', many: 'pares' }) {
  const word = n === 1 ? 'un' : (n <= 20 ? UNITS[n] : String(n));
  return `${word} (${n}) ${n === 1 ? noun.one : noun.many}`;
}

// ── Validación de los valores ───────────────────────────────────────────────
const num = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : Number(String(v).replace(',', '.')));
function diopter(v, label, { min = -30, max = 30, required = false } = {}) {
  const n = num(v);
  if (n === null) { if (required) throw httpError(400, `${label} es obligatorio`); return null; }
  if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `${label}: entre ${min} y ${max}`);
  if (Math.abs(n * 4 - Math.round(n * 4)) > 1e-9) throw httpError(400, `${label}: en pasos de 0,25`);
  return Math.round(n * 100) / 100;
}
function range(v, label, min, max, { integer = false, step = null } = {}) {
  const n = num(v);
  if (n === null) return null;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) throw httpError(400, `${label}: entre ${min} y ${max}`);
  if (step && Math.abs(n / step - Math.round(n / step)) > 1e-9) throw httpError(400, `${label}: en pasos de ${step}`);
  return n;
}
const pick = (v, list, label) => {
  if (v === undefined || v === null || v === '') return null;
  if (!list.includes(v)) throw httpError(400, `${label}: opción inválida`);
  return v;
};

function eyeData(src, eye, kind) {
  const E = eye.toUpperCase();
  const e = src?.[eye] || {};
  const out = {
    esfera: diopter(e.esfera, `Esfera ${E}`, { required: true }),
    cilindro: diopter(e.cilindro, `Cilindro ${E}`, { min: -15, max: 15 }),
    eje: range(e.eje, `Eje ${E}`, 0, 180, { integer: true }),
    adicion: diopter(e.adicion, `Adición ${E}`, { min: 0, max: 4 }),
  };
  if (out.cilindro && out.eje === null) throw httpError(400, `Eje ${E}: obligatorio cuando hay cilindro`);
  if (!out.cilindro) out.eje = null;
  const av = e.av ? String(e.av).trim().toUpperCase() : null;
  if (av && !VA_RE.test(av)) throw httpError(400, `Agudeza visual ${E} inválida`);
  out.av = av;
  if (kind === 'gafas') {
    out.prisma = range(e.prisma, `Prisma ${E}`, 0, 20, { step: 0.25 });
    out.base_prisma = out.prisma ? pick(e.base_prisma, PRISM_BASES, `Base del prisma ${E}`) : null;
    if (out.prisma && !out.base_prisma) throw httpError(400, `Base del prisma ${E}: obligatoria`);
    out.dnp = range(e.dnp, `Distancia nasopupilar ${E}`, 20, 45, { step: 0.5 });
    out.altura = range(e.altura, `Altura ${E}`, 8, 40, { step: 0.5 });
  } else {
    out.curva_base = range(e.curva_base, `Curva base ${E}`, 6, 10.5, { step: 0.01 });
    out.diametro = range(e.diametro, `Diámetro ${E}`, 8, 22, { step: 0.1 });
  }
  return out;
}

function parseData(kind, body) {
  const data = { od: eyeData(body, 'od', kind), oi: eyeData(body, 'oi', kind) };
  data.uso = pick(body.uso, USES, 'Forma de uso') || 'Permanente';
  data.indicaciones = String(body.indicaciones || '').trim().slice(0, 2000) || null;
  const qty = Number(body.cantidad || 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > 12) throw httpError(400, 'Cantidad: entre 1 y 12');
  data.cantidad = qty;
  if (kind === 'gafas') {
    data.tipo_lente = pick(body.tipo_lente, LENS_TYPES, 'Tipo de lente') || 'Monofocal';
    data.dp = range(body.dp, 'Distancia pupilar', 40, 85, { step: 0.5 });
    if (data.dp === null && (data.od.dnp === null || data.oi.dnp === null)) throw httpError(400, 'La distancia pupilar es obligatoria (total o por ojo)');
    data.filtro = String(body.filtro || '').trim().slice(0, 200) || null;
    data.cantidad_texto = quantityInWords(qty);
  } else {
    data.tipo_lente = pick(body.tipo_lente, CL_TYPES, 'Tipo de lente de contacto') || 'Blando esférico';
    data.material = String(body.material || '').trim().slice(0, 150) || null;
    data.reemplazo = String(body.reemplazo || '').trim().slice(0, 100) || null;
    data.cantidad_texto = quantityInWords(qty, { one: 'caja o unidad por ojo', many: 'cajas o unidades por ojo' });
  }
  return data;
}

async function nextNumber(tenantId, transaction) {
  await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:k))', { replacements: { k: `oc_rx:${tenantId}` }, transaction });
  const last = await OcPrescription.findOne({ where: { tenant_id: tenantId }, order: [['created_at', 'DESC']], attributes: ['number'], transaction });
  const n = last ? parseInt(String(last.number).replace(/\D/g, ''), 10) || 0 : 0;
  return `RX-${String(n + 1).padStart(6, '0')}`;
}

const addMonths = (d, m) => {
  const x = new Date(d);
  x.setMonth(x.getMonth() + m);
  return x.toISOString().slice(0, 10);
};
const ageOn = (birth, on) => {
  const [by, bm, bd] = String(birth).split('-').map(Number);
  const [y, m, d] = String(on).split('-').map(Number);
  return y - by - ((m < bm || (m === bm && d < bd)) ? 1 : 0);
};

async function issue(tenantId, encounterId, branchId, body, userId) {
  const kind = body.kind === 'lentes_contacto' ? 'lentes_contacto' : 'gafas';
  const data = parseData(kind, body || {});
  const months = Number(body.valid_months || 12);
  if (!Number.isInteger(months) || months < 1 || months > 24) throw httpError(400, 'Vigencia: entre 1 y 24 meses');
  const signer = await professionals.requireSigner(tenantId, userId);
  const { Branch } = require('../../models');

  return sequelize.transaction(async (transaction) => {
    const enc = await encounters.load(tenantId, encounterId, branchId);
    if (enc.status !== 'firmada') throw httpError(409, 'Solo se emite fórmula de una atención firmada');
    const [record, patient, settings, branch] = await Promise.all([
      OcClinicalRecord.findOne({ where: { tenant_id: tenantId, encounter_id: enc.id }, order: [['version', 'DESC']], transaction }),
      OcPatient.findOne({ where: { id: enc.patient_id, tenant_id: tenantId }, transaction }),
      OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: enc.branch_id }, transaction }),
      Branch.findOne({ where: { id: enc.branch_id }, attributes: ['id', 'name', 'address', 'city'], transaction }),
    ]);
    if (!settings?.provider_name || !settings?.reps_code) {
      throw httpError(409, 'Configura el prestador de la sede (nombre y código REPS) antes de emitir fórmulas');
    }
    const issuedAt = new Date();
    const today = issuedAt.toISOString().slice(0, 10);
    const city = patient.residence_city_code ? DIVIPOLA_CITIES_BY_CODE[patient.residence_city_code] : null;
    const payload = {
      number: await nextNumber(tenantId, transaction),
      encounter_id: enc.id,
      clinical_record_id: record.id,
      patient_id: patient.id,
      branch_id: enc.branch_id,
      kind,
      data,
      valid_until: addMonths(issuedAt, months),
      issued_by: userId,
      issued_at: issuedAt,
      professional_snapshot: signer.snapshot,
      provider_snapshot: {
        provider_name: settings.provider_name,
        reps_code: settings.reps_code,
        branch_name: branch?.name || null,
        address: branch?.address || null,
        city: branch?.city || null,
      },
      patient_snapshot: {
        name: [patient.first_name, patient.second_name, patient.first_last_name, patient.second_last_name].filter(Boolean).join(' '),
        document_type: patient.document_type,
        document_number: patient.document_number,
        // Res. 1995 de 1999: el número de la historia clínica es el documento del paciente.
        clinical_record_number: `${patient.document_type} ${patient.document_number}`,
        birth_date: patient.birth_date,
        age: ageOn(patient.birth_date, today),
        user_type: enc.user_type || patient.user_type,
        user_type_label: rips.USER_TYPES.find((u) => u.code === (enc.user_type || patient.user_type))?.label || null,
        city: city?.name || null,
      },
    };
    // Firma digital con el certificado de FE de la empresa (si lo tiene).
    const hash = sha256(payload);
    const sig = await require('./digitalSignature.service').signHash(tenantId, hash, new Date(payload.issued_at));
    return OcPrescription.create({ tenant_id: tenantId, ...payload, content_hash: hash, ...sig }, { transaction });
  });
}

async function loadRx(tenantId, id, branchId = null) {
  const rx = await OcPrescription.findOne({ where: { id, tenant_id: tenantId } });
  if (!rx || (branchId && rx.branch_id !== branchId)) throw httpError(404, 'Fórmula no encontrada');
  const annulment = await OcDocumentAnnulment.findOne({ where: { tenant_id: tenantId, entity_type: 'oc_prescription', entity_id: id } });
  return { rx, annulment };
}

async function annul(tenantId, id, branchId, reason, userId) {
  const r = String(reason || '').trim();
  if (r.length < 5) throw httpError(400, 'Escribe el motivo de la anulación');
  const { rx, annulment } = await loadRx(tenantId, id, branchId);
  if (annulment) throw httpError(409, 'La fórmula ya está anulada');
  await OcDocumentAnnulment.create({ tenant_id: tenantId, entity_type: 'oc_prescription', entity_id: rx.id, reason: r.slice(0, 500), annulled_by: userId });
  return rx;
}

async function listByPatient(tenantId, patientId) {
  const rows = await OcPrescription.findAll({ where: { tenant_id: tenantId, patient_id: patientId }, order: [['issued_at', 'DESC']] });
  const annulled = await encounters.annulmentsFor(tenantId, 'oc_prescription', rows.map((r) => r.id));
  const today = new Date().toISOString().slice(0, 10);
  return rows.map((r) => ({
    ...r.get({ plain: true }),
    annulment: annulled.get(r.id) || null,
    is_valid: !annulled.has(r.id) && r.valid_until >= today,
  }));
}

// ── PDF ──────────────────────────────────────────────────────────────────────

const fmtD = (n) => (n === null || n === undefined ? '' : `${n > 0 ? '+' : ''}${Number(n).toFixed(2)}`);
const fmt = (n, suffix = '') => (n === null || n === undefined ? '' : `${n}${suffix}`);
const fmtDate = (d) => new Date(d).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: 'long', year: 'numeric' });

async function buildPdf(tenantId, id, branchId = null) {
  const { rx, annulment } = await loadRx(tenantId, id, branchId);
  const prof = await OcProfessional.findOne({ where: { tenant_id: tenantId, user_id: rx.issued_by }, attributes: ['signature_image'] });
  const P = rx.provider_snapshot;
  const pat = rx.patient_snapshot;
  const pro = rx.professional_snapshot;
  const d = rx.data;
  const glasses = rx.kind === 'gafas';

  const doc = new PDFDocument({ size: 'LETTER', margin: 48, info: { Title: `Fórmula ${rx.number}` } });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const W = doc.page.width - 96;
  const dark = '#111827';
  const gray = '#6b7280';

  // Encabezado: prestador
  doc.fillColor(dark).font('Helvetica-Bold').fontSize(14).text(P.provider_name, 48, 48, { width: W * 0.65 });
  doc.font('Helvetica').fontSize(9).fillColor(gray)
    .text(`Código de habilitación REPS: ${P.reps_code}`, { width: W * 0.65 })
    .text([P.branch_name, P.address, P.city].filter(Boolean).join(' · '), { width: W * 0.65 });
  doc.font('Helvetica-Bold').fontSize(12).fillColor(dark)
    .text(glasses ? 'FÓRMULA ÓPTICA' : 'FÓRMULA DE LENTES DE CONTACTO', 48 + W * 0.6, 48, { width: W * 0.4, align: 'right' });
  doc.font('Helvetica').fontSize(10).text(rx.number, { width: W * 0.4, align: 'right' })
    .fontSize(9).fillColor(gray).text(`${P.city || ''}${P.city ? ', ' : ''}${fmtDate(rx.issued_at)}`, { width: W * 0.4, align: 'right' });

  let y = 120;
  doc.moveTo(48, y).lineTo(48 + W, y).strokeColor('#e5e7eb').stroke();
  y += 10;

  // Paciente
  const row = (label, value, x, yy, w) => {
    doc.font('Helvetica').fontSize(8).fillColor(gray).text(label, x, yy, { width: w });
    doc.font('Helvetica-Bold').fontSize(10).fillColor(dark).text(value || '—', x, yy + 10, { width: w });
  };
  const c = W / 3;
  row('Paciente', pat.name, 48, y, c * 2);
  row('Documento', `${pat.document_type} ${pat.document_number}`, 48 + c * 2, y, c);
  y += 30;
  row('N.º historia clínica', pat.clinical_record_number, 48, y, c);
  row('Edad', `${pat.age} años`, 48 + c, y, c);
  row('Tipo de usuario', pat.user_type_label || pat.user_type, 48 + c * 2, y, c);
  y += 38;

  // Tabla OD / OI
  const cols = glasses
    ? [['', 34], ['Esfera', 52], ['Cilindro', 52], ['Eje', 36], ['Adición', 48], ['Prisma', 60], ['DNP', 40], ['Altura', 40], ['AV', 50]]
    : [['', 34], ['Esfera', 56], ['Cilindro', 56], ['Eje', 40], ['Adición', 52], ['Curva base', 64], ['Diámetro', 60], ['AV', 50]];
  const totalW = cols.reduce((s, [, w]) => s + w, 0);
  const scale = W / totalW;
  const drawRow = (cells, yy, bold) => {
    let x = 48;
    cells.forEach((text, i) => {
      const w = cols[i][1] * scale;
      doc.font(bold || i === 0 ? 'Helvetica-Bold' : 'Helvetica').fontSize(10).fillColor(dark).text(text, x + 2, yy + 6, { width: w - 4, align: 'center' });
      x += w;
    });
    doc.rect(48, yy, W, 22).strokeColor('#d1d5db').stroke();
  };
  drawRow(cols.map(([h]) => h), y, true);
  y += 22;
  for (const [eye, label] of [['od', 'OD'], ['oi', 'OI']]) {
    const e = d[eye];
    const cells = glasses
      ? [label, fmtD(e.esfera), fmtD(e.cilindro), fmt(e.eje, '°'), fmtD(e.adicion), e.prisma ? `${e.prisma} Δ ${e.base_prisma}` : '', fmt(e.dnp, ' mm'), fmt(e.altura, ' mm'), e.av || '']
      : [label, fmtD(e.esfera), fmtD(e.cilindro), fmt(e.eje, '°'), fmtD(e.adicion), fmt(e.curva_base, ' mm'), fmt(e.diametro, ' mm'), e.av || ''];
    drawRow(cells, y, false);
    y += 22;
  }
  y += 14;

  // Detalles
  const details = glasses
    ? [
      ['Dispositivo', `Lentes oftálmicos ${{ Monofocal: 'monofocales', Bifocal: 'bifocales', Progresivo: 'progresivos', Ocupacional: 'ocupacionales' }[d.tipo_lente] || d.tipo_lente.toLowerCase()} para gafas`],
      ['Distancia pupilar', d.dp ? `${d.dp} mm` : `OD ${d.od.dnp} mm / OI ${d.oi.dnp} mm`],
      ['Filtro / tratamientos', d.filtro || 'Ninguno'],
      ['Forma de uso', d.uso],
      ['Cantidad', d.cantidad_texto],
    ]
    : [
      ['Dispositivo', `Lentes de contacto: ${d.tipo_lente.toLowerCase()}`],
      ['Material / marca', d.material || '—'],
      ['Reemplazo', d.reemplazo || '—'],
      ['Forma de uso', d.uso],
      ['Cantidad', d.cantidad_texto],
    ];
  details.push(['Vigencia', `Hasta el ${fmtDate(`${rx.valid_until}T12:00:00Z`)}`]);
  for (const [k, v] of details) {
    doc.font('Helvetica').fontSize(9).fillColor(gray).text(k, 48, y, { width: 130 });
    doc.font('Helvetica').fontSize(10).fillColor(dark).text(v, 180, y, { width: W - 132 });
    y = Math.max(doc.y, y + 14) + 4;
  }
  if (d.indicaciones) {
    y += 4;
    doc.font('Helvetica').fontSize(9).fillColor(gray).text('Indicaciones', 48, y);
    doc.font('Helvetica').fontSize(10).fillColor(dark).text(d.indicaciones, 48, doc.y + 2, { width: W });
    y = doc.y + 8;
  }

  // Firma
  y = Math.max(y + 20, 560);
  if (prof?.signature_image) {
    try {
      const b64 = prof.signature_image.split(',')[1];
      doc.image(Buffer.from(b64, 'base64'), 48, y, { fit: [180, 60] });
    } catch { /* firma ilegible: queda la línea */ }
  }
  y += 64;
  doc.moveTo(48, y).lineTo(260, y).strokeColor(dark).stroke();
  doc.font('Helvetica-Bold').fontSize(10).fillColor(dark).text(pro.name, 48, y + 4, { width: 300 });
  doc.font('Helvetica').fontSize(9).fillColor(gray)
    .text(`${pro.profession_label}${pro.specialty ? ` · ${pro.specialty}` : ''}`, { width: 300 })
    .text(`Registro profesional: ${pro.registration_number}`, { width: 300 })
    .text(`${pro.document_type} ${pro.document_number}`, { width: 300 });

  doc.font('Helvetica').fontSize(7).fillColor(gray)
    .text(`Verificación: ${rx.content_hash.slice(0, 16)} · Emitida ${new Date(rx.issued_at).toISOString()}`, 48, doc.page.height - (rx.digital_signature ? 70 : 60), { width: W, align: 'center' });
  if (rx.digital_signature && rx.signature_certificate) {
    const c = rx.signature_certificate;
    doc.text(`Firmada digitalmente con el certificado de ${c.organization || c.subject} (serie ${c.serial_number}, emitido por ${c.issuer})`, 48, doc.page.height - 60, { width: W, align: 'center' });
  }

  if (annulment) {
    doc.save().rotate(-30, { origin: [doc.page.width / 2, doc.page.height / 2] })
      .font('Helvetica-Bold').fontSize(80).fillColor('#dc2626').opacity(0.18)
      .text('ANULADA', 0, doc.page.height / 2 - 40, { width: doc.page.width, align: 'center' }).restore();
    doc.opacity(1).font('Helvetica').fontSize(8).fillColor('#dc2626')
      .text(`Anulada el ${fmtDate(annulment.annulled_at)}: ${annulment.reason}`, 48, doc.page.height - 72, { width: W, align: 'center' });
  }
  doc.end();
  return { buffer: await done, rx };
}

module.exports = {
  issue, annul, listByPatient, buildPdf, loadRx, quantityInWords, parseData, LENS_TYPES, USES, CL_TYPES, PRISM_BASES,
};
