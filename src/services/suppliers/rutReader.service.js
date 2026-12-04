// backend/src/services/suppliers/rutReader.service.js
//
// Lectura del RUT (formulario 001 de la DIAN) para crear un proveedor o un
// cliente: el usuario sube el PDF o una foto y se devuelven los campos del
// formulario ya llenos (mapRutToSupplier / mapRutToCustomer). No guarda nada:
// el usuario revisa y guarda.
//
// El texto lo saca el servicio OCR propio (services/ocr/ocrClient.js:
// pdfplumber para el PDF que descarga la DIAN, Tesseract para fotos), igual
// que la factura de energía del cotizador solar; parseRutText arma los campos
// a partir de las etiquetas de las casillas. Con el PDF de la DIAN la lectura
// es exacta; con fotos depende de la nitidez (lo que no se lea queda vacío).
//
// Correspondencia de responsabilidades (casilla 53 del RUT) con los datos del
// proveedor:
//   47 Régimen Simple → tax_regime 'simple'; 48 responsable de IVA → 'comun';
//   49 no responsable de IVA → 'no_responsable';
//   13 gran contribuyente → O-13 + retention_config.is_gran_contribuyente;
//   15 autorretenedor → O-15 + retention_config.is_autoretenedor;
//   23 agente de retención en IVA → O-23; 47 → O-47; sin ninguna → R-99-PN.

const ACCEPTED = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

function computeNitCheckDigit(nit) {
  const weights = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  const digits = String(nit).replace(/\D/g, '').split('').reverse();
  const sum = digits.reduce((acc, d, i) => acc + Number(d) * weights[i], 0);
  const mod = sum % 11;
  return mod < 2 ? mod : 11 - mod;
}

const digits = (v) => (v == null ? '' : String(v).replace(/\D/g, ''));
const clean = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());
const titleCase = (s) => clean(s).toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());

// Etiqueta de casilla del formulario ("35. Razón social", "41. Dirección principal"…).
const LABEL_RE = /^\s*\d{1,3}\.\s+\S/;
const spacedDigits = (s) => String(s || '').replace(/\s+/g, '');
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

// Partículas de apellidos compuestos: con ellas no se puede saber dónde
// termina el apellido, así que el nombre queda en el orden del RUT.
const NAME_PARTICLES = new Set(['DE', 'DEL', 'LA', 'LAS', 'LOS', 'Y', 'VAN', 'VON', 'SAN', 'MC']);

/**
 * El RUT trae "apellido1 apellido2 nombre1 otros" en un solo renglón (el texto
 * no conserva las columnas). Lo pasa a "nombres apellidos", que es como se
 * guarda first_name + last_name. sure = false cuando el orden es dudoso.
 */
function orderPersonName(raw) {
  const tokens = clean(raw).split(' ').filter(Boolean);
  if (tokens.length < 2 || tokens.length > 4 || tokens.some((t) => NAME_PARTICLES.has(fold(t)))) {
    return { name: tokens.join(' '), sure: false };
  }
  if (tokens.length === 2) return { name: `${tokens[1]} ${tokens[0]}`, sure: true };
  if (tokens.length === 4) return { name: `${tokens[2]} ${tokens[3]} ${tokens[0]} ${tokens[1]}`, sure: true };
  // 3 palabras: lo común es dos apellidos y un nombre.
  return { name: `${tokens[2]} ${tokens[0]} ${tokens[1]}`, sure: false };
}

/**
 * Lee las casillas del RUT a partir del texto del OCR (texto de
 * pdfplumber: una línea por renglón, dígitos de las casillas separados por
 * espacio). Solo se usa la hoja 1. Devuelve el mismo objeto que espera
 * mapRutToSupplier; lo que no encuentre queda en null.
 */
