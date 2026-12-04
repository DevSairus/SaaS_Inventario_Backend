// backend/src/services/ophthalmic/muv.service.js
//
// Consultorio, Fase 6 — envío del RIPS al Mecanismo Único de Validación (MUV)
// por la API Docker FEV-RIPS de MinSalud (manual de consumo v4.3, nov-2025).
//
// El facturador instala el contenedor (por defecto https://localhost:9443,
// certificado propio) en una máquina suya y se registra en SISPRO. Pitbox:
//   1. POST /api/Auth/LoginSISPRO  { persona: { identificacion: { tipo, numero } }, clave, nit }
//   2. POST /api/PaquetesFevRips/CargarFevRips | CargarNotaAjuste | CargarNCTotal…
//      { rips, xmlFevFile: base64(AttachedDocument) }
//   3. Respuesta: ResultState, CodigoUnicoValidacion (CUV), ResultadosValidacion[]
//      (Clase RECHAZADO | NOTIFICACION). Se lee sin importar mayúsculas.
//
// Modo simulación: si la empresa factura en simulación DIAN (demos), el MUV
// también se simula: valida localmente y entrega un CUV de demostración
// marcado como simulado. Nunca se presenta como real.

const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { OcRipsConfig, OcRipsDocument } = require('../../models/ophthalmic/OphthalmicModels');
const { encryptToken, decryptToken } = require('../../utils/metaTokenCrypto');
const rips = require('./rips.service');

const httpError = (status, message) => Object.assign(new Error(message), { status });

const ENDPOINTS = {
  factura: '/api/PaquetesFevRips/CargarFevRips',
  nota_ajuste: '/api/PaquetesFevRips/CargarNotaAjuste',
  nota_credito: '/api/PaquetesFevRips/CargarNC',
  nota_debito: '/api/PaquetesFevRips/CargarND',
};

// ── Configuración ────────────────────────────────────────────────────────────

async function getConfigRow(tenantId) {
  let c = await OcRipsConfig.findOne({ where: { tenant_id: tenantId } });
  if (!c) c = await OcRipsConfig.create({ tenant_id: tenantId, muv_base_url: 'https://localhost:9443' });
  return c;
}

async function isSimulated(tenantId) {
  const { Tenant } = require('../../models');
  const { isSimulation } = require('../dian/dianSimulation');
  const tenant = await Tenant.findByPk(tenantId, { attributes: ['id', 'dian_config'] });
  return isSimulation(tenant);
}

async function getConfig(tenantId) {
  const c = await getConfigRow(tenantId);
  // Copia: sin asociaciones, get({ plain: true }) devuelve el mismo dataValues.
  const { sispro_password_enc: pwd, ...x } = { ...c.get({ plain: true }) };
  return { ...x, has_password: Boolean(pwd), simulated: await isSimulated(tenantId) };
}

