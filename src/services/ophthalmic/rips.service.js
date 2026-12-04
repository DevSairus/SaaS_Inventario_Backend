// backend/src/services/ophthalmic/rips.service.js
//
// Consultorio, Fase 6 — RIPS en JSON como soporte de la factura electrónica
// en salud (Res. 948 de 2026, Documento Técnico 1 v003).
//
// - buildJson(): arma el RIPS de una factura de consulta desde el cobro
//   (oc_charges.health_snapshot), la atención firmada (CUPS, finalidad, causa,
//   diagnósticos), el paciente y el profesional.
// - validate(): validación local con las reglas del DT1 que se pueden
//   comprobar sin el MUV (formatos, catálogos, combinaciones, totales).
// - generate(): guarda una revisión en oc_rips_documents (la anterior queda
//   "reemplazada" si no se envió).
// - Nota de ajuste (tipoNota NA): corrige datos sin tocar valores; la usa
//   la respuesta a glosas de calidad del dato.
// - Radicación: plazo de 22 días hábiles desde la expedición de la factura.
//
// Envío al MUV y CUV: services/ophthalmic/muv.service.js.

const { Op } = require('sequelize');
const {
  OcCharge, OcEncounter, OcClinicalRecord, OcPatient, OcProfessional, OcRipsDocument, OcGlosa,
} = require('../../models/ophthalmic/OphthalmicModels');
const hb = require('../../data/ophthalmic/healthBilling');
const rc = require('../../data/ophthalmic/ripsCatalogs');

const httpError = (status, message) => Object.assign(new Error(message), { status });
// JSON con llaves ordenadas: el jsonb de Postgres reordena las llaves.
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v));
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// ISO 3166-1 alfa-2 (como se guarda en la ficha) → numérico (codPais del RIPS).
const COUNTRY_NUMERIC = {
  CO: '170', VE: '862', EC: '218', PE: '604', PA: '591', US: '840', ES: '724', MX: '484', AR: '032', BR: '076',
  CL: '152', BO: '068', PY: '600', UY: '858', CR: '188', CU: '192', DO: '214', GT: '320', HN: '340', NI: '558',
  SV: '222', PR: '630', CA: '124', DE: '276', FR: '250', IT: '380', GB: '826', PT: '620', NL: '528', CH: '756',
  BE: '056', IL: '376', CN: '156', JP: '392', KR: '410', IN: '356',
};

/** CIE-10 del RIPS: 4 caracteres sin punto; las categorías de 3 se completan con X. */
function cie10(code) {
  if (!code) return null;
  const c = String(code).toUpperCase().replace(/\./g, '');
  return c.length === 3 ? `${c}X` : c.slice(0, 4);
}

/** 'yyyy-MM-dd HH:mm' en la hora de Colombia. */
function ripsDateTime(d) {
  const local = new Date(new Date(d).getTime() - 5 * 3600 * 1000).toISOString();
  return `${local.slice(0, 10)} ${local.slice(11, 16)}`;
}

const nitOf = (tenant) => {
  const { withSimulation } = require('../dian/dianSimulation');
  const cfg = withSimulation(tenant).dian_config || {};
  return String(cfg.nit || tenant.tax_id || '').split('-')[0].replace(/\D/g, '');
};