function parseRutText(text) {
  const all = String(text || '');
  // Solo la hoja 1 (la 2 y la 3 repiten el NIT y traen otras casillas).
  const page1 = all.split(/P[aá]gina\s+2\s+de|Hoja\s+2\b/i)[0];
  const lines = page1.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const F = lines.map(fold);
  const find = (re, from = 0) => { for (let i = from; i < F.length; i += 1) if (re.test(F[i])) return i; return -1; };
  // Valor = la línea siguiente a la etiqueta, si no es otra etiqueta (pdfplumber
  // omite los renglones vacíos, así que una casilla vacía "salta" a la siguiente etiqueta).
  const valueAfter = (re) => {
    const i = find(re);
    if (i < 0 || i + 1 >= lines.length) return null;
    const v = lines[i + 1];
    return LABEL_RE.test(v) || /^(IDENTIFICACION|UBICACION|CLASIFICACION|LUGAR DE EXPEDICION)\b/.test(F[i + 1]) ? null : v;
  };

  const r = {
    es_rut: /REGISTRO UNICO TRIBUTARIO|NUMERO DE IDENTIFICACION TRIBUTARIA \(NIT\)/.test(fold(page1)),
    nit: null, dv: null, tipo_contribuyente: null, tipo_documento: null, numero_identificacion: null,
    nombre_completo: null, razon_social: null, nombre_comercial: null,
    pais: null, departamento: null, departamento_codigo: null, municipio: null, municipio_codigo: null,
    direccion: null, correo: null, codigo_postal: null, telefono_1: null, telefono_2: null,
    actividad_principal_ciiu: null, responsabilidades: [], observaciones: null,
  };

  // 5. NIT y 6. DV: un solo grupo de dígitos; el último es el DV (se confirma con el cálculo).
  const nitLine = valueAfter(/^5\. NUMERO DE IDENTIFICACION TRIBUTARIA/);
  const nitDigits = nitLine && (nitLine.match(/^((?:\d\s?){6,16})/) || [])[1];
  if (nitDigits) {
    const d = spacedDigits(nitDigits);
    r.nit = d.slice(0, -1);
    r.dv = d.slice(-1);
  }

  // 24. Tipo de contribuyente (25/26 en la misma línea para personas naturales).
  const typeLine = valueAfter(/^24\. TIPO DE CONTRIBUYENTE/);
  if (typeLine) {
    const t = fold(typeLine);
    if (/JURIDICA/.test(t)) r.tipo_contribuyente = 'persona_juridica';
    else if (/NATURAL/.test(t)) r.tipo_contribuyente = 'persona_natural';
    const doc = t.match(/(CEDULA DE CIUDADANIA|CEDULA DE EXTRANJERIA|PASAPORTE|TARJETA DE IDENTIDAD|NIT)\s+((?:\d\s?){2})\s+((?:\d\s?){5,15})/);
    if (doc) { r.tipo_documento = spacedDigits(doc[2]); r.numero_identificacion = spacedDigits(doc[3]); }
  }

  // 31-34. Apellidos y nombres (persona natural): en el orden del RUT.
  const names = valueAfter(/^31\. PRIMER APELLIDO/);
  if (names) r.nombre_completo = names;
  r.razon_social = valueAfter(/^35\. RAZON SOCIAL/);
  const trade = valueAfter(/^36\. NOMBRE COMERCIAL/);
  if (trade) r.nombre_comercial = trade;

  // 38-40. País (código 3), departamento (código 2), municipio (código 3).
  const loc = valueAfter(/^38\. PAIS/);
  const m = loc && loc.match(/^(.+?)\s+((?:\d\s?){3})\s+(.+?)\s+((?:\d\s?){2})\s+(.+?)\s+((?:\d\s?){3})$/);
  if (m) {
    r.pais = m[1]; r.departamento = m[3]; r.departamento_codigo = spacedDigits(m[4]);
    r.municipio = m[5]; r.municipio_codigo = spacedDigits(m[6]);
  } else if (loc) {
    r.observaciones = 'No se pudo separar país, departamento y municipio.';
  }

  r.direccion = valueAfter(/^41\. DIRECCION PRINCIPAL/);
  const mailIdx = find(/^42\. CORREO ELECTRONICO/);
  const mail = mailIdx >= 0 && lines.slice(mailIdx, mailIdx + 2).join(' ').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (mail) r.correo = mail[0];

  // 43. Código postal, 44. Teléfono 1, 45. Teléfono 2 (en el mismo renglón).
  const telIdx = find(/^43\. CODIGO POSTAL/);
  if (telIdx >= 0) {
    const tl = F[telIdx];
    const grab = (re) => { const g = tl.match(re); const d = g ? spacedDigits(g[1]) : ''; return d || null; };
    r.codigo_postal = grab(/43\. CODIGO POSTAL\s+((?:\d\s?)+?)\s*(?=44\.|$)/);
    r.telefono_1 = grab(/44\. TELEFONO 1\s+((?:\d\s?)+?)\s*(?=45\.|$)/);
    r.telefono_2 = grab(/45\. TELEFONO 2\s+((?:\d\s?)+?)\s*$/);
  }

  // 46. Código CIIU de la actividad principal: primeros 4 dígitos del renglón de valores.
  const ciiuIdx = find(/46\. CODIGO/);
  if (ciiuIdx >= 0 && lines[ciiuIdx + 1]) {
    const c = lines[ciiuIdx + 1].match(/^(\d)\s?(\d)\s?(\d)\s?(\d)/);
    if (c) r.actividad_principal_ciiu = c.slice(1, 5).join('');
  }

  // 53. Responsabilidades: los renglones "NN - descripción" que siguen, y si
  // no están, los pares de dígitos del renglón "53. Código 4 2 4 7 4 8".
  const respIdx = find(/^53\. CODIGO/);
  if (respIdx >= 0) {
    const codes = new Set();
    for (let i = respIdx + 1; i < lines.length; i += 1) {
      const g = lines[i].match(/^(\d{1,2})\s*-\s*\S/);
      if (!g) break;
      codes.add(g[1].padStart(2, '0'));
    }
    if (!codes.size) {
      const d = spacedDigits(F[respIdx].replace(/^53\. CODIGO/, ''));
      for (let i = 0; i + 1 < d.length; i += 2) codes.add(d.slice(i, i + 2));
    }
    r.responsabilidades = [...codes];
  }
  return r;
}