async function saveConfig(tenantId, body, userId) {
  const c = await getConfigRow(tenantId);
  const v = { updated_by: userId };
  if (body.muv_base_url !== undefined) {
    const url = String(body.muv_base_url || '').trim().replace(/\/$/, '');
    if (url && !/^https?:\/\/[^\s]+$/.test(url)) throw httpError(400, 'URL del MUV inválida (ej.: https://localhost:9443)');
    v.muv_base_url = url || null;
  }
  if (body.sispro_document_type !== undefined) v.sispro_document_type = String(body.sispro_document_type || '').trim().toUpperCase().slice(0, 4) || null;
  if (body.sispro_document_number !== undefined) v.sispro_document_number = String(body.sispro_document_number || '').replace(/\s/g, '').slice(0, 20) || null;
  if (body.sispro_password) v.sispro_password_enc = encryptToken(String(body.sispro_password));
  if (body.auto_send !== undefined) v.auto_send = body.auto_send === true || body.auto_send === 'true';
  await c.update(v);
  return getConfig(tenantId);
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

/** POST JSON. El contenedor usa su propio certificado: se acepta sin CA pública. */
function postJson(baseUrl, path, body, token = null, timeoutMs = 120000) {
  const url = new URL(path, `${baseUrl}/`);
  const lib = url.protocol === 'https:' ? https : http;
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      rejectUnauthorized: false,
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = data ? JSON.parse(data) : null; } catch { /* respuesta no JSON */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('El MUV no respondió a tiempo')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/** Mensaje legible de un error de red (ECONNREFUSED trae message vacío). */
const netMessage = (e) => {
  const code = e?.code || e?.errors?.[0]?.code;
  return ({ ECONNREFUSED: 'el contenedor no responde (¿está encendido?)', ENOTFOUND: 'no se encuentra el servidor', ETIMEDOUT: 'tiempo de espera agotado' }[code]) || e?.message || code || 'error de red';
};

/** Lee una propiedad sin importar PascalCase / camelCase. */
const pick = (o, key) => {
  if (!o || typeof o !== 'object') return undefined;
  const k = Object.keys(o).find((x) => x.toLowerCase() === key.toLowerCase());
  return k ? o[k] : undefined;
};

/** Respuesta del MUV a la forma interna. */
function normalizeResult(json) {
  const results = (pick(json, 'ResultadosValidacion') || []).map((r) => ({
    clase: String(pick(r, 'Clase') || '').toUpperCase(),
    codigo: pick(r, 'Codigo') || null,
    descripcion: pick(r, 'Descripcion') || null,
    observaciones: pick(r, 'Observaciones') || null,
    path: pick(r, 'PathFuente') || null,
    fuente: pick(r, 'Fuente') || null,
  }));
  const ok = pick(json, 'ResultState') === true && !results.some((r) => r.clase === 'RECHAZADO');
  const cuv = pick(json, 'CodigoUnicoValidacion');
  return { ok, cuv: ok && /^[0-9a-f]{96}$/i.test(String(cuv || '')) ? String(cuv) : null, results, processId: pick(json, 'ProcesoId') || null };
}

async function login(cfg, tenantNit) {
  if (!cfg.muv_base_url) throw httpError(400, 'Configura la URL del MUV (contenedor FEV-RIPS de MinSalud)');
  if (!cfg.sispro_document_type || !cfg.sispro_document_number || !cfg.sispro_password_enc) throw httpError(400, 'Configura el usuario de SISPRO del facturador (tipo y número de documento y clave)');
  let r;
  try {
    r = await postJson(cfg.muv_base_url, '/api/Auth/LoginSISPRO', {
      persona: { identificacion: { tipo: cfg.sispro_document_type, numero: cfg.sispro_document_number } },
      clave: decryptToken(cfg.sispro_password_enc),
      nit: tenantNit,
    }, null, 30000);
  } catch (e) {
    throw httpError(502, `No hay conexión con el MUV (${cfg.muv_base_url}): ${netMessage(e)}`);
  }
  const token = pick(r.json, 'token');
  if (r.status >= 400 || !token || pick(r.json, 'login') === false) {
    const errors = pick(r.json, 'errors');
    throw httpError(502, `SISPRO rechazó el ingreso: ${(Array.isArray(errors) ? errors.join('; ') : errors) || r.text?.slice(0, 200) || r.status}`);
  }
  return token;
}

async function testConnection(tenantId) {
  const { Tenant } = require('../../models');
  const cfg = await getConfigRow(tenantId);
  const tenant = await Tenant.findByPk(tenantId);
  let ok = false;
  let message;
  try {
    await login(cfg, ripsNit(tenant));
    ok = true;
    message = 'Conexión con el MUV y SISPRO correcta';
  } catch (e) {
    message = e.message;
  }
  await cfg.update({ last_test_at: new Date(), last_test_ok: ok, last_test_message: String(message).slice(0, 500) });
  return { ok, message };
}

const ripsNit = (tenant) => {
  const { withSimulation } = require('../dian/dianSimulation');
  return String((withSimulation(tenant).dian_config || {}).nit || tenant.tax_id || '').split('-')[0].replace(/\D/g, '');
};

// ── AttachedDocument de la factura ───────────────────────────────────────────

async function attachedDocumentFor(tenant, saleId, simulated) {
  const { Sale, DianEvent } = require('../../models');
  const sale = await Sale.findOne({ where: { id: saleId, tenant_id: tenant.id } });
  const ev = await DianEvent.findOne({
    where: { tenant_id: tenant.id, sale_id: saleId, status: 'accepted', document_type: 'Invoice' },
    order: [['created_at', 'DESC']],
  });
  if (!ev?.request_xml) throw httpError(409, 'No está guardado el XML firmado de la factura: no se puede armar el AttachedDocument');
  let ar = null;
  const b64 = String(ev.response_raw || '').match(/XmlBase64Bytes>([A-Za-z0-9+/=]+)</);
  if (b64) ar = Buffer.from(b64[1], 'base64').toString('utf8');
  if (!ar && simulated) {
    ar = `<ApplicationResponse xmlns="urn:oasis:names:specification:ubl:schema:xsd:ApplicationResponse-2"><!-- SIMULACIÓN: sin respuesta real de la DIAN --><ID>${sale.dian_invoice_number}</ID></ApplicationResponse>`;
  }
  if (!ar) throw httpError(409, 'No está guardada la respuesta de validación de la DIAN (ApplicationResponse) de esta factura');
  const dianKit = require('../dian/dianKitAdapter');
  const xml = await dianKit.buildAttachedDocument(tenant, {
    signedInvoiceXml: ev.request_xml,
    applicationResponseXml: ar,
    invoiceNumber: sale.dian_invoice_number,
    cufe: sale.cufe,
    validatedAt: sale.dian_accepted_at,
  });
  return Buffer.from(xml, 'utf8').toString('base64');
}

// ── Envío ────────────────────────────────────────────────────────────────────

function simulatedResult(doc) {
  const notifications = [{ clase: 'NOTIFICACION', codigo: 'SIM', descripcion: 'SIMULACIÓN: validación del MUV no ejecutada (demostración sin validez)', observaciones: null, path: null, fuente: 'Rips' }];
  const cuv = crypto.createHash('sha384').update(JSON.stringify(doc.rips_json) + doc.id).digest('hex');
  return { ok: true, cuv, results: notifications, processId: null };
}

/**
 * Envía un RIPS (factura o nota de ajuste) al MUV. Solo RIPS sin errores
 * locales. Aceptado → CUV; rechazado → errores del MUV por regla.
 */
async function send(tenantId, docId, branchId, userId) {
  const { Tenant } = require('../../models');
  const doc = await rips.loadDoc(tenantId, docId, branchId);
  if (doc.status === 'aceptado') throw httpError(409, 'Este RIPS ya tiene CUV');
  if (doc.status === 'reemplazado') throw httpError(409, 'Hay una versión más reciente de este RIPS');
  if (doc.status === 'con_errores') throw httpError(409, 'Corrige los errores de la validación local y vuelve a generar el RIPS');
  const tenant = await Tenant.findByPk(tenantId);
  const simulated = await isSimulated(tenantId);

  let result;
  let raw;
  if (simulated) {
    result = simulatedResult(doc);
    raw = { simulated: true, CodigoUnicoValidacion: result.cuv, ResultState: true };
  } else {
    const cfg = await getConfigRow(tenantId);
    const token = await login(cfg, ripsNit(tenant));
    const xmlFevFile = doc.kind === 'nota_ajuste' ? '' : await attachedDocumentFor(tenant, doc.sale_id, false);
    let r;
    try {
      r = await postJson(cfg.muv_base_url, ENDPOINTS[doc.kind], { rips: doc.rips_json, xmlFevFile }, token);
    } catch (e) {
      throw httpError(502, `No hay conexión con el MUV: ${netMessage(e)}`);
    }
    if (!r.json) throw httpError(502, `Respuesta inesperada del MUV (${r.status}): ${String(r.text).slice(0, 200)}`);
    raw = r.json;
    result = normalizeResult(r.json);
  }
  await doc.update({
    status: result.ok ? 'aceptado' : 'rechazado',
    cuv: result.cuv,
    muv_response: raw,
    muv_errors: result.results,
    sent_at: new Date(),
    accepted_at: result.ok ? new Date() : null,
    simulated,
    created_by: doc.created_by || userId,
  });
  return doc;
}

/** Consulta pública del CUV en el MUV (sin autenticación). */
async function lookupCuv(tenantId, cuv) {
  if (await isSimulated(tenantId)) return { simulated: true, cuv, esValido: true };
  const cfg = await getConfigRow(tenantId);
  if (!cfg.muv_base_url) throw httpError(400, 'Configura la URL del MUV');
  const r = await postJson(cfg.muv_base_url, '/api/ConsultasFevRips/ConsultarCUV', { codigoUnicoValidacion: cuv }, null, 30000);
  return r.json || { status: r.status, text: String(r.text).slice(0, 500) };
}

/** Automático después de facturar (si la empresa lo activa): genera y envía. */
async function autoAfterInvoice(tenantId, saleId, userId) {
  // Hace falta la factura de la EPS aceptada y, si hubo pago moderador, su
  // factura SS-Recaudo con número DIAN (va en numFEVPagoModerador). La que
  // llegue de segunda dispara el RIPS.
  const { Sale } = require('../../models');
  const { OcCharge, OcRipsDocument: Doc } = require('../../models/ophthalmic/OphthalmicModels');
  const charge = await OcCharge.findOne({ where: { tenant_id: tenantId, sale_id: saleId }, order: [['created_at', 'DESC']] });
  const payerSale = await Sale.findOne({ where: { id: saleId, tenant_id: tenantId }, attributes: ['id', 'dian_status'] });
  if (!payerSale || payerSale.dian_status !== 'accepted') return null;
  if (charge?.copay_sale_id) {
    const copay = await Sale.findOne({ where: { id: charge.copay_sale_id, tenant_id: tenantId }, attributes: ['id', 'dian_invoice_number', 'dian_status'] });
    if (!copay?.dian_invoice_number || copay.dian_status !== 'accepted') return null;
  }
  const existing = await Doc.findOne({ where: { tenant_id: tenantId, sale_id: saleId, status: ['validado', 'enviado', 'aceptado'] } }).catch(() => null);
  if (existing) return existing;
  const doc = await rips.generateSafe(tenantId, saleId, userId);
  if (!doc || doc.status !== 'validado') return doc;
  const cfg = await OcRipsConfig.findOne({ where: { tenant_id: tenantId } });
  const simulated = await isSimulated(tenantId);
  if (!simulated && !cfg?.auto_send) return doc;
  try {
    return await send(tenantId, doc.id, null, userId);
  } catch (e) {
    console.error('[rips] envío automático al MUV:', e.message);
    return doc;
  }
}

void OcRipsDocument;
module.exports = { getConfig, saveConfig, testConnection, send, lookupCuv, autoAfterInvoice, normalizeResult, attachedDocumentFor, login, postJson, ENDPOINTS };