/** Todo lo que el RIPS de una factura de consulta necesita. */
async function loadContext(tenantId, saleId) {
  const { Sale, Tenant } = require('../../models');
  const sale = await Sale.findOne({ where: { id: saleId, tenant_id: tenantId } });
  if (!sale) throw httpError(404, 'Factura no encontrada');
  const charge = await OcCharge.findOne({ where: { tenant_id: tenantId, sale_id: saleId, status: { [Op.ne]: 'anulado' } }, order: [['created_at', 'DESC']] });
  if (!charge?.health_snapshot) throw httpError(409, 'Esta factura no es una factura en salud del consultorio');
  const tenant = await Tenant.findByPk(tenantId);
  const patient = await OcPatient.findOne({ where: { id: charge.patient_id, tenant_id: tenantId } });
  const encounter = charge.encounter_id ? await OcEncounter.findOne({ where: { id: charge.encounter_id, tenant_id: tenantId } }) : null;
  const record = encounter ? await OcClinicalRecord.findOne({ where: { tenant_id: tenantId, encounter_id: encounter.id }, order: [['version', 'DESC']] }) : null;
  const professional = encounter ? await OcProfessional.findOne({ where: { tenant_id: tenantId, user_id: encounter.professional_id } }) : null;
  // Factura del pago moderador al paciente (SS-Recaudo), si la hubo.
  const copaySale = charge.copay_sale_id ? await Sale.findOne({ where: { id: charge.copay_sale_id, tenant_id: tenantId }, attributes: ['id', 'dian_invoice_number', 'dian_status'] }) : null;
  return { sale, charge, tenant, patient, encounter, record, professional, copaySale };
}

/**
 * RIPS de una factura (o nota de ajuste). note = { type: 'NA'|'NC'|'ND', number }.
 * Devuelve el objeto JSON con TODAS las llaves (null / 0 cuando no hay dato).
 */
function buildJson(ctx, note = null) {
  const { sale, charge, tenant, patient, encounter, record, professional } = ctx;
  const snap = charge.health_snapshot;
  const r = record?.rips || {};
  const dx = Array.isArray(r.diagnoses) ? r.diagnoses : [];
  const cups = hb.CONSULT_CUPS.find((c) => c.code === r.cups_code);
  const modalityByEvent = snap.payment_modality === '04';
  const concept = snap.concept || '05';
  const consulta = {
    codPrestador: snap.provider_code,
    fechaInicioAtencion: ripsDateTime(encounter?.started_at || charge.created_at),
    numAutorizacion: snap.authorization_number || null,
    codConsulta: r.cups_code || null,
    modalidadGrupoServicioTecSal: '01',
    grupoServicios: '01',
    codServicio: cups?.service || 337,
    finalidadTecnologiaSalud: r.purpose_code || null,
    causaMotivoAtencion: r.cause_code || null,
    codDiagnosticoPrincipal: cie10(dx[0]?.code),
    codDiagnosticoPrincipalCIE11: null,
    nomCodDiagnosticoPrincipalCIE11: null,
    codDiagnosticoRelacionado1: cie10(dx[1]?.code),
    codDiagnosticoRelacionado1CIE11: null,
    nomCodDiagnosticoRelacionado1CIE11: null,
    codDiagnosticoRelacionado2: cie10(dx[2]?.code),
    codDiagnosticoRelacionado2CIE11: null,
    nomCodDiagnosticoRelacionado2CIE11: null,
    codDiagnosticoRelacionado3: cie10(dx[3]?.code),
    codDiagnosticoRelacionado3CIE11: null,
    nomCodDiagnosticoRelacionado3CIE11: null,
    tipoDiagnosticoPrincipal: r.diagnosis_type || null,
    tipoDocumentoIdentificacion: professional?.document_type || null,
    numDocumentoIdentificacion: professional?.document_number || null,
    // Pago por evento: valor del servicio (neto de descuentos); otras modalidades: 0.
    vrServicio: modalityByEvent ? round2(charge.tariff_amount) : 0,
    conceptoRecaudo: concept,
    valorPagoModerador: concept === '05' ? 0 : round2(snap.copay_amount),
    // Número de la factura SS-Recaudo del pago moderador (Res. 948 de 2026).
    // Cobros anteriores al 2026-12-03 registraban el copago como abono a la
    // factura de la EPS y no tienen factura propia: va null.
    numFEVPagoModerador: ctx.copaySale?.dian_invoice_number || null,
    codigoVIDA: null,
    consecutivo: 1,
  };
  const country = COUNTRY_NUMERIC[String(patient?.residence_country || 'CO').toUpperCase()] || null;
  const origin = COUNTRY_NUMERIC[String(patient?.origin_country || patient?.residence_country || 'CO').toUpperCase()] || null;
  const usuario = {
    tipoDocumentoIdentificacion: patient?.document_type || null,
    numDocumentoIdentificacion: patient?.document_number || null,
    tipoUsuario: snap.user_type || null,
    fechaNacimiento: patient?.birth_date || null,
    codSexo: rc.RIPS_SEX[patient?.sex] || null,
    codPaisResidencia: country,
    codMunicipioResidencia: country === '170' ? (patient?.residence_city_code || null) : null,
    codZonaTerritorialResidencia: patient?.residence_zone || null,
    incapacidad: 'NO',
    consecutivo: 1,
    codPaisOrigen: origin,
    registroSIRAS: null,
    servicios: { consultas: [consulta] },
  };
  return {
    numDocumentoIdObligado: nitOf(tenant),
    numFactura: sale.dian_invoice_number || null,
    tipoNota: note?.type || null,
    numNota: note?.number || null,
    usuarios: [usuario],
  };
}