/**
 * Convierte lo leído del RUT a los campos del formulario de proveedor.
 * Separado de la lectura del texto para poder probarlo.
 */
function mapRutToSupplier(rut) {
  const warnings = [];
  const nit = digits(rut.nit) || digits(rut.numero_identificacion);
  const dv = digits(rut.dv);
  const isNatural = rut.tipo_contribuyente === 'persona_natural';
  if (nit && dv && String(computeNitCheckDigit(nit)) !== dv) {
    warnings.push(`El dígito de verificación leído (${dv}) no corresponde al NIT ${nit} (debería ser ${computeNitCheckDigit(nit)}). Revise el NIT.`);
  }
  let personName = [rut.primer_nombre, rut.otros_nombres, rut.primer_apellido, rut.segundo_apellido].map(clean).filter(Boolean).join(' ');
  if (!personName && rut.nombre_completo) {
    const ordered = orderPersonName(rut.nombre_completo);
    personName = ordered.name;
    if (!ordered.sure) warnings.push(`Revise el orden del nombre: el RUT trae "${clean(rut.nombre_completo)}" (apellidos y nombres en un solo renglón).`);
  }
  const name = clean(rut.razon_social) || personName;
  if (!name) warnings.push('No se leyó la razón social ni el nombre.');

  const resp = [...new Set((rut.responsabilidades || []).map((r) => digits(r).padStart(2, '0')).filter(Boolean))].sort();
  let taxRegime = '';
  if (resp.includes('47')) taxRegime = 'simple';
  else if (resp.includes('48')) taxRegime = 'comun';
  else if (resp.includes('49')) taxRegime = 'no_responsable';
  const fiscal = [];
  for (const [code, ubl] of [['13', 'O-13'], ['15', 'O-15'], ['23', 'O-23'], ['47', 'O-47']]) if (resp.includes(code)) fiscal.push(ubl);
  if (!fiscal.length) fiscal.push('R-99-PN');

  const dept = digits(rut.departamento_codigo);
  const mun = digits(rut.municipio_codigo);
  const cityCode = dept.length === 2 && mun.length === 3 ? dept + mun : '';
  const pais = clean(rut.pais).toUpperCase();
  const isColombia = !pais || pais.includes('COLOMBIA');

  const phones = [digits(rut.telefono_1), digits(rut.telefono_2)].filter(Boolean);
  const mobile = phones.find((p) => p.length === 10 && p.startsWith('3')) || '';
  const phone = phones.find((p) => p !== mobile) || '';

  return {
    supplier: {
      name,
      business_name: clean(rut.razon_social) || '',
      trade_name: clean(rut.nombre_comercial) || '',
      tax_id: nit,
      document_type: '31',
      person_type: isNatural ? 'natural' : (rut.tipo_contribuyente === 'persona_juridica' ? 'juridica' : ''),
      tax_regime: taxRegime,
      fiscal_responsibilities: fiscal,
      address: clean(rut.direccion),
      city: titleCase(rut.municipio),
      state: titleCase(rut.departamento),
      city_code: isColombia ? cityCode : '',
      country_code: isColombia ? 'CO' : '',
      postal_code: digits(rut.codigo_postal),
      email: clean(rut.correo).toLowerCase(),
      phone,
      mobile,
      retention_config: {
        is_gran_contribuyente: resp.includes('13'),
        is_autoretenedor: resp.includes('15'),
        ...(isNatural ? { is_declarante: resp.includes('05') } : {}),
      },
    },
    rut: {
      nit, dv, ciiu: digits(rut.actividad_principal_ciiu), responsibilities: resp,
      observations: clean(rut.observaciones) || null,
    },
    warnings,
  };
}

