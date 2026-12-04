// backend/src/services/ophthalmic/encounterPdf.service.js
// Resumen de la atención (epicrisis) en PDF a partir de la versión firmada
// vigente de la historia clínica. Lo exige el RDA (DocumentReferenceEPIRDA,
// sección "Documentos de soporte") y sirve para imprimir la historia.
const PDFDocument = require('pdfkit');
const { OcClinicalRecord, OcPatient, OcSettings, OcExamOrder, OcPrescription } = require('../../models/ophthalmic/OphthalmicModels');
const templates = require('./clinicalTemplates.service');
const ripsCat = require('../../data/ophthalmic/ripsCatalogs');
const encounters = require('./encounters.service');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const isEmpty = (v) => v === null || v === undefined || v === '';
const patientName = (p) => [p.first_name, p.second_name, p.first_last_name, p.second_last_name].filter(Boolean).join(' ');

function fmtValue(field, v) {
  if (isEmpty(v)) return '—';
  if (field.type === 'diopter') return `${v > 0 ? '+' : ''}${Number(v).toFixed(2)}`;
  if (field.type === 'axis') return `${v}°`;
  if (field.type === 'number' && field.unit) return `${v} ${field.unit}`;
  return String(v);
}

function fmtDateTime(d, tz = 'America/Bogota') {
  return new Intl.DateTimeFormat('es-CO', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(d));
}