/**
 * Validación local (DT1 v003). Devuelve [{ level: 'error'|'aviso', path, message }].
 * No reemplaza al MUV: solo atrapa lo que el MUV rechazaría con certeza.
 */
function validate(json, ctx) {
  const out = [];
  const err = (path, message) => out.push({ level: 'error', path, message });
  const warn = (path, message) => out.push({ level: 'aviso', path, message });
  const snap = ctx.charge.health_snapshot;

  if (!/^\d{4,12}$/.test(json.numDocumentoIdObligado || '')) err('numDocumentoIdObligado', 'NIT del facturador sin configurar (4 a 12 dígitos, sin dígito de verificación)');
  if (!json.numFactura && json.tipoNota !== 'RS') err('numFactura', 'La factura aún no tiene número DIAN');
  if (ctx.sale.dian_status !== 'accepted' && json.tipoNota !== 'RS') err('numFactura', 'La factura no está aceptada por la DIAN');

  json.usuarios.forEach((u, i) => {
    const p = `usuarios[${i}]`;
    if (!rc.codes(rc.DOCUMENT_TYPES).includes(u.tipoDocumentoIdentificacion)) err(`${p}.tipoDocumentoIdentificacion`, 'Tipo de documento del paciente no válido');
    if (!/^.{4,20}$/.test(u.numDocumentoIdentificacion || '')) err(`${p}.numDocumentoIdentificacion`, 'Documento del paciente: 4 a 20 caracteres');
    if (!rc.codes(rc.USER_TYPES).includes(u.tipoUsuario)) err(`${p}.tipoUsuario`, 'Tipo de usuario no válido');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(u.fechaNacimiento || '')) err(`${p}.fechaNacimiento`, 'Falta la fecha de nacimiento del paciente');
    if (!['M', 'F', 'I'].includes(u.codSexo)) err(`${p}.codSexo`, 'Falta el sexo del paciente');
    if (!u.codPaisResidencia) err(`${p}.codPaisResidencia`, 'País de residencia sin código numérico: corrige el país en la ficha del paciente');
    if (u.codPaisResidencia === '170' && !/^\d{5}$/.test(u.codMunicipioResidencia || '')) err(`${p}.codMunicipioResidencia`, 'Falta el municipio de residencia (código DANE de 5 dígitos)');
    if (u.codZonaTerritorialResidencia && !['01', '02'].includes(u.codZonaTerritorialResidencia)) err(`${p}.codZonaTerritorialResidencia`, 'Zona de residencia no válida');
    if (!u.codPaisOrigen) err(`${p}.codPaisOrigen`, 'País de origen sin código numérico');
    if (['10', '14'].includes(u.tipoUsuario) && !u.registroSIRAS) err(`${p}.registroSIRAS`, 'Tipo de usuario 10 o 14 exige el registro SIRAS');

    (u.servicios.consultas || []).forEach((c, j) => {
      const q = `${p}.servicios.consultas[${j}]`;
      if (!/^\d{12}$/.test(c.codPrestador || '')) err(`${q}.codPrestador`, 'Código de habilitación REPS de 12 dígitos');
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(c.fechaInicioAtencion || '')) err(`${q}.fechaInicioAtencion`, 'Fecha de la atención inválida');
      if (!/^\d{6}$/.test(c.codConsulta || '')) err(`${q}.codConsulta`, 'Falta el CUPS de la consulta (6 dígitos) en la historia clínica firmada');
      else if (!hb.codes(hb.CONSULT_CUPS).includes(c.codConsulta)) warn(`${q}.codConsulta`, `CUPS ${c.codConsulta} fuera de la lista de consultas de optometría y oftalmología conocida: verifica en la tabla CUPSRips`);
      if (!hb.codes(hb.CARE_MODALITIES).includes(c.modalidadGrupoServicioTecSal)) err(`${q}.modalidadGrupoServicioTecSal`, 'Modalidad de atención no válida');
      if (!hb.codes(hb.SERVICE_GROUPS).includes(c.grupoServicios)) err(`${q}.grupoServicios`, 'Grupo de servicios no válido');
      if (typeof c.codServicio !== 'number') err(`${q}.codServicio`, 'El código de servicio va como número');
      if (!rc.codes(rc.CONSULT_PURPOSES).includes(c.finalidadTecnologiaSalud)) err(`${q}.finalidadTecnologiaSalud`, 'Falta la finalidad de la consulta o no es válida para consultas');
      if (!rc.codes(rc.CONSULT_CAUSES).includes(c.causaMotivoAtencion)) err(`${q}.causaMotivoAtencion`, 'Falta la causa de la atención');
      if (!/^[A-Z]\d{2}[0-9A-Z]$/.test(c.codDiagnosticoPrincipal || '')) err(`${q}.codDiagnosticoPrincipal`, 'Falta el diagnóstico principal (CIE-10 de 4 caracteres)');
      if (!rc.codes(rc.DIAGNOSIS_TYPES).includes(c.tipoDiagnosticoPrincipal)) err(`${q}.tipoDiagnosticoPrincipal`, 'Falta el tipo de diagnóstico principal');
      if (!hb.PROFESSIONAL_DOC_TYPES.includes(c.tipoDocumentoIdentificacion)) err(`${q}.tipoDocumentoIdentificacion`, 'Documento del profesional: falta o el tipo no es válido (perfil profesional)');
      if (!/^.{4,20}$/.test(c.numDocumentoIdentificacion || '')) err(`${q}.numDocumentoIdentificacion`, 'Falta el documento del profesional (perfil profesional)');
      if (snap.payment_modality === '04' && !(c.vrServicio > 0)) err(`${q}.vrServicio`, 'Pago por evento: el valor del servicio debe ser mayor a cero');
      if (!['01', '02', '03', '05'].includes(c.conceptoRecaudo)) err(`${q}.conceptoRecaudo`, 'Concepto de recaudo no válido en el RIPS');
      if (c.conceptoRecaudo !== '05' && hb.PURPOSES_WITHOUT_COPAY.includes(c.finalidadTecnologiaSalud)) err(`${q}.conceptoRecaudo`, `La finalidad ${c.finalidadTecnologiaSalud} no admite pago moderador (concepto 05)`);
      if (c.conceptoRecaudo === '05' && c.valorPagoModerador !== 0) err(`${q}.valorPagoModerador`, 'Sin concepto de recaudo el pago moderador es 0');
      if (c.conceptoRecaudo !== '05' && !(c.valorPagoModerador > 0)) err(`${q}.valorPagoModerador`, 'Falta el valor del pago moderador');
      if (c.conceptoRecaudo !== '05' && ctx?.charge?.copay_sale_id && !c.numFEVPagoModerador) err(`${q}.numFEVPagoModerador`, 'La factura del pago moderador (SS-Recaudo) aún no tiene número DIAN');
    });
  });

  for (const m of hb.coverageErrors({ coverage: snap.coverage, userType: json.usuarios[0]?.tipoUsuario, modality: snap.payment_modality, concept: snap.concept })) err('factura', m);
  // La suma de los servicios debe cuadrar con la factura (pago por evento).
  if (snap.payment_modality === '04' && !json.tipoNota) {
    const sum = round2(json.usuarios.flatMap((u) => u.servicios.consultas || []).reduce((s, c) => s + Number(c.vrServicio || 0), 0));
    const total = round2(ctx.sale.total_amount);
    if (Math.abs(sum - total) > 1) err('factura', `La suma de los servicios del RIPS (${sum}) no cuadra con el total de la factura (${total})`);
  }
  if (!snap.cucon && !snap.no_contract_reason) warn('factura', 'Sin CUCON ni motivo de factura sin contrato: el MUV lo notifica (DND129)');
  return out;
}