/**
 * Lo leído del RUT llevado a los campos del formulario de cliente
 * (CustomerFormModal): empresa o persona, documento, nombre, contacto,
 * ubicación y si el cliente le practica retenciones al negocio:
 * 07 (retención en la fuente), 13 (gran contribuyente) o 23 (agente de
 * retención en IVA) → sí; solo Régimen Simple (47) → no; si no, automático.
 */
function mapRutToCustomer(rut) {
  const base = mapRutToSupplier(rut);
  const s = base.supplier;
  const resp = base.rut.responsibilities;
  const isCompany = s.person_type === 'juridica';
  const docType = isCompany ? '31' : (digits(rut.tipo_documento) || '13');
  const taxId = isCompany ? s.tax_id : (digits(rut.numero_identificacion) || s.tax_id);
  let retention = {};
  if (resp.some((c) => ['07', '13', '23'].includes(c))) retention = { withholding_agent: true, is_exento: false };
  else if (resp.includes('47')) retention = { withholding_agent: false, is_exento: false };
  return {
    customer: {
      customer_type: isCompany ? 'company' : 'individual',
      document_type: docType,
      tax_id: taxId,
      full_name: s.name,
      business_name: isCompany ? s.business_name : '',
      email: s.email,
      phone: s.phone,
      mobile: s.mobile,
      address: s.address,
      city: s.city,
      state: s.state,
      city_code: s.city_code,
      retention_config: retention,
    },
    rut: base.rut,
    warnings: base.warnings,
  };
}

/**
 * Lee el RUT con el servicio OCR propio. Devuelve { supplier, rut, warnings }.
 * Errores con statusCode 400 (archivo) / 422 (no es un RUT o no se leyó) /
 * 502-503 (servicio OCR no disponible).
 */
async function readRut(buffer, mimetype, filename = 'rut', target = 'supplier') {
  if (!ACCEPTED.includes(mimetype)) throw Object.assign(new Error('Suba el RUT en PDF o como imagen (JPG, PNG o WEBP).'), { statusCode: 400 });
  const { extractText } = require('../ocr/ocrClient');
  let text;
  try {
    ({ text } = await extractText({ buffer, filename, mimeType: mimetype, documentId: 'rut' }));
  } catch (error) {
    // ocrClient habla de "factura": aquí el mensaje es del RUT.
    const messages = {
      503: 'La lectura del RUT no está disponible en este momento: ingrese los datos a mano.',
      502: 'No se pudo leer el RUT (el servicio de lectura no respondió). Ingrese los datos a mano.',
      413: 'El archivo es demasiado grande.',
      422: 'No se pudo leer el archivo. Pruebe con el PDF que descarga la DIAN o una foto más nítida.',
    };
    if (error.statusCode && messages[error.statusCode]) throw Object.assign(new Error(messages[error.statusCode]), { statusCode: error.statusCode });
    throw error;
  }
  if (!String(text || '').trim()) throw Object.assign(new Error('No se detectó texto. Use el PDF que descarga la DIAN o una foto más nítida.'), { statusCode: 422 });
  const rut = parseRutText(text);
  if (!rut.es_rut) throw Object.assign(new Error('El archivo no parece un RUT de la DIAN (formulario 001).'), { statusCode: 422 });
  const result = target === 'customer' ? mapRutToCustomer(rut) : mapRutToSupplier(rut);
  if (!(result.supplier || result.customer).tax_id) result.warnings.push('No se leyó el NIT.');
  if (rut.observaciones) result.warnings.push(rut.observaciones);
  return result;
}

module.exports = { readRut, parseRutText, mapRutToSupplier, mapRutToCustomer, orderPersonName, computeNitCheckDigit };