/** PDF del resumen de la atención. Exige atención firmada. */
async function build(tenantId, encounterId, branchId = null) {
  const enc = await encounters.load(tenantId, encounterId, branchId);
  if (enc.status !== 'firmada') throw httpError(409, 'El resumen se genera de una atención firmada');
  const { Branch } = require('../../models');
  const [record, patient, settings, branch, exams, rxs] = await Promise.all([
    OcClinicalRecord.findOne({ where: { tenant_id: tenantId, encounter_id: enc.id }, order: [['version', 'DESC']] }),
    OcPatient.findOne({ where: { id: enc.patient_id, tenant_id: tenantId } }),
    OcSettings.findOne({ where: { tenant_id: tenantId, branch_id: enc.branch_id } }),
    Branch.findOne({ where: { id: enc.branch_id }, attributes: ['name', 'address', 'city'] }),
    OcExamOrder.findAll({ where: { tenant_id: tenantId, encounter_id: enc.id }, order: [['created_at', 'ASC']] }),
    OcPrescription.findAll({ where: { tenant_id: tenantId, encounter_id: enc.id }, attributes: ['number', 'kind', 'valid_until'], order: [['issued_at', 'ASC']] }),
  ]);
  if (!record || !patient) throw httpError(404, 'Historia clínica no encontrada');
  const template = await templates.getTemplate(tenantId, record.template_key, record.template_version);
  const pro = record.professional_snapshot || {};
  const c = record.content || {};
  const r = record.rips || {};

  const doc = new PDFDocument({ size: 'LETTER', margin: 48, info: { Title: `Resumen de atención ${patient.document_type} ${patient.document_number}` } });
  const chunks = [];
  doc.on('data', (x) => chunks.push(x));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const W = doc.page.width - 96;
  const dark = '#111827';
  const gray = '#6b7280';

  doc.fillColor(dark).font('Helvetica-Bold').fontSize(13).text(settings?.provider_name || branch?.name || 'Prestador', { width: W });
  doc.font('Helvetica').fontSize(8.5).fillColor(gray)
    .text([settings?.reps_code ? `Código REPS ${settings.reps_code}` : null, branch?.name, branch?.address, branch?.city].filter(Boolean).join(' · '), { width: W });
  doc.moveDown(0.6);
  doc.font('Helvetica-Bold').fontSize(12).fillColor(dark).text('RESUMEN DE ATENCIÓN (EPICRISIS) — CONSULTA EXTERNA', { width: W });
  doc.font('Helvetica').fontSize(9).fillColor(gray)
    .text(`${template?.name || record.template_key} · versión ${record.version} de la historia · firmada ${fmtDateTime(record.signed_at)}`, { width: W });
  doc.moveDown(0.5);

  const kv = (label, value) => {
    doc.font('Helvetica-Bold').fontSize(9).fillColor(dark).text(`${label}: `, { continued: true, width: W });
    doc.font('Helvetica').fillColor(dark).text(value || '—', { width: W });
  };
  kv('Paciente', patientName(patient));
  kv('Documento', `${patient.document_type} ${patient.document_number}`);
  kv('Fecha de nacimiento', String(patient.birth_date));
  kv('Atención', `${fmtDateTime(enc.started_at)} a ${fmtDateTime(enc.signed_at || record.signed_at)}`);
  kv('Profesional', `${pro.name || ''} · ${pro.profession_label || ''} · registro ${pro.registration_number || ''}`);
  doc.moveDown(0.4);

  const heading = (t) => {
    if (doc.y > doc.page.height - 120) doc.addPage();
    doc.moveDown(0.3).font('Helvetica-Bold').fontSize(10).fillColor('#9a3412').text(t.toUpperCase(), { width: W });
    doc.moveTo(48, doc.y + 1).lineTo(48 + W, doc.y + 1).strokeColor('#e5e7eb').stroke();
    doc.moveDown(0.25);
  };

  for (const section of template?.sections || []) {
    const fields = section.fields.filter((f) => (f.eyes ? !isEmpty(c[f.key]?.od) || !isEmpty(c[f.key]?.oi) : !isEmpty(c[f.key])));
    if (!fields.length) continue;
    heading(section.title);
    for (const f of fields) {
      const value = f.eyes ? `OD ${fmtValue(f, c[f.key]?.od)}   OI ${fmtValue(f, c[f.key]?.oi)}` : fmtValue(f, c[f.key]);
      kv(f.label, value);
    }
  }

  heading('Diagnósticos y datos de la consulta');
  kv('Consulta (CUPS)', r.cups_code);
  kv('Finalidad', ripsCat.CONSULT_PURPOSES.find((x) => x.code === r.purpose_code)?.label || r.purpose_code);
  kv('Causa de la atención', ripsCat.CONSULT_CAUSES.find((x) => x.code === r.cause_code)?.label || r.cause_code);
  (r.diagnoses || []).forEach((d, i) => kv(i === 0 ? 'Diagnóstico principal' : `Diagnóstico relacionado ${i}`, `${d.code}${d.description ? ` ${d.description}` : ''}`));

  if (exams.length || rxs.length) heading('Órdenes y fórmulas');
  for (const e of exams) {
    if (e.status === 'anulada') continue;
    const label = e.exam_type === 'otro' ? e.exam_name : ripsCat.EXAM_TYPES.find((t) => t.code === e.exam_type)?.label || e.exam_type;
    kv('Ayuda diagnóstica', `${label} (${e.eye})${e.cups_code ? ` CUPS ${e.cups_code}` : ''}${e.result_text ? ` · resultado: ${e.result_text}` : ''}`);
  }
  for (const rx of rxs) kv('Fórmula', `${rx.number} · ${rx.kind === 'gafas' ? 'gafas' : 'lentes de contacto'} · vigente hasta ${rx.valid_until}`);

  doc.moveDown(1);
  doc.font('Helvetica').fontSize(8).fillColor(gray)
    .text(`Firmado electrónicamente por ${pro.name || ''} (${pro.document_type || ''} ${pro.document_number || ''}). Huella de la versión: ${record.content_hash}`, { width: W });
  if (record.digital_signature && record.signature_certificate) {
    const c = record.signature_certificate;
    doc.text(`Firma digital con el certificado de ${c.organization || c.subject} (serie ${c.serial_number}, emitido por ${c.issuer}, ${c.algorithm}).`, { width: W });
  }
  doc.end();
  return { buffer: await done, record, patient };
}

module.exports = { build };