function filingDeadline(sale) {
  const { addBusinessDays } = require('../radian/businessDays');
  const issued = sale.dian_accepted_at || sale.dian_sent_at || sale.created_at;
  return addBusinessDays(issued, hb.FILING_BUSINESS_DAYS);
}

/** Genera (o regenera) el RIPS de una factura. kind: 'factura' | 'nota_ajuste'. */
async function generate(tenantId, saleId, userId, { kind = 'factura' } = {}) {
  const ctx = await loadContext(tenantId, saleId);
  const prior = await OcRipsDocument.findAll({ where: { tenant_id: tenantId, sale_id: saleId }, order: [['created_at', 'DESC']] });
  const accepted = prior.find((d) => d.kind === 'factura' && d.status === 'aceptado');
  if (kind === 'factura' && accepted) throw httpError(409, `El RIPS de esta factura ya tiene CUV. Para corregir datos usa una nota de ajuste.`);
  if (kind === 'nota_ajuste' && !accepted) throw httpError(409, 'La nota de ajuste corrige un RIPS ya aceptado (con CUV)');
  const sameKind = prior.filter((d) => d.kind === kind);
  const revision = (sameKind[0]?.revision || 0) + 1;
  const note = kind === 'nota_ajuste' ? { type: hb.NOTE_TYPES.ajuste, number: `${ctx.sale.dian_invoice_number}-NA${revision}`.slice(0, 20) } : null;
  const json = buildJson(ctx, note);
  const problems = validate(json, ctx);
  if (kind === 'nota_ajuste' && accepted) {
    // La nota de ajuste no puede cambiar valores ni la identificación del usuario.
    const a = accepted.rips_json.usuarios[0];
    const b = json.usuarios[0];
    const ca = a.servicios.consultas[0];
    const cb = b.servicios.consultas[0];
    for (const k of ['tipoDocumentoIdentificacion', 'numDocumentoIdentificacion', 'tipoUsuario', 'consecutivo']) if (a[k] !== b[k]) problems.push({ level: 'error', path: `usuarios[0].${k}`, message: 'La nota de ajuste no puede cambiar la identificación ni el tipo de usuario' });
    for (const k of ['vrServicio', 'conceptoRecaudo', 'valorPagoModerador', 'numFEVPagoModerador']) if (ca[k] !== cb[k]) problems.push({ level: 'error', path: `usuarios[0].servicios.consultas[0].${k}`, message: 'La nota de ajuste no puede cambiar valores' });
    if (stable(a) === stable(b)) problems.push({ level: 'error', path: 'usuarios', message: 'No hay cambios frente al RIPS aceptado: corrige primero la atención (versión nueva de la historia) o la ficha del paciente' });
  }
  // Las revisiones sin enviar quedan reemplazadas por la nueva.
  await OcRipsDocument.update({ status: 'reemplazado' }, {
    where: { tenant_id: tenantId, sale_id: saleId, kind, status: { [Op.in]: ['generado', 'con_errores', 'validado', 'rechazado'] } },
  });
  return OcRipsDocument.create({
    tenant_id: tenantId,
    branch_id: ctx.charge.branch_id,
    sale_id: saleId,
    kind,
    revision,
    invoice_number: ctx.sale.dian_invoice_number,
    note_number: note?.number || null,
    payer_customer_id: ctx.sale.customer_id,
    total: ctx.sale.total_amount,
    spec_version: hb.SPEC_VERSION,
    rips_json: json,
    local_errors: problems,
    status: problems.some((p) => p.level === 'error') ? 'con_errores' : 'validado',
    filing_deadline: kind === 'factura' ? filingDeadline(ctx.sale) : null,
    created_by: userId,
  });
}

/** Generar sin romper el cobro (después de facturar). */
async function generateSafe(tenantId, saleId, userId) {
  try {
    return await generate(tenantId, saleId, userId);
  } catch (e) {
    console.error('[rips] generación automática:', e.message);
    return null;
  }
}

async function loadDoc(tenantId, id, branchId = null) {
  const d = await OcRipsDocument.findOne({ where: { id, tenant_id: tenantId } });
  if (!d || (branchId && d.branch_id !== branchId)) throw httpError(404, 'RIPS no encontrado');
  return d;
}

/** Radicación ante el pagador (fecha y número de radicado). */
async function registerFiling(tenantId, id, branchId, body) {
  const d = await loadDoc(tenantId, id, branchId);
  if (d.kind !== 'factura') throw httpError(400, 'Se radica la factura');
  if (d.status !== 'aceptado') throw httpError(409, 'Solo se radica con el RIPS aceptado (CUV)');
  const at = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.filed_at || '')) ? body.filed_at : null;
  if (!at) throw httpError(400, 'Fecha de radicación inválida');
  const ref = String(body?.filing_reference || '').trim().slice(0, 80);
  if (!ref) throw httpError(400, 'Escribe el número de radicado que dio el pagador');
  await d.update({ filed_at: at, filing_reference: ref });
  return d;
}

/** Facturas en salud con su último RIPS, para la bandeja. */
async function listInvoices(tenantId, { branchId = null, status = null, from = null, to = null } = {}) {
  const { Sale, Customer } = require('../../models');
  const where = { tenant_id: tenantId, health_snapshot: { [Op.ne]: null }, sale_id: { [Op.ne]: null }, status: 'facturado' };
  if (branchId) where.branch_id = branchId;
  if (from || to) where.created_at = { ...(from ? { [Op.gte]: new Date(`${from}T00:00:00-05:00`) } : {}), ...(to ? { [Op.lte]: new Date(`${to}T23:59:59-05:00`) } : {}) };
  const charges = await OcCharge.findAll({ where, order: [['created_at', 'DESC']], limit: 500 });
  if (!charges.length) return [];
  const saleIds = charges.map((c) => c.sale_id);
  const [sales, docs, glosas, patients] = await Promise.all([
    Sale.findAll({ where: { tenant_id: tenantId, id: saleIds }, attributes: ['id', 'sale_number', 'dian_invoice_number', 'dian_status', 'total_amount', 'customer_id', 'dian_accepted_at', 'created_at'] }),
    OcRipsDocument.findAll({ where: { tenant_id: tenantId, sale_id: saleIds }, order: [['created_at', 'DESC']] }),
    OcGlosa.findAll({ where: { tenant_id: tenantId, sale_id: saleIds }, attributes: ['sale_id', 'status', 'amount'] }),
    OcPatient.findAll({ where: { tenant_id: tenantId, id: [...new Set(charges.map((c) => c.patient_id))] }, attributes: ['id', 'first_name', 'first_last_name', 'document_type', 'document_number'] }),
  ]);
  const customers = await Customer.findAll({ where: { tenant_id: tenantId, id: [...new Set(sales.map((s) => s.customer_id))] }, attributes: ['id', 'first_name', 'last_name', 'business_name'] });
  const saleBy = new Map(sales.map((s) => [s.id, s]));
  const custBy = new Map(customers.map((c) => [c.id, c]));
  const patBy = new Map(patients.map((p) => [p.id, p]));
  const now = Date.now();
  const rows = charges.map((c) => {
    const s = saleBy.get(c.sale_id);
    const mine = docs.filter((d) => d.sale_id === c.sale_id);
    const inv = mine.find((d) => d.kind === 'factura' && d.status !== 'reemplazado');
    const cust = s && custBy.get(s.customer_id);
    const p = patBy.get(c.patient_id);
    const g = glosas.filter((x) => x.sale_id === c.sale_id);
    const rips = inv ? inv.status : 'sin_generar';
    const filed = Boolean(inv?.filed_at);
    return {
      sale_id: c.sale_id,
      charge_id: c.id,
      invoice_number: s?.dian_invoice_number || s?.sale_number || null,
      dian_status: s?.dian_status || null,
      total: s ? Number(s.total_amount) : null,
      payer: cust ? (cust.business_name || [cust.first_name, cust.last_name].filter(Boolean).join(' ')) : null,
      billed_to: c.billed_to,
      patient: p ? `${[p.first_name, p.first_last_name].filter(Boolean).join(' ')} · ${p.document_type} ${p.document_number}` : null,
      coverage_label: hb.label(hb.COVERAGES, c.health_snapshot.coverage),
      rips_status: rips,
      rips_id: inv?.id || null,
      errors: inv ? inv.local_errors.filter((e) => e.level === 'error').length + (inv.muv_errors || []).filter((e) => e.clase === 'RECHAZADO').length : 0,
      cuv: inv?.cuv || null,
      simulated: Boolean(inv?.simulated),
      filing_deadline: inv?.filing_deadline || null,
      filed_at: inv?.filed_at || null,
      filing_overdue: Boolean(c.billed_to === 'payer' && !filed && inv?.filing_deadline && new Date(inv.filing_deadline).getTime() < now),
      needs_filing: c.billed_to === 'payer',
      glosas_open: g.filter((x) => ['recibida', 'parcial'].includes(x.status)).length,
      created_at: c.created_at,
    };
  });
  return status ? rows.filter((r) => (status === 'pendientes' ? r.rips_status !== 'aceptado' : status === 'por_radicar' ? r.needs_filing && r.rips_status === 'aceptado' && !r.filed_at : r.rips_status === status)) : rows;
}

async function getInvoice(tenantId, saleId) {
  const { Sale } = require('../../models');
  const sale = await Sale.findOne({ where: { id: saleId, tenant_id: tenantId }, attributes: ['id', 'sale_number', 'dian_invoice_number', 'dian_status', 'total_amount', 'paid_amount', 'customer_id', 'cufe', 'dian_accepted_at'] });
  if (!sale) throw httpError(404, 'Factura no encontrada');
  const charge = await OcCharge.findOne({ where: { tenant_id: tenantId, sale_id: saleId }, order: [['created_at', 'DESC']] });
  const [docs, glosas] = await Promise.all([
    OcRipsDocument.findAll({ where: { tenant_id: tenantId, sale_id: saleId }, order: [['created_at', 'DESC']] }),
    OcGlosa.findAll({ where: { tenant_id: tenantId, sale_id: saleId }, order: [['received_at', 'DESC']] }),
  ]);
  const snap = charge?.health_snapshot || null;
  return {
    sale: sale.get({ plain: true }),
    charge: charge ? { id: charge.id, branch_id: charge.branch_id, billed_to: charge.billed_to, tariff_amount: charge.tariff_amount, copay_amount: charge.copay_amount } : null,
    health: snap ? {
      ...snap,
      payment_modality_label: hb.label(hb.PAYMENT_MODALITIES, snap.payment_modality),
      coverage_label: hb.label(hb.COVERAGES, snap.coverage),
      no_contract_label: snap.no_contract_reason ? hb.label(hb.NO_CONTRACT_REASONS, snap.no_contract_reason) : null,
      concept_label: hb.label(hb.COLLECTION_CONCEPTS, snap.concept),
    } : null,
    documents: docs.map((d) => d.get({ plain: true })),
    glosas: glosas.map((g) => g.get({ plain: true })),
  };
}

module.exports = {
  buildJson, validate, generate, generateSafe, loadContext, loadDoc, registerFiling, listInvoices, getInvoice,
  filingDeadline, cie10, ripsDateTime, COUNTRY_NUMERIC,
};
